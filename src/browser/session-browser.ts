/**
 * One conversation's view of the browser it drives.
 *
 * A conversation's tools, and the pane the user watches it through, address the
 * browser belonging to that conversation's session. What "belonging" means
 * depends on the profile mode: `session` and `temp` give each conversation a
 * process of its own, while `workspace` gives every conversation of one project
 * the same process — because the point of that mode is a sign-in shared across
 * a project's conversations.
 *
 * So this class is the *conversation* half of a browser, and
 * [`SharedBrowser`](./shared-browser.ts) is the process half. What is here is
 * everything that is true of one conversation:
 *
 * - the page its tools act on (`this.page`), which is why two conversations on
 *   one browser cannot steal each other's active page;
 * - the refs its snapshots handed out (`this.labels`), because a ref belongs to
 *   the document one conversation read;
 * - its viewport cache, and the dialogs it is waiting on;
 * - the pages it created (`ownedTargets`), which are the only ones its tab list
 *   shows and the only ones its tools may name.
 *
 * Everything else — the context, the port, the profile, the page registry, the
 * mirrors, the lifecycle — is the host's, and is read through the accessors
 * below. The ones that look like plain fields are deliberate: the logic in this
 * file is long and measured, and rewriting it around a different shape would
 * spend the measurement to buy nothing.
 *
 * Launch is lazy and single-flight per process: the first viewer or tool call
 * starts it, and concurrent callers join the same start. Frame production
 * follows the viewer count — `Page.startScreencast` is repaint-driven and costs
 * the renderer every frame, so a mirror nobody watches keeps the browser alive
 * but stops streaming.
 */
import type { CDPSession, Dialog, Page } from 'playwright-core'
import type { BrowserConfig } from '../config.ts'
import { listOf } from '../config.ts'
import type { BrowserSession } from './launch.ts'
import { SharedBrowser, START_MIRROR_MS, until, type BrowserState, type Logger, type PageMirror, type SessionParticipant } from './shared-browser.ts'

import {
  focusedInTree,
  formatAxTree,
  parseQuery,
  RefLabels,
  refTargetOf,
  centerOfQuad,
  type AxNode,
  type AxSnapshot,
  type Box,
  type RefTarget,
  type SnapshotOptions,
  type SnapshotTarget,
} from './aria.ts'
import { mergeFrameTrees, type FrameTree } from './frame-trees.ts'
import {
  hiddenMatchProbe,
  hiddenNote,
  hiddenQueryOf,
  hiddenQueryOfFind,
  NO_HIDDEN,
  readHiddenMatches,
  type HiddenMatches,
  type HiddenQuery,
} from './hidden.ts'
import { pageInfoFromMetrics, type PageInfo } from './page-info.ts'
import {
  entryInTree,
  indexedCandidate,
  locateAmbiguousError,
  locateInTree,
  locateIndexError,
  locateMissError,
  locatorIsTreeShaped,
  preferVisible,
  type Locator,
  type Located,
} from './locate.ts'
import { startScreencast, type MirrorFrame } from './screencast.ts'
import { dispatchInput, scaleToViewport, type InputMessage, type MouseButton } from './input.ts'
import {
  readPastePayloads,
  resolveUploadFiles,
  type PastePayload,
  type UploadFile,
  type UploadMode,
} from './upload.ts'

/** One page the browser holds open, as a tool or a viewer describes it. */
export interface TabSummary {
  /** Position in the browser's own page list. */
  readonly index: number
  /** Address the page reports. */
  readonly url: string
  /** Whether this is the page the tools and the mirror act on. */
  readonly active: boolean
  /**
   * The page's CDP target id — its stable identity, the same one external
   * DevTools and Playwright see. Absent only in the moment between a page
   * existing and its session answering `Target.getTargetInfo`; the sidebar can
   * mirror only pages it can name.
   */
  readonly targetId?: string
  /** What the page last said its title was, when that is known. */
  readonly title?: string
}

/** Everything a viewer needs to say what it is looking at. */
export interface BrowserStatus {
  /** The session this browser belongs to. */
  readonly sessionId: string
  /**
   * Which browser process serves this session.
   *
   * Several sessions share one when the profile mode is `workspace`; the id is
   * the pool key, so two rows that report the same one are two conversations on
   * one process and one CDP port.
   */
  readonly browserId: string
  readonly state: BrowserState
  /** External CDP port once the browser runs, else `undefined`. */
  readonly debugPort: number | undefined
  /** Browser version string reported by the CDP listener. */
  readonly version: string | undefined
  /** Address shown in the active page, when one is loaded. */
  readonly url: string | undefined
  /**
   * Window mode the running instance was started with, or `undefined` while
   * none runs. Read from the launch rather than from the current configuration,
   * so a pending restart never reports the mode of a browser that is not up.
   */
  readonly mode: string | undefined
  /** Open pages this session owns, in the browser's own order. */
  readonly tabs: readonly TabSummary[]
  /**
   * How many pages this session owns.
   *
   * The tab list is this same set; the count is here because the settings page
   * shows it as a number, and counting a list it already has is the kind of
   * arithmetic a report should not make its reader repeat.
   */
  readonly ownedPages: number
  /** Why the browser is unusable, when it is. */
  readonly error: string | undefined
}

/** Receives every mirrored frame while subscribed. */
export type FrameListener = (frame: MirrorFrame) => void

/**
 * One action the agent took, as the pane needs it: where on the page it landed.
 *
 * `x` and `y` are fractions of the page's viewport in `0..1`, the same
 * normalised coordinates a viewer's own input is sent in. That is what lets the
 * pane place a marker without knowing the page's pixel size, and it is why a
 * marker drawn over the mirrored frame and a click forwarded to the page cannot
 * disagree about where something is.
 *
 * The event is deliberately small: it exists to be drawn, not to describe the
 * action, and the action's own report is where the model learns what happened.
 */
export interface CursorEvent {
  /** What happened: one press, a double press, a write into a field, or a pointer arriving. */
  readonly kind: 'click' | 'double' | 'type' | 'hover'
  /** Horizontal position as a fraction of the viewport, clamped to `0..1`. */
  readonly x: number
  /** Vertical position as a fraction of the viewport, clamped to `0..1`. */
  readonly y: number
  /** The page the action landed on, by CDP target id, when it could be named. */
  readonly targetId?: string
  /** Which button pressed, for a click. */
  readonly button?: 'left' | 'middle' | 'right'
}

/** What a conversation's browser is built from. */
export interface SessionBrowserDeps {
  /** The process this conversation drives, shared or private. */
  readonly host: SharedBrowser
  /** Where launch outcomes are reported. */
  readonly logger: Logger
}

/** How long a measured viewport is trusted before it is read again, in milliseconds. */
const VIEWPORT_TTL_MS = 1_000

/**
 * How long a page must stay still before an action is called settled.
 *
 * Short enough not to tax a page that is already done, long enough that a
 * client-rendered menu or a filtered list has drawn by the time the result is
 * written. This is Playwright MCP's default settle window, for the same reason.
 */
const SETTLE_QUIET_MS = 500

/**
 * How many of the changes one action caused are itemised, and how long anything
 * one of them says may be.
 *
 * An action result is read on every call, so its detail is bounded the way a
 * snapshot's is: the first few changes answer "what did my click do", and the
 * count of what was left out says whether there is more to look at. The same
 * bound is applied again on this side, because the summary arrives from the page
 * and a page is not the authority on how long a tool result may be.
 */
const CHANGE_LIMIT = 5
const CHANGE_TEXT_MAX = 60

/**
 * How many things one page may have said before the oldest are dropped.
 *
 * A page that logs in a loop — a progress ticker, a React warning per render —
 * would otherwise grow this buffer for as long as the tab is open, and this runs
 * on a page nobody is watching. The count of dropped entries is reported, so a
 * caller sees a filled buffer as a filled buffer rather than as a quiet page.
 */
const CONSOLE_LIMIT = 200

/** Longest one console message may be before it is clipped, in characters. */
const CONSOLE_TEXT_MAX = 500

/** Longest an action waits for a page to stop changing. */
const SETTLE_MAX_MS = 3_000

/**
 * How long `mode: 'chooser'` waits for the browser to report a file chooser.
 *
 * A chooser is opened by a press, so it arrives within the same gesture, but the
 * page in front of it may be doing work first: measured 2026-12-10, a control
 * that builds its input from a promise after an XHR was still not answering
 * within five seconds on a slow host, and the old default turned that into "no
 * file chooser opened". Ten seconds is long enough for that page and short
 * enough that a control which never opens one says so while the caller is still
 * reading the result. A caller can name its own budget.
 */
const CHOOSER_TIMEOUT_MS = 10_000

/** The most a caller may ask `mode: 'chooser'` to wait, in milliseconds. */
const CHOOSER_TIMEOUT_MAX_MS = 30_000

/**
 * How long an upload may be watched for the page to turn it into a result.
 *
 * Zero means "do not watch", which is the default: watching is a question about
 * one kind of page — an editor that inserts a placeholder and replaces it once
 * the upload lands — and every other upload should not pay for it. A caller that
 * asks for it chooses a budget up to {@link UPLOAD_SETTLE_MAX_MS}, and reaching
 * that budget is reported rather than thrown.
 */
const UPLOAD_SETTLE_MAX_MS = 60_000

/** How often the page is asked whether the upload has settled, in milliseconds. */
const UPLOAD_SETTLE_POLL_MS = 250

/**
 * How much longer than its budget the host waits for the page's own poll.
 *
 * The poll runs inside the page and gives up by itself; this is the answer for a
 * page that stops running script mid-upload, and it is the reason the wait is
 * bounded here rather than trusted to the page.
 */
const UPLOAD_SETTLE_GRACE_MS = 2_000

/** Longest one image URL a settle summary reports, in characters. */
const SETTLE_URL_MAX = 200

/** Longest the changed text a settle summary reports may be, in characters. */
const SETTLE_TEXT_MAX = 200

/** Most image URLs a settle summary reports, so a gallery cannot fill the result. */
const SETTLE_IMAGES_MAX = 10

/**
 * The budget a chooser gets, from the caller's option or the default.
 * @param asked - what the caller asked for, when it asked.
 * @returns a positive budget, capped at {@link CHOOSER_TIMEOUT_MAX_MS}.
 * @throws {Error} when the requested budget is not a positive number.
 */
export function chooserBudget(asked: number | undefined): number {
  const value = asked ?? CHOOSER_TIMEOUT_MS
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(
      `dsh-browser: browser_upload mode "chooser" needs a positive timeoutMs, not ${String(value)}`,
    )
  }
  return Math.min(value, CHOOSER_TIMEOUT_MAX_MS)
}

/**
 * The settle budget an upload was asked to watch, 0 when it asked for none.
 * @param asked - what the caller asked for, when it asked.
 * @returns the budget in milliseconds, never negative and never above the cap.
 * @throws {Error} when the budget is not a whole non-negative number.
 */
export function uploadSettleBudget(asked: number | undefined): number {
  if (asked === undefined) return 0
  if (!Number.isInteger(asked) || asked < 0 || asked > UPLOAD_SETTLE_MAX_MS) {
    throw new Error(
      `dsh-browser: browser_upload was given settleMs ${String(asked)}; settleMs is a whole number of `
      + `milliseconds from 0 to ${String(UPLOAD_SETTLE_MAX_MS)}, where 0 watches nothing`,
    )
  }
  return asked
}

/**
 * How long the hidden-match probe may take before it counts as unanswered.
 *
 * The probe is synchronous and read-only, so a page that answers at all answers
 * at once; the budget is for the page that does not — a wedged renderer, a
 * document being torn down. It runs on a path that is already explaining a
 * failure, and must never become the failure.
 */
const HIDDEN_PROBE_MS = 2_000

/**
 * How long one attempt to stop a cancelled call's page is given.
 *
 * A page that is answering stops its load or terminates its script within a
 * frame. One that has not answered by now is not going to, and waiting longer
 * only holds up the call that has already given up.
 */
const INTERRUPT_QUIET_MS = 1_000

/** Why a browser that did not answer a cancelled call is dropped. */
const UNREACHABLE_REASON = 'the browser did not answer after the call that was cancelled'

/** How long an action waits for a navigation it triggered to reach the document. */
const SETTLE_NAVIGATION_MS = 2_000

/**
 * How long an action gives the browser to say that a tab it just opened exists,
 * and the shape of the world the report has to describe.
 *
 * Measured 2026-09-29: a click whose `window.open` takes effect is adopted
 * after the protocol call returns, and two of three such clicks reported the
 * page they left behind — the tab list a result carries exists to prevent
 * exactly that. The beat is paid once per action; a page set that holds still
 * through it is the answer either way.
 */
const ADOPTION_GRACE_MS = 100

/**
 * How long a status read waits for the browser's own target list.
 *
 * The list never touches a renderer, so a page that is busy cannot hold it;
 * the budget is for a browser process that has stopped answering at all.
 */
const TARGET_TITLES_MS = 1_000

/**
 * Where an armed settle probe parks its promise on the page.
 *
 * A slot per action rather than one fixed name: two actions in flight on the
 * same page would otherwise read each other's record.
 */
const SETTLE_SLOT = '__dshSettle'

/**
 * How long a page gets to run a short timer before it is judged unable to run
 * script at all, and the timer it is asked to run.
 *
 * A page answering its own event loop resolves that timer in single-digit
 * milliseconds; the budget is generous by two orders of magnitude so that a
 * merely slow page is never mistaken for one that cannot run at all. The cost is
 * paid once per document: the verdict is remembered against the document's own
 * `performance.timeOrigin`, so nothing that stayed healthy pays it twice.
 */
const SCRIPT_PROBE_MS = 250
const SCRIPT_PROBE_TIMER = 10

/**
 * The expression that asks a page whether it runs its own event loop.
 *
 * Every page mechanism a settle probe could wait on was measured on the document
 * that first exposed this (2026-11-02, raw.githubusercontent): `setTimeout`,
 * `queueMicrotask`, `requestAnimationFrame` and `MessageChannel` never run
 * there, in the page's own world and in an isolated one alike, while synchronous
 * evaluation answers in a millisecond. The cause is the response's
 * `Content-Security-Policy: …; sandbox` without `allow-scripts`, which suspends
 * script for the whole document. So the question "does a timer run" is the
 * question "may a probe wait on anything at all", and one timer answers it.
 * @returns the expression to evaluate, resolving to whether the timer ran.
 */
function scriptProbe(): string {
  return `new Promise((done) => {
    let ran = false
    setTimeout(() => { ran = true; done(true) }, ${String(SCRIPT_PROBE_TIMER)})
  })`
}

/** A settle probe installed before an action, and where to read what it saw. */
interface SettleWatch {
  /** The page the action began on. */
  readonly page: Page | undefined
  /** The session the probe was installed on. */
  readonly cdp: CDPSession
  /** The global the probe resolves into. */
  readonly slot: string
}

/** What a page looked like, for deciding whether an action changed it. */
interface PageState {
  /** Address shown in the active page. */
  readonly url: string
  /** Document title at the time. */
  readonly title: string
  /**
   * When this document started, from `performance.timeOrigin`.
   *
   * Two reads of one document answer the same number, and no two documents
   * share one, so "the document this read describes" is a fact a comparison can
   * use: a click that replaced the document reads a different origin even when
   * the address and the title it replaced are identical — which is exactly the
   * shape a form POST that answers with the same page has.
   */
  readonly origin: number
  /**
   * Whether the document runs script of its own, when that has been measured.
   *
   * `false` is a document whose event loop is suspended — a response carrying
   * `Content-Security-Policy: …; sandbox` without `allow-scripts` — and it is
   * the fact every wait has to know about, because a promise left in such a page
   * never settles: measured 2026-11-02, a raw file page hung `browser_navigate`
   * for the whole of its 45 s budget while the browser itself stayed answerable.
   * Absent means not measured, which is not the same as "yes".
   */
  readonly liveScript?: boolean
}

/** The element an action landed on, as the snapshot described it. */
export interface ElementRef {
  /** The element's role. */
  readonly role: string
  /** The element's accessible name. */
  readonly name: string
  /**
   * The ref this page handed out for the element, when it has one.
   *
   * Reported for an element the caller did not name — what received a click
   * instead of the target — so the next call can aim at it directly instead of
   * taking a snapshot to find it.
   */
  readonly ref?: string
}

/**
 * One JavaScript dialog a page opened, and what this plugin answered it with.
 *
 * A dialog is invisible to everything else the plugin does: it is not in the
 * accessibility tree, `Runtime.evaluate` cannot see it, and a page waiting for
 * an answer runs no script at all. Reporting it is therefore the only way the
 * model can learn that one appeared — and a dismissed `confirm` that reads as
 * "the page did not change" is a wrong answer rather than a missing one.
 */
export interface DialogReport {
  /** `alert`, `confirm`, `prompt`, or `beforeunload`. */
  readonly type: string
  /** What the page asks. */
  readonly message: string
  /** What a prompt offers as its default answer, empty for the other kinds. */
  readonly defaultValue: string
  /** Which way the dialog was answered. */
  readonly handled: 'accepted' | 'dismissed'
  /** The text a prompt was answered with, once it has been. */
  readonly answer?: string
  /**
   * Whether the dialog was already open when the call reporting it began.
   *
   * A dialog the pane's own user opened is answered by the default policy the
   * moment it appears, so it sits in the buffer before any tool call has run,
   * and the next call would otherwise report it as the dialog *it* met
   * (measured 2026-09-29: a dialog the user opened in the sidebar turned up in
   * the result of an unrelated `browser_evaluate`). Absent means the call met
   * it while it was running.
   */
  readonly earlier?: boolean
}

/**
 * How one call answers a dialog that opens while it runs.
 *
 * The answer has to be declared before the action rather than chosen after it:
 * a dialog blocks the page until it is answered, so there is no moment at which
 * a call could look at one and decide. Dismissing is the default because it is
 * the answer that changes nothing.
 */
export interface DialogPolicy {
  /** Whether to accept the dialog or dismiss it. */
  readonly action: 'accept' | 'dismiss'
  /** What to answer a prompt with; a prompt accepted without text takes its default. */
  readonly text?: string
}

/**
 * How often a wait asks the page whether the condition holds yet.
 *
 * Every ask of a tree-shaped condition is a whole accessibility tree, so this is
 * a compromise rather than a poll rate: a quarter of a second costs a handful of
 * reads over a realistic wait and still lands well inside the time a person
 * would call "as soon as it appeared".
 */
const WAIT_POLL_MS = 250

/**
 * What a value of one DOM attribute has to look like for a wait to be over.
 *
 * The pattern is compiled by the tool layer, once, before the wait starts: an
 * exhausted budget is a poor way to learn that a regular expression never
 * parsed. A value the page says does not exist (`getAttribute` answering
 * `null`) satisfies none of the rules, including `notPattern` — "no `src` yet"
 * is not "a `src` that stopped being a `blob:`", and reporting the second for
 * the first is how a caller proceeds on an image that is not there.
 */
export interface AttributeCondition {
  /** The attribute's name, as `getAttribute` spells it. */
  readonly name: string
  /** The value has to match this expression. */
  readonly pattern?: RegExp
  /** The value has to not match this expression. */
  readonly notPattern?: RegExp
}

/** A condition one call waits for instead of acting immediately. */
export interface WaitCondition {
  /** Wait until an element this locator names is on the page. */
  readonly locator?: Locator
  /** Wait until the element this locator names can actually take a press. */
  readonly enabled?: boolean
  /**
   * Wait until the element this locator names is gone.
   *
   * Gone means the page answers the locator with nothing — or, with `index`,
   * with no element at that position. It is the other half of "appear": a
   * placeholder that is removed once the work finishes, a draft badge that
   * clears, an editing overlay that goes away.
   */
  readonly absent?: boolean
  /**
   * Wait until the element this locator names is no longer drawn.
   *
   * The match may still be in the DOM; what has to hold is that none of the
   * matched elements is visible — no box, `display: none`, `visibility: hidden`
   * or `collapse`, `opacity: 0`, the `hidden` attribute, or an ancestor that
   * hides it. With `index` only that element is asked about. The difference
   * from `absent` is the one a caller usually meets: a control that is hidden
   * rather than removed.
   */
  readonly hidden?: boolean
  /** Wait until the element this locator names has an attribute in the shape this asks for. */
  readonly attribute?: AttributeCondition
  /** Wait until the address the page shows contains this text, without regard to case. */
  readonly url?: string
  /** Wait this long with nothing to observe: the last resort, for a page that cannot be asked yet. */
  readonly timeMs?: number
}

/**
 * What a wait found, whether or not the condition held.
 *
 * A condition that has not held yet is an answer, not a failure: the caller
 * learns how long it waited, where the page is now, and what the page did in the
 * meantime — which together are what "judge an action by whether its expected
 * effect appeared" needs in order to decide the next step. Reporting it as an
 * error would make the ordinary "not yet" indistinguishable from a call that
 * broke, and inside a PTC program an uncaught error ends the whole program.
 */
export interface WaitReport {
  /** Whether the condition held before the deadline. */
  readonly matched: boolean
  /** How long the call waited, in milliseconds. */
  readonly waitedMs: number
  /** Address the active page shows when the wait ended. */
  readonly url: string
  /** Title the active page shows when the wait ended. */
  readonly title: string
  /** The element that satisfied an element condition, when one did. */
  readonly element?: ElementRef
  /** How many elements an element condition matched when the wait ended. */
  readonly matches?: number
  /**
   * How many of the matched elements the page says are disabled, when the
   * condition asked for one that can take a press and none could.
   *
   * This is the difference the whole result exists for: "the element is there
   * and the page has not enabled it yet" is a different next step from "nothing
   * by that name has appeared".
   */
  readonly disabled?: number
  /**
   * How many of the matched elements the page says are still drawn, when the
   * condition asked for them to be hidden and they were not.
   *
   * "The element is hidden" and "the element is there but an ancestor still
   * shows it" are different next steps, and only this count tells them apart.
   */
  readonly visible?: number
  /**
   * The attribute value the page reported when the condition asked for one.
   *
   * Present on both outcomes, because the value is the answer: a timeout that
   * only said "the pattern did not match" would send the caller looking for the
   * element when the attribute was simply still `blob:…`. Absent means the page
   * reported no value — the attribute is not set.
   */
  readonly attributeValue?: string
  /** What the page changed while the wait ran, the first few of them. */
  readonly changes?: readonly DomChange[]
  /** How many further changes were seen and are not itemised here. */
  readonly changesOmitted?: number
}

/**
 * One thing the page or the browser said about itself.
 *
 * A page that fails without touching the document — a handler that threw, a
 * request that never arrived, a resource the deployment blocked — leaves nothing
 * in the accessibility tree and nothing in a change list, so the only trace is
 * what it said. The shape is the reference runtime's (`tab.dev.logs`): a level,
 * the rendered message, when it happened, and where it came from.
 *
 * The message is the browser's own rendering of the arguments, which means an
 * argument that is a plain object arrives as `Object`: the protocol describes a
 * logged value but does not serialize it, and reading it would cost a protocol
 * round trip per argument. A page that wants detail in its log has to put it in
 * the message, and a caller that wants a value has `browser_evaluate`.
 */
export interface ConsoleEntry {
  /** How loud it was, in the browser's own vocabulary, normalized. */
  readonly level: 'debug' | 'info' | 'log' | 'warn' | 'error'
  /** The rendered message. */
  readonly message: string
  /** When the browser recorded it, as an ISO 8601 instant. */
  readonly timestamp: string
  /** Where it came from, with the line when the browser knows one. */
  readonly url?: string
}

/**
 * What the page has said since the current document loaded.
 *
 * `total` and `dropped` are what make the list trustworthy: a page that logs in
 * a loop fills any buffer, and a caller told only the surviving entries would
 * read a truncated history as the whole one.
 */
export interface ConsoleReport {
  /** The entries, oldest first, after the caller's filters. */
  readonly entries: readonly ConsoleEntry[]
  /** How many entries survived this call's filters. */
  readonly matched: number
  /** How many entries the buffer held before this call's filters. */
  readonly total: number
  /** How many entries the buffer dropped because it was full. */
  readonly dropped: number
  /** Address of the page the entries came from. */
  readonly url: string
  /** Title of the page the entries came from. */
  readonly title: string
}

/**
 * One change the page made while an action settled.
 *
 * "The page changed" is not something a model can act on, and under PTC it is
 * not something a program can branch on usefully either: a click that made a
 * toast appear and a click that only re-rendered a spinner both report `dom`.
 * These are the first few facts behind that word, in the words the *page* used —
 * the element's own tag, the role it declares, and a short piece of what it says
 * (Codex's `ElementInfo` splits tag, role, and visible text the same way, and for
 * the same reason: they are three different facts and they disagree often
 * enough to matter).
 *
 * What is deliberately absent is Chrome's *computed* accessible role and name.
 * Reading those for a node that changed means asking the protocol again per
 * change, and the snapshot is where a page's roles and names belong; this says
 * where to look, and `browser_snapshot` says what the element is.
 */
export interface DomChange {
  /** What happened: the element appeared, went away, or says something new. */
  readonly kind: 'added' | 'removed' | 'attribute' | 'text'
  /** The element's tag name, lowercased. */
  readonly tag?: string
  /** The role the element declares in an attribute, when it declares one. */
  readonly role?: string
  /** A short piece of what the element says: its label, its text, or its value. */
  readonly preview?: string
  /** The attribute that changed, for an `attribute` change. */
  readonly attribute?: string
  /** What it said before; absent when there was nothing there before. */
  readonly from?: string
  /** What it says now; absent when it is gone. */
  readonly to?: string
}

/**
 * Whether the text a typing call sent landed in the field it named.
 *
 * A controlled editor — Lexical, Draft.js, a React input that owns its value —
 * accepts the input event and then re-renders the field from its own model, so
 * the characters can be dropped while the call succeeds. Reading the field back
 * is the only evidence of that from this side, and only counts are reported:
 * the field's own text can be a password, a private message, or a whole
 * document, and a tool result is conversation history.
 */
export interface ActionReadback {
  /** How many characters the field held before the write, 0 when it could not be read. */
  readonly beforeLength: number
  /** How many characters it held after the page settled. */
  readonly afterLength: number
  /** Whether the field read back with no text at all. */
  readonly empty: boolean
  /** Whether the field still holds exactly what it held before the write. */
  readonly unchanged: boolean
}

/**
 * What an action did, as a tool result reports it.
 *
 * A tool that returned only its arguments left the model to guess what happened;
 * these are the facts the page can be asked for afterwards — where it ended up,
 * what the element was, and whether anything moved while it settled.
 */
export interface ActionReport {
  /** Address the active page shows after the action. */
  readonly url: string
  /** Title the active page shows after the action. */
  readonly title: string
  /** Which of `url`, `title`, `dom`, and `dialog` changed: the page either moved or it did not. */
  readonly changed: readonly string[]
  /** Mutation records observed while the page settled. */
  readonly mutations: number
  /** Whether the page stopped changing inside the settle budget. */
  readonly settled: boolean
  /** The first few things the page changed, when it changed anything. */
  readonly changes?: readonly DomChange[]
  /** How many further changes were seen and are not itemised here. */
  readonly changesOmitted?: number
  /** The element acted on, when the action named one. */
  readonly element?: ElementRef
  /** Whether an element that had been replaced was found again by role and name. */
  readonly recovered?: boolean
  /**
   * Where the focus is after a call that could move it, when the call named no
   * element to say it with.
   *
   * A bare key press is the shape this exists for: `Shift+Tab` walks the focus
   * somewhere the caller cannot see, and "on whatever the page has focused" told
   * it nothing about where the next `Enter` would land. Read from the tree, so
   * it is named the way a snapshot names an element.
   */
  readonly focused?: ElementRef
  /**
   * What was over the point a click used, when it was not the element itself.
   *
   * A click goes to coordinates, so an open menu's backdrop or a sticky header
   * takes it instead and the page answers that nothing changed; without this a
   * model can only conclude that the element does nothing.
   */
  readonly obstructed?: ElementRef
  /** Dialogs the pages opened during this call, and what was answered. */
  readonly dialogs?: readonly DialogReport[]
  /**
   * The visible labels of the options a selection chose.
   *
   * A native `<select>` is set rather than pressed (see `select`), so this is
   * the page's answer to which of the requested values its options held — the
   * fact a caller needs to know whether the words it asked for were the words
   * the page uses.
   */
  readonly selected?: readonly string[]
  /** The state a checkbox or radio holds once a `check` call is done. */
  readonly checked?: boolean
  /**
   * Whether the page is a document that runs no script of its own.
   *
   * A response carrying `Content-Security-Policy: …; sandbox` without
   * `allow-scripts` — a raw file from GitHub's content host is the case that
   * found this — is rendered and readable, but nothing in it can run: no timer,
   * no event handler, no page script. Reported because it changes what the rest
   * of the result means: "the page did not change" is not evidence about an
   * action there, and `settled` cannot be observed at all.
   */
  readonly staticDocument?: boolean
  /**
   * What the field held after a typing call, when the page could be read back.
   *
   * Absent means the text was empty, nothing was focused, the page would not
   * answer, or the call was not a write — never that the write is known to have
   * landed. `empty` and `unchanged` are the two shapes of "the characters did
   * not reach the field", and both are reported with the advice that usually
   * fixes them.
   */
  readonly readback?: ActionReadback
  /**
   * The mode a call retried with when its first write left the field untouched.
   *
   * Only `paste` today, and only for a typing call that typed characters and was
   * read back unchanged: a controlled editor is the shape this exists for — it
   * takes the characters out of the DOM again, but a paste event is what its own
   * model actually commits. Present only when the retry landed; a retry that
   * changed nothing is an error instead.
   */
  readonly fellBackTo?: 'paste'
}

/** A snapshot plus where in the page it was taken. */
export interface PageSnapshot extends AxSnapshot {
  /** Viewport and scroll position at the time. */
  readonly info: PageInfo
}

/**
 * How one call names the element it acts on.
 *
 * A ref is an answer a snapshot gave about one document, so it is cheap to
 * check and goes stale when the page re-renders or navigates. A locator is the
 * question that answer came from, asked again at the moment of the action, so
 * it survives both — at the price of having to resolve, which is why an
 * ambiguous one refuses rather than picks.
 */
export type ElementTarget = string | Locator

/**
 * How `type` puts its text into the field.
 *
 * `'type'` inserts characters, which is what a plain input wants. `'paste'`
 * offers the text to the page as a paste event, which is what a rich-text
 * editor wants: those keep their own model of the document and only commit
 * whole blocks they parsed themselves. `'set'` writes a form control's `value`
 * through its own prototype setter and dispatches `input`/`change`, which is
 * what a React- or Vue-controlled `<input>`/`<textarea>` needs: those listen for
 * the event but replace the value from their own state, so characters typed
 * into the DOM are dropped while the model never hears about them.
 */
export type TypingMode = 'type' | 'paste' | 'set'

/**
 * What a page ended up showing after an upload the caller asked to watch.
 *
 * The three fields answer the question a caller has after an upload that looked
 * like it worked: did the page replace its temporary `blob:`/`data:` URL with a
 * real one, and does the editor it was pasted into still say "uploading"? They
 * are a summary, not a promise: `settled: false` means the budget ran out with
 * the page still mid-flight, which is a fact worth reporting and not an error.
 */
export interface UploadSettle {
  /** Whether the page turned the upload into something final inside the budget. */
  readonly settled: boolean
  /** The image URLs the page ended with that were not there before, clipped. */
  readonly images?: readonly string[]
  /** The editable region's text after it changed, clipped. */
  readonly textChanged?: string
}

/**
 * What one upload did, in the words the mode it used calls for.
 *
 * The files are the ones the call resolved, with the media type and the size the
 * page will see. `element` is the control that received them, absent in `paste`
 * mode when the caller named no target and the paste went to the focus it found.
 */
export interface UploadReport extends ActionReport {
  /** Which of the three ways the files went in. */
  readonly mode: UploadMode
  /** The files, in the order the caller named them. */
  readonly files: readonly UploadFile[]
  /**
   * What the page showed after the upload, when the call asked to watch it.
   *
   * Deliberately not called `settled`: that word already means "the DOM stopped
   * mutating" on every action report, and this is a different question — whether
   * the page finished turning the upload into a URL.
   */
  readonly settle?: UploadSettle
}

/**
 * The options one upload may set.
 *
 * `target` is required by the two path-based modes — a file input to fill, or a
 * control whose press opens the chooser — and optional for `paste`, where the
 * focus is a legitimate place to send the event.
 */
export interface UploadOptions {
  /** Which way the files go in; `input` when omitted. */
  readonly mode?: UploadMode
  /** The element the call names, when it names one. */
  readonly target?: ElementTarget
  /** How long `chooser` waits for the browser to report a file chooser. */
  readonly timeoutMs?: number
  /** How long to watch the page settle after the upload; `0` watches nothing. */
  readonly settleMs?: number
  /** The directory a relative file path is resolved against. */
  readonly baseDir?: string
  /** How to answer a dialog the upload opens. */
  readonly dialog?: DialogPolicy
}

/** One `DOM.describeNode` result, as far as this plugin reads it. */
interface DomNode {
  readonly backendNodeId?: number
  readonly children?: readonly DomNode[]
}

/**
 * Fields a running browser was launched from; changing one requires a new browser.
 *
 * The port window is deliberately absent. What a browser listens on is the port
 * the allocator handed it, not a configuration value, so moving the window only
 * decides where the *next* browser may listen — a settings tweak that should not
 * close browsers someone is watching. The ports already handed out stay held
 * until their browsers close.
 */
const LAUNCH_FIELDS = [
  'channel', 'executablePath', 'headless', 'userDataDir',
  'viewportWidth', 'viewportHeight', 'startupUrl', 'stealth', 'blockAutoplay',
] as const

/** Whether two configurations would start the same browser. */
export function sameLaunch(left: BrowserConfig, right: BrowserConfig): boolean {
  return LAUNCH_FIELDS.every(field => left[field] === right[field])
    && left.extraArgs.join('\u0000') === right.extraArgs.join('\u0000')
}

/** Whether two configurations encode frames the same way. */
export function sameEncoding(left: BrowserConfig, right: BrowserConfig): boolean {
  return left.quality === right.quality
    && left.maxWidth === right.maxWidth
    && left.maxHeight === right.maxHeight
    && left.everyNthFrame === right.everyNthFrame
}

/**
 * Pause for a moment, for the loops that have to keep asking a page something.
 *
 * There is no timer to clear: the longest anyone waits is one poll interval or
 * the remainder of a budget, and both are bounded by the call's own deadline —
 * a cancelled call stops waiting because the whole call is raced against the
 * caller's signal, not because this is interruptible on its own.
 * @param ms - how long to pause, in milliseconds.
 * @returns a promise that resolves after the pause.
 */
async function sleep(ms: number): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Whether a CDP failure means the element behind a ref is no longer in the DOM.
 *
 * Chrome answers a call about a removed node in a few different ways depending
 * on the call, and each of them is worth one attempt to find the element again;
 * anything else — a page that threw, a browser that went away — is the caller's
 * error and is reported as it is.
 * @param error - what the protocol call rejected with.
 * @returns whether the element itself is gone.
 */
function elementGone(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /no node with given id|node with given id|no node found|could not find node|detached|not attached/iu.test(message)
}

/**
 * Chrome's own words from a protocol failure.
 *
 * A transport wraps every protocol error as `cdpSession.send: Protocol error
 * (DOM.focus): Element is not focusable`, and only the last part is the browser
 * speaking. Quoting the wrapper at a model gives it a sentence about this
 * plugin's plumbing where the page's own reason belongs.
 * @param error - what the protocol call rejected with.
 * @returns the reason, without the transport's framing.
 */
function protocolReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const said = /Protocol error \([^)]*\):\s*([\s\S]+)$/u.exec(message)
  return said?.[1]?.trim() ?? message
}

/**
 * The in-page expression an action settles with.
 *
 * It reports how many mutation records the page produced while the observer was
 * installed, whether the page went quiet inside the budget, and a bounded
 * summary of what actually changed — which is what turns "the click returned"
 * into "the page stopped moving, and this is what appeared".
 *
 * The summary is written here rather than on this side because this is where the
 * changed nodes are: a mutation record hands over live nodes, and a node is gone
 * (or has already been re-rendered again) by the time anything outside the page
 * could ask about it. What it may say about a node is therefore limited to what
 * the DOM itself answers — the tag, a `role` attribute, and a short piece of
 * text — and the result is read as a *page's* description of itself: the
 * snapshot is still the authority on accessible roles and names.
 *
 * Everything in here is written defensively, because a page is arbitrary code:
 * a node that throws when read is skipped rather than allowed to end the
 * summary, and the promise resolves either way.
 * @returns the expression to evaluate in the page.
 */
export function settleProbe(): string {
  return `new Promise((resolve) => {
    const LIMIT = ${String(CHANGE_LIMIT)}
    const TEXT_MAX = ${String(CHANGE_TEXT_MAX)}
    // Elements that draw nothing. A stylesheet or a script landing in the page
    // is not something a reader of the page can see or act on, and CSS-in-JS
    // libraries rewrite one on nearly every render — left in, they would fill
    // the summary with the machinery instead of the page.
    const UNSEEN = ['script', 'style', 'link', 'meta', 'title', 'template', 'noscript', 'base']
    let mutations = 0
    let items = 0
    let quiet = 0
    let cap = 0
    const changes = []
    const seen = new Map()
    const clip = (value) => {
      const one = String(value === undefined || value === null ? '' : value).replace(/\\s+/gu, ' ').trim()
      return one.length > TEXT_MAX ? one.slice(0, TEXT_MAX) + '…' : one
    }
    const attributeOf = (element, name) => {
      try { return element.getAttribute === undefined ? null : element.getAttribute(name) } catch { return null }
    }
    const where = (node, fallback) => {
      const element = node !== null && node.nodeType === 1 ? node : (node !== null && node.parentElement) || fallback
      if (element === null || element === undefined) return {}
      const tag = String(element.tagName === undefined ? '' : element.tagName).toLowerCase()
      const change = tag === '' ? {} : { tag }
      const role = attributeOf(element, 'role')
      if (role) change.role = clip(role)
      return change
    }
    // What one node says for itself. A text node says its own text; an element
    // says the label the page gave it, then what it holds — and a container is
    // never asked on another node's behalf, because the container's whole text is
    // not what the change said.
    const saidBy = (node) => {
      let says = ''
      if (node !== null && node.nodeType === 1) {
        says = attributeOf(node, 'aria-label') || attributeOf(node, 'placeholder')
          || (node.textContent === undefined || node.textContent === null ? '' : node.textContent)
          || (node.value === undefined || node.value === null ? '' : node.value)
      } else if (node !== null && node.nodeType === 3 && node.data !== undefined) {
        says = node.data
      }
      const preview = clip(says)
      return preview === '' ? {} : { preview }
    }
    const unseen = (change) => UNSEEN.indexOf(change.tag === undefined ? '' : change.tag) !== -1
    const once = (node, key) => {
      let keys = seen.get(node)
      if (keys === undefined) { keys = new Set(); seen.set(node, keys) }
      if (keys.has(key)) return false
      keys.add(key)
      return true
    }
    const note = (kind, node, fallback, rest) => {
      const change = { kind, ...where(node, fallback), ...rest }
      if (unseen(change)) return
      items += 1
      if (changes.length < LIMIT) changes.push(change)
    }
    const finish = (settled) => {
      observer.disconnect()
      clearTimeout(quiet)
      clearTimeout(cap)
      resolve({ mutations, settled, changes, omitted: items - changes.length })
    }
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        mutations += 1
        try {
          if (record.type === 'attributes') {
            const name = record.attributeName
            if (name && once(record.target, 'a:' + name)) {
              const now = attributeOf(record.target, name)
              note('attribute', record.target, undefined, {
                ...saidBy(record.target),
                attribute: name,
                ...record.oldValue === null || record.oldValue === undefined ? {} : { from: clip(record.oldValue) },
                ...now === null || now === undefined ? {} : { to: clip(now) },
              })
            }
          } else if (record.type === 'characterData') {
            if (once(record.target, 't')) {
              const now = record.target.data
              note('text', record.target, undefined, {
                ...record.oldValue === null || record.oldValue === undefined ? {} : { from: clip(record.oldValue) },
                ...now === null || now === undefined ? {} : { to: clip(now) },
              })
            }
          } else {
            // A record that only added or only removed children leaves the other
            // list out, and a page is free to hand over anything else besides.
            const added = record.addedNodes || []
            const removed = record.removedNodes || []
            // One text node replaced by another under the same parent is how the
            // browser reports an assignment to textContent, which is how most
            // pages rewrite a run of text. Read literally it is a node going and a
            // node arriving, and a page that changed "24.1k" to "24.2k" would
            // spend two of the few reported changes saying so twice.
            if (added.length === 1 && removed.length === 1
              && added[0].nodeType === 3 && removed[0].nodeType === 3) {
              if (once(record.target, 'text')) {
                note('text', record.target, undefined, {
                  from: clip(removed[0].data),
                  to: clip(added[0].data),
                })
              }
            } else {
              // A removed node has no parent left to be described by, so the
              // element that lost it is what the change is reported against —
              // and what it said is the node's own text, not the container's.
              for (const node of removed) {
                if (once(node, 'removed')) note('removed', node, record.target, saidBy(node))
              }
              for (const node of added) {
                if (once(node, 'added')) note('added', node, record.target, saidBy(node))
              }
            }
          }
        } catch {
          // A node this cannot read is not a reason to stop watching the page.
        }
      }
      clearTimeout(quiet)
      quiet = setTimeout(() => { finish(true) }, ${String(SETTLE_QUIET_MS)})
    })
    observer.observe(globalThis.document.documentElement ?? globalThis.document, {
      subtree: true, childList: true, attributes: true, characterData: true,
      attributeOldValue: true, characterDataOldValue: true,
    })
    quiet = setTimeout(() => { finish(true) }, ${String(SETTLE_QUIET_MS)})
    cap = setTimeout(() => { finish(false) }, ${String(SETTLE_MAX_MS)})
  })`
}

/**
 * One change a page reported, as far as a result may carry it.
 *
 * The record arrives from the page, so this is a boundary and not a cast: a
 * field of the wrong type is dropped rather than passed on, an entry with a kind
 * this result does not declare is dropped with it, and anything said at greater
 * length than a result may be is cut at the same bound the page was given.
 * @param entry - one entry of the record a settle probe resolved with.
 * @returns the change, or `undefined` when the page did not describe one.
 */
function readChange(entry: unknown): DomChange | undefined {
  if (typeof entry !== 'object' || entry === null) return undefined
  const reported = entry as Record<string, unknown>
  const kind = reported['kind']
  if (kind !== 'added' && kind !== 'removed' && kind !== 'attribute' && kind !== 'text') return undefined
  /** One field, when the page said it as a string worth printing. */
  const said = (field: string): string | undefined => {
    const value = reported[field]
    if (typeof value !== 'string') return undefined
    // An empty string is dropped from every field except the two that compare
    // before and after: a boolean attribute is spelled `disabled=""`, so "the
    // attribute was there and empty" is a real value and the only thing that
    // tells an addition from a removal. Measured 2026-09-29 on a real button:
    // without this, `disabled` being added and being removed both printed as
    // `(none) → (none)`.
    if (value === '' && field !== 'from' && field !== 'to') return undefined
    return value.length > CHANGE_TEXT_MAX ? `${value.slice(0, CHANGE_TEXT_MAX)}…` : value
  }
  const fields = Object.fromEntries(
    (['tag', 'role', 'preview', 'attribute', 'from', 'to'] as const)
      .map(field => [field, said(field)] as const)
      .filter(([, value]) => value !== undefined),
  ) as Pick<DomChange, 'tag' | 'role' | 'preview' | 'attribute' | 'from' | 'to'>
  return { kind, ...fields }
}

/**
 * Where a thing the browser reported came from.
 *
 * A line only when the protocol gave one: the same field carries a resource URL
 * for a failed request, where a line number would be invented.
 * @param url - the source the protocol named.
 * @param line - the zero-based line, when the protocol named one.
 * @returns the source with its line, or `undefined` when there is no source.
 */
function whereFrom(url: unknown, line: unknown): string | undefined {
  if (typeof url !== 'string' || url === '') return undefined
  return typeof line === 'number' && Number.isFinite(line) && line >= 0
    ? `${url}:${String(Math.floor(line) + 1)}`
    : url
}

/**
 * When the browser recorded something.
 *
 * The timestamp is the browser's, not this process's, so the two differ when the
 * renderer is on another machine; the protocol's own instant is the one that
 * orders correctly against the events around it.
 * @param timestamp - the protocol's timestamp in milliseconds since the epoch.
 * @returns an ISO 8601 instant.
 */
function instantOf(timestamp: unknown): string {
  const ms = typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : Date.now()
  return new Date(ms).toISOString()
}

/**
 * One page argument as the browser rendered it.
 *
 * `value` is what a primitive logged as; `description` is all an object gets,
 * and it names the shape rather than the contents ("Object", "Array(3)",
 * "div#app"); `unserializableValue` is `NaN`, `Infinity`, or `-0`, which no JSON
 * form can carry. The object *preview* the protocol attaches is used when it is
 * there, which is what turns a logged `{a: 1}` into something worth reading.
 * @param arg - one `Runtime.RemoteObject` from a console call.
 * @returns the argument as text.
 */
function argumentText(arg: unknown): string {
  if (arg === null || typeof arg !== 'object') return String(arg)
  const remote = arg as {
    value?: unknown
    unserializableValue?: unknown
    description?: unknown
    type?: unknown
    preview?: unknown
  }
  if (remote.value !== undefined) {
    return typeof remote.value === 'string' ? remote.value : JSON.stringify(remote.value) ?? String(remote.value)
  }
  if (typeof remote.unserializableValue === 'string') return remote.unserializableValue
  const preview = previewText(remote.preview)
  if (preview !== undefined) return preview
  if (typeof remote.description === 'string') return remote.description
  return typeof remote.type === 'string' ? remote.type : '?'
}

/**
 * A logged object as far as the protocol's preview describes it.
 * @param preview - one `Runtime.ObjectPreview`, when the protocol sent one.
 * @returns the object in braces, or `undefined` when there is nothing to read.
 */
function previewText(preview: unknown): string | undefined {
  if (preview === null || typeof preview !== 'object') return undefined
  const record = preview as { description?: unknown; overflow?: unknown; properties?: unknown }
  if (!Array.isArray(record.properties)) return undefined
  const shown = record.properties.slice(0, 5)
  const parts = shown.map((property) => {
    const item = property as { name?: unknown; type?: unknown; value?: unknown }
    const name = typeof item.name === 'string' ? item.name : '?'
    if (item.type === 'string' && typeof item.value === 'string') return `${name}: ${JSON.stringify(item.value)}`
    if (item.value !== undefined) return `${name}: ${String(item.value)}`
    return `${name}: ${typeof item.type === 'string' ? item.type : '?'}`
  })
  if (record.overflow === true || record.properties.length > shown.length) parts.push('…')
  // "Object {…}" says the same thing twice; every other description names a shape
  // the braces cannot (`Array(3)`, `div#app`, `Map(2)`).
  const said = typeof record.description === 'string' && record.description !== 'Object'
    ? `${record.description} `
    : ''
  return `${said}{${parts.join(', ')}}`
}

/**
 * The level a console call's own kind maps to.
 *
 * The protocol says `warning` where the console says `warn`, and it has kinds
 * this plugin does not have levels for (`dir`, `table`, `count`); those are
 * ordinary output and read as `log`.
 * @param kind - the protocol's `type`.
 * @returns the normalized level.
 */
function consoleLevelOf(kind: unknown): ConsoleEntry['level'] {
  if (kind === 'debug') return 'debug'
  if (kind === 'info') return 'info'
  if (kind === 'warning' || kind === 'warn') return 'warn'
  if (kind === 'error' || kind === 'assert') return 'error'
  return 'log'
}

/** Clip one message to the length a console result may carry. */
function clipped(message: string): string {
  return message.length > CONSOLE_TEXT_MAX ? `${message.slice(0, CONSOLE_TEXT_MAX)}…` : message
}

/**
 * Read one `Runtime.consoleAPICalled` event.
 * @param event - the event payload.
 * @returns the entry, or `undefined` when the event carries nothing readable.
 */
function readConsoleCall(event: unknown): ConsoleEntry | undefined {
  if (event === null || typeof event !== 'object') return undefined
  const record = event as { type?: unknown; args?: unknown; timestamp?: unknown; stackTrace?: unknown }
  const args = Array.isArray(record.args) ? record.args : []
  const message = clipped(args.map(argumentText).join(' '))
  if (message === '') return undefined
  const frames = (record.stackTrace as { callFrames?: unknown } | undefined)?.callFrames
  const frame = Array.isArray(frames) ? frames[0] as { url?: unknown; lineNumber?: unknown } | undefined : undefined
  const url = whereFrom(frame?.url, frame?.lineNumber)
  return {
    level: consoleLevelOf(record.type),
    message,
    timestamp: instantOf(record.timestamp),
    ...url === undefined ? {} : { url },
  }
}

/**
 * Read one `Runtime.exceptionThrown` event.
 * @param event - the event payload.
 * @returns the entry, or `undefined` when the event carries nothing readable.
 */
function readExceptionThrown(event: unknown): ConsoleEntry | undefined {
  if (event === null || typeof event !== 'object') return undefined
  const record = event as { timestamp?: unknown; exceptionDetails?: unknown }
  const details = record.exceptionDetails as {
    text?: unknown
    url?: unknown
    lineNumber?: unknown
    exception?: { description?: unknown }
  } | undefined
  if (details === null || typeof details !== 'object') return undefined
  const described = details.exception?.description
  const message = typeof described === 'string' && described !== ''
    ? described
    : typeof details.text === 'string' ? details.text : 'an uncaught error'
  const url = whereFrom(details.url, details.lineNumber)
  return {
    level: 'error',
    message: clipped(message),
    timestamp: instantOf(record.timestamp),
    ...url === undefined ? {} : { url },
  }
}

/**
 * Read one `Log.entryAdded` event: what the browser itself reported, which is
 * where a failed request or a blocked resource shows up.
 * @param event - the event payload.
 * @returns the entry, or `undefined` when the event carries nothing readable.
 */
function readLogEntry(event: unknown): ConsoleEntry | undefined {
  if (event === null || typeof event !== 'object') return undefined
  const entry = (event as { entry?: unknown }).entry as {
    level?: unknown
    text?: unknown
    timestamp?: unknown
    url?: unknown
    lineNumber?: unknown
  } | undefined
  if (entry === null || typeof entry !== 'object') return undefined
  if (typeof entry.text !== 'string' || entry.text === '') return undefined
  const url = whereFrom(entry.url, entry.lineNumber)
  return {
    // The browser log has one level this plugin has no word for: `verbose` is
    // everything the network layer says when nothing is wrong.
    level: entry.level === 'verbose' ? 'debug' : consoleLevelOf(entry.level),
    message: clipped(entry.text),
    timestamp: instantOf(entry.timestamp),
    ...url === undefined ? {} : { url },
  }
}

/**
 * Where a press on a ref's element would land, as the page itself reports it.
 *
 * `moved` says the box was still changing while the page's next two frames were
 * waited for; the coordinates are from the later reading either way. `outside`
 * says the page put the point outside the viewport a press can be dispatched in,
 * which is a refusal rather than a press at nothing.
 */
interface PressPoint {
  /** X in the pixels input is dispatched in, in the top frame. */
  readonly x: number
  /** Y in the pixels input is dispatched in, in the top frame. */
  readonly y: number
  /** Whether the box moved while the next two frames were awaited. */
  readonly moved: boolean
  /** Whether the point is outside the outermost viewport this plugin can see. */
  readonly outside: boolean
  /** Whether the page says the element cannot take a press at all. */
  readonly disabled: boolean
  /** What the page says is at the point, when it is not the element. */
  readonly over?: ElementRef
}

/**
 * The in-page question "would the page take a press on this element".
 *
 * One string because two callers ask it: a press, before it is dispatched, and a
 * wait that was asked for an element that can actually be acted on. The
 * `:disabled` pseudo-class is the question rather than the `disabled` property,
 * because the pseudo-class is what a disabled fieldset, optgroup, or datalist
 * propagates through, and the walk up is what catches an element inside a
 * disabled control — a press on the span inside a disabled button reaches
 * nothing. It is a snippet rather than a whole probe so the two cannot drift.
 */
const REFUSES_A_PRESS_JS = `const refuses = (node) => {
      let current = node
      for (let hop = 0; current !== null && hop < 32; hop += 1) {
        try {
          if (typeof current.matches === 'function' && current.matches(':disabled')) return true
        } catch {
          // A node this cannot be asked about is not disabled by that fact.
        }
        if (current.getAttribute !== undefined && current.getAttribute('aria-disabled') === 'true') return true
        current = current.parentElement
      }
      return false
    }`

/**
 * The in-page question a wait asks about the element it matched.
 *
 * The same question a press asks, so a wait for "an element I can act on" cannot
 * disagree with the press that follows it.
 * @returns the function to call on the element a condition matched.
 */
function enabledProbe(): string {
  return `function () {
    ${REFUSES_A_PRESS_JS}
    return { dis: refuses(this.nodeType === 1 ? this : this.parentElement) }
  }`
}

/**
 * The page's own verdict on whether an element can take a press.
 *
 * A page that says nothing usable does not block a wait: this is a question the
 * page answers, not a requirement it has to satisfy, and the same shape of
 * answer — a node CDP has already replaced — leaves the element counting as one
 * the caller can act on rather than as a refusal invented here.
 * @param cdp - session attached to the active page.
 * @param backendNodeId - the element to ask about.
 * @returns whether the page says the element is disabled.
 */
async function refusesPress(cdp: CDPSession, backendNodeId: number): Promise<boolean> {
  const resolved = await cdp.send('DOM.resolveNode', { backendNodeId })
    .catch(() => undefined) as { object?: { objectId?: string } } | undefined
  const objectId = resolved?.object?.objectId
  if (objectId === undefined) return false
  const answer = await cdp.send('Runtime.callFunctionOn', {
    objectId,
    functionDeclaration: enabledProbe(),
    returnByValue: true,
  }).catch(() => undefined) as { result?: { value?: unknown } } | undefined
  const value = answer?.result?.value
  if (typeof value !== 'object' || value === null) return false
  return (value as Record<string, unknown>)['dis'] === true
}

/**
 * The in-page question "what does this document say it is".
 *
 * Asked of the document rather than read through the protocol's convenience,
 * because the convenience invents an answer when the page cannot give one:
 * measured 2026-09-29, a form POST that answers with the same page made
 * `page.title()` return `Loading <url>` — its own placeholder for "the
 * evaluation could not run" — and the report printed a title the page never
 * had. Waiting for the document to be readable is the wait the old read
 * skipped, and `performance.timeOrigin` comes back with it, so a comparison can
 * tell a replaced document from a twice-read one.
 * @returns the function to evaluate in the page.
 */
function documentProbe(): string {
  return `async function () {
    if (document.readyState === 'loading') {
      await new Promise((done) => document.addEventListener('DOMContentLoaded', done, { once: true }))
    }
    return { url: location.href, title: document.title, origin: performance.timeOrigin }
  }`
}

/** The page-side slot a selector's matches wait in, one call at a time. */
const MATCH_SLOT = '__dshMatches'

/**
 * The page-side slot a press leaves the element that would intercept it in.
 *
 * A role and a name describe the obstruction; a handle to the element is what
 * lets the host mint a ref the caller can act on. Every obstructed press writes
 * this slot before answering, so it can never be read as a fact from an earlier
 * action.
 */
const INTERCEPTED_SLOT = '__dshIntercepted'

/**
 * The in-page question "what does this selector match, everywhere on the page".
 *
 * The DOM agent's own query selector is asked first, inside the probe, because
 * a selector the page cannot parse is a question that was never asked — and
 * reporting that as "no element matches" would send the caller looking for
 * another element instead of at its own typo. The walk then goes where the
 * agent's traversal cannot follow: an open shadow root through its host, and a
 * frame through its content document, same-origin only, which is the same
 * scope the accessibility tree splices. Measured 2026-09-29 on the browser
 * this plugin runs: the agent's query selector and `DOM.performSearch` both
 * answered zero for `#shadow-host .box` and `iframe[name=iframe1] button`,
 * although both elements exist.
 *
 * A selector with `>>>` in it is a path rather than one question: the first
 * segment is matched the way any selector is, and each later segment is matched
 * inside what the previous one found — its shadow tree and its light subtree
 * alike. CSS has no way to say "inside the shadow tree of the thing before", so
 * a descendant selector crossing a boundary (`shreddit-composer textarea`) asks
 * `matches()` a question it answers "no" to; `shreddit-composer >>> textarea`
 * says the two steps separately. Every segment is validated by the page, so a
 * typo in the last one is still reported as a bad selector.
 *
 * The matches are left in the page's slot and counted, rather than returned,
 * because a value that crosses the protocol boundary as a handle is what the
 * per-match node id needs.
 * @param selector - what the caller wrote.
 * @param slot - the page-side slot to leave the matches in.
 * @returns the expression to evaluate in the page.
 */
export function selectorProbe(selector: string, slot: string): string {
  return `(() => {
    const selector = ${JSON.stringify(selector)}
    const segments = selector.includes('>>>')
      ? selector.split('>>>').map((part) => part.trim())
      : [selector]
    for (const segment of segments) {
      if (segment === '') {
        throw new SyntaxError('a ">>>" in a selector needs a selector on each side of it')
      }
      document.createDocumentFragment().querySelector(segment)
    }
    const found = []
    const walk = (parent, segment, out) => {
      for (const element of parent.children) {
        try {
          if (element.matches(segment)) out.push(element)
        } catch {
          // A node this cannot ask is not a match by that fact.
        }
        if (element.shadowRoot !== null) walk(element.shadowRoot, segment, out)
        walk(element, segment, out)
      }
    }
    const visit = (document, hops, segment, out) => {
      if (hops > 8) return
      walk(document, segment, out)
      for (const frame of document.querySelectorAll('iframe, frame')) {
        const inner = frame.contentDocument
        if (inner !== null) visit(inner, hops + 1, segment, out)
      }
    }
    visit(globalThis.document, 0, segments[0], found)
    for (let index = 1; index < segments.length; index += 1) {
      const hosts = found.slice()
      found.length = 0
      for (const host of hosts) {
        // Both halves of "inside this host": what the element draws for itself
        // and what it renders as children. The shadow tree is the half a
        // descendant selector cannot reach, which is the reason this exists.
        visit(host, 0, segments[index], found)
        if (host.shadowRoot !== null) visit(host.shadowRoot, 0, segments[index], found)
      }
    }
    globalThis.${slot} = found
    return found.length
  })()`
}

/** How many child frames one snapshot splices in, counting nested ones. */
const FRAME_TREES_MAX = 12

/**
 * The frame tree as `Page.getFrameTree` answers it: a frame and its children.
 *
 * The identifier is `id`. It is not `frameId`: measured 2026-09-29 against a
 * live Chrome, the keys of a `Page.Frame` are `["id","loaderId","url",…]` and
 * `frame.frameId` is `undefined`, so reading the wrong name silently returned
 * no frames at all and every page's iframe content stayed out of the snapshot.
 */
interface FrameTreePayload {
  readonly frame?: { readonly id?: string }
  readonly childFrames?: readonly FrameTreePayload[]
}

/**
 * The frame ids of every child frame in the tree, parents before children.
 *
 * The order matters: a nested frame's owner lives inside its parent frame's
 * content, so the parent has to be spliced in before the child can find where
 * it hangs.
 * @param tree - the payload `Page.getFrameTree` answered with.
 * @returns the child frame ids, deepest last.
 */
function childFrameIds(tree: FrameTreePayload | undefined): string[] {
  const ids: string[] = []
  const walk = (node: FrameTreePayload | undefined): void => {
    if (node === undefined) return
    for (const child of node.childFrames ?? []) {
      const id = child.frame?.id
      if (id !== undefined) ids.push(id)
      walk(child)
    }
  }
  walk(tree)
  return ids
}

/**
 * The in-page question a press asks about itself.
 *
 * The page is the authority on both halves: `getBoundingClientRect` is already
 * in the pixels input is dispatched in, and `elementFromPoint` is the same
 * question a real press asks. A shadow host is followed into its own tree so it
 * cannot be mistaken for something lying over the target, a `StaticText` ref is
 * answered by the element around it, and the box is read twice so an element
 * that is still moving is not pressed where it used to be.
 * @returns the function to call on the element a click is about to press.
 */
function pressProbe(): string {
  return `async function () {
    const element = this.nodeType === 1 ? this : this.parentElement
    if (element === null || typeof element.getBoundingClientRect !== 'function') return { ok: false }
    const box = () => element.getBoundingClientRect()
    const view = element.ownerDocument.defaultView
    const first = box()
    await new Promise((done) => {
      let waited = false
      const finish = () => { if (!waited) { waited = true; done() } }
      if (view !== null && typeof view.requestAnimationFrame === 'function') {
        view.requestAnimationFrame(() => view.requestAnimationFrame(finish))
      }
      // A page that never paints — a background tab — must not hold the press up.
      if (view !== null && typeof view.setTimeout === 'function') view.setTimeout(finish, 50)
    })
    const settled = box()
    const moved = Math.abs(settled.left - first.left) > 1 || Math.abs(settled.top - first.top) > 1
    if (settled.width === 0 && settled.height === 0) return { ok: false }
    const localX = settled.left + settled.width / 2
    const localY = settled.top + settled.height / 2
    // A press is dispatched in the top frame's pixels, so the point walks out of
    // every frame this element sits in.
    let x = localX
    let y = localY
    let outer = view
    let frame = view === null ? null : view.frameElement
    for (let hop = 0; frame !== null && hop < 32; hop += 1) {
      const frameBox = frame.getBoundingClientRect()
      x += frameBox.left
      y += frameBox.top
      const parent = frame.ownerDocument.defaultView
      outer = parent
      frame = parent === null ? null : parent.frameElement
    }
    const inView = outer !== null && x >= 0 && y >= 0 && x < outer.innerWidth && y < outer.innerHeight
    ${REFUSES_A_PRESS_JS}
    const disabled = refuses(element)
    if (!inView) return { ok: true, x, y, moved, inView, dis: disabled, mine: false, over: null }
    // What the page says is at the point, and whether that is the element or
    // something inside it: a press on either one reaches the element.
    const within = (node) => {
      let current = node
      for (let hop = 0; current !== null && hop < 64; hop += 1) {
        if (current === element) return true
        const parent = current.parentNode
        const root = typeof current.getRootNode === 'function' ? current.getRootNode() : null
        current = parent !== null ? parent : (root !== null && root.host !== undefined ? root.host : null)
      }
      return false
    }
    let top = element.ownerDocument.elementFromPoint(localX, localY)
    while (top !== null && top.shadowRoot !== null) {
      const inner = top.shadowRoot.elementFromPoint(localX, localY)
      if (inner === null || inner === top) break
      top = inner
    }
    const mine = top !== null && (top === element || element.contains(top) || within(top))
    if (mine || top === null) return { ok: true, x, y, moved, inView, dis: disabled, mine, over: null }
    const name = top.getAttribute('aria-label') ?? top.textContent ?? ''
    // The element that would take the press is left where the host can find it
    // again: a role and a name are enough to describe it, but the next call
    // needs a handle to act on it, and a ref is that handle. The slot is
    // overwritten by every obstructed press, so a stale one is never read.
    globalThis.${INTERCEPTED_SLOT} = top
    return {
      ok: true, x, y, moved, inView, dis: disabled, mine,
      over: {
        role: top.getAttribute('role') ?? top.tagName.toLowerCase(),
        name: String(name).replace(/\\s+/g, ' ').trim().slice(0, 80),
      },
    }
  }`
}

/**
 * Read what a page answered about a press.
 *
 * The answer is another program's output, so every field is checked before it is
 * believed; `'boxless'` is the page saying the element has no box at all, and
 * `undefined` is the page saying nothing this code can use.
 * @param value - the value `Runtime.callFunctionOn` returned.
 * @returns the point, `'boxless'`, or `undefined` when there was no usable answer.
 */
function readPress(value: unknown): PressPoint | 'boxless' | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const said = value as Record<string, unknown>
  if (said['ok'] === false) return 'boxless'
  if (said['ok'] !== true) return undefined
  const x = said['x']
  const y = said['y']
  if (typeof x !== 'number' || typeof y !== 'number') return undefined
  const over = said['over']
  const described = typeof over === 'object' && over !== null ? over as Record<string, unknown> : undefined
  const role = described?.['role']
  const name = described?.['name']
  return {
    x,
    y,
    moved: said['moved'] === true,
    outside: said['inView'] === false,
    disabled: said['dis'] === true,
    ...typeof role === 'string'
      ? { over: { role, name: typeof name === 'string' ? name : '' } }
      : {},
  }
}

/**
 * The in-page question "where is this element's centre".
 *
 * The page is asked rather than the protocol, for the reason a press asks the
 * same way: `getBoundingClientRect` answers in the viewport pixels input is
 * dispatched in, so the answer needs no translation into a coordinate space of
 * its own. Read only when a pane is listening, and never a requirement: an
 * element that will not answer leaves the action exactly as it was.
 */
const CENTRE_PROBE = `function () {
  if (this.getBoundingClientRect === undefined) return null
  const box = this.getBoundingClientRect()
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 }
}`

/**
 * Read what a page answered about an element's centre.
 * @param value - the value `Runtime.callFunctionOn` returned.
 * @returns the point in CSS pixels, or `undefined` when there was no usable answer.
 */
function readCentre(value: unknown): { readonly x: number; readonly y: number } | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const said = value as Record<string, unknown>
  const x = said['x']
  const y = said['y']
  if (typeof x !== 'number' || typeof y !== 'number') return undefined
  if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined
  return { x, y }
}

/**
 * One coordinate as a fraction of the viewport.
 *
 * A press the page places a pixel outside its own viewport — a rounded edge, an
 * element half off the frame — normalises out of range, and the pane's edge is
 * where such a marker belongs rather than outside the picture.
 * @param value - the pixel position.
 * @param span - the viewport's size on that axis.
 * @returns the fraction, clamped to `0..1`.
 */
function fractionOfPixel(value: number, span: number): number {
  if (!(span > 0)) return 0
  return Math.min(1, Math.max(0, value / span))
}

/**
 * An element as an error names it.
 *
 * A nameless element is named by its role alone rather than as `svg ""`: the
 * quoted empty string reads as a bug in the message and tells the caller
 * nothing, and the role is the only fact there is to go on.
 * @param element - the role and name of an element.
 * @returns the role, followed by the quoted name when it has one.
 */
function elementName(element: { readonly role: string; readonly name: string }): string {
  return element.name === '' ? element.role : `${element.role} ${JSON.stringify(element.name)}`
}

/**
 * The error a ref gets when its element has no box to press.
 * @param target - the element the ref names.
 * @returns the error to throw.
 */
function boxlessError(target: { readonly role: string; readonly name: string }): Error {
  return new Error(`dsh-browser: ${elementName(target)} has no visible box in the page; take a new snapshot and try again`)
}

/**
 * Whether a refusal means the element is not drawn at all.
 *
 * One refusal says that — the boxless one above — and it is the moment the DOM
 * can explain why (see `explainedRefusal`). Classified by its words, the way
 * `elementGone` classifies Chrome's: the sentence is this plugin's own, written
 * two functions up, so the pattern and the message are one fact.
 * @param error - what an action rejected with.
 * @returns whether the element had nothing to act on.
 */
function notDrawn(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /has no visible box in the page/u.test(message)
}

/**
 * What the page says about typing into the element a ref names.
 *
 * `accepts` is the answer; `why` is the page's own reason when it is no.
 */
interface TypedAnswer {
  /** Whether the focused control will take the text. */
  readonly accepts: boolean
  /** Why it will not, when it will not. */
  readonly why?: string
}

/**
 * The in-page helper that finds the element a person is actually typing into.
 *
 * `document.activeElement` stops at a boundary the editor sits behind: focus
 * inside an open shadow root makes it answer the host (`shreddit-composer`,
 * `bili-comments`, `faceplate-textarea-input`), and focus inside a frame makes
 * it answer the `<iframe>`. A question about the focused control — can it hold
 * text, is it a rich-text editor, what should a paste be dispatched on, what
 * should be selected — is about the element the caret is in, so the walk
 * descends through `shadowRoot.activeElement` and a same-origin
 * `contentDocument.activeElement` until it stops finding something new. A closed
 * shadow root cannot be entered, and its host is then the honest answer.
 *
 * Emitted as source because each probe is a string that runs in the page. The
 * hop cap is the cycle guard, since a page can nest these arbitrarily.
 */
const DEEP_ACTIVE_JS = `const deepActive = (start) => {
  if (start === null || start === undefined) return null
  let element = start
  for (let hop = 0; hop < 16; hop += 1) {
    let inner = null
    if (element.shadowRoot !== null && element.shadowRoot !== undefined) {
      inner = element.shadowRoot.activeElement
    } else if (String(element.tagName).toUpperCase() === 'IFRAME' || String(element.tagName).toUpperCase() === 'FRAME') {
      const innerDocument = element.contentDocument
      if (innerDocument !== null && innerDocument !== undefined) inner = innerDocument.activeElement
    }
    if (inner === null || inner === undefined || inner === element) break
    element = inner
  }
  return element
}`

/**
 * The in-page question asked after a focus and before any text.
 *
 * `DOM.focus` succeeding is not the same as the characters landing in the
 * element: measured 2026-09-24 in real Chrome, `Input.insertText` into a
 * read-only input inserted nothing while the report still said the text had been
 * typed. Only the page knows whether the control it focused can hold text, so it
 * is asked — and asked about what really has the focus, because a focus that
 * landed somewhere else is the other way text goes missing.
 *
 * That focus is not what `document.activeElement` names once a shadow boundary is
 * involved: the document answers the host, so a field inside an open shadow root
 * would be refused as "the page did not focus it" (see `DEEP_ACTIVE_JS`), and a
 * host whose own shadow tree received the focus — `delegatesFocus`, or a wrapper
 * like `faceplate-textarea-input` around a `<textarea>` — would be inspected as
 * the wrapper instead of the control. So the focus is resolved deeply, and
 * "inside" is the composed tree rather than the light one: `parentNode` up to a
 * shadow root, then its `host`.
 * @returns the function to call on the element a type is about to write into.
 */
export function typedProbe(): string {
  return `function () {
    ${DEEP_ACTIVE_JS}
    /**
     * Whether one node is the other, or sits inside it across shadow boundaries.
     * @returns whether the composed tree puts \`inner\` at or under \`outer\`.
     */
    const composedContains = (outer, inner) => {
      let current = inner
      for (let hop = 0; current !== null && current !== undefined && hop < 64; hop += 1) {
        if (current === outer) return true
        const parent = current.parentNode
        if (parent !== null && parent !== undefined) {
          current = parent
          continue
        }
        const root = typeof current.getRootNode === 'function' ? current.getRootNode() : null
        current = root !== null && root !== undefined && root.host !== undefined ? root.host : null
      }
      return false
    }
    const element = this.nodeType === 1 ? this : this.parentElement
    if (element === null) return { accepts: false, why: 'it is not an element' }
    // The page's own \`activeElement\` stops at the boundary too, so the walk
    // descends from it rather than trusting what the document answered.
    const active = deepActive(element.ownerDocument.activeElement)
    const focused = active !== null && composedContains(element, active)
    // What would take the text is the control the page focused; when the focus
    // never landed, the element itself is all there is to ask, and its own state
    // is why the focus was refused — a disabled control rejects the focus before
    // any question about typing can be answered.
    const target = focused ? active : element
    if (target.disabled === true) return { accepts: false, why: 'it is disabled' }
    if (target.readOnly === true) return { accepts: false, why: 'it is read-only' }
    const tag = String(target.tagName === undefined ? '' : target.tagName).toLowerCase()
    const type = String(target.type === undefined ? '' : target.type).toLowerCase()
    const textless = ['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit']
    const takes = tag === 'textarea'
      || (tag === 'input' && textless.indexOf(type) === -1)
      || target.isContentEditable === true
    if (!takes) return { accepts: false, why: 'it takes no typed text' }
    if (!focused) return { accepts: false, why: 'the page did not focus it' }
    return { accepts: true }
  }`
}

/**
 * Read what a page answered about typing.
 * @param value - the value `Runtime.callFunctionOn` returned.
 * @returns the answer, or `undefined` when the page said nothing this code can use.
 */
function readTyped(value: unknown): TypedAnswer | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const said = value as Record<string, unknown>
  if (said['accepts'] === true) return { accepts: true }
  if (said['accepts'] !== false) return undefined
  const why = said['why']
  return { accepts: false, why: typeof why === 'string' ? why : 'the page would not take it' }
}

/**
 * The error a ref gets when the page says the text would not land in it.
 * @param target - the element the ref names.
 * @param why - the page's reason.
 * @returns the error to throw.
 */
function untypableError(target: { readonly role: string; readonly name: string }, why: string): Error {
  return new Error(
    `dsh-browser: ${elementName(target)} would not take the text because ${why}; nothing was typed, `
    + 'so take a new snapshot and check the element',
  )
}

/** How much of a field's text one readback keeps, for comparing two reads. */
const READBACK_SAMPLE = 4096

/** What one read of the focused field said it holds. */
export interface FieldReadback {
  /** How many characters the field holds. */
  readonly length: number
  /** The first {@link READBACK_SAMPLE} characters, which is what two reads are compared by. */
  readonly sample: string
}

/**
 * The in-page question "what does the field the caret is in hold right now".
 *
 * A controlled editor accepts the input event and then re-renders the field
 * from its own model, so the characters can be dropped while the call returns
 * as a success — measured 2026-12-09 on real community sites, where the only
 * way to notice was a screenshot. Reading the field back is the evidence, and
 * it has to be read where the caret is: an editor behind an open shadow root or
 * a same-origin frame is not what `document.activeElement` names (see
 * `DEEP_ACTIVE_JS`), and reading the host would read nothing.
 *
 * A control with a value reports the value — an `<input>` or a `<textarea>` —
 * and everything else reports the text a person sees. Only a length and a
 * bounded sample leave the page: the field's own words can be a password, a
 * private message, or a whole document, and a tool result is conversation
 * history.
 * @returns the expression to evaluate in the page; it answers `null` with nothing focused.
 */
export function readbackProbe(): string {
  return `(() => {
    ${DEEP_ACTIVE_JS}
    const element = deepActive(globalThis.document.activeElement)
    if (element === null) return null
    const text = typeof element.value === 'string'
      ? element.value
      : element.innerText ?? element.textContent ?? ''
    return { length: text.length, sample: text.slice(0, ${READBACK_SAMPLE}) }
  })()`
}

/**
 * Read what a page answered about the field it holds.
 * @param value - the value `Runtime.evaluate` returned.
 * @returns the read, `null` for "nothing is focused", or `undefined` when the
 * page said nothing this code can use.
 */
function readReadback(value: unknown): FieldReadback | null | undefined {
  if (value === null) return null
  if (typeof value !== 'object') return undefined
  const said = value as Record<string, unknown>
  const length = said['length']
  const sample = said['sample']
  if (typeof length !== 'number' || !Number.isFinite(length)) return undefined
  if (typeof sample !== 'string') return undefined
  return { length: Math.max(0, Math.floor(length)), sample }
}

/**
 * Compare two reads of a field with the text a call sent, for the report.
 *
 * `empty` is the shape a controlled editor fails in; `unchanged` is the shape a
 * read-only simulation or a dropped event fails in. Both are stated with the
 * counts instead of the text, and two clauses keep `unchanged` honest: a
 * replace that wrote exactly the same words back is not a failed write (hence
 * the comparison with the text that was sent), and a field that already held
 * the same length of different text is a real change.
 * @param before - what the field held before the write, when it could be read.
 * @param after - what it held after the page settled.
 * @param value - the text the call sent.
 * @returns the report's readback, or `undefined` when the page would not say.
 */
export function actionReadback(
  before: FieldReadback | null | undefined,
  after: FieldReadback | null | undefined,
  value: string,
): ActionReadback | undefined {
  if (after === null || after === undefined) return undefined
  const prior = before ?? undefined
  const empty = after.length === 0
  return {
    beforeLength: prior === undefined ? 0 : prior.length,
    afterLength: after.length,
    empty,
    unchanged: !empty && prior !== undefined
      && after.length === prior.length
      && after.sample === prior.sample
      && after.sample !== value.slice(0, READBACK_SAMPLE),
  }
}

/** The page handled a paste event itself: its own editor put the text in. */
const PASTE_HANDLED = 'handled'

/** The page has no paste handler and the text was inserted the plain way. */
const PASTE_INSERTED = 'inserted'

/**
 * The plain text a piece of markup says.
 *
 * A paste carries both halves, and the plain one is the fallback: an editor that
 * takes no paste at all gets it inserted as characters, the clipboard's text
 * format is what a caller who wrote only markup is given, and the readback
 * compares what the field holds against it. It is deliberately small rather than
 * a parser — drop what a reader cannot see (script, style, comments), keep where
 * the block boundaries were, decode the entities that stand for a character —
 * because the page is what renders the markup and this only has to be legible
 * text.
 *
 * Entities are decoded in one order on purpose: `&amp;` last, so `&amp;lt;`
 * becomes `&lt;` rather than `<`. Numeric references are decoded before the
 * named ones for the same reason, and an out-of-range code point is dropped
 * instead of throwing.
 * @param html - the markup the caller wrote.
 * @returns the text a person would read, with blocks on their own lines.
 */
export function htmlToPlainText(html: string): string {
  return html
    .replace(/<(script|style|template|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, ' ')
    .replace(/<!--[\s\S]*?-->/gu, ' ')
    .replace(/<br\s*\/?>/giu, '\n')
    .replace(
      /<\/(?:p|div|section|article|header|footer|main|aside|nav|blockquote|pre|li|ul|ol|table|thead|tbody|tr|td|th|h[1-6]|figure|figcaption|dl|dt|dd)\s*>/giu,
      '\n',
    )
    .replace(/<[^>]*>/gu, '')
    .replace(/&#x([0-9a-f]+);/giu, (_match, hex: string) => codePointText(hex, 16))
    .replace(/&#(\d+);/gu, (_match, decimal: string) => codePointText(decimal, 10))
    .replace(/&nbsp;/giu, ' ')
    .replace(/&quot;/giu, '"')
    .replace(/&apos;/giu, "'")
    .replace(/&lt;/giu, '<')
    .replace(/&gt;/giu, '>')
    .replace(/&amp;/giu, '&')
    .replace(/[ \t\f\v]+/gu, ' ')
    .replace(/ *\n */gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}

/**
 * One numeric character reference as the character it names.
 * @param digits - the digits of the reference, without its `&#` and `;`.
 * @param radix - 16 for `&#x…;`, 10 for `&#…;`.
 * @returns the character, or an empty string for a code point that is not one.
 */
function codePointText(digits: string, radix: 10 | 16): string {
  const decoded = Number.parseInt(digits, radix)
  if (!Number.isFinite(decoded) || decoded < 0 || decoded > 0x10_ffff) return ''
  return String.fromCodePoint(decoded)
}

/**
 * The in-page call that writes a form control's value the way its framework expects.
 *
 * A React- or Vue-controlled `<input>`/`<textarea>` keeps the authoritative text
 * in its own model and re-renders the DOM from it. Characters typed into the
 * element are therefore removed on the next render, and — worse — React's
 * `onChange` is not called for them at all, because React installs its own
 * `value` property on the instance and compares what it reads against the value
 * it last rendered.
 *
 * Writing through the *prototype's* `value` setter is the way past both: it sets
 * the DOM value without touching React's tracker, so the `input` event that
 * follows is seen as a change and the model updates from it. The element's own
 * window supplies the prototype, which is what makes this work inside a
 * same-origin frame; `new view.Event(...)` is dispatched on that same document.
 *
 * `clear: false` appends to what the field holds, because that is what the
 * caller asked for and a controlled field's DOM value is what a person saw.
 * @returns the function to call on the element the caller named.
 */
export function setValueProbe(): string {
  return `function (value, clear) {
    const element = this.nodeType === 1 ? this : this.parentElement
    if (element === null || element === undefined) return { kind: 'refused', why: 'not-a-field' }
    const tag = String(element.tagName).toLowerCase()
    if (tag !== 'input' && tag !== 'textarea') return { kind: 'refused', why: 'not-a-field', detail: tag }
    if (tag === 'input') {
      const type = String(element.getAttribute('type') || 'text').toLowerCase()
      const notText = ['checkbox', 'radio', 'file', 'submit', 'button', 'reset', 'image']
      if (notText.indexOf(type) !== -1) return { kind: 'refused', why: 'not-text-input', detail: type }
    }
    if (element.disabled === true) return { kind: 'refused', why: 'disabled' }
    if (element.readOnly === true) return { kind: 'refused', why: 'readonly' }
    const doc = element.ownerDocument
    const view = doc === null ? null : doc.defaultView
    if (view === null || view === undefined) return { kind: 'refused', why: 'no-window' }
    const proto = tag === 'input' ? view.HTMLInputElement.prototype : view.HTMLTextAreaElement.prototype
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value')
    if (descriptor === undefined || typeof descriptor.set !== 'function') {
      return { kind: 'refused', why: 'no-setter' }
    }
    const next = clear === true ? String(value) : String(element.value) + String(value)
    try {
      descriptor.set.call(element, next)
    } catch (error) {
      return { kind: 'refused', why: 'setter-threw', detail: String(error && error.message ? error.message : error) }
    }
    element.dispatchEvent(new view.Event('input', { bubbles: true }))
    element.dispatchEvent(new view.Event('change', { bubbles: true }))
    return { kind: 'set', value: next }
  }`
}

/** What the page said about one {@link setValueProbe} call. */
export type SetValueAnswer =
  | { readonly kind: 'set'; readonly value: string }
  | { readonly kind: 'refused'; readonly why: string; readonly detail?: string }

/**
 * Read what the page answered about a value it was asked to set.
 * @param value - the value the page returned.
 * @returns the answer, with an unreadable one reported as a refusal.
 */
export function readSetValue(value: unknown): SetValueAnswer {
  if (typeof value !== 'object' || value === null) return { kind: 'refused', why: 'no-answer' }
  const said = value as Record<string, unknown>
  if (said['kind'] === 'set') {
    return { kind: 'set', value: typeof said['value'] === 'string' ? said['value'] : '' }
  }
  if (said['kind'] !== 'refused') return { kind: 'refused', why: 'no-answer' }
  return {
    kind: 'refused',
    why: typeof said['why'] === 'string' ? said['why'] : 'no-answer',
    ...typeof said['detail'] === 'string' ? { detail: said['detail'] } : {},
  }
}

/**
 * Whether a write left the field exactly as it was, so a paste should be tried.
 *
 * Only a typed write is retried, and only when there were characters to lose: a
 * paste is already the fallback, `set` writes the value itself, and a call that
 * pressed a key with no text has no text to rescue. `unchanged` is the shape this
 * exists for — the field still holds what it held, which means the characters
 * reached the DOM and were taken out again. `empty` is deliberately not here:
 * an empty field is the paste/drop case the readback already explains, and
 * re-running the same text as a paste would usually produce the same nothing.
 * @param report - what the attempt reported.
 * @param value - the characters the attempt inserted.
 * @param mode - the mode the caller asked for, `undefined` when it asked for none.
 * @returns whether to retry the same write as a paste.
 */
function fallsBackToPaste(report: ActionReport, value: string, mode: TypingMode | undefined): boolean {
  if (value === '') return false
  if (mode !== undefined && mode !== 'type') return false
  return report.readback?.unchanged === true
}

/**
 * The refusal for a value the page would not set, in the page's own terms.
 *
 * Each reason names the element and what the caller can do instead, because the
 * caller reached for `mode: "set"` precisely because the other two modes had
 * already failed on that element.
 * @param target - the element the call named.
 * @param said - what the page said about writing it.
 * @returns the error to throw.
 */
function setValueRefusal(
  target: { readonly role: string; readonly name: string },
  said: { readonly why: string; readonly detail?: string },
): Error {
  const name = elementName(target)
  const asked = said.detail === undefined ? '' : ` (${said.detail})`
  switch (said.why) {
    case 'not-a-field':
      return new Error(
        `dsh-browser: ${name} is not an <input> or a <textarea>${asked}, so mode: "set" has no value `
        + 'to write; use mode: "paste" for a rich-text editor, or mode: "type" to type into it',
      )
    case 'not-text-input':
      return new Error(
        `dsh-browser: ${name} is an <input type="${said.detail ?? ''}">, whose value is not the text a `
        + 'person sees, so mode: "set" would change the wrong thing; use browser_click for a checkbox, '
        + 'radio, or file input, or name the text field itself',
      )
    case 'disabled':
      return new Error(
        `dsh-browser: ${name} is disabled, so the page would ignore a new value and nothing was set; `
        + 'wait for the page to enable it, or take a new snapshot and set an element that can take one',
      )
    case 'readonly':
      return new Error(
        `dsh-browser: ${name} is read-only, so the page would not take a new value and nothing was set; `
        + 'the page has to make it editable first',
      )
    case 'no-setter':
      return new Error(
        `dsh-browser: the page did not give ${name} a native value setter, so mode: "set" cannot write `
        + 'it; use mode: "paste" or mode: "type" instead',
      )
    case 'setter-threw':
      return new Error(
        `dsh-browser: the page refused the value written to ${name}`
        + `${said.detail === undefined ? '' : `: ${said.detail}`}; nothing was set, so check the value `
        + 'against what the field accepts',
      )
    default:
      return new Error(
        `dsh-browser: the page did not say whether it took the value for ${name}; nothing was set, so `
        + 'take a new snapshot and try again',
      )
  }
}

/**
 * The reading half both upload probes share: the page's images and its editable.
 *
 * Images are collected from the document, its open shadow roots, and its
 * same-origin frames, because that is the scope the plugin's selectors already
 * reach. The editable is the element the call named when it can hold text, and
 * otherwise whatever has the focus: a file input has no text, so the editor an
 * upload was dropped into is the focused one on that page.
 *
 * Emitted as source because each probe is a string that runs in the page; `this`
 * is the element the call named, or `null` for a call that named none.
 */
const UPLOAD_PAGE_READ_JS = `const scope = this !== null && this !== undefined && this.nodeType === 1 ? this : null
    const doc = scope === null ? globalThis.document : scope.ownerDocument
    const collectImages = (root, out) => {
      let images = []
      try { images = Array.from(root.querySelectorAll('img')) } catch { images = [] }
      for (const image of images) out.push(String(image.currentSrc || image.src || ''))
      let elements = []
      try { elements = Array.from(root.querySelectorAll('*')) } catch { elements = [] }
      for (const element of elements) {
        if (element.shadowRoot !== null && element.shadowRoot !== undefined) collectImages(element.shadowRoot, out)
      }
    }
    const readImages = () => {
      const out = []
      collectImages(doc, out)
      let frames = []
      try { frames = Array.from(doc.querySelectorAll('iframe, frame')) } catch { frames = [] }
      for (const frame of frames) {
        let inner = null
        try { inner = frame.contentDocument } catch { inner = null }
        if (inner !== null) collectImages(inner, out)
      }
      return out
    }
    const editableOf = (node) => {
      if (node === null || node === undefined || node.nodeType !== 1) return null
      const tag = String(node.tagName).toLowerCase()
      if (tag === 'textarea') return { node: node, kind: 'value' }
      if (tag === 'input') {
        const type = String(node.getAttribute('type') || 'text').toLowerCase()
        const notText = ['checkbox', 'radio', 'file', 'submit', 'button', 'reset', 'image']
        return notText.indexOf(type) === -1 ? { node: node, kind: 'value' } : null
      }
      if (node.isContentEditable === true) return { node: node, kind: 'text' }
      return null
    }
    const readText = () => {
      const named = scope === null ? null : editableOf(scope)
      const active = editableOf(deepActive(doc.activeElement))
      const pick = named !== null ? named : active
      if (pick === null) return null
      return pick.kind === 'value' ? String(pick.node.value) : String(pick.node.textContent || '')
    }`

/**
 * The in-page question "what does the page show right now", for an upload.
 *
 * Asked once before the files go in, and its answer is the baseline the poll
 * compares against: an image that was already there is not a result of this
 * upload, and text that already said "uploading" says nothing about it.
 * @returns the function to call on the element the call named, or with `null`.
 */
export function uploadReadingProbe(): string {
  return `function () {
    ${DEEP_ACTIVE_JS}
    ${UPLOAD_PAGE_READ_JS}
    return { images: readImages(), text: readText() }
  }`
}

/**
 * The in-page question "has the page finished turning this upload into a URL".
 *
 * The poll runs in the page rather than in the host for two reasons: a round trip
 * per tick would cost more than the observation is worth, and the page's own
 * clock is the one the budget is written in. It answers early — the moment a new
 * image stops being a `blob:`/`data:` URL, or the editable's text changes into
 * something other than an upload placeholder — and gives up at the deadline with
 * what it saw, because a page that never converges is a fact to report rather
 * than a failure to raise.
 *
 * The placeholder test is deliberately generic: `uploading` in any case, and a
 * `blob:` fragment, are the two shapes a page uses while it is still working.
 * One that was already in the baseline is not this upload's, so it does not hold
 * the poll open.
 * @param budget - how long the caller asked to watch, in milliseconds.
 * @returns the function to call on the element the call named, or with `null`.
 */
export function uploadSettleProbe(): string {
  return `async function (budgetMs, baseline) {
    ${DEEP_ACTIVE_JS}
    ${UPLOAD_PAGE_READ_JS}
    const started = baseline !== null && baseline !== undefined && Array.isArray(baseline.images) ? baseline.images : []
    const startText = baseline !== null && baseline !== undefined && typeof baseline.text === 'string' ? baseline.text : null
    const startPlaceholder = startText !== null && /uploading|blob:/iu.test(startText)
    const temporary = (src) => /^(blob|data):/iu.test(src)
    const fresh = () => readImages().filter((src) => started.indexOf(src) === -1)
    const deadline = Date.now() + Math.max(0, Number(budgetMs) || 0)
    for (;;) {
      const images = fresh()
      const text = readText()
      const imagesReady = images.length > 0 && images.every((src) => !temporary(src))
      const stillUploading = text !== null && /uploading|blob:/iu.test(text) && !startPlaceholder
      const textReady = text !== null && text !== startText && !stillUploading
      if (imagesReady || textReady) return { settled: true, images: images, text: text }
      if (Date.now() >= deadline) return { settled: false, images: images, text: text }
      await new Promise((done) => setTimeout(done, ${String(UPLOAD_SETTLE_POLL_MS)}))
    }
  }`
}

/** What a page showed before an upload: its images and the text that matters. */
export interface UploadBaseline {
  /** Every image URL on the page, in the order it was read. */
  readonly images: readonly string[]
  /** What the editor the upload is about held, when there was one. */
  readonly text?: string
}

/** Most image URLs a baseline keeps, so a gallery cannot turn into a payload. */
const SETTLE_BASELINE_MAX = 500

/**
 * Read what the page said before an upload, trusting none of it.
 * @param value - the value the reading probe returned.
 * @returns the baseline, or `undefined` when the page answered nothing usable.
 */
export function readUploadBaseline(value: unknown): UploadBaseline | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const said = value as { images?: unknown; text?: unknown }
  const images: string[] = []
  if (Array.isArray(said.images)) {
    for (const entry of said.images) {
      if (typeof entry !== 'string') continue
      images.push(entry)
      if (images.length >= SETTLE_BASELINE_MAX) break
    }
  }
  return { images, ...typeof said.text === 'string' ? { text: said.text } : {} }
}

/**
 * Read what the page said after an upload, cutting it to a result's size.
 *
 * Every string here is page data: a `data:` URL can be megabytes, an image can
 * be counted a thousand times, and the changed text can be a whole document.
 * The caps are applied on this side regardless of what the page was asked for,
 * because a page is not the authority on how long a tool result may be.
 * @param value - the value the settle probe returned.
 * @param baseline - what the page held before, for "did the text change".
 * @returns the summary, or `undefined` when the page answered nothing usable.
 */
export function readUploadSettle(value: unknown, baseline: UploadBaseline): UploadSettle | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const said = value as { settled?: unknown; images?: unknown; text?: unknown }
  const images: string[] = []
  if (Array.isArray(said.images)) {
    for (const entry of said.images) {
      if (typeof entry !== 'string' || entry === '') continue
      images.push(clipSettleText(entry, SETTLE_URL_MAX))
      if (images.length >= SETTLE_IMAGES_MAX) break
    }
  }
  const before = baseline.text ?? null
  const after = typeof said.text === 'string' ? said.text : null
  return {
    settled: said.settled === true,
    ...images.length === 0 ? {} : { images },
    ...after === null || after === before ? {} : { textChanged: clipSettleText(after, SETTLE_TEXT_MAX) },
  }
}

/**
 * One string from the page, on one line and no longer than `max`.
 * @param value - what the page said.
 * @param max - how many characters to keep.
 * @returns the clipped string.
 */
function clipSettleText(value: string, max: number): string {
  const squashed = value.replace(/\s+/gu, ' ').trim()
  return squashed.length <= max ? squashed : `${squashed.slice(0, max)}…`
}

/**
 * The in-page question "here is a paste: does anything in this editor want it".
 *
 * A rich-text editor — Draft.js, Lexical, ProseMirror, and the contenteditable
 * most of the web's comment boxes are built on — keeps its own model of the
 * document and commits a whole block at a time; `Input.insertText` bypasses that
 * model and appends the text to one block, which is how a paragraph of several
 * lines arrives as a single unbroken one. What such an editor does listen to is
 * `paste`: it reads the clipboard payload and runs its own parsing, so the
 * paragraphs, the emoji, and the marks survive.
 *
 * The event carries its own `DataTransfer`, so the host's clipboard is never
 * touched. It is dispatched on the element the focus is really in, which is not
 * what `document.activeElement` answers when that element sits in a shadow root
 * or a frame (see `DEEP_ACTIVE_JS`). A page that calls `preventDefault()` has
 * taken the paste, and this stops there; a page that does not — a plain
 * contenteditable, an `<input>`, a `<textarea>` — falls back to the editing
 * command a real paste runs, in the focused element's own document, so
 * `mode: 'paste'` still writes into an ordinary field, including one inside a
 * same-origin frame.
 * @param value - the plain-text half of the paste; it is what a page that takes
 * no paste gets inserted, and what an editor without an HTML branch falls back to.
 * @param html - the rich-text half, when the caller wrote one. It is set beside
 * the text on the event's own clipboard, because an editor that understands
 * markup reads that format and ignores the plain one.
 * @returns the expression to evaluate in the page.
 */
export function pasteProbe(value: string, html?: string): string {
  return `(() => {
    const text = ${JSON.stringify(value)}
    const markup = ${html === undefined ? 'undefined' : JSON.stringify(html)}
    ${DEEP_ACTIVE_JS}
    const element = deepActive(globalThis.document.activeElement)
    if (element === null) return 'no-focus'
    let clipboardData = null
    try {
      clipboardData = new DataTransfer()
      if (markup !== undefined && markup !== null) clipboardData.setData('text/html', markup)
      clipboardData.setData('text/plain', text)
    } catch {
      // A page that cannot build one still gets the event, just without data.
      clipboardData = null
    }
    let event = null
    try {
      event = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        ...clipboardData === null ? {} : { clipboardData },
      })
    } catch {
      event = null
    }
    if (event !== null) {
      element.dispatchEvent(event)
      if (event.defaultPrevented) return ${JSON.stringify(PASTE_HANDLED)}
    }
    const owner = element.ownerDocument === null || element.ownerDocument === undefined
      ? globalThis.document
      : element.ownerDocument
    const insert = (document) => {
      try {
        return document.execCommand('insertText', false, text)
      } catch {
        return false
      }
    }
    if (insert(owner)) return ${JSON.stringify(PASTE_INSERTED)}
    // A frame's document can refuse the command while the page's own document
    // takes it; the fallback is only worth trying when they are two documents.
    if (owner !== globalThis.document && insert(globalThis.document)) {
      return ${JSON.stringify(PASTE_INSERTED)}
    }
    return 'untouched'
  })()`
}

/**
 * The in-page question "is this element a file input that can take these files".
 *
 * The answer is asked of the element rather than read from the accessibility
 * tree, because the tree does not describe a hidden `<input type="file">` at all
 * — which is exactly how most pages take an upload. `el.type` and `el.disabled`
 * are properties, so this also sees a control whose type or disabled state was
 * set by script and never written to an attribute.
 * @returns the function to call on the element the caller named.
 */
export function fileInputProbe(): string {
  return `function () {
    const element = this.nodeType === 1 ? this : this.parentElement
    if (element === null || element === undefined) return { kind: 'not-input' }
    const tag = String(element.tagName === undefined ? '' : element.tagName).toLowerCase()
    if (tag !== 'input') return { kind: 'not-input', tag }
    const type = String(element.type === undefined ? '' : element.type).toLowerCase()
    if (type !== 'file') return { kind: 'not-file', type }
    if (element.disabled === true) return { kind: 'disabled' }
    return { kind: 'file', multiple: element.multiple === true }
  }`
}

/** What a page answered about a file input. */
interface FileInputAnswer {
  /** Whether it is a usable file input, and why not when it is not. */
  readonly kind: 'file' | 'not-input' | 'not-file' | 'disabled'
  /** Whether it takes several files, when it is a file input. */
  readonly multiple?: boolean
  /** The tag it actually is, when it is not an input. */
  readonly tag?: string
  /** The input type it actually has, when it is an input that is not a file one. */
  readonly type?: string
}

/**
 * Read what a page answered about a file input.
 * @param value - the value `Runtime.callFunctionOn` returned.
 * @returns the answer, or `undefined` when the page said nothing this code can use.
 */
function readFileInput(value: unknown): FileInputAnswer | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const said = value as Record<string, unknown>
  const kind = said['kind']
  if (kind !== 'file' && kind !== 'not-input' && kind !== 'not-file' && kind !== 'disabled') return undefined
  return {
    kind,
    ...said['multiple'] === true ? { multiple: true } : {},
    ...typeof said['tag'] === 'string' ? { tag: said['tag'] } : {},
    ...typeof said['type'] === 'string' ? { type: said['type'] } : {},
  }
}

/**
 * The in-page code that turns payloads into a paste event carrying real files.
 *
 * Emitted as a function rather than an expression because both callers need the
 * same body: `paste` mode with a target calls it on that element, and `paste`
 * mode without one calls it on the deep active element or the body. The bytes
 * arrive as base64, which is the only shape the protocol can carry, and are
 * decoded here into the `Uint8Array` a `File` is built from.
 *
 * The `DataTransfer` is the event's own, so the host clipboard is never read or
 * written, and no URL is fetched: a strict CSP has nothing to refuse. What a page
 * does with the files — an upload request, a preview — is the page's business.
 * @returns the function to call with the payloads as its one argument.
 */
export function pasteFilesProbe(): string {
  return `function (payloads) {
    const element = this === null || this === undefined
      ? null
      : this.nodeType === 1 ? this : this.parentElement
    if (element === null || element === undefined) return { kind: 'no-element' }
    let transfer = null
    try {
      transfer = new DataTransfer()
    } catch {
      transfer = null
    }
    if (transfer === null) return { kind: 'no-transfer' }
    for (const payload of payloads) {
      const binary = atob(payload.base64)
      const bytes = new Uint8Array(binary.length)
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
      transfer.items.add(new File([bytes], payload.name, { type: payload.mime }))
    }
    const event = new ClipboardEvent('paste', {
      clipboardData: transfer,
      bubbles: true,
      cancelable: true,
    })
    element.dispatchEvent(event)
    return { kind: 'dispatched', files: transfer.files.length, prevented: event.defaultPrevented === true }
  }`
}

/**
 * The expression that pastes files onto whatever the page has focused.
 *
 * The focus is resolved deeply for the same reason a text paste resolves it: an
 * editor inside an open shadow root or a same-origin frame is what the caret is
 * in, and the element the document names is the wrapper around it.
 * @param payloads - the files, already read and base64-encoded.
 * @returns the expression to evaluate in the page.
 */
export function pasteFilesExpression(payloads: readonly PastePayload[]): string {
  return `(() => {
    ${DEEP_ACTIVE_JS}
    const element = deepActive(globalThis.document.activeElement) ?? globalThis.document.body
    if (element === null || element === undefined) return { kind: 'no-element' }
    return (${pasteFilesProbe()}).call(element, ${JSON.stringify(payloads)})
  })()`
}

/**
 * The in-page question "is this element actually on the page".
 *
 * Ambiguity is decided before an action runs, and a page can hold a duplicate of
 * the control a person sees: a `0x0` node from a template or a `display: none`
 * twin. Both facts are the page's — a box with no area, and the computed style —
 * and both are read here rather than trusted from the accessibility tree, which
 * keeps nodes that are not drawn.
 * @returns the function to call on a candidate element.
 */
function visibilityProbe(): string {
  return `function () {
    const element = this.nodeType === 1 ? this : this.parentElement
    if (element === null || typeof element.getBoundingClientRect !== 'function') return false
    const box = element.getBoundingClientRect()
    if (box.width === 0 || box.height === 0) return false
    const view = element.ownerDocument.defaultView
    if (view === null || typeof view.getComputedStyle !== 'function') return true
    const style = view.getComputedStyle(element)
    if (style.display === 'none' || style.visibility === 'hidden') return false
    return true
  }`
}

/**
 * The in-page question "is this element drawn at all".
 *
 * The same shape as {@link visibilityProbe}, answering the opposite way, and
 * deliberately stricter: a wait for something to disappear has to see every way
 * a page hides it, including the ones a person would notice and the box does
 * not. `opacity: 0` still has a box and still takes a press, which is why the
 * action path must not treat it as invisible — but a caller waiting for a
 * loading veil to *be gone* means what it sees, so this probe counts it. The
 * walk up the ancestors is what catches an ancestor's `visibility`/`opacity`/
 * `display`, and it crosses an open shadow root through its host because the
 * parent of a shadow child is not an element.
 *
 * The `hidden` attribute is checked as the page stating the element is hidden,
 * even if a stylesheet overrides its default `display: none`; the attribute is
 * what the page said, and a caller waiting on it means that.
 * @returns the function to call on the element the wait is about.
 */
function hiddenProbe(): string {
  return `function () {
    const element = this.nodeType === 1 ? this : this.parentElement
    if (element === null || typeof element.getBoundingClientRect !== 'function') return false
    const box = element.getBoundingClientRect()
    if (box.width === 0 || box.height === 0) return false
    const view = element.ownerDocument.defaultView
    if (view === null || typeof view.getComputedStyle !== 'function') return true
    let node = element
    for (let hop = 0; node !== null && hop < 64; hop += 1) {
      if (node.hidden === true) return false
      const style = view.getComputedStyle(node)
      if (style.display === 'none') return false
      if (style.visibility === 'hidden' || style.visibility === 'collapse') return false
      if (style.opacity !== '' && Number(style.opacity) === 0) return false
      const parent = node.parentElement
      const root = typeof node.getRootNode === 'function' ? node.getRootNode() : null
      node = parent !== null ? parent : (root !== null && root.host !== undefined ? root.host : null)
    }
    return true
  }`
}

/**
 * The in-page question "what does this element's attribute say".
 *
 * `getAttribute` is the faithful answer to "what is written on the element":
 * an `<img src>` that a page set to a `blob:` URL reads as `blob:…` rather than
 * as the absolute URL a `.src` property would resolve to, which is exactly what
 * a caller matching `^(blob:|data:)` means. `value` is the one attribute whose
 * markup is an initial value rather than the live one — a field the page filled
 * by script has no attribute at all — so that name falls back to the property.
 * Every other name answers only what the markup says, and a missing attribute
 * answers `null`, which no pattern treats as a match.
 * @param name - the attribute to read.
 * @returns the function to call on the element the wait is about.
 */
function attributeProbe(name: string): string {
  return `function () {
    const element = this.nodeType === 1 ? this : this.parentElement
    if (element === null || typeof element.getAttribute !== 'function') return null
    const value = element.getAttribute(${JSON.stringify(name)})
    if (value !== null) return value
    if (${JSON.stringify(name)} === 'value' && typeof element.value === 'string') return element.value
    return null
  }`
}

/**
 * Whether one attribute value is what a wait asked for.
 *
 * A missing attribute satisfies nothing, `notPattern` included: `null` is the
 * page saying there is no such attribute, not a value that failed to match, and
 * `<img src>` before the page sets one would otherwise pass "no longer a
 * `blob:` URL" while there is no image at all. With neither rule given, having
 * the attribute is the whole condition.
 * @param value - what `getAttribute` answered, `null` when there is none.
 * @param condition - the attribute the caller waited for.
 * @returns whether the value satisfies every rule the condition states.
 */
function attributeHolds(value: string | null, condition: AttributeCondition): boolean {
  if (value === null) return false
  if (condition.pattern !== undefined && !condition.pattern.test(value)) return false
  if (condition.notPattern !== undefined && condition.notPattern.test(value)) return false
  return true
}

/**
 * The in-page question "is the focused element a rich-text editor".
 *
 * `select()` is how an `<input>` or a `<textarea>` replaces its value, and on a
 * `contenteditable` it does nothing at all: the editing host has no value to
 * select. A clear there has to be the keyboard gesture a person would use, or
 * the editor's own model keeps the old blocks and the next write lands beside
 * them.
 *
 * The question is asked about the element the focus is really in, not the host
 * `document.activeElement` names when the editor sits in a shadow root (see
 * `DEEP_ACTIVE_JS`): a rich-text editor behind a boundary would otherwise be
 * answered "no" and get the clear that does nothing.
 * @returns the expression to evaluate in the page.
 */
export function contentEditableProbe(): string {
  return `(() => {
    ${DEEP_ACTIVE_JS}
    const element = deepActive(globalThis.document.activeElement)
    return element !== null && element.isContentEditable === true
  })()`
}

/**
 * The in-page question "replace what the focused field holds", for a field whose
 * value can be selected.
 *
 * The element is the one the focus is really in, for the same reason the
 * contenteditable question asks there: a control inside a shadow root or a frame
 * is what the caller is typing into, and selecting the host selects nothing.
 * @returns the expression to evaluate in the page.
 */
export function selectFocusedProbe(): string {
  return `(() => {
    ${DEEP_ACTIVE_JS}
    const element = deepActive(globalThis.document.activeElement)
    if (element === null) return false
    element?.select?.()
    return true
  })()`
}

/** What a page answered about choosing options on a `<select>`. */
interface SelectAnswer {
  /** What the page did about it. */
  readonly kind: 'selected' | 'not-select' | 'disabled' | 'missing' | 'unreadable'
  /** The visible labels of the options that were chosen. */
  readonly selected?: readonly string[]
  /** The requested values that match no option. */
  readonly missed?: readonly string[]
  /** The option labels the control offers, for a refusal that can name one. */
  readonly choices?: readonly string[]
}

/**
 * The in-page question "take these options on the select this element belongs to".
 *
 * A native `<select>`'s popup is browser-process UI: a press opens it, but the
 * options have no box in the page, so a click on one has nowhere to land —
 * measured 2026-09-29, where a click reported `Clicked combobox` and the option
 * was refused for having no visible box, with advice that could never succeed.
 * Setting the selection and dispatching the page's own `input`/`change` events is
 * what the reference runtime's `select(ref, values)` does; each value matches an
 * option by its `value` or by its visible label.
 * @param values - the option values or visible labels to choose.
 * @returns the function to call on the element the caller named.
 */
function selectProbe(values: readonly string[]): string {
  return `function () {
    const named = this.nodeType === 1 ? this : this.parentElement
    if (named === null) return { kind: 'not-select' }
    const tag = String(named.tagName === undefined ? '' : named.tagName).toLowerCase()
    // Naming an <option> means the selection its <select> would take, which is
    // the shape a caller reaches for after a click on the option was refused.
    const control = tag === 'option' && typeof named.closest === 'function'
      ? named.closest('select')
      : named
    if (control === null || String(control.tagName === undefined ? '' : control.tagName).toLowerCase() !== 'select') {
      return { kind: 'not-select' }
    }
    ${REFUSES_A_PRESS_JS}
    if (refuses(control)) return { kind: 'disabled' }
    const wanted = ${JSON.stringify(values)}
    const options = Array.prototype.slice.call(control.options === undefined ? [] : control.options)
    const labelOf = (option) => {
      const label = option.label === undefined || option.label === null ? '' : String(option.label)
      const text = label !== '' ? label : String(option.textContent === undefined || option.textContent === null ? '' : option.textContent)
      const fallback = String(option.value === undefined || option.value === null ? '' : option.value)
      return (text === '' ? fallback : text).replace(/\s+/g, ' ').trim()
    }
    const chosen = []
    const missed = []
    const choices = []
    for (const option of options) choices.push(labelOf(option))
    for (const want of wanted) {
      const text = String(want)
      let found = null
      for (const option of options) {
        if (String(option.value === undefined ? '' : option.value) === text || labelOf(option) === text) { found = option; break }
      }
      if (found === null) missed.push(text)
      else chosen.push(found)
    }
    if (missed.length > 0) return { kind: 'missing', missed, choices: choices.slice(0, 40) }
    if (control.multiple !== true) for (const option of options) option.selected = false
    for (const option of chosen) option.selected = true
    control.dispatchEvent(new Event('input', { bubbles: true }))
    control.dispatchEvent(new Event('change', { bubbles: true }))
    return { kind: 'selected', selected: chosen.map(labelOf) }
  }`
}

/** One list of strings a page answered with, or `undefined` when it is not one. */
function readStrings(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') return undefined
    out.push(entry.slice(0, 80))
  }
  return out
}

/**
 * Read what a page answered about a selection.
 * @param value - the value `Runtime.callFunctionOn` returned.
 * @returns the answer; `unreadable` is the page saying something this cannot use.
 */
function readSelect(value: unknown): SelectAnswer {
  if (typeof value !== 'object' || value === null) return { kind: 'unreadable' }
  const said = value as Record<string, unknown>
  const kind = said['kind']
  if (kind === 'not-select' || kind === 'disabled') return { kind }
  if (kind === 'selected') {
    const selected = readStrings(said['selected'])
    return selected === undefined ? { kind: 'unreadable' } : { kind: 'selected', selected }
  }
  if (kind === 'missing') {
    return {
      kind: 'missing',
      missed: readStrings(said['missed']) ?? [],
      choices: readStrings(said['choices']) ?? [],
    }
  }
  return { kind: 'unreadable' }
}

/** What a page answered about setting a checkbox or radio's state. */
interface CheckAnswer {
  /** What the page did about it. */
  readonly kind: 'set' | 'not-checkable' | 'disabled' | 'unreadable'
  /** The state the control is in once the call is done. */
  readonly checked?: boolean
  /** The element's tag, for a refusal that says what it is instead. */
  readonly tag?: string
  /** The element's type, for the same. */
  readonly type?: string
}

/**
 * The in-page question "set this checkbox or radio to that state".
 *
 * A press is the wrong tool for a control whose meaning is a state: a checkbox
 * that does not reflect its `checked` into an attribute changes no DOM, so a
 * click on it reports "the page did not change" and the caller cannot tell a
 * switch it flipped from one the page ignored. Setting the state and dispatching
 * the page's own events is what the reference runtime's `check(ref, checked)`
 * does; the answer is the state the control ended in.
 * @param wanted - the state to set.
 * @returns the function to call on the element the caller named.
 */
function checkProbe(wanted: boolean): string {
  return `function () {
    const element = this.nodeType === 1 ? this : this.parentElement
    if (element === null) return { kind: 'not-checkable' }
    const tag = String(element.tagName === undefined ? '' : element.tagName).toLowerCase()
    const type = String(element.type === undefined ? '' : element.type).toLowerCase()
    if (tag !== 'input' || (type !== 'checkbox' && type !== 'radio')) {
      return { kind: 'not-checkable', tag, type }
    }
    ${REFUSES_A_PRESS_JS}
    if (refuses(element)) return { kind: 'disabled', tag, type }
    const wanted = ${wanted ? 'true' : 'false'}
    if (element.checked !== wanted) {
      element.checked = wanted
      element.dispatchEvent(new Event('input', { bubbles: true }))
      element.dispatchEvent(new Event('change', { bubbles: true }))
    }
    return { kind: 'set', checked: element.checked === true, tag, type }
  }`
}

/**
 * Read what a page answered about setting a checked state.
 * @param value - the value `Runtime.callFunctionOn` returned.
 * @returns the answer; `unreadable` is the page saying something this cannot use.
 */
function readCheck(value: unknown): CheckAnswer {
  if (typeof value !== 'object' || value === null) return { kind: 'unreadable' }
  const said = value as Record<string, unknown>
  const kind = said['kind']
  const tag = typeof said['tag'] === 'string' ? said['tag'].slice(0, 40) : undefined
  const type = typeof said['type'] === 'string' ? said['type'].slice(0, 40) : undefined
  if (kind === 'not-checkable') {
    return { kind, ...tag === undefined ? {} : { tag }, ...type === undefined ? {} : { type } }
  }
  if (kind === 'disabled') {
    return { kind, ...tag === undefined ? {} : { tag }, ...type === undefined ? {} : { type } }
  }
  if (kind === 'set' && typeof said['checked'] === 'boolean') {
    return { kind, checked: said['checked'], ...tag === undefined ? {} : { tag }, ...type === undefined ? {} : { type } }
  }
  return { kind: 'unreadable' }
}

/**
 * One call's source, wrapped so its declarations belong to that call.
 *
 * The page's global scope keeps what an earlier call declared: a `const` or
 * `class` of the same name is a syntax error before anything runs. A block is
 * enough to give the source a scope of its own, and the block's completion value
 * is what the call would have produced unwrapped.
 * @param expression - the caller's source.
 * @returns the source as one block statement.
 */
function scopedBlock(expression: string): string {
  return `{\n${expression}\n}`
}

/**
 * One call's source, as the body of an async function.
 *
 * `return` is a statement, not an expression, so a caller that ends its code
 * with one gets a compile error from the page instead of a value — even though
 * "run this and give me what it returns" is exactly what the tool promises, and
 * exactly what the reference runtime's program form allows. The body of an
 * async function is where that statement belongs, and it is the same scope the
 * `await` retry already needs, so the two are one change rather than two.
 * @param expression - the caller's source.
 * @returns the source as an immediately-invoked async function's body.
 */
function asyncBody(expression: string): string {
  return `(async () => {\n${expression}\n})()`
}

/**
 * The box a content quad describes.
 *
 * The quad's corners are averaged into nothing here: a box is the smallest
 * upright rectangle around every corner, which is what a reader comparing two
 * elements' positions wants, while the click path uses the corners themselves
 * so that a rotated element is still pressed inside itself.
 * @param quad - eight numbers, `x1 y1 x2 y2 x3 y3 x4 y4`, in CSS pixels.
 * @returns the box, or `undefined` when there was no usable quad.
 */
function boundingBoxOf(quad: readonly number[] | undefined): Box | undefined {
  if (quad === undefined) return undefined
  const xs: number[] = []
  const ys: number[] = []
  for (let index = 0; index + 1 < quad.length; index += 2) {
    xs.push(quad[index] ?? 0)
    ys.push(quad[index + 1] ?? 0)
  }
  if (xs.length === 0) return undefined
  const left = Math.min(...xs)
  const top = Math.min(...ys)
  return {
    x: Math.round(left),
    y: Math.round(top),
    width: Math.round(Math.max(...xs) - left),
    height: Math.round(Math.max(...ys) - top),
  }
}

/** One captured page image. */
export interface Screenshot {
  /** Encoded JPEG bytes. */
  readonly jpeg: Buffer
  /**
   * Page width at capture time, in whole CSS pixels.
   *
   * Whole, not fractional: a display scaled 125% reports a visual viewport like
   * `1236.6667` CSS pixels, and the stated size is part of a tool result whose
   * schema declares integers — so the fraction made the whole capture fail
   * validation (measured 2026-12-10 at 125% and 150% Windows scaling). An image
   * has a whole number of pixels anyway, so rounding is the true value.
   */
  readonly width: number
  /** Page height at capture time, in whole CSS pixels. */
  readonly height: number
  /** The element captured, when the caller named one. */
  readonly element?: ElementRef
}

/**
 * One length in whole, non-negative pixels.
 *
 * Anything that reaches an output schema declaring an `integer` has to come out
 * of here: `clientWidth` on a scaled display is a fraction, and a value that is
 * not a number at all is reported as zero rather than as `NaN`, which no schema
 * and no image can hold.
 * @param value - a length the page or the protocol reported.
 * @returns the value rounded to a whole pixel, never below zero.
 */
function wholePixels(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0
}

/** A rectangle in the page's own CSS pixels, which is what a capture clip takes. */
interface PageBox {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/**
 * The in-page question a screenshot asks about an element.
 *
 * `Page.captureScreenshot`'s clip is in page pixels, not viewport pixels —
 * measured 2026-09-29 in `.prove/clip-space-probe.mjs`: with
 * `captureBeyondViewport: true` a clip at page y=1200 captured a striped block
 * that sat below a 400 px viewport, identically at scroll 0 and at scroll 900,
 * while the same rectangle read as viewport coordinates captured blank paper.
 * That is why nothing here scrolls the element into view: the coordinates are
 * the page's, so an element below the fold is captured where it is rather than
 * after the page has been moved — and moving the page is itself a change the
 * page can react to.
 *
 * A frame is walked out the same way a press walks one, adding each frame
 * element's own offset, so an embedded element is captured where the top
 * document shows it.
 * @returns the function to call on the element a screenshot is about to capture.
 */
function clipProbe(): string {
  return `function () {
    const element = this.nodeType === 1 ? this : this.parentElement
    if (element === null || typeof element.getBoundingClientRect !== 'function') return { ok: false }
    const box = element.getBoundingClientRect()
    const view = element.ownerDocument.defaultView
    if (box.width <= 0 || box.height <= 0) return { ok: false }
    let x = box.left + (view === null ? 0 : view.scrollX)
    let y = box.top + (view === null ? 0 : view.scrollY)
    let inner = view
    let frame = view === null ? null : view.frameElement
    for (let hop = 0; frame !== null && hop < 32; hop += 1) {
      const outer = frame.ownerDocument.defaultView
      const frameBox = frame.getBoundingClientRect()
      x += frameBox.left + (outer === null ? 0 : outer.scrollX)
      y += frameBox.top + (outer === null ? 0 : outer.scrollY)
      inner = outer
      frame = outer === null ? null : outer.frameElement
    }
    return { ok: true, x, y, width: box.width, height: box.height }
  }`
}

/**
 * Read the rectangle the page says an element occupies.
 * @param answer - what the page answered the clip probe with.
 * @returns the rectangle, or `undefined` when the page named no box.
 */
function readClip(answer: unknown): PageBox | undefined {
  if (answer === null || typeof answer !== 'object') return undefined
  const said = answer as { ok?: unknown; x?: unknown; y?: unknown; width?: unknown; height?: unknown }
  if (said.ok !== true) return undefined
  const numbers = [said.x, said.y, said.width, said.height]
  if (!numbers.every(value => typeof value === 'number' && Number.isFinite(value))) return undefined
  return {
    x: Math.floor(said.x as number),
    y: Math.floor(said.y as number),
    width: Math.max(1, Math.ceil(said.width as number)),
    height: Math.max(1, Math.ceil(said.height as number)),
  }
}

/**
 * Replace the user agent a headless build reports with the one its headful
 * build reports.
 *
 * Headless Chrome spells itself `HeadlessChrome/…`; the rest of the string is
 * byte-for-byte what the same build sends with a window, so the reported value
 * is edited rather than composed — no build number is guessed. `Network`'s
 * override is what makes the change reach requests; editing `navigator` alone
 * would leave the header intact.
 * @param cdp - session attached to the page.
 * @param page - page whose user agent is being replaced.
 */
async function hideHeadlessUserAgent(cdp: CDPSession, page: Page): Promise<void> {
  const reported = await page.evaluate(() => navigator.userAgent).catch(() => '')
  if (!reported.includes('Headless')) return
  await cdp.send('Network.setUserAgentOverride', { userAgent: reported.replace('Headless', '') })
}

/**
 * One conversation's browser, from its first use to its disposal.
 *
 * Several of these may point at one process; see the module comment for the
 * split. Everything reached through {@link host} is the process's, and
 * everything held here is this conversation's.
 */
export class SessionBrowser implements SessionParticipant {
  /** Pages watching this conversation's active page. */
  private readonly viewers = new Set<FrameListener>()
  private readonly watchers = new Set<(status: BrowserStatus) => void>()
  /**
   * Panes drawing the actions this conversation's tools take.
   *
   * Empty is the ordinary case — a conversation nobody watches — and it is what
   * keeps the overlay free: the position of an action is measured only for a
   * listener, so a tool call on a pane that is not open pays nothing for it.
   */
  private readonly actionWatchers = new Set<(event: CursorEvent) => void>()
  /** This conversation's session id. */
  readonly sessionId: string
  private readonly logger: Logger
  /**
   * The process serving this conversation, shared or private.
   *
   * Deliberately reachable from the pool and the tools, which need the process
   * half to key browsers by it rather than by session.
   */
  readonly host: SharedBrowser
  /** The page this conversation's tools and un-named mirror act on. */
  private page: Page | undefined
  /** The CDP session attached to {@link page}. */
  private cdp: CDPSession | undefined
  private stream: (() => Promise<void>) | undefined
  /**
   * The CSS viewport each page reported last, keyed by how it is driven: a
   * target id for a named page, `active` for the un-named one.
   *
   * Cached so a pointer move is not a round trip; a navigation replaces the
   * document and the viewport with it, and an adoption replaces which page
   * `active` means. It is this conversation's cache: two conversations on one
   * page need not share it, and a page this conversation never measured has no
   * entry to invalidate.
   */
  private readonly viewports = new Map<string, { at: number; size: { width: number; height: number } }>()
  /**
   * Labels this conversation's snapshots have handed out, by ref.
   *
   * It belongs to the page rather than to a snapshot: a ref taken before a menu
   * opened still names the element it named then, and re-printing the page does
   * not renumber the ones already handed out. A page that goes away takes its
   * labels with it, because a backend node id means nothing on another page.
   *
   * A registry per conversation, rather than one per browser: two conversations
   * on one browser read the same page with their own refs, and a shared registry
   * would have the second snapshot silently renumber the first one's `e1`.
   */
  private labels = new RefLabels()
  /**
   * The page a viewer's ask for a new page already produced, by the asking
   * record's id.
   *
   * The Sidebar tab that asks is the record: the same tab asking again — a pane
   * remounted by a tab switch, a Session change, or a client reload — is one ask
   * that has already been answered, not a second page. The answer is the page's
   * target id, so a page that is gone makes the next ask an open again.
   */
  private readonly openRequests = new Map<string, string>()
  /** How many settle probes this conversation has armed, for a slot no two share. */
  private settleSeq = 0
  /**
   * Dialogs answered since a tool last read them.
   *
   * Held until a result can carry them: a dialog cannot be in a snapshot or in
   * the accessibility tree, so a tool result is the only place the model ever
   * learns that one appeared.
   */
  private dialogs: DialogReport[] = []
  /** Dialogs that were already answered when the call in flight began. */
  private dialogsEarlier: DialogReport[] = []
  /**
   * What the current document has said about itself, oldest first.
   *
   * Filled by the page's own CDP session from the moment this class attaches to
   * it, because the failures worth explaining happen before a tool could ask:
   * a script that throws while loading has already thrown by the time anybody
   * thinks to listen. Cleared when the document is replaced — a message belongs
   * to the document that produced it, the same way a ref does.
   */
  private said: ConsoleEntry[] = []
  /** How many console entries were dropped because the buffer was full. */
  private dropped = 0
  /**
   * The dialog policies of the calls in flight, newest last.
   *
   * A dialog belongs to the call whose input caused it, and the newest call is
   * that call: two calls in flight on one page can only have arrived in the
   * order they are stacked. A dialog nobody announced is answered by the
   * default, which is to dismiss it.
   */
  private readonly policies: DialogPolicy[] = []
  /** The adoption running right now, if one is; resolved when none is. */
  private adoption: Promise<void> = Promise.resolve()
  /** The page that adoption is for; cleared when the browser lets its pages go. */
  private adoptingPage: Page | undefined
  /**
   * Whether the document on the active page runs script, by document.
   *
   * Keyed by `performance.timeOrigin`, which is what tells one document from the
   * next: a navigation replaces the entry rather than inheriting a verdict about
   * the document it replaced. Only a `false` measured on the document now loaded
   * is ever read, so the one stale case — a new document that happens to answer
   * the same origin — is settled by the measurement being repeated for it.
   */
  private liveScript: { readonly origin: number; readonly runs: boolean } | undefined

  /**
   * @param sessionId - the conversation this view serves.
   * @param deps - the process it drives, and where outcomes are reported.
   */
  constructor(sessionId: string, deps: SessionBrowserDeps) {
    this.sessionId = sessionId
    this.host = deps.host
    this.logger = deps.logger
    this.host.join(this)
  }

  // ---- The process half, as this conversation reads it -------------------
  //
  // These are the fields whose owner moved to `SharedBrowser`. They stay spelled
  // as fields because the logic below is long and measured, and rewriting it
  // around a different shape would spend the measurements to buy nothing.

  /** The browser's context, once one is running. */
  private get session(): BrowserSession | undefined {
    return this.host.session
  }

  private set session(next: BrowserSession | undefined) {
    this.host.session = next
  }

  /** The lifecycle state, which every conversation on this browser shares. */
  private get state(): BrowserState {
    return this.host.state
  }

  private get reason(): string | undefined {
    return this.host.reason
  }

  private set reason(next: string | undefined) {
    this.host.reason = next
  }

  /** The external CDP port the running browser listens on. */
  private get port(): number | undefined {
    return this.host.port
  }

  /** Whether the running browser has a window. */
  private get launchedHeadless(): boolean | undefined {
    return this.host.launchedHeadless
  }

  /**
   * Set while the user has stopped this browser and nothing has asked for one
   * since. A viewer is not a request, so the pane checks this before subscribing.
   */
  private get userClosed(): boolean {
    return this.host.userClosed
  }

  private set userClosed(next: boolean) {
    this.host.userClosed = next
  }

  /** Pages the browser holds, by their CDP target id. */
  private get pageIds(): Map<Page, string> {
    return this.host.pageIds
  }

  /** What each page last said its title was, by target id. */
  private get titles(): Map<string, string> {
    return this.host.titles
  }

  /** One mirror per page someone is watching, by target id. */
  private get mirrors(): Map<string, PageMirror> {
    return this.host.mirrors
  }

  /** The configuration in force for the browser serving this conversation. */
  private get config(): BrowserConfig {
    return this.host.activeConfig
  }

  /**
   * Adopt a new configuration.
   *
   * The process decides whether anything it was launched from changed, and
   * closes if so; this side then re-attaches the mirrors, because an encoding
   * change is a stream's own and every subscribed pane has to be re-attached.
   * @param next - the newly resolved configuration.
   * @returns after the browser has been restarted, when it had to be.
   */
  async reconfigure(next: BrowserConfig): Promise<void> {
    const previous = this.config
    const restarting = await this.host.reconfigure(next)
    if (restarting) {
      await this.openStreamForViewers()
      return
    }
    await this.restartStreams(next, previous)
  }

  /**
   * Re-attach this conversation's mirrors after an encoding change.
   *
   * Separate from {@link reconfigure} because a shared browser is reconfigured
   * once by whichever conversation asks first, while every conversation on it has
   * its own streams to restart. The encoding that changed is the configuration's,
   * so the caller passes the pair it knows about.
   * @param next - the new configuration.
   * @param previous - what the streams were running with.
   * @returns after the streams have been restarted.
   */
  async reconfigureMirrors(next: BrowserConfig, previous: BrowserConfig): Promise<void> {
    await this.restartStreams(next, previous)
  }

  /** The encoding half of a reconfiguration, for one conversation's streams. */
  private async restartStreams(next: BrowserConfig, previous: BrowserConfig): Promise<void> {
    if (this.state !== 'ready' && this.state !== 'starting') return
    if (sameEncoding(previous, next)) return
    if (this.viewers.size > 0) {
      await this.closeStream()
      await this.openStream()
    }
    // A named mirror keeps its own stream; an encoding change is its to apply
    // too, and a page that went away while it held a stream is dropped.
    for (const [targetId, mirror] of [...this.mirrors]) {
      if (mirror.viewers.size === 0) continue
      if (!this.host.owns(this.sessionId, targetId)) continue
      await this.attachMirrorStream(targetId, mirror).catch((error: unknown) => {
        this.logger.warn(error instanceof Error ? error : new Error(String(error)))
        this.dropMirror(targetId)
      })
    }
  }


  /**
   * The current status snapshot.
   *
   * The tab list is the pages this conversation owns and no others — the same
   * list the Sidebar's tabs are built from, and the same one a tool result
   * carries, so what the user sees and what the model is told are one list. On a
   * shared browser that is the whole of what keeps one conversation's pages out
   * of another's view; the process is common, the tab list is not.
   */
  status(): BrowserStatus {
    return {
      sessionId: this.sessionId,
      browserId: this.host.key,
      state: this.state,
      debugPort: this.port,
      version: this.session?.version,
      url: this.page?.url(),
      mode: this.launchedHeadless === undefined
        ? undefined
        : this.launchedHeadless ? 'headless' : 'headful',
      tabs: this.namedPages(),
      ownedPages: this.host.ownedBy(this.sessionId).length,
      error: this.reason,
    }
  }

  /**
   * The status snapshot with the titles the pages carry now.
   *
   * The title a page reported when it was adopted is a memory; this read asks
   * the browser's own target list — one call that never touches a renderer, so
   * a busy page cannot hold it — and falls back to the memory when the list
   * cannot be asked.
   * @returns the status, with a tab list as fresh as the browser can answer.
   */
  async statusAsync(): Promise<BrowserStatus> {
    return { ...this.status(), tabs: await this.pageTabs() }
  }

  /**
   * The pages this browser holds, each named by its CDP target id.
   *
   * Pages the browser no longer holds are left out, and so is a page this class
   * could not name: the sidebar can mirror only pages it can name, and a list
   * that counted an unnameable page would promise a tab that cannot exist.
   * @returns one entry per nameable page, in the browser's own order.
   */
  async pageTabs(): Promise<TabSummary[]> {
    const named = this.namedPages()
    if (named.length === 0) return []
    const fresh = await this.targetTitles()
    return named.map(tab => ({ ...tab, title: fresh.get(tab.targetId ?? '') ?? tab.title ?? '' }))
  }

  /**
   * The pages this conversation owns, in the browser's own page order.
   *
   * Ownership is what makes a shared browser usable: two conversations hold
   * different pages of one process, and each one's tab list is the pages it
   * created. A page whose target id is not known yet is left out, because a
   * Sidebar tab is addressed by that id, so a page without one is a page no tab
   * can open. The position an entry carries is the page's place in the browser's
   * whole list, which is what the browser's own tab order means.
   * @returns one entry per nameable page this conversation owns.
   */
  private namedPages(): TabSummary[] {
    const pages = this.host.pages()
    const named: TabSummary[] = []
    for (const [index, page] of pages.entries()) {
      const tab = this.summaryOf(page, index)
      if (tab !== undefined) named.push(tab)
    }
    return named
  }

  /**
   * One page as this conversation's tab list describes it.
   * @param page - the page.
   * @param index - its place in the browser's whole page list.
   * @returns the entry, or `undefined` for a page this conversation does not own.
   */
  private summaryOf(page: Page, index: number): TabSummary | undefined {
    const targetId = this.pageIds.get(page)
    if (targetId === undefined) return undefined
    // A page another conversation opened is not this one's to list, name, or
    // act on. That is the whole visible difference between a shared browser and
    // a private one, as far as a conversation can tell.
    if (!this.host.owns(this.sessionId, targetId)) return undefined
    return {
      index,
      url: page.url(),
      active: page === this.page,
      targetId,
      title: this.titles.get(targetId) ?? '',
    }
  }

  /**
   * One page's entry, positioned by the browser's own list.
   * @param page - the page, which the browser must hold.
   * @returns the entry, or `undefined` for a page this conversation does not own.
   */
  private summaryOfPage(page: Page): TabSummary | undefined {
    return this.summaryOf(page, this.host.pages().indexOf(page))
  }

  /**
   * Every page's current title, from one browser-level `Target.getTargets`.
   * @returns titles by target id; empty when the list cannot be asked.
   */
  private async targetTitles(): Promise<Map<string, string>> {
    return await this.host.targetTitles(TARGET_TITLES_MS)
  }

  /**
   * Observe status changes.
   * @param listener - called on every change, not on subscription.
   * @returns unsubscribe callback.
   */
  watch(listener: (status: BrowserStatus) => void): () => void {
    this.watchers.add(listener)
    return () => { this.watchers.delete(listener) }
  }

  /**
   * Observe the actions the agent takes, for the pane's own cursor overlay.
   *
   * Nothing is measured while nobody listens: a normalised position costs a
   * viewport read, and an action should not pay for a marker the user cannot
   * see. What a listener receives is best effort in the same sense — a page
   * that will not say where it is leaves the action it describes unchanged.
   * @param listener - called once per click or write, with where it landed.
   * @returns unsubscribe callback.
   */
  watchActions(listener: (event: CursorEvent) => void): () => void {
    this.actionWatchers.add(listener)
    return () => { this.actionWatchers.delete(listener) }
  }

  /** Whether anyone is watching this browser's frames. */
  hasViewers(): boolean {
    return this.viewers.size > 0
  }

  /**
   * Start the browser if it is not running, joining an in-flight start.
   *
   * A browser that died or failed is started again here, which is what makes
   * any later request — a tool call, a viewer reconnecting, the pane's restart —
   * recover without reloading the plugin.
   * @returns after the browser is ready.
   * @throws {Error} when the browser cannot start, including when the profile
   * mode needs a workspace and this deployment cannot resolve one.
   */
  async ensure(): Promise<void> {
    const wasReady = this.host.state === 'ready'
    await this.host.ensure()
    await this.adoptIfUnset()
    // A viewer that stayed subscribed while the browser was being replaced is
    // still watching, and the screen cast died with the old process: it belongs
    // to the CDP session that went away. Nothing else re-attaches it — a viewer
    // only starts one when it arrives — so a pane that was open across a restart
    // or a crash would sit on its last frame forever.
    if (!wasReady && this.host.state === 'ready' && this.viewers.size > 0) {
      const mirror = await until(this.openStream(), START_MIRROR_MS)
      if (!mirror.settled) {
        this.logger.warn(new Error(
          `dsh-browser: session ${this.sessionId}'s page did not answer the mirror request; `
          + 'the browser is ready without it',
        ))
      }
    }
  }

  /**
   * Give this conversation an active page when it has none.
   *
   * A conversation that joins a browser another one started has no page of its
   * own: the page the browser came up on belongs to whoever asked for it. It
   * gets a page the first time it asks to do something, which is also the first
   * moment the page can be attributed to it.
   */
  private async adoptIfUnset(): Promise<void> {
    if (this.page !== undefined) return
    const running = this.host.pages()
    const mine = running.find(page => {
      const targetId = this.pageIds.get(page)
      return targetId !== undefined && this.host.owns(this.sessionId, targetId)
    })
    if (mine !== undefined) {
      await this.adopt(mine)
      return
    }
    // Nobody has a claim on the page the browser started with — not even the
    // conversation that started it, which claims it in `start`. Taking it here is
    // what makes the first conversation to ask work on a page that exists.
    const unclaimed = running.find(page => {
      const targetId = this.pageIds.get(page)
      return targetId === undefined || this.host.ownerOf(targetId) === undefined
    })
    if (unclaimed !== undefined) await this.adopt(unclaimed)
  }

  /**
   * Stop what the page is doing, for a call that was cancelled.
   *
   * A navigation still in flight is stopped and a script still executing is
   * terminated, because the call that started them has given up: left alone,
   * the page stays busy and the next call inherits work nobody is waiting for.
   * A browser that answers neither is not one the next call can use either, so
   * it is dropped and the call after it starts a fresh one — the alternative is
   * a browser that hangs every call from here on, which is what closing the
   * window by hand was the only way out of.
   * @returns after the browser has been told to stop, or has been dropped.
   */
  async interrupt(): Promise<void> {
    const cdp = this.cdp
    if (cdp === undefined) return
    const [loading, script] = await Promise.all([
      until(cdp.send('Page.stopLoading'), INTERRUPT_QUIET_MS),
      until(cdp.send('Runtime.terminateExecution'), INTERRUPT_QUIET_MS),
    ])
    if (loading.settled || script.settled) return
    this.logger.warn(new Error(
      `dsh-browser: session ${this.sessionId}'s browser did not answer after a cancelled call; dropping it`,
    ))
    // The browser is the shared thing, so a wedged process is dropped for every
    // conversation on it rather than left behind as a trap for the next one.
    await this.host.close()
    this.reason = UNREACHABLE_REASON
    this.setState('closed')
  }

  /**
   * Subscribe a viewer to the active page. The first subscriber starts the
   * stream, the last one leaving stops it.
   *
   * This is the un-named subscription: a viewer that names no page watches what
   * the tools act on, which is what the pane did before tabs named their page.
   * A pane that names one subscribes with {@link addPageViewer} instead.
   * @param listener - receives every frame while subscribed.
   * @returns unsubscribe callback.
   */
  addViewer(listener: FrameListener): () => void {
    this.viewers.add(listener)
    if (this.viewers.size === 1) void this.openStreamForViewers()
    return () => {
      this.viewers.delete(listener)
      if (this.viewers.size === 0) void this.closeStream()
    }
  }

  /**
   * Subscribe a viewer to one page, named by its CDP target id.
   *
   * The page must already exist — a viewer names a page the tab list reported,
   * and nothing here starts a browser to go looking for one. Two viewers of the
   * same page share one screen cast; the first one in starts it, the last one
   * out stops it and drops the session the mirror attached on.
   * @param listener - receives every frame of this page while subscribed.
   * @param targetId - the page's CDP target id, as the tab list reports it.
   * @returns unsubscribe callback.
   * @throws {Error} when no page by that id exists.
   */
  async addPageViewer(listener: FrameListener, targetId: string): Promise<() => void> {
    const existing = this.mirrors.get(targetId)
    if (existing !== undefined) {
      existing.viewers.add(listener)
      return this.pageViewerDisposer(existing, targetId, listener)
    }
    const mirror: PageMirror = {
      cdp: undefined as unknown as CDPSession,
      stop: async () => {},
      viewers: new Set<FrameListener>([listener]),
    }
    this.mirrors.set(targetId, mirror)
    try {
      await this.attachMirrorStream(targetId, mirror)
    } catch (error) {
      this.mirrors.delete(targetId)
      throw error
    }
    return this.pageViewerDisposer(mirror, targetId, listener)
  }

  /** The unsubscribe callback of one page viewer: last out closes the mirror. */
  private pageViewerDisposer(mirror: PageMirror, targetId: string, listener: FrameListener): () => void {
    return () => {
      mirror.viewers.delete(listener)
      if (mirror.viewers.size === 0 && this.mirrors.get(targetId) === mirror) {
        void this.closeMirror(targetId)
      }
    }
  }

  /** Attach a mirror's CDP session and screen cast, replacing any stream it had. */
  private async attachMirrorStream(targetId: string, mirror: PageMirror): Promise<void> {
    const page = this.pageByTargetId(targetId)
    if (page === undefined) {
      throw new Error(`dsh-browser: session ${this.sessionId} has no page ${targetId}`)
    }
    const context = this.session?.context
    if (context === undefined) throw new Error(this.unusable())
    const cdp = await context.newCDPSession(page)
    mirror.cdp = cdp
    await mirror.stop().catch(() => {})
    mirror.stop = await startScreencast(
      cdp,
      {
        quality: this.config.quality,
        maxWidth: this.config.maxWidth,
        maxHeight: this.config.maxHeight,
        everyNthFrame: this.config.everyNthFrame,
      },
      frame => { for (const viewer of mirror.viewers) viewer(frame) },
      (error: unknown) => {
        // A refused acknowledgement is the one failure that silently ends the
        // stream; nothing else observes it, so it is reported here.
        this.logger.warn(error instanceof Error ? error : new Error(String(error)))
      },
    )
  }

  /** Close one page's mirror: its last viewer left, or the page went away. */
  private async closeMirror(targetId: string): Promise<void> {
    const mirror = this.mirrors.get(targetId)
    if (mirror === undefined) return
    this.mirrors.delete(targetId)
    await mirror.stop().catch(() => {})
    await mirror.cdp.detach().catch(() => {})
  }

  /** Drop one page's mirror without ceremony: the page it watched is gone. */
  private dropMirror(targetId: string | undefined): void {
    if (targetId === undefined) return
    const mirror = this.mirrors.get(targetId)
    if (mirror === undefined) return
    this.mirrors.delete(targetId)
    void mirror.stop().catch(() => {})
  }

  /**
   * The page that answers to a CDP target id, if this conversation owns it.
   *
   * Ownership is enforced here rather than at each caller: on a shared browser a
   * target id is only unique inside the process, so every path that turns an id
   * into a page — a tool's `targetId`, a pane's page address, a close — has to
   * ask the same question. A page another conversation opened is a page this one
   * cannot see, name, or act on.
   * @param targetId - the page's CDP target id.
   * @returns the page, or `undefined` when this conversation does not own it.
   */
  private pageByTargetId(targetId: string): Page | undefined {
    const page = this.host.pageById(targetId)
    if (page === undefined) return undefined
    if (!this.host.owns(this.sessionId, targetId)) return undefined
    return page
  }

  /**
   * Answer a dialog a page opened, and remember what it asked.
   *
   * Nothing is left open. A page waiting on an answer runs no script, renders
   * nothing, and answers no protocol call that needs its main thread, so an
   * unanswered dialog is a browser that looks wedged for every call behind it —
   * which is why Playwright dismisses unhandled dialogs on its own, silently.
   * This does the same thing, in the open: the answer is the one the call
   * declared when it declared one, the answer that changes nothing otherwise,
   * and either way the result says a dialog appeared.
   * @param dialog - the dialog the page opened.
   */
  private answerDialog(dialog: Dialog): void {
    const policy = this.policies.at(-1)
    const accepted = policy?.action === 'accept'
    const opening = {
      type: dialog.type(),
      message: dialog.message(),
      defaultValue: dialog.defaultValue(),
    }
    const answer = accepted ? policy?.text ?? opening.defaultValue : ''
    // The page is blocked until this lands, and it is the page's to receive
    // rather than this code's to wait for: a rejection here is the dialog
    // having been taken away by something else, which the report still names.
    void (accepted ? dialog.accept(policy?.text) : dialog.dismiss()).catch(() => {})
    this.dialogs.push({
      ...opening,
      handled: accepted ? 'accepted' : 'dismissed',
      // Only a prompt is answered *with* something; an accepted alert or
      // confirm carries no text, and printing one would invent it.
      ...accepted && opening.type === 'prompt' ? { answer } : {},
    })
  }

  /**
   * Mark where one tool call begins, for the dialogs that may already be open.
   *
   * A dialog is answered the instant it appears, so one the pane's own user
   * opened is in the buffer before any tool call has run; without this the next
   * call reports it as the dialog *it* met. Moving the buffer aside at the
   * call's start is what lets the result say "this one was already open".
   *
   * Called by every path that later drains the buffer — the acting calls
   * through `underPolicy`, and the reading calls that report dialogs of their
   * own. A call that never drains leaves the buffer alone, which is harmless:
   * the next call that drains marks it then.
   */
  private beginCall(): void {
    if (this.dialogs.length === 0) return
    this.dialogsEarlier.push(...this.dialogs.map(dialog => ({ ...dialog, earlier: true })))
    this.dialogs = []
  }

  /**
   * The dialogs the pages have answered since this was last called.
   * @returns what each page asked and how it was answered, earliest first, with
   * the ones that were already open when the call began marked as such.
   */
  takeDialogs(): readonly DialogReport[] {
    const taken = [...this.dialogsEarlier, ...this.dialogs]
    this.dialogsEarlier = []
    this.dialogs = []
    return taken
  }

  /**
   * What the current document has said about itself.
   *
   * The reading half of the console listener: the entries were already collected
   * as they happened, so this is a filter and a page identity rather than a
   * protocol call — and it never starts a browser, because the question is about
   * a page that exists.
   *
   * The newest entries are the ones kept when a caller asks for fewer than
   * matched, because the last thing a page said before it went quiet is what
   * explains the quiet.
   * @param options - which levels to keep, a substring to match, and how many entries to return.
   * @returns the entries, how much of the buffer they are, and which page they came from.
   * @throws {Error} when nothing is open to read.
   */
  async pageConsole(options: {
    levels?: readonly string[]
    filter?: string
    limit?: number
  } = {}): Promise<ConsoleReport> {
    const page = this.page
    if (page === undefined) {
      throw new Error(
        'dsh-browser: nothing is open to read a console from; open an address with browser_navigate first',
      )
    }
    const wanted = options.levels === undefined || options.levels.length === 0
      ? undefined
      : new Set(options.levels.map(level => level.toLowerCase()))
    const needle = options.filter === undefined ? undefined : options.filter.toLowerCase()
    const matched = this.said.filter((entry) => {
      if (wanted !== undefined && !wanted.has(entry.level)) return false
      return needle === undefined || entry.message.toLowerCase().includes(needle)
    })
    const limit = Math.max(1, Math.floor(options.limit ?? CONSOLE_LIMIT))
    const state = await this.stateOf(page)
    return {
      entries: matched.slice(-limit),
      matched: matched.length,
      total: this.said.length,
      dropped: this.dropped,
      url: state.url,
      title: state.title,
    }
  }

  /**
   * Start collecting what the page says about itself.
   *
   * Subscribed rather than asked: these events have to be caught as they happen,
   * because the failure worth explaining is the one that leaves no other trace —
   * a script that throws while the document loads has already thrown by the time
   * any tool could ask about it. The protocol only sends them to a client that
   * enabled the domains first, so both enables happen here, at attach time.
   *
   * Neither enable is awaited into the caller's path: a page that does not answer
   * one is a page with an empty console, which is exactly what a page that said
   * nothing looks like.
   * @param cdp - the session attached to the page.
   */
  private async listenToConsole(cdp: CDPSession): Promise<void> {
    this.forgetSaid()
    cdp.on('Runtime.consoleAPICalled', (event: unknown) => { this.keep(readConsoleCall(event)) })
    cdp.on('Runtime.exceptionThrown', (event: unknown) => { this.keep(readExceptionThrown(event)) })
    cdp.on('Log.entryAdded', (event: unknown) => { this.keep(readLogEntry(event)) })
    await Promise.all([
      cdp.send('Runtime.enable').catch(() => undefined),
      cdp.send('Log.enable').catch(() => undefined),
    ])
  }

  /** Forget what the page said: a new document has its own console. */
  private forgetSaid(): void {
    this.said = []
    this.dropped = 0
  }

  /**
   * Keep one entry, and count what the buffer could not hold.
   * @param entry - the entry to keep, or `undefined` when the event said nothing readable.
   */
  private keep(entry: ConsoleEntry | undefined): void {
    if (entry === undefined) return
    this.said.push(entry)
    if (this.said.length <= CONSOLE_LIMIT) return
    this.said.shift()
    this.dropped += 1
  }

  /**
   * Run one call under the dialog policy it declared.
   * @param policy - the answer to give a dialog that opens while the call runs.
   * @param work - the call itself, from its first protocol call to its report.
   * @returns what the call produced.
   */
  private async underPolicy<T>(policy: DialogPolicy | undefined, work: () => Promise<T>): Promise<T> {
    // The dialogs already in the buffer are not this call's to claim.
    this.beginCall()
    this.policies.push(policy ?? { action: 'dismiss' })
    // A page that appears while this call runs is this conversation's: the
    // protocol says nothing about who opened a page, so the action in flight is
    // the whole of the attribution.
    this.host.beginAction(this.sessionId)
    try {
      return await work()
    } finally {
      this.policies.pop()
      this.host.endAction(this.sessionId)
    }
  }

  /**
   * Open an address in the active page and report what the page became.
   *
   * Asking for an address is asking for a page to put it in: when this
   * conversation has none — it joined a browser another conversation started, or
   * it closed the last page of a shared one — one is opened and taken, which is
   * what `browser_tabs({ action: 'open' })` does. Refusing here only reached the
   * caller as "the browser is ready" beside a failure, which is a contradiction.
   * @param url - absolute address to load.
   * @param options - how to answer a dialog the navigation opens, such as the
   * `beforeunload` a page about to be left shows.
   * @returns where the page landed, and what changed to get there.
   */
  async navigate(url: string, options: { dialog?: DialogPolicy } = {}): Promise<ActionReport> {
    return await this.underPolicy(options.dialog, async () => {
      const page = await this.pageToActOn()
      const before = await this.stateOf(page)
      this.invalidateViewport(page)
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
      this.publish()
      return await this.settle(before, {})
    })
  }

  /**
   * The page a call acts on, opening one when this conversation has none.
   *
   * A running browser is not a page this conversation holds: on a shared process
   * the pages belong to the conversations that opened them, and a browser whose
   * last page this conversation closed has nothing left for it. Opening one here
   * reuses the same path the pane's own tab does — `context.newPage()` under the
   * action in flight, which is what attributes the page to this conversation
   * (see `SharedBrowser.pageOwner`), then adoption, which names it, claims it,
   * and publishes it to the tab list.
   * @returns the page the call acts on.
   * @throws {Error} when the browser is not running and cannot be started.
   */
  private async pageToActOn(): Promise<Page> {
    await this.ensure()
    if (this.page !== undefined) return this.page
    const context = this.session?.context
    if (context === undefined) throw new Error(this.unusable())
    const page = await context.newPage()
    await this.adopt(page)
    return this.requirePage()
  }

  /** Reload the active page. */
  async reload(): Promise<void> {
    await this.ensure()
    const page = this.requirePage()
    this.invalidateViewport(page)
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 })
    this.publish()
  }

  /**
   * Capture the active page, the whole of it, or one element.
   *
   * A viewport capture is what a person looking at the window sees. `fullPage`
   * is the document, which is what a page taller than the window needs — the
   * reference runtime offers the same option (`screenshot({ fullPage })`), and
   * for the same reason: judging a layout from the part of it that happens to be
   * on screen is guesswork. A `target` captures the element itself, addressed
   * the same way an action addresses one, which is the feature its own
   * coordinate-only element capture lacks.
   *
   * Every capture is a page-space clip with `captureBeyondViewport`, because
   * that is what the protocol needs to reach anything below the fold and it does
   * so without scrolling: measured 2026-09-29, the clip is in page pixels and is
   * taken at the same bytes whatever the current scroll is.
   * @param options - the whole document instead of the viewport, or one element.
   * @returns the encoded image, the size it was taken at, and the element when one was named.
   * @throws {Error} when a target names no element or several, or has no box.
   */
  async screenshot(options: { fullPage?: boolean; target?: ElementTarget } = {}): Promise<Screenshot> {
    // This call reports dialogs of its own (the tool drains them), so where it
    // begins is where the ones already in the buffer stop being its.
    this.beginCall()
    await this.ensure()
    const cdp = this.cdpSession()
    if (options.target !== undefined) {
      const found = await this.resolveElement(options.target)
      const box = await this.boxOf(cdp, found)
      const jpeg = await this.capture(cdp, box)
      return {
        jpeg,
        width: wholePixels(box.width),
        height: wholePixels(box.height),
        element: { role: found.role, name: found.name },
      }
    }
    const metrics = await cdp.send('Page.getLayoutMetrics') as {
      cssVisualViewport?: { clientWidth?: number; clientHeight?: number }
      cssContentSize?: { width?: number; height?: number }
    }
    if (options.fullPage === true) {
      const size = {
        x: 0,
        y: 0,
        width: Math.max(1, Math.ceil(metrics.cssContentSize?.width ?? 0)),
        height: Math.max(1, Math.ceil(metrics.cssContentSize?.height ?? 0)),
      }
      return {
        jpeg: await this.capture(cdp, size),
        width: wholePixels(size.width),
        height: wholePixels(size.height),
      }
    }
    const view = {
      width: wholePixels(metrics.cssVisualViewport?.clientWidth ?? 0),
      height: wholePixels(metrics.cssVisualViewport?.clientHeight ?? 0),
    }
    const captured = await cdp.send('Page.captureScreenshot', {
      format: 'jpeg',
      quality: this.config.quality,
    }) as { data: string }
    return { jpeg: Buffer.from(captured.data, 'base64'), width: view.width, height: view.height }
  }

  /**
   * Capture one rectangle of the page.
   * @param cdp - session attached to the active page.
   * @param clip - the rectangle, in the page's own CSS pixels.
   * @returns the encoded image.
   */
  private async capture(cdp: CDPSession, clip: PageBox): Promise<Buffer> {
    const captured = await cdp.send('Page.captureScreenshot', {
      format: 'jpeg',
      quality: this.config.quality,
      clip: { ...clip, scale: 1 },
      captureBeyondViewport: true,
    }) as { data: string }
    return Buffer.from(captured.data, 'base64')
  }

  /**
   * The rectangle the page says an element occupies.
   * @param cdp - session attached to the active page.
   * @param target - the element to measure.
   * @returns the rectangle in page pixels.
   * @throws {Error} when the element has no box in the page.
   */
  private async boxOf(cdp: CDPSession, target: RefTarget): Promise<PageBox> {
    const resolved = await cdp.send('DOM.resolveNode', { backendNodeId: target.backendNodeId })
      .catch(() => undefined) as { object?: { objectId?: string } } | undefined
    const objectId = resolved?.object?.objectId
    if (objectId === undefined) throw boxlessError(target)
    const answer = await cdp.send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: clipProbe(),
      returnByValue: true,
    }).catch(() => undefined) as { result?: { value?: unknown } } | undefined
    const box = readClip(answer?.result?.value)
    if (box === undefined) throw boxlessError(target)
    return box
  }

  /**
   * Evaluate an expression in the active page and return its value.
   * @param expression - JavaScript source evaluated as an expression.
   * @param options - how to answer a dialog the expression opens, which a
   * script that clicks a button on `confirm`-guarded page does.
   * @returns the value, decoded when it is JSON-representable.
   * @throws {Error} when the page throws or the value cannot be decoded.
   */
  async evaluate(expression: string, options: { dialog?: DialogPolicy } = {}): Promise<unknown> {
    return await this.underPolicy(options.dialog, async () => {
      await this.ensure()
      return await this.evaluateIn(this.cdpSession(), expression)
    })
  }

  /**
   * Wait for the page to reach a state, then report whether it did.
   *
   * A page that is starting an engine, connecting a socket, or loading a
   * scenario takes seconds to become ready, and nothing about that is a
   * mutation of the document the caller just touched — so this asks the page the
   * same question repeatedly instead of guessing a length of time. Each ask is
   * the locator resolution an action uses, which is why the words are the same:
   * what a wait can match is what a click can name.
   *
   * The page is watched from before the first ask, so the changes a wait reports
   * are the page's own answer to "what happened while I waited".
   * @param condition - an element to appear, an address to contain something, or
   * plainly a length of time.
   * @param options - the budget, how often to ask, and how to answer a dialog the
   * page opens while waiting.
   * @returns whether the condition held, and what the page looked like either way.
   * @throws {Error} when nothing is open to wait on, or the page refuses a selector.
   */
  async wait(
    condition: WaitCondition,
    options: { timeoutMs: number; pollMs?: number; dialog?: DialogPolicy },
  ): Promise<WaitReport> {
    return await this.underPolicy(options.dialog, async () => {
      const page = this.page
      if (page === undefined) {
        throw new Error(
          'dsh-browser: nothing is open to wait on; open an address with browser_navigate first',
        )
      }
      const pollMs = Math.max(1, options.pollMs ?? WAIT_POLL_MS)
      const started = Date.now()
      const watch = this.cdp === undefined ? undefined : await this.armSettle(this.cdp, page)
      let matched = false
      let element: ElementRef | undefined
      let matches: number | undefined
      let disabled: number | undefined
      let visible: number | undefined
      let attributeValue: string | undefined
      if (condition.timeMs !== undefined) {
        await sleep(Math.min(condition.timeMs, options.timeoutMs))
        matched = true
      } else {
        const deadline = started + options.timeoutMs
        for (;;) {
          const answered = await this.conditionHolds(condition)
          matches = answered.matches
          disabled = answered.disabled
          visible = answered.visible
          attributeValue = answered.attributeValue
          if (answered.held) {
            matched = true
            element = answered.element
            break
          }
          // The condition is asked before the deadline is read, so one that
          // becomes true at the last moment is still reported as matched.
          if (Date.now() >= deadline) break
          await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())))
        }
      }
      const record = watch === undefined ? undefined : await this.readSettle(watch)
      const after = await this.stateOf(page)
      const changes = record?.changes ?? []
      const omitted = record?.omitted ?? 0
      return {
        matched,
        waitedMs: Date.now() - started,
        url: after.url,
        title: after.title,
        ...element === undefined ? {} : { element },
        ...matches === undefined ? {} : { matches },
        // Only when it did not hold: with the wait over, the count is what says
        // the element the caller waited for is there and merely unusable.
        ...matched || disabled === undefined || disabled === 0 ? {} : { disabled },
        // Same shape for a hidden wait: the count is what says the element is
        // there and something is still drawing it.
        ...matched || visible === undefined || visible === 0 ? {} : { visible },
        // The attribute is reported on both outcomes: the value is the answer,
        // and a timeout without it sends the caller to the element when the
        // attribute was the fact being waited for.
        ...attributeValue === undefined ? {} : { attributeValue },
        ...changes.length === 0 ? {} : { changes },
        ...omitted === 0 ? {} : { changesOmitted: omitted },
      }
    })
  }

  /**
   * Whether a wait's condition holds right now.
   *
   * The states are asked in one order on purpose: an address first (it needs no
   * tree), then the element's own states, then the plain "is it there". Each
   * element state reports the count alongside its answer, because a timeout has
   * to say whether the page still has the element and merely keeps showing it.
   * @param condition - an element to appear, go away, stop being drawn, or change
   * one attribute, an address to contain something, or a length of time.
   * @returns whether it holds, the element that satisfied it, how many matched,
   * how many of those are disabled or still drawn, and the attribute's value.
   * @throws {Error} when the page refuses a selector.
   */
  private async conditionHolds(
    condition: WaitCondition,
  ): Promise<{
    held: boolean
    element?: ElementRef
    matches?: number
    disabled?: number
    visible?: number
    attributeValue?: string
  }> {
    if (condition.url !== undefined) {
      const url = this.requirePage().url()
      return { held: url.toLowerCase().includes(condition.url.toLowerCase()) }
    }
    // A condition with neither an address nor a locator is a fixed wait, which
    // the caller never reaches here.
    if (condition.locator === undefined) return { held: true }
    const locator = condition.locator
    const candidates = await this.locate(locator)
    // "Gone" is a fact about the list, not about an element: with an index it
    // means the list no longer reaches that position, which is the same answer
    // as "the element that used to be there is not".
    if (condition.absent === true) {
      const still = locator.index === undefined
        ? candidates[0]
        : indexedCandidate(candidates, locator)
      return {
        held: still === undefined,
        matches: candidates.length,
        ...still === undefined ? {} : { element: { role: still.role, name: still.name } },
      }
    }
    if (condition.hidden === true) return await this.hiddenState(locator, candidates)
    if (condition.attribute !== undefined) {
      return await this.attributeState(condition.attribute, locator, candidates)
    }
    // An index narrows "a match" to the one element the caller named: the
    // others being on the page says nothing about it. `matches` still reports
    // the whole list, so a timeout can say how many the page had instead of
    // only that the one asked for is missing.
    if (locator.index !== undefined) {
      const picked = indexedCandidate(candidates, locator)
      const answered = picked === undefined
        ? {}
        : { element: { role: picked.role, name: picked.name } }
      if (condition.enabled !== true) {
        return { held: picked !== undefined, matches: candidates.length, ...answered }
      }
      if (picked === undefined) return { held: false, matches: candidates.length }
      const refused = await refusesPress(this.cdpSession(), picked.backendNodeId)
      return {
        held: !refused,
        matches: candidates.length,
        ...refused ? { disabled: 1 } : answered,
      }
    }
    if (condition.enabled !== true) {
      const first = candidates[0]
      return {
        held: candidates.length > 0,
        matches: candidates.length,
        ...first === undefined ? {} : { element: { role: first.role, name: first.name } },
      }
    }
    // "On the page" and "usable" are different questions, and only the page can
    // answer the second one. A candidate the page says is disabled is not what
    // was waited for; how many there were is carried back so a timeout can say
    // "it is there, it is just not usable yet" instead of "nothing matched".
    const cdp = this.cdpSession()
    let disabled = 0
    for (const candidate of candidates) {
      if (await refusesPress(cdp, candidate.backendNodeId)) {
        disabled += 1
        continue
      }
      return {
        held: true,
        matches: candidates.length,
        element: { role: candidate.role, name: candidate.name },
      }
    }
    return {
      held: false,
      matches: candidates.length,
      ...disabled === 0 ? {} : { disabled },
    }
  }

  /**
   * Whether every element a locator names has stopped being drawn.
   *
   * With an index only the element at that position is asked about, and a
   * position the list no longer has answers "hidden" the same way a removed
   * element does. Without one, the condition is over when *no* candidate is
   * visible — the page still holding the element in the DOM is exactly the case
   * this condition exists for, so the match count says nothing on its own.
   * Only the page answering "it is not drawn" counts as hidden: an answer that
   * never arrived (a node replaced between the tree read and the question) is
   * asked again on the next poll, because reporting an element hidden while it
   * is on screen is the more expensive mistake.
   * @param locator - the element the caller named.
   * @param candidates - what the locator matched this time.
   * @returns whether none of them is drawn, how many matched, and how many are drawn.
   */
  private async hiddenState(
    locator: Locator,
    candidates: readonly Located[],
  ): Promise<{ held: boolean; element?: ElementRef; matches?: number; visible?: number }> {
    const picked = locator.index === undefined ? undefined : indexedCandidate(candidates, locator)
    const targets: readonly Located[] = locator.index === undefined
      ? candidates
      : picked === undefined ? [] : [picked]
    if (targets.length === 0) return { held: true, matches: candidates.length }
    const cdp = this.cdpSession()
    let visible = 0
    let firstVisible: Located | undefined
    for (const candidate of targets) {
      // `false` is the page saying it is not drawn; `true` and no answer at all
      // both keep the wait going.
      if (await this.askElement(cdp, candidate, hiddenProbe()) === false) continue
      visible += 1
      firstVisible ??= candidate
    }
    return {
      held: visible === 0,
      matches: candidates.length,
      ...firstVisible === undefined ? {} : {
        visible,
        element: { role: firstVisible.role, name: firstVisible.name },
      },
    }
  }

  /**
   * Whether one attribute of the element a locator names is in the asked-for shape.
   *
   * Several matches without an index are treated the way `enabled` treats them:
   * the condition is satisfied when *one* of them satisfies it, and the one that
   * did is reported. That is the only reading that fits a wait — "some control
   * with this name now says https" — and it is why a timeout carries the count
   * and the first value read, so the caller can see what the page actually had.
   * @param condition - the attribute name and the rules its value must satisfy.
   * @param locator - the element the caller named.
   * @param candidates - what the locator matched this time.
   * @returns whether it holds, the element that satisfied it, how many matched,
   * and the first attribute value the page reported.
   */
  private async attributeState(
    condition: AttributeCondition,
    locator: Locator,
    candidates: readonly Located[],
  ): Promise<{ held: boolean; element?: ElementRef; matches?: number; attributeValue?: string }> {
    const picked = locator.index === undefined ? undefined : indexedCandidate(candidates, locator)
    if (locator.index !== undefined && picked === undefined) {
      return { held: false, matches: candidates.length }
    }
    const targets: readonly Located[] = locator.index === undefined
      ? candidates
      : picked === undefined ? [] : [picked]
    const cdp = this.cdpSession()
    let first: { readonly candidate: Located; readonly value: string | null } | undefined
    for (const candidate of targets) {
      const said = await this.askElement(cdp, candidate, attributeProbe(condition.name))
      const value = typeof said === 'string' ? said : null
      if (first === undefined) first = { candidate, value }
      if (!attributeHolds(value, condition)) continue
      return {
        held: true,
        matches: candidates.length,
        element: { role: candidate.role, name: candidate.name },
        ...value === null ? {} : { attributeValue: value },
      }
    }
    return {
      held: false,
      matches: candidates.length,
      ...first === undefined || first.value === null ? {} : { attributeValue: first.value },
    }
  }

  /**
   * Read the active page as an accessibility tree.
   *
   * Refs keep whatever label the page already gave them, so a ref from an
   * earlier snapshot of this page still names the same element; only a page that
   * goes away clears them. The budget, the depth limit, and a target subtree are
   * what keep a large page from spending the conversation's context on itself,
   * and a query is the sharper form of the same thing: printing the paths to the
   * lines that answer a question instead of the whole page.
   * @param options - a subtree to print, how deep to print it, a query to keep
   * only what answers it, and whether to print each element's box.
   * @returns the tree as text, the refs it used, and the page geometry.
   * @throws {Error} when a target names nothing on the page, or a query is not
   * a usable expression.
   */
  async snapshot(options: {
    target?: string
    depth?: number
    find?: string
    boxes?: boolean
  } = {}): Promise<PageSnapshot> {
    // The tool that calls this reports the dialogs the page answered, so this
    // is where the ones already open stop being this call's.
    this.beginCall()
    await this.ensure()
    const cdp = this.cdpSession()
    const ignore = await this.ignoredNodes(cdp)
    const target: SnapshotTarget | undefined = options.target === undefined
      ? undefined
      : await this.resolveTarget(cdp, options.target)
    const nodes = await this.fullTree(cdp)
    const attributes = listOf(this.config.snapshotAttributes)
    const query = options.find === undefined ? undefined : parseQuery(options.find)
    const shared: SnapshotOptions = {
      ...attributes.length === 0 ? {} : { attributes },
      ...target === undefined ? {} : { target },
      ...options.depth === undefined ? {} : { depth: options.depth },
      ...ignore.size === 0 ? {} : { ignore },
      ...query === undefined ? {} : { find: query },
    }
    const boxes = options.boxes === true ? await this.boxesFor(cdp, nodes, shared) : undefined
    const snapshot = formatAxTree(nodes, {
      maxNodes: this.config.snapshotNodes,
      labels: this.labels,
      ...shared,
      ...boxes === undefined ? {} : { boxes },
    })
    // A query nobody answered is the second shape of the same dead end a click
    // hits: the words are in the markup and not in the tree, because the element
    // that says them is hidden until something is hovered. The sentence is added
    // to the text the snapshot returns (and so to the file when it is written
    // out) rather than to the tool's framing, because it is a fact about the page.
    const hidden = options.find !== undefined && snapshot.matched === 0
      ? hiddenNote(await this.hiddenMatches(hiddenQueryOfFind(options.find)))
      : ''
    const text = hidden === '' ? snapshot.text : `${snapshot.text}\n\n${hidden}`
    const metrics = await cdp.send('Page.getLayoutMetrics')
    return { ...snapshot, text, info: pageInfoFromMetrics(metrics) }
  }

  /**
   * Where the elements a snapshot will print sit in the viewport.
   *
   * Which elements print is decided by the same rules as the text is, so it is
   * asked of the formatter rather than guessed again here — with a throwaway
   * label registry, because a question about geometry must not spend the page's
   * refs on itself. The box comes from `DOM.getContentQuads`, the call the click
   * path measured as returning the frame's viewport pixels, so a line's numbers
   * and a click's point are in the same space.
   * @param cdp - session attached to the active page.
   * @param nodes - the accessibility tree the snapshot will print.
   * @param plan - the rest of the options the snapshot was asked for.
   * @returns a box per DOM node that reported one.
   */
  private async boxesFor(
    cdp: CDPSession,
    nodes: readonly AxNode[],
    plan: SnapshotOptions,
  ): Promise<ReadonlyMap<number, Box>> {
    const planned = formatAxTree(nodes, { ...plan, labels: new RefLabels() })
    const boxes = new Map<number, Box>()
    await Promise.all([...new Set(planned.refs.values())].map(async (backendNodeId) => {
      const answer = await cdp.send('DOM.getContentQuads', { backendNodeId })
        .catch(() => undefined) as { quads?: readonly (readonly number[])[] } | undefined
      const box = boundingBoxOf(answer?.quads?.[0])
      if (box !== undefined) boxes.set(backendNodeId, box)
    }))
    return boxes
  }

  /**
   * The elements the page asked to keep out of a snapshot.
   *
   * A site can mark what is decoration, or what the plugin should never print,
   * with a selector the configuration names; those DOM nodes are resolved to the
   * accessibility nodes behind them once per snapshot, which costs two protocol
   * calls when nothing matches and one per match when something does.
   * @param cdp - session attached to the active page.
   * @returns the backend node ids to drop.
   */
  private async ignoredNodes(cdp: CDPSession): Promise<ReadonlySet<number>> {
    const ignored = new Set<number>()
    const selectors = listOf(this.config.snapshotIgnore)
    if (selectors.length === 0) return ignored
    for (const selector of selectors) {
      for (const objectId of await this.matchesInPage(cdp, selector)) {
        // The formatter drops a marked node together with everything below it,
        // so this walk only has to name the marked element itself; `pierce`
        // collects the rest of its subtree anyway, which is the same statement
        // the drop makes and cannot drift from it.
        const described = await cdp.send('DOM.describeNode', { objectId, depth: -1, pierce: true })
          .catch(() => undefined) as { node?: DomNode } | undefined
        const walk = (node: DomNode | undefined): void => {
          if (node === undefined) return
          if (node.backendNodeId !== undefined) ignored.add(node.backendNodeId)
          for (const child of node.children ?? []) walk(child)
        }
        walk(described?.node)
      }
    }
    return ignored
  }

  /**
   * Resolve what a snapshot's `target` names.
   * @param cdp - session attached to the active page.
   * @param target - a ref this page handed out, or a CSS selector.
   * @returns the DOM node to print from.
   * @throws {Error} when the ref is unknown or the selector matches nothing.
   */
  private async resolveTarget(cdp: CDPSession, target: string): Promise<SnapshotTarget> {
    const known = this.labels.targetOf(target)
    if (known !== undefined) return { backendNodeId: known.backendNodeId, described: target }
    // A ref-shaped name that this page never handed out is a stale ref, not a
    // selector; saying so is more use than "no element matches e9".
    if (/^e\d+$/.test(target)) {
      throw new Error(
        `dsh-browser: ${target} is not a ref from a snapshot of the current page; `
        + 'call browser_snapshot and use a ref from its result',
      )
    }
    // The page's own walk, the same one a click's selector uses, so a target
    // reaches an open shadow root and a same-origin frame — both of which the
    // tree this narrows already prints. Several names one rather than refusing:
    // a CSS selector means the first match everywhere else in the platform, and
    // reading a subtree is not an act on the wrong element.
    const [first] = await this.matchesInPage(cdp, target)
    const described = first === undefined
      ? undefined
      : await cdp.send('DOM.describeNode', { objectId: first }).catch(() => undefined) as
        { node?: DomNode } | undefined
    if (described?.node?.backendNodeId === undefined) {
      throw new Error(`dsh-browser: no element matches ${target}; check the selector, or take a full snapshot and use a ref`)
    }
    return { backendNodeId: described.node.backendNodeId, described: target }
  }

  /**
   * Click the element a ref names, with real mouse events.
   *
   * The events are dispatched through the same input channel a viewer's clicks
   * use, which is what makes them trusted: a site that ignores a synthetic
   * `element.click()` accepts these. The page is asked where the element is and
   * what a press there would reach, and a press the page says would be received
   * by something else is refused rather than sent — a click that lands on an
   * overlay changes nothing and used to be reported as a success.
   * @param target - a ref from a snapshot of the current page, or a locator to
   * resolve now.
   * @param options - `force` presses even when the page says something else
   * would receive it; `button` picks which button presses; `double` sends the
   * two press-release pairs a page reads as one double click; `dialog` answers
   * a dialog the click opens.
   * @returns the element that was clicked, where the page ended up, and what changed.
   * @throws {Error} when the target names no element or several, the element has
   * nothing to click, the page says the element is disabled, or (without `force`)
   * the press would be received by something other than the element.
   */
  async click(
    target: ElementTarget,
    options: { force?: boolean; button?: MouseButton; double?: boolean; dialog?: DialogPolicy } = {},
  ): Promise<ActionReport> {
    return await this.underPolicy(options.dialog, async () => {
      await this.ensure()
      const started = this.page
      const before = await this.stateOf(started)
      const cdp = this.cdpSession()
      const { target: resolved, recovered, result } = await this.actOn(target, async (found) =>
        await this.pressElement(cdp, started, found, {
          ...options.force === undefined ? {} : { force: options.force },
          ...options.button === undefined ? {} : { button: options.button },
          ...options.double === undefined ? {} : { double: options.double },
        }), { hiddenNote: true })
      return await this.settle(before, {
        element: { role: resolved.role, name: resolved.name },
        recovered,
        ...result.obstructed === undefined ? {} : { obstructed: result.obstructed },
      }, result.watch)
    })
  }

  /**
   * Move the pointer over an element, or onto a point, without pressing anything.
   *
   * This is the gesture that is not a click. Pages open hover-only menus, side
   * tool buttons and tooltips on `mouseover`, and nothing else the plugin offers
   * can reach them: `element.click()` is not this gesture, and a press where the
   * menu is about to appear lands on whatever was there before it opened.
   *
   * The element path shares everything a click does before the press — resolve,
   * scroll into view, ask the page where the centre is and what sits there, and
   * settle afterwards — because a pointer that would land on an overlay does not
   * hover the element any more than a press would press it. What it does not do
   * is send `mousePressed` or `mouseReleased`: a hover that clicked would open
   * the menu and immediately choose from it.
   * @param target - a ref from a snapshot, a locator to resolve now, or
   * `undefined` when `options.at` names the point.
   * @param options - `at` is a viewport point in CSS pixels; `force` moves the
   * pointer even when the page says something else is over the element; `dialog`
   * answers a dialog the hover opens.
   * @returns the element the pointer was moved over (when it named one), where
   * the page ended up, and what changed.
   * @throws {Error} when neither an element nor a point was named, both were,
   * the point is outside the viewport, the element has no box, or (without
   * `force`) something else would receive the pointer.
   */
  async hover(
    target: ElementTarget | undefined,
    options: {
      at?: { readonly x: number; readonly y: number }
      force?: boolean
      dialog?: DialogPolicy
    } = {},
  ): Promise<ActionReport> {
    if (target === undefined && options.at === undefined) {
      throw new Error('dsh-browser: a hover needs an element to move the pointer onto, or a point')
    }
    if (target !== undefined && options.at !== undefined) {
      throw new Error(
        'dsh-browser: a hover was given both an element and a point; an element is resolved at the '
        + 'moment of the call and a point is already a place, so pass exactly one of them',
      )
    }
    return await this.underPolicy(options.dialog, async () => {
      await this.ensure()
      const started = this.page
      const before = await this.stateOf(started)
      const cdp = this.cdpSession()
      if (options.at !== undefined) {
        const point = await this.viewportPoint(cdp, options.at)
        // Reported before the event for the same reason a click's is: the pane
        // draws where the pointer went, and that is the point the page was sent.
        await this.announce('hover', point, cdp, started)
        const watch = await this.armSettle(cdp, started)
        await dispatchInput(cdp, { type: 'mouse', action: 'move', x: point.x, y: point.y })
        return await this.settle(before, {}, watch)
      }
      const wanted = target
      if (wanted === undefined) {
        // Unreachable: the guard above refuses a call that named neither, and
        // the point path returned. Spelled out so the two ways to name a place
        // stay two branches rather than one cast.
        throw new Error('dsh-browser: a hover needs an element or a point')
      }
      const { target: resolved, recovered, result } = await this.actOn(
        wanted,
        async (found) => await this.hoverElement(cdp, started, found, {
          ...options.force === undefined ? {} : { force: options.force },
        }),
        { hiddenNote: true },
      )
      return await this.settle(before, {
        element: { role: resolved.role, name: resolved.name },
        recovered,
        ...result.obstructed === undefined ? {} : { obstructed: result.obstructed },
      }, result.watch)
    })
  }

  /**
   * Move the pointer onto the point the page reports for one element.
   *
   * The element half of `hover`, written the way `pressElement` is so the two
   * cannot drift: the same point, the same questions asked before the event, the
   * same observer armed before it. Two things differ. The event is a move, not a
   * press. And a disabled control is not refused: a page drops the *events* on
   * one, which is what makes a press pointless there, while a hover shows
   * whatever its own styling shows — a tooltip or a greyed overlay is exactly
   * what a caller hovers a disabled control to see.
   * @param cdp - session attached to the active page.
   * @param started - the page the hover is about, for a marker's own read.
   * @param found - the element the target resolved to.
   * @param options - `force` moves the pointer even when the page says something
   * else would receive it.
   * @returns where to read what the page did, and what the page said was over the point.
   * @throws {Error} when the element has no box or is outside the viewport, or
   * (without `force`) something else would receive the pointer.
   */
  private async hoverElement(
    cdp: CDPSession,
    started: Page | undefined,
    found: RefTarget,
    options: { force?: boolean } = {},
  ): Promise<{ watch: SettleWatch; obstructed?: ElementRef }> {
    const point = await this.pressPoint(cdp, found)
    if (point.outside) {
      throw new Error(
        `dsh-browser: ${elementName(found)} is outside the viewport even after scrolling it into view, `
        + 'so the pointer has nowhere to land; take a new snapshot and try again',
      )
    }
    if (point.over !== undefined && options.force !== true) {
      const handle = point.over.ref === undefined ? '' : ` [ref=${point.over.ref}]`
      throw new Error(
        `dsh-browser: the pointer would land on ${elementName(point.over)}${handle}, not `
        + `${elementName(found)}; pass force: true to hover anyway, or take a new snapshot of what `
        + 'is over it',
      )
    }
    await this.announce('hover', point, cdp, started)
    // Armed before the event, exactly as a press is: a menu that opens inside
    // the `mouseover` handler has finished by the time the protocol call returns.
    const watch = await this.armSettle(cdp, started)
    await dispatchInput(cdp, { type: 'mouse', action: 'move', x: point.x, y: point.y })
    return { watch, ...point.over === undefined ? {} : { obstructed: point.over } }
  }

  /**
   * A caller's viewport point, checked against the page's own viewport.
   *
   * The coordinate form exists for what no element describes — a canvas, a
   * drag handle drawn by an app — and it is in the space the page's own input is
   * dispatched in, which is what a screenshot's viewport capture shows and what
   * `browser_evaluate`'s `getBoundingClientRect` answers. A point outside it is
   * refused rather than dispatched: the browser would deliver the event to
   * nothing, and the caller would be left waiting for a hover that never
   * happened.
   * @param cdp - session attached to the active page.
   * @param at - the point the caller named, in CSS pixels.
   * @returns the same point, once it is known to be inside the viewport.
   * @throws {Error} when the point is not a finite number or is outside the viewport.
   */
  private async viewportPoint(
    cdp: CDPSession,
    at: { readonly x: number; readonly y: number },
  ): Promise<{ readonly x: number; readonly y: number }> {
    if (!Number.isFinite(at.x) || !Number.isFinite(at.y)) {
      throw new Error(
        `dsh-browser: the point (${String(at.x)}, ${String(at.y)}) is not a pair of numbers, so the `
        + 'pointer would be sent nowhere',
      )
    }
    const size = await this.viewportSize(cdp)
    if (at.x < 0 || at.y < 0 || at.x >= size.width || at.y >= size.height) {
      throw new Error(
        `dsh-browser: the point (${String(at.x)}, ${String(at.y)}) is outside the page's viewport of `
        + `${String(Math.round(size.width))}x${String(Math.round(size.height))} CSS pixels, so the `
        + 'pointer would land nowhere; x and y are viewport pixels — the space a snapshot\'s boxes are '
        + 'in — not document coordinates',
      )
    }
    return { x: at.x, y: at.y }
  }

  /**
   * Press the point the page reports for one element.
   *
   * Shared by the ordinary click and by `mode: 'chooser'`, which has to register
   * its file-chooser listener before the press and then let this run the same
   * trusted gesture every other click uses. The observer is armed here, before
   * the events, so a caller that goes on to change the page after the press
   * (a chooser's `setFiles`) is watched from before the first of it.
   * @param cdp - session attached to the active page.
   * @param started - the page the press is about, for a marker's own read.
   * @param found - the element the target resolved to.
   * @param options - `force` presses even when the page says something else
   * would receive it; `button` picks which button presses; `double` sends the
   * two press-release pairs a page reads as one double click.
   * @returns where to read what the page did, and what the page said was over the point.
   * @throws {Error} when the element has no box, is disabled, is outside the
   * viewport, or (without `force`) something else would receive the press.
   */
  private async pressElement(
    cdp: CDPSession,
    started: Page | undefined,
    found: RefTarget,
    options: { force?: boolean; button?: MouseButton; double?: boolean } = {},
  ): Promise<{ watch: SettleWatch; obstructed?: ElementRef }> {
    const point = await this.pressPoint(cdp, found)
    // Asked before anything is dispatched, and not something `force` can turn
    // off: the page drops the press whatever the caller's intent is, so a
    // "Clicked" here would be the success-shaped lie this whole layer exists
    // to avoid (2026-09-29: a disabled button answered `Clicked button …`,
    // while the sibling refusal for typing has named "it is disabled" since
    // the previous round).
    if (point.disabled) {
      throw new Error(
        `dsh-browser: ${elementName(found)} is disabled, so the page would ignore a press on it and `
        + 'nothing was clicked; wait for the page to enable it, or take a new snapshot and act on an '
        + 'element that can take the press (force does not bypass this, because the press would be '
        + 'dropped either way)',
      )
    }
    if (point.outside) {
      throw new Error(
        `dsh-browser: ${elementName(found)} is outside the viewport even after scrolling it into view, `
        + 'so the click has nowhere to land; take a new snapshot and try again',
      )
    }
    if (point.over !== undefined && options.force !== true) {
      const handle = point.over.ref === undefined ? '' : ` [ref=${point.over.ref}]`
      throw new Error(
        `dsh-browser: the click would be received by ${elementName(point.over)}${handle}, not `
        + `${elementName(found)}; pass force: true to click anyway, or take a new snapshot of what `
        + 'is over it',
      )
    }
    // Armed after the point is known and before the events are dispatched:
    // a page that reacts inside its handler has nothing left to do by the
    // time the protocol call returns.
    const button = options.button ?? 'left'
    // The pane draws this press where it lands. Emitted before the observer
    // is armed, so the read between the observer and the events it watches
    // is the one this click is about, not a viewport measurement.
    await this.announce(options.double === true ? 'double' : 'click', point, cdp, started, button)
    const watch = await this.armSettle(cdp, started)
    // A double click is not two clicks: the second pair carries click count
    // 2, which is the only thing that tells the page the two are one gesture.
    const presses = options.double === true ? 2 : 1
    await dispatchInput(cdp, { type: 'mouse', action: 'move', x: point.x, y: point.y })
    for (let count = 1; count <= presses; count += 1) {
      await dispatchInput(cdp, { type: 'mouse', action: 'down', x: point.x, y: point.y, button, clickCount: count })
      await dispatchInput(cdp, { type: 'mouse', action: 'up', x: point.x, y: point.y, button, clickCount: count })
    }
    return { watch, ...point.over === undefined ? {} : { obstructed: point.over } }
  }

  /**
   * Press a key on whatever the page has focused.
   *
   * This is the keyboard gesture that is not typing: Escape closing a menu that
   * is not in the snapshot, a shortcut a site only answers to by keyboard, Tab
   * walking the focus. Naming no element is the point — moving the focus to type
   * would change which element the page considers active, and that is exactly
   * what the caller is not asking for.
   * @param key - a key name or a chord such as `Escape`, `Tab`, or `Control+A`.
   * @param options - how to answer a dialog the key opens.
   * @returns where the page ended up and what changed.
   * @throws {Error} when the key has no dispatch mapping.
   */
  async press(key: string, options: { dialog?: DialogPolicy } = {}): Promise<ActionReport> {
    return await this.type(undefined, '', { key, ...options })
  }

  /**
   * Type into the element a ref names, or into whatever the page has focused.
   *
   * Text arrives through `Input.insertText`, so it is inserted as characters
   * rather than replayed as keystrokes — which is what makes non-Latin input
   * work. A key is pressed afterwards for fields whose meaning is the Enter
   * that follows. The page is asked after the focus and before the first
   * character whether it will take the text at all, because a control that
   * cannot hold it takes nothing while the report used to say it had been typed.
   *
   * A call with no target types where the focus already is and replaces nothing:
   * there is no element to select the old value of, and guessing one from the
   * document's `activeElement` would be a claim about which element the caller
   * meant.
   *
   * Whether the field is cleared first depends on the mode: typing replaces what
   * the field holds, while a paste goes where the caret is. A paste that cleared
   * the editor first would delete the blocks and images an earlier call had put
   * there — measured 2026-12-10, where a second `mode: "paste"` into a rich-text
   * editor wiped the first paragraph and its uploaded picture — so the default is
   * `false` for `paste` and `true` otherwise. An explicit `clear` still wins.
   *
   * A typed write that comes back unchanged is retried once as a paste (see
   * {@link fallsBackToPaste}): a controlled editor takes the characters out of
   * the DOM again but commits a paste its own model parsed, so the retry is the
   * one thing that still works there. The report says so, and a retry that
   * changes nothing is an error rather than a second quiet success.
   * @param target - a ref from a snapshot of the current page, a locator to
   * resolve now, or `undefined` to leave the focus where it is.
   * @param value - the text to insert; empty inserts none.
   * @param options - whether to replace the current content, a key to press
   * after, how the text goes in (`mode`), the rich-text markup to put beside it
   * (`html`, paste only), and how to answer a dialog either one opens.
   * @returns the element that was typed into, where the page ended up, and what changed.
   * @throws {Error} when the target names no element or several, when `html` is
   * given without `mode: "paste"`, when `mode: "set"` names no element or an
   * element that is not a text input, or when the page says the text would not
   * land in it — including after the automatic paste retry.
   */
  async type(
    target: ElementTarget | undefined,
    value: string,
    options: {
      clear?: boolean
      key?: string
      mode?: TypingMode
      html?: string
      dialog?: DialogPolicy
    } = {},
  ): Promise<ActionReport> {
    if (options.html !== undefined && options.mode !== 'paste') {
      throw new Error(
        'dsh-browser: browser_type was given html without mode: "paste"; html is the rich-text half '
        + 'of a paste, so pass mode: "paste" or drop html',
      )
    }
    if (options.mode === 'set' && target === undefined) {
      throw new Error(
        'dsh-browser: browser_type in mode "set" needs an element: a value is written into a named '
        + '<input> or <textarea>, so pass a ref from browser_snapshot, or role+name, text, or selector',
      )
    }
    // The paste fallback and the readback compare against the text a person
    // would see: the caller's value when it wrote one, and the markup's own
    // words when it did not.
    const plain = options.html === undefined || value !== '' ? value : htmlToPlainText(options.html)
    const shouldClear = options.clear ?? (options.mode !== 'paste')
    return await this.underPolicy(options.dialog, async () => {
      const plan = {
        mode: options.mode,
        plain,
        clear: shouldClear,
        ...options.html === undefined ? {} : { html: options.html },
        ...options.key === undefined ? {} : { key: options.key },
      }
      const first = await this.writeOnce(target, value, plan)
      if (!fallsBackToPaste(first, value, options.mode)) return first
      // The same write, as a paste, keeping every choice the caller made: the
      // same target, the same text, the same clear, the same key afterwards.
      const retried = await this.writeOnce(target, value, { ...plan, mode: 'paste' })
      const said = retried.readback
      if (said === undefined || !(said.unchanged || said.empty)) return { ...retried, fellBackTo: 'paste' }
      throw new Error(
        `dsh-browser: the field content did not change after typing (${String(said.beforeLength)} → `
        + `${String(said.afterLength)} chars), and the automatic paste fallback did not change it `
        + 'either; the page is probably a controlled or rich-text editor that keeps its own model — '
        + 'mode: "set" writes an <input> or <textarea> through its own value setter, or switch the '
        + 'page to a plain-text mode if it has one',
      )
    })
  }

  /**
   * One write attempt: the text, the key afterwards, and the readback.
   *
   * Split out of `type` so that the automatic paste retry is the same code and
   * not a second implementation of it: everything here — the focus, the readiness
   * question, the clear, the observer armed before the first character, the
   * readback — is what both attempts do.
   * @param target - the element to write into, or `undefined` for the focus.
   * @param value - the text to insert.
   * @param plan - how the text goes in, its plain form, whether to clear first,
   * the markup half of a paste, and the key to press afterwards.
   * @returns the report this attempt read.
   * @throws {Error} when the target does not resolve, the page will not take the
   * text, or `mode: "set"` meets an element that has no value to write.
   */
  private async writeOnce(
    target: ElementTarget | undefined,
    value: string,
    plan: {
      readonly mode: TypingMode | undefined
      readonly plain: string
      readonly clear: boolean
      readonly html?: string
      readonly key?: string
    },
  ): Promise<ActionReport> {
    await this.ensure()
    const started = this.page
    const before = await this.stateOf(started)
    const cdp = this.cdpSession()
    // The field is read before the old value is replaced and again once the
    // page settles: a controlled editor can take the input and re-render the
    // field from its own model, so only the two reads together tell a write
    // that landed from one the page dropped. Held across both paths because a
    // call that names no element still writes where the caret is.
    let heldBefore: FieldReadback | null | undefined
    /** The readback this attempt reports, read immediately after the page settled. */
    const readbackOf = async (): Promise<ActionReadback | undefined> => plan.plain === ''
      ? undefined
      : actionReadback(heldBefore, await this.readField(cdp), plan.plain)
    /**
     * Write the text and press the key, watching the page from before either.
     * @returns where to read what the page did about it.
     */
    const write = async (): Promise<SettleWatch> => {
      // Watching starts before the text does: a field that reacts by rewriting
      // itself — a filter redrawing its list — does it in the input event.
      const watch = await this.armSettle(cdp, started)
      if (value !== '' || plan.html !== undefined) {
        if (plan.mode === 'paste') await this.pasteInto(cdp, plan.plain, plan.html)
        else if (value !== '') await dispatchInput(cdp, { type: 'text', text: value })
      }
      if (plan.key !== undefined) await dispatchInput(cdp, { type: 'key', key: plan.key })
      return watch
    }
    if (target === undefined) {
      // Nothing is replaced on this path, so "before the write" is here.
      if (plan.plain !== '') heldBefore = await this.readField(cdp)
      const report = await this.settle(before, {}, await write())
      const readback = await readbackOf()
      // A call that names no element is the one whose whole effect can be
      // "the focus moved": the caller cannot see where a bare Shift+Tab
      // sent it, and the next Enter lands wherever that was.
      const focused = await this.readFocus()
      const withFocus = focused === undefined ? report : { ...report, focused }
      return readback === undefined ? withFocus : { ...withFocus, readback }
    }
    const { target: resolved, recovered, result } = await this.actOn(target, async (found) => {
      await cdp.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: found.backendNodeId }).catch(() => {})
      // The focus is not taken on trust: a control that cannot be focused —
      // measured 2026-09-29, a disabled input — makes `DOM.focus` itself
      // reject, which is a protocol failure the page has a reason for. The
      // page is asked anyway, so the refusal names the element and the reason
      // rather than the transport's framing of the call.
      const refused = await cdp.send('DOM.focus', { backendNodeId: found.backendNodeId })
        .then(() => undefined, (error: unknown) => error)
      // `set` writes through the element's own value setter, so the question
      // "would this control take typed characters" is not the one it asks; the
      // probe answers for itself, and names the reason when it cannot.
      const answer = plan.mode === 'set' ? undefined : await this.assertTyped(cdp, found)
      if (refused !== undefined && answer?.accepts !== false && plan.mode !== 'set') {
        throw new Error(
          `dsh-browser: the page would not focus ${elementName(found)} (${protocolReason(refused)}); `
          + 'nothing was typed, so take a new snapshot and check the element',
        )
      }
      // The pane draws a marker on the field the text is going into, once the
      // focus is really there and before a character is written. Read only for
      // a listener: nothing about typing asks where the field is otherwise.
      if (this.actionWatchers.size > 0) {
        const centre = await this.centerOf(cdp, found)
        if (centre !== undefined) await this.announce('type', centre, cdp, started)
      }
      if (plan.plain !== '') heldBefore = await this.readField(cdp)
      if (plan.mode === 'set') {
        return await this.setValue(cdp, found, value, plan.clear, plan.key, started)
      }
      if (plan.clear) await this.clearFocused(cdp)
      return await write()
    })
    const report = await this.settle(before, {
      element: { role: resolved.role, name: resolved.name },
      recovered,
    }, result)
    const readback = await readbackOf()
    return readback === undefined ? report : { ...report, readback }
  }

  /**
   * Write a form control's value the way its framework expects.
   *
   * See {@link setValueProbe}: the write goes through the prototype's setter and
   * dispatches `input`/`change`, which is what a React- or Vue-controlled field
   * needs to hear. Nothing is typed, so nothing has to be focused for the text to
   * land — but the caller's key is still pressed afterwards, because a search box
   * whose Enter submits is the same gesture whichever way the text got there.
   * @param cdp - session attached to the active page.
   * @param found - the element the target resolved to.
   * @param value - the text to write.
   * @param clear - whether to replace what the field holds rather than append.
   * @param key - the key to press afterwards, when the caller named one.
   * @param started - the page the call began on, for the observer.
   * @returns where to read what the page did about it.
   * @throws {Error} when the element is not a text input or textarea, is
   * disabled or read-only, or the page has no value setter for it.
   */
  private async setValue(
    cdp: CDPSession,
    found: RefTarget,
    value: string,
    clear: boolean,
    key: string | undefined,
    started: Page | undefined,
  ): Promise<SettleWatch> {
    // Armed before the write: the events are dispatched inside the same call,
    // and a page that reacts to its own `input` has finished by the time it
    // returns.
    const watch = await this.armSettle(cdp, started)
    const said = readSetValue(await this.callOnElement(cdp, found, setValueProbe(), [value, clear]))
    if (said.kind !== 'set') throw setValueRefusal(found, said)
    if (key !== undefined) await dispatchInput(cdp, { type: 'key', key })
    return watch
  }

  /**
   * Put local files into the page by filling an input, catching a chooser, or
   * pasting them at the focus.
   *
   * The three ways exist because pages take files in three shapes, and none of
   * them needs a loopback server or a script the page's CSP could refuse:
   *
   * - `input` fills an `<input type="file">` through the protocol. The element is
   *   usually hidden — `display: none` is how a page draws its own upload button
   *   — so it is resolved without the visibility preference an act on a drawn
   *   element uses, and the protocol never needs a box to put a file in.
   * - `chooser` presses a control and catches the file chooser that press opens.
   *   The listener is registered *before* the press, because the chooser is
   *   announced while the click handler is still running and a listener added
   *   after would miss it.
   * - `paste` reads the bytes here and dispatches a `ClipboardEvent` carrying
   *   real `File`s at the element (or the focus). Nothing is fetched and nothing
   *   is written to the host clipboard, so a strict CSP has nothing to block.
   *
   * Paths are resolved and `stat`ed before the page is touched: a missing file is
   * one clear refusal, not an upload that half-ran. Relative paths are relative
   * to `baseDir`, which the tool layer sets to the session's workspace.
   *
   * `settleMs` asks a second, optional question after the files are in: did the
   * page finish turning them into something final? An editor that inserts a
   * preview immediately and replaces its `blob:` URL once the upload answers
   * looks identical to one that uploaded nothing, and the summary this reports is
   * the difference. Reaching the budget is reported as `settled: false` rather
   * than raised, because "still uploading" is an answer.
   * @param files - local paths, absolute or relative to `options.baseDir`.
   * @param options - the mode, the element, the chooser budget, how long to watch
   * the page settle, the base directory, and how to answer a dialog.
   * @returns which way the files went in, the files as the page sees them, and
   * the ordinary action report.
   * @throws {Error} when a file is missing or is not a regular file, when the
   * mode needs an element and none was named, when the element is not a usable
   * file input or does not take that many files, when no chooser opened, or when
   * `settleMs` is not a whole number of milliseconds it accepts.
   */
  async upload(files: readonly string[], options: UploadOptions = {}): Promise<UploadReport> {
    const mode = options.mode ?? 'input'
    const resolved = await resolveUploadFiles(files, options.baseDir)
    if (mode !== 'paste' && options.target === undefined) {
      throw new Error(
        `dsh-browser: browser_upload in mode "${mode}" needs an element: pass a ref from `
        + 'browser_snapshot, or role+name, text, or selector to find the input or the control to '
        + 'press; only mode "paste" can go to whatever the page has focused',
      )
    }
    const timeoutMs = mode === 'chooser' ? chooserBudget(options.timeoutMs) : CHOOSER_TIMEOUT_MS
    const settleMs = uploadSettleBudget(options.settleMs)
    // Only a paste reads the bytes; the path modes hand Chromium a path.
    const payloads = mode === 'paste' ? await readPastePayloads(resolved) : []
    return await this.underPolicy(options.dialog, async () => {
      await this.ensure()
      const started = this.page
      const before = await this.stateOf(started)
      const cdp = this.cdpSession()
      if (mode === 'paste') {
        return await this.pasteFiles(cdp, started, before, options.target, payloads, resolved, settleMs)
      }
      const target = options.target
      if (target === undefined) throw new Error('dsh-browser: browser_upload lost its element')
      const { target: element, recovered, result } = await this.actOn(
        target,
        async (found): Promise<{ watch: SettleWatch; obstructed?: ElementRef; settle?: UploadSettle }> => {
          // Read before anything is dispatched: an image that was already on the
          // page is not a result of this upload, and text that already said
          // "uploading" belongs to somebody else's upload.
          const baseline = settleMs === 0 ? undefined : await this.uploadBaseline(cdp, found)
          if (mode === 'input') {
            const watch = await this.armSettle(cdp, started)
            await this.setFileInput(cdp, found, resolved)
            const settle = baseline === undefined
              ? undefined
              : await this.uploadSettled(cdp, found, settleMs, baseline)
            return { watch, ...settle === undefined ? {} : { settle } }
          }
          const page = this.requirePage()
          // Registered before the press, and its rejection consumed here: a click
          // that is refused must not leave an unhandled rejection behind, and the
          // chooser is announced *while* the handler that opened it is running.
          const pending = page.waitForEvent('filechooser', { timeout: timeoutMs }).catch(() => undefined)
          try {
            const pressed = await this.pressElement(cdp, started, found)
            const chooser = await pending
            if (chooser === undefined) {
              throw new Error(
                `dsh-browser: no file chooser opened within ${String(timeoutMs)} ms after clicking `
                + `${elementName(found)}; if the page keeps a hidden <input type="file">, use mode: `
                + '"input" with its selector instead',
              )
            }
            await chooser.setFiles(resolved.map(file => file.path))
            const settle = baseline === undefined
              ? undefined
              : await this.uploadSettled(cdp, found, settleMs, baseline)
            return {
              watch: pressed.watch,
              ...pressed.obstructed === undefined ? {} : { obstructed: pressed.obstructed },
              ...settle === undefined ? {} : { settle },
            }
          } catch (error) {
            // The listener's own `.catch` already consumed its rejection; this is
            // only here so the promise cannot be read as forgotten.
            void pending
            throw error
          }
        },
        mode === 'input' ? { preferVisible: false } : {},
      )
      return {
        ...await this.settle(before, {
          element: { role: element.role, name: element.name },
          recovered,
          ...result.obstructed === undefined ? {} : { obstructed: result.obstructed },
        }, result.watch),
        mode,
        files: resolved,
        ...result.settle === undefined ? {} : { settle: result.settle },
      }
    })
  }

  /**
   * Dispatch files at an element, or at the focus, as a paste.
   * @param cdp - session attached to the active page.
   * @param started - the page the call began on.
   * @param before - what that page looked like then.
   * @param target - the element the caller named, when it named one.
   * @param payloads - the files, read and encoded.
   * @param files - the same files, for the report.
   * @param settleMs - how long to watch the page settle, 0 to watch nothing.
   * @returns the ordinary action report plus the mode and files.
   * @throws {Error} when the page cannot build a transfer or the target is gone.
   */
  private async pasteFiles(
    cdp: CDPSession,
    started: Page | undefined,
    before: PageState,
    target: ElementTarget | undefined,
    payloads: readonly PastePayload[],
    files: readonly UploadFile[],
    settleMs: number,
  ): Promise<UploadReport> {
    if (target === undefined) {
      const baseline = settleMs === 0 ? undefined : await this.uploadBaseline(cdp, undefined)
      // Watching starts before the event: a page that inserts a preview from its
      // own paste handler has finished by the time the protocol call returns.
      const watch = await this.armSettle(cdp, started)
      // The answer is not a condition: the event is either dispatched on an
      // element the page has or it is not, and a page that ignores it is still a
      // page the files were offered to.
      await this.evaluateIn(cdp, pasteFilesExpression(payloads))
      const settle = baseline === undefined ? undefined : await this.uploadSettled(cdp, undefined, settleMs, baseline)
      return {
        ...await this.settle(before, {}, watch),
        mode: 'paste',
        files,
        ...settle === undefined ? {} : { settle },
      }
    }
    const { target: element, recovered, result } = await this.actOn(target, async (found) => {
      const baseline = settleMs === 0 ? undefined : await this.uploadBaseline(cdp, found)
      await cdp.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: found.backendNodeId }).catch(() => {})
      const watch = await this.armSettle(cdp, started)
      // The focus is taken when the page allows it, and the event is dispatched
      // on the element either way: an editor that only listens on its own box
      // still receives it, and one that reads the careted block finds the caret
      // where the focus put it.
      await cdp.send('DOM.focus', { backendNodeId: found.backendNodeId }).catch(() => {})
      const said = await this.callOnElement(cdp, found, pasteFilesProbe(), [payloads])
      if (typeof said === 'object' && said !== null && (said as Record<string, unknown>)['kind'] === 'no-transfer') {
        throw new Error(
          'dsh-browser: the page could not build a DataTransfer, so no paste event was dispatched; '
          + 'take a new snapshot and check the element, or use mode: "input" if the page has a file input',
        )
      }
      const settle = baseline === undefined ? undefined : await this.uploadSettled(cdp, found, settleMs, baseline)
      return { watch, ...settle === undefined ? {} : { settle } }
    })
    return {
      ...await this.settle(before, {
        element: { role: element.role, name: element.name },
        recovered,
      }, result.watch),
      mode: 'paste',
      files,
      ...result.settle === undefined ? {} : { settle: result.settle },
    }
  }

  /**
   * What the page showed before an upload, when the call asked to watch it.
   *
   * Best effort by design: this is the baseline a bonus summary is measured
   * against, so a page that will not answer costs the summary and not the
   * upload. The element it is asked on is the one the call named; a call that
   * named none asks the document, and the probe finds the focused editor itself.
   * @param cdp - session attached to the active page.
   * @param target - the element the call named, when it named one.
   * @returns the baseline, or `undefined` when the page would not say.
   */
  private async uploadBaseline(cdp: CDPSession, target: RefTarget | undefined): Promise<UploadBaseline | undefined> {
    const probe = uploadReadingProbe()
    const answer = target === undefined
      ? await this.evaluateIn(cdp, `(${probe}).call(null)`).catch(() => undefined)
      : await this.callOnElement(cdp, target, probe).catch(() => undefined)
    return readUploadBaseline(answer)
  }

  /**
   * Watch the page until it turns the upload into a result, or the budget ends.
   *
   * The polling happens inside the page (see `uploadSettleProbe`), and the wait
   * for that answer is bounded here: a page that stops running script mid-upload
   * never settles its promise, and this runs after the files are already in — it
   * must not turn a successful upload into a call that never returns.
   * @param cdp - session attached to the active page.
   * @param target - the element the call named, when it named one.
   * @param budgetMs - how long the caller asked to watch.
   * @param baseline - what the page showed before the upload.
   * @returns the summary, with an unanswered page reported as not settled.
   */
  private async uploadSettled(
    cdp: CDPSession,
    target: RefTarget | undefined,
    budgetMs: number,
    baseline: UploadBaseline,
  ): Promise<UploadSettle> {
    const probe = uploadSettleProbe()
    const work = target === undefined
      ? this.evaluateIn(cdp, `(${probe}).call(null, ${String(budgetMs)}, ${JSON.stringify(baseline)})`)
      : this.callOnElement(cdp, target, probe, [budgetMs, baseline])
    const answer = await until(work, budgetMs + UPLOAD_SETTLE_GRACE_MS)
    if (!answer.settled) return { settled: false }
    return readUploadSettle(answer.value, baseline) ?? { settled: false }
  }

  /**
   * Fill an `<input type="file">` through the protocol.
   *
   * `DOM.setFileInputFiles` takes the element's backend id and the paths, so the
   * input needs no box and no visibility — which is the whole point, because the
   * input a page listens to is almost always hidden behind a styled button. The
   * order of the array is the order the page sees, which is how a gallery keeps
   * the cover first.
   * @param cdp - session attached to the active page.
   * @param target - the element the caller's target resolved to.
   * @param files - the files to set.
   * @throws {Error} when the element is not a file input, is disabled, or cannot
   * hold that many files.
   */
  private async setFileInput(cdp: CDPSession, target: RefTarget, files: readonly UploadFile[]): Promise<void> {
    const said = readFileInput(await this.callOnElement(cdp, target, fileInputProbe()))
    if (said === undefined) {
      throw new Error(
        `dsh-browser: the page did not say whether ${elementName(target)} is a file input; nothing was `
        + 'uploaded, so take a new snapshot and check the element',
      )
    }
    if (said.kind === 'not-input') {
      const tag = said.tag === undefined || said.tag === '' ? 'element' : `<${said.tag}>`
      throw new Error(
        `dsh-browser: ${elementName(target)} is a ${tag}, not an <input type="file">, so there is `
        + 'nothing for mode: "input" to fill; name the file input with a selector, or use '
        + 'mode: "chooser" if pressing this control opens the browser\'s file chooser',
      )
    }
    if (said.kind === 'not-file') {
      const type = said.type === undefined || said.type === '' ? '' : `[type="${said.type}"]`
      throw new Error(
        `dsh-browser: ${elementName(target)} is an <input${type}>, not an <input type="file">, so it `
        + 'cannot take files; name the file input itself, or use mode: "chooser"',
      )
    }
    if (said.kind === 'disabled') {
      throw new Error(
        `dsh-browser: ${elementName(target)} is disabled, so the page would ignore the files and `
        + 'nothing was uploaded; wait for the page to enable it, or use mode: "chooser"',
      )
    }
    if (files.length > 1 && said.multiple !== true) {
      throw new Error(
        `dsh-browser: ${elementName(target)} does not accept more than one file (it has no multiple `
        + `attribute), and ${String(files.length)} were named; upload them one call at a time, or name `
        + 'the input that takes several',
      )
    }
    await cdp.send('DOM.setFileInputFiles', {
      backendNodeId: target.backendNodeId,
      files: files.map(file => file.path),
    })
  }

  /**
   * Replace what the focused element holds.
   *
   * An `<input>` and a `<textarea>` are cleared by selecting their value, which
   * the insertion then replaces. A `contenteditable` has no value to select —
   * `select()` there does nothing at all — so the clear is the keyboard gesture
   * a person makes: select everything, then delete it. Both are trusted input,
   * which is what makes a rich-text editor's own model of the document follow
   * along; a `contenteditable` left with the old blocks would get the new text
   * appended beside them.
   *
   * Both questions are asked about the element the focus is really in (see
   * `DEEP_ACTIVE_JS`): a control inside an open shadow root has the host as its
   * document's `activeElement`, and clearing the host does nothing.
   * @param cdp - session attached to the active page.
   */
  private async clearFocused(cdp: CDPSession): Promise<void> {
    const editable = await this.evaluateIn(cdp, contentEditableProbe()).catch(() => undefined)
    if (editable !== true) {
      // Selection is the one part of this that is not a trusted event: what
      // follows is the insertion, which is.
      await this.evaluateIn(cdp, selectFocusedProbe()).catch(() => {})
      return
    }
    // The select-all chord follows the platform the browser runs on: on macOS it
    // is Meta, everywhere else Control. A wrong one selects nothing, and the
    // Backspace then deletes one character instead of the document.
    await dispatchInput(cdp, { type: 'key', key: process.platform === 'darwin' ? 'Meta+A' : 'Control+A' })
    await dispatchInput(cdp, { type: 'key', key: 'Backspace' })
  }

  /**
   * Put text into the focused element as a paste, or the plain way when the page
   * takes no pastes.
   *
   * The page is asked first (see `pasteProbe`): an editor that handles the event
   * has already written the text, and one that does not is answered with an
   * insert of the same characters, so a plain input is not a case `mode: 'paste'`
   * cannot serve.
   * @param cdp - session attached to the active page.
   * @param value - the plain-text half of the paste, which is also the fallback
   * for a page that takes no paste.
   * @param html - the rich-text half, when the caller wrote one.
   */
  private async pasteInto(cdp: CDPSession, value: string, html?: string): Promise<void> {
    const answer = await this.evaluateIn(cdp, pasteProbe(value, html)).catch(() => undefined)
    if (answer === PASTE_HANDLED || answer === PASTE_INSERTED) return
    if (value !== '') await dispatchInput(cdp, { type: 'text', text: value })
  }

  /**
   * Choose options on a native `<select>`, and say which ones were chosen.
   *
   * A `<select>`'s popup belongs to the browser process, not the page: a press
   * opens it, but the options have no box, so a click on one has nowhere to land
   * (measured 2026-09-29: `Clicked combobox`, then a refusal for the option
   * having no visible box, whose advice could never come true). The selection is
   * set on the element and the page's own `input`/`change` events are dispatched,
   * which is the shape the reference runtime's `select(ref, values)` has.
   * @param target - a ref from a snapshot of the current page, or a locator to
   * resolve now.
   * @param values - the option values or visible labels to choose.
   * @param options - how to answer a dialog the selection opens.
   * @returns the element, where the page ended up, and which options it chose.
   * @throws {Error} when the target names no element or several, is not a
   * `<select>`, is disabled, or none of the values is one of its options.
   */
  async select(
    target: ElementTarget,
    values: readonly string[],
    options: { dialog?: DialogPolicy } = {},
  ): Promise<ActionReport> {
    return await this.underPolicy(options.dialog, async () => {
      await this.ensure()
      const started = this.page
      const before = await this.stateOf(started)
      const cdp = this.cdpSession()
      const { target: resolved, recovered, result } = await this.actOn(target, async (found) => {
        // Armed before the events go out: a page that reacts inside its own
        // change handler has finished by the time the protocol call returns.
        const watch = await this.armSettle(cdp, started)
        const chosen = await this.chooseOptions(cdp, found, values)
        return { watch, chosen }
      })
      const report = await this.settle(before, {
        element: { role: resolved.role, name: resolved.name },
        recovered,
      }, result.watch)
      return { ...report, selected: [...result.chosen] }
    })
  }

  /**
   * Set a checkbox or radio's state, and say what it ended in.
   *
   * The reference runtime's `check(ref, checked)`. A click is the wrong tool for
   * a control whose meaning is a state: one that does not reflect `checked` into
   * an attribute changes no DOM, so the report says "did not change" and the
   * caller cannot tell a switch it flipped from one the page ignored.
   * @param target - a ref from a snapshot, or a locator to resolve now.
   * @param checked - the state to set.
   * @param options - how to answer a dialog the change opens.
   * @returns the element, where the page ended up, and the state it holds.
   * @throws {Error} when the target names no element or several, is not a
   * checkbox or radio, or is disabled.
   */
  async check(
    target: ElementTarget,
    checked: boolean,
    options: { dialog?: DialogPolicy } = {},
  ): Promise<ActionReport> {
    return await this.underPolicy(options.dialog, async () => {
      await this.ensure()
      const started = this.page
      const before = await this.stateOf(started)
      const cdp = this.cdpSession()
      const { target: resolved, recovered, result } = await this.actOn(target, async (found) => {
        const watch = await this.armSettle(cdp, started)
        const state = await this.setChecked(cdp, found, checked)
        return { watch, state }
      })
      const report = await this.settle(before, {
        element: { role: resolved.role, name: resolved.name },
        recovered,
      }, result.watch)
      return { ...report, checked: result.state }
    })
  }

  /**
   * Resolve the element a caller named and ask it one in-page question.
   *
   * The sharing this exists for is the protocol half every in-page question has:
   * the node is resolved from its backend id, and the page answers with a value.
   * @param cdp - session attached to the active page.
   * @param target - the element the ref names.
   * @param question - what to ask the element.
   * @returns what the page answered, or `undefined` when it answered nothing.
   */
  private async askElement(cdp: CDPSession, target: RefTarget, question: string): Promise<unknown> {
    const resolved = await cdp.send('DOM.resolveNode', { backendNodeId: target.backendNodeId })
      .catch(() => undefined) as { object?: { objectId?: string } } | undefined
    const objectId = resolved?.object?.objectId
    if (objectId === undefined) return undefined
    const answer = await cdp.send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: question,
      awaitPromise: true,
      returnByValue: true,
    }).catch(() => undefined) as { result?: { value?: unknown } } | undefined
    return answer?.result?.value
  }

  /**
   * Resolve the element a caller named and call one in-page function on it.
   *
   * `askElement` answers `undefined` for every kind of failure because a
   * question can honestly have no answer. An action cannot: a paste that threw
   * inside the page has to reach the caller as a refusal, not as a silent
   * nothing, so the exception is read here and named. Arguments travel with the
   * call because a payload — the files a paste carries — is too large to write
   * into the source as a literal.
   * @param cdp - session attached to the active page.
   * @param target - the element the ref names.
   * @param functionDeclaration - the function to call on it.
   * @param args - JSON values to pass as its arguments.
   * @returns what the page answered.
   * @throws {Error} when the node cannot be resolved or the page threw.
   */
  private async callOnElement(
    cdp: CDPSession,
    target: RefTarget,
    functionDeclaration: string,
    args: readonly unknown[] = [],
  ): Promise<unknown> {
    const resolved = await cdp.send('DOM.resolveNode', { backendNodeId: target.backendNodeId })
      .catch(() => undefined) as { object?: { objectId?: string } } | undefined
    const objectId = resolved?.object?.objectId
    if (objectId === undefined) {
      throw new Error(
        `dsh-browser: the page could not resolve ${elementName(target)}; take a new snapshot and try again`,
      )
    }
    const answer = await cdp.send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration,
      arguments: args.map(value => ({ value })),
      awaitPromise: true,
      returnByValue: true,
    }).catch((error: unknown) => {
      throw new Error(
        `dsh-browser: the page refused to act on ${elementName(target)}: ${protocolReason(error)}`,
      )
    }) as {
      result?: { value?: unknown }
      exceptionDetails?: { text?: string; exception?: { description?: string } }
    } | undefined
    const detail = answer?.exceptionDetails
    if (detail !== undefined) {
      throw new Error(
        `dsh-browser: the page threw while acting on ${elementName(target)}: `
        + `${detail.exception?.description ?? detail.text ?? 'the call failed'}`,
      )
    }
    return answer?.result?.value
  }

  /**
   * Choose options on the `<select>` the element belongs to.
   * @param cdp - session attached to the active page.
   * @param target - the element the ref names.
   * @param values - the option values or visible labels to choose.
   * @returns the labels that were chosen.
   * @throws {Error} when the element is not a select, is disabled, or none of the values matches.
   */
  private async chooseOptions(
    cdp: CDPSession,
    target: RefTarget,
    values: readonly string[],
  ): Promise<readonly string[]> {
    const said = readSelect(await this.askElement(cdp, target, selectProbe(values)))
    if (said.kind === 'not-select') {
      throw new Error(
        `dsh-browser: ${elementName(target)} is not a <select>, so there are no options to choose; `
        + 'if the page draws its own list, click the control and then the option, or set the value '
        + 'with browser_evaluate',
      )
    }
    if (said.kind === 'disabled') {
      throw new Error(
        `dsh-browser: ${elementName(target)} is disabled, so the page would ignore a selection and `
        + 'nothing was selected; wait for the page to enable it',
      )
    }
    if (said.kind === 'missing') {
      const missed = (said.missed ?? []).map(value => JSON.stringify(value)).join(', ')
      const choices = (said.choices ?? []).map(value => JSON.stringify(value)).join(', ')
      const shown = choices === '' ? '(none)' : choices
      throw new Error(
        `dsh-browser: ${missed} is not an option of ${elementName(target)}, and nothing was selected; `
        + `its options are ${shown}`,
      )
    }
    if (said.kind !== 'selected' || said.selected === undefined) {
      throw new Error(
        `dsh-browser: the page did not say whether ${elementName(target)} took the selection; nothing `
        + 'was selected, so take a new snapshot and check the element',
      )
    }
    return said.selected
  }

  /**
   * Set the checked state of a checkbox or radio.
   * @param cdp - session attached to the active page.
   * @param target - the element the ref names.
   * @param checked - the state to set.
   * @returns the state the control ended in.
   * @throws {Error} when the element is not checkable or is disabled.
   */
  private async setChecked(cdp: CDPSession, target: RefTarget, checked: boolean): Promise<boolean> {
    const said = readCheck(await this.askElement(cdp, target, checkProbe(checked)))
    if (said.kind === 'not-checkable') {
      const tag = said.tag === undefined || said.tag === '' ? 'the element' : said.tag
      const type = said.type === undefined || said.type === '' ? '' : '[type=' + said.type + ']'
      throw new Error(
        `dsh-browser: ${elementName(target)} is a ${tag}${type}, not a checkbox or radio, so its `
        + 'checked state cannot be set; if the page draws its own switch, click it instead',
      )
    }
    if (said.kind === 'disabled') {
      throw new Error(
        `dsh-browser: ${elementName(target)} is disabled, so the page would ignore the change and `
        + 'nothing was changed; wait for the page to enable it',
      )
    }
    if (said.kind !== 'set' || said.checked === undefined) {
      throw new Error(
        `dsh-browser: the page did not say whether ${elementName(target)} took the change; nothing was `
        + 'changed, so take a new snapshot and check the element',
      )
    }
    return said.checked
  }

  /**
   * Act on a ref, finding the element again if the DOM replaced it.
   *
   * A single-page app re-renders an element by removing the old node and
   * inserting a new one, which leaves the ref pointing at nothing while the
   * element the model asked for is still on the page. The role and name the
   * snapshot recorded are enough to find it again, and a failed action is only
   * retried when exactly one element matches, so a retry can never land
   * somewhere the model did not name.
   * @param target - a ref from a snapshot, or a locator to resolve now.
   * @param run - the action, given the element it should act on.
   * @param options - `preferVisible: false` keeps every candidate a locator
   * matched, including the hidden ones a drawn-element action would drop; an
   * upload uses it because the file input it fills is usually `display: none`.
   * `hiddenNote: true` adds what the DOM says when a locator names nothing (see
   * `locateRefusal`).
   * @returns what the action acted on, whether it had to be found again, and
   * whatever the action itself produced.
   * @throws {Error} when the target names no element, names several, or when the
   * action fails for a reason other than the element having gone.
   */
  private async actOn<T>(
    target: ElementTarget,
    run: (found: RefTarget) => Promise<T>,
    options: { preferVisible?: boolean; hiddenNote?: boolean } = {},
  ): Promise<{ target: RefTarget; recovered: boolean; result: T }> {
    const resolved = await this.resolveElement(target, options)
    try {
      return { target: resolved, recovered: false, result: await run(resolved) }
    } catch (error) {
      if (!elementGone(error)) throw await this.explainedRefusal(error, target, options)
      const healed = await this.healTarget(target, resolved, options)
      if (healed === undefined) throw await this.explainedRefusal(error, target, options)
      try {
        return { target: healed, recovered: true, result: await run(healed) }
      } catch (retry) {
        throw await this.explainedRefusal(retry, target, options)
      }
    }
  }

  /**
   * Add what the DOM holds to a refusal that says the element is not drawn.
   *
   * A selector reaches an element the accessibility tree does not describe, so a
   * hidden button found by one is not a miss at all: it resolves, and then has no
   * box to be acted on. The reason it has none is the same story the miss path
   * tells (see `locateRefusal`) — hidden until its container is hovered — so the
   * two refusals share the sentence and the probe that produces it. Only those
   * two refusals are touched: an obstruction, a disabled control, and a page
   * that threw all keep the words they had, because a hidden match elsewhere on
   * the page has nothing to do with them.
   * @param error - the refusal the action produced.
   * @param target - what the caller named.
   * @param options - `hiddenNote` is what turns the note on.
   * @returns the refusal, with the note appended when the DOM had something to say.
   */
  private async explainedRefusal(
    error: unknown,
    target: ElementTarget,
    options: { hiddenNote?: boolean },
  ): Promise<unknown> {
    if (options.hiddenNote !== true || typeof target === 'string' || !notDrawn(error)) return error
    const hidden = await this.hiddenMatches(hiddenQueryOf(target))
    const note = hiddenNote(hidden)
    if (note === '') return error
    const message = error instanceof Error ? error.message : String(error)
    return new Error(`${message}\n${note}`)
  }

  /**
   * The one element a target names, or a refusal naming the others.
   *
   * A ref is looked up in the registry the snapshot filled. A locator is asked
   * of the page as it is now, and an answer of zero, several, or several of
   * which only one is drawn is decided here: acting on the first of several
   * would press an element the caller did not name, and reporting none would
   * describe a page that is not empty as empty. An `index` is the caller saying
   * which of several it meant, so it replaces that refusal — the number counts
   * the same list the refusal would have printed, which is the only order the
   * caller has seen.
   * @param target - a ref from a snapshot, or a locator.
   * @param options - `preferVisible: false` skips the drawn-over-hidden choice,
   * which is what a file input needs: the one a page listens to is hidden;
   * `hiddenNote: true` adds a sentence about matches the DOM holds but cannot
   * draw, for the two tools whose callers most often meet one.
   * @returns the element to act on.
   * @throws {Error} when the ref is unknown, or the locator is not exactly one element.
   */
  private async resolveElement(
    target: ElementTarget,
    options: { preferVisible?: boolean; hiddenNote?: boolean } = {},
  ): Promise<RefTarget> {
    if (typeof target === 'string') return this.nodeFor(target)
    const located = await this.locate(target)
    const candidates = options.preferVisible === false ? located : await this.visibleCandidates(located)
    if (target.index !== undefined) {
      const picked = indexedCandidate(candidates, target)
      if (picked !== undefined) return picked
      // The index is a question about this list, so an index that names nothing
      // is answered by the list: how many there were and which one was asked for.
      throw await this.locateRefusal(locateIndexError(target, candidates.length), target, candidates.length, options)
    }
    const only = candidates.length === 1 ? candidates[0] : undefined
    if (only !== undefined) return only
    throw candidates.length === 0
      ? await this.locateRefusal(locateMissError(target), target, 0, options)
      // Each candidate is named by its ref when the page has one: the refusal
      // has to tell the caller which of the two identically named controls is
      // which, and a ref is the only handle an action can be aimed at.
      : locateAmbiguousError(target, candidates, candidate =>
        this.labels.labelFor(candidate.backendNodeId, candidate.role, candidate.name).label)
  }

  /**
   * A locator's refusal, with what the DOM says about the matches nobody can see.
   *
   * "No element matches" is a true sentence about a page whose button is there
   * and hidden — a hover-only container, a menu that opens on `mouseover` — and
   * the caller cannot tell that page from one that has no such button at all.
   * The note costs one read-only walk of the DOM, and it is asked only when the
   * visible answer was nothing at all: a refusal that listed several matches, or
   * an index past a list that exists, already tells the caller what it needs.
   * @param error - the refusal the visible path built.
   * @param locator - what the caller asked for.
   * @param matches - how many elements the visible path found.
   * @param options - `hiddenNote` is what turns the note on.
   * @returns the refusal, with the note appended when the DOM had something to say.
   */
  private async locateRefusal(
    error: Error,
    locator: Locator,
    matches: number,
    options: { hiddenNote?: boolean },
  ): Promise<Error> {
    if (options.hiddenNote !== true || matches > 0) return error
    const hidden = await this.hiddenMatches(hiddenQueryOf(locator))
    const note = hiddenNote(hidden)
    return note === '' ? error : new Error(`${error.message}\n${note}`)
  }

  /**
   * What the DOM holds that a locator matched and no snapshot could show.
   *
   * Read-only, bounded, and silent about its own failures: this runs while a
   * refusal is being written, so a page that went away, a selector it cannot
   * parse, or a renderer too busy to answer all mean the same thing — nothing to
   * add. The probe is written for `Runtime.evaluate` rather than for the
   * accessibility tree because the whole point is the markup the tree does not
   * describe.
   * @param query - what to look for, in the page's own terms.
   * @returns what the DOM said, or {@link NO_HIDDEN}.
   */
  private async hiddenMatches(query: HiddenQuery): Promise<HiddenMatches> {
    try {
      const answer = await until(this.evaluateIn(this.cdpSession(), hiddenMatchProbe(query)), HIDDEN_PROBE_MS)
      return answer.settled ? readHiddenMatches(answer.value) : NO_HIDDEN
    } catch {
      return NO_HIDDEN
    }
  }

  /**
   * The candidates a locator found, minus the ones that are not drawn.
   *
   * A page that holds the same control twice — once from a template at `0x0`,
   * once on screen — answers a locator with both, and refusing as ambiguous
   * sends the caller to a snapshot to tell apart two things one of which cannot
   * be pressed. Only a page that says `false` drops a candidate, and only while
   * a visible one is left (see `preferVisible`), so a deliberately hidden
   * `<input type="file">` still resolves to itself.
   *
   * One candidate is never asked about: a single answer is not ambiguous, and an
   * invisible element is a legitimate thing to name.
   * @param candidates - every candidate a locator answered with.
   * @returns the candidates worth naming in a refusal or acting on.
   */
  private async visibleCandidates(candidates: readonly Located[]): Promise<Located[]> {
    if (candidates.length < 2) return [...candidates]
    const cdp = this.cdpSession()
    const visibility = new Map<Located, boolean | undefined>()
    for (const candidate of candidates) {
      const said = await this.askElement(cdp, candidate, visibilityProbe())
      visibility.set(candidate, said === true ? true : said === false ? false : undefined)
    }
    return preferVisible(candidates, visibility)
  }

  /**
   * Every element the page currently answers a locator with.
   *
   * A selector is resolved against the document and mapped back by node id, so
   * a caller can reach an element the accessibility tree does not describe —
   * `role`/`name`/`text` read the tree, because that is where a name lives. A
   * locator that says both is narrowed by both, which is what a caller writing
   * both would expect; the tool layer does not offer that combination.
   * @param locator - what the caller asked for.
   * @returns the candidates, in tree order.
   * @throws {Error} when the page refuses the selector itself.
   */
  private async locate(locator: Locator): Promise<Located[]> {
    const nodes = await this.fullTree(this.cdpSession()).catch(() => [] as AxNode[])
    if (locator.selector === undefined) return locateInTree(nodes, locator)
    const bySelector = await this.locateBySelector(locator.selector, nodes)
    if (!locatorIsTreeShaped(locator)) return bySelector
    const allowed = new Set(bySelector.map(candidate => candidate.backendNodeId))
    return locateInTree(nodes, locator).filter(candidate => allowed.has(candidate.backendNodeId))
  }

  /**
   * The page's own matches for a CSS selector, as handles to ask about.
   *
   * The walk is the page's (see `selectorProbe`), so a match can be inside an
   * open shadow root or a same-origin frame — the scope the accessibility tree
   * splices and the DOM agent's query selectors cannot follow. A selector the
   * page cannot parse is refused by name here, once for every caller: reported
   * as "no element matches" it would send the caller looking for another
   * element instead of at its own typo.
   * @param cdp - session attached to the active page.
   * @param selector - what the caller wrote.
   * @returns one object id per match, in the page's own order.
   * @throws {Error} when the page refuses the selector.
   */
  private async matchesInPage(cdp: CDPSession, selector: string): Promise<string[]> {
    let count = 0
    try {
      const answer = await cdp.send('Runtime.evaluate', {
        expression: selectorProbe(selector, MATCH_SLOT),
        returnByValue: true,
      }) as {
        result?: { value?: unknown }
        exceptionDetails?: { exception?: { description?: string } }
      }
      if (answer.exceptionDetails !== undefined) {
        throw new Error(answer.exceptionDetails.exception?.description ?? 'the page refused it')
      }
      if (typeof answer.result?.value === 'number') count = answer.result.value
    } catch (error) {
      throw new Error(
        `dsh-browser: the page refused the selector ${JSON.stringify(selector)}: `
        + `${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const handles: string[] = []
    for (let index = 0; index < count; index += 1) {
      const handle = await cdp.send('Runtime.evaluate', {
        expression: `globalThis.${MATCH_SLOT}[${String(index)}]`,
        returnByValue: false,
      }).catch(() => undefined) as { result?: { objectId?: string } } | undefined
      const objectId = handle?.result?.objectId
      if (objectId !== undefined) handles.push(objectId)
    }
    return handles
  }

  /**
   * The elements a CSS selector matches, read through the page.
   *
   * The walk is the page's own (see `selectorProbe`), so a match carries the
   * role and name the accessibility tree gives it — including the content of
   * shadow roots and same-origin frames, which the agent's query selector
   * cannot follow. An element the tree does not describe is reported by its
   * tag, which is a worse name than a role and a much better one than nothing
   * at all.
   * @param selector - the CSS selector.
   * @param nodes - the accessibility tree, for naming what was matched.
   * @returns the candidates.
   * @throws {Error} when the page refuses the selector.
   */
  private async locateBySelector(selector: string, nodes: readonly AxNode[]): Promise<Located[]> {
    const cdp = this.cdpSession()
    const found: Located[] = []
    for (const objectId of await this.matchesInPage(cdp, selector)) {
      const described = await cdp.send('DOM.describeNode', { objectId, depth: 0 }).catch(() => undefined) as { node?: { backendNodeId?: number; nodeName?: string } } | undefined
      const backendNodeId = described?.node?.backendNodeId
      if (backendNodeId === undefined) continue
      // The tree names the match when it describes it, which is what a refusal
      // lists; when it does not, the element stays described by nothing, and the
      // absence of a trail is reported as exactly that rather than as an answer.
      found.push(entryInTree(nodes, backendNodeId) ?? {
        backendNodeId,
        role: (described?.node?.nodeName ?? 'element').toLowerCase(),
        name: '',
      })
    }
    return found
  }

  /**
   * Find the element a target named, after the DOM node behind it went away.
   * @param target - the target to re-point.
   * @param stale - what the target named when it was resolved.
   * @param options - the same choice `resolveElement` was given.
   * @returns the element's new DOM node, or `undefined` when the page no longer
   * answers the target with exactly one element.
   */
  private async healTarget(
    target: ElementTarget,
    stale: RefTarget,
    options: { preferVisible?: boolean } = {},
  ): Promise<RefTarget | undefined> {
    if (typeof target === 'string') return await this.findAgain(target, stale)
    const located = await this.locate(target).catch(() => [] as Located[])
    const candidates = options.preferVisible === false ? located : await this.visibleCandidates(located)
    // An index names its element again as directly as a ref does; a locator
    // without one only retries when the page still answers with one element.
    if (target.index !== undefined) return indexedCandidate(candidates, target)
    // Only a single answer is safe to retry on: acting on the first of several
    // would land somewhere the caller did not name, which is the trade the
    // refusal in `resolveElement` already made.
    return candidates.length === 1 ? candidates[0] : undefined
  }

  /**
   * Find the element a ref named, after the DOM node behind it went away.
   * @param ref - the ref to re-point.
   * @param stale - what the ref named when the snapshot recorded it.
   * @returns the element's new DOM node, or `undefined` when the page has no
   * single element matching it.
   */
  private async findAgain(ref: string, stale: RefTarget): Promise<RefTarget | undefined> {
    const nodes = await this.fullTree(this.cdpSession()).catch(() => [] as AxNode[])
    const matches: RefTarget[] = []
    for (const node of nodes) {
      const candidate = refTargetOf(node)
      if (candidate !== undefined && candidate.role === stale.role && candidate.name === stale.name) {
        matches.push(candidate)
      }
    }
    const found = matches.length === 1 ? matches[0] : undefined
    if (found === undefined) return undefined
    this.labels.rebind(ref, found)
    return found
  }

  /**
   * The page's accessibility tree with same-process child frames spliced in.
   *
   * Chrome answers the page-level tree with every iframe element carrying no
   * children, because each frame's tree is a separate answer (measured
   * 2026-09-29 on a same-origin pair). The frames' trees are fetched per frame
   * and spliced in at the element that owns each one; a frame in another
   * process cannot be reached by this connection and is left out rather than
   * guessed at, as is a frame whose owner the page's own tree does not
   * describe.
   * @param cdp - session attached to the active page.
   * @returns the page's nodes, with the frames' nodes under their owners.
   */
  private async fullTree(cdp: CDPSession): Promise<readonly AxNode[]> {
    const root = await cdp.send('Accessibility.getFullAXTree') as { nodes?: readonly AxNode[] }
    const nodes = root.nodes ?? []
    const payload = await cdp.send('Page.getFrameTree').catch(() => undefined) as { frameTree?: FrameTreePayload } | undefined
    const frameIds = childFrameIds(payload?.frameTree).slice(0, FRAME_TREES_MAX)
    if (frameIds.length === 0) return nodes
    const frames: FrameTree[] = []
    for (const frameId of frameIds) {
      const [tree, owner] = await Promise.all([
        cdp.send('Accessibility.getFullAXTree', { frameId })
          .catch(() => undefined) as { nodes?: readonly AxNode[] } | undefined,
        cdp.send('DOM.getFrameOwner', { frameId })
          .catch(() => undefined) as { backendNodeId?: number } | undefined,
      ])
      const frameNodes = tree?.nodes
      const ownerBackendNodeId = owner?.backendNodeId
      if (frameNodes === undefined || frameNodes.length === 0 || ownerBackendNodeId === undefined) continue
      frames.push({ ownerBackendNodeId, nodes: frameNodes })
    }
    return mergeFrameTrees(nodes, frames)
  }

  /**
   * What the active page shows right now.
   *
   * Read from the document once the document can answer: a page in the middle
   * of replacing itself has no title to give, and the protocol's convenience
   * for that case invents one (see `documentProbe`). A page that never answers
   * inside the budget still reports the protocol's own address, and the title
   * is left empty rather than invented.
   * @param page - the page to read; the active one unless said otherwise.
   * @returns the address, title, the instant that document started, and whether it runs script.
   */
  private async stateOf(page: Page | undefined = this.page): Promise<PageState> {
    if (page === undefined) return { url: '', title: '', origin: 0 }
    if (page !== this.page) {
      // A page this session is not attached to has no probe of its own here;
      // the protocol's read is the honest one for it.
      return { url: page.url(), title: await page.title().catch(() => ''), origin: 0 }
    }
    const deadline = Date.now() + SETTLE_NAVIGATION_MS
    for (;;) {
      const said = await (async (): Promise<PageState | undefined> => {
        try {
          const value = await this.evaluateIn(this.cdpSession(), `(${documentProbe()})()`)
          if (typeof value !== 'object' || value === null) return undefined
          const read = value as Record<string, unknown>
          if (typeof read['url'] !== 'string' || typeof read['title'] !== 'string'
            || typeof read['origin'] !== 'number') return undefined
          return { url: read['url'], title: read['title'], origin: read['origin'] }
        } catch {
          // A page that cannot answer yet — one that is being replaced — is
          // asked again until the budget runs out, not believed to have none.
          return undefined
        }
      })()
      if (said !== undefined) return { ...said, ...await this.scriptVerdict(said.origin) }
      if (Date.now() >= deadline) break
      await sleep(50)
    }
    return { url: page.url(), title: '', origin: 0 }
  }

  /**
   * Whether the document that started at `origin` runs script of its own.
   *
   * Asked at all because a document whose script is suspended can never settle
   * the promises this plugin leaves in it. The signal is the one that was
   * measured: a timer question that comes back at all means the event loop
   * answered, and one that never comes back means nothing in that document will
   * ever come back.
   *
   * A timer that misses its budget is not yet a verdict, because a page's main
   * thread can be busy — a document that is still booting looks exactly like a
   * suspended one for as long as its script takes to yield. The two are told
   * apart by synchronous evaluation, which is also what the original measurement
   * found: a suspended document answers `1+1` in 0–1 ms (nothing runs, so the
   * protocol call still completes), while a busy page answers neither. So a
   * missed timer followed by a missed synchronous evaluation is a busy page, and
   * busy is not cached: the next action asks again, and a later one gets a real
   * answer. Only "timer missed and synchronous evaluation answered" is the
   * suspended-document verdict worth remembering.
   * @param origin - `performance.timeOrigin` of the document being asked about.
   * @returns the verdict for that document; `undefined` while it is too busy to say.
   */
  private async scriptVerdict(origin: number): Promise<{ liveScript?: boolean }> {
    if (origin === 0) return {}
    const measured = this.liveScript
    if (measured !== undefined && measured.origin === origin) return { liveScript: measured.runs }
    // Not awaited through `evaluateIn`: that path is the one this exists to
    // bound, so the answer is taken from a race, and a race is exactly what a
    // page that runs no script gives no answer to.
    const probed = await until(
      this.cdpSession().send('Runtime.evaluate', {
        expression: scriptProbe(),
        awaitPromise: true,
        returnByValue: true,
      }),
      SCRIPT_PROBE_MS,
    )
    if (probed.settled) {
      this.liveScript = { origin, runs: true }
      return { liveScript: true }
    }
    // The timer never answered. Either nothing in this document runs, or its
    // main thread is busy with something that has not yielded yet — and only the
    // first is a property of the document worth remembering.
    const synchronous = await until(this.cdpSession().send('Runtime.evaluate', {
      expression: '1 + 1',
      returnByValue: true,
    }), SCRIPT_PROBE_MS)
    if (!synchronous.settled) return {}
    this.liveScript = { origin, runs: false }
    return { liveScript: false }
  }

  /**
   * Where the keyboard focus is now, named the way a snapshot names an element.
   *
   * Read from the accessibility tree rather than from the page's own
   * activeElement, because a role and a name are what the caller needs and the
   * tree is where names live; the reference runtime reports the same fact on its
   * computer-use side as focus_changed plus the focused element's title. A page
   * that cannot be asked — one that is being replaced — answers nothing, and
   * nothing is reported rather than a guess.
   * @returns the focused element, or undefined when none is or the page would not say.
   */
  private async readFocus(): Promise<ElementRef | undefined> {
    try {
      return focusedInTree(await this.fullTree(this.cdpSession()))
    } catch {
      return undefined
    }
  }

  /**
   * Wait for a page to stop changing, then describe what it became.
   *
   * A click on a client-rendered control returns from the protocol before the
   * page has drawn the result, and a click on a link returns before the next
   * document exists. Waiting for the document and then for a quiet moment is
   * what makes the reported address and title the ones the model will act on.
   * @param before - the page state the action started from.
   * @param detail - the element acted on, whether it had to be found again, and
   * what was over the point it was clicked at.
   * @param armed - the probe a caller installed before dispatching its input.
   * @returns the report a tool result is rendered from.
   */
  private async settle(
    before: PageState,
    detail: { element?: ElementRef; recovered?: boolean; obstructed?: ElementRef },
    armed?: SettleWatch,
  ): Promise<ActionReport> {
    const started = armed?.page ?? this.page
    if (started !== undefined) {
      await started.waitForLoadState('domcontentloaded', { timeout: SETTLE_NAVIGATION_MS }).catch(() => {})
    }
    // Whether the document that is loaded now runs script, asked before anything
    // waits on it. A navigation is exactly the case a probe armed beforehand
    // cannot cover: it was installed in the document the action left behind, and
    // the document it arrived at may be one that runs no script at all — the
    // measured hang of 2026-11-02, where the read waited on a promise the page
    // could never settle. Knowing first turns that wait into no wait.
    const measured = this.page === undefined ? undefined : await this.stateOf(this.page)
    const frozen = measured?.liveScript === false
    // An action that armed a probe before its input is watched by that probe,
    // as long as it stayed on the page it began on. An action that moved to
    // another page — a link that opened a tab — has its own document, and that
    // document is what gets watched instead; so does a caller that dispatched
    // no input at all, which has nothing to watch for but the navigation.
    const watch = frozen
      ? undefined
      : armed !== undefined && armed.page === this.page
        ? armed
        : this.cdp === undefined || this.page === undefined ? undefined : await this.armSettle(this.cdp, this.page)
    let mutations = 0
    let settled = true
    let changes: readonly DomChange[] = []
    let omitted = 0
    if (watch !== undefined) {
      const record = await this.readSettle(watch)
      mutations = record.mutations
      settled = record.settled
      changes = record.changes
      omitted = record.omitted
    }
    // One bounded beat before the state is read: the browser says a tab it just
    // opened exists a moment after the press returns, and an adoption that is
    // already running has to finish before this report can describe the world
    // the caller's next call will land in (measured 2026-09-29: two of three
    // `window.open` clicks reported the page they left behind).
    await sleep(ADOPTION_GRACE_MS)
    await Promise.race([this.adoption.catch(() => {}), sleep(SETTLE_NAVIGATION_MS)])
    const after = await this.stateOf(this.page ?? started)
    const changed: string[] = []
    if (after.url !== before.url) changed.push('url')
    if (after.title !== before.title) changed.push('title')
    // The document this read describes and the one the action began on are
    // different documents whenever their instants differ — a form POST that
    // answers with the same page replaces the document and changes neither the
    // address nor the title, and "the page did not change" is the one answer a
    // model cannot act on correctly there.
    if (before.origin !== 0 && after.origin !== 0 && after.origin !== before.origin) changed.push('document')
    if (mutations > 0) changed.push('dom')
    // A dialog is a change of its own: the page may have drawn nothing at all
    // while it asked its question, and "the page did not change" would then be
    // the report for a click that a site stopped to confirm.
    const dialogs = this.takeDialogs()
    if (dialogs.length > 0) changed.push('dialog')
    return {
      url: after.url,
      title: after.title,
      changed,
      mutations,
      settled,
      ...after.liveScript === false ? { staticDocument: true } : {},
      ...changes.length === 0 ? {} : { changes },
      ...omitted === 0 ? {} : { changesOmitted: omitted },
      ...detail.element === undefined ? {} : { element: detail.element },
      ...detail.recovered === undefined ? {} : { recovered: detail.recovered },
      ...detail.obstructed === undefined ? {} : { obstructed: detail.obstructed },
      ...dialogs.length === 0 ? {} : { dialogs },
    }
  }

  /**
   * Start watching a page for changes, before the action that causes them.
   *
   * The observer has to be installed first. A page that reacts inside its own
   * handler — a `<details>` opening, a class toggled by a script — has finished
   * by the time the protocol call returns, and a probe started after that sees
   * a page that never moved: measured 2026-09-25 on github.com/trending, where
   * clicking a disclosure reported "did not change" while its menu opened. Only
   * a reaction that is deferred to a later task was ever seen.
   *
   * A document that does not run script is not armed at all. The probe resolves
   * through a timer, and a suspended event loop never runs one: measured
   * 2026-11-02, a raw file page (served with `Content-Security-Policy: …;
   * sandbox`) held `browser_navigate` for the whole of its budget waiting for a
   * promise that could never settle. The observer still works there — DOM
   * callbacks are not script the document has to run — but nothing else about a
   * probe does, so a document already measured as one that runs no script is
   * reported as unchanged rather than waited on.
   * @param cdp - session attached to the page being acted on.
   * @param page - the page the action is about to act on.
   * @returns where to read what the probe saw; its slot is empty when nothing was armed.
   */
  private async armSettle(cdp: CDPSession, page: Page | undefined): Promise<SettleWatch> {
    // The verdict is read for the document that is loaded now, not for whichever
    // document was measured last: this is called before an action's input, and
    // the page may have navigated since. The measurement itself is cached per
    // document (see `scriptVerdict`), so what this costs per action is the one
    // read of what the document is.
    const current = page === this.page ? await this.stateOf(page) : undefined
    if (current?.liveScript === false) return { page, cdp, slot: '' }
    this.settleSeq += 1
    const slot = `${SETTLE_SLOT}${String(this.settleSeq)}`
    // The comma expression installs the promise without awaiting it, which is
    // the whole point: the observer has to be running before the events go out.
    await this.evaluateIn(cdp, `(globalThis.${slot} = ${settleProbe()}, 0)`).catch(() => {})
    return { page, cdp, slot }
  }

  /**
   * Read what an armed probe saw, and let the page drop it.
   *
   * The record comes from the page, so it is read as data rather than trusted:
   * an entry is kept only when it is one of the kinds a result declares and its
   * fields are the types it declares, each field is cut at the bound the page was
   * given as well, and the cap is applied on this side too — a page that ignores
   * the limit it was handed cannot make a tool result grow.
   *
   * The read itself is bounded, and it is the only place in this file where a
   * plain `await` is not enough: the promise it waits on lives in the page, and a
   * page that stops running script — mid-action, by navigating into a sandboxed
   * document — never settles it. Measured 2026-11-02: an unbounded await here
   * held `browser_navigate` for its whole 45 s budget. Falling back is honest,
   * because the address and title the caller also gets are what carry the change.
   * @param watch - the page and slot the probe was installed with.
   * @returns what the page made, and what it changed while it settled.
   */
  private async readSettle(watch: SettleWatch): Promise<{
    mutations: number
    settled: boolean
    changes: readonly DomChange[]
    omitted: number
  }> {
    const none = { mutations: 0, settled: true, changes: [], omitted: 0 }
    // Nothing was armed: the document was already known to run no script, and a
    // probe installed there would only be one more promise that never settles.
    if (watch.slot === '') return none
    // A page that navigated during the action has no slot to read, and one that
    // answered with something else is a page this cannot be read from; either
    // way the address and title are what carry the change.
    const read = `(async () => { const record = await globalThis.${watch.slot}; globalThis.${watch.slot} = undefined; return record })()`
    const probed = await until(
      this.evaluateIn(watch.cdp, read).catch(() => undefined),
      SETTLE_MAX_MS + INTERRUPT_QUIET_MS,
    )
    const observed = probed.settled ? probed.value : undefined
    if (typeof observed !== 'object' || observed === null) return none
    const record = observed as { mutations?: unknown; settled?: unknown; changes?: unknown; omitted?: unknown }
    const reported: readonly unknown[] = Array.isArray(record.changes) ? record.changes : []
    const changes: DomChange[] = []
    let beyond = 0
    for (const entry of reported) {
      const change = readChange(entry)
      if (change === undefined) continue
      if (changes.length < CHANGE_LIMIT) changes.push(change)
      else beyond += 1
    }
    const said = typeof record.omitted === 'number' && Number.isFinite(record.omitted)
      ? Math.max(0, Math.floor(record.omitted))
      : 0
    return {
      mutations: typeof record.mutations === 'number' ? record.mutations : 0,
      settled: typeof record.settled === 'boolean' ? record.settled : true,
      changes,
      omitted: said + beyond,
    }
  }

  /**
   * Where a press on a ref's element would land, and what the page says about it.
   *
   * The page is asked rather than the protocol, because the protocol's answer has
   * to be interpreted: measured 2026-09-24 on a scrolled Google result page,
   * `DOM.getContentQuads` returned the frame's viewport pixels (433 for a box
   * 2471 px down the document), so translating them by
   * `cssLayoutViewport.pageY` — as this used to — put the press at y = -1589,
   * outside the viewport, where it reached nothing while the report still called
   * the click a success. `getBoundingClientRect` needs no interpretation and
   * answers for nested scroll containers too.
   * @param cdp - session attached to the active page.
   * @param target - the element a ref names.
   * @returns the point to press, and what would receive it when that is not the element.
   * @throws {Error} when the element has no box in the page.
   */
  private async pressPoint(cdp: CDPSession, target: RefTarget): Promise<PressPoint> {
    await cdp.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: target.backendNodeId }).catch(() => {})
    const resolved = await cdp.send('DOM.resolveNode', { backendNodeId: target.backendNodeId })
      .catch(() => undefined) as { object?: { objectId?: string } } | undefined
    const objectId = resolved?.object?.objectId
    if (objectId !== undefined) {
      // An element still moving gets one more reading rather than a press on a
      // box it has already left. Bounded at two: the second answer is used as it
      // comes, and the hit test it carries is what says whether it is right.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const answer = await cdp.send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: pressProbe(),
          awaitPromise: true,
          returnByValue: true,
        }).catch(() => undefined) as { result?: { value?: unknown } } | undefined
        const said = readPress(answer?.result?.value)
        if (said === 'boxless') throw boxlessError(target)
        if (said === undefined) break
        if (!said.moved || attempt === 1) return await this.withInterceptedRef(cdp, said)
      }
    }
    // The page would not describe the point at all — a node it has already
    // replaced, or a document this plugin cannot run in. The box CDP reports is
    // still an answer, and it is already in the pixels input is dispatched in,
    // so it is used exactly as it comes; what is lost with it is the hit test.
    const { quads } = await cdp.send('DOM.getContentQuads', { backendNodeId: target.backendNodeId }) as { quads?: number[][] }
    const quad = quads?.[0]
    if (quad === undefined) throw boxlessError(target)
    const centre = centerOfQuad(quad)
    // The page would not answer the question about itself, so the page's own
    // verdict on the element being disabled is missing too: a press at the box
    // is the fallback, and it is not turned into a refusal on a guess.
    return { x: centre.x, y: centre.y, moved: false, outside: false, disabled: false }
  }

  /**
   * Name the element that would intercept a press, with a ref the caller can use.
   *
   * The probe leaves that element in a page slot (see `pressProbe`); reading it
   * back as a handle is what turns "a generic named View all solutions" into
   * something the next call can aim at. Nothing here fails a click: the role and
   * name are already the useful part of the answer, so a page that will not
   * produce the handle — a node already gone, a document this plugin cannot run
   * in, a probe that ran inside a frame — leaves the description exactly as it
   * came.
   * @param cdp - session attached to the active page.
   * @param said - what the page answered about the press.
   * @returns the same answer, with `over.ref` filled when the element could be named.
   */
  private async withInterceptedRef(cdp: CDPSession, said: PressPoint): Promise<PressPoint> {
    const over = said.over
    if (over === undefined) return said
    const handled = await cdp.send('Runtime.evaluate', {
      expression: `globalThis.${INTERCEPTED_SLOT}`,
      returnByValue: false,
      silent: true,
    }).catch(() => undefined) as { result?: { objectId?: string } } | undefined
    const objectId = handled?.result?.objectId
    // Cleared either way, so a later action can never read a handle this one left.
    await cdp.send('Runtime.evaluate', {
      expression: `globalThis.${INTERCEPTED_SLOT} = null`,
      returnByValue: true,
    }).catch(() => {})
    if (objectId === undefined) return said
    const described = await cdp.send('DOM.describeNode', { objectId })
      .catch(() => undefined) as { node?: DomNode } | undefined
    const backendNodeId = described?.node?.backendNodeId
    if (backendNodeId === undefined) return said
    return {
      ...said,
      over: { ...over, ref: this.labels.labelFor(backendNodeId, over.role, over.name).label },
    }
  }

  /**
   * Ask the page whether the element it just focused will take typed text.
   *
   * Called before the old value is selected and before any character is
   * inserted, so a control that cannot hold text is refused instead of reported
   * as typed into. A page that says nothing this code can read does not block
   * the text: this is a question the page answers, not a requirement it has to
   * satisfy, and the same shape of answer — a node CDP has already replaced —
   * leaves the old behaviour in place.
   * @param cdp - session attached to the active page.
   * @param target - the element a ref names.
   * @returns the page's answer, or `undefined` when the page said nothing usable.
   * @throws {Error} when the page says the text would not land in the element.
   */
  private async assertTyped(cdp: CDPSession, target: RefTarget): Promise<TypedAnswer | undefined> {
    const resolved = await cdp.send('DOM.resolveNode', { backendNodeId: target.backendNodeId })
      .catch(() => undefined) as { object?: { objectId?: string } } | undefined
    const objectId = resolved?.object?.objectId
    if (objectId === undefined) return undefined
    const answer = await cdp.send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: typedProbe(),
      awaitPromise: true,
      returnByValue: true,
    }).catch(() => undefined) as { result?: { value?: unknown } } | undefined
    const said = readTyped(answer?.result?.value)
    if (said !== undefined && !said.accepts) {
      throw untypableError(target, said.why ?? 'the page would not take it')
    }
    return said
  }

  /**
   * Read what the focused field holds, for the readback a typing call reports.
   *
   * A page that will not answer is not a failure of the typing call: the
   * question is evidence, so asking it and getting nothing leaves the report as
   * it was, which is why every failure here is swallowed into `undefined`.
   * @param cdp - session attached to the active page.
   * @returns the read, `null` when nothing is focused, or `undefined` when the
   * page would not say.
   */
  private async readField(cdp: CDPSession): Promise<FieldReadback | null | undefined> {
    const answer = await this.evaluateIn(cdp, readbackProbe()).catch(() => undefined)
    return readReadback(answer)
  }

  /**
   * The DOM node a ref names, and what it was when the snapshot labelled it.
   * @param ref - a ref from a snapshot of the current page.
   * @returns the element the ref names.
   * @throws {Error} when this page never handed out that ref.
   */
  private nodeFor(ref: string): RefTarget {
    const target = this.labels.targetOf(ref)
    if (target === undefined) {
      throw new Error(
        `dsh-browser: ${ref} is not a ref from a snapshot of the current page; `
        + 'call browser_snapshot and use a ref from its result',
      )
    }
    return target
  }

  /**
   * Evaluate an expression over one CDP session.
   *
   * A top-level `await` is a syntax error in the plain form and a valid REPL
   * expression in the other, so the REPL form is the retry rather than the
   * default: measured 2026-09-24, `replMode` also stops `awaitPromise` from
   * unwrapping a returned promise, which would turn `fetch(...)` into `{}`.
   *
   * A declaration the page already has is the second thing worth retrying. The
   * page keeps what an earlier call declared, so a caller that edits one snippet
   * and runs it again is told `Identifier 'el' has already been declared` —
   * a syntax error about the page's scope, not about the snippet. Retried inside
   * a block, the declaration belongs to that call, and everything else about the
   * source behaves the same.
   *
   * The third is a top-level `return`: the same snippet, as a function body,
   * produces the value the caller was asking for.
   * @param cdp - session to evaluate on.
   * @param expression - JavaScript source.
   * @param repl - whether to use the REPL form that accepts top-level await.
   * @param scoped - whether the source is already wrapped in a block of its own.
   * @param bodied - whether the source is already wrapped in a function body.
   * @returns the value, decoded when it is JSON-representable.
   * @throws {Error} when the page throws.
   */
  private async evaluateIn(
    cdp: CDPSession,
    expression: string,
    repl = false,
    scoped = false,
    bodied = false,
  ): Promise<unknown> {
    /** Whether the failure is the plain form rejecting a top-level await. */
    const retryable = (message: string): boolean => !repl && expression.includes('await')
      && /await is only valid|Unexpected (?:token|reserved word) '?await/iu.test(message)
    /** Whether the page refused the source because its scope already has the name. */
    const redeclared = (message: string): boolean => !scoped && /has already been declared/u.test(message)
    /** Whether the page refused a `return` that was not inside a function. */
    const returned = (message: string): boolean => !bodied && /Illegal return statement/u.test(message)
    let outcome: {
      result?: { value?: unknown; unserializableValue?: string; type?: string; objectId?: string }
      exceptionDetails?: { text?: string; exception?: { description?: string } }
    }
    try {
      outcome = await cdp.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
        ...repl ? { replMode: true } : {},
      }) as typeof outcome
    } catch (error) {
      // A compile error reaches the caller either as a protocol error or as an
      // exception detail, depending on where Chrome noticed it.
      const message = error instanceof Error ? error.message : String(error)
      if (redeclared(message)) return await this.evaluateIn(cdp, scopedBlock(expression), repl, true)
      if (returned(message)) return await this.evaluateIn(cdp, asyncBody(expression), repl, scoped, true)
      if (retryable(message)) return await this.evaluateIn(cdp, expression, true, scoped)
      throw error
    }
    if (outcome.exceptionDetails !== undefined) {
      const detail = outcome.exceptionDetails.exception?.description ?? outcome.exceptionDetails.text ?? 'evaluation failed'
      if (redeclared(detail)) return await this.evaluateIn(cdp, scopedBlock(expression), repl, true)
      if (returned(detail)) return await this.evaluateIn(cdp, asyncBody(expression), repl, scoped, true)
      if (retryable(detail)) return await this.evaluateIn(cdp, expression, true, scoped)
      throw new Error(detail)
    }
    const result = outcome.result
    if (result?.type === 'function') return await this.callResult(cdp, expression, result, repl, scoped, bodied)
    return result?.value ?? result?.unserializableValue
  }

  /**
   * Call a function the caller's expression produced.
   *
   * `() => 1` is a function, not a call, and a function has no value to send
   * back: it arrives as `{}`, which reads as an empty object and hides the fact
   * that nothing ran — including from a model that wrote `history.back()` and
   * was told the page returned nothing.
   * @param cdp - session the expression was evaluated on.
   * @param expression - the source that produced the function.
   * @param result - the remote object the evaluation answered with.
   * @param repl - whether the answer came from the REPL form.
   * @param scoped - whether the source was wrapped in a block of its own.
   * @param bodied - whether the source was wrapped in a function body.
   * @returns whatever calling the function produced.
   * @throws {Error} when the call throws.
   */
  private async callResult(
    cdp: CDPSession,
    expression: string,
    result: { objectId?: string },
    repl: boolean,
    scoped: boolean,
    bodied: boolean,
  ): Promise<unknown> {
    // A handle on the function is the shortest way to it, and the only one that
    // cannot run the caller's expression a second time.
    if (result.objectId !== undefined) {
      const called = await cdp.send('Runtime.callFunctionOn', {
        objectId: result.objectId,
        functionDeclaration: 'function () { return this() }',
        awaitPromise: true,
        returnByValue: true,
      }) as {
        result?: { value?: unknown; unserializableValue?: string }
        exceptionDetails?: { text?: string; exception?: { description?: string } }
      }
      if (called.exceptionDetails !== undefined) {
        throw new Error(
          called.exceptionDetails.exception?.description ?? called.exceptionDetails.text ?? 'evaluation failed',
        )
      }
      return called.result?.value ?? called.result?.unserializableValue
    }
    // No handle: the expression is the only way back to the function. Writing
    // it as a call is safe here because the expression already evaluated to a
    // function, which is a value the page handed over rather than an action.
    return await this.evaluateIn(cdp, `(${expression})()`, repl, scoped, bodied)
  }

  /**
   * Apply viewer input to the active page, or to the page a viewer names.
   *
   * A viewer that names a page drives that page whether or not it is the one
   * the tools act on: a pane mirrors its page, and its clicks belong there.
   * Nothing here starts a browser — the page's existence is the proof one is
   * running, and a pane on a page that is gone must not raise one over it.
   * @param message - the decoded viewer message.
   * @param targetId - the page's CDP target id, when the viewer names one.
   * @throws {Error} when a named page does not exist.
   */
  async input(message: InputMessage, targetId?: string): Promise<void> {
    if (targetId === undefined) {
      await this.ensure()
      const cdp = this.cdpSession()
      const size = await this.viewportSize(cdp)
      await dispatchInput(cdp, scaleToViewport(message, size))
      return
    }
    const { cdp, release } = await this.sessionForPage(targetId)
    try {
      const size = await this.viewportSize(cdp, targetId)
      await dispatchInput(cdp, scaleToViewport(message, size))
    } finally {
      await release()
    }
  }

  /**
   * The page's CSS viewport, cached briefly so a pointer move is not a round trip.
   * @param cdp - session attached to the page.
   * @param key - which page's viewport this is: a target id, or `active` for the un-named one.
   * @returns the viewport in CSS pixels.
   */
  async viewportSize(cdp: CDPSession, key = 'active'): Promise<{ width: number; height: number }> {
    const now = Date.now()
    const cached = this.viewports.get(key)
    if (cached !== undefined && now - cached.at < VIEWPORT_TTL_MS) return cached.size
    const metrics = await cdp.send('Page.getLayoutMetrics') as {
      cssVisualViewport?: { clientWidth?: number; clientHeight?: number }
    }
    const size = {
      width: metrics.cssVisualViewport?.clientWidth ?? 0,
      height: metrics.cssVisualViewport?.clientHeight ?? 0,
    }
    this.viewports.set(key, { at: now, size })
    return size
  }

  /** Forget the viewport a page reported, after the document it came from is gone. */
  private invalidateViewport(page: Page | undefined): void {
    this.viewports.delete('active')
    const targetId = page === undefined ? undefined : this.pageIds.get(page)
    if (targetId !== undefined) this.viewports.delete(targetId)
  }

  /**
   * Where an element's centre is, for a marker the pane draws over the page.
   *
   * Ask the page rather than the protocol: a press and a marker have to name the
   * same point, and the page is the authority both of them already use. The
   * question is asked through {@link askElement}, which turns a node the page
   * will not describe into `undefined` instead of a failure.
   * @param cdp - session attached to the active page.
   * @param target - the element a ref names.
   * @returns the centre in CSS pixels, or `undefined` when the page would not say.
   */
  private async centerOf(cdp: CDPSession, target: RefTarget): Promise<{ readonly x: number; readonly y: number } | undefined> {
    return readCentre(await this.askElement(cdp, target, CENTRE_PROBE))
  }

  /**
   * Report where one action landed, for the pane's cursor overlay.
   *
   * The position is normalised against the page's own viewport, which is the
   * coordinate space a viewer's input is sent in: the pane draws the marker with
   * the same fraction it would have sent a click with, so the two cannot drift.
   *
   * Nothing is measured when no pane listens, and nothing here can fail the
   * action it describes: the overlay is an explanation of a click, not part of
   * one, and a viewport read that fails is answered by leaving it undrawn.
   * @param kind - what the action was.
   * @param point - where on the page it landed, in CSS pixels.
   * @param cdp - session attached to the page the action is on.
   * @param page - the page the action is on, for the id a named viewer matches.
   * @param button - which button pressed, for a click.
   */
  private async announce(
    kind: CursorEvent['kind'],
    point: { readonly x: number; readonly y: number },
    cdp: CDPSession,
    page: Page | undefined,
    button?: CursorEvent['button'],
  ): Promise<void> {
    if (this.actionWatchers.size === 0) return
    try {
      const size = await this.viewportSize(cdp)
      const targetId = page === undefined ? undefined : this.pageIds.get(page)
      const event: CursorEvent = {
        kind,
        x: fractionOfPixel(point.x, size.width),
        y: fractionOfPixel(point.y, size.height),
        ...targetId === undefined ? {} : { targetId },
        ...button === undefined ? {} : { button },
      }
      // A copy of the set, so a listener that unsubscribes during the loop does
      // not change what this emission was for, and each listener's own failure
      // is its own rather than the next one's.
      for (const watcher of [...this.actionWatchers]) {
        try {
          watcher(event)
        } catch {
          // A pane that cannot draw a marker is not a reason for the click to fail.
        }
      }
    } catch {
      // The page would not say how big it is; the action stands and no marker is drawn.
    }
  }

  /**
   * The CDP session to drive one named page with: its mirror's, or a temporary
   * one that is released after use.
   *
   * A mirror exists while someone watches the page, and its session is already
   * attached to it; a page nobody watches still answers input, through a
   * session that lives for the call.
   * @param targetId - the page's CDP target id.
   */
  private async sessionForPage(targetId: string): Promise<{
    cdp: CDPSession
    release: () => Promise<void>
  }> {
    const mirror = this.mirrors.get(targetId)
    if (mirror !== undefined) return { cdp: mirror.cdp, release: async () => {} }
    const page = this.pageByTargetId(targetId)
    if (page === undefined) {
      throw new Error(`dsh-browser: session ${this.sessionId} has no page ${targetId}`)
    }
    const context = this.session?.context
    if (context === undefined) throw new Error(this.unusable())
    const cdp = await context.newCDPSession(page)
    return { cdp, release: () => cdp.detach().catch(() => {}) }
  }

  /**
   * The text the page has selected, for the pane's own clipboard.
   *
   * A copy or a cut is a trusted keystroke in the browser the *user* is in — the
   * mirrored page never receives one, so the pane cannot let the page do the
   * copying. The selection, however, lives in the mirrored page, and this is what
   * asks it for the text.
   *
   * The focused control's own selection comes first: in a text field the
   * document selection is usually collapsed, and the field's range is what a
   * copy would take there.
   * @param targetId - the page's CDP target id, when the viewer names one.
   * @returns the selected text, empty when nothing is selected.
   */
  async selectionText(targetId?: string): Promise<string> {
    if (targetId !== undefined) {
      const { cdp, release } = await this.sessionForPage(targetId)
      try {
        return await this.selectionOf(cdp)
      } finally {
        await release()
      }
    }
    await this.ensure()
    return await this.selectionOf(this.cdpSession())
  }

  /** Read the selection on one page's session. */
  private async selectionOf(cdp: CDPSession): Promise<string> {
    const text = await this.evaluateIn(cdp, `(() => {
      const active = document.activeElement
      if (active !== null && typeof active.selectionStart === 'number'
        && active.selectionStart !== active.selectionEnd) {
        return String(active.value).slice(active.selectionStart, active.selectionEnd)
      }
      return window.getSelection()?.toString() ?? ''
    })()`)
    return typeof text === 'string' ? text : ''
  }

  /**
   * Close one page of this browser, by the CDP target id a sidebar tab names.
   *
   * Closing the last page is closing the browser: Chrome exits when its last
   * tab goes, so the close is the deliberate stop — a viewer coming back must
   * not start a new one over it — and not a page close that a fresh blank page
   * would paper over. A page that is already gone has nothing to close, and in
   * particular this is not a reason to stop a browser that may outlive it.
   * @param targetId - the page's CDP target id, as the tab list reports it.
   */
  async closePage(targetId: string): Promise<void> {
    const page = this.pageByTargetId(targetId)
    if (page === undefined) return
    const remaining = this.session?.context.pages() ?? []
    if (remaining.length <= 1) {
      await this.stop()
      return
    }
    await page.close().catch((error: unknown) => {
      this.logger.warn(error instanceof Error ? error : new Error(String(error)))
    })
    this.publish()
  }

  /**
   * Open a page and make it the one tools act on.
   *
   * A browser that is not running is started, and the page it comes up on is
   * the page this returns: a browser and a first page are one answer, not two.
   * A browser that is already running gets a new blank page beside the others.
   * This is what the Sidebar's browser entry asks for, so each ask is a tab of
   * its own rather than the tab that is already there.
   *
   * `request` names the record that asked, so the same record asking again — a
   * pane remounted by a tab switch, a Session change, or a client reload — gets
   * the page it already opened instead of a second one. A page that is gone
   * makes the next ask from that record an open again.
   * @param options - the address to load in the new page, and the asking record.
   * @returns the page as the tab list describes it, or `undefined` when the
   *   browser did not name it — a page no tab can carry.
   * @throws {Error} when the browser cannot be started.
   */
  async openPage(options: { url?: string; request?: string } = {}): Promise<TabSummary | undefined> {
    const { request } = options
    if (request !== undefined) {
      const remembered = this.openRequests.get(request)
      if (remembered !== undefined) {
        const held = this.pageByTargetId(remembered)
        if (held !== undefined) return this.summaryOfPage(held)
        this.openRequests.delete(request)
      }
    }
    const running = this.state === 'ready'
    await this.ensure()
    const context = this.session?.context
    if (context === undefined) throw new Error(this.unusable())
    // A browser this call started already has the page it came up on: asking for
    // a browser and for a page at the same moment is that page, not an extra
    // blank beside it.
    const page = running ? await context.newPage() : this.requirePage()
    await this.adopt(page)
    if (options.url !== undefined) await this.navigate(options.url)
    const summary = this.summaryOfPage(page)
    if (request !== undefined && summary?.targetId !== undefined) {
      this.openRequests.set(request, summary.targetId)
    }
    return summary
  }

  /**
   * Make one named page the page tools act on.
   *
   * A pane's mirror does not decide this: a tab watches the page it names, and
   * the tools address the page that was selected here. Selecting the page
   * already selected changes nothing, so what that page said about itself
   * survives a selection that moves nothing.
   * @param targetId - the page's CDP target id, as the tab list reports it.
   * @returns the page as the tab list describes it.
   * @throws {Error} when no page by that id exists.
   */
  async selectPage(targetId: string): Promise<TabSummary> {
    const page = this.pageByTargetId(targetId)
    if (page === undefined) {
      throw new Error(`dsh-browser: session ${this.sessionId} has no page ${targetId}`)
    }
    if (page !== this.page) await this.adopt(page)
    const summary = this.summaryOfPage(page)
    if (summary === undefined) {
      throw new Error(`dsh-browser: session ${this.sessionId} no longer names page ${targetId}`)
    }
    return summary
  }

  /**
   * Open an address in one named page — the pane's own address bar, which acts
   * on the page it mirrors, not on whichever page the tools act on.
   * @param targetId - the page's CDP target id.
   * @param url - absolute address to load.
   * @throws {Error} when no page by that id exists.
   */
  async navigatePage(targetId: string, url: string): Promise<void> {
    const page = this.pageByTargetId(targetId)
    if (page === undefined) {
      throw new Error(`dsh-browser: session ${this.sessionId} has no page ${targetId}`)
    }
    this.invalidateViewport(page)
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
    this.publish()
  }

  /**
   * Reload one named page, the same way: the pane's own control, on its own page.
   * @param targetId - the page's CDP target id.
   * @throws {Error} when no page by that id exists.
   */
  async reloadPage(targetId: string): Promise<void> {
    const page = this.pageByTargetId(targetId)
    if (page === undefined) {
      throw new Error(`dsh-browser: session ${this.sessionId} has no page ${targetId}`)
    }
    this.invalidateViewport(page)
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 })
    this.publish()
  }

  /**
   * Forget this conversation's own state: a browser it was watching is gone.
   *
   * The mirror and the page pointer are this side's; the process, the port, and
   * the page registry died with the browser and are the host's to forget. What
   * survives is the labels' numbering — deliberately, so a ref this conversation
   * handed out before the browser died can never be mistaken for one a later
   * snapshot of a new page hands out under the same name.
   */
  private forgetOwnState(): void {
    void this.closeStream()
    this.openRequests.clear()
    this.adoptingPage = undefined
    this.page = undefined
    this.cdp = undefined
    this.liveScript = undefined
    this.labels.forgetPage()
  }

  /**
   * Stop this conversation's use of the browser.
   *
   * On a shared browser this is what "close this conversation's browser" means:
   * its own pages go, and the process stays up for everyone else. The reference
   * count decides whether the process itself closes, which the pool owns.
   * @returns after this conversation has let go of the browser.
   */
  async close(): Promise<void> {
    await this.closeStream()
    this.forgetOwnState()
    // The lifecycle state belongs to the process, and several conversations can
    // share it. This conversation leaving is not the browser going away: only the
    // last one out decides that, in `SharedBrowser.leave`. Writing `closed` here
    // would mark a browser the survivors are still using as gone, and their next
    // request would start a second process over the one already holding the
    // profile.
    if (this.host.refCount > 1) {
      this.publish()
      return
    }
    this.setState('closed')
  }

  /**
   * Stop the browser because the user asked, and keep it stopped.
   *
   * The pane's own close control lands here rather than on {@link close},
   * because the two differ in what happens next: this one makes the close stand
   * until something genuinely needs a browser, so a viewer that comes back finds
   * a stopped browser instead of a fresh blank page — and on a shared browser it
   * stops the process for everyone on it, which is what the user asked for.
   * @returns after the browser has stopped.
   */
  async stop(): Promise<void> {
    this.userClosed = true
    await this.host.stop()
  }

  /**
   * Replace the browser with a freshly started one.
   * @returns after the new browser is ready.
   * @throws {Error} when the new browser cannot start.
   */
  async restart(): Promise<void> {
    await this.host.close()
    await this.ensure()
  }

  /**
   * Follow the browser's own lifecycle.
   *
   * Both of the events that matter — the context closing, and a page appearing —
   * are observed by the process, which is where they happen; this class learns
   * about them through the {@link SessionParticipant} callbacks at the bottom.
   * The method is kept as the one place a conversation says what a page's arrival
   * means to it, because that is the conversation's decision and not the
   * process's.
   * @param page - the page to offer to this conversation.
   */
  private offer(page: Page): void {
    this.logger.info(`dsh-browser: session ${this.sessionId} opened a new tab`)
    void this.adopt(page).catch((error: unknown) => {
      this.logger.warn(error instanceof Error ? error : new Error(String(error)))
    })
  }

  /**
   * Take one page of the shared browser as this conversation's own.
   *
   * A page carries its own CDP session, so following one means attaching to it
   * and restarting this conversation's mirror from the new attachment; the old
   * attachment is detached afterwards, once nothing is reading it. The page is
   * claimed here, which is what makes it appear in this conversation's tab list
   * and in nobody else's.
   *
   * A page another conversation already owns is refused by the caller rather
   * than adopted: the process is shared, but the pages are not.
   * @param page - the page to adopt.
   * @returns when the page is the one tools and mirror act on.
   */
  private adopt(page: Page): Promise<void> {
    // A caller that opens a page and the context's own announcement of it are
    // one adoption: both arrive here with the same page, and the second joins
    // the first rather than attaching a second CDP session to it.
    if (this.adoptingPage === page) return this.adoption
    this.adoptingPage = page
    const running = this.adopting(page)
    this.adoption = running
    return running
  }

  /** Do the work of `adopt`, which keeps it as this conversation's adoption. */
  private async adopting(page: Page): Promise<void> {
    const previous = this.cdp
    this.page = page
    // A ref names a DOM node on one page; the next page may have neither the
    // node nor the same ones, so nothing from the last page's refs survives —
    // and the labels do not start over, so the ones just forgotten cannot be
    // taken for the new page's own.
    this.labels.forgetPage()
    page.on('framenavigated', (frame) => {
      this.labels.forgetPage()
      // A new document has its own console: keeping the old one would report the
      // previous page's failures as if this one had made them. Only the main
      // frame counts — a page that embeds an iframe which navigates on its own
      // has not replaced the document the caller is reading.
      if (frame === page.mainFrame()) this.forgetSaid()
      this.publish()
    })
    // Only this conversation's own pages get the dialog listener: a dialog
    // belongs to the conversation whose input caused it, and answering another
    // one's would be answering a question nobody here was asked.
    page.on('dialog', (dialog) => {
      if (!this.ownsPage(page)) return
      this.answerDialog(dialog)
    })
    page.on('close', () => {
      const targetId = this.host.forgetPage(page)
      this.viewports.delete(targetId ?? 'active')
      if (this.page !== page) { this.publish(); return }
      void this.moveToSurvivingPage()
    })
    const cdp = await this.host.cdpFor(page)
    if (cdp === undefined) return
    // `active` names a different page from here on, so what the old one
    // reported about its own size is not this page's answer.
    this.viewports.delete('active')
    this.cdp = cdp
    await this.namePage(cdp, page)
    await this.listenToConsole(cdp)
    if (this.config.stealth) await hideHeadlessUserAgent(cdp, page)
    if (this.stream !== undefined) {
      await this.closeStream()
      await this.openStream()
    }
    if (previous !== undefined && previous !== cdp) await previous.detach().catch(() => {})
    this.publish()
  }

  /** Whether a page is one this conversation owns. */
  private ownsPage(page: Page): boolean {
    const targetId = this.pageIds.get(page)
    return targetId !== undefined && this.host.owns(this.sessionId, targetId)
  }

  /**
   * Move this conversation to a page that still exists after its active one
   * closed, or to none when it owns nothing else.
   *
   * On a shared browser the survivor is the conversation's own page, not
   * whatever page the browser happens to hold: adopting somebody else's page
   * would hand this conversation another conversation's tab.
   */
  private async moveToSurvivingPage(): Promise<void> {
    const own = this.host.pages().find(page => this.ownsPage(page))
    if (own === undefined) {
      this.page = undefined
      this.cdp = undefined
      this.publish()
      return
    }
    try {
      await this.adopt(own)
    } catch (error) {
      this.logger.warn(error instanceof Error ? error : new Error(String(error)))
    }
  }

  /**
   * Learn a page's CDP target id — and with it the title it reported — from its
   * own session, and take it as this conversation's page.
   *
   * One call, on the session this class just attached: `Target.getTargetInfo`
   * with no argument answers the target that session is attached to, so the id
   * cannot be confused with another page's even when two pages sit on the same
   * address. A page that answers nothing is reported without an id, and the
   * sidebar can only mirror pages it can name.
   * @param cdp - the page's own CDP session.
   * @param page - the page being named.
   */
  private async namePage(cdp: CDPSession, page: Page): Promise<void> {
    try {
      const answer = await cdp.send('Target.getTargetInfo') as {
        targetInfo?: { targetId?: unknown; title?: unknown }
      }
      const targetId = answer.targetInfo?.targetId
      if (typeof targetId !== 'string' || targetId === '') return
      const title = answer.targetInfo?.title
      this.host.remember(page, targetId, typeof title === 'string' ? title : undefined)
      this.host.claim(this.sessionId, targetId)
      this.publish()
    } catch {
      // A refused identity call is not an adoption failure: the page works, it
      // just cannot be named yet, and the next publish carries what is known.
    }
  }

  /** Attach the screencast for the current viewers, starting the browser if needed. */
  private async openStreamForViewers(): Promise<void> {
    // A viewer arriving is not a request for a browser: the pane that
    // re-subscribes here shows the closed state, with the restart control it
    // already draws for one. Measured on 2026-09-24: a viewer that re-subscribed
    // after the pane's own close button started a browser nobody asked for.
    if (this.userClosed) return
    try {
      await this.ensure()
    } catch (error) {
      this.logger.warn(error instanceof Error ? error : new Error(String(error)))
      return
    }
    // Viewers may have left while the browser was starting.
    await this.openStream()
  }

  /** Attach the screencast to the active page's CDP session. */
  private async openStream(): Promise<void> {
    if (this.viewers.size === 0 || this.stream !== undefined || this.cdp === undefined) return
    this.stream = await startScreencast(
      this.cdp,
      {
        quality: this.config.quality,
        maxWidth: this.config.maxWidth,
        maxHeight: this.config.maxHeight,
        everyNthFrame: this.config.everyNthFrame,
      },
      frame => { for (const viewer of this.viewers) viewer(frame) },
      (error: unknown) => {
        // A refused acknowledgement is the one failure that silently ends the
        // stream; nothing else observes it, so it is reported here.
        this.logger.warn(error instanceof Error ? error : new Error(String(error)))
      },
    )
  }

  /** Detach the screencast. */
  private async closeStream(): Promise<void> {
    const stop = this.stream
    this.stream = undefined
    if (stop !== undefined) await stop().catch(() => {})
  }

  /** The CDP session, or a failure naming the browser state. */
  private cdpSession(): CDPSession {
    if (this.cdp === undefined) throw new Error(this.unusable())
    return this.cdp
  }

  /** The active page, or a failure naming the browser state. */
  private requirePage(): Page {
    if (this.page === undefined) throw new Error(this.unusable())
    return this.page
  }

  /** Why there is nothing to act on, naming the state and its cause. */
  private unusable(): string {
    return `dsh-browser: session ${this.sessionId}'s browser is ${this.state}`
      + `${this.reason === undefined ? '' : ` (${this.reason})`}`
  }

  /** Record a state change and tell the watchers. */
  private setState(state: BrowserState): void {
    this.host.state = state
    this.publish()
  }

  /** Tell the watchers the status moved. */
  private publish(): void {
    const status = this.status()
    for (const watcher of this.watchers) watcher(status)
  }

  // ---- What the browser process tells this conversation -------------------

  /** The process started, or its state changed. */
  hostChanged(): void {
    this.publish()
  }

  /** The process went away, taking this conversation's pages with it. */
  hostGone(_reason: string): void {
    this.forgetOwnState()
    this.publish()
  }

  /**
   * A page the browser opened while this conversation was acting.
   *
   * This is the only moment the page can be attributed: the protocol carries no
   * "who opened this", and `openerId` exists only for the `window.open` path, so
   * the attribution is the *action* that was running. A page that appeared while
   * this conversation's call was in flight is its own; nothing else is.
   * @param page - the new page, before anything has adopted it.
   */
  hostPage(page: Page): void {
    this.offer(page)
  }
}
