/**
 * The diagnostic half of a locator that matched nothing: what the DOM holds and
 * what hides it.
 *
 * The page-side walk cannot run here — there is no DOM — so it is held the way
 * the other probes in this suite are: the source it sends is asserted to cover
 * each way a page hides an element, and everything that is not the page — the
 * query it is asked, the answer it gives, the sentence a caller reads — is a
 * plain function with a value.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  hiddenMatchProbe,
  hiddenNote,
  hiddenQueryOf,
  hiddenQueryOfFind,
  NO_HIDDEN,
  readHiddenMatches,
} from '../src/browser/hidden.ts'

test('a locator asks the DOM the same question it asked the tree', () => {
  assert.deepEqual(hiddenQueryOf({ selector: '#add' }), { kind: 'selector', selector: '#add' })
  assert.deepEqual(hiddenQueryOf({ role: 'button', name: 'Add an image' }), {
    kind: 'role',
    role: 'button',
    name: 'Add an image',
  })
  // A role with no name is a whole class of elements, which is what a caller
  // that only knew the role asked for.
  assert.deepEqual(hiddenQueryOf({ role: 'button' }), { kind: 'role', role: 'button' })
  assert.deepEqual(hiddenQueryOf({ text: 'Add an image' }), { kind: 'text', text: 'Add an image' })
  // An index picks one of a list the caller has already seen; there is no list
  // here, and the note counts what is hidden rather than choosing from it.
  assert.deepEqual(hiddenQueryOf({ role: 'button', name: 'Add', index: 2 }), {
    kind: 'role',
    role: 'button',
    name: 'Add',
  })
})

test('a snapshot query is put to the DOM in the form the tree was searched with', () => {
  assert.deepEqual(hiddenQueryOfFind('Add an image'), { kind: 'text', text: 'add an image' })
  assert.deepEqual(hiddenQueryOfFind('/add\\s+an image/i'), {
    kind: 'regex',
    source: 'add\\s+an image',
    flags: 'i',
  })
  // The same reader the snapshot uses, so an expression it refused is refused
  // here in the same words rather than becoming an empty DOM answer.
  assert.throws(() => hiddenQueryOfFind('/add(/'), /is not a regular expression/)
})

test('an answer is read as data, so a page cannot invent a count', () => {
  assert.deepEqual(readHiddenMatches({ count: 2, reason: 'display:none' }), {
    count: 2,
    reason: 'display:none',
  })
  // A page that answers nothing, or answers something else entirely — an older
  // document, a probe that half-ran — leaves the refusal exactly as it was.
  assert.deepEqual(readHiddenMatches(undefined), NO_HIDDEN)
  assert.deepEqual(readHiddenMatches('evaluated'), NO_HIDDEN)
  assert.deepEqual(readHiddenMatches(null), NO_HIDDEN)
  assert.deepEqual(readHiddenMatches({}), NO_HIDDEN)
  assert.deepEqual(readHiddenMatches({ count: '3' }), NO_HIDDEN)
  assert.deepEqual(readHiddenMatches({ count: Number.NaN }), NO_HIDDEN)
  assert.deepEqual(readHiddenMatches({ count: -4 }), NO_HIDDEN)
  // A count with no reason still says something true rather than nothing.
  assert.deepEqual(readHiddenMatches({ count: 1.7 }), { count: 1, reason: 'not drawn' })
})

test('the note says the thing exists, that it is hidden, and what usually opens it', () => {
  assert.equal(
    hiddenNote({ count: 1, reason: 'visibility:hidden' }),
    'Note: found 1 hidden match in DOM (e.g. visibility:hidden); try hovering its container or using paste/input mode.',
  )
  assert.equal(
    hiddenNote({ count: 4, reason: 'opacity:0' }),
    'Note: found 4 hidden matches in DOM (e.g. opacity:0); try hovering its container or using paste/input mode.',
  )
  // Nothing to say is said as nothing: a refusal with no hidden match must not
  // gain a sentence promising one.
  assert.equal(hiddenNote(NO_HIDDEN), '')
})

test('the probe covers every way a page hides an element, and says which one it saw', () => {
  const source = hiddenMatchProbe({ kind: 'text', text: 'add an image' })
  // The query travels as data rather than as source the page would re-parse.
  assert.match(source, /const query = \{"kind":"text","text":"add an image"\}/)
  // The reasons a caller acts on, and the order they are checked in: an ancestor
  // `display: none` is the common hover-container case.
  assert.match(source, /if \(node\.hidden === true\) return 'hidden'/)
  assert.match(source, /if \(style\.display === 'none'\) return 'display:none'/)
  assert.match(source, /style\.visibility === 'hidden' \|\| style\.visibility === 'collapse'/)
  assert.match(source, /return 'visibility:hidden'/)
  assert.match(source, /return 'opacity:0'/)
  // "No box at all" is the last reason, and it is about the element rather than
  // about a style on it.
  assert.match(source, /box\.width === 0 \|\| box\.height === 0 \? 'zero-size' : ''/)
  // Every ancestor, following a shadow root to its host: a hidden container
  // hides what it contains, and that is the reason worth reporting.
  assert.match(source, /node\.parentElement/)
  assert.match(source, /node\.getRootNode\(\)/)
  // The scope the plugin's selectors already reach: open shadow roots and
  // same-origin frames.
  assert.match(source, /element\.shadowRoot/)
  assert.match(source, /frame\.contentDocument/)
  // Names live in the markup, in every place a page puts one.
  for (const attribute of ['aria-label', 'aria-labelledby', 'title', 'placeholder']) {
    assert.match(source, new RegExp(attribute, 'u'), `the probe never reads ${attribute}`)
  }
  assert.match(source, /element\.value/)
  // The roles a page hides things behind are inferred from the tag when nothing
  // declares one, because a `display: none` button has no computed role for the
  // accessibility tree to have read.
  for (const role of ['button', 'link', 'textbox', 'combobox', 'searchbox']) {
    assert.match(source, new RegExp(`'${role}'`, 'u'), `the probe never infers ${role}`)
  }
  // A page's own source is not an element that says anything.
  assert.match(source, /'script', 'style', 'noscript', 'template'/)
  // The walk is bounded, because it runs inside a failure path on a page the
  // plugin has not measured.
  assert.match(source, /const LIMIT = 20/)
})

test('a selector query is put to the DOM as a selector, and a regex as an expression', () => {
  assert.match(
    hiddenMatchProbe({ kind: 'selector', selector: '#add' }),
    /const query = \{"kind":"selector","selector":"#add"\}/,
  )
  // A selector the page cannot parse is the visible path's refusal to write; the
  // probe validates it once and then lets the failure be silence.
  assert.match(
    hiddenMatchProbe({ kind: 'selector', selector: '#add' }),
    /document\.createDocumentFragment\(\)\.querySelector\(query\.selector\)/,
  )
  assert.match(
    hiddenMatchProbe({ kind: 'regex', source: 'add\\s+image', flags: 'i' }),
    /new RegExp\(query\.source, query\.flags\)/,
  )
  // A role with a name matches the role and then the name, so two icon buttons
  // that share a role are still told apart.
  const role = hiddenMatchProbe({ kind: 'role', role: 'button', name: 'Add an image' })
  assert.match(role, /query\.role\.toLowerCase\(\) !== roleOf\(element\)/)
  assert.match(role, /return words\(element\)\.some\(\(part\) => test\(part\)\)/)
})
