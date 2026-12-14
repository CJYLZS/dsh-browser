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
 *
 * Authentication has two host generations, and both are honoured. DSH 0.3.x
 * gates routes centrally: a registration declaring `auth: 'required'`
 * (the webserver default when omitted) is verified by the host *before* the
 * handler runs, and the already-authenticated `peer` is handed to the handler
 * as its extra argument. `rejectionOf` then trusts that verdict and returns
 * immediately — it must not re-check, because on 0.3.x
 * `connection.requestRejection` no longer exists and the remaining
 * `connection.admit(request)` is a side-effecting Provider pass that demands
 * a `WebAuthRequest`; feeding it the bare `IncomingMessage` a handler holds
 * throws before any header is written, which the webserver surfaces as a
 * bare HTTP 400 (and destroys the socket for upgrades) — the sidebar never
 * opens. A 0.2.x host passes no `peer` at all, so only then does
 * `rejectionOf` fall back to its own `requestRejection` → `admit` → 403
 * fail-closed check.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type { WebRouteKind } from '@deepseek-ai/dsh-host-webserver'
import { serviceOf } from '../tools/spill.ts'

/**
 * The gate a registration asks the host's webserver to apply.
 *
 * DSH 0.3.x reads this field on every route and upgrade registration:
 * `'required'` (also the default when omitted) verifies the caller before
 * the handler runs and passes the authenticated peer to it, while
 * `'optional'` and `'none'` relax that gate. Every route in this plugin
 * reports or acts on the user's browsing, so each declares `'required'`
 * explicitly rather than relying on the default.
 *
 * The `@deepseek-ai/dsh-host-webserver` types this plugin builds against
 * (0.1.7-rc.1, pinned as a dev dependency) predate the field, so the local
 * shapes below carry it instead of widening the pinned types.
 */
export type RouteAuth = 'required' | 'optional' | 'none'

/**
 * One HTTP route as a 0.3.x host accepts it: the pinned `WebRoute` shape,
 * plus the `auth` gate and the authenticated `peer` the host passes as the
 * handler's third argument. On a 0.2.x host the extra field is ignored and
 * no `peer` is passed, which {@link rejectionOf} detects.
 */
export interface AuthedRoute {
  /** Match kind, as the webserver holds it. */
  readonly kind: WebRouteKind
  /** Absolute pathname, no trailing slash. */
  readonly path: string
  /** The authentication gate to declare to the host. */
  readonly auth: RouteAuth
  /**
   * Answer one request.
   * @param request - the request to answer.
   * @param response - the response to write.
   * @param peer - the caller the host already authenticated, when it passes one.
   */
  handler(request: IncomingMessage, response: ServerResponse, peer?: unknown): void | Promise<void>
}

/**
 * One HTTP upgrade route as a 0.3.x host accepts it: the pinned
 * `WebUpgradeRoute` shape, plus the `auth` gate and the authenticated
 * `peer` the host passes as the handler's fourth argument.
 */
export interface AuthedUpgradeRoute {
  /** Absolute pathname, no trailing slash. */
  readonly path: string
  /** The authentication gate to declare to the host. */
  readonly auth: RouteAuth
  /**
   * Take over one upgrade request's socket.
   * @param request - the upgrade request.
   * @param socket - the raw socket, before any protocol is chosen.
   * @param head - bytes already read from it.
   * @param peer - the caller the host already authenticated, when it passes one.
   */
  handler(request: IncomingMessage, socket: Duplex, head: Buffer, peer?: unknown): void | Promise<void>
}

/**
 * Register one HTTP route, forwarding the registration object untouched.
 *
 * Forwarding untouched is the point: a 0.3.x host reads `auth` off the very
 * object it is given and supplies `peer` to the handler, while a 0.2.x host
 * ignores the unknown field and calls the handler without one. The pinned
 * 0.1.7 webserver types know neither field, so this local shape is what
 * bridges them; the runtime object is never rebuilt without `auth`.
 * @param ctx - plugin context carrying `webServer`.
 * @param route - the route, its gate, and its handler.
 * @returns the disposer removing the route.
 */
export function registerWebRoute(ctx: Context, route: AuthedRoute): () => void {
  return ctx.webServer.register(route)
}

/**
 * Register one upgrade route, forwarding the registration object untouched.
 * @param ctx - plugin context carrying `webServer`.
 * @param route - the upgrade route, its gate, and its handler.
 * @returns the disposer removing the route.
 */
export function registerWebUpgradeRoute(ctx: Context, route: AuthedUpgradeRoute): () => void {
  return ctx.webServer.registerUpgrade(route)
}

/**
 * The `ctx.connection` faces different DSH releases expose.
 *
 * Both are read structurally, and the newer spelling is preferred. The plugin's
 * peer range has a floor and no ceiling, so a harness that ships only the other
 * spelling must still guard these routes. This is the 0.2.x fallback path
 * only: it is reached when the host passed no `peer`, never when a 0.3.x
 * host's central gate already authenticated the caller.
 */
interface ConnectionTrust {
  /**
   * The status a request is refused with, or `undefined` when it is trusted.
   * @param request - the request to judge.
   */
  requestRejection?(request: IncomingMessage): number | undefined
  /**
   * The older shape: one decision naming either a rejection or the peer.
   * Only ever called here with a bare `IncomingMessage` on the 0.2.x path;
   * on 0.3.x `admit` is a Provider pass over a `WebAuthRequest` and must not
   * be fed one (see the module note).
   * @param request - the request to judge.
   */
  admit?(request: IncomingMessage): { readonly rejection?: number }
}

/**
 * The status a request must be refused with, or `undefined` when the caller is
 * the harness's own page.
 *
 * When the host already authenticated this caller, it passes the resulting
 * `peer` and this returns `undefined` at once — no second
 * `connection.requestRejection` or `connection.admit` call, both of which are
 * wrong (and, for `admit`, throwing) on a 0.3.x host. When no `peer` arrives
 * — a 0.2.x host, whose webserver runs no check of its own before calling a
 * plugin-owned route — the check is this function, and a composition with no
 * trust check at all is refused rather than served, because what the routes
 * report is the user's browsing.
 * @param ctx - plugin context carrying `connection`.
 * @param request - the request to judge.
 * @param peer - the authenticated peer a 0.3.x host passes, when it passes one.
 * @returns `401`, `403`, or another refusal status, and `undefined` when trusted.
 */
export function rejectionOf(ctx: Context, request: IncomingMessage, peer?: unknown): number | undefined {
  if (peer !== undefined) return undefined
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
