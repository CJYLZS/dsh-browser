/**
 * The status route: what the settings page and the sidebar's reconciliation read.
 *
 * The route reports browsers rather than answering a question about the caller,
 * so its own two jobs are the ones asserted here: it refuses a request the
 * connection does not trust, and it registers on the plugin's fiber so an unload
 * takes it away. Both were the subject of issue #4, where the route answered 404
 * while the tools worked.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import { BrowserPool } from '../src/browser/pool.ts'
import { plainConfig, Config } from '../src/config.ts'
import { registerStatus, STATUS_PATH } from '../src/view/status.ts'
import { fakeLauncher } from './support/browser.ts'
import { fakeRouteContext, type FakeRoute, type FakeRouteOptions } from './support/routes.ts'

/** What the route answered. */
interface Answer {
  /** The status it wrote. */
  readonly status: number
  /** The body it wrote, if any. */
  readonly text: string | undefined
}

/** The registered route and the fake context that owns it. */
interface Harness {
  /** The route as the webserver holds it. */
  readonly route: FakeRoute
  /**
   * Call the route.
   * @param method - the HTTP method; `GET` unless given.
   * @returns what it answered.
   */
  get(method?: string): Promise<Answer>
  /** Unload the plugin, as a reload or an uninstall does. */
  unload(): void
}

/**
 * Register the status route on a recording context.
 * @param options - the trust check's answer, and an optional registration failure.
 * @returns the route, its warnings, and the unload hook.
 */
function registered(options: FakeRouteOptions = {}): Harness {
  const fake = fakeRouteContext(options)
  const logger = { info: () => {}, warn: () => {} } as unknown as Context['logger']
  const launch = fakeLauncher()
  const pool = new BrowserPool(plainConfig(Config({})), logger, launch.launch, async () => true)
  registerStatus(fake.ctx, pool)
  const route = fake.routes[0]
  assert.ok(route !== undefined, 'the route was never registered')
  assert.equal(route.path, STATUS_PATH)
  return {
    route,
    async get(method = 'GET') {
      const request = { method, headers: {} }
      const answer: { status: number; text: string | undefined } = { status: 0, text: undefined }
      const response = {
        writeHead: (status: number) => { answer.status = status },
        end: (payload?: string) => { answer.text = payload },
      }
      await route.handler(request, response)
      return answer
    },
    unload: fake.unload,
  }
}

test('the status route reports the browsers to the page it trusts', async () => {
  const h = registered()
  const answer = await h.get()
  assert.equal(answer.status, 200)
  const body = JSON.parse(String(answer.text)) as { maxInstances?: unknown; instances?: unknown }
  assert.equal(typeof body.maxInstances, 'number')
  assert.deepEqual(body.instances, [], 'no browser was started, so the report lists none')
})

test('an untrusted caller is refused and reads no browsing', async () => {
  for (const [rejection, text] of [[401, 'Unauthorized'], [403, 'Forbidden']] as const) {
    const h = registered({ rejection })
    assert.deepEqual(await h.get(), { status: rejection, text })
  }
})

test('the route trusts a connection that only offers the older admission call', async () => {
  // The peer range is floor-only, so a release that spells the check as
  // `admit(request) → { rejection } | { peer }` must still guard the route.
  const refusing = registered({ connection: { admit: () => ({ rejection: 403 }) } })
  assert.deepEqual(await refusing.get(), { status: 403, text: 'Forbidden' })
  const trusting = registered({ connection: { admit: () => ({ peer: { id: 'peer-1' } }) } })
  assert.equal((await trusting.get()).status, 200)
})

test('a composition with no trust check at all is refused, not served', async () => {
  // Serving this route without a check would report the user's browsing to
  // anything that can reach the port, so neither known shape means "no".
  const h = registered({ connection: {} })
  assert.deepEqual(await h.get(), { status: 403, text: 'Forbidden' })
})

test('the status route is gone once the plugin unloads', () => {
  const fake = fakeRouteContext()
  const logger = { info: () => {}, warn: () => {} } as unknown as Context['logger']
  const launch = fakeLauncher()
  const pool = new BrowserPool(plainConfig(Config({})), logger, launch.launch, async () => true)
  registerStatus(fake.ctx, pool)
  assert.deepEqual(fake.routes.map(route => route.path), [STATUS_PATH])
  fake.unload()
  assert.deepEqual(fake.routes, [], 'unloading left the route registered')
})

test('a refused registration warns with the path instead of failing silently', () => {
  // A webserver that already serves this path — a second copy of the plugin, or
  // a stale one — throws. The browser half is unaffected, so the plugin stays up
  // and the log names the route that will answer 404.
  const fake = fakeRouteContext({ failRegistration: new Error(`webserver: duplicate exact route "${STATUS_PATH}"`) })
  const logger = { info: () => {}, warn: () => {} } as unknown as Context['logger']
  const launch = fakeLauncher()
  const pool = new BrowserPool(plainConfig(Config({})), logger, launch.launch, async () => true)
  registerStatus(fake.ctx, pool)
  assert.deepEqual(fake.routes, [])
  assert.equal(fake.warnings.length, 1, 'a refused registration said nothing')
  assert.match(String(fake.warnings[0]?.message), /\/dsh-browser\/status/)
  assert.match(String(fake.warnings[0]?.message), /duplicate exact route/)
})
