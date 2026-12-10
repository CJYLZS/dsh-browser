/**
 * The mirror's viewer: a canvas fed by the plugin's WebSocket, and the few
 * controls that act on the browser behind it.
 *
 * Input leaves as fractions of the frame rather than pixels, so the host never
 * needs to know the viewer's size and resizing the Sidebar cannot shift a
 * click. Which message a keystroke becomes — text, a chord, or nothing — is
 * decided in `keys.ts`, against the same key table the host dispatches from.
 *
 * Styles are inline: this plugin builds its client bundle outside the
 * repository's stylesheet pipeline, so a CSS import would have no owner.
 */
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactElement, type ReactNode } from 'react'
import type { SidebarRightTabInfo, UseSidebarRightTabInfo } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { openPageRequest, restartRoute } from './api.ts'
import { clipboardChord, clipboardReply, pasteMessage, type ReadingChord } from './clipboard.ts'
import { AddressGlobe } from './glyph.ts'
import { keyMessage } from './keys.ts'
import {
  clientToFraction,
  fractionToStage,
  MARKER_TTL_MS,
  pruneMarkers,
  queueMarker,
  readCursor,
  type CursorMark,
} from './overlay.ts'
import { targetIdOf } from './pages.ts'
import { streamUrl } from './stream-url.ts'
import { en, type DshBrowserKey } from './locales.ts'

/** Absolute path the host serves the mirror on. */
const STREAM_PATH = '/dsh-browser/stream'

/** Milliseconds between forwarded pointer moves, so a drag does not flood the socket. */
const MOVE_INTERVAL_MS = 33

/** What the viewer knows about the browser it mirrors. */
interface MirrorStatus {
  readonly state: 'idle' | 'starting' | 'ready' | 'failed' | 'closed'
  readonly debugPort?: number | undefined
  readonly url?: string | undefined
  readonly error?: string | undefined
}

/** Composed slot props for this body. */
export interface BrowserBodyProps {
  /**
   * The session this pane belongs to.
   *
   * It is what the viewer names on the socket, and therefore the only thing
   * that decides which browser is mirrored here: two conversations open the
   * same pane and see two different browsers.
   */
  readonly sessionId: string
  /** Copy for this namespace; without it the built-in English dictionary is used. */
  readonly t?: (key: DshBrowserKey) => string
  /**
   * The tab this body is mounted in.
   *
   * Supplied by the Sidebar's own seat alongside whatever `inject` names. A tab
   * names the page it mirrors — its address is built from the page's CDP target
   * id — and that is what decides which page is mirrored here and driven from
   * here: one tab, one page. A tab that names no page (the guide entry's, while
   * the browser is starting) mirrors the page the tools act on.
   */
  readonly useTabInfo?: UseSidebarRightTabInfo | undefined
}

/** Translate one key, falling back to the bundled dictionary at this dynamic boundary. */
function copyOf(t: BrowserBodyProps['t']): (key: DshBrowserKey) => string {
  return key => t === undefined ? en[key] : t(key)
}

/**
 * Where a pointer event landed, as a fraction of the frame.
 *
 * The geometry itself lives in `overlay.ts` because the marker the pane draws
 * for the agent's own presses is placed with the same arithmetic: one division,
 * so a click forwarded to the page and a ring drawn over it cannot drift.
 * @param element - the canvas the event arrived on.
 * @param clientX - pointer x in viewport coordinates.
 * @param clientY - pointer y in viewport coordinates.
 * @returns the position in `0..1` of the frame, clamped to the frame.
 */
function fractionOf(element: HTMLCanvasElement, clientX: number, clientY: number): { x: number; y: number } {
  return clientToFraction(
    element.getBoundingClientRect(),
    element.width,
    element.height,
    clientX,
    clientY,
  )
}

/**
 * Name a DOM button number the way the host's input messages spell it.
 * @param button - the event's button number.
 * @returns the matching button name.
 */
function buttonOf(button: number): 'left' | 'middle' | 'right' {
  if (button === 1) return 'middle'
  if (button === 2) return 'right'
  return 'left'
}

/**
 * Put text on the system clipboard from the page the user is looking at.
 *
 * The async API is the first choice; a browser that refuses it outside its own
 * idea of a gesture still honours the older hidden-textarea route, which is the
 * fallback VS Code's web clipboard keeps as well. Focus is restored either way:
 * the temporary field is a document-wide side effect, and the user's next
 * keystroke belongs wherever it was going.
 * @param text - the text to place on the clipboard.
 */
async function writeClipboard(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    return
  } catch {
    // The async API is refused here; the route below is why this function exists.
  }
  const previous = document.activeElement
  const field = document.createElement('textarea')
  field.setAttribute('aria-hidden', 'true')
  field.style.cssText = 'position:absolute;left:-9999px;top:0;width:1px;height:1px'
  field.value = text
  document.body.appendChild(field)
  field.select()
  try {
    document.execCommand('copy')
  } finally {
    field.remove()
    if (previous instanceof HTMLElement) previous.focus()
  }
}

/** Height of the address bar, which its pill radius is derived from. */
const OMNIBOX_HEIGHT = 30

/**
 * The design tokens the address bar borrows, so it matches the app in either
 * theme. `--dsw-alias-*` are the theme's own aliases: a layer for the field, a
 * border for its edge, and label colours for the text and the icons.
 */
const style: Readonly<Record<string, CSSProperties>> = {
  // Both of these state a height and then add padding or a border to it, so they
  // size to the border box: without that the pane is 12px taller than the box it
  // is given and cuts off its own last row, and the address bar is 2px taller
  // than the radius drawn on it.
  root: {
    boxSizing: 'border-box', display: 'flex', flexDirection: 'column',
    height: '100%', minHeight: 0, gap: '6px', padding: '6px',
  },
  omnibox: {
    boxSizing: 'border-box', display: 'flex', alignItems: 'center', gap: '2px', flex: '0 0 auto',
    height: `${String(OMNIBOX_HEIGHT)}px`, padding: '0 3px 0 9px',
    borderRadius: `${String(OMNIBOX_HEIGHT / 2)}px`,
    background: 'var(--dsw-alias-bg-layer-3)',
    border: '0.5px solid var(--dsw-alias-border-l4)',
  },
  omniboxFocused: { borderColor: 'var(--dsw-alias-state-business-primary)' },
  scheme: { display: 'flex', alignItems: 'center', flex: '0 0 auto', color: 'var(--dsw-alias-label-tertiary)' },
  schemeInsecure: { color: 'var(--dsw-alias-state-warn-label)' },
  address: {
    flex: '1 1 auto', minWidth: 0, height: '100%', padding: '0 4px',
    border: 'none', outline: 'none', background: 'transparent',
    color: 'var(--dsw-alias-label-primary)', font: 'inherit', fontSize: '12px',
  },
  iconButton: {
    display: 'flex', alignItems: 'center', justifyContent: 'center', flex: '0 0 auto',
    width: `${String(OMNIBOX_HEIGHT - 6)}px`, height: `${String(OMNIBOX_HEIGHT - 6)}px`,
    padding: 0, border: 'none', borderRadius: '50%', cursor: 'pointer',
    background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
  },
  iconButtonHovered: {
    background: 'var(--dsw-alias-interactive-bg-hover)',
    color: 'var(--dsw-alias-label-primary)',
  },
  stage: { position: 'relative', flex: '1 1 auto', minHeight: 0, overflow: 'hidden', background: '#101418' },
  canvas: { display: 'block', width: '100%', height: '100%', objectFit: 'contain', outline: 'none' },
  // The paste sink stays in the document but out of the way: a browser pastes
  // into whatever is focused, and for the length of a Ctrl+V this is it.
  pasteSink: {
    position: 'absolute', left: '-9999px', top: 0, width: '1px', height: '1px',
    padding: 0, border: 'none', opacity: 0, resize: 'none',
  },
  note: {
    position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', gap: '8px',
    alignItems: 'center', justifyContent: 'center', textAlign: 'center', padding: '12px',
    fontSize: '12px', color: '#93a1b0', pointerEvents: 'none',
  },
  // The canvas is the page, so the overlay sits on whatever colour that page
  // happens to be: without its own background it disappears on a white one.
  noteCard: {
    display: 'flex', flexDirection: 'column', gap: '8px', alignItems: 'center',
    maxWidth: '90%', padding: '10px 14px', borderRadius: '8px',
    background: 'rgba(16, 20, 24, 0.88)', color: '#d7dee6', lineHeight: 1.5,
  },
  // The overlay ignores pointer events so a click reaches the page beneath it;
  // its button has to opt back in.
  noteButton: {
    padding: '4px 8px', fontSize: '12px', cursor: 'pointer', pointerEvents: 'auto',
    background: 'var(--dsw-alias-button-primary-fill)', color: 'var(--dsw-alias-label-primary-foreground)',
    border: 'none', borderRadius: 'var(--dsw-radius-sm)',
  },
  status: {
    flex: '0 0 auto', display: 'flex', gap: '6px', alignItems: 'center',
    fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)',
  },
  statusText: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  statusButton: {
    flex: '0 0 auto', padding: '2px 8px', fontSize: '11px', cursor: 'pointer', borderRadius: 'var(--dsw-radius-sm)',
    border: '0.5px solid var(--dsw-alias-border-l2)', background: 'transparent',
    color: 'var(--dsw-alias-label-secondary)',
  },
  // Where the agent's own actions are drawn. It sits over the canvas — the
  // element after it paints above — and takes no pointer events, so every
  // press, wheel and keystroke still reaches the page beneath it.
  stageOverlay: { position: 'absolute', inset: 0, overflow: 'hidden', pointerEvents: 'none' },
  // A mark is a point, not a box: the ring and the dot are centred on it by
  // their own negative margins, so the animations can own `transform` alone.
  markerAnchor: { position: 'absolute', width: 0, height: 0, pointerEvents: 'none' },
  markerRing: {
    position: 'absolute', left: 0, top: 0, width: '22px', height: '22px',
    marginLeft: '-11px', marginTop: '-11px', borderRadius: '50%',
    border: '2px solid var(--dsw-alias-state-business-primary)', opacity: 0,
  },
  markerRingSoft: { borderWidth: '1.5px' },
  markerDot: {
    position: 'absolute', left: 0, top: 0, width: '7px', height: '7px',
    marginLeft: '-3.5px', marginTop: '-3.5px', borderRadius: '50%',
    background: 'var(--dsw-alias-state-business-primary)', opacity: 1,
  },
}

/** How long a double click's second ring waits before it starts, in milliseconds. */
const DOUBLE_RING_DELAY_MS = 110

/**
 * One transient marker, drawn over the mirrored frame.
 *
 * Nothing here touches the page: this is the pane's own overlay, and it takes no
 * pointer events. The animation uses the Web Animations API rather than a
 * stylesheet or a CSS transition, because the client bundle has no stylesheet
 * and a transition cannot describe a pulse that runs once and stops. The
 * animations are cancelled when the marker unmounts, and how long the marker
 * exists at all is the parent's timer — one clock, so nothing is drawn after it
 * was forgotten.
 * @param props - the marker, already placed in the pane's coordinates.
 * @returns the marker.
 */
function CursorMarker({ mark }: { readonly mark: CursorMark }): ReactElement {
  const ringRef = useRef<HTMLSpanElement | null>(null)
  const echoRef = useRef<HTMLSpanElement | null>(null)
  const dotRef = useRef<HTMLSpanElement | null>(null)
  useEffect(() => {
    const running: Animation[] = []
    /**
     * Start one animation, when the browser has the API at all.
     * @param element - what to animate.
     * @param keyframes - the frames to run.
     * @param options - duration, delay, and easing.
     */
    const play = (element: HTMLElement | null, keyframes: Keyframe[], options: KeyframeAnimationOptions): void => {
      if (element === null || typeof element.animate !== 'function') return
      running.push(element.animate(keyframes, options))
    }
    if (mark.kind === 'hover') {
      // A hover is a pointer arriving, not a press: the dot appears where it
      // landed and fades, and nothing expands from it — a ripple here would say
      // something was pressed, which is the one thing a hover did not do.
      play(dotRef.current, [
        { opacity: 0 },
        { opacity: 1, offset: 0.25 },
        { opacity: 1, offset: 0.7 },
        { opacity: 0 },
      ], { duration: MARKER_TTL_MS, easing: 'ease-out' })
    } else if (mark.kind === 'type') {
      // A field taking text is not a press: one soft ring that swells a little
      // and fades, so "the agent is writing here" reads without reading as a click.
      play(ringRef.current, [
        { opacity: 0.7, transform: 'scale(0.85)' },
        { opacity: 0.35, transform: 'scale(1)', offset: 0.35 },
        { opacity: 0, transform: 'scale(1.1)' },
      ], { duration: MARKER_TTL_MS, easing: 'ease-out' })
    } else {
      play(ringRef.current, [
        { opacity: 0.9, transform: 'scale(0.45)' },
        { opacity: 0, transform: 'scale(2.4)' },
      ], { duration: MARKER_TTL_MS, easing: 'cubic-bezier(0.2, 0.6, 0.2, 1)' })
      play(dotRef.current, [
        { opacity: 1 },
        { opacity: 1, offset: 0.55 },
        { opacity: 0 },
      ], { duration: MARKER_TTL_MS, easing: 'ease-out' })
      if (mark.kind === 'double') {
        // The second ring is what makes a double click look like two: the page
        // reads the pair as one gesture, and so should the mark.
        play(echoRef.current, [
          { opacity: 0.7, transform: 'scale(0.45)' },
          { opacity: 0, transform: 'scale(2)' },
        ], {
          duration: MARKER_TTL_MS - DOUBLE_RING_DELAY_MS,
          delay: DOUBLE_RING_DELAY_MS,
          easing: 'ease-out',
        })
      }
    }
    return () => { for (const animation of running) animation.cancel() }
  }, [mark.kind])
  return (
    <div style={{ ...style.markerAnchor, left: `${String(mark.left)}px`, top: `${String(mark.top)}px` }}>
      {mark.kind === 'hover'
        ? null
        : <span ref={ringRef} style={{ ...style.markerRing, ...mark.kind === 'type' ? style.markerRingSoft : {} }} />}
      {mark.kind === 'double' ? <span ref={echoRef} style={style.markerRing} /> : null}
      {mark.kind === 'type' ? null : <span ref={dotRef} style={style.markerDot} />}
    </div>
  )
}

/** The lock a secure address shows, drawn at the size the bar's icons share. */
const LOCK_ICON = (
  <>
    <rect x="3.5" y="7" width="9" height="6.5" rx="2" />
    <path d="M5.75 7V5.25a2.25 2.25 0 0 1 4.5 0V7" />
  </>
)

/** The circular arrow a page that needs no navigation shows. */
const RELOAD_ICON = (
  <>
    <path d="M12.75 8a4.75 4.75 0 1 1-1.4-3.36" />
    <path d="M12.9 2.6v3.1h-3.1" />
  </>
)

/** The arrow an edited address shows, which submits it. */
const GO_ICON = (
  <>
    <path d="M3 8h9.5" />
    <path d="M9 4.5 12.5 8 9 11.5" />
  </>
)

/**
 * One icon control inside the address bar.
 *
 * Hover is tracked in state rather than by a stylesheet: this plugin's client
 * bundle has no stylesheet of its own, so every appearance here is an inline
 * style, and a pseudo-class is not one.
 * @param props - the icon, its accessible name, and what it does.
 * @returns the button.
 */
function IconButton(props: {
  readonly label: string
  readonly icon: ReactNode
  readonly onClick: () => void
  readonly submit?: boolean
}): ReactElement {
  const [hovered, setHovered] = useState(false)
  return (
    <button
      type={props.submit === true ? 'submit' : 'button'}
      aria-label={props.label}
      title={props.label}
      onClick={props.onClick}
      onMouseEnter={() => { setHovered(true) }}
      onMouseLeave={() => { setHovered(false) }}
      style={{ ...style.iconButton, ...hovered ? style.iconButtonHovered : {} }}
    >
      <svg
        width="14"
        height="14"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {props.icon}
      </svg>
    </button>
  )
}

/**
 * The mirror's body: canvas, address bar, and the browser's own status.
 * @param props - composed slot props.
 * @returns the viewer.
 */
export function BrowserBody({ sessionId, t, useTabInfo }: BrowserBodyProps): ReactNode {
  const copy = copyOf(t)
  // Read once per render, the way a hook is read: it is what says which page
  // this pane is on.
  const tab: SidebarRightTabInfo | undefined = useTabInfo?.()
  const pageId = tab === undefined ? undefined : targetIdOf(tab.tab.contentId)
  /**
   * The tab's own id, which is what a pane with no page asks under: the ask is
   * the tab's, so the same tab asking again — remounted by a tab switch, a
   * Session change, or a client reload — opens nothing new.
   */
  const tabId = tab === undefined ? undefined : tab.tab.id
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const socketRef = useRef<WebSocket | undefined>(undefined)
  const lastMoveRef = useRef(0)
  const pasteSinkRef = useRef<HTMLTextAreaElement | null>(null)
  /**
   * What to do with the selection the mirror is about to report.
   *
   * The copy is armed here, on the keystroke, and spent when the answer arrives:
   * the answer is a round trip away, and the chord is what says whether there is
   * anything to write at all.
   */
  const clipboardRef = useRef<((text: string) => void) | undefined>(undefined)
  const [address, setAddress] = useState('')
  const [status, setStatus] = useState<MirrorStatus | undefined>(undefined)
  const [connected, setConnected] = useState(false)
  const [painted, setPainted] = useState(false)
  const [failure, setFailure] = useState<string | undefined>(undefined)
  const [focused, setFocused] = useState(false)
  /** The marks the agent's own actions have left, oldest first. */
  const [marks, setMarks] = useState<readonly CursorMark[]>([])
  const overlayRef = useRef<HTMLDivElement | null>(null)
  /** The removal timer behind each mark, kept so an unmounted pane leaves none running. */
  const markTimersRef = useRef(new Set<ReturnType<typeof setTimeout>>())
  /** Distinguishes two marks at the same point, so a redraw does not restart one's animation. */
  const markSeqRef = useRef(0)

  /**
   * Draw one action the agent took, where it landed on the mirrored page.
   *
   * The position arrives as fractions of the page's viewport — the same
   * normalisation the pane's own input leaves in — so the mark is placed with
   * the geometry `overlay.ts` owns and the two can never disagree. The boxes are
   * measured now rather than remembered: a mark is a fact about the picture on
   * screen at this instant, and a pane may have been resized since the last one.
   * @param cursor - the `cursor` frame's payload, as it came off the wire.
   */
  const placeCursor = useCallback((cursor: unknown): void => {
    const said = readCursor(cursor)
    if (said === undefined) return
    const canvas = canvasRef.current
    const overlay = overlayRef.current
    if (canvas === null || overlay === null) return
    // A canvas that has not drawn a frame has no picture to annotate, and no
    // size to annotate it by.
    if (canvas.width === 0 || canvas.height === 0) return
    const box = canvas.getBoundingClientRect()
    const pane = overlay.getBoundingClientRect()
    const at = fractionToStage(box.width, box.height, canvas.width, canvas.height, said.x, said.y)
    if (at === undefined) return
    const mark: CursorMark = {
      id: (markSeqRef.current += 1),
      kind: said.kind,
      left: at.left + (box.left - pane.left),
      top: at.top + (box.top - pane.top),
      at: Date.now(),
    }
    setMarks(current => queueMarker(current, mark))
    const timer = setTimeout(() => {
      markTimersRef.current.delete(timer)
      setMarks(current => pruneMarkers(current, Date.now()))
    }, MARKER_TTL_MS)
    markTimersRef.current.add(timer)
  }, [])

  // A pane that goes away takes its timers with it; one left behind would set
  // state on a component that no longer exists.
  useEffect(() => () => {
    for (const timer of markTimersRef.current) clearTimeout(timer)
    markTimersRef.current.clear()
  }, [])

  /**
   * Draw one received frame.
   * @param buffer - the JPEG bytes of the frame.
   */
  const drawFrame = useCallback(async (buffer: ArrayBuffer): Promise<void> => {
    const canvas = canvasRef.current
    if (canvas === null) return
    const bitmap = await createImageBitmap(new Blob([buffer], { type: 'image/jpeg' }))
    if (canvas.width !== bitmap.width) canvas.width = bitmap.width
    if (canvas.height !== bitmap.height) canvas.height = bitmap.height
    canvas.getContext('2d')?.drawImage(bitmap, 0, 0)
    bitmap.close()
    setPainted(true)
  }, [])

  useEffect(() => {
    const query: Record<string, string> = { session: sessionId }
    // A tab names its page; the socket is bound to that page, so its frames,
    // its input, and its address bar are the page's whether or not the tools
    // act on it right now.
    if (pageId !== undefined) query.page = pageId
    let cancelled = false
    let socket: WebSocket | undefined
    // A pane with no page is the browser entry's own: it exists to hold the page
    // this ask produces, so it asks for one. This is the only thing that opens a
    // page on the user's behalf — a browser already running gets a tab of its
    // own here rather than the one that is already there.
    //
    // The socket opens after the ask answers, not beside it. Watching never
    // starts a browser — that is what makes closing one from the settings page
    // stick — so a socket opened first would find nothing to watch for exactly
    // as long as the browser takes to start, and draw a failure over it.
    const asking = pageId !== undefined || tabId === undefined
      ? Promise.resolve()
      : openPageRequest(sessionId, tabId).then(() => undefined, () => undefined)
    void asking.then(() => {
      if (cancelled) return
      const opened = new WebSocket(streamUrl(STREAM_PATH, query))
      socket = opened
      socketRef.current = opened
      opened.binaryType = 'arraybuffer'
      opened.onopen = () => { setConnected(true) }
      opened.onclose = () => { setConnected(false) }
      opened.onerror = () => { setConnected(false) }
      opened.onmessage = (event: MessageEvent<string | ArrayBuffer>) => {
        if (typeof event.data !== 'string') {
          void drawFrame(event.data)
          return
        }
        const parsed = JSON.parse(event.data) as {
          type?: string
          status?: MirrorStatus
          message?: unknown
          text?: unknown
          cursor?: unknown
        }
        if (parsed.type === 'status' && parsed.status !== undefined) {
          setStatus(parsed.status)
          setFailure(undefined)
          return
        }
        // The agent acted on the page this pane mirrors: draw where it landed.
        // Nothing here is sent back, and nothing reaches the page.
        if (parsed.type === 'cursor') {
          placeCursor(parsed.cursor)
          return
        }
        // A refused action is otherwise invisible: the status the viewer holds is
        // unchanged, so the failure is what explains why nothing moved.
        if (parsed.type === 'error') setFailure(String(parsed.message))
        // The mirror's selection, on its way back from the host. It is spent at
        // once and can only be spent once: it belongs to the chord that asked.
        if (parsed.type === 'clipboard') {
          const settle = clipboardRef.current
          clipboardRef.current = undefined
          settle?.(String(parsed.text ?? ''))
        }
      }
    })
    return () => {
      cancelled = true
      socketRef.current = undefined
      socket?.close()
    }
  }, [drawFrame, placeCursor, sessionId, pageId, tabId])

  // The agent drives the same browser, so the address bar follows the page
  // rather than owning it.
  const browserUrl = status?.url
  useEffect(() => {
    if (browserUrl !== undefined && browserUrl !== '' && browserUrl !== 'about:blank') setAddress(browserUrl)
  }, [browserUrl])

  /**
   * Send one viewer message.
   * @param payload - the message to encode.
   */
  const send = useCallback((payload: unknown): void => {
    const socket = socketRef.current
    if (socket !== undefined && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload))
  }, [])

  /**
   * Send one input message.
   * @param message - the host's input message.
   */
  const sendInput = useCallback((message: unknown): void => {
    send({ type: 'input', message })
  }, [send])

  /**
   * Ask the host for a browser this pane can use again.
   *
   * The socket carries the ask when it is up, because that is the connection the
   * host already holds for this viewer. It is not up in the one case the button
   * exists for: watching never starts a browser, so a session whose browser was
   * closed from the settings page has no socket at all — the host refused the
   * subscription and closed it. Sending there would be dropped in silence by
   * {@link send}, which is what made this button do nothing exactly when it was
   * needed. The HTTP ask is the path that does start a browser, so it is the
   * fallback: same page ask the entry makes, under the same tab id, which keeps
   * a second click from opening a second page.
   */
  const restart = useCallback((): void => {
    const socket = socketRef.current
    const route = restartRoute(socket !== undefined && socket.readyState === WebSocket.OPEN, tabId)
    if (route.via === 'socket') {
      send({ type: 'restart' })
      return
    }
    if (route.via === 'http') void openPageRequest(sessionId, tabId as string).catch(() => {})
  }, [send, sessionId, tabId])

  /**
   * Arm the clipboard for the chord just pressed.
   *
   * A copy with nothing selected must leave the clipboard alone, and only the
   * mirror knows what is selected, so the write waits for its answer:
   * {@link clipboardReply} is the decision, and this is only where it lands.
   * @param chord - the reading chord that was pressed.
   */
  const armClipboard = useCallback((chord: ReadingChord): void => {
    clipboardRef.current = (text: string): void => {
      const reply = clipboardReply(chord, text)
      if (reply.write !== undefined) void writeClipboard(reply.write)
      if (reply.after !== undefined) sendInput(reply.after)
    }
  }, [sendInput])

  /**
   * Navigate to what the address bar holds.
   *
   * Both Enter and the arrow button land here, because an implicit form
   * submission is not the only way this pane is asked to navigate and the two
   * must not drift apart.
   */
  const submit = useCallback((): void => {
    const target = address.trim()
    if (target !== '') send({ type: 'navigate', url: target })
  }, [address, send])

  const state = status?.state
  const shownUrl = status?.url ?? ''
  /** Whether the address bar holds something the browser is not on. */
  const dirty = address.trim() !== '' && address !== shownUrl
  const secure = shownUrl.startsWith('https://')
  const note = failure !== undefined
    ? failure
    : !connected
      ? copy('connecting')
      : painted && state !== 'failed' && state !== 'closed'
        ? undefined
        : state === 'failed'
          ? `${copy('failed')} ${status?.error ?? ''}`.trim()
          : state === 'starting'
            ? copy('starting')
            : state === 'ready'
              ? copy('waiting')
              : state === 'closed'
                ? `${copy('closed')} ${status?.error ?? ''}`.trim()
                : copy('idle')
  // A browser that is gone or broken cannot be recovered by waiting: the pane
  // offers the one action that does recover it, which is starting a new one.
  const recoverable = failure !== undefined || state === 'failed' || state === 'closed'

  return (
    <div style={style.root}>
      <form
        style={{ ...style.omnibox, ...focused ? style.omniboxFocused : {} }}
        onSubmit={(event) => {
          event.preventDefault()
          submit()
        }}
      >
        <span
          style={{ ...style.scheme, ...secure ? {} : style.schemeInsecure }}
          title={secure ? copy('secure') : copy('insecure')}
        >
          {secure
            ? (
              <svg
                width="14"
                height="14"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.3"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                {LOCK_ICON}
              </svg>
            )
            : <AddressGlobe size={14} />}
        </span>
        <input
          style={style.address}
          value={address}
          placeholder={copy('address')}
          spellCheck={false}
          autoComplete="off"
          aria-label={copy('address')}
          onFocus={(event) => {
            setFocused(true)
            // A browser hands you the whole address to replace, not a caret in it.
            event.currentTarget.select()
          }}
          onBlur={() => { setFocused(false) }}
          onChange={(event) => { setAddress(event.target.value) }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              submit()
            }
          }}
        />
        {dirty
          ? <IconButton label={copy('go')} icon={GO_ICON} onClick={submit} submit />
          : <IconButton label={copy('reload')} icon={RELOAD_ICON} onClick={() => { send({ type: 'reload' }) }} />}
      </form>
      <div style={style.stage}>
        <canvas
          ref={canvasRef}
          tabIndex={0}
          style={style.canvas}
          onContextMenu={(event) => { event.preventDefault() }}
          onMouseDown={(event) => {
            const at = fractionOf(event.currentTarget, event.clientX, event.clientY)
            sendInput({ type: 'mouse', action: 'down', x: at.x, y: at.y, button: buttonOf(event.button), clickCount: 1 })
          }}
          onMouseUp={(event) => {
            const at = fractionOf(event.currentTarget, event.clientX, event.clientY)
            sendInput({ type: 'mouse', action: 'up', x: at.x, y: at.y, button: buttonOf(event.button), clickCount: 1 })
          }}
          onMouseMove={(event) => {
            const now = Date.now()
            if (now - lastMoveRef.current < MOVE_INTERVAL_MS) return
            lastMoveRef.current = now
            const at = fractionOf(event.currentTarget, event.clientX, event.clientY)
            sendInput({ type: 'mouse', action: 'move', x: at.x, y: at.y })
          }}
          onWheel={(event) => {
            const at = fractionOf(event.currentTarget, event.clientX, event.clientY)
            sendInput({ type: 'wheel', x: at.x, y: at.y, deltaX: event.deltaX, deltaY: event.deltaY })
          }}
          onKeyDown={(event) => {
            // The clipboard shortcuts are the pane's, not the mirror's: the page
            // cannot receive them at all, and the system clipboard belongs to the
            // browser the user is in. `clipboard.ts` says why, and which chords.
            const chord = clipboardChord(event)
            if (chord === 'paste') {
              // The browser pastes into whatever is focused when this handler
              // returns, so hand it the sink; the sink's own `paste` event is
              // where the text is read. No permission is involved: the user's
              // keystroke is what lets the browser part with the clipboard.
              pasteSinkRef.current?.focus()
              return
            }
            if (chord !== undefined) {
              event.preventDefault()
              armClipboard(chord)
              send({ type: 'selection' })
              return
            }
            // Text, a chord, or nothing: the decision, and the reasons it is
            // shaped that way, are in `keys.ts` with tests of their own.
            const message = keyMessage(event)
            if (message === undefined) return
            sendInput(message)
            event.preventDefault()
          }}
        />
        {/* The paste sink: the browser's own paste needs something editable to
            land in, and this is where the pane reads it from. Kept out of the
            way and out of the tab order — it is a clipboard pipe, not a field. */}
        <textarea
          ref={pasteSinkRef}
          aria-hidden="true"
          tabIndex={-1}
          value=""
          style={style.pasteSink}
          onChange={() => {}}
          onPaste={(event) => {
            const text = event.clipboardData.getData('text')
            event.preventDefault()
            canvasRef.current?.focus()
            const message = pasteMessage(text)
            if (message !== undefined) sendInput(message)
          }}
        />
        {/* What the agent did, drawn over the picture rather than in it: the
            page never sees this, and the overlay takes no pointer events. */}
        <div ref={overlayRef} aria-hidden="true" style={style.stageOverlay}>
          {marks.map(mark => <CursorMarker key={mark.id} mark={mark} />)}
        </div>
        {note === undefined ? null : (
          <div style={style.note}>
            <div style={style.noteCard}>
              <span>{note}</span>
              {recoverable
                ? (
                  <button type="button" style={style.noteButton} onClick={() => { restart() }}>
                    {copy('restart')}
                  </button>
                )
                : null}
            </div>
          </div>
        )}
      </div>
      <div style={style.status}>
        {/* The address bar carries the page; this row carries what the address
            bar cannot — which browser is behind it. A page is closed from its
            tab, not from inside the pane: the tab is what names it. */}
        <span style={style.statusText}>
          {status?.debugPort === undefined ? '' : `${copy('endpoint')} 127.0.0.1:${status.debugPort}`}
        </span>
      </div>
    </div>
  )
}
