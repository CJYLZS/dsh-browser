/**
 * The page route: what the two asks a Sidebar tab makes do to the browser.
 *
 * The browser entry's pane asks for a page, and a closing tab asks for a close.
 * Neither is a rendering decision — whether a browser starts, whether a page is
 * added beside the ones already there, and what closing the last page means are
 * the host's to decide — so these tests drive the route's own handler with the
 * bodies the client sends and read what it answered.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import { BrowserPool } from '../src/browser/pool.ts'
import { plainConfig, Config } from '../src/config.ts'
import type { WebSocket } from 'ws'
import { registerPages } from '../src/view/pages.ts'
import { attach } from '../src/view/server.ts'
import { fakeLauncher, type FakeLaunch } from './support/browser.ts'
import { fakeRouteContext, hostPeer, type FakeRoute } from './support/routes.ts'

/** A request body, as the client sends it. */
type Body = Record<string, unknown>

/** What the route wrote, as the client reads it. */
interface Answer {
  /** The status of the response. */
  readonly status: number
  /** The text it wrote, when it wrote one. */
  readonly text: string | undefined
}

/**
 * The JSON body the route wrote.
 * @param answer - what the route answered.
 * @returns the decoded body.
 */
function json(answer: Answer): unknown {
  assert.ok(answer.text !== undefined, 'the route wrote no body')
  return JSON.parse(answer.text) as unknown
}

/**
 * A viewer socket that records what the route sent it.
 *
 * Only the parts `attach` touches: the constants its guards read, `send`, and
 * the two events it subscribes to. Closing runs the close handlers, which is
 * what releases the mirror.
 */
class FakeViewer {
  readonly OPEN = 1
  readyState = 1
  readonly sent: string[] = []
  private readonly handlers = new Map<string, ((...args: unknown[]) => void)[]>()

  send(data: string): void { this.sent.push(data) }

  on(event: string, listener: (...args: unknown[]) => void): void {
    this.handlers.set(event, [...this.handlers.get(event) ?? [], listener])
  }

  close(): void {
    this.readyState = 3
    for (const listener of this.handlers.get('close') ?? []) listener()
  }

  /** The JSON messages it was sent. */
  messages(): { type?: string; message?: string }[] {
    return this.sent.map(data => JSON.parse(data) as { type?: string; message?: string })
  }
}

/** The route plus the browser pool behind it. */
interface Harness {
  /** The registered route. */
  readonly route: FakeRoute
  /** The browsers every ask acts on. */
  readonly pool: BrowserPool
  /** The fake launcher's record of started browsers. */
  readonly launch: FakeLaunch
  /**
   * Send one body to the route.
   * @param body - the JSON body.
   * @param method - the HTTP method; `POST` unless given.
   * @param peer - a peer as a 0.3.x host's central gate passes one; omit it to call the route as a 0.2.x host does.
   * @returns what the route answered.
   */
  send(body: Body, method?: string, peer?: unknown): Promise<Answer>
  /** The pages the fixture session's browser holds. */
  tabs(): readonly { targetId?: string; active: boolean; url: string }[]
}

/** What a registered page route is configured with. */
interface RegisteredOptions {
  /** Status the connection's trust check answers, if it refuses. */
  readonly rejection?: number
  /** When given, the webserver refuses the registration with this error. */
  readonly failRegistration?: Error
  /** A hand-built `connection` service, for the shapes a release may ship. */
  readonly connection?: unknown
}

/**
 * Register the route on a context that records what it owns.
 * @param options - the trust check's shape and answer, and an optional registration failure.
 * @returns the route and its pool.
 */
function registered(options: RegisteredOptions = {}): Harness {
  const launch = fakeLauncher()
  const logger = { info: () => {}, warn: () => {} } as unknown as Context['logger']
  const pool = new BrowserPool(plainConfig(Config({})), logger, launch.launch, async () => true)
  const fake = fakeRouteContext({
    ...options.rejection === undefined ? {} : { rejection: options.rejection },
    ...options.failRegistration === undefined ? {} : { failRegistration: options.failRegistration },
    ...options.connection === undefined ? {} : { connection: options.connection },
  })
  registerPages(fake.ctx, pool)
  const route = fake.routes[0]
  assert.ok(route !== undefined, 'the route was never registered')
  return {
    route,
    pool,
    launch,
    tabs: () => pool.peek('session-a')?.status().tabs ?? [],
    async send(body, method = 'POST', peer?: unknown) {
      const chunks = [Buffer.from(JSON.stringify(body))]
      const request = {
        method,
        headers: {},
        async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk },
      }
      const answer: { status: number; text: string | undefined } = { status: 0, text: undefined }
      const response = {
        writeHead: (status: number) => { answer.status = status },
        end: (payload?: string) => { answer.text = payload },
      }
      await route.handler(request, response, peer)
      return answer
    },
  }
}

test('the page route lives while the plugin is loaded and is gone when it unloads', () => {
  // A route the plugin owns is part of its effects: loading registers it,
  // unloading takes it away. Found while chasing issue #4 — a route that was
  // never disposed would answer after the plugin had gone, and one that was
  // never registered 404s while the tools keep working.
  const fake = fakeRouteContext()
  const logger = { info: () => {}, warn: () => {} } as unknown as Context['logger']
  const launch = fakeLauncher()
  const pool = new BrowserPool(plainConfig(Config({})), logger, launch.launch, async () => true)
  registerPages(fake.ctx, pool)
  assert.deepEqual(fake.routes.map(route => route.path), ['/dsh-browser/pages'])
  assert.deepEqual(fake.warnings, [])
  fake.unload()
  assert.deepEqual(fake.routes, [], 'unloading left the route registered')
})

test('the page route declares the central gate it needs', () => {
  assert.equal(registered().route.auth, 'required')
})

test('a refused registration warns with the path instead of failing silently', () => {
  // The webserver throws when another owner holds the path — two copies of this
  // plugin, or a stale one. The browser half is unaffected, so the plugin stays
  // up and the log names the route that will answer 404.
  const fake = fakeRouteContext({ failRegistration: new Error('webserver: duplicate exact route "/dsh-browser/pages"') })
  const logger = { info: () => {}, warn: () => {} } as unknown as Context['logger']
  const launch = fakeLauncher()
  const pool = new BrowserPool(plainConfig(Config({})), logger, launch.launch, async () => true)
  registerPages(fake.ctx, pool)
  assert.deepEqual(fake.routes, [])
  assert.equal(fake.warnings.length, 1, 'a refused registration said nothing')
  assert.match(String(fake.warnings[0]?.message), /\/dsh-browser\/pages/)
  assert.match(String(fake.warnings[0]?.message), /duplicate exact route/)
  fake.unload()
})

test('a page ask starts the browser and answers with the page it made', async () => {
  const h = registered()
  const answer = await h.send({ action: 'open', sessionId: 'session-a', request: 'tab-1' })
  assert.deepEqual(answer, { status: 200, text: JSON.stringify({ ok: true, targetId: 'target-0' }) })
  assert.equal(h.launch.browsers.length, 1)
  // A browser and its first page are one answer: the ask did not leave a blank
  // page beside the one it asked for.
  assert.equal(h.tabs().length, 1)
})

test('a second page ask adds a page to the browser already running', async () => {
  const h = registered()
  await h.send({ action: 'open', sessionId: 'session-a', request: 'tab-1' })
  const answer = await h.send({ action: 'open', sessionId: 'session-a', request: 'tab-2' })
  assert.deepEqual(answer, { status: 200, text: JSON.stringify({ ok: true, targetId: 'target-1' }) })
  assert.deepEqual(h.tabs().map(tab => tab.active), [false, true], 'the page the user asked for is the one they see')
})

test('one tab asking twice is one page, and a page that is gone is asked for again', async () => {
  const h = registered()
  const first = await h.send({ action: 'open', sessionId: 'session-a', request: 'tab-1' })
  const again = await h.send({ action: 'open', sessionId: 'session-a', request: 'tab-1' })
  assert.deepEqual(json(again), json(first), 'a remounted pane opened a second page')
  await h.send({ action: 'open', sessionId: 'session-a', request: 'tab-2' })
  const targetId = (json(first) as { targetId: string }).targetId
  await h.send({ action: 'close', sessionId: 'session-a', targetId })
  const after = await h.send({ action: 'open', sessionId: 'session-a', request: 'tab-1' })
  assert.notDeepEqual(json(after), json(first), 'the record kept pointing at a page that is gone')
})

test('a close closes one page, and the last page stops the browser', async () => {
  const h = registered()
  await h.send({ action: 'open', sessionId: 'session-a', request: 'tab-1' })
  const second = await h.send({ action: 'open', sessionId: 'session-a', request: 'tab-2' })
  const targetId = (json(second) as { targetId: string }).targetId
  const closed = await h.send({ action: 'close', sessionId: 'session-a', targetId })
  assert.deepEqual(json(closed), { ok: true })
  assert.equal(h.tabs().length, 1)
  const last = h.tabs()[0]
  assert.ok(last?.targetId !== undefined)
  await h.send({ action: 'close', sessionId: 'session-a', targetId: last.targetId })
  assert.equal(h.launch.browsers[0]?.closed, true, 'closing the last page did not stop the browser')
})

test('a close that names no action is the body the shipped client always sent', async () => {
  const h = registered()
  await h.send({ action: 'open', sessionId: 'session-a', request: 'tab-1' })
  await h.send({ action: 'open', sessionId: 'session-a', request: 'tab-2' })
  const targetId = h.tabs()[1]?.targetId
  assert.ok(targetId !== undefined)
  const answer = await h.send({ sessionId: 'session-a', targetId })
  assert.deepEqual(json(answer), { ok: true })
  assert.equal(h.tabs().length, 1)
})

test('an ask that names neither a page to open nor one to close answers no', async () => {
  const h = registered()
  assert.deepEqual(json(await h.send({ sessionId: 'session-a' })), { ok: false })
  assert.deepEqual(json(await h.send({ action: 'close', sessionId: 'session-a' })), { ok: false })
  assert.deepEqual(json(await h.send({ action: 'open', sessionId: '' })), { ok: false })
  assert.equal(h.launch.browsers.length, 0, 'a body that named nothing started a browser')
})

test('a close for a browser that does not exist reports no page closed', async () => {
  const h = registered()
  const answer = await h.send({ action: 'close', sessionId: 'session-a', targetId: 'target-0' })
  assert.deepEqual(json(answer), { ok: false })
  assert.equal(h.launch.browsers.length, 0, 'a close started a browser')
})

test('closing a session stops its browser and every page it holds', async () => {
  // The settings page's control: "this conversation does not want a browser".
  // It is the deliberate stop, so the browser goes with the pages rather than
  // sitting there with none — which is what closing the last page already means.
  const h = registered()
  await h.send({ action: 'open', sessionId: 'session-a', request: 'tab-1' })
  await h.send({ action: 'open', sessionId: 'session-a', request: 'tab-2' })
  assert.equal(h.tabs().length, 2)
  const answer = await h.send({ action: 'close', sessionId: 'session-a', all: true })
  assert.deepEqual(json(answer), { ok: true })
  assert.equal(h.launch.browsers[0]?.closed, true, 'the session asked for no browser and kept one')
  assert.equal(h.pool.peek('session-a'), undefined, 'a closed browser stays in the report nobody can read')
})

test('closing a session that has no browser succeeds, because it already has what it asked for', async () => {
  const h = registered()
  const answer = await h.send({ action: 'close', sessionId: 'session-a', all: true })
  assert.deepEqual(json(answer), { ok: true })
  assert.equal(h.launch.browsers.length, 0, 'a close started a browser')
})

test('a session closed from the settings page is not brought back by the page it was watching', async () => {
  // The whole point of the close: a viewer that comes back must find it stopped.
  // Re-subscribing is not a request for a browser — the ask for a page is, and
  // that is the guide entry's own action rather than something the sync loop
  // does on its own.
  const h = registered()
  await h.send({ action: 'open', sessionId: 'session-a', request: 'tab-1' })
  const targetId = h.tabs()[0]?.targetId
  assert.ok(targetId !== undefined)
  await h.send({ action: 'close', sessionId: 'session-a', all: true })
  const socket = new FakeViewer()
  await attach(socket as unknown as WebSocket, h.pool, 'session-a', targetId)
  assert.match(String(socket.messages().find(message => message.type === 'error')?.message), /has no browser to watch/)
  assert.equal(h.launch.browsers[0]?.closed, true)
})

test('an ask that names neither a page nor "all" still closes nothing', async () => {
  const h = registered()
  const answer = await h.send({ action: 'close', sessionId: 'session-a', all: false })
  assert.deepEqual(json(answer), { ok: false })
  assert.equal(h.launch.browsers.length, 0)
})

test('the route refuses a method it does not serve', async () => {
  const h = registered()
  const answer = await h.send({ action: 'open', sessionId: 'session-a' }, 'GET')
  assert.deepEqual(answer, { status: 405, text: 'Method Not Allowed' })
})

test('the route carries the connection trust check', async () => {
  // No `peer` is passed, so this takes the 0.2.x path: the route's own
  // connection check answers.
  const h = registered({ rejection: 403 })
  const answer = await h.send({ action: 'open', sessionId: 'session-a', request: 'tab-1' })
  assert.deepEqual(answer, { status: 403, text: 'Forbidden' })
  assert.equal(h.launch.browsers.length, 0, 'an untrusted ask reached the pool')
})

test('a peer from the 0.3.x central gate is let through without ever calling admit', async () => {
  // On 0.3.x there is no `connection.requestRejection`, and `connection.admit`
  // is a Provider pass over a `WebAuthRequest`: fed this route's bare request
  // it throws before any header is written (the HTTP 400 that kept the
  // sidebar from opening). A handler handed the gate's `peer` must therefore
  // not call it at all — and the ask still reaches the pool.
  let admitCalls = 0
  const h = registered({
    connection: {
      admit: () => {
        admitCalls += 1
        throw new Error('admit must not be called with a bare IncomingMessage')
      },
    },
  })
  const answer = await h.send({ action: 'open', sessionId: 'session-a', request: 'tab-1' }, 'POST', hostPeer)
  assert.deepEqual(answer, { status: 200, text: JSON.stringify({ ok: true, targetId: 'target-0' }) })
  assert.equal(h.launch.browsers.length, 1, 'the gated ask did not reach the pool')
  assert.equal(admitCalls, 0, 'the 0.3.x path called connection.admit')
})

test('without a peer the route still runs the 0.2.x connection check', async () => {
  // No `peer` is passed in any of these calls, as a 0.2.x host calls the handler.
  const refusing = registered({ connection: { admit: () => ({ rejection: 403 }) } })
  assert.deepEqual(
    await refusing.send({ action: 'open', sessionId: 'session-a', request: 'tab-1' }),
    { status: 403, text: 'Forbidden' },
  )
  assert.equal(refusing.launch.browsers.length, 0, 'an untrusted ask reached the pool')
  const trusting = registered({ connection: { admit: () => ({ peer: { id: 'peer-1' } }) } })
  assert.equal((await trusting.send({ action: 'open', sessionId: 'session-a', request: 'tab-1' })).status, 200)
  // And with no trust check at all, the route fails closed rather than serving.
  const unchecked = registered({ connection: {} })
  assert.deepEqual(
    await unchecked.send({ action: 'open', sessionId: 'session-a', request: 'tab-1' }),
    { status: 403, text: 'Forbidden' },
  )
  assert.equal(unchecked.launch.browsers.length, 0, 'an unchecked ask reached the pool')
})
