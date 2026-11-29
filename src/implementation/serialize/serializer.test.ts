// Implementation tests for the serializer and the round-trip comparison
// (docs/REWRITE.md, M5a): the "plain" flag is sound (a skipped reparse
// would have matched), and the comparison catches what it must. The
// serializer's rules themselves are spec tests (test/spec/deviations.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fc from 'fast-check'
import { fcParams, htmlArbitrary } from '../../../test/support/arbitraries.ts'
import { sanitizeUnsafe } from '../../index.ts'
import { CompiledConfig } from '../config/compile.ts'
import { cloneConfig, configure, defaultConfig, removeUnsafe } from '../config/config.ts'
import { TreeBuilder } from '../html/builder.ts'
import { T } from '../html/tags.ts'
import { NS_HTML } from '../html/tree.ts'
import { Comparer } from './compare.ts'
import { Out } from './out.ts'
import { Serializer } from './serializer.ts'

const a = new TreeBuilder()
const b = new TreeBuilder()
const serializer = new Serializer()
const comparer = new Comparer()

const safeDefault = cloneConfig(defaultConfig())
removeUnsafe(safeDefault)
const SANITIZERS = [
  null,
  new CompiledConfig(safeDefault, true),
  // Trees no string produces: block, list and table parts moved out of their parents.
  new CompiledConfig(
    configure(
      {
        replaceWithChildrenElements: ['ul', 'ol', 'dl', 'span', 'table', 'tr', 'td', 'tbody', 'object', 'button', 'a', 'nobr', 'form', 'h1', 'div'],
        removeElements: ['b', 'address'],
      },
      true,
    ),
    false,
  ),
  new CompiledConfig(configure({ replaceWithChildrenElements: ['p', 'li', 'dd', 'section', 'pre', 'center', 'select', 'option'] }, true), false),
  new CompiledConfig(
    configure(
      {
        replaceWithChildrenElements: ['caption', 'colgroup', 'thead', 'th', 'svg', 'g', 'foreignObject', 'math', 'mi', 'style'],
        removeElements: ['col', 'path'],
      },
      true,
    ),
    false,
  ),
]

/** Parses `html` with `san`, serializes it, and returns the output, its plain flag and whether its reparse matches. */
function roundTrip(html: string, context: string, san: CompiledConfig | null): { out: string; plain: boolean; same: boolean } {
  const ctx = { id: T[context.toUpperCase()]! }
  try {
    const t = a.parseFragment(html, NS_HTML, context, { scripting: true, sanitizer: san })
    const out = serializer.serialize(t, ctx)
    const plain = serializer.plain
    const r = b.parseFragment(out, NS_HTML, context, { scripting: true })
    const same = comparer.equal(t, ctx, r)
    // The serializer's log replays the same walk.
    assert.equal(comparer.equal(t, ctx, r, serializer.log, serializer.logLen), same)
    return { out, plain, same }
  } finally {
    a.release()
    b.release()
  }
}

const TAGS = [
  'p',
  'div',
  'li',
  'ul',
  'ol',
  'dd',
  'dt',
  'dl',
  'h1',
  'h2',
  'a',
  'b',
  'i',
  'nobr',
  'button',
  'form',
  'object',
  'marquee',
  'pre',
  'listing',
  'span',
  'hr',
  'br',
  'img',
  'input',
  'address',
  'section',
  'x-y',
  'font',
  'param',
  'blockquote',
  'center',
  'table',
  'tr',
  'td',
  'select',
  'option',
  'title',
  'tbody',
  'thead',
  'tfoot',
  'th',
  'caption',
  'colgroup',
  'col',
  'svg',
  'math',
  'path',
  'g',
  'foreignObject',
  'desc',
  'mi',
  'mtext',
  'mglyph',
  'malignmark',
  'annotation-xml',
  'svg:title',
  'meta',
  'link',
  'style',
  'script',
  'noframes',
  'template',
  'textarea',
  'noscript',
  'optgroup',
  'selectedcontent',
  'datalist',
  'rb',
  'rt',
  'keygen',
  'iframe',
  'noembed',
  'xmp',
]
const blockArbitrary = fc
  .array(
    fc.oneof(
      fc.constantFrom(...TAGS).map((t) => `<${t}>`),
      fc.constantFrom(...TAGS).map((t) => `</${t}>`),
      fc.constantFrom(
        'x',
        '\n',
        '\nx',
        ' ',
        '<!--c-->',
        '&amp;',
        '<font color=red>',
        '<td colspan=2>',
        '\r',
        '<svg viewBox="0 0 1 1">',
        '<a xlink:href=y>',
        '</',
        '<!--',
      ),
    ),
    { maxLength: 25 },
  )
  .map((ts) => ts.join(''))

test('plain output always matches its reparse: skipping the check is sound', () => {
  let plain = 0
  fc.assert(
    fc.property(
      fc.oneof(htmlArbitrary, blockArbitrary),
      fc.constantFrom('body', 'form', 'td', 'th', 'caption', 'table', 'tbody', 'thead', 'tfoot', 'tr', 'colgroup', 'select'),
      fc.constantFrom(...SANITIZERS),
      (html, context, san) => {
        const r = roundTrip(html, context, san)
        if (r.plain) {
          plain++
          assert.ok(r.same, `plain but the reparse differs: ${JSON.stringify(r.out)}`)
        }
      },
    ),
    fcParams(3000),
  )
  // The flag is useful, not just sound: most of these are plain.
  assert.ok(plain > 1000, `only ${plain} plain`)
})

test('the comparison catches trees no string produces', () => {
  // An a foster-parented out of a table nests in the outer a; written out, the second <a> closes the first.
  assert.equal(roundTrip('<a><table><a>x', 'body', null).same, false)
  // A cell the config moved out of its table: written as <td>, which the body ignores.
  const noTable = new CompiledConfig(configure({ replaceWithChildrenElements: ['table', 'tbody', 'tr'] }, true), false)
  assert.equal(roundTrip('<table><tr><td>x</td></tr></table>', 'body', noTable).same, false)
  assert.equal(roundTrip('<p><table><td>x</td></table>', 'body', noTable).same, false)
  // The adoption agency's output is an ordinary tree: it writes and reparses as itself.
  assert.equal(roundTrip('<b><p>a</b>b', 'body', null).same, true)
})

test('plain is off where the reparse could differ', () => {
  for (const [html, context] of [
    ['<p>x</p>', 'table'],
    ['<a><svg><foreignObject><a>x</a></foreignObject></svg></a>', 'body'],
    ['<math><annotation-xml encoding=text/html><p>x</p></annotation-xml></math>', 'body'],
    ['x', 'tr'],
    ['<select><button><selectedcontent></selectedcontent></button><option>a</option></select>', 'body'],
    ['<template>x</template>', 'body'],
  ] as const) {
    assert.equal(roundTrip(html, context, null).plain, false, `${html} in ${context}`)
  }
  for (const html of [
    '<p>a<b>b</b></p><ul><li>c<li>d</ul>',
    '<h1>t</h1><div><p>x</p></div>',
    '<a href=x>l</a><a>m</a>',
    '<pre>\n\nx</pre>',
    '<svg viewBox="0 0 1 1"><path d="M0"></path><g><circle></circle></g></svg>',
    '<table> <tr><td><p>x</table>',
    '<a><table><tr><td><a>y</a></td></tr></table></a>',
    '<meta charset=x><style>p{}</style><script>a<b</script>',
    '<textarea>\nx</textarea><noscript>y</noscript>',
    '<p><svg><foreignObject><p>x</p></foreignObject><desc>d</desc></svg><math><mi>i<b>j</b><mglyph></mglyph></mi></math>',
  ]) {
    assert.equal(roundTrip(html, 'body', null).plain, true, html)
  }
})

test('an output that starts as its whole input is copied when more follows', () => {
  const o = new Out()
  for (const [first, more, want] of [
    ['abc', 'x<', 'abcx&lt;'],
    ['a\ud800', '', 'a\ud800'],
    ['a&b', 'c', 'a&amp;bc'],
  ] as const) {
    o.reset(false)
    o.escaped(first, 0, first.length, false)
    if (more !== '') o.escaped(more, 0, more.length, false)
    assert.equal(o.result(), want)
    o.release()
  }
  o.reset(true)
  o.escaped('abc', 0, 3, false)
  o.unit(0x3c)
  assert.equal(o.result(), 'abc<')
  o.release()
})

test('a <plaintext> in a template in <head> (html context): the empty <body> the end of input implies passes the round trip', () => {
  const out = sanitizeUnsafe('<template><plaintext>x', { context: 'html' })
  assert.equal(out, '<head><template><plaintext>x')
  assert.equal(sanitizeUnsafe(out, { context: 'html' }), out)
})
