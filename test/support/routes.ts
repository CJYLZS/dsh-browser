/**
 * A plugin context with just the parts the view routes read.
 *
 * The routes register on the plugin's own fiber (`ctx.effect` +
 * `ctx.webServer.register`), which is what an unload disposes. This fake records
 * both halves — what was registered and what unloading removed — so a test can
 * assert that a route is there while the plugin runs and gone after it unloads,
 * without a webserver or a browser.
 */
import type { Context } from '@deepseek-ai/cordis'

/** One HTTP route, as the webserver holds it. */
export interface FakeRoute {
  /** Match kind, as registered. */
  readonly kind: 'exact' | 'prefix'
  /** Pathname, as registered. */
  readonly path: string
  /**
   * Answer one request.
   * @param request - the request to answer.
   * @param response - the response to write.
   */
  handler(request: unknown, response: unknown): void | Promise<void>
}

/** One HTTP upgrade route, as the webserver holds it. */
export interface FakeUpgrade {
  /** Pathname, as registered. */
  readonly path: string
  /**
   * Take over one upgrade request's socket.
   * @param request - the upgrade request.
   * @param socket - the raw socket, before any protocol is chosen.
   * @param head - bytes already read from it.
   */
  handler(request: unknown, socket: unknown, head: unknown): void
}

/** The services the view routes read, plus the loader's effect bookkeeping. */
export interface FakeRouteContext {
  /** The context to hand to `registerStatus` / `registerPages` / `registerStream`. */
  readonly ctx: Context
  /** HTTP routes still registered. */
  readonly routes: FakeRoute[]
  /** Upgrade routes still registered. */
  readonly upgrades: FakeUpgrade[]
  /** Everything the plugin warned about, in order. */
  readonly warnings: Error[]
  /** Run the effects' disposers, the way unloading the plugin does. */
  unload(): void
}

/** What the fake context is configured with. */
export interface FakeRouteOptions {
  /** Status the connection's trust check answers, if it refuses. */
  readonly rejection?: number
  /** When given, every registration throws this instead of succeeding. */
  readonly failRegistration?: Error
  /** A hand-built `connection` service, for the shapes a release may ship. */
  readonly connection?: unknown
}

/**
 * Build a plugin context around a connection whose trust check answers `rejection`.
 * @param options - the trust check's answer, and an optional registration failure.
 * @returns the context, its recorded registrations, and the unload hook.
 */
export function fakeRouteContext(options: FakeRouteOptions = {}): FakeRouteContext {
  const routes: FakeRoute[] = []
  const upgrades: FakeUpgrade[] = []
  const warnings: Error[] = []
  const disposers: (() => void)[] = []

  /**
   * Drop one recorded entry when its registration is disposed.
   * @param list - the list holding it.
   * @param entry - the entry the disposer owns.
   * @returns the disposer the webserver's `register` answers with.
   */
  const removal = <T>(list: T[], entry: T): () => void => () => {
    const at = list.indexOf(entry)
    if (at !== -1) list.splice(at, 1)
  }

  const connection = options.connection ?? {
    requestRejection: () => options.rejection,
  }
  const webServer = {
    register: (route: FakeRoute) => {
      if (options.failRegistration !== undefined) throw options.failRegistration
      routes.push(route)
      return removal(routes, route)
    },
    registerUpgrade: (route: FakeUpgrade) => {
      if (options.failRegistration !== undefined) throw options.failRegistration
      upgrades.push(route)
      return removal(upgrades, route)
    },
  }

  const ctx = {
    webServer,
    connection,
    logger: {
      info: () => {},
      warn: (error: Error) => { warnings.push(error) },
      error: (error: Error) => { warnings.push(error) },
    },
    effect: (install: () => (() => void) | void) => {
      const dispose = install()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => {}
    },
    get: (name: string) => name === 'connection' ? connection : undefined,
  } as unknown as Context

  return {
    ctx,
    routes,
    upgrades,
    warnings,
    unload: () => { for (const dispose of disposers.splice(0).reverse()) dispose() },
  }
}
