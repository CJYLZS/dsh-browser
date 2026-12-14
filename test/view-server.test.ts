/**
 * The viewer transport: what a socket that names a session — and, now, a page —
 * is sent, and what its messages act on.
 *
 * One sidebar tab per browser page means a viewer is bound to a page, not to
 * whichever page the tools act on: its frames, its address, its input, and its
 * close all belong to the page it named. These tests drive `attach` over a
 * recording socket, so what they assert is what crossed the wire.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { WebSocket } from 'ws'
import { BrowserPool } from '../src/browser/pool.ts'
import { plainConfig, Config, type BrowserConfig } from '../src/config.ts'
import { attach, registerStream, STREAM_PATH } from '../src/view/server.ts'
import { fakeLauncher, type FakeLaunch, type FakePage } from './support/browser.ts'
import { fakeRouteContext, hostPeer, type FakeUpgrade } from './support/routes.ts'

/** One frame's worth of payload, as Chrome sends it. */
const FRAME = { data: Buffer.from('jpeg').toString('base64'), sessionId: 1, metadata: { deviceWidth: 10, deviceHeight: 10 } }

/** The page fixture a snapshot reads. */
const AX_TREE = {
  nodes: [
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Form' }, childIds: ['2', '3'] },
    { nodeId: '2', role: { value: 'textbox' }, name: { value: 'Email' }, backendDOMNodeId: 21 },
    { nodeId: '3', role: { value: 'button' }, name: { value: 'Send' }, backendDOMNodeId: 31 },
  ],
}

/**
 * What the page answers about a press: where the box is, and what receives it.
 *
 * The same answer serves the centre question a typing mark asks, because a page
 * asked where an element is answers with a point either way.
 */
const PRESS = { ok: true, x: 20, y: 30, moved: false, inView: true, mine: true, over: null }

/**
 * Answer the calls a snapshot, a press, and a field's centre make on one page.
 * @param page - the page the actions will land on.
 */
function answerActions(page: FakePage): void {
  page.cdp.answers.set('Accessibility.getFullAXTree', AX_TREE)
  page.cdp.answers.set('DOM.resolveNode', { object: { objectId: 'ref-node' } })
  page.cdp.answers.set('Runtime.callFunctionOn', { result: { value: PRESS } })
}

/** A pool over a fake launcher, ready to start. */
function poolWith(config: Partial<BrowserConfig> = {}): { pool: BrowserPool; launch: FakeLaunch } {
  const launch = fakeLauncher()
  const logger = { info: () => {}, warn: () => {} } as unknown as Context['logger']
  const pool = new BrowserPool(plainConfig(Config(config)), logger, launch.launch, async () => true)
  return { pool, launch }
}

/**
 * Call an upgrade handler over a recording socket.
 * @param upgrade - the registered upgrade route.
 * @param url - the request URL the viewer named.
 * @param peer - a peer as a 0.3.x host's central gate passes one; omit it to call the handler as a 0.2.x host does.
 * @returns what the handler wrote to the socket, and whether it destroyed it.
 */
function callUpgrade(upgrade: FakeUpgrade, url: string, peer?: unknown): { written: string[]; state: { destroyed: boolean } } {
  const written: string[] = []
  const state = { destroyed: false }
  upgrade.handler(
    { url, headers: {} },
    { write: (text: string) => { written.push(text) }, destroy: () => { state.destroyed = true } },
    Buffer.alloc(0),
    peer,
  )
  return { written, state }
}

/** A socket that records what crossed it, as the route's only client. */
class FakeSocket {
  /** The constants a real WebSocket carries, which the route's guards read. */
  readonly OPEN = 1
  readonly CLOSED = 3
  readyState = 1
  readonly sent: (string | Buffer)[] = []
  readonly handlers = new Map<string, ((...args: unknown[]) => void)[]>()

  send(data: string | Buffer): void {
    this.sent.push(data)
  }

  on(event: string, listener: (...args: unknown[]) => void): void {
    this.handlers.set(event, [...this.handlers.get(event) ?? [], listener])
  }

  close(): void {
    this.readyState = 3
    for (const listener of this.handlers.get('close') ?? []) listener()
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.handlers.get(event) ?? []) listener(...args)
  }

  /** The JSON messages, decoded. */
  messages(): {
    type?: string
    status?: { state?: string; url?: string }
    message?: string
    cursor?: { kind?: string; x?: number; y?: number; button?: string }
  }[] {
    return this.sent
      .filter((data): data is string => typeof data === 'string')
      .map(data => JSON.parse(data) as { type?: string; status?: { state?: string; url?: string }; message?: string; cursor?: { kind?: string; x?: number; y?: number; button?: string } })
  }

  /** The binary frames. */
  frames(): Buffer[] {
    return this.sent.filter((data): data is Buffer => typeof data !== 'string')
  }
}

test('the viewer route lives while the plugin is loaded and is gone when it unloads', () => {
  // The upgrade route is the mirror's address. Registering it from a second,
  // nested fiber is what let issue #4's route go missing while the tools kept
  // answering, so this pins it to the plugin's own effects.
  const fake = fakeRouteContext()
  const { pool } = poolWith()
  registerStream(fake.ctx, pool)
  assert.deepEqual(fake.upgrades.map(route => route.path), [STREAM_PATH])
  assert.equal(fake.upgrades[0]?.auth, 'required', 'the viewer route did not declare the central gate it needs')
  assert.deepEqual(fake.warnings, [])
  fake.unload()
  assert.deepEqual(fake.upgrades, [], 'unloading left the upgrade route registered')
})

test('a refused upgrade registration warns with the path instead of failing silently', () => {
  const fake = fakeRouteContext({ failRegistration: new Error(`webserver: duplicate upgrade route "${STREAM_PATH}"`) })
  const { pool } = poolWith()
  registerStream(fake.ctx, pool)
  assert.deepEqual(fake.upgrades, [])
  assert.equal(fake.warnings.length, 1, 'a refused registration said nothing')
  assert.match(String(fake.warnings[0]?.message), /\/dsh-browser\/stream/)
  fake.unload()
})

test('an untrusted upgrade is refused before any socket becomes a viewer', () => {
  // No `peer` is passed, so this is the 0.2.x path: the webserver hands the
  // upgraded socket to this route before any Connection check runs, so the
  // route's own refusal is the only one there is.
  const fake = fakeRouteContext({ rejection: 403 })
  const { pool } = poolWith()
  registerStream(fake.ctx, pool)
  const upgrade = fake.upgrades[0]
  assert.ok(upgrade !== undefined)
  const written: string[] = []
  let destroyed = false
  upgrade.handler(
    { url: '/dsh-browser/stream?session=session-a', headers: {} },
    { write: (text: string) => { written.push(text) }, destroy: () => { destroyed = true } },
    Buffer.alloc(0),
  )
  assert.equal(destroyed, true, 'an untrusted socket was kept open')
  assert.match(String(written[0]), /^HTTP\/1\.1 403 Forbidden/)
  fake.unload()
})

test('a peer from the 0.3.x central gate is let through without ever calling admit', () => {
  // On 0.3.x there is no `connection.requestRejection`, and `connection.admit`
  // is a Provider pass over a `WebAuthRequest`: fed this handler's bare request
  // it throws, and the webserver destroys the socket — the sidebar never opens.
  // A handler handed the gate's `peer` must therefore not call it at all.
  //
  // The request names no session, so getting past the gate is observable as
  // the handler's own 400 for a viewer that named none (not a 403 refusal, and
  // no throw) — without reaching `handleUpgrade`, which needs a real socket.
  // What a viewer that gets past this point is sent is covered through
  // `attach` below.
  let admitCalls = 0
  const fake = fakeRouteContext({
    connection: {
      admit: () => {
        admitCalls += 1
        throw new Error('admit must not be called with a bare IncomingMessage')
      },
    },
  })
  const { pool } = poolWith()
  registerStream(fake.ctx, pool)
  const upgrade = fake.upgrades[0]
  assert.ok(upgrade !== undefined)
  assert.equal(upgrade.auth, 'required')
  const { written, state } = callUpgrade(upgrade, '/dsh-browser/stream', hostPeer)
  assert.equal(admitCalls, 0, 'the 0.3.x path called connection.admit')
  assert.match(String(written[0]), /^HTTP\/1\.1 400 Bad Request/)
  assert.equal(state.destroyed, true, 'a viewer that named no session was kept open')
  fake.unload()
})

test('without a peer the upgrade still runs the 0.2.x connection check', () => {
  // No `peer` is passed in any of these calls, as a 0.2.x host calls the handler.
  const attempt = (connection: unknown, url: string): { written: string[]; state: { destroyed: boolean } } => {
    const fake = fakeRouteContext({ connection })
    const { pool } = poolWith()
    registerStream(fake.ctx, pool)
    const upgrade = fake.upgrades[0]
    assert.ok(upgrade !== undefined)
    try {
      return callUpgrade(upgrade, url)
    } finally {
      fake.unload()
    }
  }
  const refusing = attempt({ admit: () => ({ rejection: 403 }) }, '/dsh-browser/stream?session=session-a')
  assert.match(String(refusing.written[0]), /^HTTP\/1\.1 403 Forbidden/)
  assert.equal(refusing.state.destroyed, true, 'an untrusted socket was kept open')
  // An admitting connection gets the handler past the gate, to its own
  // refusal of a viewer that named no session.
  let admitCalls = 0
  const trusting = attempt({
    admit: () => {
      admitCalls += 1
      return { peer: { id: 'peer-1' } }
    },
  }, '/dsh-browser/stream')
  assert.match(String(trusting.written[0]), /^HTTP\/1\.1 400 Bad Request/)
  assert.equal(admitCalls, 1, 'the 0.2.x path did not consult connection.admit')
  // And with no trust check at all, the handler fails closed rather than serving.
  const unchecked = attempt({}, '/dsh-browser/stream?session=session-a')
  assert.match(String(unchecked.written[0]), /^HTTP\/1\.1 403 Forbidden/)
  assert.equal(unchecked.state.destroyed, true, 'an unchecked socket was kept open')
})

test('a viewer that names no session is refused, and still no viewer is attached', () => {
  const fake = fakeRouteContext()
  const { pool, launch } = poolWith()
  registerStream(fake.ctx, pool)
  const upgrade = fake.upgrades[0]
  assert.ok(upgrade !== undefined)
  const written: string[] = []
  let destroyed = false
  upgrade.handler(
    { url: '/dsh-browser/stream', headers: {} },
    { write: (text: string) => { written.push(text) }, destroy: () => { destroyed = true } },
    Buffer.alloc(0),
  )
  assert.equal(destroyed, true)
  assert.match(String(written[0]), /^HTTP\/1\.1 400 Bad Request/)
  assert.equal(launch.browsers.length, 0, 'a refusal started a browser')
  fake.unload()
})

test('a viewer that names a page is sent that page frames and address', async () => {
  const { pool, launch } = poolWith()
  await pool.get('session-a').ensure()
  const opened = launch.browsers[0]?.openPage('https://example.test/new')
  assert.ok(opened !== undefined)
  await new Promise(resolve => { setImmediate(resolve) })
  const socket = new FakeSocket()
  await attach(socket as unknown as WebSocket, pool, 'session-a', 'target-1')
  const statuses = socket.messages().filter(message => message.type === 'status')
  assert.equal(statuses.at(-1)?.status?.url, 'https://example.test/new', 'the address the pane shows is its own page’s')
  opened.cdp.emit('Page.screencastFrame', FRAME)
  assert.equal(socket.frames().length, 1)
  assert.equal(
    launch.browsers[0]?.pages[0]?.cdp.method('Page.startScreencast').length ?? 0,
    0,
    'the page nobody named is not being mirrored for this viewer',
  )
})

test('a viewer whose page is gone is told and the socket closes', async () => {
  const { pool, launch } = poolWith()
  await pool.get('session-a').ensure()
  const socket = new FakeSocket()
  // A target id the browser has never heard of: the tab list the client read
  // was already out of date.
  await attach(socket as unknown as WebSocket, pool, 'session-a', 'target-9')
  const refusal = socket.messages().find(message => message.type === 'error')
  assert.match(String(refusal?.message), /has no page target-9/)
  assert.equal(socket.readyState, 3, 'a viewer with nothing to watch is not kept open')
})

test('a viewer that names no page watches the active page, as before', async () => {
  const { pool, launch } = poolWith()
  await pool.get('session-a').ensure()
  const socket = new FakeSocket()
  await attach(socket as unknown as WebSocket, pool, 'session-a')
  // The frame stream is attached behind the subscription, not before the opening
  // status is sent, so waiting on the status alone would emit into a screen cast
  // that does not exist yet. Waiting on the cast is what makes the frame arrive.
  await until(
    () => (launch.browsers[0]?.pages[0]?.cdp.method('Page.startScreencast').length ?? 0) > 0,
    'the screen cast',
  )
  await until(() => socket.messages().filter(message => message.type === 'status').at(-1)?.status?.url === 'about:blank', 'the opening status')
  launch.browsers[0]?.pages[0]?.cdp.emit('Page.screencastFrame', FRAME)
  assert.equal(socket.frames().length, 1)
})

/**
 * Wait until a condition holds, so an assertion does not race a `void`ed
 * asynchronous path.
 * @param condition - the predicate to wait on.
 * @param what - description used in the failure message.
 */
async function until(condition: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (condition()) return
    await new Promise(resolve => { setTimeout(resolve, 5) })
  }
  throw new Error(`timed out waiting for ${what}`)
}

test('watching a session that has no browser starts none', async () => {
  // The rule that makes closing a browser from the settings page stick. A pane
  // that re-subscribes — a tab switched back to, a reloaded client — used to
  // start a fresh browser over the close the user had just asked for.
  const { pool, launch } = poolWith()
  const socket = new FakeSocket()
  await attach(socket as unknown as WebSocket, pool, 'session-a')
  assert.equal(launch.browsers.length, 0, 'a viewer started a browser nobody asked for')
  assert.match(String(socket.messages().find(message => message.type === 'error')?.message), /has no browser to watch/)
  assert.equal(socket.readyState, 3)
})

test('input from a viewer that named a page reaches that page', async () => {
  const { pool, launch } = poolWith()
  await pool.get('session-a').ensure()
  const opened = launch.browsers[0]?.openPage('https://example.test/new')
  assert.ok(opened !== undefined)
  await new Promise(resolve => { setImmediate(resolve) })
  const socket = new FakeSocket()
  await attach(socket as unknown as WebSocket, pool, 'session-a', 'target-1')
  socket.emit('message', JSON.stringify({ type: 'input', message: { type: 'mouse', action: 'down', x: 0.5, y: 0.5 } }), false)
  await new Promise(resolve => { setImmediate(resolve) })
  await new Promise(resolve => { setImmediate(resolve) })
  assert.ok(opened.cdp.method('Input.dispatchMouseEvent').length > 0, 'the named page got the press')
})

test('closing over the socket is the page closing, not the browser stopping', async () => {
  const { pool, launch } = poolWith()
  await pool.get('session-a').ensure()
  const opened = launch.browsers[0]?.openPage('https://example.test/new')
  assert.ok(opened !== undefined)
  await new Promise(resolve => { setImmediate(resolve) })
  const socket = new FakeSocket()
  await attach(socket as unknown as WebSocket, pool, 'session-a', 'target-1')
  socket.emit('message', JSON.stringify({ type: 'close' }), false)
  await new Promise(resolve => { setImmediate(resolve) })
  await new Promise(resolve => { setImmediate(resolve) })
  assert.equal(opened.closed, true, 'the page the viewer named is the page that closed')
  assert.equal(launch.browsers[0]?.closed, false, 'the browser outlives one of its pages')
})

// ---- What the agent's own actions put on the pane ------------------------
//
// The marker is drawn by the pane, so what crosses the wire is a position in
// fractions of the page's viewport — the same normalisation a viewer's own
// input goes out in. These tests assert that frame, and that a pane is only
// told about the page it mirrors.

test('a viewer is told where the agent clicked, in fractions of the frame', async () => {
  const { pool, launch } = poolWith()
  const browser = pool.get('session-a')
  await browser.ensure()
  const page = launch.browsers[0]?.pages[0]
  assert.ok(page !== undefined)
  answerActions(page)
  await browser.snapshot()
  const socket = new FakeSocket()
  await attach(socket as unknown as WebSocket, pool, 'session-a')
  await browser.click('e2')
  assert.deepEqual(
    socket.messages().filter(message => message.type === 'cursor').map(message => message.cursor),
    [{ kind: 'click', x: 20 / 1280, y: 30 / 720, button: 'left' }],
  )
})

test('a write is drawn on the field it went into, and names no button', async () => {
  const { pool, launch } = poolWith()
  const browser = pool.get('session-a')
  await browser.ensure()
  const page = launch.browsers[0]?.pages[0]
  assert.ok(page !== undefined)
  answerActions(page)
  await browser.snapshot()
  const socket = new FakeSocket()
  await attach(socket as unknown as WebSocket, pool, 'session-a')
  await browser.type('e1', 'abc')
  assert.deepEqual(
    socket.messages().filter(message => message.type === 'cursor').map(message => message.cursor),
    [{ kind: 'type', x: 20 / 1280, y: 30 / 720 }],
  )
})

test('an action on one page is drawn only in the panes that mirror it', async () => {
  const { pool, launch } = poolWith()
  const browser = pool.get('session-a')
  await browser.ensure()
  const first = launch.browsers[0]?.pages[0]
  assert.ok(first !== undefined)
  answerActions(first)
  // A second page, so there is another pane that must be kept out of this.
  const opened = launch.browsers[0]?.openPage('https://example.test/other')
  assert.ok(opened !== undefined)
  await new Promise(resolve => { setImmediate(resolve) })
  await browser.selectPage(first.targetId)
  await browser.snapshot()
  const own = new FakeSocket()
  const other = new FakeSocket()
  const unnamed = new FakeSocket()
  await attach(own as unknown as WebSocket, pool, 'session-a', first.targetId)
  await attach(other as unknown as WebSocket, pool, 'session-a', opened.targetId)
  await attach(unnamed as unknown as WebSocket, pool, 'session-a')
  await browser.click('e2')
  const drawn = (socket: FakeSocket): number => socket.messages().filter(message => message.type === 'cursor').length
  assert.equal(drawn(own), 1, 'the pane mirroring the page was not told')
  assert.equal(drawn(other), 0, 'a pane mirroring another page was told about this one')
  assert.equal(drawn(unnamed), 1, 'the viewer following the active page was not told')
})

test('closing the socket releases the cursor subscription', async () => {
  const { pool, launch } = poolWith()
  const browser = pool.get('session-a')
  await browser.ensure()
  const page = launch.browsers[0]?.pages[0]
  assert.ok(page !== undefined)
  answerActions(page)
  await browser.snapshot()
  // The set the route subscribed with, so this can say what the release did
  // rather than only that a closed socket received nothing — a closed socket
  // receives nothing whether or not its subscription was dropped.
  const subscribed = new Set<unknown>()
  const watchActions = browser.watchActions.bind(browser)
  browser.watchActions = (listener) => {
    const stop = watchActions(listener)
    subscribed.add(listener)
    return () => { subscribed.delete(listener); stop() }
  }
  const socket = new FakeSocket()
  await attach(socket as unknown as WebSocket, pool, 'session-a')
  assert.equal(subscribed.size, 1, 'the viewer did not subscribe to actions at all')
  await browser.click('e2')
  assert.equal(socket.messages().filter(message => message.type === 'cursor').length, 1)
  socket.close()
  assert.equal(subscribed.size, 0, 'closing the socket left the cursor subscription behind')
  await browser.click('e2')
  assert.equal(
    socket.messages().filter(message => message.type === 'cursor').length,
    1,
    'a viewer that closed was still sent a mark',
  )
})
