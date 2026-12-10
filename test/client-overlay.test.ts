/**
 * The pane's overlay geometry and its queue of transient marks.
 *
 * Two things live here with answers that can be checked without a browser: where
 * a frame is actually drawn inside a `object-fit: contain` box, and how long a
 * mark the agent's action left is kept. Both are pure arithmetic, which is why
 * the module they live in has no React in it — `view.tsx` draws what this
 * decides, and the module is tested at the level where a mistake is a number
 * rather than a screenshot.
 *
 * The round-trip assertions are the ones that matter: a press forwarded to the
 * page normalises through `clientToFraction`, and the mark drawn for it is
 * placed by `fractionToStage`. Two functions that disagree would put the ring
 * somewhere the click did not go, and nothing else in the pane would notice.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  clientToFraction,
  fractionToStage,
  frameRect,
  MAX_MARKERS,
  MARKER_TTL_MS,
  pruneMarkers,
  queueMarker,
  readCursor,
  type CursorMark,
} from '../src/client/overlay.ts'

/**
 * Assert two numbers are the same number, allowing for the rounding a division
 * and a multiplication introduce.
 * @param actual - what the code produced.
 * @param expected - what the arithmetic says it should be.
 * @param what - description used in the failure message.
 */
function close(actual: number, expected: number, what: string): void {
  assert.ok(
    Math.abs(actual - expected) < 1e-9,
    `${what}: expected ${String(expected)}, got ${String(actual)}`,
  )
}

/**
 * One mark, for the queue tests.
 * @param id - its identity.
 * @param at - when it was queued.
 * @returns the mark.
 */
function mark(id: number, at: number): CursorMark {
  return { id, kind: 'click', left: id, top: id, at }
}

test('a wide frame in a narrow pane is letterboxed, and the geometry says so', () => {
  // A 1280x720 page in a 300x900 Sidebar: the picture fills the width and is
  // centred vertically, which is the case every click used to be offset by.
  const frame = frameRect(300, 900, 1280, 720)
  close(frame.left, 0, 'letterbox left')
  close(frame.width, 300, 'letterbox width')
  close(frame.height, 168.75, 'letterbox height')
  close(frame.top, 365.625, 'letterbox top')
})

test('a tall frame in a wide pane is pillarboxed, and the geometry says so', () => {
  const frame = frameRect(900, 300, 720, 1280)
  close(frame.left, 365.625, 'pillarbox left')
  close(frame.top, 0, 'pillarbox top')
  close(frame.width, 168.75, 'pillarbox width')
  close(frame.height, 300, 'pillarbox height')
})

test('a pointer in a letterboxed pane and the mark drawn for it are the same point', () => {
  const rect = { left: 12, top: 40, width: 300, height: 900 }
  const at = fractionToStage(rect.width, rect.height, 1280, 720, 0.25, 0.75)
  assert.ok(at !== undefined)
  // The stage's own offset is the pane's business; the fraction is measured
  // from the drawn picture, which starts where the letterbox puts it.
  const back = clientToFraction(rect, 1280, 720, rect.left + at.left, rect.top + at.top)
  close(back.x, 0.25, 'letterboxed x round trip')
  close(back.y, 0.75, 'letterboxed y round trip')
})

test('a pointer in a pillarboxed pane and the mark drawn for it are the same point', () => {
  const rect = { left: -8, top: 3, width: 900, height: 300 }
  const at = fractionToStage(rect.width, rect.height, 720, 1280, 0.4, 0.6)
  assert.ok(at !== undefined)
  const back = clientToFraction(rect, 720, 1280, rect.left + at.left, rect.top + at.top)
  close(back.x, 0.4, 'pillarboxed x round trip')
  close(back.y, 0.6, 'pillarboxed y round trip')
})

test('a press in the letterbox margin is clamped onto the picture instead of going negative', () => {
  const rect = { left: 0, top: 0, width: 300, height: 900 }
  // The top-left corner of the box is above and left of the drawn picture: the
  // press still names a point of the frame, at its own edge.
  assert.deepEqual(clientToFraction(rect, 1280, 720, 0, 0), { x: 0, y: 0 })
  assert.deepEqual(clientToFraction(rect, 1280, 720, 300, 900), { x: 1, y: 1 })
})

test('a mark asked for beyond the frame is drawn at the frame edge', () => {
  // The host clamps too; this is the pane refusing to paint outside the picture
  // it mirrored if a value ever arrives unclamped.
  const at = fractionToStage(300, 900, 1280, 720, 1.5, -0.5)
  assert.ok(at !== undefined)
  close(at.left, 300, 'clamped right edge')
  close(at.top, 365.625, 'clamped top edge')
})

test('a box or a frame with no area has nowhere to draw, and says so', () => {
  assert.equal(fractionToStage(0, 0, 1280, 720, 0.5, 0.5), undefined)
  assert.equal(fractionToStage(300, 900, 0, 720, 0.5, 0.5), undefined)
  assert.equal(fractionToStage(300, 900, 1280, 0, 0.5, 0.5), undefined)
  assert.deepEqual(frameRect(0, 0, 1280, 720), { left: 0, top: 0, width: 0, height: 0 })
  // The click path must not divide by that emptiness either: a canvas that has
  // not painted yet reports zero, and a NaN position would be sent to the page.
  assert.deepEqual(clientToFraction({ left: 0, top: 0, width: 0, height: 0 }, 1280, 720, 10, 10), { x: 0, y: 0 })
  assert.deepEqual(clientToFraction({ left: 0, top: 0, width: 300, height: 900 }, 0, 0, 10, 10), { x: 0, y: 0 })
})

test('the queue keeps the newest marks and never grows past its cap', () => {
  let queue: readonly CursorMark[] = []
  for (let index = 0; index < MAX_MARKERS + 3; index += 1) {
    queue = queueMarker(queue, mark(index, index * 10))
  }
  assert.equal(queue.length, MAX_MARKERS)
  assert.deepEqual(queue.map(entry => entry.id), [3, 4, 5, 6, 7, 8], 'the oldest marks were not the ones dropped')
})

test('a mark older than the time to live is pruned, and one still inside it is kept', () => {
  const queue = [mark(1, 1_000), mark(2, 1_000 + MARKER_TTL_MS - 1)]
  assert.deepEqual(pruneMarkers(queue, 1_000 + MARKER_TTL_MS).map(entry => entry.id), [2])
  assert.deepEqual(pruneMarkers(queue, 1_000 + MARKER_TTL_MS - 1).map(entry => entry.id), [1, 2])
})

test('a late mark arriving prunes what expired while nothing was drawing', () => {
  // The pane prunes on a timer, but a timer that never ran — a suspended tab —
  // must not leave a stale mark to be drawn beside a fresh one.
  const queue = queueMarker([mark(1, 1_000), mark(2, 1_200)], mark(3, 1_000 + MARKER_TTL_MS * 2))
  assert.deepEqual(queue.map(entry => entry.id), [3])
})

test('a cursor frame is read strictly, so a wrong field is dropped rather than drawn', () => {
  assert.deepEqual(readCursor({ kind: 'click', x: 0.25, y: 0.5 }), { kind: 'click', x: 0.25, y: 0.5 })
  // A pointer that arrived without pressing is drawn by the pane too: it is the
  // mark a hover leaves, and it is not a press.
  assert.deepEqual(readCursor({ kind: 'hover', x: 0.25, y: 0.5 }), { kind: 'hover', x: 0.25, y: 0.5 })
  assert.equal(readCursor({ kind: 'scroll', x: 0.25, y: 0.5 }), undefined)
  assert.equal(readCursor({ kind: 'click', x: '0.25', y: 0.5 }), undefined)
  assert.equal(readCursor({ kind: 'click', x: 0.25 }), undefined)
  assert.equal(readCursor({ kind: 'click', x: Number.NaN, y: 0.5 }), undefined)
  assert.equal(readCursor(null), undefined)
  assert.equal(readCursor('click'), undefined)
})
