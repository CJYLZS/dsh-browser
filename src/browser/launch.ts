/**
 * Start the browser and make its external CDP listener usable.
 *
 * Two facts measured during M1 shape this module:
 *
 * - Playwright keeps its own control channel on `--remote-debugging-pipe`, and
 *   an extra `--remote-debugging-port` still makes Chrome listen on that port
 *   (verified against `/json/version`). That port is what lets DevTools or
 *   another Playwright attach to the same browser.
 * - Because the pipe is present, Chrome does NOT write `DevToolsActivePort` in
 *   the profile, so the port cannot be discovered from disk. The port is
 *   therefore a configuration value, and readiness is proven by polling
 *   `/json/version`.
 */
import { chromium, type BrowserContext } from 'playwright-core'
import type { BrowserConfig } from '../config.ts'

/** One running browser, with the facts the mirror and its viewers need. */
export interface BrowserSession {
  /** Playwright's handle on the persistent profile. */
  readonly context: BrowserContext
  /** The external CDP port that answered during startup. */
  readonly debugPort: number
  /** `Browser` string reported by `/json/version`, for diagnostics and display. */
  readonly version: string
}

/**
 * A resolved configuration plus the port this launch will listen on.
 *
 * The port is not a configuration value: the pool's allocator picks one port per
 * browser out of the configured window, and passing it separately is what lets a
 * window change leave running browsers alone. The type lives here rather than in
 * the configuration because this is the only place a concrete port is known.
 */
export interface LaunchConfig extends BrowserConfig {
  /** The external CDP port this browser is being started on. */
  readonly debugPort: number
}

/**
 * Sleep for a fixed time.
 * @param ms - milliseconds.
 * @returns a promise settling after the delay.
 */
const sleep = (ms: number): Promise<void> => new Promise(resolve => { setTimeout(resolve, ms) })

/**
 * Poll the external listener until it answers.
 *
 * The browser is already running when this is called; a port that never answers
 * means the launch arguments did not take effect, which must fail loud rather
 * than leave a mirror that silently cannot be attached to.
 * @param port - the configured CDP port.
 * @param timeoutMs - budget before failing.
 * @returns the reported browser version string.
 * @throws {Error} when nothing answers within the budget.
 */
async function waitForDebugPort(port: number, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs
  let lastError = 'no attempt made'
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2_000) })
      if (response.ok) {
        const body = await response.json() as { Browser?: unknown }
        return typeof body.Browser === 'string' ? body.Browser : 'unknown'
      }
      lastError = `HTTP ${response.status}`
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    await sleep(150)
  }
  throw new Error(
    `dsh-browser: the external CDP port ${port} never answered /json/version (${lastError}); `
    + 'another process may hold the port, or the browser refused --remote-debugging-port',
  )
}

/**
 * The `--autoplay-policy` values Chromium accepts.
 *
 * Chromium parses this switch as a closed `AutoplayPolicy` enum and reaches a
 * `CHECK` on anything else, which takes the browser process down before a page
 * exists (measured 2026-12-09: `document-user-gesture-required` — one word away
 * from the legal `document-user-activation-required` — killed Chrome 158 at
 * `launchPersistentContext` with `0x80000003`). Kept beside the argument list so
 * a misspelling can be caught without starting a browser.
 */
export const AUTOPLAY_POLICIES = [
  /** Playback waits for the document itself to be activated by a person. */
  'document-user-activation-required',
  /** Playback waits for any user gesture. */
  'user-gesture-required',
  /** Playback starts without a gesture; this is the permissive spelling. */
  'no-user-gesture-required',
  /** A gesture is required for cross-origin playback only. */
  'user-gesture-required-for-cross-origin',
] as const

/**
 * The browser arguments one launch is started with.
 *
 * Extracted from {@link launchBrowser} so the decision "which flags does this
 * configuration produce" is answerable without starting a browser: the settings
 * page claims a toggle restarts the browser onto the new value, and only the
 * argument list proves the value reached the process.
 * @param config - resolved configuration, including the port this launch gets.
 * @returns the arguments, this plugin's own first and the caller's after the port.
 */
export function launchArgs(config: LaunchConfig): string[] {
  const args = [
    `--remote-debugging-port=${config.debugPort}`,
    '--no-first-run',
    '--no-default-browser-check',
    ...config.extraArgs,
  ]
  if (config.stealth) {
    // Measured: this is what turns `navigator.webdriver` off. The user-agent
    // half cannot be done from here — the headless spelling is only known once
    // the browser reports it — so it is applied over CDP in the manager.
    args.push('--disable-blink-features=AutomationControlled')
  }
  if (config.blockAutoplay) {
    // A page that starts a video by itself spends bandwidth and leaves a trail
    // unlike a person reading it (measured 2026-12-09: a clip played for 76 s
    // before anyone noticed). This makes playback wait for the document to be
    // activated by a person; it deliberately does not mute anything, because
    // that would also silence the page a person did press play on. The value is
    // one of {@link AUTOPLAY_POLICIES} — Chromium checks it, so an invented
    // spelling crashes the launch rather than being ignored.
    args.push('--autoplay-policy=document-user-activation-required')
  }
  if (!config.headless) {
    // Measured in M1: Playwright already passes the backgrounding switches, so
    // this is not what keeps a covered window painting. It stays as the
    // documented hardening for the headful case, where the window the user
    // watches is routinely behind another one.
    args.push('--disable-features=CalculateNativeWinOcclusion')
  }
  return args
}

/**
 * Launch the persistent browser and wait for its CDP listener.
 * @param config - resolved plugin configuration, with the port to listen on.
 * @param userDataDir - profile directory to open (temporary or configured).
 * @param timeoutMs - budget for the browser to start and for its listener to answer.
 * @returns the running session.
 */
export async function launchBrowser(
  config: LaunchConfig,
  userDataDir: string,
  timeoutMs = 20_000,
): Promise<BrowserSession> {
  const args = launchArgs(config)
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: config.headless,
    // Playwright's own budget here is 180 s, which is three minutes of a tool
    // call that has nothing to show for it — and every call behind it, because
    // a start in flight is a start they all join. The budget is the same one
    // the CDP listener below gets: a browser that is not up by then is not
    // coming up.
    timeout: timeoutMs,
    // Headless has no window to take a size from, and the virtual one it uses
    // is far smaller than a real page expects — measured at 764x485, which
    // crops most sites. The configured viewport is what the page, the mirrored
    // frames, and every screenshot are then measured against. Headful keeps
    // the real window size the user is looking at.
    viewport: config.headless
      ? { width: config.viewportWidth, height: config.viewportHeight }
      : null,
    args,
    ...config.executablePath === '' ? { channel: config.channel } : { executablePath: config.executablePath },
  })
  const version = await waitForDebugPort(config.debugPort, timeoutMs)
  return { context, debugPort: config.debugPort, version }
}
