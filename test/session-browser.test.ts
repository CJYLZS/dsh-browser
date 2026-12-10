/**
 * The three things an agent does to a page beyond running code — reading it,
 * clicking it, typing into it — all resolve through refs a snapshot handed out,
 * and all have to keep working when the page is replaced by a new tab.
 *
 * These tests drive a session browser over the recording launcher, so what they
 * assert is the protocol calls the browser would make.
 */
import assert from 'node:assert/strict'
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import { plainConfig, Config, type BrowserConfig } from '../src/config.ts'
import { BrowserPool } from '../src/browser/pool.ts'
import {
  SessionBrowser,
  actionReadback,
  chooserBudget,
  contentEditableProbe,
  htmlToPlainText,
  pasteFilesExpression,
  pasteProbe,
  readSetValue,
  readUploadBaseline,
  readUploadSettle,
  readbackProbe,
  selectFocusedProbe,
  selectorProbe,
  setValueProbe,
  typedProbe,
  uploadReadingProbe,
  uploadSettleBudget,
  uploadSettleProbe,
} from '../src/browser/session-browser.ts'
import { PASTE_FILE_MAX_BYTES } from '../src/browser/upload.ts'
import { formatPageInfo } from '../src/browser/page-info.ts'
import { fakeLauncher, HEADFUL_UA, type FakeLaunch, type FakePage } from './support/browser.ts'

/** The page fixture the fake Chrome answers a snapshot with. */
const AX_TREE = {
  nodes: [
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Form' }, childIds: ['2', '3'] },
    { nodeId: '2', role: { value: 'textbox' }, name: { value: 'Email' }, backendDOMNodeId: 21 },
    { nodeId: '3', role: { value: 'button' }, name: { value: 'Send' }, backendDOMNodeId: 31 },
  ],
}

/**
 * The same page, with an iframe element in it.
 *
 * Chrome answers the page-level tree with the iframe carrying no children
 * (measured 2026-09-29 on a same-origin pair), so this is the shape the splice
 * starts from.
 */
const AX_TREE_WITH_FRAME = {
  nodes: [
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Form' }, childIds: ['2', '3', '4'] },
    { nodeId: '2', role: { value: 'textbox' }, name: { value: 'Email' }, backendDOMNodeId: 21 },
    { nodeId: '3', role: { value: 'button' }, name: { value: 'Send' }, backendDOMNodeId: 31 },
    { nodeId: '4', role: { value: 'Iframe' }, name: { value: 'iframe 1' }, childIds: [], backendDOMNodeId: 41 },
  ],
}

/** The frame's own tree, as `getFullAXTree({ frameId })` answers it. */
const FRAME_TREE = {
  nodes: [
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'I am iFrame 1' }, childIds: ['2', '3'] },
    { nodeId: '2', role: { value: 'StaticText' }, name: { value: 'I am iFrame 1' } },
    { nodeId: '3', role: { value: 'button' }, name: { value: 'CLick Me' }, backendDOMNodeId: 51 },
  ],
}

/** A quads answer describing a 20x20 box whose centre is (20, 30). */
const QUADS = { quads: [[10, 20, 30, 20, 30, 40, 10, 40]] }

/**
 * What the page answers about a press on this element.
 *
 * The page is the authority on both halves: where its box is (`20, 30` here) and
 * what a press at that point reaches (`mine`).
 */
const PRESS = { ok: true, x: 20, y: 30, moved: false, inView: true, mine: true, over: null }

/**
 * The document instant the observed pages answer with.
 *
 * One number for every page a test observes, because an observation does not
 * replace the document: before and after read the same document, which is what
 * makes "the page did not change" the right answer in those tests.
 */
const OBSERVED_ORIGIN = 1_700_000_000_000

/**
 * The document instant of a document that replaced the one the action began on.
 *
 * One more than `OBSERVED_ORIGIN`: the only fact a replaced document carries
 * when the address and the title it replaced are identical.
 */
const REPLACED_ORIGIN = 1_700_000_000_001

/**
 * Layout metrics for a scrolled page.
 *
 * The snapshot's page info reads these. A click must not: CDP reports a box in
 * the frame's viewport pixels already, which is what a real browser measured on
 * 2026-09-24 — on a scrolled Google result page the quad for an element 2471 px
 * down the document was 433, so subtracting `pageY` (2038) put every click on
 * that page at a negative y, where it reached nothing and was still reported as
 * a success.
 */
const METRICS = {
  cssVisualViewport: { clientWidth: 1280, clientHeight: 720 },
  cssLayoutViewport: { pageX: 5, pageY: 7 },
  cssContentSize: { width: 1280, height: 1440 },
}

/** A session browser over a fake launcher. */
interface Harness {
  /** The browser under test. */
  readonly browser: SessionBrowser
  /** The launcher's record of started browsers. */
  readonly launch: FakeLaunch
  /** The page the browser starts on. */
  readonly page: FakePage
}

/**
 * Build a session browser with a page that answers snapshot, quads, and metrics.
 *
 * Built through the pool rather than directly, because the pool is what resolves
 * a session to the process serving it — under `workspace` mode that is another
 * session's process, and a test that constructed the view itself could never
 * exercise that.
 * @param config - overrides on top of the schema defaults.
 * @returns the browser and its fakes.
 */
function harness(config: Partial<BrowserConfig> = {}): Harness {
  const launch = fakeLauncher()
  const logger = { info: () => {}, warn: () => {} } as unknown as Context['logger']
  const pool = new BrowserPool(
    plainConfig(Config(config)),
    logger,
    launch.launch,
    async () => true,
  )
  const browser = pool.get('session-a')
  const page = launch.browsers.length === 0
    ? (undefined as unknown as FakePage)
    : (launch.browsers[0]?.pages[0] as FakePage)
  return { browser, launch, page }
}

/**
 * Prepare the first page of the first browser, then answer CDP queries on it.
 * @param config - overrides on top of the schema defaults.
 * @returns the ready browser and its fakes.
 */
async function started(config: Partial<BrowserConfig> = {}): Promise<Harness> {
  const built = harness(config)
  await built.browser.ensure()
  const page = built.launch.browsers[0]?.pages[0]
  assert.ok(page !== undefined)
  page.cdp.answers.set('Accessibility.getFullAXTree', AX_TREE)
  page.cdp.answers.set('DOM.getContentQuads', QUADS)
  page.cdp.answers.set('Page.getLayoutMetrics', METRICS)
  // A click asks the page where its box is; these are the two calls that let it.
  page.cdp.answers.set('DOM.resolveNode', { object: { objectId: 'ref-node' } })
  page.cdp.answers.set('Runtime.callFunctionOn', { result: { value: PRESS } })
  return { ...built, page }
}

/** The pointer calls a click made, in order. */
function pointerCalls(page: FakePage): Record<string, unknown>[] {
  return page.cdp.method('Input.dispatchMouseEvent').map(call => call.params)
}

test('a snapshot prints the page and hands out refs', async () => {
  const { browser } = await started()
  const snapshot = await browser.snapshot()
  assert.equal(snapshot.text, [
    '- RootWebArea "Form"',
    '  - textbox "Email" [ref=e1]',
    '  - button "Send" [ref=e2]',
  ].join('\n'))
  assert.equal(snapshot.refs.get('e2'), 31)
})

test('a click presses the point the page reports for the element', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  await browser.click('e2')
  assert.deepEqual(pointerCalls(page), [
    { type: 'mouseMoved', x: 20, y: 30, button: 'none', clickCount: 0 },
    { type: 'mousePressed', x: 20, y: 30, button: 'left', clickCount: 1 },
    { type: 'mouseReleased', x: 20, y: 30, button: 'left', clickCount: 1 },
  ])
  assert.deepEqual(page.cdp.method('DOM.scrollIntoViewIfNeeded')[0]?.params, { backendNodeId: 31 })
  assert.deepEqual(
    page.cdp.method('DOM.getContentQuads'),
    [],
    'the click translated a CDP box instead of asking the page where the element is',
  )
  assert.equal(page.cdp.method('Runtime.callFunctionOn')[0]?.params['awaitPromise'], true)
})

test('a click measures the page for a marker only when a pane is listening', async () => {
  // The overlay is for the person watching, so a conversation nobody watches
  // must not pay for it: no viewport read, no second look at where the element
  // is. This is the difference between "the pane can draw the press" and "every
  // click in a headless run costs one more protocol call".
  const { browser, page } = await started()
  await browser.snapshot()
  const measured = page.cdp.method('Page.getLayoutMetrics').length
  await browser.click('e2')
  assert.equal(
    page.cdp.method('Page.getLayoutMetrics').length,
    measured,
    'an unwatched click measured the viewport for a marker',
  )
  const seen: { kind: string; x: number; y: number; targetId?: string; button?: string }[] = []
  browser.watchActions((event) => { seen.push(event) })
  await browser.click('e2')
  assert.deepEqual(seen, [
    { kind: 'click', x: 20 / 1280, y: 30 / 720, targetId: 'target-0', button: 'left' },
  ])
  assert.ok(page.cdp.method('Page.getLayoutMetrics').length > measured, 'a watched click was not measured')
})

test('a page that reacts inside the click handler is reported as changed', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  // A page whose whole reaction happens inside the handler — a `<details>`
  // opening, a class toggled by script — has finished by the time the protocol
  // call returns. The fake answers with what an observer armed at that moment
  // could have seen, so it can only report the change if the plugin was already
  // watching when the events went out.
  let armedBeforeInput = false
  page.cdp.answers.set('Runtime.evaluate', (params: Record<string, unknown>) => {
    const expression = String(params.expression)
    if (expression.includes('MutationObserver')) {
      armedBeforeInput = page.cdp.method('Input.dispatchMouseEvent').length === 0
      return { result: { value: 0 } }
    }
    return { result: { value: { mutations: armedBeforeInput ? 1 : 0, settled: true } } }
  })
  const report = await browser.click('e2')
  assert.deepEqual(report.changed, ['dom'], 'the change made inside the handler was not seen')
  const order = page.cdp.calls.map(call => call.method)
  assert.ok(
    order.indexOf('Runtime.evaluate') < order.indexOf('Input.dispatchMouseEvent'),
    'the observer was installed after the events it was meant to watch',
  )
})

test('typing watches the page before the text arrives', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  await browser.type('e1', 'abc')
  const armed = page.cdp.calls.findIndex(call => String(call.params.expression).includes('MutationObserver'))
  const inserted = page.cdp.calls.map(call => call.method).indexOf('Input.insertText')
  assert.ok(armed !== -1, 'typing never watched the page')
  assert.ok(armed < inserted, 'typing installed its observer after the text arrived')
})

test('a click without a snapshot fails and says what to do', async () => {
  const { browser } = await started()
  await assert.rejects(() => browser.click('e2'), /browser_snapshot/)
})

test('a ref the page no longer has fails rather than clicking something else', async () => {
  const { browser } = await started()
  await browser.snapshot()
  await browser.navigate('https://example.test/next')
  await assert.rejects(() => browser.click('e2'), /browser_snapshot/)
})

test('a ref from the page before fails even when the new page hands out that ref', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  await browser.navigate('https://example.test/next')
  // Snapshotting the new page before using the old ref is the order that made
  // the old ref name whatever element now wore its number — on a real page,
  // the footer heading, and the tool reported the click as a success.
  await browser.snapshot()
  await assert.rejects(
    () => browser.click('e2'),
    /not a ref from a snapshot of the current page/,
  )
  assert.deepEqual(pointerCalls(page), [], 'the stale ref clicked something')
})

test('an element with no box to click fails instead of clicking at 0,0', async () => {
  const { browser, page } = await started()
  // The page is what says a box is there, so this is how a boxless element —
  // `display: none`, or a collapsed container — answers for itself.
  page.cdp.answers.set('Runtime.callFunctionOn', { result: { value: { ok: false } } })
  await browser.snapshot()
  await assert.rejects(() => browser.click('e2'), /no visible box/)
  assert.deepEqual(pointerCalls(page), [])
  assert.deepEqual(page.cdp.method('DOM.getContentQuads'), [], 'a boxless element was still measured by CDP')
})

test('typing focuses the element, replaces its content, and inserts the text', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  await browser.type('e1', 'a@b.c')
  assert.deepEqual(page.cdp.method('DOM.focus')[0]?.params, { backendNodeId: 21 })
  assert.deepEqual(page.cdp.method('Input.insertText')[0]?.params, { text: 'a@b.c' })
  const evaluations = page.cdp.method('Runtime.evaluate').map(call => String(call.params.expression))
  assert.ok(evaluations.some(expression => expression.includes('.select?.()')), 'the old value was not replaced')
})

test('typing without clearing appends at the caret', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  await browser.type('e1', 'more', { clear: false })
  const evaluations = page.cdp.method('Runtime.evaluate').map(call => String(call.params.expression))
  // The old value is replaced by selecting it first; a page-side selector walk
  // also says "selector", so the question is asked of the call that does it.
  assert.equal(evaluations.some(expression => expression.includes('.select?.()')), false)
  assert.deepEqual(page.cdp.method('Input.insertText')[0]?.params, { text: 'more' })
})

test('a submitting key is pressed after the text', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  await browser.type('e1', 'a@b.c', { key: 'Enter' })
  const order = page.cdp.calls.map(call => call.method)
  assert.ok(order.indexOf('Input.insertText') < order.indexOf('Input.dispatchKeyEvent'))
  assert.equal(page.cdp.method('Input.dispatchKeyEvent').length, 2)
})

test('typing into a field the page says is read-only is refused, not reported as typed', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  // Measured 2026-09-24 in real Chrome: `Input.insertText` into a read-only
  // input inserts nothing at all, and the report still said the text had been
  // typed — the same shape as the click that was reported as a success.
  page.cdp.answers.set('Runtime.callFunctionOn', {
    result: { value: { accepts: false, why: 'it is read-only' } },
  })
  await assert.rejects(() => browser.type('e1', 'x'), /textbox "Email" would not take the text because it is read-only/)
  assert.deepEqual(page.cdp.method('Input.insertText'), [], 'text went into a field the page had refused')
})

test('typing into an element the page never focused is refused', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  page.cdp.answers.set('Runtime.callFunctionOn', {
    result: { value: { accepts: false, why: 'the page did not focus it' } },
  })
  await assert.rejects(() => browser.type('e1', 'x'), /the page did not focus it/)
  assert.deepEqual(page.cdp.method('Input.insertText'), [])
})

test('typing into an element the page will not focus is refused in this tool\'s words, not the protocol\'s', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  // Measured 2026-09-29 on the-internet's dynamic-controls page: a disabled
  // input makes `DOM.focus` itself reject — `Element is not focusable` — so the
  // page's own answer was never asked for and the caller got
  // `cdpSession.send: Protocol error (DOM.focus): Element is not focusable`,
  // which names neither the element nor the reason nor a next move.
  page.cdp.failWith('DOM.focus', 'cdpSession.send: Protocol error (DOM.focus): Element is not focusable')
  page.cdp.answers.set('Runtime.callFunctionOn', {
    result: { value: { accepts: false, why: 'it is disabled' } },
  })
  await assert.rejects(() => browser.type('e1', 'x'), /textbox "Email" would not take the text because it is disabled/)
  assert.deepEqual(page.cdp.method('Input.insertText'), [], 'text went into an element the page had refused to focus')
})

test('a page that will not focus an element and cannot say why is still refused by name', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  page.cdp.failWith('DOM.focus', 'cdpSession.send: Protocol error (DOM.focus): Element is not focusable')
  // The default answer here is the shape a press probe reads, which says nothing
  // about typing: the page has no reason to give, so the protocol's own words are
  // the reason, and the refusal still has to name the element and the way out.
  await assert.rejects(
    () => browser.type('e1', 'x'),
    /would not focus textbox "Email" \(Element is not focusable\); nothing was typed/,
  )
  assert.deepEqual(page.cdp.method('Input.insertText'), [])
})

test('a page that answers nothing about typing does not block the text', async () => {
  // The page is asked, not obeyed: an answer this code cannot read — the press
  // answer the fake hands out by default is exactly that — leaves the old
  // behaviour in place rather than refusing an element that may be fine.
  const { browser, page } = await started()
  await browser.snapshot()
  await browser.type('e1', 'x')
  assert.deepEqual(page.cdp.method('Input.insertText')[0]?.params, { text: 'x' })
})

test('a new tab becomes the page the tools act on', async () => {
  const { browser, launch } = await started()
  const opened = launch.browsers[0]?.openPage('https://example.test/new')
  assert.ok(opened !== undefined)
  await new Promise(resolve => { setImmediate(resolve) })
  await browser.evaluate('1 + 1')
  assert.equal(opened.cdp.method('Runtime.evaluate').length, 1)
  assert.deepEqual(browser.status().tabs.map(tab => tab.active), [false, true])
})

test('status names every page by its CDP target id and title', async () => {
  // The sidebar's tab list is 1:1 with the browser's pages, and a tab has to
  // keep naming its page across navigations and active-page changes — so the
  // identity is the CDP target id (what external DevTools sees too), not the
  // address or the position, and the title rides along with it.
  const { browser, launch } = await started()
  const opened = launch.browsers[0]?.openPage('https://example.test/new')
  assert.ok(opened !== undefined)
  await new Promise(resolve => { setImmediate(resolve) })
  const tabs = browser.status().tabs
  assert.deepEqual(tabs.map(tab => tab.targetId), ['target-0', 'target-1'])
  assert.deepEqual(
    tabs.map(tab => tab.title),
    ['title of about:blank', 'title of https://example.test/new'],
  )
  assert.deepEqual(tabs.map(tab => tab.active), [false, true])
})

test('a status read answers the titles the pages carry now', async () => {
  // The title a page reported when it was adopted is already out of date the
  // moment the page renames itself, and the sidebar's tab chips read what the
  // status route answers. `Target.getTargets` is one browser-level call — it
  // never touches a renderer, so a busy page cannot hold the answer — and it
  // is what makes the read fresh rather than a memory of adoption time.
  const { browser, launch } = await started()
  const opened = launch.browsers[0]?.openPage('https://example.test/new')
  assert.ok(opened !== undefined)
  await new Promise(resolve => { setImmediate(resolve) })
  launch.browsers[0]?.browserCdp.answers.set('Target.getTargets', () => ({
    targetInfos: [
      { targetId: 'target-0', type: 'page', url: 'about:blank', title: 'Renamed blank' },
      { targetId: 'target-1', type: 'page', url: 'https://example.test/new', title: 'Fresh title' },
    ],
  }))
  const status = await browser.statusAsync()
  assert.deepEqual(status.tabs.map(tab => tab.title), ['Renamed blank', 'Fresh title'])
  assert.deepEqual(status.tabs.map(tab => tab.targetId), ['target-0', 'target-1'])
})

test('a status read falls back to what adoption learned when the target list refuses', async () => {
  const { browser, launch } = await started()
  launch.browsers[0]?.openPage('https://example.test/new')
  await new Promise(resolve => { setImmediate(resolve) })
  launch.browsers[0]?.browserCdp.failWith('Target.getTargets', 'not attached')
  const status = await browser.statusAsync()
  assert.deepEqual(
    status.tabs.map(tab => tab.title),
    ['title of about:blank', 'title of https://example.test/new'],
  )
  assert.deepEqual(status.tabs.map(tab => tab.targetId), ['target-0', 'target-1'])
})

test('a browser without a browser-level session still reports its pages', async () => {
  // A context created outside a browser answers `browser()` with null; the tab
  // list is then what adoption cached, which is still a list.
  const { browser, launch } = await started()
  launch.browsers[0]?.openPage('https://example.test/new')
  await new Promise(resolve => { setImmediate(resolve) })
  const context = launch.browsers[0]?.session.context as unknown as { browser?: () => null }
  context.browser = () => null
  const status = await browser.statusAsync()
  assert.equal(status.tabs.length, 2)
  assert.deepEqual(status.tabs.map(tab => tab.title), ['title of about:blank', 'title of https://example.test/new'])
})

test('closing a page by its target id closes that page and keeps the browser', async () => {
  const { browser, launch } = await started()
  const opened = launch.browsers[0]?.openPage('https://example.test/new')
  assert.ok(opened !== undefined)
  await new Promise(resolve => { setImmediate(resolve) })
  await browser.closePage('target-0')
  await new Promise(resolve => { setImmediate(resolve) })
  assert.equal(launch.browsers[0]?.pages[0]?.closed, true, 'the page the tab named is the page that closed')
  assert.equal(opened.closed, false, 'the other page is untouched')
  assert.equal(browser.status().state, 'ready', 'the browser outlives one of its pages')
  assert.equal(browser.status().url, 'https://example.test/new', 'the tools moved to the page that is left')
})

test('closing the last page stops the browser the user closed', async () => {
  // Chrome exits when its last tab goes, so the close of the only page is the
  // deliberate stop: a viewer coming back must not start a new one over it,
  // exactly as for the pane's own close before tabs named their pages.
  const { browser, launch } = await started()
  await browser.closePage('target-0')
  assert.equal(browser.status().state, 'closed')
  assert.equal(launch.browsers[0]?.closed, true)
  browser.addViewer(() => {})
  await quiet()
  assert.equal(launch.browsers.length, 1, 'a viewer restarted a browser the user closed')
  await browser.evaluate('1 + 1')
  assert.equal(launch.browsers.length, 2, 'a tool call is a request for a browser, and brings one back')
})

test('closing a target the browser does not hold changes nothing', async () => {
  // A sidebar tab can name a page that is already gone — the page closed
  // itself while the tab was still up. That is not a reason to stop the
  // browser that outlived it.
  const { browser, launch } = await started()
  await browser.closePage('target-9')
  assert.equal(browser.status().state, 'ready')
  assert.equal(launch.browsers[0]?.closed, false)
})

test('a viewer names its page and is sent that page alone', async () => {
  const { browser, launch } = await started()
  const opened = launch.browsers[0]?.openPage('https://example.test/new')
  assert.ok(opened !== undefined)
  await new Promise(resolve => { setImmediate(resolve) })
  const frames: unknown[] = []
  const stop = await browser.addPageViewer(frame => frames.push(frame), 'target-1')
  await until(() => (opened.cdp.method('Page.startScreencast').length ?? 0) > 0, 'the named page screen cast')
  assert.equal(
    launch.browsers[0]?.pages[0]?.cdp.method('Page.startScreencast').length ?? 0,
    0,
    'the page nobody named is not being mirrored',
  )
  opened.cdp.emit('Page.screencastFrame', FRAME)
  assert.equal(frames.length, 1)
  stop()
  await until(() => (opened.cdp.method('Page.stopScreencast').length ?? 0) > 0, 'the named page stream stopping')
})

test('two viewers of one page share one screen cast', async () => {
  const { browser, launch } = await started()
  const opened = launch.browsers[0]?.openPage('https://example.test/new')
  assert.ok(opened !== undefined)
  await new Promise(resolve => { setImmediate(resolve) })
  const first: unknown[] = []
  const second: unknown[] = []
  const stopFirst = await browser.addPageViewer(frame => first.push(frame), 'target-1')
  const stopSecond = await browser.addPageViewer(frame => second.push(frame), 'target-1')
  await until(() => (opened.cdp.method('Page.startScreencast').length ?? 0) > 0, 'the shared screen cast')
  assert.equal(opened.cdp.method('Page.startScreencast').length, 1, 'one page, one stream')
  opened.cdp.emit('Page.screencastFrame', FRAME)
  assert.equal(first.length, 1)
  assert.equal(second.length, 1)
  stopFirst()
  stopSecond()
  await until(() => (opened.cdp.method('Page.stopScreencast').length ?? 0) > 0, 'the stream stopping after the last viewer')
})

test('a viewer naming a page the browser does not hold is refused', async () => {
  const { browser } = await started()
  await assert.rejects(
    () => browser.addPageViewer(() => {}, 'target-9'),
    /has no page target-9/,
  )
})

test('input and navigation go to the page the viewer names', async () => {
  const { browser, launch } = await started()
  const opened = launch.browsers[0]?.openPage('https://example.test/new')
  assert.ok(opened !== undefined)
  await new Promise(resolve => { setImmediate(resolve) })
  // A later tab takes the active seat, which is what makes the first one a
  // page a pane can mirror without the tools acting on it.
  const newest = launch.browsers[0]?.openPage('https://example.test/third')
  assert.ok(newest !== undefined)
  await new Promise(resolve => { setImmediate(resolve) })
  await browser.input({ type: 'mouse', action: 'down', x: 0.5, y: 0.5 }, 'target-1')
  await browser.navigatePage('target-1', 'https://example.test/next')
  assert.ok(opened.cdp.method('Input.dispatchMouseEvent').length > 0, 'the named page got the press')
  assert.equal(
    newest.cdp.method('Input.dispatchMouseEvent').length,
    0,
    'the page nobody named got nothing',
  )
  assert.equal(opened.url, 'https://example.test/next')
  assert.equal(browser.status().url, 'https://example.test/third', 'the active page is the tools’ business, not the pane’s')
})

test('closing the active tab moves to the one that is left', async () => {
  const { browser, launch } = await started()
  const first = launch.browsers[0]?.pages[0]
  launch.browsers[0]?.openPage('https://example.test/new')
  await new Promise(resolve => { setImmediate(resolve) })
  await first?.page.close()
  await new Promise(resolve => { setImmediate(resolve) })
  assert.equal(browser.status().url, 'https://example.test/new')
  assert.equal(browser.status().tabs.length, 1)
})

test('a restart replaces the browser and keeps the session', async () => {
  const { browser, launch } = await started()
  await browser.restart()
  assert.equal(launch.browsers[0]?.closed, true)
  assert.equal(launch.browsers.length, 2)
  assert.equal(browser.status().state, 'ready')
  assert.equal(browser.status().sessionId, 'session-a')
})

/**
 * Wait until a condition holds, so an assertion does not race a `void`ed
 * asynchronous path.
 * @param condition - the predicate to wait on.
 * @param what - description used in the failure message.
 */
async function until(condition: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (condition()) return
    await new Promise(resolve => { setTimeout(resolve, 5) })
  }
  throw new Error(`timed out waiting for ${what}`)
}

/**
 * Give a `void`ed asynchronous path time to do something it must not.
 *
 * The mirror's subscription path starts a browser behind `void`, so a
 * must-not-happen assertion has to wait a window rather than fail on the next
 * line, where the wrong behaviour has not run yet either way.
 */
async function quiet(): Promise<void> {
  await new Promise(resolve => { setTimeout(resolve, 50) })
}

/** One frame's worth of payload, as Chrome sends it. */
const FRAME = { data: Buffer.from('jpeg').toString('base64'), sessionId: 1, metadata: { deviceWidth: 10, deviceHeight: 10 } }

test('a viewer that stays subscribed gets frames again after a restart', async () => {
  const { browser, launch } = await started()
  const frames: unknown[] = []
  browser.addViewer(frame => frames.push(frame))
  const first = launch.browsers[0]?.pages[0]
  await until(() => (first?.cdp.method('Page.startScreencast').length ?? 0) > 0, 'the first screen cast')
  first?.cdp.emit('Page.screencastFrame', FRAME)
  assert.equal(frames.length, 1)

  await browser.restart()
  const second = launch.browsers[1]?.pages[0]
  // The screen cast belonged to the old CDP session, so it has to be attached
  // to the new one even though the viewer count never changed.
  await until(() => (second?.cdp.method('Page.startScreencast').length ?? 0) > 0, 'the screen cast on the new browser')
  second?.cdp.emit('Page.screencastFrame', FRAME)
  assert.equal(frames.length, 2)
})

test('a viewer that stays subscribed gets frames again after the browser dies', async () => {
  const { browser, launch } = await started()
  const frames: unknown[] = []
  browser.addViewer(frame => frames.push(frame))
  await until(() => (launch.browsers[0]?.pages[0]?.cdp.method('Page.startScreencast').length ?? 0) > 0, 'the first screen cast')

  launch.browsers[0]?.die('the window was closed')
  await browser.ensure()
  const second = launch.browsers[1]?.pages[0]
  await until(() => (second?.cdp.method('Page.startScreencast').length ?? 0) > 0, 'the screen cast on the replacement')
  second?.cdp.emit('Page.screencastFrame', FRAME)
  assert.equal(frames.length, 1)
})

test('a viewer keeps getting frames when a launch setting changes', async () => {
  const { browser, launch } = await started()
  const frames: unknown[] = []
  browser.addViewer(frame => frames.push(frame))
  await until(() => (launch.browsers[0]?.pages[0]?.cdp.method('Page.startScreencast').length ?? 0) > 0, 'the first screen cast')

  await browser.reconfigure(plainConfig(Config({ headless: false })))
  const second = launch.browsers[1]?.pages[0]
  await until(() => (second?.cdp.method('Page.startScreencast').length ?? 0) > 0, 'the screen cast after the restart')
  second?.cdp.emit('Page.screencastFrame', FRAME)
  assert.equal(frames.length, 1)
})

test('a viewer reconnecting does not start a browser the user stopped', async () => {
  const { browser, launch } = await started()
  const stopWatching = browser.addViewer(() => {})
  await until(() => (launch.browsers[0]?.pages[0]?.cdp.method('Page.startScreencast').length ?? 0) > 0, 'the screen cast')

  await browser.stop()
  assert.equal(browser.status().state, 'closed')
  assert.equal(launch.browsers[0]?.closed, true)

  // Switching Sidebar tabs and back, hiding the column and showing it again, or
  // a client reload all arrive as the same thing here: this viewer goes away
  // and a fresh one subscribes. None of them is a request for a browser.
  stopWatching()
  browser.addViewer(() => {})
  await quiet()
  assert.equal(launch.browsers.length, 1, 'a viewer restarted a browser the user had stopped')
  assert.equal(browser.status().state, 'closed')
})

test('a tool call starts a new browser after the user stopped one', async () => {
  const { browser, launch } = await started()
  await browser.stop()

  await browser.navigate('https://example.com')
  assert.equal(launch.browsers.length, 2, 'the tool call did not ask for a browser')
  assert.equal(browser.status().state, 'ready')
  assert.equal(launch.browsers[1]?.pages[0]?.url, 'https://example.com')
})

test('a headless user agent is rewritten when stealth is on', async () => {
  const { page } = await started({ headless: true, stealth: true })
  assert.deepEqual(page.cdp.method('Network.setUserAgentOverride')[0]?.params, { userAgent: HEADFUL_UA })
})

test('stealth off leaves the user agent alone', async () => {
  const { page } = await started({ headless: true, stealth: false })
  assert.deepEqual(page.cdp.method('Network.setUserAgentOverride'), [])
})

test('a browser with a window is not rewritten', async () => {
  const { page } = await started({ headless: false, stealth: true })
  assert.deepEqual(page.cdp.method('Network.setUserAgentOverride'), [])
})

/**
 * Answer the settle probe with a fixed observation.
 *
 * The probe is the one pair of evaluations an action makes without being asked:
 * the one that installs the observer, and the one that reads what it saw. The
 * fake tells them apart from the caller's own code, and answers the second with
 * whatever the first was told to observe — a record no armed probe could give
 * is a record the page never made.
 *
 * The record is page-supplied, so it is also how a test hands over something a
 * page should not be able to say: whatever is passed here is what the plugin
 * has to make sense of.
 * @param page - the page whose CDP session to program.
 * @param mutations - how many mutation records the page is reported to have made.
 * @param extra - what the page says it changed, and how much it left out.
 */
function observe(
  page: FakePage,
  mutations: number,
  extra: { settled?: boolean; changes?: readonly unknown[]; omitted?: number } = {},
): void {
  let seen: unknown = { mutations: 0, settled: true, changes: [], omitted: 0 }
  page.cdp.answers.set('Runtime.evaluate', (params: Record<string, unknown>) => {
    const expression = String(params['expression'])
    if (expression.includes('MutationObserver')) {
      seen = {
        mutations,
        settled: extra.settled ?? true,
        ...extra.changes === undefined ? {} : { changes: extra.changes },
        ...extra.omitted === undefined ? {} : { omitted: extra.omitted },
      }
      return { result: { value: 0 } }
    }
    if (expression.includes('__dshSettle')) return { result: { value: seen } }
    // The state reads go through the document probe (see `stateOf`); answering
    // it keeps a page that is only being observed from reading as one that
    // cannot answer at all.
    if (expression.includes('performance.timeOrigin')) {
      return {
        result: { value: { url: page.url, title: `title of ${page.url}`, origin: OBSERVED_ORIGIN } },
      }
    }
    return { result: { value: 'evaluated' } }
  })
}

test('a snapshot reports where in the page it was taken', async () => {
  const { browser } = await started()
  const snapshot = await browser.snapshot()
  assert.deepEqual(snapshot.info, {
    viewportWidth: 1280, viewportHeight: 720, pageWidth: 1280, pageHeight: 1440, scrolledY: 7,
  })
  assert.equal(
    formatPageInfo(snapshot.info),
    'Page info: 1280x720 viewport, page 1280x1440 (2 screens) — 7 px scrolled (0%), 713 px below, screen 1 of 2',
  )
})

test('a snapshot can be narrowed to the subtree of a ref it already handed out', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  const narrowed = await browser.snapshot({ target: 'e2' })
  assert.equal(narrowed.text, '- button "Send" [ref=e2]')
  assert.deepEqual(page.cdp.method('DOM.querySelector'), [], 'a ref was looked up as a selector')
})

test('a snapshot target that is not a ref is looked up through the page', async () => {
  const { browser, page } = await started()
  answerSelectors(page, { '#send': [31] })
  const snapshot = await browser.snapshot({ target: '#send' })
  assert.equal(snapshot.text, '- button "Send" [ref=e1]')
  // The walk is the page's own, so an open shadow root and a same-origin frame
  // are in scope; a query rooted at the document answers neither.
  assert.deepEqual(page.cdp.method('DOM.querySelector'), [], 'the DOM agent was asked instead of the page')
  assert.ok(
    page.cdp.method('Runtime.evaluate').some(call => String(call.params['expression']).includes('shadowRoot')),
    'the selector was not walked through the page',
  )
})

test('a target selector the page cannot parse is refused as a selector', async () => {
  const { browser, page } = await started()
  answerSelectors(page, {}, new Set(['a[[']))
  await assert.rejects(() => browser.snapshot({ target: 'a[[' }), /the page refused the selector/)
})

test('a selector that matches nothing fails saying which selector it was', async () => {
  const { browser, page } = await started()
  answerSelectors(page, {})
  await assert.rejects(() => browser.snapshot({ target: '#nope' }), /no element matches #nope/)
})

test('a ref-shaped target this page never handed out fails as a ref', async () => {
  const { browser } = await started()
  await assert.rejects(() => browser.snapshot({ target: 'e9' }), /browser_snapshot/)
})

test('a depth limit reads only the levels asked for and counts the rest', async () => {
  const { browser } = await started()
  const snapshot = await browser.snapshot({ depth: 0 })
  assert.equal(snapshot.text.split('\n')[0], '- RootWebArea "Form"')
  assert.equal(snapshot.elided.depth, 2)
  assert.equal(snapshot.truncated, true)
})

test('the configured ignore selectors keep whole elements out of a snapshot', async () => {
  const { browser, page } = await started({ snapshotIgnore: '[data-dsh-browser-ignore], .ads' })
  answerSelectors(page, { '.ads': [31] })
  const snapshot = await browser.snapshot()
  assert.ok(!snapshot.text.includes('button'), 'an ignored element was printed')
  // The page's own walk finds the element, and `pierce` is what makes the drop
  // cover what is inside it — its open shadow root and the frames within it.
  assert.deepEqual(page.cdp.method('DOM.querySelectorAll'), [], 'the DOM agent was asked instead of the page')
  assert.deepEqual(page.cdp.method('DOM.describeNode')[0]?.params, { objectId: 'handle-0', depth: -1, pierce: true })
})

test('refs keep their labels when a new snapshot shows a changed page', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  // A menu opens ahead of the form. Renumbering would move every label after it.
  page.cdp.answers.set('Accessibility.getFullAXTree', {
    nodes: [
      { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Form' }, childIds: ['9', '2', '3'] },
      { nodeId: '9', role: { value: 'menuitem' }, name: { value: 'This week' }, backendDOMNodeId: 41 },
      ...AX_TREE.nodes.slice(1),
    ],
  })
  const second = await browser.snapshot()
  assert.deepEqual([...second.refs], [['e3', 41], ['e1', 21], ['e2', 31]])
  assert.deepEqual([...second.fresh], ['e3'])
  await browser.click('e2')
  assert.equal(page.cdp.method('DOM.scrollIntoViewIfNeeded')[0]?.params['backendNodeId'], 31)
})

test('a ref whose element was replaced is found again by its role and name', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  page.cdp.answers.set('DOM.resolveNode', (params: Record<string, unknown>) => {
    if (params['backendNodeId'] === 31) throw new Error('No node with given id found')
    return { object: { objectId: 'replacement' } }
  })
  page.cdp.answers.set('DOM.getContentQuads', (params: Record<string, unknown>) => {
    if (params['backendNodeId'] === 31) throw new Error('No node with given id found')
    return QUADS
  })
  // The button was re-rendered: same role and name, a different DOM node.
  page.cdp.answers.set('Accessibility.getFullAXTree', {
    nodes: [
      { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Form' }, childIds: ['2', '3'] },
      { nodeId: '2', role: { value: 'textbox' }, name: { value: 'Email' }, backendDOMNodeId: 21 },
      { nodeId: '3', role: { value: 'button' }, name: { value: 'Send' }, backendDOMNodeId: 77 },
    ],
  })
  const report = await browser.click('e2')
  assert.equal(report.recovered, true)
  assert.deepEqual(page.cdp.method('DOM.resolveNode').at(-1)?.params, { backendNodeId: 77 })
  assert.equal(pointerCalls(page).length, 3)
})

test('a click reports the element it acted on, the address it ended on, and what changed', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  observe(page, 2)
  const report = await browser.click('e2')
  assert.deepEqual(report.element, { role: 'button', name: 'Send' })
  assert.equal(report.mutations, 2)
  assert.equal(report.settled, true)
  assert.deepEqual([...report.changed], ['dom'])
  assert.equal(report.url, 'about:blank')
})

test('a click reports what the page changed, not just that it changed', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  observe(page, 3, {
    changes: [
      { kind: 'added', tag: 'div', role: 'status', preview: '先在实例表里点一行' },
      { kind: 'attribute', tag: 'button', preview: '启动并连接', attribute: 'disabled', from: 'true' },
      { kind: 'text', tag: 'p', from: '24.1k', to: '24.2k' },
    ],
  })
  const report = await browser.click('e2')
  assert.deepEqual(report.changes, [
    { kind: 'added', tag: 'div', role: 'status', preview: '先在实例表里点一行' },
    { kind: 'attribute', tag: 'button', preview: '启动并连接', attribute: 'disabled', from: 'true' },
    { kind: 'text', tag: 'p', from: '24.1k', to: '24.2k' },
  ])
  assert.deepEqual([...report.changed], ['dom'], 'the change list still says the page moved')
})

test('a boolean attribute keeps the empty value that says it was there', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  // Measured 2026-09-29: `disabled` is an attribute whose value IS the empty
  // string, so Chrome reports `oldValue: ""` when it is removed and
  // `getAttribute` answers `""` right after it is added. Reading "" as "the
  // page said nothing" printed an addition and a removal as the same line.
  observe(page, 2, {
    changes: [
      { kind: 'attribute', tag: 'button', attribute: 'disabled', from: '' },
      { kind: 'attribute', tag: 'button', attribute: 'hidden', to: '' },
    ],
  })
  const report = await browser.click('e2')
  assert.deepEqual(report.changes, [
    { kind: 'attribute', tag: 'button', attribute: 'disabled', from: '' },
    { kind: 'attribute', tag: 'button', attribute: 'hidden', to: '' },
  ])
})

test('a field that is empty and means nothing is still dropped', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  observe(page, 1, { changes: [{ kind: 'added', tag: 'div', preview: '', role: '' }] })
  const report = await browser.click('e2')
  assert.deepEqual(report.changes, [{ kind: 'added', tag: 'div' }], 'an empty preview is not a description')
})

test('a result says how many changes it did not itemise', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  observe(page, 9, { changes: [{ kind: 'added', tag: 'li' }], omitted: 8 })
  const report = await browser.click('e2')
  assert.equal(report.changesOmitted, 8)
})

test('a page that changed nothing carries no change list at all', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  observe(page, 0, { changes: [] })
  const report = await browser.click('e2')
  assert.ok(!('changes' in report), 'an empty change list is noise on every result')
  assert.ok(!('changesOmitted' in report))
})

test('a page cannot invent a change the plugin does not understand', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  // The record is page-supplied: whatever a page answers with has to be read as
  // data. An entry the result schema would not accept is dropped instead of
  // failing the call, and a field that is not the type it should be is dropped
  // from an entry that is otherwise usable.
  observe(page, 4, {
    changes: [
      null,
      'a change',
      { kind: 'nonsense', tag: 'div' },
      { kind: 'added', tag: 42, preview: 'kept', extra: 'not in the schema' },
    ],
  })
  const report = await browser.click('e2')
  assert.deepEqual(report.changes, [{ kind: 'added', preview: 'kept' }])
})

test('a page cannot widen a change past the fields the result declares', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  observe(page, 20, {
    changes: [
      { kind: 'added', tag: 'div', preview: 'x'.repeat(500) },
      ...Array.from({ length: 9 }, () => ({ kind: 'removed', tag: 'li' })),
    ],
    omitted: 2,
  })
  const report = await browser.click('e2')
  assert.equal(report.changes?.length, 5, 'the cap is enforced by the plugin, not promised by the page')
  const first = report.changes?.[0]
  assert.equal(first?.preview?.length, 61)
  assert.ok(first?.preview?.endsWith('…'))
  assert.equal(report.changesOmitted, 2 + 5, 'the entries past the cap are counted as omitted')
})

test('a wait stops as soon as the page matches, not when the budget runs out', async () => {
  const { browser, page } = await started()
  // The page answers with nothing twice and then with the tree. A wait is what
  // makes "it is not there yet" a different answer from "it is not there", and
  // only a wait that asks again can tell them apart.
  let reads = 0
  page.cdp.answers.set('Accessibility.getFullAXTree', () => {
    reads += 1
    return reads < 3 ? { nodes: [] } : AX_TREE
  })
  const report = await browser.wait({ locator: { text: 'Send' } }, { timeoutMs: 1_000, pollMs: 1 })
  assert.equal(report.matched, true)
  assert.deepEqual(report.element, { role: 'button', name: 'Send' })
  assert.equal(report.matches, 1)
  assert.ok(reads >= 3, `the wait asked the page ${String(reads)} time(s)`)
  assert.ok(report.waitedMs < 1_000, 'the wait spent its whole budget although the page matched early')
})

test('a wait that never matches reports the wait instead of failing', async () => {
  const { browser, page } = await started()
  let reads = 0
  page.cdp.answers.set('Accessibility.getFullAXTree', () => {
    reads += 1
    return { nodes: [] }
  })
  const report = await browser.wait({ locator: { text: 'never' } }, { timeoutMs: 30, pollMs: 1 })
  assert.equal(report.matched, false, 'a condition that has not held yet is a result, not an error')
  assert.ok(report.waitedMs >= 30, `it waited ${String(report.waitedMs)} ms of a 30 ms budget`)
  assert.ok(reads >= 2, 'the page was only asked once')
  assert.equal(report.url, 'about:blank')
  assert.equal(typeof report.title, 'string')
})

test('a wait can ask for an element it can actually act on', async () => {
  // The button is on the page the whole time; what changes is whether it can
  // take a press. A wait that counted "on the page" would have returned at once
  // with an element the click is about to refuse — measured 2026-09-29 on a real
  // page whose own copy says "Button becomes enabled 3 seconds after arming".
  const { browser, page } = await started()
  let asked = 0
  page.cdp.answers.set('Runtime.callFunctionOn', () => {
    asked += 1
    return { result: { value: { dis: asked < 3 } } }
  })
  const report = await browser.wait(
    { locator: { role: 'button', name: 'Send' }, enabled: true },
    { timeoutMs: 1_000, pollMs: 1 },
  )
  assert.equal(report.matched, true)
  assert.deepEqual(report.element, { role: 'button', name: 'Send' })
  assert.ok(asked >= 3, `the page was asked whether it can be pressed ${String(asked)} time(s)`)
  assert.equal(report.disabled, undefined, 'a wait that held says nothing about disabled elements')
})

test('a wait for a usable element says when it is there but disabled', async () => {
  const { browser, page } = await started()
  page.cdp.answers.set('Runtime.callFunctionOn', { result: { value: { dis: true } } })
  const report = await browser.wait(
    { locator: { role: 'button', name: 'Send' }, enabled: true },
    { timeoutMs: 20, pollMs: 1 },
  )
  assert.equal(report.matched, false)
  assert.equal(report.matches, 1, 'the element was on the page the whole time')
  assert.equal(report.disabled, 1, 'and the page said it could not be pressed')
})

test('a wait that did not ask for a usable element asks the page nothing extra', async () => {
  const { browser, page } = await started()
  page.cdp.answers.set('Runtime.callFunctionOn', { result: { value: { dis: true } } })
  const report = await browser.wait({ locator: { role: 'button', name: 'Send' } }, { timeoutMs: 20, pollMs: 1 })
  assert.equal(report.matched, true)
  assert.equal(report.disabled, undefined)
  assert.deepEqual(page.cdp.method('Runtime.callFunctionOn'), [], 'a plain wait has no business asking')
})

test('a wait on an address reads the address the page shows', async () => {
  const { browser, page } = await started()
  page.url = 'https://example.test/engine/READY'
  const report = await browser.wait({ url: 'engine/ready' }, { timeoutMs: 100, pollMs: 1 })
  assert.equal(report.matched, true)
  assert.equal(report.url, 'https://example.test/engine/READY')
  assert.equal(report.element, undefined, 'an address condition names no element')
  assert.deepEqual(page.cdp.method('Accessibility.getFullAXTree'), [], 'an address needs no tree')
})

test('a wait on an address that never arrives runs out of time', async () => {
  const { browser } = await started()
  const report = await browser.wait({ url: 'never-here' }, { timeoutMs: 20, pollMs: 1 })
  assert.equal(report.matched, false)
})

test('a fixed wait is a wait with nothing to observe', async () => {
  const { browser, page } = await started()
  const report = await browser.wait({ timeMs: 20 }, { timeoutMs: 1_000, pollMs: 1 })
  assert.equal(report.matched, true)
  // The timer was asked for 20 ms and the report is Date.now() arithmetic around
  // it, which on Windows can come back a millisecond short; what this pins is
  // that a fixed wait really waited rather than returning at once, so the floor
  // sits below the timer instead of on it. (Measured 2026-12-09: an exact `>= 20`
  // failed on roughly one run in three with `it waited 19 ms`.)
  assert.ok(report.waitedMs >= 15, `it waited ${String(report.waitedMs)} ms`)
  assert.deepEqual(page.cdp.method('Accessibility.getFullAXTree'), [], 'a fixed wait asked the page a question')
})

test('a wait refuses to start on a page that is not open', async () => {
  const { browser } = harness()
  await assert.rejects(
    () => browser.wait({ url: 'ready' }, { timeoutMs: 50 }),
    /nothing is open to wait on/,
  )
})

test('a wait carries what the page changed while it waited', async () => {
  const { browser, page } = await started()
  observe(page, 2, {
    changes: [{ kind: 'added', tag: 'div', role: 'status', preview: 'engine starting' }],
  })
  page.cdp.answers.set('Accessibility.getFullAXTree', { nodes: [] })
  const report = await browser.wait({ locator: { text: 'ready' } }, { timeoutMs: 20, pollMs: 1 })
  assert.equal(report.matched, false)
  assert.deepEqual(report.changes, [
    { kind: 'added', tag: 'div', role: 'status', preview: 'engine starting' },
  ], 'what the page did while the caller waited is the answer to "why is it not ready"')
})

test('a selector the page refuses fails the wait instead of polling a typo', async () => {
  const { browser, page } = await started()
  answerSelectors(page, {}, new Set(['$$$']))
  await assert.rejects(
    () => browser.wait({ locator: { selector: '$$$' } }, { timeoutMs: 20, pollMs: 1 }),
    /refused the selector/,
  )
  assert.equal(page.cdp.method('Runtime.evaluate').filter(call => String(call.params['expression']).includes('const selector')).length, 1,
    'the page was asked the same typo again')
})

test('a wait that matches several elements says how many', async () => {
  const { browser, page } = await started()
  page.cdp.answers.set('Accessibility.getFullAXTree', {
    nodes: [
      { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Form' }, childIds: ['2', '3'] },
      { nodeId: '2', role: { value: 'button' }, name: { value: 'Start' }, backendDOMNodeId: 41 },
      { nodeId: '3', role: { value: 'button' }, name: { value: 'Start over' }, backendDOMNodeId: 42 },
    ],
  })
  const report = await browser.wait({ locator: { role: 'button', name: 'Start' } }, { timeoutMs: 100, pollMs: 1 })
  assert.equal(report.matched, true, 'the condition is "such an element is there", and two of them are')
  assert.equal(report.matches, 2, 'the count is what tells the caller a click would be refused as ambiguous')
  assert.deepEqual(report.element, { role: 'button', name: 'Start' })
})

test('a wait matches the element, not the text run inside it', async () => {
  const { browser, page } = await started()
  // The shape a real page produced on 2026-09-29: a button takes its accessible
  // name from its own contents, so the element and the text run under it say the
  // same words. A wait that answered with the run would report something nobody
  // can act on, and one that counted two would report an ambiguity that is not
  // there — and the click that follows would be refused for it.
  page.cdp.answers.set('Accessibility.getFullAXTree', {
    nodes: [
      { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Wait' }, childIds: ['2'] },
      { nodeId: '2', role: { value: 'button' }, name: { value: 'engine ready' }, backendDOMNodeId: 70, childIds: ['2a'] },
      { nodeId: '2a', role: { value: 'StaticText' }, name: { value: 'engine ready' }, backendDOMNodeId: 71 },
    ],
  })
  const report = await browser.wait({ locator: { text: 'engine ready' } }, { timeoutMs: 200, pollMs: 1 })
  assert.equal(report.matched, true)
  assert.equal(report.matches, 1)
  assert.deepEqual(report.element, { role: 'button', name: 'engine ready' })
})

/** A page whose one image is the subject of an attribute wait. */
const IMAGE_TREE = {
  nodes: [
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Post' }, childIds: ['2'] },
    { nodeId: '2', role: { value: 'image' }, name: { value: 'photo' }, backendDOMNodeId: 81 },
  ],
}

/** Two buttons with one name, for the states an index has to pick between. */
const TWO_STARTS = {
  nodes: [
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Instances' }, childIds: ['2', '3'] },
    { nodeId: '2', role: { value: 'button' }, name: { value: 'Start' }, backendDOMNodeId: 41 },
    { nodeId: '3', role: { value: 'button' }, name: { value: 'Start' }, backendDOMNodeId: 42 },
  ],
}

/** The same page after one of the two buttons went away. */
const ONE_START = {
  nodes: [
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Instances' }, childIds: ['2'] },
    { nodeId: '2', role: { value: 'button' }, name: { value: 'Start' }, backendDOMNodeId: 41 },
  ],
}

/** A page whose only text lives in a text field, the way a comment box's draft does. */
const DRAFT_TREE = {
  nodes: [
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Compose' }, childIds: ['2'] },
    {
      nodeId: '2',
      role: { value: 'textbox' },
      name: { value: 'Caption' },
      value: { value: '![Uploading image]' },
      backendDOMNodeId: 91,
    },
  ],
}

/** The same page after the field was cleared. */
const CLEARED_DRAFT_TREE = {
  nodes: [
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Compose' }, childIds: ['2'] },
    { nodeId: '2', role: { value: 'textbox' }, name: { value: 'Caption' }, value: { value: '' }, backendDOMNodeId: 91 },
  ],
}

test('a wait can wait for an element to be gone', async () => {
  const { browser, page } = await started()
  // A placeholder is on the page until the work it stands for finishes, and the
  // answer the caller wants is "it is gone", not "the page has nothing".
  let reads = 0
  page.cdp.answers.set('Accessibility.getFullAXTree', () => {
    reads += 1
    return reads < 3 ? AX_TREE : { nodes: [] }
  })
  const report = await browser.wait({ locator: { text: 'Send' }, absent: true }, { timeoutMs: 1_000, pollMs: 1 })
  assert.equal(report.matched, true)
  assert.equal(report.matches, 0)
  assert.equal(report.element, undefined)
  assert.ok(reads >= 3, `the wait asked the page ${String(reads)} time(s)`)
})

test('a wait that asked for an element to be gone reports that it is still there', async () => {
  const { browser } = await started()
  const report = await browser.wait({ locator: { text: 'Send' }, absent: true }, { timeoutMs: 20, pollMs: 1 })
  assert.equal(report.matched, false)
  assert.equal(report.matches, 1, 'the element the caller wanted gone was on the page the whole time')
})

test('an indexed absent wait is over when that position is gone, not when the page is empty', async () => {
  const { browser, page } = await started()
  let reads = 0
  page.cdp.answers.set('Accessibility.getFullAXTree', () => {
    reads += 1
    return reads < 3 ? TWO_STARTS : ONE_START
  })
  const report = await browser.wait(
    { locator: { role: 'button', name: 'Start', index: 1 }, absent: true },
    { timeoutMs: 1_000, pollMs: 1 },
  )
  assert.equal(report.matched, true)
  assert.equal(report.matches, 1, 'the page still has the other button, which is not what was asked about')
  assert.equal(report.element, undefined)
})

test('an indexed absent wait keeps waiting while that position still matches', async () => {
  const { browser, page } = await started()
  page.cdp.answers.set('Accessibility.getFullAXTree', ONE_START)
  const report = await browser.wait(
    { locator: { role: 'button', name: 'Start', index: 0 }, absent: true },
    { timeoutMs: 20, pollMs: 1 },
  )
  assert.equal(report.matched, false)
  assert.equal(report.matches, 1, 'the position the caller wanted gone still matches')
})

test('a wait can wait for an element to stop being drawn', async () => {
  const { browser, page } = await started()
  // A loading veil is usually hidden rather than removed: the page keeps the
  // node and flips a style, so counting matches would never see it go.
  let asked = 0
  page.cdp.answers.set('Runtime.callFunctionOn', () => {
    asked += 1
    return { result: { value: asked < 2 } }
  })
  const report = await browser.wait(
    { locator: { role: 'button', name: 'Send' }, hidden: true },
    { timeoutMs: 500, pollMs: 1 },
  )
  assert.equal(report.matched, true)
  assert.ok(asked >= 2, `the page was asked whether it is drawn ${String(asked)} time(s)`)
})

test('a hidden wait is over when the element is gone', async () => {
  const { browser, page } = await started()
  page.cdp.answers.set('Accessibility.getFullAXTree', { nodes: [] })
  const report = await browser.wait({ locator: { text: 'Send' }, hidden: true }, { timeoutMs: 100, pollMs: 1 })
  assert.equal(report.matched, true)
  assert.deepEqual(page.cdp.method('Runtime.callFunctionOn'), [], 'a gone element has no drawing to ask about')
})

test('a wait for a hidden element says how many matches are still drawn', async () => {
  const { browser, page } = await started()
  page.cdp.answers.set('Runtime.callFunctionOn', { result: { value: true } })
  const report = await browser.wait(
    { locator: { role: 'button', name: 'Send' }, hidden: true },
    { timeoutMs: 20, pollMs: 1 },
  )
  assert.equal(report.matched, false)
  assert.equal(report.matches, 1)
  assert.equal(report.visible, 1)
})

test('a page that cannot say whether an element is drawn is asked again, not believed', async () => {
  const { browser, page } = await started()
  // A node replaced between the tree read and the question answers nothing.
  // Reporting "hidden" there would let the caller proceed while the element is
  // still on screen, so the wait keeps asking.
  page.cdp.answers.set('Runtime.callFunctionOn', { result: {} })
  const report = await browser.wait(
    { locator: { text: 'Send' }, hidden: true },
    { timeoutMs: 20, pollMs: 1 },
  )
  assert.equal(report.matched, false, 'an unanswered drawing question was taken as hidden')
})

test('an indexed hidden wait asks about that element alone', async () => {
  const { browser, page } = await started()
  page.cdp.answers.set('Accessibility.getFullAXTree', TWO_STARTS)
  page.cdp.answers.set('DOM.resolveNode', (params: Record<string, unknown>) => ({
    object: { objectId: `node-${String(params['backendNodeId'])}` },
  }))
  page.cdp.answers.set('Runtime.callFunctionOn', (params: Record<string, unknown>) => ({
    result: { value: params['objectId'] !== 'node-42' },
  }))
  const report = await browser.wait(
    { locator: { role: 'button', name: 'Start', index: 1 }, hidden: true },
    { timeoutMs: 200, pollMs: 1 },
  )
  assert.equal(report.matched, true)
  const asked = page.cdp.method('DOM.resolveNode').map(call => call.params['backendNodeId'])
  assert.ok(asked.length > 0, 'the wait never asked the page about a drawing')
  assert.deepEqual([...new Set(asked)], [42], 'the wait asked about an element nobody named')
})

test('the hidden probe covers every way a page hides an element', async () => {
  const { browser, page } = await started()
  page.cdp.answers.set('Runtime.callFunctionOn', { result: { value: false } })
  await browser.wait({ locator: { role: 'button', name: 'Send' }, hidden: true }, { timeoutMs: 100, pollMs: 1 })
  const probe = String(page.cdp.method('Runtime.callFunctionOn').at(-1)?.params['functionDeclaration'])
  // Each of these is a way a real page hides something, and a wait that only
  // counted matches would report none of them.
  assert.match(probe, /getBoundingClientRect/)
  assert.match(probe, /display === 'none'/)
  assert.match(probe, /visibility === 'hidden' \|\| style\.visibility === 'collapse'/)
  assert.match(probe, /Number\(style\.opacity\) === 0/)
  assert.match(probe, /node\.hidden === true/)
  // A hidden shadow host is not an ancestor element, so the walk crosses hosts.
  assert.match(probe, /getRootNode/)
})

test('a wait can wait for a src to stop being a blob: URL', async () => {
  const { browser, page } = await started()
  page.cdp.answers.set('Accessibility.getFullAXTree', IMAGE_TREE)
  let asked = 0
  page.cdp.answers.set('Runtime.callFunctionOn', () => {
    asked += 1
    return { result: { value: asked < 3 ? 'blob:https://example.test/1' : 'https://cdn.example.test/1.jpg' } }
  })
  const report = await browser.wait({
    locator: { role: 'image', name: 'photo' },
    attribute: { name: 'src', pattern: /^https:\/\//, notPattern: /^(blob:|data:)/ },
  }, { timeoutMs: 500, pollMs: 1 })
  assert.equal(report.matched, true)
  assert.equal(report.attributeValue, 'https://cdn.example.test/1.jpg')
  assert.deepEqual(report.element, { role: 'image', name: 'photo' })
  assert.ok(asked >= 3, `the attribute was read ${String(asked)} time(s)`)
})

test('a notPattern wait does not pass while the attribute is missing', async () => {
  const { browser, page } = await started()
  page.cdp.answers.set('Accessibility.getFullAXTree', IMAGE_TREE)
  // An <img> whose src has not been set yet is not "no longer a blob:" — a
  // wait that passed here would hand the caller an image that does not exist.
  page.cdp.answers.set('Runtime.callFunctionOn', { result: { value: null } })
  const report = await browser.wait({
    locator: { role: 'image', name: 'photo' },
    attribute: { name: 'src', notPattern: /^(blob:|data:)/ },
  }, { timeoutMs: 20, pollMs: 1 })
  assert.equal(report.matched, false)
  assert.equal(report.attributeValue, undefined)
  assert.equal(report.matches, 1)
})

test('a wait for an attribute as such is over once the page sets it', async () => {
  const { browser, page } = await started()
  page.cdp.answers.set('Accessibility.getFullAXTree', IMAGE_TREE)
  let asked = 0
  page.cdp.answers.set('Runtime.callFunctionOn', () => {
    asked += 1
    return { result: { value: asked < 2 ? null : 'data:image/png;base64,AAAA' } }
  })
  const report = await browser.wait({
    locator: { role: 'image', name: 'photo' },
    attribute: { name: 'src' },
  }, { timeoutMs: 500, pollMs: 1 })
  assert.equal(report.matched, true)
  assert.equal(report.attributeValue, 'data:image/png;base64,AAAA')
})

test('a pattern and a notPattern are both required', async () => {
  const { browser, page } = await started()
  page.cdp.answers.set('Accessibility.getFullAXTree', IMAGE_TREE)
  // Matches the pattern and fails the notPattern: only the AND is a wait worth
  // having, and a wait that took either rule alone would return here.
  page.cdp.answers.set('Runtime.callFunctionOn', {
    result: { value: 'blob:https://cdn.example.test/1.jpg' },
  })
  const report = await browser.wait({
    locator: { role: 'image', name: 'photo' },
    attribute: { name: 'src', pattern: /cdn\.example\.test/, notPattern: /^blob:/ },
  }, { timeoutMs: 20, pollMs: 1 })
  assert.equal(report.matched, false)
  assert.equal(report.attributeValue, 'blob:https://cdn.example.test/1.jpg')
})

test('an indexed attribute wait reads the attribute of the element it names', async () => {
  const { browser, page } = await started()
  page.cdp.answers.set('Accessibility.getFullAXTree', TWO_STARTS)
  page.cdp.answers.set('DOM.resolveNode', (params: Record<string, unknown>) => ({
    object: { objectId: `node-${String(params['backendNodeId'])}` },
  }))
  page.cdp.answers.set('Runtime.callFunctionOn', (params: Record<string, unknown>) => ({
    result: { value: params['objectId'] === 'node-42' ? 'ready' : 'waiting' },
  }))
  const report = await browser.wait({
    locator: { role: 'button', name: 'Start', index: 1 },
    attribute: { name: 'data-state', pattern: /^ready$/ },
  }, { timeoutMs: 200, pollMs: 1 })
  assert.equal(report.matched, true)
  assert.equal(report.attributeValue, 'ready')
  const asked = page.cdp.method('DOM.resolveNode').map(call => call.params['backendNodeId'])
  assert.ok(asked.length > 0, 'the attribute was never read')
  assert.deepEqual([...new Set(asked)], [42], 'the wait read an attribute of an element nobody named')
})

test('an absent wait on a selector is over when the page stops answering it', async () => {
  const { browser, page } = await started()
  let reads = 0
  // The page's own walk answers with the placeholder twice and then with
  // nothing, which is what removing the element looks like from CSS.
  const matches: Record<string, number[]> = {
    get '#placeholder'() {
      reads += 1
      return reads < 3 ? [90] : []
    },
  }
  answerSelectors(page, matches)
  const report = await browser.wait(
    { locator: { selector: '#placeholder' }, absent: true },
    { timeoutMs: 1_000, pollMs: 1 },
  )
  assert.equal(report.matched, true)
  assert.equal(report.matches, 0)
  assert.ok(reads >= 3, `the selector was resolved ${String(reads)} time(s)`)
})

test('a text wait finds what a text field holds, not only its name', async () => {
  const { browser, page } = await started()
  // A comment box's draft is `value` in the accessibility tree and `value="…"`
  // in a snapshot; before this it was the one piece of a page's text a caller
  // could read but not name.
  page.cdp.answers.set('Accessibility.getFullAXTree', DRAFT_TREE)
  const report = await browser.wait({ locator: { text: 'Uploading' } }, { timeoutMs: 200, pollMs: 1 })
  assert.equal(report.matched, true)
  assert.deepEqual(report.element, { role: 'textbox', name: 'Caption' })
})

test('a text wait can wait for a text field to stop holding something', async () => {
  const { browser, page } = await started()
  let reads = 0
  page.cdp.answers.set('Accessibility.getFullAXTree', () => {
    reads += 1
    return reads < 3 ? DRAFT_TREE : CLEARED_DRAFT_TREE
  })
  const report = await browser.wait(
    { locator: { text: 'Uploading image' }, absent: true },
    { timeoutMs: 1_000, pollMs: 1 },
  )
  assert.equal(report.matched, true)
  assert.equal(report.matches, 0)
})

test('a click that navigates reports the address it landed on, not the one it left', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  page.cdp.answers.set('Input.dispatchMouseEvent', (params: Record<string, unknown>) => {
    if (params['type'] === 'mouseReleased') {
      page.url = 'https://example.test/trending?since=weekly'
      page.emit('framenavigated')
    }
    return {}
  })
  const report = await browser.click('e2')
  assert.equal(report.url, 'https://example.test/trending?since=weekly')
  assert.ok(report.changed.includes('url'), `changed was ${report.changed.join(', ')}`)
})

test('a click the page says would be received by something else is refused', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  page.cdp.answers.set('Runtime.callFunctionOn', {
    result: { value: { ...PRESS, mine: false, over: { role: 'generic', name: 'View all solutions' } } },
  })
  await assert.rejects(
    () => browser.click('e2'),
    /would be received by generic "View all solutions", not button "Send".*force: true/,
  )
  assert.deepEqual(pointerCalls(page), [], 'a refused click was dispatched anyway')
})

test('a forced click goes out even when the page says something else receives it', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  page.cdp.answers.set('Runtime.callFunctionOn', {
    result: { value: { ...PRESS, mine: false, over: { role: 'generic', name: 'View all solutions' } } },
  })
  const report = await browser.click('e2', { force: true })
  assert.deepEqual(report.obstructed, { role: 'generic', name: 'View all solutions' })
  assert.equal(pointerCalls(page).length, 3)
})

test('a click that lands on the element itself reports no obstruction', async () => {
  const { browser } = await started()
  await browser.snapshot()
  const report = await browser.click('e2')
  assert.equal(report.obstructed, undefined)
})

/**
 * Answer a click that the page says something else would receive, with the
 * element that would receive it left in the page slot the probe writes.
 * @param page - the fake page to answer on.
 * @param over - the obstruction the page names.
 * @param options - whether the DOM agent can resolve the slot's handle.
 */
function answerObstruction(
  page: FakePage,
  over: { role: string; name: string },
): void {
  page.cdp.answers.set('Runtime.callFunctionOn', {
    result: { value: { ...PRESS, mine: false, over } },
  })
  page.cdp.answers.set('Runtime.evaluate', (params: Record<string, unknown>) => {
    const expression = String(params['expression'] ?? '')
    if (expression.includes('performance.timeOrigin')) {
      return { result: { value: { url: page.url, title: `title of ${page.url}`, origin: OBSERVED_ORIGIN } } }
    }
    if (expression === 'globalThis.__dshIntercepted') {
      return { result: { type: 'object', objectId: 'intercept-1' } }
    }
    return { result: { value: 'evaluated' } }
  })
  page.cdp.answers.set('DOM.describeNode', { node: { backendNodeId: 77 } })
}

test('a refused click names the element that would receive it, with its ref', async () => {
  // The role and name say why the click was refused; the ref is what lets the
  // caller act on the obstruction its next call — close the menu, dismiss the
  // overlay — instead of taking a snapshot to find it again.
  const { browser, page } = await started()
  await browser.snapshot()
  answerObstruction(page, { role: 'generic', name: 'Say something' })
  await assert.rejects(
    () => browser.click('e2'),
    /received by generic "Say something" \[ref=e3\], not button "Send"/,
  )
  const read = page.cdp.method('Runtime.evaluate')
    .find(call => String(call.params['expression']) === 'globalThis.__dshIntercepted')
  assert.equal(read?.params['returnByValue'], false, 'the slot was read as a value instead of a handle')
  assert.deepEqual(page.cdp.method('DOM.describeNode')[0]?.params, { objectId: 'intercept-1' })
  // The slot is cleared once read, so the next action cannot act on it by accident.
  assert.ok(
    page.cdp.method('Runtime.evaluate').some(call => String(call.params['expression']) === 'globalThis.__dshIntercepted = null'),
    'the page slot was left pointing at the obstruction',
  )
})

test('a forced click through an obstruction reports what received it and its ref', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  answerObstruction(page, { role: 'generic', name: 'Say something' })
  const report = await browser.click('e2', { force: true })
  assert.deepEqual(report.obstructed, { role: 'generic', name: 'Say something', ref: 'e3' })
  assert.equal(pointerCalls(page).length, 3)
})

test('an obstruction the DOM agent can no longer describe keeps its role and name', async () => {
  // The page may have removed the overlay between the hit test and the describe
  // call; a missing ref is the smaller loss, not a reason to fail the click.
  const { browser, page } = await started()
  await browser.snapshot()
  answerObstruction(page, { role: 'generic', name: 'Say something' })
  page.cdp.failWith('DOM.describeNode', 'No node with given id')
  const message = await browser.click('e2').catch((error: Error) => error.message)
  assert.match(String(message), /received by generic "Say something", not button "Send"/)
  assert.equal(String(message).includes('[ref='), false, 'a ref was invented for a node the page could not describe')
})

test('a click on a point outside the viewport is refused, forced or not', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  // What the page says when its own coordinates put the point above the fold —
  // the shape of the scrolled-page bug this replaced, where the press went out
  // at y = -1589 and the report still called it a click.
  page.cdp.answers.set('Runtime.callFunctionOn', {
    result: { value: { ...PRESS, x: 440, y: -1589, inView: false, mine: false } },
  })
  await assert.rejects(() => browser.click('e2'), /outside the viewport/)
  await assert.rejects(() => browser.click('e2', { force: true }), /outside the viewport/)
  assert.deepEqual(pointerCalls(page), [])
})

test('a click the page says the element is disabled is refused, force or not', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  // Measured 2026-09-29: a real disabled button answered `Clicked button
  // "Submit"` and the page ignored the press, while the sibling refusal for
  // typing has named "it is disabled" since the round before. `force` is about
  // what receives the press, so it does not turn this verdict off.
  page.cdp.answers.set('Runtime.callFunctionOn', { result: { value: { ...PRESS, dis: true } } })
  await assert.rejects(
    () => browser.click('e2'),
    /button "Send" is disabled.*nothing was clicked.*force does not bypass this/,
  )
  await assert.rejects(() => browser.click('e2', { force: true }), /is disabled/)
  assert.deepEqual(pointerCalls(page), [], 'a refused click was dispatched anyway')
})

test('a click is not turned into a refusal when the page said nothing about it', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  // The field is absent rather than false in every answer that predates it, and
  // an answer this plugin cannot read is not evidence that the element is dead.
  page.cdp.answers.set('Runtime.callFunctionOn', { result: { value: { ...PRESS, dis: 'yes' } } })
  const report = await browser.click('e2')
  assert.equal(report.element?.name, 'Send')
  assert.equal(pointerCalls(page).length, 3)
})

test('a click reads a moving element again instead of pressing where it was', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  let asked = 0
  page.cdp.answers.set('Runtime.callFunctionOn', () => {
    asked += 1
    return { result: { value: { ...PRESS, x: asked === 1 ? 20 : 40, moved: asked === 1 } } }
  })
  await browser.click('e2')
  assert.equal(asked, 2, 'the element was pressed on a box it had already left')
  assert.deepEqual(pointerCalls(page)[1], { type: 'mousePressed', x: 40, y: 30, button: 'left', clickCount: 1 })
})

test('a point the page will not describe still gets its click', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  page.cdp.failWith('DOM.resolveNode', 'No node with given id')
  const report = await browser.click('e2')
  assert.equal(report.obstructed, undefined)
  // The box CDP reports is already in the coordinates input is dispatched in,
  // so the fallback uses it exactly as it comes.
  assert.deepEqual(page.cdp.method('DOM.getContentQuads').at(-1)?.params, { backendNodeId: 31 })
  assert.deepEqual(pointerCalls(page)[1], { type: 'mousePressed', x: 20, y: 30, button: 'left', clickCount: 1 })
})

test('typing reports the element it typed into', async () => {
  const { browser } = await started()
  await browser.snapshot()
  const report = await browser.type('e1', 'a@b.c')
  assert.deepEqual(report.element, { role: 'textbox', name: 'Email' })
})

test('an action the page never answered reports that it could not settle', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  observe(page, 0, { settled: false })
  const report = await browser.click('e2')
  assert.equal(report.settled, false)
  assert.deepEqual([...report.changed], [])
})

test('navigate reports the address and title it landed on', async () => {
  const { browser } = await started()
  const report = await browser.navigate('https://example.test/next')
  assert.equal(report.url, 'https://example.test/next')
  assert.equal(report.title, 'title of https://example.test/next')
  assert.ok(report.changed.includes('url'))
})

test('a click that replaced the document says so even when nothing else changed', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  // A form POST that answers with the same page replaces the document and
  // changes neither the address nor the title — measured 2026-09-29 on a real
  // login form, where the report claimed a title change that never happened
  // and said nothing about the replacement.
  let reads = 0
  page.cdp.answers.set('Runtime.evaluate', (params: Record<string, unknown>) => {
    const expression = String(params['expression'])
    if (expression.includes('MutationObserver')) return { result: { value: 0 } }
    if (expression.includes('__dshSettle')) {
      return { result: { value: { mutations: 0, settled: true, changes: [], omitted: 0 } } }
    }
    if (expression.includes('performance.timeOrigin')) {
      reads += 1
      return {
        result: {
          value: {
            url: page.url,
            title: `title of ${page.url}`,
            origin: reads === 1 ? OBSERVED_ORIGIN : REPLACED_ORIGIN,
          },
        },
      }
    }
    return { result: { value: 'evaluated' } }
  })
  const report = await browser.click('e2')
  assert.deepEqual([...report.changed], ['document'], 'the only change was the document itself')
})

test('a state read waits for the document instead of printing a placeholder', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  // What the protocol's convenience answers while a document replaces itself:
  // `Loading <url>` — its own placeholder for "the evaluation could not run"
  // (measured 2026-09-29). The report carries the title the page gives, or
  // none; never one it invented.
  let reads = 0
  page.cdp.answers.set('Runtime.evaluate', (params: Record<string, unknown>) => {
    const expression = String(params['expression'])
    if (expression.includes('MutationObserver')) return { result: { value: 0 } }
    if (expression.includes('__dshSettle')) {
      return { result: { value: { mutations: 0, settled: true, changes: [], omitted: 0 } } }
    }
    if (expression.includes('performance.timeOrigin')) {
      reads += 1
      if (reads === 1) {
        throw new Error('Execution context was destroyed, most likely because of a navigation')
      }
      return {
        result: { value: { url: page.url, title: 'The Internet', origin: OBSERVED_ORIGIN } },
      }
    }
    return { result: { value: 'evaluated' } }
  })
  const report = await browser.click('e2')
  assert.equal(report.title, 'The Internet')
  assert.equal(report.url, page.url)
})

test('a click that opens a tab reports the tab, not the page it left behind', async () => {
  const { browser, launch, page } = await started()
  await browser.snapshot()
  const first = launch.browsers[0]
  assert.ok(first !== undefined)
  // The tab opens while the action is settling, the way a real `window.open`
  // lands a beat after the press returns (measured 2026-09-29: two of three
  // such clicks described the page they left behind).
  page.cdp.answers.set('Runtime.callFunctionOn', () => {
    void first.openPage('https://example.test/opened')
    return { result: { value: PRESS } }
  })
  const report = await browser.click('e2')
  assert.equal(report.url, 'https://example.test/opened')
  assert.deepEqual([...report.changed], ['url', 'title', 'document'])
})

test('a frame\u2019s content is in the snapshot and acts like any other element', async () => {
  const { browser, page } = await started()
  // Chrome answers the page-level tree with the iframe element carrying no
  // children (measured 2026-09-29 on a same-origin pair); the frame's own tree
  // is a separate answer, and the splice is what puts its control in front of
  // the caller.
  // The fake is the real shape: a `Page.Frame` names itself `id`, and Chrome
  // has no `frameId` (measured 2026-09-29). Written the other way this fixture
  // — and the source it was copied from — agreed with each other and disagreed
  // with the browser, which is how the splice stayed broken with the suite green.
  page.cdp.answers.set('Page.getFrameTree', {
    frameTree: { frame: { id: 'root' }, childFrames: [{ frame: { id: 'f1' } }] },
  })
  page.cdp.answers.set('Accessibility.getFullAXTree', (params: Record<string, unknown>) => (
    params['frameId'] === 'f1' ? FRAME_TREE : AX_TREE_WITH_FRAME
  ))
  page.cdp.answers.set('DOM.getFrameOwner', { backendNodeId: 41 })
  const snapshot = await browser.snapshot()
  const ref = /button "CLick Me" \[ref=(e\d+)\]/.exec(snapshot.text)?.[1]
  assert.ok(ref !== undefined, `the frame\u2019s control had no ref: ${snapshot.text}`)
  // Acting on the ref goes through the same protocol path any element's does.
  const report = await browser.click(ref)
  assert.deepEqual(report.element, { role: 'button', name: 'CLick Me' })
  assert.equal(page.cdp.method('Input.dispatchMouseEvent').length, 3)
})

test('an evaluation that awaits at the top level is retried in REPL mode', async () => {
  const { browser, page } = await started()
  page.cdp.answers.set('Runtime.evaluate', (params: Record<string, unknown>) => {
    if (params['replMode'] !== true) {
      throw new Error('SyntaxError: await is only valid in async functions and the top level bodies of modules')
    }
    return { result: { value: 42 } }
  })
  assert.equal(await browser.evaluate('await Promise.resolve(42)'), 42)
  const calls = page.cdp.method('Runtime.evaluate')
  assert.equal(calls.length, 2)
  assert.equal(calls[0]?.params['replMode'], undefined, 'the first attempt skipped the plain form')
  assert.equal(calls[1]?.params['replMode'], true)
})

test('a function evaluated on the page is called rather than answered as {}', async () => {
  const { browser, page } = await started()
  // What a real `() => 1` answers with: a function is not a value, so it comes
  // back as `{}` unless something calls it.
  page.cdp.answers.set('Runtime.evaluate', {
    result: { type: 'function', className: 'Function', description: '() => 1', objectId: 'fn-1' },
  })
  page.cdp.answers.set('Runtime.callFunctionOn', { result: { value: 1 } })
  assert.equal(await browser.evaluate('() => 1'), 1)
  assert.equal(page.cdp.method('Runtime.callFunctionOn')[0]?.params.objectId, 'fn-1')
})

test('a function with no handle to call is called through its own expression', async () => {
  const { browser, page } = await started()
  page.cdp.answers.set('Runtime.evaluate', (params: Record<string, unknown>) => (
    String(params['expression']) === '(() => 1)()'
      ? { result: { value: 1 } }
      : { result: { type: 'function', description: '() => 1' } }
  ))
  assert.equal(await browser.evaluate('() => 1'), 1)
})

test('an evaluation that fails for another reason is reported once, as it is', async () => {
  const { browser, page } = await started()
  page.cdp.answers.set('Runtime.evaluate', {
    exceptionDetails: { exception: { description: 'TypeError: x is not a function' } },
  })
  await assert.rejects(() => browser.evaluate('await x()'), /x is not a function/)
  assert.equal(page.cdp.method('Runtime.evaluate').length, 1)
})

test('a declaration the page already has is retried in a scope of its own', async () => {
  const { browser, page } = await started()
  // The page's global scope keeps whatever an earlier call declared, so the
  // second `const el` is a SyntaxError before a single statement runs — which is
  // what an agent iterating on one snippet hits, and it reads as if the snippet
  // were wrong.
  page.cdp.answers.set('Runtime.evaluate', (params: Record<string, unknown>) => (
    String(params['expression']).startsWith('{')
      ? { result: { value: 'scoped' } }
      : {
          exceptionDetails: {
            exception: { description: "SyntaxError: Identifier 'el' has already been declared" },
          },
        }
  ))
  assert.equal(await browser.evaluate('const el = 1; el'), 'scoped')
  const calls = page.cdp.method('Runtime.evaluate')
  assert.equal(calls.length, 2, 'the redeclaration must be retried, not reported')
  assert.match(String(calls[1]?.params['expression']), /^\{\n/)
})

test('a top-level return is retried as an async function body', async () => {
  const { browser, page } = await started()
  // What "run this and give me what it returns" gets on a page: a bare `return`
  // is a statement where only an expression is allowed, so the page refuses the
  // whole snippet before anything runs — while the reference runtime's program
  // form allows exactly this.
  page.cdp.answers.set('Runtime.evaluate', (params: Record<string, unknown>) => (
    String(params['expression']).startsWith('(async () =>')
      ? { result: { value: 'returned' } }
      : { exceptionDetails: { exception: { description: 'SyntaxError: Illegal return statement' } } }
  ))
  assert.equal(await browser.evaluate('const el = document.body; return el.textContent'), 'returned')
  const calls = page.cdp.method('Runtime.evaluate')
  assert.equal(calls.length, 2, 'a top-level return must be retried, not reported')
  assert.equal(calls[1]?.params['expression'], '(async () => {\nconst el = document.body; return el.textContent\n})()')
})

test('a top-level return is retried once, not in a loop', async () => {
  const { browser, page } = await started()
  // The wrapper is the retry, so a page that refuses the wrapped form too has
  // said something about the code; reporting it beats wrapping it again.
  page.cdp.answers.set('Runtime.evaluate', {
    exceptionDetails: { exception: { description: 'SyntaxError: Illegal return statement' } },
  })
  await assert.rejects(() => browser.evaluate('return 1'), /Illegal return statement/)
  assert.equal(page.cdp.method('Runtime.evaluate').length, 2, 'the wrapped form was retried more than once')
})

test('a cancelled call stops the page instead of leaving it busy', async () => {
  const { browser, page } = await started()
  await browser.interrupt()
  assert.equal(page.cdp.method('Page.stopLoading').length, 1, 'a load in flight was not stopped')
  assert.equal(page.cdp.method('Runtime.terminateExecution').length, 1, 'a script was left running')
  assert.equal(browser.status().state, 'ready', 'a browser that answered must be kept')
})

test('a browser that does not answer a cancelled call is dropped for a fresh one', async () => {
  const { browser, launch, page } = await started()
  // A wedged renderer, not a busy one: neither of the two calls that stop it
  // comes back at all.
  page.cdp.answers.set('Page.stopLoading', () => new Promise(() => {}))
  page.cdp.answers.set('Runtime.terminateExecution', () => new Promise(() => {}))
  await browser.interrupt()
  assert.equal(browser.status().state, 'closed', 'a browser that answers nothing is not usable')
  assert.match(browser.status().error ?? '', /did not answer/)
  // The point of dropping it: the next call starts a browser rather than
  // inheriting one that hangs every call from here on.
  await browser.ensure()
  assert.equal(launch.browsers.length, 2)
})

test('a right click presses the right button, so the page sees a context menu request', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  await browser.click('e2', { button: 'right' })
  assert.deepEqual(pointerCalls(page).slice(1), [
    { type: 'mousePressed', x: 20, y: 30, button: 'right', clickCount: 1 },
    { type: 'mouseReleased', x: 20, y: 30, button: 'right', clickCount: 1 },
  ])
})

test('a double click sends the two press-release pairs a browser sends', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  await browser.click('e2', { double: true })
  // The second pair carries click count 2, which is what makes the page treat
  // the two as one double click rather than two clicks.
  assert.deepEqual(pointerCalls(page).slice(1), [
    { type: 'mousePressed', x: 20, y: 30, button: 'left', clickCount: 1 },
    { type: 'mouseReleased', x: 20, y: 30, button: 'left', clickCount: 1 },
    { type: 'mousePressed', x: 20, y: 30, button: 'left', clickCount: 2 },
    { type: 'mouseReleased', x: 20, y: 30, button: 'left', clickCount: 2 },
  ])
})

test('a key pressed with no element goes to wherever the page has focus', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  await browser.press('Escape')
  // Pressing a key is not typing: naming no element leaves the focus alone and
  // replaces nothing, which is what makes Escape close a menu the page opened.
  assert.deepEqual(page.cdp.method('DOM.focus'), [], 'a key press moved the focus')
  assert.deepEqual(page.cdp.method('Input.insertText'), [], 'a key press inserted text')
  assert.deepEqual(
    page.cdp.method('Input.dispatchKeyEvent').map(call => call.params['type']),
    ['rawKeyDown', 'keyUp'],
  )
})

test('a chord pressed with no element carries its modifiers', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  await browser.press('Control+A')
  const events = page.cdp.method('Input.dispatchKeyEvent').map(call => call.params)
  assert.equal(events[0]?.['modifiers'], 2)
  assert.equal(events[0]?.['key'], 'a')
})

test('a dialog a click opens is answered, reported, and never left open', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  let opened: ReturnType<FakePage['dialog']> | undefined
  page.cdp.answers.set('Input.dispatchMouseEvent', (params: Record<string, unknown>) => {
    if (params['type'] === 'mousePressed') opened = page.dialog('confirm', 'Delete this item?')
    return {}
  })
  const report = await browser.click('e2')
  // A page that never gets an answer never runs again, so leaving it open is
  // not an option; dismissing is the answer that changes nothing, and the
  // report is what stops it from being invisible.
  assert.equal(opened?.handled, 'dismissed')
  assert.deepEqual(report.dialogs, [{
    type: 'confirm',
    message: 'Delete this item?',
    defaultValue: '',
    handled: 'dismissed',
  }])
  assert.deepEqual(report.changed, ['dialog'], 'the dialog was not reported as the change it was')
})

test('a call that declares it will accept answers the dialog that way', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  let opened: ReturnType<FakePage['dialog']> | undefined
  page.cdp.answers.set('Input.dispatchMouseEvent', (params: Record<string, unknown>) => {
    if (params['type'] === 'mousePressed') opened = page.dialog('confirm', 'Delete this item?')
    return {}
  })
  const report = await browser.click('e2', { dialog: { action: 'accept' } })
  assert.equal(opened?.handled, 'accepted')
  assert.equal(report.dialogs?.[0]?.handled, 'accepted')
})

test('a prompt is accepted with the text the call declared', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  let opened: ReturnType<FakePage['dialog']> | undefined
  page.cdp.answers.set('Input.dispatchMouseEvent', (params: Record<string, unknown>) => {
    if (params['type'] === 'mousePressed') opened = page.dialog('prompt', 'Your name?', 'Anonymous')
    return {}
  })
  const report = await browser.click('e2', { dialog: { action: 'accept', text: 'Ada' } })
  assert.equal(opened?.answer, 'Ada')
  assert.equal(report.dialogs?.[0]?.answer, 'Ada')
  assert.equal(report.dialogs?.[0]?.defaultValue, 'Anonymous')
})

test('a dialog opened while the page is idle is kept until a tool reports it', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  page.dialog('alert', 'Your session is expiring')
  const reported = browser.takeDialogs()
  assert.deepEqual(reported.map(dialog => dialog.message), ['Your session is expiring'])
  assert.equal(reported[0]?.handled, 'dismissed', 'an unannounced dialog must still be answered')
  assert.deepEqual(browser.takeDialogs(), [], 'the same dialog was reported twice')
})

test('a call that met no dialog carries no dialogs and no dialog change', async () => {
  const { browser } = await started()
  await browser.snapshot()
  const report = await browser.click('e2')
  assert.equal(report.dialogs, undefined)
  assert.deepEqual(report.changed, [])
})

test('a snapshot asked for boxes prints where each element is, in viewport pixels', async () => {
  const { browser, page } = await started()
  page.cdp.answers.set('DOM.getContentQuads', (params: Record<string, unknown>) => (
    params['backendNodeId'] === 21
      ? { quads: [[100, 200, 300, 200, 300, 240, 100, 240]] }
      : { quads: [[100, 300, 180, 300, 180, 330, 100, 330]] }
  ))
  const snapshot = await browser.snapshot({ boxes: true })
  assert.match(snapshot.text, /- textbox "Email" \[ref=e1\] box=100,200 200x40/)
  assert.match(snapshot.text, /- button "Send" \[ref=e2\] box=100,300 80x30/)
  // Asking where the elements are must not spend or renumber the page's refs.
  assert.equal(snapshot.refs.get('e1'), 21)
  assert.equal(snapshot.refs.get('e2'), 31)
})

test('a snapshot asked for a query and for boxes asks the page only about what it prints', async () => {
  const { browser, page } = await started()
  const snapshot = await browser.snapshot({ find: 'Send', boxes: true })
  assert.match(snapshot.text, /button "Send"/)
  assert.doesNotMatch(snapshot.text, /Email/)
  const asked = page.cdp.method('DOM.getContentQuads').map(call => call.params['backendNodeId'])
  assert.deepEqual([...new Set(asked)], [31], 'a box was measured for an element the snapshot does not print')
})

test('a snapshot narrowed by a query still names refs the page can be acted on with', async () => {
  const { browser, page } = await started()
  const snapshot = await browser.snapshot({ find: 'Send' })
  const ref = /\[ref=(e\d+)\]/.exec(snapshot.text)?.[1]
  assert.ok(ref !== undefined, 'the match carried no ref to click')
  await browser.click(ref)
  assert.equal(page.cdp.method('Input.dispatchMouseEvent').length, 3)
})

test('the pane is handed the text a copy in the page would take', async () => {
  const { browser, page } = await started()
  page.cdp.answers.set('Runtime.evaluate', { result: { value: 'alpha beta' } })
  assert.equal(await browser.selectionText(), 'alpha beta')
  const expression = String(page.cdp.method('Runtime.evaluate')[0]?.params['expression'])
  // The focused control's own range comes first: in a text field the document
  // selection is usually collapsed, and the field's range is what a copy takes.
  assert.match(expression, /selectionStart/u)
  assert.match(expression, /getSelection/u)
})

test('a page with nothing selected reports no text', async () => {
  const { browser, page } = await started()
  page.cdp.answers.set('Runtime.evaluate', { result: { value: '' } })
  assert.equal(await browser.selectionText(), '')
  // A page that answered something that is not a string must not become the word
  // "undefined" on the user's clipboard.
  page.cdp.answers.set('Runtime.evaluate', { result: {} })
  assert.equal(await browser.selectionText(), '')
})

/**
 * A page with the shape a ref cannot express: one control name used twice, in
 * two places that only their ancestors tell apart.
 */
const AMBIGUOUS_TREE = {
  nodes: [
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Instances' }, childIds: ['2', '3'] },
    { nodeId: '2', role: { value: 'region' }, name: { value: 'Running' }, childIds: ['2a'] },
    { nodeId: '2a', role: { value: 'button' }, name: { value: 'Stop' }, backendDOMNodeId: 61 },
    { nodeId: '3', role: { value: 'region' }, name: { value: 'Idle' }, childIds: ['3a'] },
    { nodeId: '3a', role: { value: 'button' }, name: { value: 'Stop' }, backendDOMNodeId: 62 },
  ],
}

/**
 * Answer the protocol a CSS selector resolution makes.
 *
 * The page walks the selector itself (see `selectorProbe`), so the fake answers
 * the way a real page would: the walk leaves its matches in the page's slot and
 * answers with the count, each match is handed back as a handle one at a time,
 * and a node id doubles as the backend node id here, which is what maps a match
 * back to the accessibility tree the tree-shaped assertions use.
 * @param page - the fake page to answer on.
 * @param matches - selector to the node ids it matches; an absent selector matches nothing.
 * @param refused - selectors the page cannot parse, which throw the way a real
 * page throws at `querySelector`.
 */
function answerSelectors(page: FakePage, matches: Record<string, number[]>, refused: ReadonlySet<string> = new Set()): void {
  let current: number[] = []
  page.cdp.answers.set('Runtime.evaluate', (params: Record<string, unknown>) => {
    const expression = String(params['expression'] ?? '')
    if (expression.includes('performance.timeOrigin')) {
      return {
        result: { value: { url: page.url, title: `title of ${page.url}`, origin: OBSERVED_ORIGIN } },
      }
    }
    const embedded = /const selector = ("(?:[^"\\]|\\.)*")/.exec(expression)
    if (embedded !== null) {
      const selector = JSON.parse(embedded[1]) as string
      if (refused.has(selector)) {
        throw new Error(`SyntaxError: Failed to execute 'querySelector': '${selector}' is not a valid selector`)
      }
      current = matches[selector] ?? []
      return { result: { value: current.length } }
    }
    const handle = /^globalThis\.__dshMatches\[(\d+)\]$/.exec(expression)
    if (handle !== null) return { result: { objectId: `handle-${handle[1]}` } }
    return { result: { value: 'evaluated' } }
  })
  page.cdp.answers.set('DOM.describeNode', (params: Record<string, unknown>) => {
    const index = Number(/^handle-(\d+)$/.exec(String(params['objectId'] ?? ''))?.[1] ?? -1)
    return { node: { backendNodeId: current[index], nodeName: 'DIV' } }
  })
}

test('a role-and-name locator clicks the element the matching ref named', async () => {
  const byRef = await started()
  await byRef.browser.snapshot()
  await byRef.browser.click('e2')

  const byLocator = await started()
  const report = await byLocator.browser.click({ role: 'button', name: 'Send' })

  assert.deepEqual(pointerCalls(byLocator.page), pointerCalls(byRef.page), 'the two ways to name one element pressed different points')
  assert.deepEqual(report.element, { role: 'button', name: 'Send' })
})

test('a locator that matches two elements refuses instead of choosing one', async () => {
  const { browser, page } = await started()
  page.cdp.answers.set('Accessibility.getFullAXTree', AMBIGUOUS_TREE)
  await assert.rejects(() => browser.click({ role: 'button', name: 'Stop' }), (error: Error) => {
    assert.match(error.message, /matches 2 elements/)
    // The ancestors are the whole point of the refusal: without them the list
    // is two identical lines and the caller has learned nothing.
    assert.match(error.message, /region "Running"/)
    assert.match(error.message, /region "Idle"/)
    return true
  })
  assert.deepEqual(pointerCalls(page), [], 'an ambiguous locator clicked something')
})

test('an index picks which of several matches a locator names', async () => {
  // Without one the call is still refused: adding the index did not turn the
  // strict default into "quietly choose the first one".
  const strict = await started()
  strict.page.cdp.answers.set('Accessibility.getFullAXTree', AMBIGUOUS_TREE)
  await assert.rejects(
    () => strict.browser.click({ role: 'button', name: 'Stop' }),
    /matches 2 elements/,
  )

  for (const [index, backendNodeId] of [[0, 61], [1, 62]] as const) {
    const { browser, page } = await started()
    page.cdp.answers.set('Accessibility.getFullAXTree', AMBIGUOUS_TREE)
    const report = await browser.click({ role: 'button', name: 'Stop', index })
    assert.deepEqual(report.element, { role: 'button', name: 'Stop' })
    // The element that was pressed is the one at that position: `Stop` in the
    // Running region is 0 and the one in Idle is 1, in the order the refusal
    // lists them. The scroll call is the press path's, once per click.
    assert.deepEqual(
      page.cdp.method('DOM.scrollIntoViewIfNeeded').map(call => call.params),
      [{ backendNodeId }],
    )
  }
})

test('an index past the last match is refused with the number of matches', async () => {
  const { browser, page } = await started()
  page.cdp.answers.set('Accessibility.getFullAXTree', AMBIGUOUS_TREE)
  await assert.rejects(() => browser.click({ role: 'button', name: 'Stop', index: 2 }), (error: Error) => {
    assert.match(error.message, /has no element at index 2/)
    assert.match(error.message, /it matches 2 elements/)
    return true
  })
  assert.deepEqual(pointerCalls(page), [], 'an out-of-range index pressed something')
})

test('a negative index is refused rather than counted from the end', async () => {
  const { browser, page } = await started()
  page.cdp.answers.set('Accessibility.getFullAXTree', AMBIGUOUS_TREE)
  await assert.rejects(() => browser.click({ role: 'button', name: 'Stop', index: -1 }), /0-based/)
  assert.deepEqual(pointerCalls(page), [])
})

test('an index picks a match a CSS selector found, in the page\'s own order', async () => {
  const { browser, page } = await started()
  page.cdp.answers.set('Accessibility.getFullAXTree', AMBIGUOUS_TREE)
  answerSelectors(page, { button: [61, 62] })
  const report = await browser.click({ selector: 'button', index: 1 })
  assert.deepEqual(report.element, { role: 'button', name: 'Stop' })
  assert.deepEqual(
    page.cdp.method('DOM.scrollIntoViewIfNeeded').map(call => call.params),
    [{ backendNodeId: 62 }],
  )
})

test('a CSS selector with an index past its matches is refused with the count', async () => {
  const { browser, page } = await started()
  page.cdp.answers.set('Accessibility.getFullAXTree', AMBIGUOUS_TREE)
  answerSelectors(page, { button: [61, 62] })
  await assert.rejects(() => browser.click({ selector: 'button', index: 5 }), (error: Error) => {
    assert.match(error.message, /selector "button" has no element at index 5/)
    assert.match(error.message, /it matches 2 elements/)
    return true
  })
  assert.deepEqual(pointerCalls(page), [])
})

test('a locator the page does not answer refuses and points at the snapshot', async () => {
  const { browser, page } = await started()
  await assert.rejects(
    () => browser.click({ role: 'button', name: 'Nope' }),
    /no element matches button "Nope"; check it, or call browser_snapshot/,
  )
  assert.deepEqual(pointerCalls(page), [])
})

test('a CSS selector finds the element at the moment of the action', async () => {
  const { browser, page } = await started()
  answerSelectors(page, { '#send': [31] })
  const report = await browser.click({ selector: '#send' })
  assert.deepEqual(report.element, { role: 'button', name: 'Send' })
  assert.equal(page.cdp.method('Input.dispatchMouseEvent').length, 3)
})

test('a selector that matches nothing is reported by the selector', async () => {
  const { browser, page } = await started()
  answerSelectors(page, {})
  await assert.rejects(() => browser.click({ selector: '#gone' }), /no element matches selector "#gone"/)
  assert.deepEqual(pointerCalls(page), [])
})

test('a selector that matches several elements refuses and lists them', async () => {
  const { browser, page } = await started()
  page.cdp.answers.set('Accessibility.getFullAXTree', AMBIGUOUS_TREE)
  answerSelectors(page, { button: [61, 62] })
  await assert.rejects(() => browser.click({ selector: 'button' }), (error: Error) => {
    assert.match(error.message, /selector "button" matches 2 elements/)
    // Measured 2026-09-29 on the-internet's add/remove page: the same two
    // buttons read as `in RootWebArea "The Internet"` through `text` and as
    // `no named ancestor` through `selector`, because the selector path never
    // asked the tree where its matches sit. The list is the whole reason the
    // refusal is usable, so the same fact has to reach it either way.
    assert.match(error.message, /region "Running"/)
    assert.match(error.message, /region "Idle"/)
    return true
  })
  assert.deepEqual(pointerCalls(page), [])
})

test('a selector whose matches the tree does not describe says that, rather than claiming they have no ancestor', async () => {
  const { browser, page } = await started()
  // Two elements the accessibility tree has no node for: a selector reaches
  // them, and neither "no named ancestor" nor an invented trail is true.
  answerSelectors(page, { '.row': [91, 92] })
  await assert.rejects(() => browser.click({ selector: '.row' }), (error: Error) => {
    assert.match(error.message, /not described by the accessibility tree/)
    assert.doesNotMatch(error.message, /no named ancestor/)
    return true
  })
  assert.deepEqual(pointerCalls(page), [])
})

test('a selector reaches an element the accessibility tree does not describe', async () => {
  const { browser, page } = await started()
  // The helper names every undescribed match by its tag, which is the element
  // the tree has no node for — the tag is the only name there is.
  answerSelectors(page, { '#bare': [99] })
  const report = await browser.click({ selector: '#bare' })
  assert.equal(report.element?.role, 'div')
})

test('a selector the page rejects is reported as a bad selector, not as an empty page', async () => {
  const { browser, page } = await started()
  answerSelectors(page, {}, new Set(['#1bad']))
  // "no element matches" would send the caller looking for another element when
  // what is wrong is the question.
  await assert.rejects(() => browser.click({ selector: '#1bad' }), /refused the selector|not a valid selector/)
})

test('a locator is resolved when the action runs, so a navigation does not invalidate it', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  await browser.navigate('https://example.test/next')
  // A ref names the document it was minted in, and that document is gone…
  await assert.rejects(() => browser.click('e2'), /not a ref from a snapshot of the current page/)
  // …while a locator asks the page in front of it, so no second snapshot is
  // needed. This is the friction a ref-only surface could not answer.
  await browser.click({ role: 'button', name: 'Send' })
  assert.equal(page.cdp.method('Input.dispatchMouseEvent').length, 3)
})

test('a locator types into the element it names', async () => {
  const { browser, page } = await started()
  await browser.type({ role: 'textbox', name: 'Email' }, 'a@b.c')
  assert.deepEqual(page.cdp.method('DOM.focus')[0]?.params, { backendNodeId: 21 })
  assert.deepEqual(page.cdp.method('Input.insertText')[0]?.params, { text: 'a@b.c' })
})

test('a click blocked by a nameless element still says something actionable', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  // Measured 2026-09-24: an SVG icon over a control answers with a role and no
  // name at all, and `svg ""` names nothing the caller can act on.
  page.cdp.answers.set('Runtime.callFunctionOn', {
    result: { value: { ok: true, x: 20, y: 30, moved: false, inView: true, mine: false, over: { role: 'svg', name: '' } } },
  })
  await assert.rejects(() => browser.click('e2'), (error: Error) => {
    assert.doesNotMatch(error.message, /""/, 'a nameless element was quoted as an empty name')
    assert.match(error.message, /svg/)
    assert.match(error.message, /force: true/)
    return true
  })
})

test('the console listener is subscribed before the page can say anything', async () => {
  const { browser, page } = await started()
  // Subscribing at attach time is the whole point: a script that throws while
  // the document loads has already thrown before any tool could ask, so a
  // listener installed by a tool would only ever see a quiet page.
  const enabled = page.cdp.calls
    .filter(call => call.method === 'Runtime.enable' || call.method === 'Log.enable')
    .map(call => call.method)
  assert.deepEqual(enabled.sort(), ['Log.enable', 'Runtime.enable'])
  assert.equal(browser.status().state, 'ready')
  // And asking before anything was said is an empty history, not a failure.
  const report = await browser.pageConsole()
  assert.deepEqual(report.entries, [])
  assert.equal(report.total, 0)
})

test('a console call, an uncaught error, and a browser log entry each arrive as one entry', async () => {
  const { browser, page } = await started()
  page.cdp.emit('Runtime.consoleAPICalled', {
    type: 'error',
    timestamp: 1_700_000_000_000,
    args: [{ type: 'string', value: 'checkout failed' }, { type: 'object', description: 'Object', preview: { description: 'Object', properties: [{ name: 'code', type: 'number', value: 500 }] } }],
    stackTrace: { callFrames: [{ url: 'https://example.test/app.js', lineNumber: 11 }] },
  })
  page.cdp.emit('Runtime.exceptionThrown', {
    timestamp: 1_700_000_001_000,
    exceptionDetails: {
      text: 'Uncaught',
      url: 'https://example.test/app.js',
      lineNumber: 20,
      exception: { description: 'TypeError: x is not a function' },
    },
  })
  page.cdp.emit('Log.entryAdded', {
    entry: {
      source: 'network',
      level: 'error',
      text: 'Failed to load resource: the server responded with a status of 404',
      timestamp: 1_700_000_002_000,
      url: 'https://example.test/missing.js',
    },
  })
  const report = await browser.pageConsole()
  assert.equal(report.total, 3)
  assert.deepEqual(report.entries.map(entry => entry.level), ['error', 'error', 'error'])
  assert.equal(report.entries[0]?.message, 'checkout failed {code: 500}')
  assert.equal(report.entries[0]?.url, 'https://example.test/app.js:12')
  assert.equal(report.entries[1]?.message, 'TypeError: x is not a function')
  assert.equal(report.entries[1]?.url, 'https://example.test/app.js:21')
  // A failed request has no line to name, so the resource is the whole answer.
  assert.equal(report.entries[2]?.url, 'https://example.test/missing.js')
  assert.match(report.entries[2]?.message ?? '', /404/)
  assert.equal(report.entries[0]?.timestamp, new Date(1_700_000_000_000).toISOString())
})

test('a level the browser spells differently is normalized, and the rest reads as log', async () => {
  const { browser, page } = await started()
  for (const [type, expected] of [['warning', 'warn'], ['verbose', 'debug'], ['table', 'log']] as const) {
    page.cdp.emit(type === 'verbose'
      ? 'Log.entryAdded'
      : 'Runtime.consoleAPICalled', type === 'verbose'
      ? { entry: { level: type, text: 'a network detail', timestamp: 1_700_000_000_000 } }
      : { type, timestamp: 1_700_000_000_000, args: [{ type: 'string', value: 'said' }] })
    const report = await browser.pageConsole()
    assert.equal(report.entries.at(-1)?.level, expected, `${type} was not normalized`)
  }
})

test('the console can be narrowed by level and by a substring', async () => {
  const { browser, page } = await started()
  for (const [level, message] of [['log', 'booting'], ['warn', 'slow response'], ['error', 'booting failed']] as const) {
    page.cdp.emit('Runtime.consoleAPICalled', { type: level, timestamp: 1_700_000_000_000, args: [{ type: 'string', value: message }] })
  }
  assert.deepEqual((await browser.pageConsole({ levels: ['error'] })).entries.map(entry => entry.message), ['booting failed'])
  assert.deepEqual((await browser.pageConsole({ filter: 'BOOT' })).entries.map(entry => entry.message), ['booting', 'booting failed'])
  // A filter and a level are one question asked twice, not a union.
  const both = await browser.pageConsole({ levels: ['warn'], filter: 'boot' })
  assert.deepEqual(both.entries, [])
  assert.equal(both.total, 3)
  assert.equal(both.matched, 0)
})

test('a limit keeps the newest entries, and says how many matched', async () => {
  const { browser, page } = await started()
  for (let index = 0; index < 5; index += 1) {
    page.cdp.emit('Runtime.consoleAPICalled', { type: 'log', timestamp: 1_700_000_000_000, args: [{ type: 'string', value: `line ${String(index)}` }] })
  }
  const report = await browser.pageConsole({ limit: 2 })
  // The last thing a page said before it went quiet is what explains the quiet.
  assert.deepEqual(report.entries.map(entry => entry.message), ['line 3', 'line 4'])
  assert.equal(report.matched, 5)
  assert.equal(report.total, 5)
})

test('a new document starts with an empty console, and an embedded frame does not clear it', async () => {
  const { browser, page } = await started()
  page.cdp.emit('Runtime.consoleAPICalled', { type: 'error', timestamp: 1_700_000_000_000, args: [{ type: 'string', value: 'before' }] })
  assert.equal((await browser.pageConsole()).total, 1)
  // An iframe navigating on its own has not replaced the document the caller is
  // reading, so the document's own console is still the document's.
  page.emit('framenavigated', { url: () => 'https://ads.example.test/frame' })
  assert.equal((await browser.pageConsole()).total, 1)
  page.emit('framenavigated', page.frame)
  const after = await browser.pageConsole()
  assert.equal(after.total, 0)
  assert.deepEqual(after.entries, [])
})

test('a page that logs in a loop fills the buffer, and the count says so', async () => {
  const { browser, page } = await started()
  for (let index = 0; index < 205; index += 1) {
    page.cdp.emit('Runtime.consoleAPICalled', { type: 'log', timestamp: 1_700_000_000_000, args: [{ type: 'string', value: `tick ${String(index)}` }] })
  }
  const report = await browser.pageConsole({ limit: 1 })
  assert.equal(report.total, 200, 'the buffer grew past its bound')
  assert.equal(report.dropped, 5)
  // The oldest were dropped, so the newest is the last thing said.
  assert.equal(report.entries[0]?.message, 'tick 204')
})

test('reading a console with nothing open is refused, and does not start a browser', async () => {
  const { browser, launch } = harness()
  await assert.rejects(() => browser.pageConsole(), /nothing is open to read a console from/)
  assert.equal(launch.browsers.length, 0, 'asking about the console started a browser')
})

test('a viewport capture asks for no clip and reports the viewport it was taken at', async () => {
  const { browser, page } = await started()
  const shot = await browser.screenshot()
  assert.deepEqual(shot.width, 1280)
  assert.deepEqual(shot.height, 720)
  assert.equal(shot.element, undefined)
  const asked = page.cdp.method('Page.captureScreenshot')[0]?.params
  assert.equal(asked?.['clip'], undefined, 'a viewport capture asked for a clip')
  assert.equal(asked?.['captureBeyondViewport'], undefined)
})

test('a whole-page capture clips to the document and reaches past the viewport', async () => {
  const { browser, page } = await started()
  const shot = await browser.screenshot({ fullPage: true })
  // Measured 2026-09-29 in `.prove/clip-space-probe.mjs`: a clip is in the
  // page's own pixels, and only `captureBeyondViewport` makes Chrome render the
  // part of the page the window is not showing.
  assert.deepEqual(page.cdp.method('Page.captureScreenshot')[0]?.params['clip'], {
    x: 0,
    y: 0,
    width: 1280,
    height: 1440,
    scale: 1,
  })
  assert.equal(page.cdp.method('Page.captureScreenshot')[0]?.params['captureBeyondViewport'], true)
  assert.equal(shot.width, 1280)
  assert.equal(shot.height, 1440, 'a full-page capture reported the viewport height')
})

test('a scaled display reports a capture as whole pixels, never as a fraction', async () => {
  const { browser, page } = await started()
  // Measured 2026-12-10 on Windows at 125% scaling: the visual viewport is
  // 1236.6667 × 1225.3333 CSS pixels. The size is part of a tool result whose
  // schema declares integers, so the fraction made every capture fail
  // validation even though the JPEG had already been written.
  page.cdp.answers.set('Page.getLayoutMetrics', {
    cssVisualViewport: { clientWidth: 1236.6667, clientHeight: 1225.3333 },
    cssContentSize: { width: 1236.6667, height: 2450.6667 },
  })
  const viewport = await browser.screenshot()
  assert.equal(viewport.width, 1237)
  assert.equal(viewport.height, 1225)
  assert.equal(Number.isInteger(viewport.width) && Number.isInteger(viewport.height), true)
  const whole = await browser.screenshot({ fullPage: true })
  assert.equal(whole.width, 1237)
  assert.equal(whole.height, 2451)
  assert.equal(Number.isInteger(whole.width) && Number.isInteger(whole.height), true)
})

test('an element capture clips to the element, without scrolling the page', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  page.cdp.answers.set('Runtime.callFunctionOn', (params: Record<string, unknown>) => {
    // The first call is the clip probe, which asks for a box rather than a press.
    return String(params['functionDeclaration']).includes('getBoundingClientRect') && String(params['functionDeclaration']).includes('scrollX')
      ? { result: { value: { ok: true, x: 12.4, y: 2601.7, width: 120.2, height: 44.9 } } }
      : { result: { value: PRESS } }
  })
  const shot = await browser.screenshot({ target: 'e2' })
  assert.deepEqual(page.cdp.method('Page.captureScreenshot')[0]?.params['clip'], {
    // Floored at the corner and ceiled at the far edge, so the clip can only grow
    // beyond the element rather than cut a pixel off it.
    x: 12,
    y: 2601,
    width: 121,
    height: 45,
    scale: 1,
  })
  assert.deepEqual(shot.element, { role: 'button', name: 'Send' })
  assert.equal(shot.width, 121)
  assert.equal(shot.height, 45)
  // The element is far below the fold, and nothing scrolled to reach it: a clip
  // is in page pixels, so scrolling would be a change the page can react to for
  // no reason at all.
  assert.deepEqual(page.cdp.method('DOM.scrollIntoViewIfNeeded'), [])
})

test('an element with no box is refused rather than captured as a blank rectangle', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  page.cdp.answers.set('Runtime.callFunctionOn', { result: { value: { ok: false } } })
  await assert.rejects(() => browser.screenshot({ target: 'e2' }), /has no visible box/)
  assert.deepEqual(page.cdp.method('Page.captureScreenshot'), [])
})

test('a select chooses options by value or label, and reports which it chose', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  page.cdp.answers.set('Runtime.callFunctionOn', { result: { value: { kind: 'selected', selected: ['Two'] } } })
  const report = await browser.select('e2', ['Two'])
  assert.deepEqual(report.selected, ['Two'])
  assert.deepEqual(report.element, { role: 'button', name: 'Send' })
  // The reason this exists at all: a native select's options have no box, so a
  // press is the one thing that cannot choose one.
  assert.deepEqual(pointerCalls(page), [], 'a selection was dispatched as a press')
  const probe = String(page.cdp.method('Runtime.callFunctionOn')[0]?.params['functionDeclaration'])
  assert.match(probe, /option\.selected = true/)
  assert.match(probe, /dispatchEvent\(new Event\('change'/)
})

test('a select that matches no option names the options the control has', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  page.cdp.answers.set('Runtime.callFunctionOn', {
    result: { value: { kind: 'missing', missed: ['Three'], choices: ['One', 'Two'] } },
  })
  await assert.rejects(
    () => browser.select('e2', ['Three']),
    /"Three" is not an option of button "Send"[\s\S]*"One", "Two"/,
  )
  assert.deepEqual(pointerCalls(page), [])
})

test('a select on something that is not a select says so instead of pressing it', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  page.cdp.answers.set('Runtime.callFunctionOn', { result: { value: { kind: 'not-select' } } })
  await assert.rejects(() => browser.select('e2', ['Two']), /is not a <select>/)
  assert.deepEqual(pointerCalls(page), [])
})

test('a select the page says is disabled refuses without choosing anything', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  page.cdp.answers.set('Runtime.callFunctionOn', { result: { value: { kind: 'disabled' } } })
  await assert.rejects(() => browser.select('e2', ['Two']), /is disabled, so the page would ignore a selection/)
})

test('a check sets the state and reports the state the control ended in', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  page.cdp.answers.set('Runtime.callFunctionOn', {
    result: { value: { kind: 'set', checked: true, tag: 'input', type: 'checkbox' } },
  })
  const report = await browser.check('e2', true)
  assert.equal(report.checked, true)
  assert.deepEqual(pointerCalls(page), [], 'a state was set by pressing')
  const probe = String(page.cdp.method('Runtime.callFunctionOn')[0]?.params['functionDeclaration'])
  assert.match(probe, /kind: 'not-checkable'/)
})

test('a check on a control that is not a checkbox says what it is instead', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  page.cdp.answers.set('Runtime.callFunctionOn', {
    result: { value: { kind: 'not-checkable', tag: 'button', type: '' } },
  })
  await assert.rejects(() => browser.check('e2', true), /is a button, not a checkbox or radio/)
  assert.deepEqual(pointerCalls(page), [])
})

test('a key pressed with no element says where the focus went', async () => {
  const { browser, page } = await started()
  // The tree marks the focused element, the way Chrome does; the report reads
  // it there so the focus is named the way a snapshot names an element.
  page.cdp.answers.set('Accessibility.getFullAXTree', {
    nodes: [
      {
        nodeId: '1',
        role: { value: 'RootWebArea' },
        name: { value: 'Form' },
        childIds: ['2', '3'],
        // Real shape, measured 2026-09-29: the document carries the state too,
        // and it comes first in the list, so a reader that takes the first
        // marked node answers with the page.
        properties: [{ name: 'focused', value: { value: true } }],
      },
      { nodeId: '2', role: { value: 'textbox' }, name: { value: 'Email' }, backendDOMNodeId: 21 },
      {
        nodeId: '3',
        role: { value: 'link' },
        name: { value: 'GitHub' },
        backendDOMNodeId: 31,
        properties: [{ name: 'focused', value: { value: true } }],
      },
    ],
  })
  const report = await browser.press('Tab')
  assert.deepEqual(report.focused, { role: 'link', name: 'GitHub' })
  assert.equal(report.element, undefined, 'a key with no element claimed to have acted on one')
})

test('a key pressed while only the document has the focus names no element', async () => {
  const { browser, page } = await started()
  // Measured 2026-09-29 in a real tree (`.prove/focus-probe.mjs`): with the focus
  // on the body the RootWebArea still carries `focused` and nothing else does.
  // "The page" is not where a key went, so no element is reported at all.
  page.cdp.answers.set('Accessibility.getFullAXTree', {
    nodes: [
      {
        nodeId: '1',
        role: { value: 'RootWebArea' },
        name: { value: 'Form' },
        childIds: ['2'],
        properties: [{ name: 'focused', value: { value: true } }],
      },
      { nodeId: '2', role: { value: 'textbox' }, name: { value: 'Email' }, backendDOMNodeId: 21 },
    ],
  })
  const report = await browser.press('Tab')
  assert.equal(report.focused, undefined, 'the document was reported as the focused element')
})

test('a dialog that was already open is not reported as this call\u2019s own', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  // The pane's own user opened it, and the default policy answered it before
  // any tool call ran; reporting it as the call's would claim an action that
  // never happened.
  page.dialog('confirm', 'Discard changes?')
  await browser.snapshot()
  const reported = browser.takeDialogs()
  assert.equal(reported[0]?.message, 'Discard changes?')
  assert.equal(reported[0]?.earlier, true, 'a dialog from before the call was claimed by it')
})

test('an ambiguous locator hands back a ref for every candidate it lists', async () => {
  const { browser, page } = await started()
  page.cdp.answers.set('Accessibility.getFullAXTree', AMBIGUOUS_TREE)
  answerSelectors(page, { button: [61, 62] })
  await assert.rejects(() => browser.click({ selector: 'button' }), (error: Error) => {
    // Two candidates with the same role and the same name: the ref is the only
    // handle an action can be aimed at, so the refusal has to carry it.
    const refs = [...error.message.matchAll(/\[ref=(e\d+)\]/g)].map(match => match[1])
    assert.equal(refs.length, 2, error.message)
    assert.notEqual(refs[0], refs[1], 'the two candidates were given the same ref')
    return true
  })
})

test('asking for a page on a browser that is not running starts it on that page', async () => {
  const { browser, launch } = harness()
  const opened = await browser.openPage()
  assert.equal(launch.browsers.length, 1)
  // A browser and its first page are one answer: the page the browser comes up
  // on is the page the ask asked for.
  assert.equal(browser.status().tabs.length, 1)
  assert.deepEqual(opened, browser.status().tabs[0])
  assert.equal(opened?.active, true)
})

test('asking a running browser for a page adds one and makes it the page tools act on', async () => {
  const { browser } = await started()
  const opened = await browser.openPage()
  const tabs = browser.status().tabs
  assert.equal(tabs.length, 2, 'a second ask did not open a second page')
  assert.deepEqual(tabs.map(tab => tab.active), [false, true])
  assert.equal(opened?.targetId, tabs[1]?.targetId)
})

test('one record asking twice gets the page it already asked for', async () => {
  const { browser } = await started()
  const first = await browser.openPage({ request: 'tab-1' })
  const again = await browser.openPage({ request: 'tab-1' })
  // A pane remounted by a tab switch, a Session change, or a client reload is
  // the same ask: it must not leave a stray page behind.
  assert.equal(browser.status().tabs.length, 2)
  assert.deepEqual(again, first)
})

test('a record whose page is gone asks for a new one', async () => {
  const { browser } = await started()
  const opened = await browser.openPage({ request: 'tab-1' })
  const targetId = opened?.targetId
  assert.ok(targetId !== undefined)
  await browser.closePage(targetId)
  const again = await browser.openPage({ request: 'tab-1' })
  assert.equal(browser.status().tabs.length, 2, 'the page left beside the one that closed, plus the new one')
  assert.notEqual(again?.targetId, targetId)
})

test('a page asked for with an address comes up on it', async () => {
  const { browser } = await started()
  const opened = await browser.openPage({ url: 'https://example.test/second' })
  assert.equal(opened?.url, 'https://example.test/second')
  // An ask is one page whatever it was asked to load: the address is part of
  // the ask, not a second page.
  assert.equal(browser.status().tabs.length, 2)
  // A tab list's titles are what adoption remembered, so a fresh one is the
  // status route's business — that is what `pageTabs` reads.
  assert.equal((await browser.pageTabs()).find(tab => tab.active)?.title, 'title of https://example.test/second')
})

test('selecting a page moves the page tools act on without opening another', async () => {
  const { browser } = await started()
  const first = browser.status().tabs[0]
  assert.ok(first?.targetId !== undefined)
  await browser.openPage()
  const selected = await browser.selectPage(first.targetId)
  assert.equal(selected.active, true)
  assert.deepEqual(browser.status().tabs.map(tab => tab.active), [true, false])
  assert.equal(browser.status().tabs.length, 2)
  assert.equal((await browser.pageTabs()).length, 2, 'a selection is not a page')
})

test('selecting a page the browser does not hold is refused', async () => {
  const { browser } = await started()
  await assert.rejects(() => browser.selectPage('target-9'), /has no page target-9/)
})

test('a page the record already asked for is remembered by its id, not by the ask', async () => {
  const { browser } = await started()
  const opened = await browser.openPage({ request: 'tab-1' })
  // The page the ask produced is the one a repeat answers with, and a page that
  // was closed under that record is not.
  assert.deepEqual(await browser.openPage({ request: 'tab-1' }), opened)
  await browser.closePage(String(opened?.targetId))
  assert.notDeepEqual(await browser.openPage({ request: 'tab-1' }), opened)
})

test('candidates with no name are not told to narrow by a name they do not have', async () => {
  const { browser, page } = await started()
  page.cdp.answers.set('Accessibility.getFullAXTree', {
    nodes: [
      { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Shadow DOM' }, childIds: ['2', '3'] },
      { nodeId: '2', role: { value: 'button' }, name: { value: '' }, backendDOMNodeId: 61 },
      { nodeId: '3', role: { value: 'button' }, name: { value: '' }, backendDOMNodeId: 62 },
    ],
  })
  await assert.rejects(() => browser.click({ role: 'button' }), (error: Error) => {
    assert.match(error.message, /None of them has an accessible name/)
    assert.doesNotMatch(error.message, /Narrow it with a name that is unique/)
    return true
  })
})

/**
 * A document whose script never runs: every timer-shaped question hangs, while
 * synchronous evaluation still answers.
 *
 * That split is the measured signature of a suspended document (2026-11-02):
 * nothing in it runs, so a promise never settles, but a protocol call that needs
 * no event loop completes in a millisecond. A fake that hung the synchronous
 * answer too would be describing a *busy* page instead, which the probe must not
 * confuse with a frozen one.
 */
function frozenDocument(page: FakePage, settleHangs = true): void {
  page.cdp.answers.set('Runtime.evaluate', (params: Record<string, unknown>) => {
    const expression = String(params['expression'])
    // The plugin's own timer question. A real sandboxed document never answers
    // it, which is the state the probe exists to name, so the fake answers with
    // a promise that never settles — exactly what the browser did on 2026-11-02.
    if (expression.includes('setTimeout') && expression.includes('done(true)')) {
      return new Promise(() => {})
    }
    if (expression.includes('MutationObserver')) return { result: { value: 0 } }
    if (expression.includes('__dshSettle')) {
      return settleHangs ? new Promise(() => {}) : { result: { value: { mutations: 0, settled: true, changes: [], omitted: 0 } } }
    }
    if (expression.includes('performance.timeOrigin')) {
      return { result: { value: { url: page.url, title: 'raw file', origin: 1_700_000_009_999 } } }
    }
    return { result: { value: 'evaluated' } }
  })
}

/**
 * A page whose main thread is busy for the probe's whole budget: neither the
 * timer nor synchronous evaluation answers, while everything else does.
 *
 * This is a document that is still booting, and it looks exactly like a frozen
 * one from the timer's point of view — which is why the verdict is not allowed
 * to rest on the timer alone. It is deliberately not a page that hangs every
 * call: that would model a browser that is gone, and would hang the action for a
 * reason this probe is not about.
 */
function busyDocument(page: FakePage): void {
  page.cdp.answers.set('Runtime.evaluate', (params: Record<string, unknown>) => {
    const expression = String(params['expression'])
    if (expression.includes('performance.timeOrigin')) {
      // Must answer: it is what identifies the document being asked about.
      return { result: { value: { url: page.url, title: 'booting', origin: 1_700_000_007_777 } } }
    }
    // The two calls the verdict rests on. Both miss their budget, which is what a
    // main thread that has not yielded yet does to them.
    if (expression.includes('setTimeout') && expression.includes('done(true)')) return new Promise(() => {})
    if (expression.trim() === '1 + 1') return new Promise(() => {})
    return { result: { value: 'evaluated' } }
  })
}

test('a document that runs no script does not hang the action that visits it', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  frozenDocument(page)
  // Measured 2026-11-02: this call held its whole 45 s budget on
  // raw.githubusercontent.com, because the settle probe parked a promise in a
  // document that never runs a timer. A regression here is a call that never
  // returns, so the assertion is that it returns at all — and that it says what
  // the page is rather than pretending the page was observed.
  const report = await browser.click('e2')
  assert.equal(report.staticDocument, true)
  assert.deepEqual([...report.changed], [])
  assert.equal(report.settled, true)
})

test('a page that runs no script is not armed with a probe at all', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  frozenDocument(page)
  await browser.click('e2')
  page.cdp.calls.length = 0
  await browser.click('e2')
  assert.deepEqual(
    page.cdp.method('Runtime.evaluate').filter(call => String(call.params['expression']).includes('__dshSettle')),
    [],
    'the second action armed a probe on a document already measured as one that runs no script',
  )
})

test('an ordinary page is still observed, so the verdict is not a blanket "static"', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  observe(page, 2)
  const report = await browser.click('e2')
  assert.equal(report.staticDocument, undefined)
  assert.equal(report.mutations, 2)
  assert.ok(report.changed.includes('dom'))
})

test('a page too busy to answer a timer is not called a document without script', async () => {
  // Measured in the GUI itself (2026-11-02): the first visit to a freshly started
  // web profile was reported as a sandboxed document, and the second visit of the
  // same page was not. The page was not static — it was still booting, and a busy
  // main thread misses the timer exactly the way a suspended one does. Calling
  // that "this page runs no script" is wrong in the expensive direction: the
  // action stops observing an ordinary page and says something false about it.
  const { browser, page } = await started()
  await browser.snapshot()
  busyDocument(page)
  const report = await browser.click('e2')
  assert.equal(report.staticDocument, undefined, 'a busy page was reported as a document that runs no script')
})

test('a busy page is asked again rather than remembered as frozen', async () => {
  // The verdict is a property of the document, so it is cached — but only once
  // the document has actually answered. A page that was busy on one action is
  // still an ordinary page on the next one, so the second action must observe it
  // rather than skip the probe on the strength of the first.
  const { browser, page } = await started()
  await browser.snapshot()
  busyDocument(page)
  const first = await browser.click('e2')
  assert.equal(first.staticDocument, undefined, 'the first action already reported a busy page as static')
  page.cdp.calls.length = 0
  observe(page, 1)
  const report = await browser.click('e2')
  assert.equal(report.staticDocument, undefined)
  assert.equal(report.mutations, 1)
})
test('a document that freezes between arming and reading does not hang the action', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  // The first state read says the page is ordinary, so the probe is armed; every
  // read after that hangs, which is what a page that navigates into a sandboxed
  // document mid-action looks like from here. Only the bound on the read keeps
  // this call from waiting forever — an unbounded await is the 45 s hang that
  // was measured on a real raw file page.
  let reads = 0
  page.cdp.answers.set('Runtime.evaluate', (params: Record<string, unknown>) => {
    const expression = String(params['expression'])
    if (expression.includes('MutationObserver')) return { result: { value: 0 } }
    if (expression.includes('done(true)')) {
      reads += 1
      return reads <= 1 ? { result: { value: true } } : new Promise(() => {})
    }
    if (expression.includes('__dshSettle')) return new Promise(() => {})
    if (expression.includes('performance.timeOrigin')) {
      return { result: { value: { url: page.url, title: 'raw file', origin: 1_700_000_009_998 } } }
    }
    return { result: { value: 'evaluated' } }
  })
  const report = await browser.click('e2')
  assert.deepEqual([...report.changed], [])
  assert.equal(report.mutations, 0)
})

test('clearing a contenteditable selects all and deletes, because select() does nothing there', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  // A rich-text editor has no value to select: `activeElement.select()` is a
  // no-op on a contenteditable, so the old blocks would survive and the new text
  // would land beside them. The clear a person would make is the keyboard one.
  page.cdp.answers.set('Runtime.evaluate', (params: Record<string, unknown>) => {
    const expression = String(params['expression'] ?? '')
    if (expression.includes('performance.timeOrigin')) {
      return { result: { value: { url: page.url, title: `title of ${page.url}`, origin: OBSERVED_ORIGIN } } }
    }
    if (expression.includes('isContentEditable')) return { result: { value: true } }
    return { result: { value: 'evaluated' } }
  })
  await browser.type('e1', 'hello')
  const presses = page.cdp.method('Input.dispatchKeyEvent')
    .map(call => call.params)
    .filter(params => params['type'] === 'rawKeyDown' || params['type'] === 'keyDown')
  // The select-all chord follows the platform the browser runs on: Meta on
  // macOS, Control everywhere else.
  assert.equal(presses[0]?.['key'], 'a')
  assert.equal(presses[0]?.['modifiers'], process.platform === 'darwin' ? 4 : 2)
  assert.equal(presses[1]?.['key'], 'Backspace')
  const evaluations = page.cdp.method('Runtime.evaluate').map(call => String(call.params.expression))
  assert.equal(
    evaluations.some(expression => expression.includes('.select?.()')),
    false,
    'a contenteditable was "cleared" with a selection that does nothing',
  )
  assert.deepEqual(page.cdp.method('Input.insertText')[0]?.params, { text: 'hello' })
})

test('an ordinary input is still cleared by selecting its value', async () => {
  // The contenteditable clear must not have replaced the one that works on a
  // real field: select() is the whole of replacing an input's value.
  const { browser, page } = await started()
  await browser.snapshot()
  await browser.type('e1', 'hello')
  const evaluations = page.cdp.method('Runtime.evaluate').map(call => String(call.params.expression))
  assert.ok(evaluations.some(expression => expression.includes('.select?.()')))
  assert.deepEqual(page.cdp.method('Input.dispatchKeyEvent'), [], 'a plain field was cleared with keys')
})

test('paste mode offers the text to the page, and a page that takes it gets nothing else', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  // The page handled the paste itself: an editor that parsed the payload has
  // written the text, and inserting it again would duplicate it.
  page.cdp.answers.set('Runtime.evaluate', (params: Record<string, unknown>) => {
    const expression = String(params['expression'] ?? '')
    if (expression.includes('performance.timeOrigin')) {
      return { result: { value: { url: page.url, title: `title of ${page.url}`, origin: OBSERVED_ORIGIN } } }
    }
    if (expression.includes('ClipboardEvent')) return { result: { value: 'handled' } }
    return { result: { value: 'evaluated' } }
  })
  await browser.type('e1', 'first\n\nsecond', { mode: 'paste' })
  const evaluations = page.cdp.method('Runtime.evaluate').map(call => String(call.params.expression))
  const paste = evaluations.find(expression => expression.includes('ClipboardEvent'))
  assert.ok(paste !== undefined, 'paste mode inserted the characters without offering a paste')
  assert.match(String(paste), /'text\/plain'/)
  assert.equal(String(paste).includes(JSON.stringify('first\n\nsecond')), true)
  assert.deepEqual(page.cdp.method('Input.insertText'), [], 'the text was inserted as well as pasted')
})

test('paste mode still works on a page that takes no pastes', async () => {
  // A plain `<input>` has no paste handler, so the page says it did nothing with
  // the event. The characters go in the ordinary way rather than nowhere.
  const { browser, page } = await started()
  await browser.snapshot()
  page.cdp.answers.set('Runtime.evaluate', (params: Record<string, unknown>) => {
    const expression = String(params['expression'] ?? '')
    if (expression.includes('performance.timeOrigin')) {
      return { result: { value: { url: page.url, title: `title of ${page.url}`, origin: OBSERVED_ORIGIN } } }
    }
    if (expression.includes('ClipboardEvent')) return { result: { value: 'untouched' } }
    return { result: { value: 'evaluated' } }
  })
  await browser.type('e1', 'plain', { mode: 'paste' })
  assert.deepEqual(page.cdp.method('Input.insertText')[0]?.params, { text: 'plain' })
})

test('a >>> selector is one the page can be asked, and is walked like any other', async () => {
  const { browser, page } = await started()
  // The page-side walk does the piercing; what this proves is the path from a
  // caller's selector to that walk, including the selector's own step syntax.
  answerSelectors(page, { 'shreddit-composer >>> textarea': [99] })
  const report = await browser.click({ selector: 'shreddit-composer >>> textarea' })
  assert.equal(report.element?.role, 'div')
  assert.equal(page.cdp.method('Input.dispatchMouseEvent').length, 3)
})

// ---- Pasting rich text, and uploading local files -----------------------
//
// Two things a page can receive that are not keystrokes: markup on a paste
// event, and files. Both are built inside the page, so what these assert is the
// shape of the event and the protocol calls around it.

/**
 * A directory of real files for an upload.
 * @returns the directory and two small files with distinct names and bytes.
 */
async function uploadFixtures(): Promise<{ dir: string; a: string; b: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-browser-upload-test-'))
  const a = join(dir, 'cover.png')
  const b = join(dir, 'photo.jpg')
  await writeFile(a, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]))
  await writeFile(b, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x02]))
  return { dir, a, b }
}

test('paste mode keeps what the field holds unless clear is asked for', async () => {
  // The trap this pins: a second `mode: "paste"` into a rich-text editor used to
  // run the clear first and delete the blocks and images an earlier call had put
  // there. A paste goes where the caret is; only an explicit clear replaces.
  const { browser, page } = await started()
  await browser.snapshot()
  page.cdp.answers.set('Runtime.evaluate', (params: Record<string, unknown>) => {
    const expression = String(params['expression'] ?? '')
    if (expression.includes('performance.timeOrigin')) {
      return { result: { value: { url: page.url, title: `title of ${page.url}`, origin: OBSERVED_ORIGIN } } }
    }
    if (expression.includes('ClipboardEvent')) return { result: { value: 'handled' } }
    return { result: { value: 'evaluated' } }
  })
  await browser.type('e1', 'more', { mode: 'paste' })
  const evaluations = page.cdp.method('Runtime.evaluate').map(call => String(call.params.expression))
  assert.equal(
    evaluations.some(expression => expression.includes('.select?.()')),
    false,
    'a paste cleared the field the caret was in',
  )
  assert.deepEqual(page.cdp.method('Input.dispatchKeyEvent'), [], 'a paste ran the select-all clear')
})

test('an explicit clear still clears before a paste', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  page.cdp.answers.set('Runtime.evaluate', (params: Record<string, unknown>) => {
    const expression = String(params['expression'] ?? '')
    if (expression.includes('performance.timeOrigin')) {
      return { result: { value: { url: page.url, title: `title of ${page.url}`, origin: OBSERVED_ORIGIN } } }
    }
    if (expression.includes('ClipboardEvent')) return { result: { value: 'handled' } }
    return { result: { value: 'evaluated' } }
  })
  await browser.type('e1', 'replacement', { mode: 'paste', clear: true })
  const evaluations = page.cdp.method('Runtime.evaluate').map(call => String(call.params.expression))
  assert.ok(
    evaluations.some(expression => expression.includes('.select?.()')),
    'clear: true was ignored for a paste',
  )
})

test('typing still clears by default, so the paste default did not change it', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  await browser.type('e1', 'typed')
  const evaluations = page.cdp.method('Runtime.evaluate').map(call => String(call.params.expression))
  assert.ok(evaluations.some(expression => expression.includes('.select?.()')))
})

test('html is refused unless the call is a paste', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  await assert.rejects(
    () => browser.type('e1', 'x', { html: '<p>x</p>' }),
    /html without mode: "paste"/,
  )
  await assert.rejects(
    () => browser.type('e1', 'x', { mode: 'type', html: '<p>x</p>' }),
    /html without mode: "paste"/,
  )
  assert.deepEqual(page.cdp.method('DOM.focus'), [], 'a refused call touched the page')
})

test('a paste with html offers both formats and falls back to the markup\'s words', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  await browser.type('e1', '', { mode: 'paste', html: '<h2>Title</h2><p><strong>bold</strong></p>' })
  const evaluations = page.cdp.method('Runtime.evaluate').map(call => String(call.params.expression))
  const paste = evaluations.find(expression => expression.includes('ClipboardEvent'))
  assert.ok(paste !== undefined, 'paste mode inserted the characters without offering a paste')
  assert.match(String(paste), /'text\/html'/)
  assert.match(String(paste), /'text\/plain'/)
  assert.equal(String(paste).includes(JSON.stringify('<h2>Title</h2><p><strong>bold</strong></p>')), true)
  // The plain half is the markup's own words, which is what a page with no
  // paste handler receives and what the readback is compared against.
  assert.equal(String(paste).includes(JSON.stringify('Title\nbold')), true)
  assert.deepEqual(page.cdp.method('Input.insertText'), [{ method: 'Input.insertText', params: { text: 'Title\nbold' } }])
  const scratch = page.cdp.method('Runtime.evaluate').map(call => String(call.params.expression))
  assert.equal(scratch.some(expression => expression.includes('.select?.()')), false, 'an html paste cleared the field')
})

test('htmlToPlainText keeps the words, the block boundaries, and the entities', () => {
  assert.equal(
    htmlToPlainText('<h2>Title</h2><p>Hello <strong>bold</strong> &amp; <a href="#x">linked</a></p>'),
    'Title\nHello bold & linked',
  )
  assert.equal(htmlToPlainText('<p>one</p><p>two</p><ul><li>a</li><li>b</li></ul>'), 'one\ntwo\na\nb')
  assert.equal(htmlToPlainText('<script>alert(1)</script><style>p{color:red}</style><p>safe</p>'), 'safe')
  assert.equal(htmlToPlainText('<p>line<br>break</p>'), 'line\nbreak')
  // What a caller writing markup actually writes: entities that stand for a
  // character, named and numeric, and `&amp;lt;` which must not become `<`.
  assert.equal(htmlToPlainText('<p>&lt;b&gt; &quot;q&quot; &#39;a&#39; &amp;lt;</p>'), '<b> "q" \'a\' &lt;')
  assert.equal(htmlToPlainText('<p>&#x1F600; &#128512; &#xZZ;</p>'), '😀 😀 &#xZZ;')
  // Blocks are lines, and a run of block boundaries collapses to one blank line
  // rather than to as many blank lines as the markup had tags.
  assert.equal(htmlToPlainText('<h1>A</h1><p>B</p><div>C</div>'), 'A\nB\nC')
  assert.equal(htmlToPlainText('<p>a</p><p></p><p></p><p>b</p>'), 'a\n\nb')
  // A comment is not text a person reads.
  assert.equal(htmlToPlainText('<p>a</p><!-- note --><p>b</p>'), 'a\nb')
})

test('the paste probe puts markup beside the text on the event\'s own clipboard', () => {
  const handed = runPasteProbe('Title\nbold', {
    prevent: true,
    html: '<h2>Title</h2><p><strong>bold</strong></p>',
  })
  const event = handed.events[0]
  assert.equal(event?.clipboardData?.data.get('text/html'), '<h2>Title</h2><p><strong>bold</strong></p>')
  assert.equal(event?.clipboardData?.data.get('text/plain'), 'Title\nbold')
})

test('the file paste probe builds real files and dispatches one paste event', () => {
  // The probe runs in a page, so this drives it against just enough of one: a
  // `DataTransfer` that keeps what is added, a `File` that keeps its bytes, and
  // an event type that keeps the payload. The bytes have to survive base64.
  const events: { type: string; clipboardData: { files: { name: string; type?: string; parts: unknown[] }[] } }[] = []
  class FakeDataTransfer {
    readonly files: { name: string; type?: string; parts: unknown[] }[] = []
    readonly items = { add: (file: { name: string; type?: string; parts: unknown[] }): void => { this.files.push(file) } }
  }
  class FakeEvent {
    readonly type: string
    readonly clipboardData: FakeDataTransfer
    defaultPrevented = false
    constructor(type: string, init: { clipboardData: FakeDataTransfer }) {
      this.type = type
      this.clipboardData = init.clipboardData
    }
    preventDefault(): void { this.defaultPrevented = true }
  }
  class FakeFile {
    readonly parts: unknown[]
    readonly name: string
    readonly type: string | undefined
    constructor(parts: unknown[], name: string, options?: { type?: string }) {
      this.parts = parts
      this.name = name
      this.type = options?.type
    }
  }
  const element = {
    nodeType: 1,
    dispatchEvent: (event: FakeEvent) => { events.push(event); return true },
  }
  const payloads = [{ name: 'pixel.png', mime: 'image/png', base64: Buffer.from([0x89, 0x50, 0x4e]).toString('base64') }]
  const run = new Function(
    'globalThis',
    'DataTransfer',
    'ClipboardEvent',
    'File',
    `return (${pasteFilesExpression(payloads)})`,
  ) as unknown as (globalThis: unknown, data: unknown, event: unknown, file: unknown) => unknown
  run({ document: { activeElement: element, body: element } }, FakeDataTransfer, FakeEvent, FakeFile)
  assert.equal(events.length, 1, 'no paste event was dispatched')
  assert.equal(events[0]?.type, 'paste')
  const file = events[0]?.clipboardData.files[0]
  assert.equal(file?.name, 'pixel.png')
  assert.equal(file?.type, 'image/png')
  assert.deepEqual([...(file?.parts[0] as Uint8Array)], [0x89, 0x50, 0x4e])
})

test('upload input mode sets two files on a hidden file input, in order', async () => {
  const { browser, page } = await started()
  const files = await uploadFixtures()
  try {
    // A hidden `<input type="file">` is not in the accessibility tree at all, so
    // the selector walk is how a caller names it; the press machinery is never
    // asked where its box is.
    answerSelectors(page, { 'input[type=file]': [85] })
    page.cdp.answers.set('Runtime.callFunctionOn', { result: { value: { kind: 'file', multiple: true } } })
    const report = await browser.upload([files.a, files.b], {
      mode: 'input',
      target: { selector: 'input[type=file]' },
    })
    assert.deepEqual(page.cdp.method('DOM.setFileInputFiles')[0]?.params, {
      backendNodeId: 85,
      files: [files.a, files.b],
    })
    assert.equal(report.mode, 'input')
    assert.deepEqual(report.files.map(file => [file.name, file.mime, file.bytes]), [
      ['cover.png', 'image/png', 5],
      ['photo.jpg', 'image/jpeg', 5],
    ])
  } finally {
    await rm(files.dir, { recursive: true, force: true })
  }
})

test('upload input mode refuses two files for an input without multiple', async () => {
  const { browser, page } = await started()
  const files = await uploadFixtures()
  try {
    answerSelectors(page, { 'input[type=file]': [85] })
    page.cdp.answers.set('Runtime.callFunctionOn', { result: { value: { kind: 'file' } } })
    await assert.rejects(
      () => browser.upload([files.a, files.b], { mode: 'input', target: { selector: 'input[type=file]' } }),
      /does not accept more than one file/,
    )
    assert.deepEqual(page.cdp.method('DOM.setFileInputFiles'), [], 'two files were silently reduced to one')
    assert.equal((await browser.upload([files.a], {
      mode: 'input',
      target: { selector: 'input[type=file]' },
    })).files.length, 1)
    assert.deepEqual(page.cdp.method('DOM.setFileInputFiles')[0]?.params, {
      backendNodeId: 85,
      files: [files.a],
    })
  } finally {
    await rm(files.dir, { recursive: true, force: true })
  }
})

test('upload input mode refuses a control that is not a file input', async () => {
  const { browser, page } = await started()
  const files = await uploadFixtures()
  try {
    await browser.snapshot()
    page.cdp.answers.set('Runtime.callFunctionOn', { result: { value: { kind: 'not-input', tag: 'button' } } })
    await assert.rejects(
      () => browser.upload([files.a], { mode: 'input', target: 'e2' }),
      /is a <button>, not an <input type="file">/,
    )
    page.cdp.answers.set('Runtime.callFunctionOn', { result: { value: { kind: 'not-file', type: 'text' } } })
    await assert.rejects(
      () => browser.upload([files.a], { mode: 'input', target: 'e2' }),
      /is an <input\[type="text"\]>/,
    )
    page.cdp.answers.set('Runtime.callFunctionOn', { result: { value: { kind: 'disabled' } } })
    await assert.rejects(
      () => browser.upload([files.a], { mode: 'input', target: 'e2' }),
      /is disabled/,
    )
    assert.deepEqual(page.cdp.method('DOM.setFileInputFiles'), [])
  } finally {
    await rm(files.dir, { recursive: true, force: true })
  }
})

test('upload input mode reaches a file input through a shadow boundary', async () => {
  const { browser, page } = await started()
  const files = await uploadFixtures()
  try {
    answerSelectors(page, { 'shreddit-composer >>> input[type=file]': [86] })
    page.cdp.answers.set('Runtime.callFunctionOn', { result: { value: { kind: 'file', multiple: false } } })
    await browser.upload([files.a], {
      mode: 'input',
      target: { selector: 'shreddit-composer >>> input[type=file]' },
    })
    assert.deepEqual(page.cdp.method('DOM.setFileInputFiles')[0]?.params, {
      backendNodeId: 86,
      files: [files.a],
    })
  } finally {
    await rm(files.dir, { recursive: true, force: true })
  }
})

test('upload refuses a file that does not exist before touching the page', async () => {
  const { browser, page } = await started()
  const missing = join(tmpdir(), `dsh-browser-missing-${String(Date.now())}.png`)
  await assert.rejects(
    () => browser.upload([missing], { mode: 'input', target: { selector: 'input[type=file]' } }),
    /does not exist/,
  )
  await assert.rejects(
    () => browser.upload([tmpdir()], { mode: 'input', target: { selector: 'input[type=file]' } }),
    /is not a regular file/,
  )
  await assert.rejects(
    () => browser.upload([], { mode: 'input', target: { selector: 'input[type=file]' } }),
    /needs at least one file/,
  )
  assert.deepEqual(page.cdp.method('Runtime.evaluate'), [], 'a missing file was looked for in the page')
  assert.deepEqual(page.cdp.method('DOM.setFileInputFiles'), [])
})

test('upload chooser mode catches the chooser a press opens', async () => {
  const { browser, page } = await started()
  const files = await uploadFixtures()
  try {
    await browser.snapshot()
    const chooser = page.fileChooser(true)
    page.cdp.answers.set('Input.dispatchMouseEvent', (params: Record<string, unknown>) => {
      if (params['type'] === 'mousePressed') page.emit('filechooser', chooser)
      return {}
    })
    const report = await browser.upload([files.a], { mode: 'chooser', target: 'e2', timeoutMs: 500 })
    assert.deepEqual(page.chosenFiles, [[files.a]])
    assert.equal(report.mode, 'chooser')
    assert.equal(page.cdp.method('Input.dispatchMouseEvent').length, 3)
  } finally {
    await rm(files.dir, { recursive: true, force: true })
  }
})

test('upload chooser mode names the budget when no chooser opens', async () => {
  const { browser } = await started()
  const files = await uploadFixtures()
  try {
    await browser.snapshot()
    await assert.rejects(
      () => browser.upload([files.a], { mode: 'chooser', target: 'e2', timeoutMs: 40 }),
      /no file chooser opened within 40 ms/,
    )
  } finally {
    await rm(files.dir, { recursive: true, force: true })
  }
})

test('a chooser listener does not become an unhandled rejection when the press is refused', async () => {
  const { browser, page } = await started()
  const files = await uploadFixtures()
  try {
    await browser.snapshot()
    // The press is refused for a reason that has nothing to do with choosers;
    // an unawaited listener would surface as an unhandled rejection and fail a
    // process the call had already answered with a refusal.
    page.cdp.answers.set('Runtime.callFunctionOn', { result: { value: { ok: false } } })
    await assert.rejects(
      () => browser.upload([files.a], { mode: 'chooser', target: 'e2', timeoutMs: 60 }),
      /no visible box/,
    )
    assert.deepEqual(page.chosenFiles, [], 'a refused press still handed files to a chooser')
  } finally {
    await rm(files.dir, { recursive: true, force: true })
  }
})

test('upload paste mode dispatches a paste carrying the file, with no URL to fetch', async () => {
  const { browser, page } = await started()
  const files = await uploadFixtures()
  try {
    page.cdp.answers.set('Runtime.evaluate', (params: Record<string, unknown>) => {
      const expression = String(params['expression'] ?? '')
      if (expression.includes('performance.timeOrigin')) {
        return { result: { value: { url: page.url, title: `title of ${page.url}`, origin: OBSERVED_ORIGIN } } }
      }
      if (expression.includes('ClipboardEvent')) {
        return { result: { value: { kind: 'dispatched', files: 1, prevented: false } } }
      }
      return { result: { value: 'evaluated' } }
    })
    const report = await browser.upload([files.a], { mode: 'paste' })
    const expression = page.cdp.method('Runtime.evaluate')
      .map(call => String(call.params.expression))
      .find(candidate => candidate.includes('ClipboardEvent'))
    assert.ok(expression !== undefined, 'paste upload never offered a paste event')
    assert.match(expression, /new DataTransfer\(\)/)
    assert.match(expression, /new File\(/)
    assert.equal(expression.includes(JSON.stringify('cover.png')), true)
    assert.equal(expression.includes(JSON.stringify('image/png')), true)
    assert.equal(
      expression.includes(JSON.stringify(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]).toString('base64'))),
      true,
      'the bytes did not travel as base64',
    )
    assert.equal(expression.includes('fetch('), false)
    assert.equal(expression.includes('http'), false)
    assert.equal(report.mode, 'paste')
    assert.equal(report.files[0]?.name, 'cover.png')
  } finally {
    await rm(files.dir, { recursive: true, force: true })
  }
})

test('upload paste mode focuses the element it names and dispatches there', async () => {
  const { browser, page } = await started()
  const files = await uploadFixtures()
  try {
    answerSelectors(page, { '[contenteditable]': [77] })
    page.cdp.answers.set('Runtime.callFunctionOn', { result: { value: { kind: 'dispatched', files: 1 } } })
    const report = await browser.upload([files.a], {
      mode: 'paste',
      target: { selector: '[contenteditable]' },
    })
    assert.deepEqual(page.cdp.method('DOM.focus')[0]?.params, { backendNodeId: 77 })
    const call = page.cdp.method('Runtime.callFunctionOn').at(-1)
    assert.match(String(call?.params['functionDeclaration']), /ClipboardEvent/)
    const args = call?.params['arguments'] as { value: { name: string; mime: string }[] }[]
    assert.equal(args[0]?.value[0]?.name, 'cover.png')
    assert.equal(args[0]?.value[0]?.mime, 'image/png')
    assert.equal(report.files.length, 1)
  } finally {
    await rm(files.dir, { recursive: true, force: true })
  }
})

test('paste mode refuses a file over the 25 MiB limit before the page sees it', async () => {
  const { browser, page } = await started()
  const dir = await mkdtemp(join(tmpdir(), 'dsh-browser-upload-big-'))
  const big = join(dir, 'big.bin')
  try {
    // Sparse on purpose: the guard reads the size before any bytes, and a test
    // that allocated 25 MiB would be paying for the limit rather than checking it.
    const handle = await open(big, 'w')
    await handle.truncate(PASTE_FILE_MAX_BYTES + 1)
    await handle.close()
    await assert.rejects(
      () => browser.upload([big], { mode: 'paste' }),
      /over the 25 MiB limit for mode: "paste"[\s\S]*mode: "input" or mode: "chooser"/,
    )
    assert.deepEqual(page.cdp.method('Runtime.evaluate'), [], 'an oversized file reached the page')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/** A page with a hidden twin of one control: the `0x0` node a template leaves. */
const HIDDEN_TWIN_TREE = {
  nodes: [
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Composer' }, childIds: ['2', '3'] },
    { nodeId: '2', role: { value: 'textbox' }, name: { value: 'Reply' }, backendDOMNodeId: 71 },
    { nodeId: '3', role: { value: 'textbox' }, name: { value: 'Reply' }, backendDOMNodeId: 72 },
  ],
}

/**
 * Answer the visibility question per candidate, and the press question the same
 * way every other test does.
 * @param page - the fake page to answer on.
 * @param visible - the backend node ids the page says are drawn.
 */
function answerVisibility(page: FakePage, visible: readonly number[]): void {
  page.cdp.answers.set('DOM.resolveNode', (params: Record<string, unknown>) => ({
    object: { objectId: `node-${String(params['backendNodeId'])}` },
  }))
  page.cdp.answers.set('Runtime.callFunctionOn', (params: Record<string, unknown>) => {
    const declaration = String(params['functionDeclaration'] ?? '')
    if (declaration.includes('visibility')) {
      const id = Number(/^node-(\d+)$/u.exec(String(params['objectId'] ?? ''))?.[1] ?? -1)
      return { result: { value: visible.includes(id) } }
    }
    return { result: { value: PRESS } }
  })
}

test('an invisible duplicate does not make one visible control ambiguous', async () => {
  const { browser, page } = await started()
  page.cdp.answers.set('Accessibility.getFullAXTree', HIDDEN_TWIN_TREE)
  // The second candidate has no box: the page says only the first is drawn.
  answerVisibility(page, [71])
  const report = await browser.click({ role: 'textbox', name: 'Reply' })
  assert.deepEqual(report.element, { role: 'textbox', name: 'Reply' })
  assert.deepEqual(
    page.cdp.method('DOM.scrollIntoViewIfNeeded')[0]?.params,
    { backendNodeId: 71 },
    'the click was aimed at the candidate that is not drawn',
  )
  assert.equal(page.cdp.method('Input.dispatchMouseEvent').length, 3)
})

test('when every candidate is invisible they all stay, so a hidden input still resolves', async () => {
  const { browser, page } = await started()
  page.cdp.answers.set('Accessibility.getFullAXTree', HIDDEN_TWIN_TREE)
  // Nothing is drawn — the deliberate shape of a hidden `<input type="file">`,
  // or of a control a page reveals later. Dropping them all would make the
  // question unanswerable instead of reporting the two the page actually holds.
  answerVisibility(page, [])
  await assert.rejects(() => browser.click({ role: 'textbox', name: 'Reply' }), /matches 2 elements/)
  assert.deepEqual(page.cdp.method('Input.dispatchMouseEvent'), [])
})

// ---- The probes that run inside the page --------------------------------
//
// `>>>` and paste are both questions the page answers, so what can be wrong is
// the JavaScript string rather than the protocol around it. These drive the
// probe's own source against a page faked down to the properties it reads, the
// way `settle-probe.test.ts` does for the mutation summary.

/** A node of the fake page the selector probe walks. */
interface ProbeNode {
  /** Child nodes in the light tree. */
  readonly children: ProbeNode[]
  /** The open shadow root this node hosts, when it hosts one. */
  readonly shadowRoot: { readonly children: ProbeNode[]; querySelectorAll(selector: string): ProbeNode[] } | null
  /**
   * The frames inside this node; a real element has this call, and the probe
   * uses it to step into a frame's document.
   * @param selector - what to look for, always `iframe, frame` here.
   * @returns the frames, none in this fake.
   */
  querySelectorAll(selector: string): ProbeNode[]
  /**
   * Whether this node answers one selector, standing in for a real match engine.
   * @param selector - what the caller wrote.
   * @returns whether this node matches it.
   */
  matches(selector: string): boolean
}

/**
 * Build one node of the fake page.
 * @param tag - the selector this node answers to, and its name in a failure.
 * @param options - extra selectors it answers to, light children, and shadow children.
 * @returns the node.
 */
function probeNode(
  tag: string,
  options: { selectors?: string[]; children?: ProbeNode[]; shadow?: ProbeNode[] } = {},
): ProbeNode {
  const selectors = new Set<string>([tag, ...options.selectors ?? []])
  return {
    children: options.children ?? [],
    shadowRoot: options.shadow === undefined ? null : {
      children: options.shadow,
      querySelectorAll: () => [],
    },
    querySelectorAll: () => [],
    matches: (selector: string) => selectors.has(selector),
  }
}

/**
 * A page the selector probe can walk: no frames, and a selector validator that
 * refuses the segments this test declares invalid.
 * @param children - the document's element children.
 * @param refused - selectors the page cannot parse.
 * @returns the fake document.
 */
function probePage(children: ProbeNode[], refused: readonly string[] = []): Record<string, unknown> {
  return {
    children,
    querySelectorAll: () => [],
    createDocumentFragment: () => ({
      querySelector: (selector: string) => {
        if (refused.includes(selector)) throw new SyntaxError(`${selector} is not a valid selector`)
        return null
      },
    }),
  }
}

/**
 * Evaluate a probe expression against a fake page.
 * @param expression - the source a probe builder returned.
 * @param page - the fake page, which also receives the slot the matches are left in.
 * @returns the number the probe answered, and the matches it left behind.
 */
function runSelectorProbe(expression: string, page: Record<string, unknown>): { count: number; matches: ProbeNode[] } {
  const run = new Function('globalThis', 'document', `return (${expression})`) as unknown as
    (globalThis: unknown, document: unknown) => number
  const count = run(page, page['document'])
  return { count, matches: (page['__matches'] ?? []) as ProbeNode[] }
}

test('a >>> segment searches inside the shadow root a descendant selector cannot reach', () => {
  // The shape Reddit's and Bilibili's composers have: the field lives in the
  // shadow root of a custom element, so `shreddit-composer textarea` asks
  // `matches()` a question CSS answers "no" to. `>>>` says the two steps.
  const field = probeNode('textarea')
  const host = probeNode('shreddit-composer', { shadow: [field] })
  const crossed = runSelectorProbe(selectorProbe('shreddit-composer >>> textarea', '__matches'), {
    document: probePage([host]),
  })
  assert.equal(crossed.count, 1)
  assert.equal(crossed.matches[0], field)
  // Without `>>>` the selector keeps its old meaning: it finds the host, and
  // nothing inside it, because that is what one CSS selector is.
  const plain = runSelectorProbe(selectorProbe('shreddit-composer', '__matches'), {
    document: probePage([host]),
  })
  assert.equal(plain.count, 1)
  assert.equal(plain.matches[0], host)
})

test('each >>> segment is searched inside what the one before it matched', () => {
  // Two boundaries, and a light-DOM step between them: the later segment must
  // start from the host the earlier one found, not from the document again.
  const field = probeNode('.reply-field')
  const wrapper = probeNode('.composer-body', { shadow: [field] })
  const outer = probeNode('shreddit-composer', { shadow: [wrapper] })
  const other = probeNode('textarea', { selectors: ['.reply-field'] })
  const answer = runSelectorProbe(
    selectorProbe('shreddit-composer >>> .composer-body >>> .reply-field', '__matches'),
    { document: probePage([outer, other]) },
  )
  assert.equal(answer.count, 1, 'a later segment escaped the host the earlier one matched')
  assert.equal(answer.matches[0], field)
})

test('a >>> path is validated segment by segment, so a typo in the last one is a bad selector', () => {
  const page = { document: probePage([probeNode('host', { shadow: [probeNode('textarea')] })], ['textarea#1bad']) }
  // "no element matches" would send the caller looking for another element when
  // what is wrong is the question — the same rule a single selector follows.
  assert.throws(
    () => runSelectorProbe(selectorProbe('host >>> textarea#1bad', '__matches'), page),
    /is not a valid selector/,
  )
})

/** The event a page's own paste handler receives from the probe. */
class FakeClipboardEvent {
  /** The event type the page sees. */
  readonly type: string
  /** Whether the event bubbles. */
  readonly bubbles: boolean
  /** Whether the event can be cancelled. */
  readonly cancelable: boolean
  /** The payload the page reads, when it has one. */
  readonly clipboardData: FakeDataTransfer | null
  /** Whether the page called `preventDefault()`. */
  defaultPrevented = false
  /**
   * @param type - the event type.
   * @param init - the fields the probe passed.
   */
  constructor(type: string, init: { bubbles?: boolean; cancelable?: boolean; clipboardData?: FakeDataTransfer } = {}) {
    this.type = type
    this.bubbles = init.bubbles === true
    this.cancelable = init.cancelable === true
    this.clipboardData = init.clipboardData ?? null
  }
  /** Mark the event as taken by the page. */
  preventDefault(): void { this.defaultPrevented = true }
}

/** The clipboard payload a paste event carries, with no OS clipboard behind it. */
class FakeDataTransfer {
  /** What the event says was pasted, by format. */
  readonly data = new Map<string, string>()
  /**
   * @param format - the media type, e.g. `text/plain`.
   * @param value - the text.
   */
  setData(format: string, value: string): void { this.data.set(format, value) }
}

/**
 * Run the paste probe against a fake page.
 * @param value - the text to offer as a paste.
 * @param options - whether the page takes the paste, whether its editing command
 * succeeds, whether there is anything focused, and the markup to offer beside
 * the text.
 * @returns what the probe answered, the events it dispatched, and the editing commands it ran.
 */
function runPasteProbe(value: string, options: {
  prevent?: boolean
  insert?: boolean
  focused?: boolean
  html?: string
} = {}): { answer: unknown; events: FakeClipboardEvent[]; commands: { command: string; text: string }[] } {
  const events: FakeClipboardEvent[] = []
  const commands: { command: string; text: string }[] = []
  const active = options.focused === false ? null : {
    dispatchEvent: (event: FakeClipboardEvent) => {
      events.push(event)
      if (options.prevent === true) event.preventDefault()
      return !event.defaultPrevented
    },
  }
  const document = {
    activeElement: active,
    execCommand: (command: string, _ui: boolean, text: string) => {
      commands.push({ command, text })
      return options.insert !== false
    },
  }
  return { answer: runInPage(pasteProbe(value, options.html), document), events, commands }
}

/**
 * Evaluate one in-page probe against a fake document.
 * @param expression - the source a probe builder returned.
 * @param document - the fake document the probe sees as the page.
 * @returns what the probe answered.
 */
function runInPage(expression: string, document: Record<string, unknown>): unknown {
  const run = new Function(
    'globalThis',
    'DataTransfer',
    'ClipboardEvent',
    `return (${expression})`,
  ) as unknown as (globalThis: unknown, data: unknown, event: unknown) => unknown
  return run({ document }, FakeDataTransfer, FakeClipboardEvent)
}

test('paste mode offers the text to the page as a paste event of its own', () => {
  const handed = runPasteProbe('first\n\nsecond', { prevent: true })
  assert.equal(handed.answer, 'handled')
  assert.equal(handed.events.length, 1)
  const event = handed.events[0]
  assert.equal(event?.type, 'paste')
  assert.equal(event?.bubbles, true, 'a bubbling paste is what a delegated handler listens for')
  assert.equal(event?.cancelable, true)
  // The payload the editor parses is `text/plain` of exactly what was asked for,
  // and it lives on the event, not on the host's clipboard.
  assert.equal(event?.clipboardData?.data.get('text/plain'), 'first\n\nsecond')
  assert.deepEqual(handed.commands, [], 'the page took the paste and a command ran anyway')
})

test('a page that takes no paste still gets the text, inserted the plain way', () => {
  const inserted = runPasteProbe('plain', { insert: true })
  assert.equal(inserted.answer, 'inserted')
  assert.deepEqual(inserted.commands, [{ command: 'insertText', text: 'plain' }])
  // A document that refuses the editing command is reported as untouched, which
  // is what tells the caller to insert with the protocol instead.
  assert.equal(runPasteProbe('plain', { insert: false }).answer, 'untouched')
})

test('a paste with nothing focused answers nothing it handled', () => {
  const unfocused = runPasteProbe('text', { focused: false })
  assert.equal(unfocused.answer, 'no-focus')
  assert.deepEqual(unfocused.events, [], 'a paste was dispatched with nothing to receive it')
})

test('a paste is dispatched on the editor inside a shadow root, not on its host', () => {
  // A custom element's `<textarea>`/contenteditable is what the caret is in, and
  // `document.activeElement` names the host — the boundary the whole `>>>` walk
  // exists for. Dispatching on the host hands the event to an element with no
  // edit handler and the text lands nowhere.
  const events: FakeClipboardEvent[] = []
  const field = {
    ownerDocument: { execCommand: () => false },
    dispatchEvent: (event: FakeClipboardEvent) => {
      events.push(event)
      event.preventDefault()
      return false
    },
  }
  const host = { tagName: 'SHREDDIT-COMPOSER', shadowRoot: { activeElement: field } }
  const answer = runInPage(pasteProbe('two\n\nparagraphs'), { activeElement: host })
  assert.equal(answer, 'handled')
  assert.equal(events.length, 1, 'the host received the paste instead of the editor inside it')
  assert.equal(events[0]?.clipboardData?.data.get('text/plain'), 'two\n\nparagraphs')
})

test('a paste in a same-origin frame reaches the field, and that document inserts it', () => {
  // With the focus inside a frame, `document.activeElement` is the `<iframe>`;
  // the editing command also belongs to the frame's own document, not the page's.
  const events: FakeClipboardEvent[] = []
  let insertedIn = ''
  const field = {
    ownerDocument: {
      execCommand: () => {
        insertedIn = 'frame'
        return true
      },
    },
    dispatchEvent: (event: FakeClipboardEvent) => {
      events.push(event)
      return true
    },
  }
  const frame = { tagName: 'IFRAME', contentDocument: { activeElement: field } }
  const answer = runInPage(pasteProbe('inside a frame'), {
    activeElement: frame,
    execCommand: () => {
      insertedIn = 'page'
      return false
    },
  })
  assert.equal(answer, 'inserted')
  assert.equal(events.length, 1, 'the paste was dispatched on the frame element')
  assert.equal(insertedIn, 'frame', 'the page document ran the editing command instead of the frame\'s')
})

test('the contenteditable question follows the focus into an open shadow root', () => {
  // The clear has two branches, and picking the wrong one is silent: the selected
  // branch on a rich-text editor does nothing at all.
  const field = { isContentEditable: true }
  const host = { tagName: 'SHREDDIT-COMPOSER', shadowRoot: { activeElement: field } }
  assert.equal(runInPage(contentEditableProbe(), { activeElement: host }), true)
  // A closed shadow root cannot be entered, and the host is then the honest
  // answer — this is what the old behaviour said about every editor.
  const closed = { tagName: 'SHREDDIT-COMPOSER', isContentEditable: false, shadowRoot: null }
  assert.equal(runInPage(contentEditableProbe(), { activeElement: closed }), false)
})

test('clearing selects the field inside a shadow root rather than its host', () => {
  let selected = 0
  const field = { select: () => { selected += 1 } }
  // The host answers `select` too — selecting it is what the old expression did,
  // and it selects nothing.
  const host = {
    tagName: 'SHREDDIT-COMPOSER',
    select: () => { selected = -100 },
    shadowRoot: { activeElement: field },
  }
  assert.equal(runInPage(selectFocusedProbe(), { activeElement: host }), true)
  assert.equal(selected, 1, 'the host was selected instead of the field it renders')
})

// ---- The typing question, across shadow boundaries ----------------------
//
// The probe reads the composed tree: `shadowRoot.activeElement` to find what has
// the focus, and `parentNode` / `getRootNode().host` to decide whether an element
// sits inside another. These are that tree, down to the fields the probe reads.

/**
 * Build one element of the fake page the typing probe walks.
 * @param tag - the tag name, lowercase like the DOM's own.
 * @param options - the document it belongs to, its type, and where it hangs in
 *   the composed tree.
 * @returns the element.
 */
function focusElement(tag: string, options: {
  document?: Record<string, unknown>
  type?: string
  parent?: Record<string, unknown> | null
  root?: Record<string, unknown>
} = {}): Record<string, unknown> {
  return {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    type: options.type,
    ownerDocument: options.document ?? null,
    isContentEditable: false,
    disabled: false,
    readOnly: false,
    parentNode: options.parent ?? null,
    shadowRoot: null,
    // An element at the top of the tree belongs to no shadow root: the answer is
    // an object without a `host`, which is what ends the walk upward.
    getRootNode: () => options.root ?? {},
  }
}

/**
 * An open shadow root, with the element inside it that has the focus.
 * @param host - the element that renders it.
 * @param activeElement - the element inside it the focus is in, if any.
 * @returns the shadow root.
 */
function fakeShadowRoot(
  host: Record<string, unknown>,
  activeElement: Record<string, unknown> | null,
): Record<string, unknown> {
  const root: Record<string, unknown> = { host, activeElement, parentNode: null }
  root['getRootNode'] = () => root
  return root
}

/**
 * Run the typing probe against one element, the way `Runtime.callFunctionOn`
 * calls it: the element is `this`.
 * @param element - the element a ref names.
 * @returns what the page answered.
 */
function runTypedProbe(element: Record<string, unknown>): unknown {
  const probe = new Function(`return (${typedProbe()})`)() as unknown as (this: unknown) => unknown
  return probe.call(element)
}

test('typing into a field inside an open shadow root is accepted', () => {
  const document: Record<string, unknown> = {}
  const host = focusElement('shreddit-composer', { document, parent: document, root: document })
  const root = fakeShadowRoot(host, null)
  const field = focusElement('textarea', { document, parent: root, root })
  root['activeElement'] = field
  host['shadowRoot'] = root
  document['activeElement'] = host
  // The document names the host and the caret is in the field behind it. The old
  // question answered "the page did not focus it" and refused a field the page
  // had focused exactly as asked.
  assert.deepEqual(runTypedProbe(field), { accepts: true })
})

test('a shadow host is accepted when its own shadow field has the focus', () => {
  const document: Record<string, unknown> = {}
  const host = focusElement('faceplate-textarea-input', { document, parent: document, root: document })
  const root = fakeShadowRoot(host, null)
  const field = focusElement('textarea', { document, parent: root, root })
  root['activeElement'] = field
  host['shadowRoot'] = root
  document['activeElement'] = host
  // A wrapper with `delegatesFocus`, or a custom element around the control: the
  // ref names the wrapper, and the control behind it is what takes the text.
  // Inspecting the wrapper answers "it takes no typed text" for a usable editor.
  assert.deepEqual(runTypedProbe(host), { accepts: true })
})

test('a field inside a shadow root is refused when the focus is somewhere else', () => {
  const document: Record<string, unknown> = {}
  const host = focusElement('shreddit-composer', { document, parent: document, root: document })
  const root = fakeShadowRoot(host, null)
  const field = focusElement('textarea', { document, parent: root, root })
  root['activeElement'] = field
  host['shadowRoot'] = root
  const elsewhere = focusElement('input', { document, type: 'text', parent: document, root: document })
  document['activeElement'] = elsewhere
  // Descending must not become "anything inside anything is focused": the
  // refusal is the fact the caller needs, not a silent write into a field the
  // page never focused.
  assert.deepEqual(runTypedProbe(field), { accepts: false, why: 'the page did not focus it' })
})

test('a plain field in the document is still accepted, so the walk changed nothing', () => {
  const document: Record<string, unknown> = {}
  const input = focusElement('input', { document, type: 'text', parent: document, root: document })
  document['activeElement'] = input
  assert.deepEqual(runTypedProbe(input), { accepts: true })
})

// ---- Reading the field back after a write -------------------------------
//
// A controlled editor can take the input event and re-render the field from its
// own model, so the call succeeds and the characters are gone. The readback is
// the only evidence from this side, and it has to read where the caret is — the
// same composed tree the typing question walks.

/**
 * Run the readback probe against a fake page.
 * @param activeElement - what the document says has the focus.
 * @returns what the probe answered, as `Runtime.evaluate` would deliver it.
 */
function runReadbackProbe(activeElement: Record<string, unknown> | null): unknown {
  const run = new Function('globalThis', `return (${readbackProbe()})`) as unknown as
    (globalThis: { document: { activeElement: unknown } }) => unknown
  return run({ document: { activeElement } })
}

test('the readback reads an input\'s value, not the words around it', () => {
  // An `<input>` has no text content of its own: `textContent` would answer the
  // markup's whitespace while the field shows what was typed.
  const field = { tagName: 'INPUT', value: 'a@b.c', innerText: 'ignored', textContent: 'ignored', shadowRoot: null }
  assert.deepEqual(runReadbackProbe(field), { length: 5, sample: 'a@b.c' })
})

test('the readback reads a contenteditable\'s text, because it has no value', () => {
  const field = {
    tagName: 'DIV',
    isContentEditable: true,
    innerText: 'first\nsecond',
    textContent: 'first\nsecond',
    shadowRoot: null,
  }
  assert.deepEqual(runReadbackProbe(field), { length: 12, sample: 'first\nsecond' })
})

test('the readback follows the focus into an open shadow root', () => {
  // The host is what `document.activeElement` names; reading it reads an element
  // with no value and no text, which would report every write as empty.
  const field = { tagName: 'TEXTAREA', value: 'inside the boundary', shadowRoot: null }
  const host = { tagName: 'SHREDDIT-COMPOSER', shadowRoot: { activeElement: field } }
  assert.deepEqual(runReadbackProbe(host), { length: 19, sample: 'inside the boundary' })
})

test('the readback says nothing when nothing is focused', () => {
  // A page that moved the focus away is not a field that came back empty: it is
  // a question with no subject, and the report has no readback to make of it.
  assert.equal(runReadbackProbe(null), null)
})

test('the readback keeps only a bounded sample of a long field', () => {
  const field = { tagName: 'TEXTAREA', value: 'x'.repeat(5_000), shadowRoot: null }
  const read = runReadbackProbe(field) as { length: number; sample: string }
  assert.equal(read.length, 5_000)
  assert.equal(read.sample.length, 4_096)
})

test('two reads of a field the write never reached are reported as unchanged', () => {
  const before = { length: 3, sample: 'old' }
  const after = { length: 3, sample: 'old' }
  assert.deepEqual(actionReadback(before, after, 'new'), {
    beforeLength: 3, afterLength: 3, empty: false, unchanged: true,
  })
})

test('replacing a field with the same words is not reported as a failed write', () => {
  // The caller asked for exactly what was already there; the field did change
  // hands, in the sense that the write landed, and "unchanged" would send it to
  // mode: "paste" for a write that worked.
  const before = { length: 5, sample: 'hello' }
  const after = { length: 5, sample: 'hello' }
  assert.equal(actionReadback(before, after, 'hello')?.unchanged, false)
})

test('same-length different text is a change, not a dropped write', () => {
  const before = { length: 3, sample: 'aaa' }
  const after = { length: 3, sample: 'bbb' }
  assert.equal(actionReadback(before, after, 'ccc')?.unchanged, false)
})

test('an empty field after the write is reported as empty, not unchanged', () => {
  const read = actionReadback({ length: 4, sample: 'text' }, { length: 0, sample: '' }, 'text')
  assert.deepEqual(read, { beforeLength: 4, afterLength: 0, empty: true, unchanged: false })
})

test('a readback the page would not give is reported as nothing at all', () => {
  assert.equal(actionReadback(undefined, undefined, 'text'), undefined)
  assert.equal(actionReadback({ length: 4, sample: 'text' }, null, 'text'), undefined)
})

/**
 * Answer the readback's two reads in order: the field before the write and the
 * field after the page settled.
 * @param page - the fake page to answer on.
 * @param before - what the first read returns.
 * @param after - what the second read returns.
 * @param more - further reads in order, for a call that retried its write.
 */
function answerReadback(page: FakePage, before: unknown, after: unknown, ...more: unknown[]): void {
  const reads: unknown[] = [before, after, ...more]
  page.cdp.answers.set('Runtime.evaluate', (params: Record<string, unknown>) => {
    const expression = String(params['expression'] ?? '')
    if (expression.includes('performance.timeOrigin')) {
      return { result: { value: { url: page.url, title: `title of ${page.url}`, origin: OBSERVED_ORIGIN } } }
    }
    // A page that takes pastes, which is what the retry offers it: the probe
    // answers `handled` and the fallback stops there instead of inserting the
    // characters a second time.
    if (expression.includes('ClipboardEvent')) return { result: { value: 'handled' } }
    if (expression.includes('sample')) return { result: { value: reads.shift() ?? null } }
    return { result: { value: 'evaluated' } }
  })
}

test('typing reports what the field read back, so a dropped write is visible', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  answerReadback(page, { length: 0, sample: '' }, { length: 5, sample: 'hello' })
  const report = await browser.type('e1', 'hello')
  assert.deepEqual(report.readback, { beforeLength: 0, afterLength: 5, empty: false, unchanged: false })
})

test('a write the page dropped is reported as an empty readback', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  answerReadback(page, { length: 3, sample: 'old' }, { length: 0, sample: '' })
  const report = await browser.type('e1', 'hello')
  assert.deepEqual(report.readback, { beforeLength: 3, afterLength: 0, empty: true, unchanged: false })
})

test('a write that left the field untouched is retried as a paste, and both failures are reported', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  // The controlled-editor shape: the characters go in and the page puts the old
  // value back, twice — once typed, once pasted. Four reads: before/after for
  // each attempt.
  answerReadback(
    page,
    { length: 3, sample: 'old' }, { length: 3, sample: 'old' },
    { length: 3, sample: 'old' }, { length: 3, sample: 'old' },
  )
  const message = await browser.type('e1', 'new').catch((error: Error) => error.message)
  assert.match(String(message), /the field content did not change after typing \(3 → 3 chars\)/)
  assert.match(String(message), /automatic paste fallback did not change it either/)
  // The retry really was a paste, and really carried the same text.
  assert.deepEqual(page.cdp.method('Input.insertText'), [{ method: 'Input.insertText', params: { text: 'new' } }])
  assert.ok(
    page.cdp.method('Runtime.evaluate').some(call => String(call.params.expression).includes('ClipboardEvent')),
    'the retry did not offer the page a paste',
  )
})

test('typing where the focus already is reads the field back too', async () => {
  // Naming no element still writes where the caret is, so the same failure can
  // happen; the readback belongs to the write rather than to the target form.
  const { browser, page } = await started()
  answerReadback(page, { length: 0, sample: '' }, { length: 2, sample: 'hi' })
  const report = await browser.type(undefined, 'hi')
  assert.deepEqual(report.readback, { beforeLength: 0, afterLength: 2, empty: false, unchanged: false })
})

test('a key press with no text asks the field nothing and reports no readback', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  const report = await browser.type(undefined, '', { key: 'Escape' })
  assert.equal(report.readback, undefined)
  const asked = page.cdp.method('Runtime.evaluate')
    .filter(call => String(call.params['expression']).includes('sample'))
  assert.deepEqual(asked, [], 'a bare key press asked the focused field what it holds')
})

test('a page that will not read the field back leaves the report as it was', async () => {
  const { browser } = await started()
  await browser.snapshot()
  const report = await browser.type('e1', 'hello')
  assert.equal(report.readback, undefined)
})

/** The one pointer event a hover sends. */
const HOVER_POINTER = [{ type: 'mouseMoved', x: 20, y: 30, button: 'none', clickCount: 0 }]

test('a hover moves the pointer and sends no press', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  const report = await browser.hover('e2')
  assert.deepEqual(pointerCalls(page), HOVER_POINTER, 'a hover pressed instead of moving')
  assert.deepEqual(report.element, { role: 'button', name: 'Send' })
})

test('a hover names its element the way a click does', async () => {
  const { browser, page } = await started()
  const report = await browser.hover({ role: 'button', name: 'Send' })
  assert.deepEqual(report.element, { role: 'button', name: 'Send' })
  assert.deepEqual(pointerCalls(page), HOVER_POINTER)
  assert.deepEqual(page.cdp.method('DOM.scrollIntoViewIfNeeded')[0]?.params, { backendNodeId: 31 })
})

test('a hover at a point moves the pointer there and names no element', async () => {
  const { browser, page } = await started()
  const report = await browser.hover(undefined, { at: { x: 100, y: 200 } })
  assert.equal(report.element, undefined)
  assert.deepEqual(pointerCalls(page), [{ type: 'mouseMoved', x: 100, y: 200, button: 'none', clickCount: 0 }])
})

test('a point outside the viewport is refused rather than sent nowhere', async () => {
  const { browser, page } = await started()
  await assert.rejects(
    () => browser.hover(undefined, { at: { x: 5000, y: 10 } }),
    /outside the page's viewport of 1280x720/,
  )
  assert.deepEqual(pointerCalls(page), [])
})

test('a hover that names no place is refused, and so is one that names two', async () => {
  const { browser, page } = await started()
  await assert.rejects(() => browser.hover(undefined), /needs an element to move the pointer onto, or a point/)
  await assert.rejects(() => browser.hover('e2', { at: { x: 1, y: 2 } }), /both an element and a point/)
  assert.deepEqual(pointerCalls(page), [])
})

test('a viewer is told the pointer arrived, as a hover rather than a press', async () => {
  const { browser } = await started()
  await browser.snapshot()
  const seen: { kind: string; x: number; y: number; targetId?: string; button?: string }[] = []
  browser.watchActions((event) => { seen.push(event) })
  await browser.hover('e2')
  assert.deepEqual(seen, [{ kind: 'hover', x: 20 / 1280, y: 30 / 720, targetId: 'target-0' }])
})

test('a hover the page says would land elsewhere is refused, and force reports what received it', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  answerObstruction(page, { role: 'generic', name: 'Add an image menu' })
  await assert.rejects(
    () => browser.hover('e2'),
    /the pointer would land on generic "Add an image menu" \[ref=e3\], not button "Send".*force: true/,
  )
  assert.deepEqual(pointerCalls(page), [], 'a refused hover was dispatched anyway')
  const forced = await browser.hover('e2', { force: true })
  assert.deepEqual(forced.obstructed, { role: 'generic', name: 'Add an image menu', ref: 'e3' })
  assert.deepEqual(pointerCalls(page), HOVER_POINTER)
})

test('a hover on a disabled control still moves the pointer, because a page drops events and not hover', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  // A press on a disabled control is refused (the page drops it); a hover is
  // not, and refusing it would hide the tooltip or greyed overlay a caller is
  // looking at by hovering one.
  page.cdp.answers.set('Runtime.callFunctionOn', { result: { value: { ...PRESS, dis: true } } })
  const report = await browser.hover('e2')
  assert.deepEqual(pointerCalls(page), HOVER_POINTER)
  assert.deepEqual(report.element, { role: 'button', name: 'Send' })
})

test('a hover watches the page before the pointer arrives', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  let armedBeforeMove = false
  page.cdp.answers.set('Runtime.evaluate', (params: Record<string, unknown>) => {
    const expression = String(params['expression'] ?? '')
    if (expression.includes('performance.timeOrigin')) {
      return { result: { value: { url: page.url, title: `title of ${page.url}`, origin: OBSERVED_ORIGIN } } }
    }
    if (expression.includes('MutationObserver')) {
      armedBeforeMove = page.cdp.method('Input.dispatchMouseEvent').length === 0
      return { result: { value: 0 } }
    }
    return { result: { value: 'evaluated' } }
  })
  await browser.hover('e2')
  assert.equal(armedBeforeMove, true, 'the observer was installed after the pointer moved')
})

test('a hover that opened a menu reports the change it made', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  page.cdp.answers.set('Runtime.evaluate', (params: Record<string, unknown>) => {
    const expression = String(params['expression'] ?? '')
    if (expression.includes('performance.timeOrigin')) {
      return { result: { value: { url: page.url, title: `title of ${page.url}`, origin: OBSERVED_ORIGIN } } }
    }
    if (expression.includes('__dshSettle')) return { result: { value: { mutations: 1, settled: true } } }
    return { result: { value: 'evaluated' } }
  })
  const report = await browser.hover('e2')
  assert.deepEqual(report.changed, ['dom'])
})

/**
 * Answer the DOM probe a locator miss asks, on top of what the page already says.
 *
 * The page is handed a plain expression, so the probe is recognised by the one
 * literal it reads a name from (`aria-labelledby`) — the same way the other
 * probes in this suite are recognised by theirs.
 * @param page - the fake page to answer on.
 * @param answer - what the DOM should say; a function, for a page that changes.
 */
function answerHiddenProbe(page: FakePage, answer: unknown | (() => unknown)): void {
  page.cdp.answers.set('Runtime.evaluate', (params: Record<string, unknown>) => {
    const expression = String(params['expression'] ?? '')
    if (expression.includes('performance.timeOrigin')) {
      return { result: { value: { url: page.url, title: `title of ${page.url}`, origin: OBSERVED_ORIGIN } } }
    }
    if (expression.includes('aria-labelledby')) {
      return { result: { value: typeof answer === 'function' ? (answer as () => unknown)() : answer } }
    }
    return { result: { value: 'evaluated' } }
  })
}

/**
 * The question the DOM was asked about hidden matches, when it was asked one.
 * @param page - the fake page to read.
 * @returns the evaluate call's parameters, or `undefined` when nothing was asked.
 */
function hiddenProbeCall(page: FakePage): Record<string, unknown> | undefined {
  return page.cdp.method('Runtime.evaluate')
    .map(call => call.params)
    .find(params => String(params['expression']).includes('aria-labelledby'))
}

test('a click that names nothing visible says what the DOM holds and why it is hidden', async () => {
  const { browser, page } = await started()
  answerHiddenProbe(page, { count: 1, reason: 'visibility:hidden' })
  await assert.rejects(() => browser.click({ role: 'button', name: 'Add an image' }), (error: Error) => {
    assert.match(error.message, /no element matches button "Add an image"/)
    assert.match(
      error.message,
      /Note: found 1 hidden match in DOM \(e\.g\. visibility:hidden\); try hovering its container or using paste\/input mode\./,
    )
    return true
  })
  assert.deepEqual(pointerCalls(page), [])
  // The question the DOM was asked is the locator the caller wrote, not a
  // second guess at it.
  assert.match(String(hiddenProbeCall(page)?.['expression']), /"kind":"role","role":"button","name":"Add an image"/)
})

test('a hover that names nothing visible adds the same sentence', async () => {
  const { browser, page } = await started()
  answerHiddenProbe(page, { count: 3, reason: 'opacity:0' })
  await assert.rejects(
    () => browser.hover({ text: 'Add an image' }),
    /Note: found 3 hidden matches in DOM \(e\.g\. opacity:0\)/,
  )
  assert.deepEqual(pointerCalls(page), [])
})

test('a DOM with no hidden match leaves the refusal exactly as it was', async () => {
  const { browser, page } = await started()
  answerHiddenProbe(page, { count: 0 })
  const message = await browser.click({ role: 'button', name: 'Nope' }).catch((error: Error) => error.message)
  assert.match(String(message), /no element matches button "Nope"/)
  assert.doesNotMatch(String(message), /Note: found/)
})

test('a DOM probe that cannot answer leaves the refusal exactly as it was', async () => {
  const { browser, page } = await started()
  page.cdp.answers.set('Runtime.evaluate', (params: Record<string, unknown>) => {
    const expression = String(params['expression'] ?? '')
    if (expression.includes('performance.timeOrigin')) {
      return { result: { value: { url: page.url, title: `title of ${page.url}`, origin: OBSERVED_ORIGIN } } }
    }
    if (expression.includes('aria-labelledby')) throw new Error('Execution context was destroyed')
    return { result: { value: 'evaluated' } }
  })
  const message = await browser.click({ role: 'button', name: 'Nope' }).catch((error: Error) => error.message)
  assert.match(String(message), /no element matches button "Nope"/)
  assert.doesNotMatch(String(message), /Note: found/)
})

test('a stale ref is refused without asking the DOM about hidden matches', async () => {
  const { browser, page } = await started()
  // A ref names an answer about one document; there is no locator to put to the
  // DOM, and a hidden match could not be what the caller meant anyway.
  await assert.rejects(() => browser.click('e9'), /not a ref from a snapshot/)
  assert.equal(hiddenProbeCall(page), undefined)
})

test('a snapshot query nobody answered says what the DOM holds and why it is hidden', async () => {
  const { browser, page } = await started()
  answerHiddenProbe(page, { count: 2, reason: 'display:none' })
  const snapshot = await browser.snapshot({ find: 'Add an image' })
  assert.match(snapshot.text, /Nothing in the page matches "Add an image"/)
  assert.match(snapshot.text, /Note: found 2 hidden matches in DOM \(e\.g\. display:none\)/)
  // A substring query is case-insensitive in the tree, so the DOM is asked in
  // the same normalized form rather than with the caller's capitalisation.
  assert.match(String(hiddenProbeCall(page)?.['expression']), /"kind":"text","text":"add an image"/)
})

test('a snapshot query searches the DOM with the expression it searched the tree with', async () => {
  const { browser, page } = await started()
  answerHiddenProbe(page, { count: 1, reason: 'zero-size' })
  const snapshot = await browser.snapshot({ find: '/add\\s+an image/i' })
  assert.match(snapshot.text, /Note: found 1 hidden match in DOM \(e\.g\. zero-size\)/)
  assert.match(
    String(hiddenProbeCall(page)?.['expression']),
    /"kind":"regex","source":"add\\\\s\+an image","flags":"i"/,
  )
})

test('a selector that reaches an element with no box says what the DOM hides it with', async () => {
  const { browser, page } = await started()
  // A selector is answered by the page's own walk, so it reaches the hidden
  // button the accessibility tree does not describe: the call resolves, and only
  // the press discovers there is nothing to press. That refusal is the second
  // place the DOM's answer belongs.
  page.cdp.answers.set('Runtime.evaluate', (params: Record<string, unknown>) => {
    const expression = String(params['expression'] ?? '')
    if (expression.includes('performance.timeOrigin')) {
      return { result: { value: { url: page.url, title: `title of ${page.url}`, origin: OBSERVED_ORIGIN } } }
    }
    if (expression.includes('const selector = ')) return { result: { value: 1 } }
    if (expression === 'globalThis.__dshMatches[0]') return { result: { objectId: 'match-0' } }
    if (expression.includes('aria-labelledby')) {
      return { result: { value: { count: 1, reason: 'display:none' } } }
    }
    return { result: { value: 'evaluated' } }
  })
  page.cdp.answers.set('DOM.describeNode', { node: { backendNodeId: 99, nodeName: 'BUTTON' } })
  page.cdp.answers.set('Runtime.callFunctionOn', { result: { value: { ok: false } } })
  await assert.rejects(() => browser.click({ selector: '#add' }), (error: Error) => {
    assert.match(error.message, /has no visible box in the page/)
    assert.match(error.message, /Note: found 1 hidden match in DOM \(e\.g\. display:none\)/)
    return true
  })
  assert.deepEqual(pointerCalls(page), [])
})

test('a refusal that is not about drawing the element gains no note', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  // The page says a disabled control would drop the press. A hidden match
  // elsewhere on the page says nothing about that, so the refusal keeps its
  // words even though the DOM probe would have answered.
  answerHiddenProbe(page, { count: 2, reason: 'visibility:hidden' })
  page.cdp.answers.set('Runtime.callFunctionOn', { result: { value: { ...PRESS, dis: true } } })
  const message = await browser.click('e2').catch((error: Error) => error.message)
  assert.match(String(message), /is disabled/)
  assert.doesNotMatch(String(message), /Note: found/)
  assert.deepEqual(pointerCalls(page), [])
})

test('a snapshot query that matched asks the DOM nothing', async () => {
  const { browser, page } = await started()
  const snapshot = await browser.snapshot({ find: 'Send' })
  assert.match(snapshot.text, /1 node matches "Send"/)
  assert.equal(hiddenProbeCall(page), undefined)
})

test('a chooser waits ten seconds unless the caller names a budget', () => {
  // Measured 2026-12-10: five seconds was not enough for a control that builds
  // its input from a promise, and the old default turned that into "no file
  // chooser opened".
  assert.equal(chooserBudget(undefined), 10_000)
  assert.equal(chooserBudget(500), 500)
  // The cap is the caller's protection against its own arithmetic.
  assert.equal(chooserBudget(90_000), 30_000)
  assert.throws(() => chooserBudget(0), /positive timeoutMs/)
  assert.throws(() => chooserBudget(Number.NaN), /positive timeoutMs/)
})

test('a settle budget is a whole number of milliseconds, or nothing at all', () => {
  assert.equal(uploadSettleBudget(undefined), 0)
  assert.equal(uploadSettleBudget(0), 0)
  assert.equal(uploadSettleBudget(5_000), 5_000)
  assert.equal(uploadSettleBudget(60_000), 60_000)
  assert.throws(() => uploadSettleBudget(-1), /settleMs -1/)
  assert.throws(() => uploadSettleBudget(60_001), /settleMs 60001/)
  assert.throws(() => uploadSettleBudget(1.5), /settleMs 1.5/)
})

test('a settle summary of the page clips what the page reports', () => {
  // A data: URL is a legitimate image source and can be megabytes; the result is
  // conversation history, so the page does not get to decide its length.
  const long = `data:image/png;base64,${'A'.repeat(500)}`
  const summary = readUploadSettle(
    { settled: true, images: [long, 'https://cdn.test/a.png'], text: `line one\n\n  line two  ` },
    { images: [], text: '' },
  )
  assert.equal(summary?.settled, true)
  assert.equal(summary?.images?.[0]?.length, 201)
  assert.ok(summary?.images?.[0]?.endsWith('…'))
  assert.equal(summary?.images?.[1], 'https://cdn.test/a.png')
  assert.equal(summary?.textChanged, 'line one line two')
  // A summary with no new image and no changed text says neither.
  assert.deepEqual(readUploadSettle({ settled: false, images: [], text: '' }, { images: [], text: '' }), {
    settled: false,
  })
  // A page cannot make the tool result carry a thousand URLs.
  const many = readUploadSettle({ settled: true, images: Array.from({ length: 40 }, (_, i) => `https://x/${String(i)}`) }, { images: [] })
  assert.equal(many?.images?.length, 10)
  // Nothing usable reads as nothing to say.
  assert.equal(readUploadSettle('evaluated', { images: [] }), undefined)
  assert.deepEqual(readUploadBaseline({ images: ['a', 3, 'b'], text: 'x' }), { images: ['a', 'b'], text: 'x' })
  assert.deepEqual(readUploadBaseline('evaluated'), undefined)
})

test('the settle probe ends as soon as the page has a real URL, not when the budget does', async () => {
  // The probe is page source, so it is run here against the smallest document it
  // reads: one img whose src changes from a blob: to a real URL between polls.
  let src = 'blob:https://example.test/1'
  const image = { get currentSrc() { return src }, get src() { return src } }
  const document = {
    querySelectorAll: (selector: string) => selector === 'img' ? [image] : [],
    activeElement: null,
  }
  const run = new Function('globalThis', `return (${uploadSettleProbe()})`) as
    (scope: unknown) => (budget: number, baseline: unknown) => Promise<unknown>
  const probe = run({ document })
  const started = Date.now()
  const answer = probe.call(null, 5_000, { images: [] })
  // The page turns its temporary URL into a real one on the second poll.
  setTimeout(() => { src = 'https://cdn.test/cover.png' }, 300)
  const settled = await answer as { settled: boolean; images: string[] }
  assert.equal(settled.settled, true)
  assert.deepEqual(settled.images, ['https://cdn.test/cover.png'])
  // Early exit is the point: the whole point of the poll is not to sit out a
  // five-second budget after the page has already answered.
  assert.ok(Date.now() - started < 2_000, 'the probe waited out its budget after the page settled')
})

test('the settle probe waits while the page still shows an upload placeholder', async () => {
  let text = 'Uploading cover.png…'
  const editor = {
    nodeType: 1,
    tagName: 'TEXTAREA',
    isContentEditable: false,
    shadowRoot: null,
    getAttribute: () => null,
    get value() { return text },
  }
  const document = { querySelectorAll: () => [], activeElement: editor }
  const run = new Function('globalThis', `return (${uploadReadingProbe()})`) as
    (scope: unknown) => () => unknown
  const reading = run({ document }).call(null) as { text?: string }
  assert.equal(reading.text, 'Uploading cover.png…')
  const settle = new Function('globalThis', `return (${uploadSettleProbe()})`) as
    (scope: unknown) => (budget: number, baseline: unknown) => Promise<unknown>
  const probe = settle({ document })
  const started = Date.now()
  const answer = probe.call(null, 5_000, { images: [], text }) as Promise<{ settled: boolean; text?: string }>
  setTimeout(() => { text = 'cover.png' }, 300)
  const settled = await answer
  assert.equal(settled.settled, true)
  assert.equal(settled.text, 'cover.png')
  assert.ok(Date.now() - started < 2_000, 'the probe waited out its budget after the placeholder went away')
})

test('an upload watched with settleMs reports the URL the page ended with', async () => {
  const files = await uploadFixtures()
  try {
    const { browser, page } = await started()
    await browser.snapshot()
    answerUploadSettle(page, {
      baseline: { images: [] },
      settle: { settled: true, images: ['https://cdn.test/cover.png'], text: 'cover.png' },
    })
    const report = await browser.upload([files.a], { mode: 'input', target: 'e1', settleMs: 2_000 })
    assert.equal(report.mode, 'input')
    assert.deepEqual(report.settle, {
      settled: true,
      images: ['https://cdn.test/cover.png'],
      textChanged: 'cover.png',
    })
  } finally {
    await rm(files.dir, { recursive: true, force: true })
  }
})

test('an upload still showing a blob: URL is reported as not settled, without failing', async () => {
  const files = await uploadFixtures()
  try {
    const { browser, page } = await started()
    await browser.snapshot()
    answerUploadSettle(page, {
      baseline: { images: ['https://old.test/logo.png'], text: '' },
      settle: { settled: false, images: ['blob:https://example.test/1'], text: 'Uploading…' },
    })
    const report = await browser.upload([files.a], { mode: 'input', target: 'e1', settleMs: 50 })
    // Reaching the budget is an answer, not a failure: the files are in either way.
    assert.deepEqual(report.settle, {
      settled: false,
      images: ['blob:https://example.test/1'],
      textChanged: 'Uploading…',
    })
    assert.deepEqual(report.files.map(file => file.name), ['cover.png'])
  } finally {
    await rm(files.dir, { recursive: true, force: true })
  }
})

test('an upload asked to watch nothing never asks the page about settling', async () => {
  const files = await uploadFixtures()
  try {
    const { browser, page } = await started()
    await browser.snapshot()
    page.cdp.answers.set('Runtime.callFunctionOn', { result: { value: { kind: 'file', multiple: true } } })
    const report = await browser.upload([files.a], { mode: 'input', target: 'e1' })
    assert.equal(report.settle, undefined)
    assert.deepEqual(uploadProbeCalls(page), [], 'a call that watched nothing still asked the page')
  } finally {
    await rm(files.dir, { recursive: true, force: true })
  }
})

test('a settle budget the plugin cannot honour is refused before the page is touched', async () => {
  const files = await uploadFixtures()
  try {
    const { browser, page } = await started()
    await browser.snapshot()
    const before = page.cdp.calls.length
    await assert.rejects(() => browser.upload([files.a], { mode: 'input', target: 'e1', settleMs: -1 }), /settleMs -1/)
    await assert.rejects(
      () => browser.upload([files.a], { mode: 'input', target: 'e1', settleMs: 60_001 }),
      /settleMs 60001/,
    )
    assert.equal(page.cdp.calls.length, before, 'a refused budget still touched the page')
  } finally {
    await rm(files.dir, { recursive: true, force: true })
  }
})

/**
 * Answer the two probes an upload's settle summary asks.
 *
 * The baseline probe and the settle probe share their reading half, so the
 * settle answer is recognised by its own clock expression and checked first; the
 * file-input probe keeps the answer it would give anyway.
 * @param page - the fake page to answer on.
 * @param ui - what the page shows before and after the upload.
 */
function answerUploadSettle(
  page: FakePage,
  ui: { baseline: { images: string[]; text?: string }; settle: unknown },
): void {
  page.cdp.answers.set('Runtime.callFunctionOn', (params: Record<string, unknown>) => {
    const source = String(params['functionDeclaration'] ?? '')
    if (source.includes('Date.now()')) return { result: { value: ui.settle } }
    if (source.includes('readImages')) return { result: { value: ui.baseline } }
    return { result: { value: { kind: 'file', multiple: true } } }
  })
}

/**
 * Every call one of the upload's settle probes made, for "was it asked at all".
 * @param page - the fake page to read.
 * @returns the calls whose source carries the probes' reading half.
 */
function uploadProbeCalls(page: FakePage): Record<string, unknown>[] {
  return [
    ...page.cdp.method('Runtime.callFunctionOn').map(call => call.params),
    ...page.cdp.method('Runtime.evaluate').map(call => call.params),
  ].filter(params => String(params['functionDeclaration'] ?? params['expression'] ?? '').includes('readImages'))
}

test('the set probe writes through the prototype setter and dispatches bubbling events', () => {
  const events: { type: string; bubbles?: boolean }[] = []
  const writes: string[] = []
  class FakeEvent {
    readonly type: string
    readonly bubbles: boolean | undefined
    constructor(type: string, init?: { bubbles?: boolean }) {
      this.type = type
      this.bubbles = init?.bubbles
    }
  }
  const proto = {}
  Object.defineProperty(proto, 'value', {
    get(this: { held?: string }) { return this.held ?? 'old' },
    set(this: { held?: string }, next: string) { writes.push(next); this.held = next },
  })
  // The probe asks the page's own constructor for its prototype descriptor, so
  // the fake is a constructor whose prototype holds the accessor.
  function FakeInput(): void {}
  FakeInput.prototype = proto
  const view = { HTMLInputElement: FakeInput, HTMLTextAreaElement: FakeInput, Event: FakeEvent }
  const element = Object.create(proto) as Record<string, unknown>
  Object.assign(element, {
    nodeType: 1,
    tagName: 'INPUT',
    disabled: false,
    readOnly: false,
    ownerDocument: { defaultView: view },
    getAttribute: () => 'text',
    dispatchEvent: (event: { type: string; bubbles?: boolean }) => { events.push(event); return true },
  })
  const call = new Function(`return (${setValueProbe()})`) as () => (value: string, clear: boolean) => unknown
  const answer = call().call(element, 'hello', true) as { kind: string; value?: string }
  assert.deepEqual(answer, { kind: 'set', value: 'hello' })
  // One write, through the prototype's own setter — not through the instance,
  // which is where a framework keeps the value it last rendered.
  assert.deepEqual(writes, ['hello'])
  assert.deepEqual(
    events.map(event => ({ type: event.type, bubbles: event.bubbles })),
    [{ type: 'input', bubbles: true }, { type: 'change', bubbles: true }],
  )
  // A second call that does not clear appends to what the field holds.
  const appended = call().call(element, ' world', false) as { kind: string; value?: string }
  assert.deepEqual(appended, { kind: 'set', value: 'hello world' })
})

test('the set probe refuses what it cannot write, and says which element it was', () => {
  const view = { HTMLInputElement: class {}, HTMLTextAreaElement: class {}, Event: class {} }
  const build = (tag: string, extra: Record<string, unknown> = {}): Record<string, unknown> => Object.assign({
    nodeType: 1,
    tagName: tag.toUpperCase(),
    disabled: false,
    readOnly: false,
    ownerDocument: { defaultView: view },
    getAttribute: () => null,
    dispatchEvent: () => true,
  }, extra)
  const call = new Function(`return (${setValueProbe()})`) as () => (value: string, clear: boolean) => unknown
  assert.deepEqual(
    call().call(build('div')),
    { kind: 'refused', why: 'not-a-field', detail: 'div' },
    'a div has no value to set',
  )
  assert.deepEqual(
    call().call(build('input', { getAttribute: () => 'checkbox' })),
    { kind: 'refused', why: 'not-text-input', detail: 'checkbox' },
  )
  assert.deepEqual(call().call(build('input', { disabled: true })), { kind: 'refused', why: 'disabled' })
  assert.deepEqual(call().call(build('textarea', { readOnly: true })), { kind: 'refused', why: 'readonly' })
  assert.deepEqual(
    call().call(build('input')),
    { kind: 'refused', why: 'no-setter' },
    'a page without a native value setter is refused rather than silently writing nothing',
  )
  // A page that answers something else is not believed.
  assert.deepEqual(readSetValue({ kind: 'set' }), { kind: 'set', value: '' })
  assert.deepEqual(readSetValue(undefined), { kind: 'refused', why: 'no-answer' })
})

/** A fake page that answers the set probe with one verdict. */
async function setVerdict(verdict: unknown): Promise<{ browser: SessionBrowser; page: FakePage }> {
  const { browser, page } = await started()
  await browser.snapshot()
  page.cdp.answers.set('Runtime.callFunctionOn', (params: Record<string, unknown>) => {
    const source = String(params['functionDeclaration'] ?? '')
    if (source.includes('getOwnPropertyDescriptor')) return { result: { value: verdict } }
    return { result: { value: PRESS } }
  })
  return { browser, page }
}

test('mode set writes a field through its own value setter, and presses the key afterwards', async () => {
  const { browser, page } = await setVerdict({ kind: 'set', value: 'hello' })
  const report = await browser.type('e1', 'hello', { mode: 'set', key: 'Enter' })
  assert.deepEqual(report.element, { role: 'textbox', name: 'Email' })
  // The call carried the text and the clear choice the mode computes.
  const set = page.cdp.method('Runtime.callFunctionOn')
    .find(call => String(call.params['functionDeclaration']).includes('getOwnPropertyDescriptor'))
  assert.deepEqual(set?.params['arguments'], [{ value: 'hello' }, { value: true }])
  // One key, after the write.
  assert.deepEqual(
    page.cdp.method('Input.dispatchKeyEvent').map(call => call.params['key']),
    ['Enter', 'Enter'],
  )
  // Nothing was typed and nothing was pasted: this mode is a setter, not a gesture.
  assert.deepEqual(page.cdp.method('Input.insertText'), [])
})

test('mode set appends when clear is false, and clears when the value is empty', async () => {
  const appended = await setVerdict({ kind: 'set', value: 'old and new' })
  await appended.browser.type('e1', ' and new', { mode: 'set', clear: false })
  const first = appended.page.cdp.method('Runtime.callFunctionOn')
    .find(call => String(call.params['functionDeclaration']).includes('getOwnPropertyDescriptor'))
  assert.deepEqual(first?.params['arguments'], [{ value: ' and new' }, { value: false }])

  const cleared = await setVerdict({ kind: 'set', value: '' })
  await cleared.browser.type('e1', '', { mode: 'set' })
  const second = cleared.page.cdp.method('Runtime.callFunctionOn')
    .find(call => String(call.params['functionDeclaration']).includes('getOwnPropertyDescriptor'))
  assert.deepEqual(second?.params['arguments'], [{ value: '' }, { value: true }])
  assert.deepEqual(cleared.page.cdp.method('Input.insertText'), [], 'an empty set typed something')
})

test('mode set refuses an element that is not a text field, in the page\'s terms', async () => {
  const cases: [unknown, RegExp][] = [
    [{ kind: 'refused', why: 'not-a-field', detail: 'div' }, /is not an <input> or a <textarea> \(div\)/],
    [{ kind: 'refused', why: 'not-text-input', detail: 'checkbox' }, /is an <input type="checkbox">/],
    [{ kind: 'refused', why: 'disabled' }, /is disabled/],
    [{ kind: 'refused', why: 'readonly' }, /is read-only/],
    [{ kind: 'refused', why: 'no-setter' }, /did not give .* a native value setter/],
    [{ kind: 'refused', why: 'setter-threw', detail: 'Invalid value' }, /refused the value written to .*: Invalid value/],
    [undefined, /did not say whether it took the value/],
  ]
  for (const [verdict, expected] of cases) {
    const { browser, page } = await setVerdict(verdict)
    await assert.rejects(() => browser.type('e1', 'hello', { mode: 'set' }), expected)
    assert.deepEqual(page.cdp.method('Input.insertText'), [], 'a refused set typed anyway')
  }
})

test('mode set without an element is refused before the browser is touched', async () => {
  const { browser, page } = await started()
  await assert.rejects(() => browser.type(undefined, 'hello', { mode: 'set' }), /mode "set" needs an element/)
  assert.deepEqual(page.cdp.method('DOM.focus'), [], 'a refused set focused something')
})

test('mode set and html are refused together', async () => {
  const { browser } = await started()
  await assert.rejects(
    () => browser.type('e1', 'hello', { mode: 'set', html: '<p>hello</p>' }),
    /html without mode: "paste"/,
  )
})

test('a paste with markup and no value pastes the markup\'s own words', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  page.cdp.answers.set('Runtime.evaluate', (params: Record<string, unknown>) => {
    const expression = String(params['expression'] ?? '')
    if (expression.includes('performance.timeOrigin')) {
      return { result: { value: { url: page.url, title: `title of ${page.url}`, origin: OBSERVED_ORIGIN } } }
    }
    if (expression.includes('ClipboardEvent')) return { result: { value: 'handled' } }
    return { result: { value: 'evaluated' } }
  })
  const report = await browser.type('e1', '', { mode: 'paste', html: '<h2>Title</h2><p>bold &amp; italic</p>' })
  assert.deepEqual(report.element, { role: 'textbox', name: 'Email' })
  // The plain-text half is the markup's words with its blocks on their own
  // lines, which is what an editor that takes only text will insert.
  const paste = page.cdp.method('Runtime.evaluate')
    .map(call => String(call.params['expression']))
    .find(expression => expression.includes('ClipboardEvent'))
  assert.ok(paste !== undefined, 'the call did not offer the page a paste')
  assert.ok(paste.includes(JSON.stringify('Title\nbold & italic')), 'the plain-text half was not the markup\'s words')
  assert.ok(paste.includes('text/html'))
})

test('a typed write the page dropped is retried as a paste, and the catch is reported', async () => {
  const { browser, page } = await started()
  await browser.snapshot()
  // The controlled-editor shape: the typed characters are gone by the time the
  // page settles, while the paste the retry offers is committed by its model.
  answerReadback(
    page,
    { length: 0, sample: '' }, { length: 0, sample: '' },
    { length: 0, sample: '' }, { length: 7, sample: 'a@b.c' },
  )
  // An empty field is `empty`, not `unchanged`, so this one does not fall back:
  // it is the shape the readback already explains, and the paste would produce
  // the same nothing. The next test is the one that does.
  const first = await browser.type('e1', 'a@b.c')
  assert.equal(first.readback?.empty, true)
  assert.equal(first.fellBackTo, undefined)

  answerReadback(
    page,
    { length: 5, sample: 'draft' }, { length: 5, sample: 'draft' },
    { length: 5, sample: 'draft' }, { length: 5, sample: 'a@b.c' },
  )
  const report = await browser.type('e1', 'a@b.c')
  assert.equal(report.fellBackTo, 'paste')
  assert.deepEqual(report.readback, { beforeLength: 5, afterLength: 5, empty: false, unchanged: false })
  assert.ok(
    page.cdp.method('Runtime.evaluate').some(call => String(call.params.expression).includes('ClipboardEvent')),
    'the retry was not a paste',
  )
})

