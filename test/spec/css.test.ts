// SPEC "Deviations from the specs > 4. CSS".
import assert from 'node:assert/strict'
import { describe } from 'node:test'
import { sanitize, sanitizeUnsafe, type SanitizerConfig } from '../../src/index.ts'
import { parseCssDeclarationList } from '../../src/parser.ts'
import { assertStable, specTest } from '../support/spec.ts'

const test = specTest(import.meta.url)

/** The style attribute of `<div style>` after a `style` rule allowing `properties`. */
const css = (style: string, properties: unknown, extra: Partial<SanitizerConfig> = {}): string | null => {
  const config = { elements: [{ name: 'div', attributes: [{ name: 'style', $value: { type: 'style', properties } }] }], ...extra } as SanitizerConfig
  const out = sanitize(`<div style="${style.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}"></div>`, { sanitizer: config })
  const m = /^<div(?: style="([^"]*)")?><\/div>$/.exec(out)
  assert.ok(m, out)
  return m[1] === undefined ? null : m[1].replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')
}

describe('Deviations from the specs > 4. CSS', () => {
  test('without a style rule or $urls, an allowed style passes through unchanged, attr() included', () => {
    const src = '<div style="content: attr(title);  COLOR:red ;; behavior: x">x</div>'
    assertStable(sanitizeUnsafe(src), src)
    assertStable(sanitizeUnsafe(src, { sanitizer: { elements: [{ name: 'div', attributes: ['style'] }] } }), src)
  })

  test('parsing: a list of declarations, at-rules dropped', () => {
    assertStable(css('@media print { color: blue } color: red', ['color']) ?? '', 'color: red;')
    assertStable(css('color: red; @x; width: 1px', ['color', 'width']) ?? '', 'color: red; width: 1px;')
  })

  test('filter: the legacy script-binding properties are dropped', () => {
    for (const name of ['behavior', '-ms-behavior', '-moz-binding', '-webkit-binding', '-o-link', '-o-link-source']) {
      assert.equal(css(`${name}: x`, [name, 'color']), null, name)
      assert.equal(css(`${name}: x; color: red`, [name, 'color']), 'color: red;', name)
    }
  })

  test('filter: a value that is not a valid <declaration-value>, or empty on a standard property', () => {
    for (const v of ['"ab\ncd"', 'url(a b)', 'a)', 'a ] b', 'a ! b', '']) assert.equal(css(`width: ${v}`, ['width']), null, v)
    assert.notEqual(css('--x: a', ['--x']), null)
  })

  test('filter: a {} block or unicode-range outside custom properties', () => {
    assert.equal(css('width: {a}', ['width']), null)
    assert.equal(css('width: a {b} c', ['width']), null)
    assert.equal(css('unicode-range: U+0-7F', ['unicode-range']), null)
    assert.equal(css('unicode-range: U+0-7F !important', ['unicode-range']), null)
    assertStable(css('--x: {a}', ['--x']) ?? '', '--x: {a};')
  })

  test('filter: expression() and attr(), escape-decoded, any case, any prefix, any depth, custom properties included', () => {
    for (const v of [
      'expression(1)',
      'attr(title)',
      'ATTR(x)',
      '\\61ttr(x)',
      '-webkit-attr(x)',
      '-x-Expression(1)',
      'calc(1px + attr(x type(<length>)))',
      'a [b (attr(c))]',
    ]) {
      assert.equal(css(`width: ${v}`, ['width']), null, v)
      assert.equal(css(`--x: ${v}`, ['--x']), null, `--x: ${v}`)
    }
    assert.equal(css('content: attr(title)', ['content']), null)
  })

  test('filter: a non-ASCII or \\ delimiter token', () => {
    assert.equal(css('width: a × b', ['width']), null)
    assert.equal(css('width: a \\\nb', ['width']), null)
    // A non-ASCII ident code point is not a delimiter.
    assertStable(css('font-family: café', ['font-family']) ?? '', 'font-family: café;')
  })

  test('filter: url tokens and string arguments of url(), src(), image(), image-set() follow the URL policy, at any depth', () => {
    for (const v of [
      'url(javascript:x)',
      'url("javascript:x")',
      'src("javascript:x")',
      'image("javascript:x")',
      'image-set("javascript:x" 1x)',
      '-webkit-image-set("javascript:x" 1x)',
      'image(image-set("javascript:x" 1x))',
      'linear-gradient(red, red), url(javascript:x)',
    ]) {
      assert.equal(css(`background: ${v}`, ['background']), null, v)
    }
    assertStable(css('background: image-set("a.png" 1x)', ['background']) ?? '', 'background: image-set("a.png" 1x);')
  })

  test('filter: var(), env(), inherit(), string(), if(), ident(), random-item() and custom functions inside a URL function', () => {
    for (const f of ['var(--u)', 'env(u)', 'inherit(--u)', 'string(u)', 'if(x: y)', 'ident(a)', 'random-item(a, b)', '-webkit-var(--u)', '--f()']) {
      assert.equal(css(`background: image-set(${f} 1x)`, ['background']), null, f)
      assert.equal(css(`background: src(${f})`, ['background']), null, f)
    }
  })

  test('filter: outside a URL function, var() and custom functions are kept; a custom property may hold "javascript:x"', () => {
    assertStable(css('color: var(--c)', ['color']) ?? '', 'color: var(--c);')
    assertStable(css('width: --f(1px)', ['width']) ?? '', 'width: --f(1px);')
    assertStable(css('--u: "javascript:x"', ['--u']) ?? '', '--u: "javascript:x";')
  })

  test('canonical value: the SPEC examples, which patterns match', () => {
    const cases: [string, string, string][] = [
      ['opacity', '1.0', '1.0'],
      ['opacity', '1.00', '1.00'],
      ['color', '\\72 ed', 'red'],
      ['color', 'RED', 'RED'],
      ['margin', '1px   2px', '1px 2px'],
      ['color', 'rgb( 1 , 2 ,3 )', 'rgb( 1 , 2 ,3 )'],
      ['background', 'url( x.png )', 'url(x.png)'],
    ]
    for (const [name, value, canonical] of cases) {
      assertStable(css(`${name}: ${value}`, [name]) ?? '', `${name}: ${canonical};`, value)
      assertStable(css(`${name}: ${value}`, { [name]: [canonical] }) ?? '', `${name}: ${canonical};`, `pattern ${canonical}`)
    }
  })

  test('canonical value: the escapes invariant 1 needs', () => {
    assertStable(css('width: 1\\65 3', ['width']) ?? '', 'width: 1\\65 3;')
    // A unit `e` followed by `+5`: the unit alone decides its escape; the comment keeps the tokens apart.
    assertStable(css('--x: 2e2e+5', ['--x']) ?? '', '--x: 2e2e/**/+5;')
    assertStable(css('--x: --', ['--x']) ?? '', '--x: -\\-;')
    assertStable(css('--x: (<!)', ['--x']) ?? '', '--x: (</**/!);')
    assertStable(css('--x: a\\ b', ['--x']) ?? '', '--x: a\\20 b;')
    assertStable(css('--x: a\\\\b', ['--x']) ?? '', '--x: a\\5c b;')
  })

  test('canonical value: whitespace collapsed and trimmed, kept inside functions, unclosed blocks closed, case kept', () => {
    assertStable(css('  COLOR :  Red  ', ['color']) ?? '', 'color: Red;')
    assertStable(css('width: calc( 1px  +  2px', ['width']) ?? '', 'width: calc( 1px + 2px);')
    assertStable(css('--X: A', ['--X']) ?? '', '--X: A;')
    assertStable(css('color: red !IMPORTANT', ['color']) ?? '', 'color: red !important;')
    assertStable(css('color: red; width: 1px', ['color', 'width']) ?? '', 'color: red; width: 1px;')
    // A comment between two whitespace runs leaves two whitespace tokens: still one space.
    assertStable(css('margin: 1px /**/ 2px', ['margin']) ?? '', 'margin: 1px 2px;')
    assertStable(css('width: calc( /**/ 1px)', ['width']) ?? '', 'width: calc( 1px);')
    assertStable(css('--a: {x /**/ y}', ['--a']) ?? '', '--a: {x y};')
  })

  test('invariants: the output parses to the same declarations, and filters to itself', () => {
    const inputs = [
      'margin: 1px   2px ; color: rgb( 1 , 2 ,3 ) !important',
      '--x: --; --y: (<!); --z: a\\ b\\\\c',
      'width: 1\\65 3; height: 1e3px; opacity: .50',
      'font-family: "a\\"b", c\\ d; content: "\\0"',
      'background: url( x.png ) , image-set("y.png" 2x)',
      'width: calc(1px+2px); --e: 1e; --f: 1.0e-3em',
      '--a: {x: [y]}; --b: a/**/b; --c: #-\\31 x',
    ]
    const props = {
      type: 'style',
      properties: [
        'margin',
        'color',
        '--x',
        '--y',
        '--z',
        'width',
        'height',
        'opacity',
        'font-family',
        'content',
        'background',
        '--e',
        '--f',
        '--a',
        '--b',
        '--c',
      ],
    }
    for (const input of inputs) {
      const out = css(input, props.properties)
      assert.notEqual(out, null, input)
      assert.deepEqual(parseCssDeclarationList(out!), parseCssDeclarationList(input), input)
      assert.equal(css(out!, props.properties), out, `idempotent: ${input}`)
    }
  })

  test('no property grammar is validated', () => {
    assertStable(css('color: definitely-not-a-color', ['color']) ?? '', 'color: definitely-not-a-color;')
  })
})
