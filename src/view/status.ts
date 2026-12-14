/**
 * What the settings page reads to answer "did my change take effect?".
 *
 * The page cannot see that by itself. A launch field closes the browsers and
 * the next request starts new ones, and frames travel over viewer sockets —
 * which the settings page does not hold. Without this route the only signal a
 * write produces is the field's own new value, which is the draft, not the
 * browsers.
 *
 * It reports every session's browser rather than the caller's, because the
 * settings page belongs to no session: it is the same page in every
 * conversation, and what it has to show is which browsers exist and what they
 * are running with.
 *
 * The route declares `auth: 'required'`. On DSH 0.3.x the host's central
 * authentication gate verifies the caller before this handler runs and passes
 * the authenticated `peer` in, and `rejectionOf` trusts that verdict rather
 * than checking again — on 0.3.x a second `connection.admit` call fed the bare
 * request throws before any header is written and surfaces as HTTP 400. On a
 * 0.2.x host no `peer` is passed and the webserver's ordinary route path runs
 * no check of its own, so `rejectionOf` falls back to the connection check;
 * with neither, the route refuses rather than report what the user is
 * browsing to anything that can reach the port.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-client-connection'
import type { BrowserPool } from '../browser/pool.ts'
import { SessionLabels } from './labels.ts'
import { refusalText, registerRoute, registerWebRoute, rejectionOf } from './route.ts'

/** Path the settings page reads the live browser state from. */
export const STATUS_PATH = '/dsh-browser/status'

/**
 * Register the status route for the plugin's lifetime.
 * @param ctx - plugin context carrying `webServer` and `connection`.
 * @param pool - the browsers whose state is reported.
 */
export function registerStatus(ctx: Context, pool: BrowserPool): void {
  // One cache for the route's lifetime: the page polls, and reading a session's
  // title means folding its log.
  const labels = new SessionLabels(ctx)
  registerRoute(ctx, STATUS_PATH, () => registerWebRoute(ctx, {
    kind: 'exact',
    path: STATUS_PATH,
    auth: 'required',
    handler: async (request, response, peer) => {
      const rejection = rejectionOf(ctx, request, peer)
      if (rejection !== undefined) {
        response.writeHead(rejection, { 'Content-Type': 'text/plain' })
        response.end(refusalText(rejection))
        return
      }
      response.writeHead(200, {
        'Content-Type': 'application/json',
        // The whole point of the route is that a read is never the previous
        // browsers' answer.
        'Cache-Control': 'no-store',
      })
      // The tab list is read fresh — the titles pages carry now — which is
      // what the sidebar's 1:1 tabs and the banner's page counts answer with.
      // Each entry also carries its Session's name, because the page that
      // reads this lists conversations and not ids.
      const report = await pool.statusAsync()
      const named = await Promise.all(report.instances.map(async (instance) => {
        const title = await labels.titleOf(instance.sessionId)
        return title === undefined ? instance : { ...instance, title }
      }))
      response.end(JSON.stringify({ maxInstances: report.maxInstances, instances: named }))
    },
  }))
}
