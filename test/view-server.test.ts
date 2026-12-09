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
import { fakeLauncher, type FakeLaunch } from './support/browser.ts'
import { fakeRouteContext } from './support/routes.ts'

/** One frame's worth of payload, as Chrome sends it. */
const FRAME = { data: Buffer.from('jpeg').toString('base64'), sessionId: 1, metadata: { deviceWidth: 10, deviceHeight: 10 } }

/** A pool over a fake launcher, ready to start. */
function poolWith(config: Partial<BrowserConfig> = {}): { pool: BrowserPool; launch: FakeLaunch } {
  const launch = fakeLauncher()
  const logger = { info: () => {}, warn: () => {} } as unknown as Context['logger']
  const pool = new BrowserPool(plainConfig(Config(config)), logger, launch.launch, async () => true)
  return { pool, launch }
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
  messages(): { type?: string; status?: { state?: string; url?: string }; message?: string }[] {
    return this.sent
      .filter((data): data is string => typeof data === 'string')
      .map(data => JSON.parse(data) as { type?: string; status?: { state?: string; url?: string }; message?: string })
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
  // The webserver hands the upgraded socket to this route before any Connection
  // check runs, so the route's own refusal is the only one there is.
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
