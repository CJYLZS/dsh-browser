/**
 * Finding the element an action means, when the caller has no ref.
 *
 * A ref is resolved once, by a snapshot, against the DOM as it was then: a
 * client-rendered page that re-renders a control leaves the ref pointing at a
 * node nobody is looking at, and a page with two identically named controls
 * gives the caller no way to say which one it meant. A locator is resolved at
 * the moment of the action instead, and when it is ambiguous this refuses
 * rather than choosing.
 *
 * The refusal is the feature. Both other answers are worse: picking the first
 * match clicks an element the caller did not name, and picking none reports a
 * page as empty. What makes the refusal usable is the list it carries — every
 * candidate with the nearest ancestor that has a name, which is usually the
 * only fact that tells two identically named controls apart ("the one in
 * Settings" against "the one in the instance list").
 *
 * Matching reads the accessibility tree, so what a locator can match is what a
 * snapshot prints; the words a reader sees in a snapshot are the words it can
 * search for. `role` is compared as a whole word and `name`/`text` as
 * case-insensitive substrings, which is the same latitude `find=` gives.
 */
import { isTextRun, nameOf, refTargetOf, roleOf, type AxNode, type RefTarget } from './aria.ts'

/**
 * How a caller names an element without holding a ref.
 *
 * One of these, or a ref, is how every element-naming parameter resolves. The
 * three locator forms are alternatives rather than filters: `role` with an
 * optional `name` names a control by what it is, `text` names it by what it
 * says, and `selector` hands the question to CSS.
 */
export interface Locator {
  /** ARIA role to match, case-insensitively and as a whole word. */
  readonly role?: string
  /** Accessible name to match, case-insensitive substring; needs `role`. */
  readonly name?: string
  /** Accessible name to match as a case-insensitive substring, without a role. */
  readonly text?: string
  /** CSS selector resolved against the document, for what the tree cannot name. */
  readonly selector?: string
  /**
   * Which of the matching elements to use, counting from 0.
   *
   * It is the alternative to a CSS hack — `:last-of-type` names a position by
   * the DOM's own accident rather than by the order the caller was shown — and
   * the order is the one a refusal lists, so the number beside the candidate a
   * caller wants is the number it passes.
   *
   * Without it nothing changes: several matches are still refused rather than
   * silently choosing one, because choosing for the caller is the behaviour this
   * module exists to avoid. With it, the caller has already said which one it
   * means, and only a number no candidate answers with is an error.
   */
  readonly index?: number
}

/** One element a locator could mean, with what tells it from the others. */
export interface Located extends RefTarget {
  /**
   * Names of the nearest ancestors that have one, nearest first.
   *
   * Absent is a different fact from empty, and the refusal words them
   * differently: an empty list is a node the tree describes whose ancestors have
   * no names, and *no* list is a node the tree does not describe at all — what a
   * CSS selector can reach and the accessibility tree cannot see. Measured
   * 2026-09-29 on the-internet's add/remove page: the same two buttons read as
   * `in RootWebArea "The Internet"` through `text` and as `no named ancestor`
   * through `selector`, because the selector path filled in an empty trail it had
   * never looked for.
   */
  readonly trail?: readonly string[]
}

/** How many named ancestors a candidate reports; enough to tell siblings apart. */
const TRAIL_DEPTH = 3

/**
 * How many candidates an ambiguity refusal lists before it counts the rest.
 *
 * The reference's strict mode stops at ten and says there are more (measured in
 * playwright-core 1.61: `_generateSelectors` caps the list and appends `...`),
 * because a locator like `role=button` can match a whole page and an error is
 * not a snapshot.
 */
const AMBIGUOUS_MAX = 10

/**
 * Roles whose `value` is text a reader would call what the control says.
 *
 * The tree reports what a field holds in `value` rather than in `name`, and a
 * snapshot prints it (`value="…"`), so these are the roles whose value a `text`
 * locator has to read. Deliberately not every role that carries a value: a
 * checkbox's `true` or a slider's `50` is state, not words, and matching those
 * would turn a text search into a state search nobody asked for.
 */
const TEXT_VALUE_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton'])

/**
 * How a caller's locator is named in a message, without its index.
 *
 * Split from {@link describeLocator} so the errors that report an index can say
 * it once, in their own sentence, instead of printing it twice.
 * @param locator - what the caller asked for.
 * @returns the locator as a short phrase.
 */
function locatorPhrase(locator: Locator): string {
  if (locator.selector !== undefined) return `selector ${JSON.stringify(locator.selector)}`
  if (locator.text !== undefined) return `text ${JSON.stringify(locator.text)}`
  if (locator.role !== undefined) {
    return locator.name === undefined
      ? `role ${locator.role}`
      : `${locator.role} ${JSON.stringify(locator.name)}`
  }
  return 'the given locator'
}

/**
 * How a caller's locator is named in a message.
 *
 * It quotes the locator rather than the element, because the element is what
 * the caller could not name — a message that answered with the element's own
 * role and name would read as though the question had been understood. An index
 * is part of the question, so a refusal that left it out would be describing a
 * different call than the one that was made.
 * @param locator - what the caller asked for.
 * @returns the locator as a short phrase.
 */
export function describeLocator(locator: Locator): string {
  const phrase = locatorPhrase(locator)
  return locator.index === undefined ? phrase : `${phrase} at index ${String(locator.index)}`
}

/** Whether a locator asks the accessibility tree anything, rather than CSS. */
export function locatorIsTreeShaped(locator: Locator): boolean {
  return locator.role !== undefined || locator.name !== undefined || locator.text !== undefined
}

/**
 * Ancestor names of every node, nearest first.
 *
 * Built from `childIds`, which is the only parent link CDP reports, so a node
 * appears under the parent that claimed it; a node nothing claims has none.
 * @param nodes - the flat node list.
 * @returns the parent of each node id.
 */
function parentsOf(nodes: readonly AxNode[]): Map<string, AxNode> {
  const parents = new Map<string, AxNode>()
  for (const node of nodes) {
    if (node.nodeId === undefined) continue
    for (const child of node.childIds ?? []) parents.set(child, node)
  }
  return parents
}

/**
 * The names of a node's nearest named ancestors, nearest first.
 * @param node - the node to walk up from.
 * @param parents - the parent map.
 * @returns up to {@link TRAIL_DEPTH} ancestor names, skipping the unnamed ones.
 */
function trailOf(node: AxNode, parents: ReadonlyMap<string, AxNode>): string[] {
  const trail: string[] = []
  let current = node.nodeId === undefined ? undefined : parents.get(node.nodeId)
  // Bounded twice: by a hop cap against a malformed tree that points at itself,
  // and by the depth the caller actually needs.
  for (let hop = 0; current !== undefined && hop < 64 && trail.length < TRAIL_DEPTH; hop += 1) {
    const name = nameOf(current)
    // An unnamed wrapper says nothing that tells two candidates apart, and
    // printing `generic ""` for it would push a real name out of the list.
    if (name !== '') trail.push(`${roleOf(current)} ${JSON.stringify(name)}`)
    current = current.nodeId === undefined ? undefined : parents.get(current.nodeId)
  }
  return trail
}

/**
 * Whether one node answers a locator.
 *
 * `text` also reads a field's value, because that is what the field says: the
 * accessibility tree reports a `<textarea>`'s content as `value` rather than as
 * a name or a text run, and a snapshot prints it as `value="…"` — so without
 * this a caller could read a comment box's text in a snapshot and still not name
 * it or wait for it to change. Only the roles that carry text this way are
 * asked; a checkbox's or a slider's value is not something a reader would call
 * its words.
 * @param node - the node to test.
 * @param locator - what the caller asked for.
 * @returns whether this node is a candidate.
 */
function matches(node: AxNode, locator: Locator): boolean {
  if (locator.text !== undefined) {
    const needle = locator.text.toLowerCase()
    if (nameOf(node).toLowerCase().includes(needle)) return true
    return TEXT_VALUE_ROLES.has(roleOf(node).toLowerCase())
      && valueOf(node).toLowerCase().includes(needle)
  }
  if (locator.role !== undefined) {
    if (roleOf(node).toLowerCase() !== locator.role.toLowerCase()) return false
  }
  if (locator.name !== undefined) {
    return nameOf(node).toLowerCase().includes(locator.name.toLowerCase())
  }
  return locator.role !== undefined
}

/** Read one accessibility value, which the protocol types as `unknown`. */
function textOf(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

/**
 * What a field holds, as the tree reports it.
 *
 * The same reading the snapshot prints as `value=…`, so what a caller can read
 * there is what a `text` locator can match here.
 * @param node - the node to read.
 * @returns the node's value, or an empty string when it reports none.
 */
function valueOf(node: AxNode): string {
  return textOf(node.value?.value)
}

/**
 * The words a node offers a `text:` locator when its name says nothing.
 *
 * A form field's only visible instruction is often its placeholder, and the
 * accessibility tree reports that as a property rather than as the name: a
 * comment box whose capsule says "Join the conversation" has no accessible name
 * at all, so a caller that can read it in a snapshot could not name it to an
 * action. The accessible description is collected with it because a page states
 * the same kind of instruction there when it has no placeholder.
 * @param node - the node to read.
 * @returns the placeholder and description it reports, each when non-empty.
 */
function fallbackTextOf(node: AxNode): string[] {
  const said: string[] = []
  for (const property of node.properties ?? []) {
    if (property.name !== 'placeholder') continue
    const value = textOf(property.value?.value)
    if (value !== '') said.push(value)
  }
  const description = textOf(node.description?.value)
  if (description !== '') said.push(description)
  return said
}

/**
 * Every element in an accessibility tree a locator could mean.
 *
 * Nodes with no DOM node behind them and nodes hidden from assistive technology
 * are not candidates: an action cannot reach either, so offering one would be
 * offering a choice that fails.
 *
 * A run of text is a candidate only when nothing above it already answers the
 * same question. Measured 2026-09-29 on a real page: an element whose accessible
 * name is computed from its contents — `role="status"`, a link, a button —
 * carries the same words as the text run inside it, so both match. The run says
 * nothing the element does not, and the element is what an action can reach, so
 * reporting both would turn every such page into a false ambiguity. A run inside
 * an element that computes no name of its own is the *only* thing that says the
 * words, which is why it cannot simply be dropped: that is the shape of a plain
 * `<div>Loading…</div>`, which is how most pages state what they are doing.
 *
 * A `text:` locator that names nothing falls back to the placeholder and the
 * accessible description, which is where a page puts a field's instruction. The
 * fallback runs only on zero named matches, so a page that has both — a label
 * and a placeholder saying different things — keeps the named answer instead of
 * turning a question with one answer into an ambiguity.
 * @param nodes - the flat node list CDP returned.
 * @param locator - what the caller asked for.
 * @returns the candidates, in the order the tree listed them.
 */
export function locateInTree(nodes: readonly AxNode[], locator: Locator): Located[] {
  if (!locatorIsTreeShaped(locator)) return []
  const parents = parentsOf(nodes)
  const matched: AxNode[] = []
  for (const node of nodes) {
    if (refTargetOf(node) === undefined || !matches(node, locator)) continue
    matched.push(node)
  }
  if (matched.length === 0 && locator.text !== undefined) {
    const needle = locator.text.toLowerCase()
    for (const node of nodes) {
      if (refTargetOf(node) === undefined) continue
      if (!fallbackTextOf(node).some(text => text.toLowerCase().includes(needle))) continue
      matched.push(node)
    }
  }
  const answered = new Set(matched)
  /** Whether an ancestor of this run already answers the locator. */
  const covered = (node: AxNode): boolean => {
    if (!isTextRun(node)) return false
    let current = node.nodeId === undefined ? undefined : parents.get(node.nodeId)
    while (current !== undefined) {
      if (answered.has(current)) return true
      current = current.nodeId === undefined ? undefined : parents.get(current.nodeId)
    }
    return false
  }
  const found: Located[] = []
  for (const node of matched) {
    if (covered(node)) continue
    const target = refTargetOf(node)
    if (target === undefined) continue
    found.push({ ...target, trail: trailOf(node, parents) })
  }
  return found
}

/**
 * The candidates worth acting on when the page holds invisible ones too.
 *
 * A page can carry a hidden copy of a control beside the one a person sees: a
 * `0x0` node from a template, a `display: none` twin, the same component
 * rendered twice with one arm of the `if` left in the DOM. A caller naming that
 * control once is asking for the one it could press, and reporting two matches
 * would send it to a snapshot to tell apart two things one of which has no box.
 *
 * The filter only applies when it leaves something: with no visible candidate at
 * all, every candidate stays. That is the deliberate case — a hidden
 * `<input type="file">` is how a page takes an upload — and the ambiguity, or
 * the single match, is then exactly what the caller asked for.
 * @param candidates - every candidate a locator answered with.
 * @param visibility - what the page said about each, `undefined` where it said nothing.
 * @returns the visible candidates when there is at least one, otherwise all of them.
 */
export function preferVisible(
  candidates: readonly Located[],
  visibility: ReadonlyMap<Located, boolean | undefined>,
): Located[] {
  const visible = candidates.filter(candidate => visibility.get(candidate) === true)
  return visible.length === 0 ? [...candidates] : visible
}

/**
 * The error a locator gets when the page has nothing that answers it.
 * @param locator - what the caller asked for.
 * @returns the error to throw.
 */
export function locateMissError(locator: Locator): Error {
  return new Error(
    `dsh-browser: no element matches ${describeLocator(locator)}; check it, `
    + 'or call browser_snapshot and act on a ref from its result',
  )
}

/**
 * The candidate a locator's `index` names.
 *
 * The index is read against the candidate list in the order a refusal prints
 * it, so a caller that saw the list can pass the number beside the line it
 * meant. A value that cannot be an index — a fraction, a negative number —
 * names nothing here; the refusal built by {@link locateIndexError} says why.
 * @param candidates - every candidate the locator answered with, in listing order.
 * @param locator - what the caller asked for, for its index.
 * @returns the candidate at that index, or `undefined` when the index names none.
 */
export function indexedCandidate(candidates: readonly Located[], locator: Locator): Located | undefined {
  const index = locator.index
  if (index === undefined || !Number.isInteger(index) || index < 0) return undefined
  return candidates[index]
}

/**
 * The error a locator gets when its index names no candidate.
 *
 * It carries the two facts the caller needs to correct itself — how many
 * elements answered, and which index it asked for — because a bare "not found"
 * would send it to a snapshot when the answer is one line up the refusal it has
 * already been shown. The index is also refused when it is not a whole
 * non-negative number at all; that is a malformed question rather than an
 * out-of-range one, and the two read differently.
 * @param locator - what the caller asked for.
 * @param matches - how many elements the locator answered with.
 * @returns the error to throw.
 */
export function locateIndexError(locator: Locator, matches: number): Error {
  const index = locator.index ?? -1
  const count = `${String(matches)} element${matches === 1 ? '' : 's'}`
  const available = matches === 0
    ? 'it matches nothing'
    : matches === 1
      ? 'it matches 1 element, which is at index 0'
      : `it matches ${count}, which are at indexes 0 to ${String(matches - 1)}`
  if (!Number.isInteger(index) || index < 0) {
    return new Error(
      `dsh-browser: ${locatorPhrase(locator)} was given index ${String(index)}, which is not an index; `
      + `indexes are 0-based whole numbers, and ${available}`,
    )
  }
  return new Error(
    matches === 0
      ? `dsh-browser: ${locatorPhrase(locator)} has no element at index ${String(index)}: ${available}. `
        + 'Check the locator, or call browser_snapshot and act on a ref'
      : `dsh-browser: ${locatorPhrase(locator)} has no element at index ${String(index)}: ${available}. `
        + 'Give one of those indexes, narrow the locator, or call browser_snapshot and act on a ref',
  )
}

/**
 * The error a locator gets when the page has several elements that answer it.
 *
 * The candidates are listed whether or not there are many, because the caller's
 * next move — narrowing the locator, or acting on a ref — needs to know which
 * ones it was choosing between, and one of them is usually obviously the one
 * meant once its ancestors are visible.
 * @param locator - what the caller asked for.
 * @param candidates - every element that answered it.
 * @returns the error to throw.
 */
export function locateAmbiguousError(
  locator: Locator,
  candidates: readonly Located[],
  refOf?: (candidate: Located) => string | undefined,
): Error {
  const listed = candidates.slice(0, AMBIGUOUS_MAX)
  const lines = listed.map((candidate, index) => {
    const trail = candidate.trail
    const where = trail === undefined
      ? 'not described by the accessibility tree'
      : trail.length === 0 ? 'no named ancestor' : `in ${trail.join(' < ')}`
    const ref = refOf?.(candidate)
    const handle = ref === undefined ? '' : ` [ref=${ref}]`
    return `\n  ${String(index + 1)}. ${candidate.role} ${JSON.stringify(candidate.name)} — ${where}${handle}`
  })
  if (candidates.length > listed.length) {
    lines.push(`\n  … and ${String(candidates.length - listed.length)} more`)
  }
  // A caller told to narrow by name cannot use that advice when no candidate has
  // a name: measured 2026-09-29 on a shadow-DOM page whose two icon buttons read
  // identically, where every line was a duplicate of the last and the only way
  // in was a ref. The ref is the one fact each line can still carry — and the
  // index is the second, because the list is in the order an index counts.
  const nameless = candidates.every(candidate => candidate.name === '')
  const advice = nameless
    ? 'None of them has an accessible name, so a name cannot tell them apart: pass index to pick one of them, '
      + 'or call browser_snapshot and act on the ref of the one you mean.'
    : 'Narrow it with a name that is unique, pass index to pick one of them, or call browser_snapshot and act on the ref of the one you mean.'
  return new Error(
    `dsh-browser: ${describeLocator(locator)} matches ${String(candidates.length)} elements:`
    + `${lines.join('')}\n${advice}`,
  )
}

/**
 * One element of an accessibility tree, named as a refusal names it.
 *
 * For a caller that reached an element some other way — a CSS selector walks the
 * DOM, which describes no names — and still has to report the element and where
 * it sits. The tree is the only place those two facts live, so this is the same
 * lookup a tree-shaped locator does, which is what keeps one element from
 * reading two different ways depending on which locator found it.
 * @param nodes - the flat node list CDP returned.
 * @param backendNodeId - the DOM node to describe.
 * @returns the element, or `undefined` when the tree does not describe that node.
 */
export function entryInTree(nodes: readonly AxNode[], backendNodeId: number): Located | undefined {
  const node = nodes.find(candidate => candidate.backendDOMNodeId === backendNodeId)
  if (node === undefined) return undefined
  const target = refTargetOf(node)
  if (target === undefined) return undefined
  return { ...target, trail: trailOf(node, parentsOf(nodes)) }
}
