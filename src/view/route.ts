/**
 * How this plugin owns its HTTP routes, and the trust check they carry.
 *
 * Every route here is registered on the plugin's own fiber, with `ctx.effect`.
 * `webServer` and `connection` are in this plugin's own `inject`, so both exist
 * before `apply()` runs and a nested `ctx.inject` would have nothing left to
 * wait for. Nesting is not harmless: it registers from a second fiber, and a
 * fiber whose services never resolve — or that failed once, on a cordis that
 * does not retry a failed fiber (`_setEpoch` returns early once `_error` is set;
 * the 4.1 that DSH 0.2.2-rc.5 ships) — leaves its route out of the webserver
 * while the rest of the plugin, the tools included, keeps answering. That is a
 * 404 with a working browser and no line in the log, the symptom issue #4
 * reported. Measured on 0.2.2-rc.5 the nesting does register, so this removes a
 * hazard rather than a reproduced cause.
 *
 * A registration the webserver refuses is a warning that names the path, not a
 * thrown error the fiber swallows: the browser still works, and the log says
 * which route the page or the sidebar will find missing.
 */
import type { IncomingMessage } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { serviceOf } from '../tools/spill.ts'

/**
 * The `ctx.connection` faces different DSH releases expose.
 *
 * Both are read structurally, and the newer spelling is preferred. The plugin's
 * peer range has a floor and no ceiling, so a harness that ships only the other
 * spelling must still guard these routes.
 */
interface ConnectionTrust {
  /**
   * The status a request is refused with, or `undefined` when it is trusted.
   * @param request - the request to judge.
   */
  requestRejection?(request: IncomingMessage): number | undefined
  /**
   * The older shape: one decision naming either a rejection or the peer.
   * @param request - the request to judge.
   */
  admit?(request: IncomingMessage): { readonly rejection?: number }
}

/**
 * The status a request must be refused with, or `undefined` when the caller is
 * the harness's own page.
 *
 * These routes are owned by this plugin, so the webserver runs no check of its
 * own before calling them: the check is this function. A composition with no
 * trust check at all is refused rather than served, because what the routes
 * report is the user's browsing.
 * @param ctx - plugin context carrying `connection`.
 * @param request - the request to judge.
 * @returns `401`, `403`, or another refusal status, and `undefined` when trusted.
 */
export function rejectionOf(ctx: Context, request: IncomingMessage): number | undefined {
  const connection = serviceOf(ctx, 'connection') as ConnectionTrust | undefined
  if (typeof connection?.requestRejection === 'function') return connection.requestRejection(request)
  if (typeof connection?.admit === 'function') return connection.admit(request).rejection
  return 403
}

/**
 * The refusal status as the plain-text answer every route here writes.
 * @param rejection - a status from {@link rejectionOf}.
 * @returns the body to send with it.
 */
export function refusalText(rejection: number): string {
  return rejection === 401 ? 'Unauthorized' : 'Forbidden'
}

/**
 * Register one route for the plugin's lifetime.
 * @param ctx - plugin context carrying `webServer`.
 * @param path - the pathname being registered, named in the warning when the
 *   webserver refuses it.
 * @param register - the webserver call that answers with its disposer.
 * @param cleanup - teardown that runs with the plugin even when registration
 *   failed, such as closing a socket server nothing is attached to.
 */
export function registerRoute(
  ctx: Context,
  path: string,
  register: () => () => void,
  cleanup?: () => void,
): void {
  ctx.effect(() => {
    let unregister: () => void
    try {
      unregister = register()
    } catch (error) {
      // The same path can be held by another copy of this plugin — two package
      // names, or a file install beside a registry one — and the webserver
      // throws on the collision. The browser half is unaffected, so the warning
      // says which route will 404 rather than taking the plugin down with it.
      ctx.logger.warn(new Error(
        `dsh-browser: ${path} was not registered, so it will answer 404 until the plugin reloads: `
        + `${error instanceof Error ? error.message : String(error)}`,
      ))
      cleanup?.()
      return () => {}
    }
    if (cleanup === undefined) return unregister
    return () => {
      unregister()
      cleanup()
    }
  }, `dsh-browser: ${path}`)
}
