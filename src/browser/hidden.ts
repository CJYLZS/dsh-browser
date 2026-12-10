/**
 * What the DOM holds that a locator could not reach because it is hidden.
 *
 * The accessibility tree a snapshot prints — and the tree every locator reads —
 * describes what a page exposes, not what its markup contains: a button that
 * waits for its container to be hovered, a menu rendered `display: none` until
 * it opens, a control faded in with `opacity: 0`, is not in it at all. A caller
 * that names one of those gets "no element matches", which is true about the
 * page a person can see and completely unhelpful about the page that exists:
 * measured 2026-12-10, a `+ / Add an image` button inside a hover-only container
 * cost twenty steps of DOM archaeology to explain.
 *
 * So this is a second, purely diagnostic question asked **only when the visible
 * answer was nothing**: how many elements match the same locator in the DOM, and
 * what is hiding the first of them. It never decides anything — the refusal or
 * the empty result stands — it only adds one sentence to it, and any failure of
 * its own (a page that went away, a selector it cannot parse) is silence.
 */
import type { Locator } from './locate.ts'
import { queryShape } from './aria.ts'

/**
 * What the probe looks for, in the page's own terms.
 *
 * Serialized into the page, so every field is JSON: a locator's four forms
 * collapse into these four arms, and a `find` query arrives as its shape rather
 * than as a string the page would have to re-parse with different rules.
 */
export type HiddenQuery =
  | { readonly kind: 'selector'; readonly selector: string }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'regex'; readonly source: string; readonly flags: string }
  | { readonly kind: 'role'; readonly role: string; readonly name?: string }

/** What the DOM said about the matches a locator could not reach. */
export interface HiddenMatches {
  /** How many matching elements are hidden; capped by the probe (see `HIDDEN_MATCH_LIMIT`). */
  readonly count: number
  /** How the first one is hidden, in the words the report uses. */
  readonly reason?: string
}

/** The answer that adds nothing: no match, or a probe that could not run. */
export const NO_HIDDEN: HiddenMatches = { count: 0 }

/**
 * How many hidden matches are counted before the walk stops.
 *
 * The note exists to say "it is there, and it is hidden" — the exact size of a
 * hidden subtree is not a fact a caller acts on, and a page that keeps an entire
 * hidden application in its DOM should not be walked to the last node on a path
 * that is already a failure.
 */
const HIDDEN_MATCH_LIMIT = 20

/**
 * The query a locator asks the DOM, when the accessibility tree answered nothing.
 *
 * The same four forms the locator offers, mapped one to one. A locator that
 * names both a role and a name keeps both, because the name is what tells two
 * icon buttons apart; `index` is dropped on purpose — the note counts what is
 * hidden, and which one the caller meant is a question about a list it does not
 * have yet.
 * @param locator - what the caller asked the visible page for.
 * @returns the question to put to the DOM.
 */
export function hiddenQueryOf(locator: Locator): HiddenQuery {
  if (locator.selector !== undefined) return { kind: 'selector', selector: locator.selector }
  if (locator.role !== undefined) {
    return { kind: 'role', role: locator.role, ...locator.name === undefined ? {} : { name: locator.name } }
  }
  return { kind: 'text', text: locator.text ?? '' }
}

/**
 * The query a snapshot's `find` asks the DOM.
 *
 * The expression rules are the ones the snapshot itself used (see `queryShape`),
 * so `/sign ?in/i` searches the DOM with the pattern it searched the printed
 * lines with instead of as a literal string.
 * @param find - the query as the caller wrote it.
 * @returns the question to put to the DOM.
 */
export function hiddenQueryOfFind(find: string): HiddenQuery {
  const shape = queryShape(find)
  return shape.kind === 'text'
    ? { kind: 'text', text: shape.needle }
    : { kind: 'regex', source: shape.source, flags: shape.flags }
}

/**
 * The in-page question "what does this match in the DOM, and what hides it".
 *
 * One synchronous walk of the document, its open shadow roots, and its
 * same-origin frames — the same scope `selectorProbe` resolves selectors in, so
 * the answer is about the page the plugin acts on rather than about its top
 * document alone.
 *
 * Matching is deliberately broader than the accessibility tree's: `aria-label`,
 * `aria-labelledby`, `title`, `placeholder`, a form control's own `value`, and
 * the text of the elements that carry their label as text, plus the role a tag
 * implies when nothing declares one. A page that explains itself through
 * markup is exactly the page this is for, and `display: none` markup has no
 * computed role for the tree to have read.
 *
 * Every match is then asked why it cannot be seen: the `hidden` attribute,
 * `display: none`, `visibility: hidden`, `opacity: 0`, or a box with no area,
 * checked on the element and then on each ancestor (following a shadow root to
 * its host). The first reason seen is kept, because the note names one.
 *
 * The walk is bounded three ways — frames by hop count, elements by the match
 * limit, the ancestor walk by a hop cap — because this runs inside a failure
 * path on a page the plugin has not measured.
 * @param query - what to look for.
 * @returns the expression to evaluate in the page.
 */
export function hiddenMatchProbe(query: HiddenQuery): string {
  return `(() => {
    const query = ${JSON.stringify(query)}
    const LIMIT = ${String(HIDDEN_MATCH_LIMIT)}
    const SKIP = ['script', 'style', 'noscript', 'template', 'head', 'meta', 'link', 'title']
    const squash = (value) => typeof value === 'string' ? value.replace(/\\s+/g, ' ').trim() : ''
    const pattern = query.kind === 'regex' ? new RegExp(query.source, query.flags) : null
    // One needle for the shapes that match words: a text locator's text, or the
    // name half of a role locator. A role with no name never reaches this.
    const raw = query.kind === 'text' ? query.text : (query.kind === 'role' ? (query.name || '') : '')
    const needle = squash(raw).toLowerCase()
    const test = (value) => {
      const said = squash(value).toLowerCase()
      if (said === '') return false
      return pattern === null ? said.includes(needle) : pattern.test(said)
    }
    // A selector the page cannot parse is a question the visible path already
    // refused in its own words; here it only means this probe has nothing to add.
    if (query.kind === 'selector') document.createDocumentFragment().querySelector(query.selector)
    const roots = []
    const visit = (scope, hops) => {
      if (hops > 8) return
      roots.push(scope)
      let frames = []
      try { frames = Array.from(scope.querySelectorAll('iframe, frame')) } catch { frames = [] }
      for (const frame of frames) {
        let inner = null
        try { inner = frame.contentDocument } catch { inner = null }
        if (inner !== null) visit(inner, hops + 1)
      }
    }
    visit(document, 0)
    // What an element is called, in the places a page puts a name. The value is
    // read too, because an <input type="submit" value="Add"> is named by it.
    const names = (element) => {
      const parts = []
      for (const attribute of ['aria-label', 'title', 'placeholder']) {
        const said = element.getAttribute(attribute)
        if (said !== null && said !== '') parts.push(said)
      }
      const labelled = element.getAttribute('aria-labelledby')
      if (labelled !== null) {
        for (const id of labelled.split(/\\s+/)) {
          if (id === '') continue
          let label = null
          try { label = element.ownerDocument.getElementById(id) } catch { label = null }
          if (label !== null) parts.push(label.textContent || '')
        }
      }
      if (typeof element.value === 'string' && element.value !== '') parts.push(element.value)
      return parts
    }
    // The role a tag implies when nothing declares one. Short on purpose: the
    // roles a page hides things behind are the interactive and landmark ones.
    const roleOf = (element) => {
      const declared = squash(element.getAttribute('role') || '').toLowerCase()
      if (declared !== '') return declared.split(' ')[0]
      const tag = element.tagName.toLowerCase()
      const type = (element.getAttribute('type') || '').toLowerCase()
      if (tag === 'button') return 'button'
      if (tag === 'a') return element.hasAttribute('href') ? 'link' : ''
      if (tag === 'textarea') return 'textbox'
      if (tag === 'select') return element.multiple === true ? 'listbox' : 'combobox'
      if (tag === 'input') {
        if (type === 'search') return 'searchbox'
        if (type === 'checkbox') return 'checkbox'
        if (type === 'radio') return 'radio'
        if (type === 'range') return 'slider'
        if (type === 'submit' || type === 'button' || type === 'reset' || type === 'image' || type === 'file') return 'button'
        return 'textbox'
      }
      if (tag === 'img') return 'img'
      if (tag === 'nav') return 'navigation'
      if (tag === 'main') return 'main'
      if (tag === 'aside') return 'complementary'
      if (tag === 'form') return 'form'
      if (tag === 'table') return 'table'
      if (tag === 'ul' || tag === 'ol') return 'list'
      if (tag === 'li') return 'listitem'
      if (tag === 'dialog') return 'dialog'
      if (/^h[1-6]$/.test(tag)) return 'heading'
      if (element.isContentEditable === true) return 'textbox'
      return ''
    }
    // The words a reader would use: the attributes above, and for the elements
    // that carry their label as their own text, that text. Reading textContent of
    // every element would be quadratic on a large page, so the containers that
    // hold an icon beside their words are named explicitly.
    const words = (element) => {
      const parts = names(element)
      const tag = element.tagName.toLowerCase()
      const own = element.children.length === 0 || tag === 'button' || tag === 'a' || tag === 'label'
        || tag === 'summary' || tag === 'li' || tag === 'option' || element.hasAttribute('role')
      if (own) parts.push(element.textContent || '')
      return parts
    }
    const matches = (element) => {
      if (query.kind === 'selector') {
        try { return element.matches(query.selector) } catch { return false }
      }
      if (query.kind === 'role') {
        if (query.role.toLowerCase() !== roleOf(element)) return false
        if (query.name === undefined) return true
      }
      return words(element).some((part) => test(part))
    }
    // Why this element is not drawn, in the words the note uses. An ancestor is
    // asked too: a hidden container hides everything below it, and that is the
    // reason a caller needs ("hover its container"), not the child's own styles.
    // The element's own window answers, because this walk crosses into frames.
    const styleOf = (node) => {
      const view = node.ownerDocument !== null && node.ownerDocument !== undefined
        ? node.ownerDocument.defaultView
        : null
      const scope = view !== null && view !== undefined ? view : globalThis
      return typeof scope.getComputedStyle === 'function' ? scope.getComputedStyle(node) : null
    }
    const hiddenBy = (element) => {
      let node = element
      for (let hop = 0; node !== null && node !== undefined && hop < 256; hop += 1) {
        if (node.hidden === true) return 'hidden'
        const style = styleOf(node)
        if (style !== null) {
          if (style.display === 'none') return 'display:none'
          if (style.visibility === 'hidden' || style.visibility === 'collapse') return 'visibility:hidden'
          // A detached node answers '' for every property, and an empty opacity
          // would read as zero if it were only converted.
          if (style.opacity !== '' && Number(style.opacity) === 0) return 'opacity:0'
        }
        const parent = node.parentElement
        const root = typeof node.getRootNode === 'function' ? node.getRootNode() : null
        node = parent !== null ? parent : (root !== null && root.host !== undefined ? root.host : null)
      }
      const box = element.getBoundingClientRect()
      return box.width === 0 || box.height === 0 ? 'zero-size' : ''
    }
    let count = 0
    let reason = ''
    const consider = (element) => {
      if (count >= LIMIT) return
      if (element === null || element === undefined || element.nodeType !== 1) return
      if (SKIP.includes(element.tagName.toLowerCase())) return
      if (!matches(element)) return
      const why = hiddenBy(element)
      if (why === '') return
      count += 1
      if (reason === '') reason = why
    }
    const each = (scope) => {
      if (count >= LIMIT) return
      let elements = []
      try { elements = Array.from(scope.querySelectorAll('*')) } catch { elements = [] }
      for (const element of elements) {
        if (count >= LIMIT) return
        consider(element)
        if (element.shadowRoot !== null && element.shadowRoot !== undefined) each(element.shadowRoot)
      }
    }
    for (const root of roots) each(root)
    return { count: count, reason: reason }
  })()`
}

/**
 * Read what the probe answered, trusting none of it.
 *
 * The value crosses the protocol boundary, so a page that answers something else
 * — an older document, a probe that half-ran — has to read as "nothing to add"
 * rather than as a match count of `NaN`.
 * @param value - the value the page returned.
 * @returns the matches, or {@link NO_HIDDEN}.
 */
export function readHiddenMatches(value: unknown): HiddenMatches {
  if (typeof value !== 'object' || value === null) return NO_HIDDEN
  const said = value as { count?: unknown; reason?: unknown }
  const count = typeof said.count === 'number' && Number.isFinite(said.count)
    ? Math.max(0, Math.floor(said.count))
    : 0
  if (count === 0) return NO_HIDDEN
  const reason = typeof said.reason === 'string' && said.reason !== '' ? said.reason : 'not drawn'
  return { count, reason }
}

/**
 * The one sentence a refused locator or an empty query adds about hidden matches.
 *
 * It says three things, because the caller's next move depends on all of them:
 * that the thing exists (so its locator was not wrong), that it is hidden (so no
 * amount of re-reading the snapshot will find it), and what usually opens it.
 * @param matches - what the DOM answered.
 * @returns the note, or an empty string when there is nothing to say.
 */
export function hiddenNote(matches: HiddenMatches): string {
  if (matches.count === 0) return ''
  const many = matches.count === 1 ? 'match' : 'matches'
  return `Note: found ${String(matches.count)} hidden ${many} in DOM `
    + `(e.g. ${matches.reason ?? 'not drawn'}); try hovering its container or using paste/input mode.`
}
