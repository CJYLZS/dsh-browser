/**
 * Where the mirrored frame is drawn inside the pane, and the marks the pane
 * draws over it for the actions the agent takes.
 *
 * This module is free of React and of the DOM on purpose. The frame geometry is
 * the one thing a press forwarded to the page and a marker drawn over it must
 * agree about: the canvas fits the frame into its box with `object-fit:
 * contain`, so the drawn picture is smaller than the box on one axis and
 * centred in it — a wide page in a narrow Sidebar is letterboxed, a tall one in
 * a wide pane is pillarboxed. Measuring against the box instead of the picture
 * would offset every press wherever the two aspect ratios differ.
 *
 * `view.tsx` renders what this file decides; it does not compute it.
 */

/**
 * A rectangle, in whatever coordinates its caller measures in.
 *
 * The same type serves a DOMRect in client coordinates (a canvas's box) and a
 * box in the pane's own coordinates, because only the arithmetic on it matters
 * here and it is the same arithmetic either way.
 */
export interface StageRect {
  /** Distance from the coordinate space's left edge to the rectangle's. */
  readonly left: number
  /** Distance from the coordinate space's top edge to the rectangle's. */
  readonly top: number
  /** How wide the rectangle is. */
  readonly width: number
  /** How tall the rectangle is. */
  readonly height: number
}

/** A point in the pane, in pixels from its top-left corner. */
export interface StagePoint {
  /** Pixels from the pane's left edge. */
  readonly left: number
  /** Pixels from the pane's top edge. */
  readonly top: number
}

/**
 * What one transient marker depicts.
 *
 * `click` and `double` are presses at a point; `type` is a field taking text;
 * `hover` is a pointer arriving somewhere without pressing anything, which is
 * the one of the four that must not be drawn as a press.
 */
export type CursorKind = 'click' | 'double' | 'type' | 'hover'

/** One marker the pane has placed and has not yet forgotten. */
export interface CursorMark {
  /** Identifies the mark in the render, so a redraw does not restart its animation. */
  readonly id: number
  /** What it depicts. */
  readonly kind: CursorKind
  /** Horizontal position, in pixels from the pane's left edge. */
  readonly left: number
  /** Vertical position, in pixels from the pane's top edge. */
  readonly top: number
  /** When it was queued, in epoch milliseconds, which is what expires it. */
  readonly at: number
}

/** How long one marker lives before it is forgotten, in milliseconds. */
export const MARKER_TTL_MS = 700

/**
 * How many markers may be on screen at once.
 *
 * A page clicked in a loop would otherwise grow this list for as long as the
 * agent keeps clicking; the newest few are the ones a person reads, and six
 * still shows a rapid burst as a burst.
 */
export const MAX_MARKERS = 6

/**
 * Where `object-fit: contain` draws a frame inside its box.
 *
 * The frame is scaled down until it fits and centred on the axis it does not
 * fill, which is the letterbox and the pillarbox above. A box or a frame with no
 * area answers with an empty rectangle, so no caller divides by its size.
 * @param boxWidth - the box the picture is fitted into, in pixels.
 * @param boxHeight - the box's height, in pixels.
 * @param frameWidth - the picture's intrinsic width, e.g. `canvas.width`.
 * @param frameHeight - the picture's intrinsic height.
 * @returns the drawn picture's rectangle inside the box.
 */
export function frameRect(boxWidth: number, boxHeight: number, frameWidth: number, frameHeight: number): StageRect {
  if (!(boxWidth > 0) || !(boxHeight > 0) || !(frameWidth > 0) || !(frameHeight > 0)) {
    return { left: 0, top: 0, width: 0, height: 0 }
  }
  const scale = Math.min(boxWidth / frameWidth, boxHeight / frameHeight)
  const width = frameWidth * scale
  const height = frameHeight * scale
  return { left: (boxWidth - width) / 2, top: (boxHeight - height) / 2, width, height }
}

/**
 * Where a pointer landed, as a fraction of the frame.
 *
 * The canvas's own press handling goes through this, which is what keeps a
 * forwarded click and a drawn marker on one division instead of two that can
 * drift apart.
 * @param rect - the canvas's box, in the coordinates the pointer arrived in.
 * @param frameWidth - the frame's intrinsic width.
 * @param frameHeight - the frame's intrinsic height.
 * @param clientX - pointer x, in the same coordinates as `rect`.
 * @param clientY - pointer y, in the same coordinates as `rect`.
 * @returns the position in `0..1` of the frame, clamped to the frame.
 */
export function clientToFraction(
  rect: StageRect,
  frameWidth: number,
  frameHeight: number,
  clientX: number,
  clientY: number,
): { readonly x: number; readonly y: number } {
  const frame = frameRect(rect.width, rect.height, frameWidth, frameHeight)
  if (frame.width <= 0 || frame.height <= 0) return { x: 0, y: 0 }
  return {
    x: clamp((clientX - rect.left - frame.left) / frame.width),
    y: clamp((clientY - rect.top - frame.top) / frame.height),
  }
}

/**
 * Where a fraction of the frame sits inside the pane.
 *
 * The inverse of {@link clientToFraction}: the host normalises an action
 * against the page's viewport, and this turns that back into a pixel the pane
 * can draw at. The two routes agree because both go through {@link frameRect}.
 * @param boxWidth - the pane's width, in pixels.
 * @param boxHeight - the pane's height, in pixels.
 * @param frameWidth - the frame's intrinsic width.
 * @param frameHeight - the frame's intrinsic height.
 * @param x - horizontal position as a fraction of the frame.
 * @param y - vertical position as a fraction of the frame.
 * @returns the position in the pane, or `undefined` when there is nothing to draw on.
 */
export function fractionToStage(
  boxWidth: number,
  boxHeight: number,
  frameWidth: number,
  frameHeight: number,
  x: number,
  y: number,
): StagePoint | undefined {
  const frame = frameRect(boxWidth, boxHeight, frameWidth, frameHeight)
  if (frame.width <= 0 || frame.height <= 0) return undefined
  return {
    left: frame.left + clamp(x) * frame.width,
    top: frame.top + clamp(y) * frame.height,
  }
}

/**
 * Add one marker to the pane's queue.
 *
 * Expired marks are dropped on the way in, so a queue nothing has drawn from
 * cannot keep one alive past its moment; the cap is what keeps a page clicked
 * in a loop from growing the list, and the newest marks are the ones kept.
 * @param queue - the marks currently held, oldest first.
 * @param mark - the mark to add.
 * @returns the queue with the mark, expired marks dropped, capped at {@link MAX_MARKERS}.
 */
export function queueMarker(queue: readonly CursorMark[], mark: CursorMark): readonly CursorMark[] {
  const live = pruneMarkers(queue, mark.at)
  const next = [...live, mark]
  return next.length <= MAX_MARKERS ? next : next.slice(next.length - MAX_MARKERS)
}

/**
 * Drop the markers that have outlived their moment.
 * @param queue - the marks currently held, oldest first.
 * @param now - the current instant, in epoch milliseconds.
 * @param ttl - how long one mark lives, in milliseconds.
 * @returns the marks still worth drawing, oldest first.
 */
export function pruneMarkers(
  queue: readonly CursorMark[],
  now: number,
  ttl = MARKER_TTL_MS,
): readonly CursorMark[] {
  return queue.filter(mark => now - mark.at < ttl)
}

/**
 * Read one `cursor` frame's payload.
 *
 * The payload crosses a WebSocket, so this is where a field of the wrong type is
 * dropped instead of drawn: a marker is placed at whatever numbers arrive, and a
 * string position would place it at `NaN`, which the browser paints nowhere and
 * reports nothing about.
 * @param value - the frame's `cursor` field, as parsed.
 * @returns the normalized action, or `undefined` when it is not one.
 */
export function readCursor(
  value: unknown,
): { readonly kind: CursorKind; readonly x: number; readonly y: number } | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const said = value as Record<string, unknown>
  const kind = said['kind']
  if (kind !== 'click' && kind !== 'double' && kind !== 'type' && kind !== 'hover') return undefined
  const x = said['x']
  const y = said['y']
  if (typeof x !== 'number' || typeof y !== 'number') return undefined
  if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined
  return { kind, x, y }
}

/**
 * One coordinate, clamped to the `0..1` a fraction of the frame may be.
 * @param value - the candidate fraction.
 * @returns the fraction inside `0..1`, or 0 for a value that is not a number.
 */
function clamp(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}
