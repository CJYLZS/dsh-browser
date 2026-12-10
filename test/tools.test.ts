/**
 * What a tool result says.
 *
 * The tools are the only thing the model sees of the browser, so their results
 * are part of the model's world: "Clicked e2" says nothing about whether the
 * click did anything, and a snapshot that hides where in the page it was taken
 * makes "scroll down" unverifiable. These tests hold the wording that fixes
 * both, and the formats are asserted as text because a model reads them as text.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { actionText, changedText, changesText, clipAttribute, consoleText, evaluateText, readable, shotBlocks, shotText, snapshotText, tabsActionText, tabsText, uploadText, waitBudget, waitCondition, waitText, wholePixels } from '../src/tools/index.ts'
import type { ActionReport, TabSummary, WaitValue } from '../src/browser/session-browser.ts'
import type { ImageRef } from '../src/tools/attach.ts'

/** The image reference a fake attachment store hands back. */
const REF: ImageRef = { attachmentId: 'att-1', mediaType: 'image/jpeg', bytes: 100, width: 10, height: 10 }

/** The pages a result carries, with the second one active. */
const TABS: TabSummary[] = [
  { index: 0, url: 'https://example.test/first', active: false, targetId: 'target-0', title: 'First' },
  { index: 1, url: 'https://example.test/second', active: true, targetId: 'target-1', title: 'Second' },
]

/**
 * Build an action report.
 * @param report - the fields this test cares about.
 * @returns the report, with the settled-and-unchanged defaults filled in.
 */
function report(report: Partial<ActionReport> = {}): ActionReport {
  return {
    url: 'https://example.test/form',
    title: 'Form',
    changed: [],
    mutations: 0,
    settled: true,
    ...report,
  }
}

test('an action that changed nothing says so rather than leaving it to be guessed', () => {
  const text = changedText(report())
  assert.match(text, /^The page did not change\./)
  // The line a model gets wrong most expensively: "did not change" invites a
  // second identical press, so the sentence says what it is evidence *of*.
  assert.match(text, /not a verdict on the action/)
  assert.match(text, /look further rather than pressing again/)
  // What the list can and cannot see is part of reading it honestly: only DOM
  // mutations are watched, so a value written straight into a control leaves no
  // record, and a caller that expected one has to read the control back.
  assert.match(text, /Only DOM mutations are listed/)
  assert.match(text, /an input's value, a checkbox's checked, a select's selectedIndex/)
})

test('an action that changed the page names what changed', () => {
  assert.equal(changedText(report({ changed: ['url', 'title', 'dom'] })), 'The page changed: url, title, dom.')
})

test('an action that never settled is reported as unfinished, with what it did see', () => {
  assert.equal(
    changedText(report({ settled: false, changed: ['dom'] })),
    'The page was still changing when this returned (changed: dom).',
  )
  assert.equal(
    changedText(report({ settled: false })),
    'The page was still changing when this returned.',
  )
})

test('a sandboxed document is named instead of being reported as unchanged', () => {
  // "The page did not change" is evidence about an action, and this page cannot
  // produce evidence about anything: nothing in it runs. Measured 2026-11-02 on
  // a raw file page, whose `sandbox` header suspends the document's script.
  const text = changedText(report({ staticDocument: true }))
  assert.match(text, /runs no script of its own/)
  assert.match(text, /sandboxed document/)
  assert.doesNotMatch(text, /did not change/)
  // The caller's next step is reading it, so the sentence names the tools that
  // work there rather than leaving it to try an action that cannot.
  assert.match(text, /browser_snapshot or browser_evaluate/)
})

test('a click result names the element, the address, and the outcome', () => {
  assert.equal(
    actionText('Clicked button "Send"', report({ changed: ['dom'], mutations: 3 }), TABS),
    [
      'Clicked button "Send".',
      'Page: https://example.test/form — "Form"',
      'The page changed: dom.',
      '',
      '[0] target-0 https://example.test/first',
      '[active] target-1 https://example.test/second',
    ].join('\n'),
  )
})

test('an action that navigated shows the address it landed on, not the one it left', () => {
  const text = actionText('Clicked link "This week"', report({
    url: 'https://example.test/trending?since=weekly',
    title: 'Trending',
    changed: ['url', 'title'],
  }), TABS)
  assert.match(text, /Page: https:\/\/example\.test\/trending\?since=weekly — "Trending"/)
  assert.match(text, /The page changed: url, title\./)
})

test('a result says when the element had been replaced and was found again', () => {
  const text = actionText('Clicked button "Send"', report({
    element: { role: 'button', name: 'Send' },
    recovered: true,
  }), TABS)
  assert.match(text, /found again by its role and name/)
})

test('a result says when something else received the click', () => {
  const text = actionText('Clicked link "Docs"', report({
    element: { role: 'link', name: 'Docs' },
    obstructed: { role: 'generic', name: 'View all solutions' },
  }), TABS)
  assert.match(
    text,
    /\nThe click was received by generic "View all solutions", which is over the element the ref named\./,
  )
})

test('an obstruction that has a ref names it, so the next call can aim at it', () => {
  // The refusal already says a click is blocked; the ref turns that from a fact
  // the caller has to hunt down into the element its next call acts on.
  const text = actionText('Clicked button "Post"', report({
    element: { role: 'button', name: 'Post' },
    obstructed: { role: 'generic', name: 'Say something', ref: 'e7' },
  }), TABS)
  assert.match(text, /received by generic "Say something" \[ref=e7\]/)
})

test('a forced hover says where the pointer went, because a hover is not a press', () => {
  // The sentence is the same fact as a click's obstruction, read as the gesture
  // that was actually made: "the click was received by" would describe a press
  // this call never sent.
  const text = actionText('Moved the pointer over button "Add"', report({
    element: { role: 'button', name: 'Add' },
    obstructed: { role: 'generic', name: 'Floating menu', ref: 'e7' },
  }), TABS, 'The pointer went to')
  assert.match(
    text,
    /\nThe pointer went to generic "Floating menu" \[ref=e7\], which is over the element the ref named\./,
  )
  assert.doesNotMatch(text, /click was received/)
})

test('a write that came back empty warns that a controlled editor may have dropped it', () => {
  // Measured 2026-12-09 on real community sites: the call returns a success,
  // the field is empty, and only a screenshot used to show it.
  const text = actionText('Typed "hello" into textbox "Comment"', report({
    element: { role: 'textbox', name: 'Comment' },
    readback: { beforeLength: 9, afterLength: 0, empty: true, unchanged: false },
  }), TABS)
  assert.match(text, /read back empty \(0 chars\) after typing/)
  assert.match(text, /controlled or rich-text editor/)
  assert.match(text, /mode: "paste"/)
  assert.match(text, /Markdown mode/)
})

test('a write that left the field untouched warns with both counts', () => {
  const text = actionText('Typed "hello" into textbox "Comment"', report({
    element: { role: 'textbox', name: 'Comment' },
    readback: { beforeLength: 12, afterLength: 12, empty: false, unchanged: true },
  }), TABS)
  assert.match(text, /did not change after typing \(12 → 12 chars\)/)
  assert.match(text, /mode: "paste"/)
})

test('a write that landed reads clean, with no warning noise', () => {
  // The two cases that matter have to stand out: a line on every successful
  // field would bury them.
  const text = actionText('Typed "hello" into textbox "Comment"', report({
    element: { role: 'textbox', name: 'Comment' },
    readback: { beforeLength: 0, afterLength: 5, empty: false, unchanged: false },
  }), TABS)
  assert.doesNotMatch(text, /read back empty|did not change after typing/)
  assert.doesNotMatch(text, /mode: "paste"|Markdown mode/)
})

test('a typed result names the text and the element it went into', () => {
  const text = actionText(
    `Typed ${JSON.stringify('a@b.c')} into textbox "Email"`,
    report({ element: { role: 'textbox', name: 'Email' }, changed: ['dom'] }),
    TABS,
  )
  assert.match(text, /^Typed "a@b\.c" into textbox "Email"\./)
})

test('a result lists what the page changed, in the words the page used', () => {
  assert.equal(
    changesText([
      { kind: 'added', tag: 'div', role: 'status', preview: '先在实例表里点一行' },
      { kind: 'attribute', tag: 'button', preview: '启动并连接', attribute: 'disabled', from: 'true' },
      { kind: 'text', tag: 'p', from: '24.1k', to: '24.2k' },
      { kind: 'removed', tag: 'li', preview: '已连接的实例' },
    ], 0),
    'dom: +1 status "先在实例表里点一行"; ~ button "启动并连接" disabled: "true" → (none); '
    + '~ p "24.1k" → "24.2k"; -1 li "已连接的实例"',
  )
})

test('a change with nothing to say is just its direction and its element', () => {
  assert.equal(changesText([{ kind: 'added', tag: 'span' }], 0), 'dom: +1 span')
  assert.equal(
    changesText([{ kind: 'attribute', tag: 'button', preview: 'Save', attribute: 'disabled' }], 0),
    'dom: ~ button "Save" disabled: (none) → (none)',
    'an attribute with no value either side still says which attribute moved',
  )
})

test('an empty attribute value reads as a value, so the two directions differ', () => {
  // `disabled=""` is how a boolean attribute looks, and the empty string is
  // what the page reports for it (`from` on removal, `to` on addition).
  assert.equal(
    changesText([{ kind: 'attribute', tag: 'button', preview: 'Save', attribute: 'disabled', from: '' }], 0),
    'dom: ~ button "Save" disabled: "" → (none)',
  )
  assert.equal(
    changesText([{ kind: 'attribute', tag: 'button', preview: 'Save', attribute: 'disabled', to: '' }], 0),
    'dom: ~ button "Save" disabled: (none) → ""',
  )
})

test('changes a result could not fit are counted where they were left out', () => {
  assert.equal(
    changesText([{ kind: 'added', tag: 'li' }], 1),
    'dom: +1 li; and 1 more change',
  )
  assert.match(changesText([{ kind: 'added', tag: 'li' }], 4), /and 4 more changes$/)
})

test('a result with no changes says nothing about changes', () => {
  assert.equal(changesText([], 0), '')
})

test('a result carries the change list under the outcome line', () => {
  const text = actionText('Clicked button "Send"', report({
    changed: ['dom'],
    mutations: 1,
    changes: [{ kind: 'added', tag: 'div', role: 'status', preview: 'Saved' }],
  }), TABS)
  assert.match(text, /\nThe page changed: dom\.\ndom: \+1 status "Saved"\n/)
})

test('a wait result says it matched, and what matched', () => {
  assert.equal(
    waitText({ text: 'Send' }, {
      matched: true, waitedMs: 320, url: 'https://example.test/form', title: 'Form',
      element: { role: 'button', name: 'Send' }, matches: 1, tabs: TABS,
    }),
    [
      'Waited 0.3 s — button "Send" is on the page.',
      'Page: https://example.test/form — "Form"',
      '',
      '[0] target-0 https://example.test/first',
      '[active] target-1 https://example.test/second',
    ].join('\n'),
  )
})

test('a wait that matched several elements says a click on them would be refused', () => {
  const text = waitText({ role: 'button', name: 'Start' }, {
    matched: true, waitedMs: 5_000, url: 'https://example.test/form', title: 'Form',
    element: { role: 'button', name: 'Start' }, matches: 3, tabs: TABS,
  })
  assert.match(text, /^Waited 5\.0 s — 3 elements match/)
  assert.match(text, /ambiguous/)
})

test('a wait that was given an index does not call the locator ambiguous', () => {
  // Several matches are not a problem when the caller already said which one:
  // telling it to narrow a locator that named exactly one element would send it
  // looking for a mistake it did not make.
  const value: WaitValue = {
    matched: true, waitedMs: 1_000, url: 'https://example.test/form', title: 'Form',
    element: { role: 'button', name: 'Start' }, matches: 3, tabs: TABS,
  }
  const text = waitText({ role: 'button', name: 'Start', index: 1 }, value)
  assert.match(text, /^Waited 1\.0 s — button "Start" is on the page\./)
  assert.doesNotMatch(text, /ambiguous/)
  // A timeout still says which position was asked for, and how many matched —
  // "nothing matched" alone would blame the page for the caller's index.
  const timedOut = waitText({ role: 'button', name: 'Start', index: 1 }, {
    matched: false, waitedMs: 5_000, url: 'https://example.test/form', title: 'Form',
    matches: 3, tabs: TABS,
  })
  assert.match(timedOut, /nothing matched button "Start" at index 1/)
  assert.match(timedOut, /3 matched, so this index names none of them/)
})

test('a wait that ran out of time says so and points at the snapshot', () => {
  const text = waitText({ text: 'ready' }, {
    matched: false, waitedMs: 10_000, url: 'https://example.test/form', title: 'Form', tabs: TABS,
  })
  assert.match(text, /^Waited 10\.0 s and nothing matched text "ready"; take a browser_snapshot/)
})

test('a wait for a usable element reads its two outcomes differently', () => {
  // The distinction the wait exists for: "the page has not enabled it yet" is
  // not "nothing by that name is here".
  assert.match(
    waitText({ role: 'button', name: 'Submit', enabled: true }, {
      matched: true, waitedMs: 3_200, url: 'https://example.test/form', title: 'Form',
      element: { role: 'button', name: 'Submit' }, matches: 1, tabs: TABS,
    }),
    /^Waited 3\.2 s — button "Submit" is on the page and can take a press\./,
  )
  assert.match(
    waitText({ role: 'button', name: 'Submit', enabled: true }, {
      matched: false, waitedMs: 5_000, url: 'https://example.test/form', title: 'Form',
      matches: 1, disabled: 1, tabs: TABS,
    }),
    new RegExp(
      '^Waited 5\\.0 s and nothing usable matched button "Submit"; the element it names is on the '
      + 'page, and the page says it is disabled; take a browser_snapshot',
    ),
  )
})

test('a wait on an address and a fixed wait each say what they waited for', () => {
  assert.match(
    waitText({ url: 'ready' }, {
      matched: true, waitedMs: 1_000, url: 'https://example.test/ready', title: 'Ready', tabs: TABS,
    }),
    /^Waited 1\.0 s — the address contains "ready"\./,
  )
  assert.match(
    waitText({ time: 8_000 }, {
      matched: true, waitedMs: 8_000, url: 'https://example.test/form', title: 'Form', tabs: TABS,
    }),
    /^Waited 8\.0 s \(a fixed wait\)\./,
  )
})

test('a wait for something to be gone says it is gone, or that it is still there', () => {
  const gone = waitText({ text: '![Uploading image]', absent: true }, {
    matched: true, waitedMs: 1_200, url: 'https://example.test/post', title: 'Post',
    matches: 0, tabs: TABS,
  })
  assert.match(gone, /^Waited 1\.2 s — text "!\[Uploading image\]" is gone\./)
  const still = waitText({ text: '![Uploading image]', absent: true }, {
    matched: false, waitedMs: 5_000, url: 'https://example.test/post', title: 'Post',
    matches: 1, element: { role: 'generic', name: '![Uploading image]' }, tabs: TABS,
  })
  assert.match(
    still,
    /^Waited 5\.0 s and text "!\[Uploading image\]" is still there \(1 match still there\)/,
  )
  assert.match(still, /browser_snapshot/)
  // An indexed wait is gone when that position is, even while the locator still
  // answers elsewhere; the count says the page is not empty.
  const indexed = waitText({ role: 'button', name: 'Save', index: 2, absent: true }, {
    matched: true, waitedMs: 300, url: 'https://example.test/post', title: 'Post',
    matches: 2, tabs: TABS,
  })
  assert.match(indexed, /button "Save" at index 2 is gone \(2 matches remain, none at that index\)/)
})

test('a wait for something to be hidden says whether it is still drawn', () => {
  const hidden = waitText({ selector: '#veil', hidden: true }, {
    matched: true, waitedMs: 800, url: 'https://example.test/post', title: 'Post',
    matches: 1, tabs: TABS,
  })
  assert.match(hidden, /^Waited 0\.8 s — selector "#veil" is hidden\./)
  const drawn = waitText({ selector: '.toast', hidden: true }, {
    matched: false, waitedMs: 2_000, url: 'https://example.test/post', title: 'Post',
    matches: 2, visible: 1, tabs: TABS,
  })
  assert.match(drawn, /selector "\.toast" is still visible \(1 of 2 matches still visible\)/)
  assert.match(drawn, /browser_snapshot/)
})

test('a wait for an attribute says the value the page has', () => {
  const done = waitText(
    { role: 'image', name: 'photo', attribute: 'src', pattern: '^https://' },
    {
      matched: true, waitedMs: 2_400, url: 'https://example.test/post', title: 'Post',
      element: { role: 'image', name: 'photo' }, matches: 1,
      attributeValue: 'https://cdn.example.test/photo.jpg', tabs: TABS,
    },
  )
  assert.match(done, /^Waited 2\.4 s — image "photo" has src = "https:\/\/cdn\.example\.test\/photo\.jpg"\./)
  const waiting = waitText(
    {
      role: 'image',
      name: 'photo',
      attribute: 'src',
      pattern: '^https://',
      notPattern: '^(blob:|data:)',
    },
    {
      matched: false, waitedMs: 5_000, url: 'https://example.test/post', title: 'Post',
      matches: 1, attributeValue: 'blob:https://example.test/abc', tabs: TABS,
    },
  )
  assert.match(waiting, /still has src = "blob:https:\/\/example\.test\/abc"/)
  // The value alone does not say what was wrong with it, and the reader of the
  // result may not be the caller that wrote the pattern.
  assert.match(waiting, /it was waiting for a value matching "\^https:\/\/" and not matching "\^\(blob:\|data:\)"/)
  // A missing attribute has no value to print, and saying so is the honest form.
  const missing = waitText(
    { role: 'image', name: 'photo', attribute: 'src', notPattern: '^blob:' },
    {
      matched: false, waitedMs: 5_000, url: 'https://example.test/post', title: 'Post',
      matches: 1, tabs: TABS,
    },
  )
  assert.match(missing, /still has no src attribute/)
  // An index the locator never reached is not "an element without the
  // attribute" — there is no element to have one.
  const unreached = waitText(
    { selector: '.thumb', index: 3, attribute: 'src', pattern: '^https://' },
    {
      matched: false, waitedMs: 100, url: 'https://example.test/post', title: 'Post',
      matches: 2, tabs: TABS,
    },
  )
  assert.match(unreached, /selector "\.thumb" has no element at index 3 \(2 matches\)/)
})

test('a wait for an attribute can say which of several matches it found', () => {
  const one = waitText(
    { selector: '.thumb', attribute: 'src', pattern: '^https://' },
    {
      matched: true, waitedMs: 400, url: 'https://example.test/post', title: 'Post',
      element: { role: 'image', name: '' }, matches: 3,
      attributeValue: 'https://cdn.example.test/1.jpg', tabs: TABS,
    },
  )
  assert.match(one, /image has src = "https:\/\/cdn\.example\.test\/1\.jpg" \(one of 3 matches\)/)
})

test('a very long attribute value is quoted only in part', () => {
  // A data: URL is a legal `src` and can be hundreds of kilobytes; the value is
  // there to explain a timeout, not to be the whole payload.
  const long = `data:image/png;base64,${'A'.repeat(500)}`
  const cut = clipAttribute(long)
  assert.equal(cut.length, 201)
  assert.equal(cut.endsWith('…'), true)
  assert.equal(clipAttribute('https://cdn.example.test/1.jpg'), 'https://cdn.example.test/1.jpg')
  assert.equal(clipAttribute(''), '')
})

test('a fixed wait is given its own length as the budget', () => {
  // `browser_wait({ time: 19000 })` used to be refused by a budget it never
  // mentioned: the default 10 s. `time` and `timeoutMs` are one budget, so a
  // call that gives only the length has already given the whole answer.
  assert.equal(waitBudget({ time: 19_000 }), 19_000)
  assert.equal(waitBudget({}), 10_000)
  // An explicit budget still wins, and still has to be the larger of the two.
  assert.equal(waitBudget({ time: 3_000, timeoutMs: 25_000 }), 25_000)
  assert.deepEqual(waitCondition({ time: 19_000 }), { timeMs: 19_000 })
})

test('a fixed wait carries its own time through unchanged, every time', () => {
  // The measured report was `"time" must be an integer` on `{ time: 2500 }`,
  // then a pass on the identical retry. Nothing in this path can do that: the
  // number is read, never rounded, never converted, and the caller's arguments
  // are not written back to — so a second call with the same object can only
  // produce the same answer.
  const args = { time: 2_500 }
  const first = waitCondition(args)
  const second = waitCondition(args)
  assert.deepEqual(first, { timeMs: 2_500 })
  assert.deepEqual(second, first)
  assert.equal(first.timeMs, 2_500)
  assert.equal(Number.isInteger(first.timeMs), true)
  assert.equal(waitBudget(args), 2_500)
  assert.deepEqual(args, { time: 2_500 }, 'a wait wrote back into the caller\'s arguments')
})

test('a fixed wait that outlasts a budget it was given is still refused', () => {
  // The two numbers being one budget is why the conflict is worth naming: a wait
  // that would be cut off before its own end reports a timeout that never was.
  assert.throws(
    () => waitCondition({ time: 19_000, timeoutMs: 5_000 }),
    /they are the same budget/,
  )
  // A derived budget is a budget like any other, so the wait cap still holds.
  assert.throws(() => waitCondition({ time: 31_000 }), /waits at most 30000 ms/)
})

test('a wait for an element state needs the element and stands alone', () => {
  // `absent`, `hidden`, `enabled` and `attribute` are questions about the
  // element a locator names, not conditions of their own: without an element
  // there is nothing to ask, and beside `url` or `time` the call is asking for
  // two different things at once.
  assert.throws(() => waitCondition({ absent: true }), /absent without an element to wait for/)
  assert.throws(() => waitCondition({ hidden: true }), /hidden without an element to wait for/)
  assert.throws(() => waitCondition({ enabled: true }), /enabled without an element to wait for/)
  assert.throws(() => waitCondition({ attribute: 'src' }), /attribute without an element to wait for/)
  for (const state of [{ absent: true }, { hidden: true }, { attribute: 'src' }]) {
    assert.throws(
      () => waitCondition({ text: 'Send', ...state, url: 'ready' }),
      /together with url or time/,
    )
    assert.throws(
      () => waitCondition({ text: 'Send', ...state, time: 10 }),
      /together with url or time/,
    )
  }
  // Two states are two questions about one element. A wait that silently picked
  // one would report the page as ready while the other was still pending.
  assert.throws(
    () => waitCondition({ text: 'Send', absent: true, hidden: true }),
    /more than one element state \(absent, hidden\)/,
  )
  assert.throws(
    () => waitCondition({ text: 'Send', enabled: true, attribute: 'src' }),
    /more than one element state \(enabled, attribute\)/,
  )
})

test('a wait pattern belongs to an attribute, and has to parse before the wait starts', () => {
  assert.throws(
    () => waitCondition({ text: 'Send', pattern: '^https://' }),
    /pattern without attribute/,
  )
  assert.throws(
    () => waitCondition({ text: 'Send', notPattern: '^(blob:|data:)' }),
    /notPattern without attribute/,
  )
  assert.throws(() => waitCondition({ text: 'Send', attribute: '' }), /empty attribute name/)
  // A pattern that never parsed is a mistake in the question, and learning it
  // after the budget ran out would report a timeout that never was.
  assert.throws(
    () => waitCondition({ text: 'Send', attribute: 'src', pattern: '(' }),
    /pattern "\(", which is not a valid regular expression/,
  )
  assert.throws(
    () => waitCondition({ text: 'Send', attribute: 'src', notPattern: '[' }),
    /notPattern "\[", which is not a valid regular expression/,
  )
})

test('a wait for an element state builds the condition the browser reads', () => {
  assert.deepEqual(waitCondition({ text: 'Uploading', absent: true }), {
    locator: { text: 'Uploading' },
    absent: true,
  })
  assert.deepEqual(waitCondition({ role: 'img', name: 'photo', index: 1, hidden: true }), {
    locator: { role: 'img', name: 'photo', index: 1 },
    hidden: true,
  })
  const changed = waitCondition({
    selector: '#shot',
    attribute: 'src',
    pattern: '^https://',
    notPattern: '^(blob:|data:)',
  })
  assert.equal(changed.attribute?.name, 'src')
  assert.equal(changed.attribute?.pattern?.test('https://cdn.example.test/1.jpg'), true)
  assert.equal(changed.attribute?.pattern?.test('blob:https://example.test/1'), false)
  assert.equal(changed.attribute?.notPattern?.test('blob:https://example.test/1'), true)
  assert.equal(changed.attribute?.notPattern?.test('https://cdn.example.test/1.jpg'), false)
  // An attribute on its own only has to exist; no rule is invented for it.
  assert.deepEqual(waitCondition({ text: 'Send', attribute: 'data-state' }), {
    locator: { text: 'Send' },
    attribute: { name: 'data-state' },
  })
  // `false` is how a caller leaves a state out, the same as it does for enabled.
  assert.deepEqual(waitCondition({ text: 'Send', absent: false }), { locator: { text: 'Send' } })
})

test('a wait result carries what the page changed while it waited', () => {
  const text = waitText({ text: 'ready' }, {
    matched: false,
    waitedMs: 10_000,
    url: 'https://example.test/form',
    title: 'Form',
    changes: [{ kind: 'added', tag: 'div', role: 'status', preview: 'engine starting' }],
    tabs: TABS,
  })
  assert.match(text, /\ndom: \+1 status "engine starting"\n/)
})

test('a snapshot result is headed by where in the page it was taken', () => {
  const text = snapshotText({
    info: 'Page info: 1440x900 viewport, page 1440x900 — the whole page is in view',
    text: '- RootWebArea "Form"\n  - button "Send" [ref=e1]',
    tabs: TABS,
  })
  assert.equal(text, [
    'Page info: 1440x900 viewport, page 1440x900 — the whole page is in view',
    '',
    '- RootWebArea "Form"',
    '  - button "Send" [ref=e1]',
    '',
    '[0] target-0 https://example.test/first',
    '[active] target-1 https://example.test/second',
  ].join('\n'))
})

test('a spilled snapshot returns the path and how to read it', () => {
  const text = snapshotText({
    info: 'Page info: 1440x900 viewport, page 1440x900 — the whole page is in view',
    text: '- RootWebArea "Form"\n… 400 more lines are in the file.',
    path: 'C:\\spill\\snapshot.txt',
    hint: 'read C:\\spill\\snapshot.txt with your file tools; grep it if it is long',
    tabs: TABS,
  })
  assert.match(text, /the whole of it is in C:\\spill\\snapshot\.txt/)
  assert.match(text, /read C:\\spill\\snapshot\.txt with your file tools/)
})

test('a page list says which page the tools act on, or that there are none', () => {
  // The id leads each line because it is what a later call copies: selecting
  // and closing pages name one by the id the browser gave it.
  assert.equal(
    tabsText(TABS),
    '[0] target-0 https://example.test/first\n[active] target-1 https://example.test/second',
  )
  assert.equal(tabsText([]), 'No pages are open.')
  // A page the browser has not named yet has no id to print, and saying so is
  // better than printing a line that looks like a page a call could name.
  assert.equal(
    tabsText([{ index: 2, url: 'about:blank', active: false }]),
    '[2] - about:blank',
  )
})

test('a tabs result says what each action did and lists the pages after it', () => {
  assert.equal(
    tabsActionText({ action: 'list', tabs: TABS }),
    '[0] target-0 https://example.test/first\n[active] target-1 https://example.test/second',
  )
  assert.equal(
    tabsActionText({ action: 'list', tabs: [] }),
    'No pages are open. `open` starts the browser and gives it one.',
  )
  assert.equal(
    tabsActionText({ action: 'open', tabs: TABS, targetId: 'target-1', url: 'https://example.test/second' }),
    'Opened a new page on https://example.test/second. Its id is target-1.\n\n'
      + '[0] target-0 https://example.test/first\n[active] target-1 https://example.test/second',
  )
  assert.equal(
    tabsActionText({ action: 'select', tabs: TABS, targetId: 'target-0', url: 'https://example.test/first' }),
    'Now acting on page target-0 (https://example.test/first).\n\n'
      + '[0] target-0 https://example.test/first\n[active] target-1 https://example.test/second',
  )
  assert.equal(
    tabsActionText({ action: 'close', tabs: [], targetId: 'target-1' }),
    'Closed page target-1. That was the last page, so the browser stopped.\n\nNo pages are open.',
  )
})

test('a result says which dialog the page asked and how it was answered', () => {
  const text = actionText('Clicked button "Delete"', report({
    changed: ['dialog'],
    dialogs: [{ type: 'confirm', message: 'Delete this item?', defaultValue: '', handled: 'dismissed' }],
  }), TABS)
  assert.match(text, /A confirm dialog asked "Delete this item\?" and was dismissed\./)
  // The model's next move is the one that matters: dismissing is the answer
  // that changes nothing, and a call can only answer a dialog it announced.
  assert.match(text, /Pass dialog: "accept" on the call that opens it/)
})

test('a dialog that was already open is reported as not this call\u2019s', () => {
  const text = actionText('Clicked button "Delete"', report({
    dialogs: [{
      type: 'confirm',
      message: 'Discard changes?',
      defaultValue: '',
      handled: 'dismissed',
      earlier: true,
    }],
  }), TABS)
  assert.match(text, /and was dismissed\. \(it was already open when this call began/)
})

test('a prompt that was accepted says what it was answered with', () => {
  const text = actionText('Clicked button "Rename"', report({
    dialogs: [{
      type: 'prompt',
      message: 'Your name?',
      defaultValue: 'Anonymous',
      handled: 'accepted',
      answer: 'Ada',
    }],
  }), TABS)
  assert.match(text, /A prompt dialog asked "Your name\?" and was accepted with "Ada"\./)
})

test('a dialog nobody had to answer differently carries no advice about answering it', () => {
  const text = actionText('Clicked button "Delete"', report({
    dialogs: [{ type: 'confirm', message: 'Delete this item?', defaultValue: '', handled: 'accepted' }],
  }), TABS)
  assert.match(text, /and was accepted\./)
  assert.doesNotMatch(text, /Pass dialog/)
})

test('a result that met no dialog says nothing about dialogs', () => {
  const text = actionText('Clicked button "Send"', report({ changed: ['dom'] }), TABS)
  assert.doesNotMatch(text, /dialog/)
})

test('a console result lists what the page said, oldest first, with where it came from', () => {
  const text = consoleText({
    entries: [
      { level: 'log', message: 'booting', timestamp: '2026-09-29T10:00:00.000Z' },
      {
        level: 'error',
        message: 'TypeError: save is not a function',
        timestamp: '2026-09-29T10:00:01.000Z',
        url: 'https://example.test/app.js:4',
      },
    ],
    matched: 2,
    total: 2,
    dropped: 0,
    url: 'https://example.test/form',
    title: 'Form',
    tabs: TABS,
  })
  assert.match(text, /^Page: https:\/\/example\.test\/form — "Form"/)
  assert.match(text, /oldest first \(2 matching\)/)
  assert.match(text, /\[log\] booting\n\[error\] TypeError: save is not a function — https:\/\/example\.test\/app\.js:4/)
  assert.doesNotMatch(text, /dropped/)
})

test('a console result says how much of the history it is not showing', () => {
  const text = consoleText({
    entries: [{ level: 'error', message: 'newest', timestamp: '2026-09-29T10:00:02.000Z' }],
    matched: 4,
    total: 9,
    dropped: 3,
    url: 'https://example.test/form',
    title: 'Form',
    tabs: TABS,
  })
  assert.match(text, /3 older matching entries are not shown/)
  assert.match(text, /the buffer dropped 3 older entries/)
})

test('a page that has said nothing is reported as having said nothing', () => {
  const quiet = consoleText({
    entries: [],
    matched: 0,
    total: 0,
    dropped: 0,
    url: 'https://example.test/form',
    title: 'Form',
    tabs: TABS,
  })
  assert.match(quiet, /has said nothing since it loaded/)
  // A page that has said plenty, none of it matching, is a different fact: the
  // caller narrowed the question, and the page was not quiet.
  const filtered = consoleText({
    entries: [],
    matched: 0,
    total: 9,
    dropped: 0,
    url: 'https://example.test/form',
    title: 'Form',
    tabs: TABS,
  })
  assert.match(filtered, /Nothing the page said matches this call \(9 entries in all\)/)
})

test('a capture says what it is a picture of, and where the file is', () => {
  assert.equal(
    shotText({}, { path: 'C:\\shots\\shot-1.jpg', width: 1280, height: 720, bytes: 4567 }),
    'Captured the viewport — 1280x720, 4567 bytes, in C:\\shots\\shot-1.jpg.',
  )
  assert.match(
    shotText({ fullPage: true }, { path: 'C:\\shots\\shot-2.jpg', width: 1280, height: 4321, bytes: 9999 }),
    /^Captured the whole page — 1280x4321/,
  )
  assert.match(
    shotText({}, {
      path: 'C:\\shots\\shot-3.jpg',
      width: 120,
      height: 45,
      bytes: 700,
      element: { role: 'button', name: 'Send' },
    }),
    /^Captured button "Send" — 120x45/,
  )
})

test('a capture that was inlined says so, and one that was not says nothing about an image', () => {
  const value = { path: 'C:\\shots\\shot-1.jpg', width: 10, height: 10, bytes: 100 }
  assert.doesNotMatch(shotText({}, value), /attached/)
  assert.match(shotText({}, { ...value, image: REF }), /The image itself is attached\./)
})

test('a fractional capture size becomes the whole pixel the result schema can hold', () => {
  // Measured 2026-12-10 on Windows at 125% scaling: 1236.6667 × 1225.3333 CSS
  // pixels, which the harness refused as `"value.width" must be an integer`.
  assert.equal(wholePixels(1236.6667), 1237)
  assert.equal(wholePixels(1225.3333), 1225)
  // Never negative and never NaN: an output schema that says integer accepts
  // neither, and a picture has no half or negative pixel.
  assert.equal(wholePixels(-0.4), 0)
  assert.equal(wholePixels(Number.NaN), 0)
  assert.equal(wholePixels(Number.POSITIVE_INFINITY), 0)
  assert.equal(wholePixels(0), 0)
  assert.equal(Number.isInteger(wholePixels(2.5)), true)
})

test('an inlined capture renders as the sentence and the image block beside it', () => {
  const blocks = shotBlocks({}, {
    path: 'C:\\shots\\shot-1.jpg',
    width: 10,
    height: 10,
    bytes: 100,
    image: REF,
  })
  assert.equal(blocks.length, 2)
  assert.deepEqual(blocks[0]?.type, 'text')
  // The block carries the store's own reference, which is what makes the
  // picture durable: it is stored before the result is appended, so a replayed
  // conversation still has it.
  assert.deepEqual(blocks[1], { type: 'image', attachment: REF })
})

test('a capture that was not inlined renders as one text block', () => {
  const blocks = shotBlocks({}, { path: 'C:\\shots\\shot-1.jpg', width: 10, height: 10, bytes: 100 })
  assert.deepEqual(blocks.map(block => block.type), ['text'])
})

test('a snapshot result carries a dialog the page opened while it was being read', () => {
  const text = snapshotText({
    info: 'Page info: 1440x900 viewport, page 1440x900 — the whole page is in view',
    text: '- RootWebArea "Form"',
    dialogs: [{ type: 'alert', message: 'Session expiring', defaultValue: '', handled: 'dismissed' }],
    tabs: TABS,
  })
  assert.match(text, /A alert dialog asked "Session expiring" and was dismissed\./)
  assert.match(text, /- RootWebArea "Form"/)
})

test('a string the page returned comes back as the string, not as JSON', () => {
  // The reference runtime returns strings as they are (`stringifyReplResult`),
  // and quoting them is what made every read string arrive escaped: the model
  // had to undo the escaping before it could use what it had just read.
  assert.equal(readable('first line\nsecond "quoted" line'), 'first line\nsecond "quoted" line')
  assert.equal(readable(''), '')
})

test('a structure the page returned comes back as JSON, and a value JSON cannot hold as its string', () => {
  assert.equal(readable({ rows: 2, label: 'ok' }), '{\n  "rows": 2,\n  "label": "ok"\n}')
  assert.equal(readable([1, 2]), '[\n  1,\n  2\n]')
  assert.equal(readable(undefined), 'undefined')
  // A function has no JSON form; its source is still a fact about the value.
  assert.match(readable(() => 1), /^\(\) => 1$/)
  const cyclic: Record<string, unknown> = {}
  cyclic['self'] = cyclic
  assert.equal(readable(cyclic), '[object Object]')
})

test('an evaluated result too large to print says where the whole of it went', () => {
  const text = evaluateText({
    result: 'first line\n… 400 more lines are in the file.',
    path: 'C:\\spill\\result.txt',
    hint: 'read C:\\spill\\result.txt with your file tools; grep it if it is long',
  })
  assert.match(text, /the whole of it is in C:\\spill\\result\.txt/)
  assert.match(text, /read C:\\spill\\result\.txt with your file tools/)
  assert.match(text, /^first line/)
})

test('an evaluated result that fits says nothing about files', () => {
  assert.equal(evaluateText({ result: 'ok' }), 'ok')
  assert.doesNotMatch(evaluateText({ result: 'ok' }), /file/)
})

test('an uploaded file result names the mode, the files, and what the page did', () => {
  const text = uploadText({
    ...report({
      changed: ['dom'],
      mutations: 2,
      element: { role: 'input', name: 'cover' },
    }),
    mode: 'input',
    files: [
      { name: 'cover.png', path: 'C:\\work\\cover.png', mime: 'image/png', bytes: 2048 },
      { name: 'photo.jpg', path: 'C:\\work\\photo.jpg', mime: 'image/jpeg', bytes: 1024 * 1024 },
    ],
    tabs: TABS,
  })
  // The mode is the first thing a caller checks: a chooser and a paste fail in
  // different places, and the page itself may look identical either way.
  assert.match(text, /^Uploaded 2 files with mode "input" into input "cover":/)
  assert.match(text, /cover\.png \(image\/png, 2\.0 KiB\) — C:\\work\\cover\.png/)
  assert.match(text, /photo\.jpg \(image\/jpeg, 1\.0 MiB\)/)
  assert.match(text, /The page changed: dom\./)
  assert.match(text, /\[active\] target-1 https:\/\/example\.test\/second/)
})

test('an upload with no named element reads as a pasted file rather than as a missing one', () => {
  const text = uploadText({
    ...report({ changed: ['dom'] }),
    mode: 'paste',
    files: [{ name: 'pixel.png', path: 'C:\\work\\pixel.png', mime: 'image/png', bytes: 12 }],
    tabs: TABS,
  })
  assert.match(text, /^Uploaded 1 file with mode "paste":/)
  assert.doesNotMatch(text, /the element/)
})

test('a write that was retried as a paste says so', () => {
  const text = actionText('Typed "a@b.c" into textbox "Email"', report({
    element: { role: 'textbox', name: 'Email' },
    fellBackTo: 'paste',
  }), TABS)
  assert.match(text, /The field dropped the typed characters, so the same text was pasted instead \(fell back to paste\)\./)
})

test('an upload watched with settleMs says what the page settled on', () => {
  const settled = uploadText({
    ...report({ changed: ['dom'] }),
    mode: 'input',
    files: [{ name: 'cover.png', path: 'C:\\work\\cover.png', mime: 'image/png', bytes: 2048 }],
    settle: { settled: true, images: ['https://cdn.test/cover.png'], textChanged: 'cover.png' },
    tabs: TABS,
  })
  assert.match(settled, /The page settled on a result\./)
  assert.match(settled, /Its new image URL\(s\): "https:\/\/cdn\.test\/cover\.png"\./)
  assert.match(settled, /The editor now reads "cover\.png"\./)

  // A page that never converged is reported with what it was still showing —
  // that is the difference between "the upload failed" and "it is still running".
  const unsettled = uploadText({
    ...report(),
    mode: 'paste',
    files: [{ name: 'cover.png', path: 'C:\\work\\cover.png', mime: 'image/png', bytes: 2048 }],
    settle: { settled: false, images: ['blob:https://example.test/1'] },
    tabs: TABS,
  })
  assert.match(unsettled, /did not settle within the budget/)
  assert.match(unsettled, /"blob:https:\/\/example\.test\/1"/)
  assert.doesNotMatch(unsettled, /settled on a result/)
})

test('an upload that watched nothing says nothing about settling', () => {
  const text = uploadText({
    ...report(),
    mode: 'input',
    files: [{ name: 'cover.png', path: 'C:\\work\\cover.png', mime: 'image/png', bytes: 2048 }],
    tabs: TABS,
  })
  assert.doesNotMatch(text, /settle/)
})

test('an evaluated result carries a dialog the page opened while it ran', () => {
  const text = evaluateText({
    result: 'ok',
    dialogs: [{ type: 'confirm', message: 'Leave?', defaultValue: '', handled: 'accepted' }],
  })
  assert.match(text, /^ok\n\nA confirm dialog asked "Leave\?" and was accepted\./)
})

