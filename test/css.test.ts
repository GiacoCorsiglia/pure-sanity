// CSS module (src/css/): tokenizer details the suites don't cover, the
// filter's policy, hand-written injection regressions, and properties over
// generated declaration lists (test/support/css-arbitrary.ts):
//   - tokenizing a range of a larger string = tokenizing the slice;
//   - serialized component values re-tokenize to the same component values;
//   - filter output is idempotent and reparses to exactly what was kept;
//   - no kept URL has a disallowed scheme, by the WHATWG URL parser (an
//     oracle independent of the filter's own scheme check), and no
//     `expression()` or dangerous property survives.

import fc from 'fast-check'
import { describe, expect, test } from 'vitest'
import {
  compileCssPolicy,
  CssParser,
  CssTokenKind as K,
  CssFilter,
  CssTokenizer,
  CssWriter,
  filterDeclarations,
  isNonAsciiIdent,
  ItemKind,
  ITEM_STRIDE,
  type CssPolicy,
} from '../src/css/index.ts'
import { CSS_TEST_PROPERTIES, cssArbitrary } from './support/css-arbitrary.ts'
import { componentsJson, type Json } from './support/css-json.ts'

const NUM_RUNS = Number(process.env.FC_RUNS ?? 2000)
/** Property tests scale with FC_RUNS. */
const SLOW = Math.max(60_000, NUM_RUNS * 5)

const parser = new CssParser()
const writer = new CssWriter()
const tokens = (s: string, start = 0, end = s.length) => componentsJson(parser, 0, parser.tokenize(s, start, end))
const filter = (s: string, policy = PERMISSIVE) => filterDeclarations(s, 0, s.length, policy)
const cssFilter = new CssFilter()

const PERMISSIVE = compileCssPolicy({ properties: CSS_TEST_PROPERTIES })
const URL_PROPS: CssPolicy = { properties: ['color', 'width', 'background', 'background-image', 'content', 'font-family', '--x', '--u', 'behavior', '-moz-binding'] }
const DEFAULT = compileCssPolicy(URL_PROPS)

describe('tokenizer', () => {
  test('non-ASCII ident code points: every range boundary', () => {
    const ranges: [number, number][] = [[0xb7, 0xb7], [0xc0, 0xd6], [0xd8, 0xf6], [0xf8, 0x37d], [0x37f, 0x1fff], [0x200c, 0x200d], [0x203f, 0x2040], [0x2070, 0x218f], [0x2c00, 0x2fef], [0x3001, 0xd7ff], [0xf900, 0xfdcf], [0xfdf0, 0xfffd], [0x10000, 0x10ffff]]
    const inRange = (c: number) => ranges.some(([a, b]) => c >= a && c <= b)
    for (const [a, b] of ranges) {
      for (const c of [a - 1, a, b, b + 1]) if (c >= 0x80 && c <= 0x10ffff) expect(isNonAsciiIdent(c), c.toString(16)).toBe(inRange(c))
    }
    // And as the tokenizer sees them (surrogates excluded: pairs and lone ones are U+10000+ / U+FFFD).
    for (let c = 0x80; c < 0xd800; c += 7) expect(tokens(`a${String.fromCharCode(c)}`).length === 1, c.toString(16)).toBe(inRange(c))
  })

  test('preprocessing inside escapes and strings: CRLF is one newline', () => {
    expect(tokens('\\31\r\nx')).toEqual([['ident', '1x']])
    expect(tokens('"a\\\r\nb"')).toEqual([['string', 'ab']])
    expect(tokens('"a\r\nb"')).toEqual([['error', 'bad-string'], ' ', ['ident', 'b'], ['string', '']])
    expect(tokens('a\fb\rc')).toEqual([['ident', 'a'], ' ', ['ident', 'b'], ' ', ['ident', 'c']])
    expect(tokens('\\\r\n')).toEqual(['\\', ' '])
  })

  test('U+0000 and lone surrogates are U+FFFD, pairs are kept', () => {
    expect(tokens('"\0\ud800\udc00\udfff"')).toEqual([['string', '\ufffd\ud800\udc00\ufffd']])
    expect(tokens('url(\0\udbff)')).toEqual([['url', '\ufffd\ufffd']])
    expect(tokens('\\0 \\d800 \\110000 \\10ffff')).toEqual([['ident', '\ufffd\ufffd\ufffd\udbff\udfff']])
    // A range end splitting a pair leaves a lone surrogate.
    expect(tokens('a\ud83d\ude00', 0, 2)).toEqual([['ident', 'a\ufffd']])
  })

  test('escaped EOF, bad URLs and their remnants', () => {
    expect(tokens('a\\')).toEqual([['ident', 'a\ufffd']])
    expect(tokens('"a\\')).toEqual([['string', 'a']])
    expect(tokens('url(a\\')).toEqual([['url', 'a\ufffd']])
    expect(tokens('url(a b) c')).toEqual([['error', 'bad-url'], ' ', ['ident', 'c']])
    expect(tokens('url(a"\\)b) c')).toEqual([['error', 'bad-url'], ' ', ['ident', 'c']])
    expect(tokens('url(a\\\nb) c')).toEqual([['error', 'bad-url'], ' ', ['ident', 'c']])
  })

  test('comments, including unterminated ones and ones the range end cuts', () => {
    expect(tokens('a/**/b/* x */c/*')).toEqual([['ident', 'a'], ['ident', 'b'], ['ident', 'c']])
    expect(tokens('a/* */', 0, 5)).toEqual([['ident', 'a']])
  })

  test('the tokenizer is reusable and allocation-free in its fields', () => {
    const t = new CssTokenizer()
    t.reset('color: re\\64')
    const kinds: number[] = []
    for (let k = t.next(); k !== K.EOF; k = t.next()) kinds.push(k)
    expect(kinds).toEqual([K.IDENT, K.COLON, K.WHITESPACE, K.IDENT])
    expect(t.value()).toBe('red')
  })

  test('tokenizing a range = tokenizing the slice', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 4 }), cssArbitrary, fc.string({ maxLength: 4 }), (pre, s, post) => {
        const whole = pre + s + post
        expect(tokens(whole, pre.length, pre.length + s.length)).toEqual(tokens(s))
      }),
      { numRuns: NUM_RUNS },
    )
  })
})

/** Consecutive whitespace tokens as one (css-syntax-3 §9 allows collapsing them). */
function collapseWs(v: Json[]): Json[] {
  return v.filter((x, i) => !(x === ' ' && v[i - 1] === ' ')).map((x) => {
    if (!Array.isArray(x)) return x
    // A function's or block's head (tag, name) isn't a component.
    const head = x[0] === 'function' ? 2 : ['()', '[]', '{}'].includes(x[0] as string) ? 1 : x.length
    return [...x.slice(0, head), ...collapseWs(x.slice(head))]
  }, SLOW)
}

describe('serialization', () => {
  const roundTrip = (s: string) => {
    const n = parser.tokenize(s)
    const expected = collapseWs(componentsJson(parser, 0, n))
    writer.reset()
    writer.values(parser, 0, n)
    const out = writer.string()
    expect(tokens(out), JSON.stringify(out)).toEqual(expected)
    return out
  }

  test('re-tokenizes to the same component values', () => {
    fc.assert(fc.property(cssArbitrary, (s) => void roundTrip(s)), { numRuns: NUM_RUNS })
    fc.assert(fc.property(fc.string({ maxLength: 12, unit: 'binary' }), (s) => void roundTrip(s)), { numRuns: NUM_RUNS })
  }, SLOW)

  test('canonical forms', () => {
    expect(roundTrip('c\\olor')).toBe('color')
    expect(roundTrip('\\31 a -\\31 x \\- -- \\-->')).toBe('\\31 a -\\31 x \\- -\\- -\\->')
    expect(roundTrip('1\\65 3 1e3 1\\65-2 1E-2')).toBe('1\\65 3 1e3 1\\65 -2 1E-2')
    expect(roundTrip('url( a\\)b ) url("x")')).toBe('url(a\\)b) url("x")')
    expect(roundTrip('"a\\"b\\\nc\\9 d"')).toBe('"a\\"bc\\9 d"')
    expect(roundTrip('#-1 #a\\31 #\\31')).toBe('#-1 #a1#\\31 ')
    expect(roundTrip('a/**/b @x/**/-y 1/**/2 </**/!--x / *')).toBe('a/**/b @x/**/-y 1/**/2 </**/!--x / *')
    expect(roundTrip('\\a0 x \\fffe')).toBe('\\\u00a0x \\\ufffe')
    expect(roundTrip('rgb(1, (2')).toBe('rgb(1, (2))')
  })
})

describe('filter', () => {
  test('keeps allowed declarations, canonically serialized', () => {
    expect(filter('COLOR : Red ;width:1px!IMPORTANT;;; font-family: "a b" , serif')).toBe(
      'color: Red; width: 1px !important; font-family: "a b" , serif;',
    )
    expect(filter('margin: 0; color: red')).toBe('color: red;')
    expect(filter('c\\olor: re\\64')).toBe('color: red;')
    expect(filter('--x: {a:b} ; --X: y; --a-b:')).toBe('--x: {a:b}; --a-b: ;')
  })

  test('policy: value regexes, !important, custom properties are case-sensitive', () => {
    const p = compileCssPolicy({ properties: ['Color', '--Mixed'], values: { COLOR: [/^(red|blue)$/] }, allowImportant: false })
    expect(filter('color: red !important; color: green; --mixed: 1; --Mixed: 2', p)).toBe('color: red; --Mixed: 2;')
  })

  test('"--" is reserved, not a custom property', () => {
    expect(filter('--: a; --x: b', compileCssPolicy({ properties: ['--', '--x'] }))).toBe('--x: b;')
  })

  test('"!" inside an unclosed block is not top-level', () => {
    expect(filter('--x: (a ! b')).toBe('--x: (a ! b);')
    expect(filter('--x: a ! b')).toBe('')
  })

  test('non-ASCII delims (not ident code points; Chromium reads them as such) drop the declaration', () => {
    expect(filter('--x: \u0080url(a)')).toBe('')
    expect(filter('--x: a\u00a0b')).toBe('')
    expect(filter('--x: \\a0 "\u00a0"')).toBe('--x: \\\u00a0"\u00a0";')
  })

  test('declarations no property accepts are dropped', () => {
    for (const s of ['color:', 'color: ;', 'color: "a', 'color: url(a b)', 'color: a)', 'color: a]', 'color: (a]', 'color: a ! b', 'color: {a}', 'color: a {b}', 'unicode-range: u+0-7f']) {
      const out = filter(s, compileCssPolicy({ properties: ['color', 'unicode-range'] }))
      expect([s, out]).toEqual([s, s === 'color: "a' ? 'color: "a";' : ''])
    }
  })

  // Hand-written injection regressions: [input, expected] under DEFAULT (http, https, relative).
  const INJECTIONS: [string, string][] = [
    ['background: url(javascript:alert(1))', ''],
    ['background: url(JaVaScRiPt:alert(1))', ''],
    ['background: url(\\6a avascript:alert(1))', ''],
    ['background: url(\\6A\r\navascript:alert(1))', ''],
    ['background: u\\72l(javascript:alert(1))', ''],
    ['background: url(  javascript:alert(1)  )', ''],
    ['background: url(javascript:alert(1)', ''],
    ['background: url("javascript:alert(1)")', ''],
    ['background: url("java\\\nscript:alert(1)")', ''],
    ['background: url(" \\9 javascript:alert(1)")', ''],
    ['background: url("\\1f java\\9 script:alert(1)")', ''],
    ['background: url(java\\\nscript:alert(1))', ''],
    ['background: url(java/**/script:x)', 'background: url(java/**/script:x);'],
    ['background: url(javascript:alert(1))x', ''],
    ['background: url(vbscript:x)', ''],
    ['background: url(data:text/html,x)', ''],
    ['background-image: image-set("javascript:x" 1x)', ''],
    ['background-image: -webkit-image-set(url(javascript:x) 1x)', ''],
    ['background-image: image-set(image("javascript:x") 1x)', ''],
    ['background-image: image("javascript:x")', ''],
    ['background-image: src("javascript:x")', ''],
    ['background-image: src(var(--u))', ''],
    ['background-image: image-set(var(--u) 1x)', ''],
    ['background-image: src(attr(data-u))', ''],
    ['background-image: src(--f())', ''],
    ['background-image: image-set("a.png" type("image/png") 1x, url(http://ok.example/b.png) 2x)', 'background-image: image-set("a.png" type("image/png") 1x, url(http://ok.example/b.png) 2x);'],
    ['background: url(//cdn.example/x.png)', 'background: url(//cdn.example/x.png);'],
    ['background: url(HTTPS://ok.example/x)', 'background: url(HTTPS://ok.example/x);'],
    ['width: expression(alert(1))', ''],
    ['width: e\\xpression(alert(1))', ''],
    ['width: EXPRESSION(alert(1))', ''],
    ['width: calc(1px + expression(alert(1)))', ''],
    ['behavior: url(x.htc)', ''],
    ['-moz-binding: url(http://ok.example/x.xml#a)', ''],
    ['beh\\61vior: url(x.htc)', ''],
    ['--x: url(javascript:x)', ''],
    ['--x: {url(javascript:x)}', ''],
    // A plain string in a custom property is not a URL until something uses it as one (src(var()) is dropped above).
    ['--u: "javascript:x"', '--u: "javascript:x";'],
    // Breakouts: "}" and ";" never end up outside the declaration they belong to.
    ['color: red; } body { background: url(http://evil.example/) }', 'color: red;'],
    ['color: red;}</style><script>alert(1)</script>', 'color: red;'],
    ['color: red\\;width:1px', 'color: red\\;width:1px;'],
    ['color: "red;} *{background:url(javascript:x)}', 'color: "red;} *{background:url(javascript:x)}";'],
    ['color: rgb(1, 2, 3; width: 1px', 'color: rgb(1, 2, 3; width: 1px);'],
    ['font-family: "a\\"; color: red"', 'font-family: "a\\"; color: red";'],
    ['color: red /* ; width: 1px */', 'color: red;'],
    ['color: red /* ; width: 1px', 'color: red;'],
    ['@import url(javascript:x); color: red', 'color: red;'],
    ['@media { color: red } width: 1px', 'width: 1px;'],
    ['color: red; @x { } ; width: 1px', 'color: red; width: 1px;'],
    // Preprocessing.
    ['color: re\0d', 'color: re\ufffdd;'],
    ['color: r\ud800ed', 'color: r\ufffded;'],
    ['color:\rred;\r\nwidth:\f1px', 'color: red; width: 1px;'],
    ['color: "a\0b"', 'color: "a\ufffdb";'],
    ['color: red\\', 'color: red\ufffd;'],
    ['content: "\\a"', 'content: "\\a ";'],
  ]
  for (const [input, expected] of INJECTIONS) {
    test(`injection: ${JSON.stringify(input)}`, () => {
      expect(filter(input, DEFAULT)).toBe(expected)
      // And the output is a fixpoint.
      expect(filter(expected, DEFAULT)).toBe(expected)
    })
  }

  // attr() anywhere drops the declaration: Chromium 141 doesn't apply CSS
  // Values 5 attr()-tainting to shorthands, so `border-image: attr(data-img
  // type(*))` with data-img="url(https://evil.test/x.png)" fetched a URL the
  // policy never saw (docs/ARCHITECTURE.md, "attr() and URL policies").
  test('attr() anywhere in a value drops the declaration', () => {
    const any = compileCssPolicy({ properties: ['--x'], anyProperty: true })
    const dropped = [
      'border-image: attr(data-img type(*))',
      'border-image-source: attr(data-img type(*))',
      'border-image: attr(data-img type(<image>)) 30 round',
      'background: attr(data-img type(*))',
      'background-image: attr(data-img type(<url>))',
      'background-image: attr(data-img url)',
      'list-style: attr(data-img type(*))',
      'list-style-image: attr(data-img type(*))',
      'mask: attr(data-img type(*))',
      '-webkit-mask: attr(data-img type(*))',
      '-webkit-mask-box-image: attr(data-img type(*))',
      'border-image: if(else: attr(data-img type(*)))',
      'border-image: if(style(--a: 1): none; else: attr(data-img type(*)))',
      '--x: attr(data-img type(*))',
      '--x: {attr(data-img)}',
      'width: calc(attr(data-w type(<length>)) + 1px)',
      'content: attr(title)',
      'content: "a" ATTR(title)',
      'content: \\61ttr(title)',
      'content: a\\74tr(title)',
      'content: -webkit-attr(title)',
      'content: -x-attr(title)',
      'content: (((attr(title))))',
      'content: attr(title',
    ]
    for (const s of dropped) expect([s, filter(s, any)]).toEqual([s, ''])
    // Only the declaration holding it goes.
    expect(filter('color: red; content: attr(title); width: 1px', any)).toBe('color: red; width: 1px;')
    // Not a function: an ident or a string named attr is fine; so is a page-defined custom function.
    expect(filter('content: attr "attr(x)"; --x: --attr(x)', any)).toBe('content: attr "attr(x)"; --x: --attr(x);')
    // The same with a URL policy callback.
    const cb = compileCssPolicy({ properties: [], anyProperty: true, urlCheck: () => true })
    expect(filter('border-image: attr(data-img type(*))', cb)).toBe('')
  })

  test('value-computing functions are not allowed inside URL functions', () => {
    const any = compileCssPolicy({ properties: [], anyProperty: true })
    for (const fn of ['string("/" "/evil.test/x")', 'if(else: "//evil.test/x")', 'ident("x")', 'random-item(--k, "a", "b")', '-webkit-string("a")', 'STRING("a")', 'var(--u)', 'env(x)', 'inherit(--u)', '--f()']) {
      for (const wrap of ['src(%)', 'image(%)', 'image-set(% 1x)', '-webkit-image-set(% 1x)', 'image-set(image(%) 1x)']) {
        const s = `background-image: ${wrap.replace('%', fn)}`
        expect([s, filter(s, any)]).toEqual([s, ''])
      }
    }
    // Outside URL functions they stay.
    expect(filter('content: string("a"); width: if(else: 1px)', any)).toBe('content: string("a"); width: if(else: 1px);')
  })

  test('URL policy options', () => {
    const strict = compileCssPolicy({ ...URL_PROPS, allowSchemeRelativeUrls: false, allowRelativeUrls: false })
    expect(filter('background: url(//evil.example/x)', strict)).toBe('')
    expect(filter('background: url(\\\\evil.example/x)', strict)).toBe('')
    expect(filter('background: url(x.png)', strict)).toBe('')
    expect(filter('background: url(https://ok.example/x)', strict)).toBe('background: url(https://ok.example/x);')
    const data = compileCssPolicy({ ...URL_PROPS, urlSchemes: ['https', 'DATA'] })
    expect(filter('background: url(data:image/png;base64,AA)', data)).toBe('background: url(data:image/png;base64,AA);')
    expect(filter('background: url(http://ok.example/x)', data)).toBe('')
  })

  /** URLs in a filter output, by an independent reading: url tokens and every string inside a URL-ish function. */
  function urlsIn(out: string): string[] {
    const urls: string[] = []
    const n = parser.parseDeclarationList(out)
    for (let it = 0; it < n; it++) {
      const o = it * ITEM_STRIDE
      if (parser.items[o] !== ItemKind.DECLARATION) continue
      const stack: boolean[] = []
      let inUrl = false
      for (let i = parser.items[o + 2]!; i < parser.items[o + 3]!; i++) {
        const k = parser.kind[i]!
        if (k === K.URL || (k === K.STRING && inUrl)) urls.push(parser.value(i))
        else if (k === K.FUNCTION || k === K.OPEN_PAREN || k === K.OPEN_SQUARE || k === K.OPEN_CURLY) {
          stack.push(inUrl)
          if (k === K.FUNCTION && /^(-[a-z]+-)?(url|src|image|image-set)$/.test(parser.value(i).toLowerCase())) inUrl = true
        } else if (k === K.CLOSE_PAREN || k === K.CLOSE_SQUARE || k === K.CLOSE_CURLY) inUrl = stack.pop() ?? false
      }
    }
    return urls
  }

  function outputDeclarations(out: string): string[] {
    const names: string[] = []
    const n = parser.parseDeclarationList(out)
    for (let it = 0; it < n; it++) {
      const o = it * ITEM_STRIDE
      expect(parser.items[o]).toBe(ItemKind.DECLARATION)
      names.push(parser.value(parser.items[o + 1]!))
    }
    return names
  }

  test('properties: idempotent, reparses to what was kept, no disallowed URL or dangerous construct', () => {
    fc.assert(
      fc.property(cssArbitrary, (s) => {
        const out = cssFilter.filter(s, DEFAULT)
        const kept = cssFilter.kept
        expect(filter(out, DEFAULT), JSON.stringify(s)).toBe(out)
        // Exactly the declarations written, each allowed.
        const names = outputDeclarations(out)
        expect(names.length).toBe(kept)
        for (const name of names) {
          expect(URL_PROPS.properties as string[]).toContain(name)
          expect(['behavior', '-moz-binding']).not.toContain(name)
        }
        for (const url of urlsIn(out)) {
          let protocol: string
          try {
            protocol = new URL(url, 'https://base.example/dir/').protocol
          } catch {
            continue // unparseable: nothing to fetch
          }
          expect(['http:', 'https:'], JSON.stringify([s, url])).toContain(protocol)
        }
        expect(JSON.stringify(tokens(out)).toLowerCase()).not.toContain('["function","expression"')
        expect(JSON.stringify(tokens(out)).toLowerCase()).not.toMatch(/\["function","(-[a-z0-9]+-)?attr"/)
      }),
      { numRuns: NUM_RUNS },
    )
  }, SLOW)

  test('output has no raw NUL, CR or lone surrogate', () => {
    fc.assert(
      fc.property(cssArbitrary, (s) => {
        const out = filter(s)
        expect(/[\0\r]/.test(out)).toBe(false)
        expect((out as unknown as { isWellFormed(): boolean }).isWellFormed()).toBe(true)
      }),
      { numRuns: NUM_RUNS },
    )
  }, SLOW)
})
