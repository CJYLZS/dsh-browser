# Agent Note: Round 2 UX, Stability, Hover, and Wait Extensions

Status: implemented

## Problem

Multi-platform rich-text publishing tests (2026-12-10) exposed several high-cost friction points and one hard failure across ~280 tool calls:

1. **Scaled-DPI screenshot crash (P0-1)**: On Windows 125%/150% display scaling, viewport dimensions arrive as floating-point CSS pixels (e.g. `1236.6667 × 1225.3333`), failing `browser_screenshot`'s `integer` output schema validation (`"value.width" must be an integer`).
2. **No negative or attribute waits (P0-2)**: `browser_wait` could only wait for an element to appear or become enabled, forcing 60–70 steps of manual `browser_evaluate` polling for disappearing upload placeholders (`![Uploading image]`) or `<img src>` switching from `blob:`/`data:` to `https://`.
3. **No hover tool and blind hidden-match failures (P0-3)**: Hover-revealed controls (`visibility: hidden` until hovering a container) were invisible to the AX tree; `browser_click` and `browser_snapshot(find)` simply reported no match with no hint that hidden DOM matches existed.
4. **Upload observability and tight chooser timeout (P1-4)**: `browser_upload` returned immediately after dispatching the event without indicating whether the upload settled or was ignored, and `chooser` mode's 5 s default timeout was tight for animated modals.
5. **Duplicate payload on HTML paste (P1-5)**: Pasting long rich-text articles required passing both `html` and `value`, doubling output tokens and risking divergence.
6. **Controlled input false positives (P1-6)**: React/Vue controlled `<input>`/`<textarea>` fields sometimes showed the typed DOM value without updating internal framework state.
7. **Multi-match selection friction (P2-7)** and **silent keyboard drops in rich-text fields (P2-8)**: Ambiguous matches required brittle CSS `:last-of-type` hacks, and fields swallowing keystrokes failed with `unchanged` instead of retrying via `paste`.
8. **Intermittent `browser_wait` `"time" must be an integer` report (P2-9)**: Needed verification of whether the plugin coerced or corrupted `time`.

## Decision

1. **Integer pixel rounding (`src/browser/session-browser.ts`, `src/tools/index.ts`)**: Normalize screenshot `width`/`height` through `wholePixels()` (`Math.round`, clamped non-negative) in both `SessionBrowser.screenshot()` and the `browser_screenshot` output builder.
2. **0-based locator `index` (`src/browser/locate.ts`, `src/browser/session-browser.ts`, `src/tools/index.ts`)**: Add optional non-negative integer `index` to `Locator` and `LOCATOR_PARAMETERS` (shared across click/hover/type/upload/wait/screenshot), keeping strict ambiguity refusal when `index` is omitted and giving explicit out-of-range/negative/`ref+index` errors.
3. **`browser_wait` extensions (`src/browser/session-browser.ts`, `src/browser/locate.ts`, `src/tools/index.ts`)**:
   - Add mutually exclusive `absent`, `hidden`, and `attribute` (`pattern` / `notPattern`, compiled eagerly in `waitCondition()` so invalid regexes fail immediately).
   - `null` attribute values never satisfy `notPattern`, preventing false positives before `src` is populated; long `attributeValue` strings are clipped at 200 chars.
   - Extend `text` locator matching in `locate.ts` to read AX `value` on text-input roles (`textbox`, `searchbox`, `combobox`, `spinbutton`) so `absent` reliably sees disappearing textarea/input placeholders.
4. **Dedicated `browser_hover` tool + hidden DOM match diagnostics (`src/browser/hidden.ts`, `src/browser/session-browser.ts`, `src/tools/index.ts`, `src/client/overlay.ts`, `src/client/view.tsx`)**:
   - Register `browser_hover` as the 11th tool (element target or viewport `x`/`y`, `mouseMoved` only, allows hovering disabled controls, renders a non-ripple fading dot in the sidebar cursor overlay).
   - On zero visible matches in `browser_click`, `browser_hover` (including selector hits with no visible box), and `browser_snapshot({ find })`, run a read-only bounded DOM probe (traversing open shadow roots and same-origin frames) and append `Note: found N hidden match(es) in DOM (e.g. <reason>); try hovering its container or using paste/input mode.` when hidden matches exist.
5. **Upload settle & 10 s chooser default (`src/browser/session-browser.ts`, `src/tools/index.ts`)**:
   - Raise `chooser` default `timeoutMs` from `5000` to `10000`.
   - Add optional `settleMs` (default `0`, max `60000`): capture pre-upload `<img>` `src` and editable text baselines, poll in-page for settled non-`blob:`/`data:` images or settled text changes (returning early once settled, never throwing on timeout), and report a nested `settle: { settled, images?, textChanged? }` summary.
6. **`browser_type` upgrades (`src/browser/session-browser.ts`, `src/tools/index.ts`)**:
   - Replace `stripHtml` with `htmlToPlainText()` and allow omitting `value` when `mode: "paste"` has `html`.
   - Add `mode: "set"` for `<input>`/`<textarea>`: write via `ownerDocument.defaultView`'s native `HTMLInputElement`/`HTMLTextAreaElement` prototype `value` setter and dispatch bubbling `input` and `change` events.
   - Add `submit: true` shorthand (equivalent to `key: "Enter"`, mutually exclusive with `key`).
   - In default `type` mode, when a non-empty write reads back `unchanged`, automatically retry once with `paste` and report `fellBackTo: "paste"` (`fell back to paste`) on success.
7. **P2-9 finding**: Verified `src/tools/index.ts` and `src/browser/session-browser.ts` never mutate or cast `time`; `"time" must be an integer` is produced deterministically by `dsh-tools`'s `validateJsonSchemaValue` before the tool executes whenever the caller passes a non-integer. Clarified `"whole milliseconds"` in the parameter description and pinned it with schema tests.

## Alternatives considered

- **Adding `hover: true` parameter on `browser_click` instead of `browser_hover`**: Smaller tool count (10 vs 11), but conflates non-pressing pointer arrival with clicking semantics. A dedicated `browser_hover` tool makes intent unambiguous for both models and sidebar cursor rendering.
- **Top-level `settled` field on `browser_upload` result**: Rejected because `ActionReport.settled` already denotes DOM quietness after an action; nesting under `settle: { settled, images?, textChanged? }` preserves existing field semantics.
- **Relaxing `browser_wait.time` schema from `integer` to `number`**: Rejected to stay consistent with `timeoutMs` and avoid silently accepting fractional millisecond inputs.

## Consequences

- Tool surface grows from 10 to 11 tools (`browser_hover` added); `skills/dsh-browser/SKILL.md`, `README.md`, `README.zh.md`, and `test/skill.test.ts` updated accordingly.
- Committed `lib/index.js` and `lib/client.js` rebuilt to match source.
- Zero site-specific logic introduced; all probes (hidden DOM matches, upload settle, native setter) remain generic across sites.

## Testing

- `pnpm run typecheck` — passed (0 errors).
- `pnpm test` — **788/788 passed** across all test files (including new `test/hidden.test.ts` and expanded `locate`, `aria`, `tools`, `session-browser`, `ptc`, `client-overlay`, `artifact`, `skill`, and `notes` tests).
- `pnpm run build` — succeeded, producing updated `lib/index.js`, `lib/client.js`, and sourcemaps verified by `test/artifact.test.ts`.
- Live Chrome verification of the hidden-match DOM probe covered 9 scenarios (visibility:hidden container, opacity:0, display:none, hidden attribute, selector, role+name, open shadow root, same-origin iframe, and zero-match query).
