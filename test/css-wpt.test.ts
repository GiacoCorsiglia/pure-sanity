// WPT css/css-syntax (vendor/wpt/css-syntax, pinned with the rest of WPT)
// ported to the CSS parser: each testharness test whose assertion is about
// syntax (tokenization, declaration parsing, serialization) is transcribed
// here under its WPT file and test name, checking what the browser API in
// the original observes. What the browser layers on top (selector
// matching, property grammars, the cascade, CSSOM value serialization) is
// not modeled: where a test needs a property grammar, a stand-in regex
// plays it (noted at the test). Files and tests that need stylesheets,
// selectors or var() substitution are listed in NOT_PORTED.
//
// Ratchet baseline: test/baseline/css-wpt.json maps each failing test to
// the reason (`pnpm baseline` rewrites it, keeping reasons).

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { afterAll, describe, expect, test } from 'vitest'
import { compileCssPolicy, CssParser, CssTokenKind as K, CssWriter, filterDeclarations, ItemKind, ITEM_STRIDE, TF_ID } from '../src/css/index.ts'
import { componentsJson, type Json } from './support/css-json.ts'

const DIR = new URL('../vendor/wpt/css-syntax/', import.meta.url).pathname
const BASELINE = new URL('./baseline/css-wpt.json', import.meta.url).pathname
const UPDATE = process.env.UPDATE_BASELINE === '1'

const NOT_PORTED: Record<string, string> = {
  'anb-parsing.html': 'An+B (selectors): out of scope',
  'anb-serialization.html': 'An+B (selectors): out of scope',
  'charset-is-not-a-rule.html': '@charset in stylesheets: out of scope',
  'custom-property-rule-ambiguity.html': 'stylesheets and nested rules: out of scope',
  'invalid-nested-rules.html': 'nested style rules: out of scope',
  'serialize-escape-identifiers.html': 'at-rule preludes in stylesheets: out of scope',
  'missing-semicolon-ref.html': 'reference file of missing-semicolon.html',
  'charset/': 'stylesheet byte decoding: out of scope',
  'crashtests/': 'ported as "no throw" tests under their file names',
  'support/': 'support files',
}

/** Tests of ported files that are not ported, with the reason. */
const NOT_PORTED_TESTS: Record<string, string> = {
  'serialize-consecutive-tokens.html > Comments are handled correctly when computing a/* comment */b using t1:':
    'comment preservation in var() results: our serialization drops comments by design',
  'serialize-consecutive-tokens.html > Comments are handled correctly when computing a/* comment */var(--t1) using t1:b':
    'var() substitution is not modeled',
  'serialize-consecutive-tokens.html > Comments are handled correctly when computing var(--t1)b using t1:a/* comment */':
    'var() substitution is not modeled',
  "serialize-consecutive-tokens.html > Comments are handled correctly when computing var(--t1)b using t1:'a/* unfinished '":
    'var() substitution is not modeled',
  'serialize-consecutive-tokens.html > Comments are handled correctly when computing var(--t1)b using t1:"a/* unfinished "':
    'var() substitution is not modeled',
  "serialize-consecutive-tokens.html > Comments are handled correctly when computing var(--t1)b using t1:'a \" '/* comment */":
    'var() substitution is not modeled',
  'serialize-consecutive-tokens.html > Empty fallback between tokens must not disturb comment insertion': 'var() substitution is not modeled',
}

const parser = new CssParser()
const writer = new CssWriter()

function tokens(input: string): Json[] {
  return componentsJson(parser, 0, parser.tokenize(input))
}

/** Declarations of a declaration list (a rule body or style attribute): [name, value JSON, important]. */
function decls(input: string): [string, Json[], boolean][] {
  const n = parser.parseDeclarationList(input)
  const out: [string, Json[], boolean][] = []
  for (let it = 0; it < n; it++) {
    const o = it * ITEM_STRIDE
    if (parser.items[o] !== ItemKind.DECLARATION) continue
    out.push([parser.value(parser.items[o + 1]!), componentsJson(parser, parser.items[o + 2]!, parser.items[o + 3]!), parser.items[o + 4] === 1])
  }
  return out
}

/** Like decls, with each value serialized by CssWriter. */
function declTexts(input: string): Map<string, string> {
  const n = parser.parseDeclarationList(input)
  const out = new Map<string, string>()
  for (let it = 0; it < n; it++) {
    const o = it * ITEM_STRIDE
    if (parser.items[o] !== ItemKind.DECLARATION) continue
    writer.reset()
    writer.values(parser, parser.items[o + 2]!, parser.items[o + 3]!)
    out.set(parser.value(parser.items[o + 1]!), writer.string())
  }
  return out
}

/** Serialization of the whole input's component values. */
function serialized(input: string): string {
  writer.reset()
  writer.values(parser, 0, parser.tokenize(input))
  return writer.string()
}

type Check = () => void
const PORTED: Record<string, [string, Check][]> = {}
function port(file: string, name: string, check: Check): void {
  ;(PORTED[file] ??= []).push([name, check])
}

// ---- at-rule-in-declaration-list.html: rule bodies as declaration lists ----
for (const [rule, body, prop, value] of [
  ['style', '@at {}', 'color', 'green'],
  ['style', '@at at;', 'color', 'green'],
  ['page', '@at {}', 'margin-top', '20px'],
  ['page', '@at at;', 'margin-top', '20px'],
  ['font-face', '@at {}', 'font-family', 'myfont'],
  ['font-face', '@at at;', 'font-family', 'myfont'],
] as const) {
  port('at-rule-in-declaration-list.html', `Allow @-rule with ${body.endsWith('{}') ? 'block' : 'semi-colon'} inside ${rule} rule`, () => {
    expect(declTexts(`\n        ${body}\n        ${prop}: ${value};\n      `).get(prop)).toBe(value)
  })
}

// ---- cdc-vs-ident-tokens.html ----
port('cdc-vs-ident-tokens.html', 'CDC-token is properly emitted, and not parsed as an ident.', () => {
  const t = tokens('\n\n-->\n\n--foo { color: blue; }\n\n')
  expect(t.slice(0, 4)).toEqual([' ', '-->', ' ', ['ident', '--foo']])
})

// ---- decimal-points-in-numbers.html ----
port('decimal-points-in-numbers.html', 'decimal point between digits is valid in a number', () => {
  expect(tokens('1.0')).toEqual([['number', '1.0', 1, 'number']])
})
port('decimal-points-in-numbers.html', 'decimal point before digits is valid in a number', () => {
  expect(tokens('.1')).toEqual([['number', '.1', 0.1, 'number']])
})
port('decimal-points-in-numbers.html', 'decimal point after digits is invalid in a number', () => {
  expect(tokens('1.')).toEqual([['number', '1', 1, 'integer'], '.'])
})
port('decimal-points-in-numbers.html', 'decimal point between digits is valid in a dimension', () => {
  expect(tokens('1.0px')).toEqual([['dimension', '1.0', 1, 'number', 'px']])
})
port('decimal-points-in-numbers.html', 'decimal point before digits is valid in a dimension', () => {
  expect(tokens('.1px')).toEqual([['dimension', '.1', 0.1, 'number', 'px']])
})
port('decimal-points-in-numbers.html', 'decimal point after digits is invalid in a dimension', () => {
  expect(tokens('1.px')).toEqual([['number', '1', 1, 'integer'], '.', ['ident', 'px']])
})

// ---- declarations-trim-whitespace.html ----
{
  const body = `
        --foo-1:bar;
        --foo-2: bar;
        --foo-3:bar ;
        --foo-4: bar ;
        --foo-5: bar !important;
        --foo-6: bar !important ;
        --foo-7:bar!important;
        --foo-8:bar!important ;
        --foo-9:bar
    `
  const names = ['--foo-1:bar;', '--foo-2: bar;', '--foo-3:bar ;', '--foo-4: bar ;', '--foo-5: bar !important;', '--foo-6: bar !important ;', '--foo-7:bar!important;', '--foo-8:bar!important ;', '--foo-9:bar (then ws until end of rule)']
  names.forEach((name, i) => {
    port('declarations-trim-whitespace.html', name, () => {
      expect(declTexts(body).get(`--foo-${i + 1}`)).toBe('bar')
    })
  })
}

// ---- escaped-eof.html ----
port('escaped-eof.html', "Escaped EOF turns into a U+FFFD in a hash token, makes it 'ID' type.", () => {
  // "#123" is no ID selector (unrestricted); "#foo\" is one.
  parser.tokenize('#123')
  expect(parser.kind[0] === K.HASH && !(parser.flags[0]! & TF_ID)).toBe(true)
  parser.tokenize('#foo\\')
  expect([parser.kind[0] === K.HASH, (parser.flags[0]! & TF_ID) !== 0, parser.value(0)]).toEqual([true, true, 'foo�'])
})
for (const [name, body, expected] of [
  ['Escaped EOF turns into a U+FFFD in an ident token.', 'foo\\', 'foo�'],
  ['Escaped EOF turns into a U+FFFD in a dimension token.', '1foo\\', '1foo�'],
  ['Escaped EOF turns into a U+FFFD in a url token.', 'url(foo\\', 'url(foo�)'],
  ['Escaped EOF in a string is ignored.', '"foo\\', '"foo"'],
] as const) {
  // A <style> ending right after the escape: "foo { --foo:<body>" up to EOF.
  port('escaped-eof.html', name, () => expect(declTexts(`--foo:${body}`).get('--foo')).toBe(expected))
}

// ---- ident-three-code-points.html: which "#..." are ID selectors ----
for (const [id, name, green] of [
  ['1', 'one', false],
  ['-2', 'two', false],
  ['--3', 'three', true],
  ['---4', 'four', true],
  ['a', 'five', true],
  ['-b', 'six', true],
  ['--c', 'seven', true],
  ['---d', 'eight', true],
] as const) {
  // "one" and "two" are green through [name=...] because #1 and #-2 aren't ID selectors.
  port('ident-three-code-points.html', `${name} should be green`, () => {
    parser.tokenize(`#${id}`)
    expect([parser.kind[0], (parser.flags[0]! & TF_ID) !== 0, parser.n]).toEqual([K.HASH, green, 1])
  })
}

// ---- inclusive-ranges.html ----
for (let i = 0; i <= 9; i++) {
  port('inclusive-ranges.html', `"${i}" becomes "${i}"`, () => expect(tokens(`${i}`)).toEqual([['number', `${i}`, i, 'integer']]))
}
for (const cp of [1, 2, 3, 4, 5, 6, 7, 8, 0xb, ...Array.from({ length: 0x12 }, (_, i) => 0xe + i), 0x7f]) {
  const input = 'foo' + String.fromCodePoint(cp)
  // A parse error as a selector: not a single ident.
  port('inclusive-ranges.html', `"${input}" becomes "parse error"`, () => expect(tokens(input)).toEqual([['ident', 'foo'], String.fromCodePoint(cp)]))
}

// ---- input-preprocessing.html: ident round trip (tokenize, serialize) ----
for (const [input, expected] of [
  ['foo\x00', 'foo�'],
  ['f\x00oo', 'f�oo'],
  ['\x00foo', '�foo'],
  ['\x00', '�'],
  ['\x00\x00\x00', '���'],
  ['foo\ud800', 'foo�'],
  ['f\ud800oo', 'f�oo'],
  ['\ud800foo', '�foo'],
  ['\ud800', '�'],
  ['\ud800\ud800\ud800', '���'],
] as const) {
  port('input-preprocessing.html', `"${input}" becomes "${expected}"`, () => {
    expect(tokens(input)).toEqual([['ident', expected]])
    expect(serialized(input)).toBe(expected)
  })
}

// ---- invalid-*-block-balancing.html: a bad value doesn't swallow what follows ----
port('invalid-margin-trim-block-balancing.html', 'Check that syntax error in .foo rule does not consume .green rule', () => {
  expect(decls(' margin-trim: block-start block(); color: green; ').map((d) => d[0])).toEqual(['margin-trim', 'color'])
})
port('invalid-shape-block-balancing.html', 'Check that syntax error in .foo rule does not consume .green rule', () => {
  expect(decls(' clip-path: shape(from 0 0, foo()); color: green; ').map((d) => d[0])).toEqual(['clip-path', 'color'])
})

// ---- missing-semicolon.html (reftest): the last declaration needs no ";" ----
port('missing-semicolon.html', 'missing-semicolon.html matches missing-semicolon-ref.html', () => {
  const css = readFileSync(`${DIR}support/missing-semicolon.css`, 'utf8')
  const body = css.slice(css.indexOf('{') + 1, css.lastIndexOf('}'))
  expect(decls(body).map((d) => d[0] + ':' + JSON.stringify(d[1]))).toEqual(['color:[["ident","red"]]', 'color:[["ident","green"]]'])
})

// ---- non-ascii-codepoints.html ----
{
  // Transcribed with the original's missing comma after [0x203f, 0x2040]:
  // that element indexes the array literal and is undefined, so the
  // original throws there, and only the valid-code-point tests before it
  // exist (test/css.test.ts checks every range boundary).
  const ranges: (number | [number, number] | undefined)[] = [0xb7, [0xc0, 0xd6], [0xd8, 0xf6], [0xf8, 0x37d], [0x37f, 0x1fff], [0x200c, 0x200d], undefined]
  const validIdentChar = (cp: number) => {
    const t = tokens('f' + String.fromCodePoint(cp) + 'oo')
    return t.length === 1 && Array.isArray(t[0]) && t[0][0] === 'ident'
  }
  const testValid = (cp: number) =>
    port('non-ascii-codepoints.html', `Codepoint U+${cp.toString(16)} is a valid 'non-ASCII ident codepoint'.`, () => expect(validIdentChar(cp)).toBe(true))
  for (const range of ranges) {
    if (range === undefined) break
    if (typeof range === 'number') {
      testValid(range)
      continue
    }
    testValid(range[0])
    if (range[1] - range[0] > 1) testValid(Math.floor((range[0] + range[1]) / 2))
    testValid(range[1])
  }
}

// ---- parse-invalid-input.html: style attributes ----
// Stand-in for the color grammar: a single named color.
const colorPolicy = compileCssPolicy({ properties: ['color'], values: { color: [/^[a-z]+$/] } })
for (const [input, cssText] of [
  ['color: red; }', 'color: red;'],
  ['color: "red', ''],
  ["color: red;' ", 'color: red;'],
  ['color: red; /*', 'color: red;'],
  ['color: attr(', ''],
  ['color: ', ''],
  ['color: /*red', ''],
  ['color:: red', ''],
] as const) {
  port('parse-invalid-input.html', input, () => expect(filterDeclarations(input, 0, input.length, colorPolicy)).toBe(cssText))
}

// ---- serialize-consecutive-tokens.html: token pairs need a comment ----
for (const [t1, t2] of [
  ...['foo', '@foo', '#foo', '123foo'].flatMap((a) => ['bar', 'bar()', 'url(bar)', '-', '123', '123%', '123em', '-->', ...(a === 'foo' ? ['()'] : [])].map((b) => [a, b])),
  ...['bar', 'bar()', 'url(bar)', '-', '123', '123%', '123em'].map((b) => ['#', b]),
  ...['bar', 'bar()', 'url(bar)', '-', '123', '123%', '123em'].map((b) => ['-', b]),
  ...['bar', 'bar()', 'url(bar)', '123', '123%', '123em', '%'].map((b) => ['123', b]),
  ...['bar', 'bar()', 'url(bar)', '-'].map((b) => ['@', b]),
  ...['.', '+'].flatMap((a) => ['123', '123%', '123em'].map((b) => [a, b])),
  ['/', '*'],
]) {
  port('serialize-consecutive-tokens.html', `Serialization of consecutive ${t1} and ${t2} tokens.`, () => {
    // Our writer, given t1's then t2's component values (as var() would splice them).
    const n1 = parser.tokenize(t1!)
    writer.reset()
    writer.values(parser, 0, n1)
    parser.tokenize(t2!)
    writer.values(parser, 0, parser.n)
    const result = writer.string()
    expect(result.slice(0, t1!.length)).toBe(t1)
    expect(result.slice(-t2!.length)).toBe(t2)
    expect(result).not.toBe(t1! + t2!)
    // And it re-tokenizes to t1's tokens followed by t2's.
    expect(tokens(result)).toEqual([...tokens(t1!), ...tokens(t2!)])
  })
}

// ---- trailing-braces.html ----
port('trailing-braces.html', 'Trailing braces are not valid', () => {
  const d = decls('\n    color:green;\n    color:red{};\n    color:red {};\n  ')
  expect(d.map((x) => x[0] + ':' + JSON.stringify(x[1]))).toEqual(['color:[["ident","green"]]'])
})

// ---- unclosed-constructs.html: unclosed blocks are still blocks ----
for (const [sel, expected] of [
  ['[foo]', [['[]', ['ident', 'foo']]]],
  ['[foo', [['[]', ['ident', 'foo']]]],
  [':nth-child(1)', [':', ['function', 'nth-child', ['number', '1', 1, 'integer']]]],
  [':nth-child(1', [':', ['function', 'nth-child', ['number', '1', 1, 'integer']]]],
] as const) {
  port('unclosed-constructs.html', `"${sel}" is a valid selector`, () => expect(tokens(sel)).toEqual(expected))
}

// ---- unclosed-url-at-eof.html: style attributes ----
for (const [name, control, experiment] of [
  ['Unclosed url token at EOF is valid.', 'background-image:url(foo)', 'background-image:url(foo'],
  ['Unclosed empty url token at EOF is valid.', 'background-image:url()', 'background-image:url('],
] as const) {
  port('unclosed-url-at-eof.html', name, () => {
    expect(decls(experiment)).toEqual(decls(control))
    const policy = compileCssPolicy({ properties: ['background-image'] })
    expect(filterDeclarations(experiment, 0, experiment.length, policy)).toBe(filterDeclarations(control, 0, control.length, policy))
  })
}

// ---- unicode-range-selector.html ----
port('unicode-range-selector.html', "Unicode range is not a token, and doesn't cause confusion in selectors", () => {
  expect(tokens('u+a')).toEqual([['ident', 'u'], '+', ['ident', 'a']])
})

// ---- urange-parsing.html: the unicode-range descriptor ----
{
  /** The descriptor's value if it is one valid <urange>, as "U+X[-Y]"; else null. */
  const urange = (input: string): string | null => {
    const n = parser.parseDeclarationList(`unicode-range: ${input}`)
    if (n !== 1 || parser.items[0] !== ItemKind.DECLARATION) return null
    const [a, b] = [parser.items[2]!, parser.items[3]!]
    if (b - a !== 1 || parser.kind[a] !== K.UNICODE_RANGE) return null
    const [s, e] = [parser.vStart[a]!, parser.vEnd[a]!]
    if (e > 0x10ffff || s > e) return null
    return s === e ? `U+${s.toString(16)}` : `U+${s.toString(16)}-${e.toString(16)}`
  }
  const valid: [string, string][] = [
    ['u/**/+/**/a/**/?', 'U+A0-AF'], ['u+abc', 'U+ABC'], ['U+abc', 'U+ABC'], ['u+ABC', 'U+ABC'], ['U+ABC', 'U+ABC'], ['u+AbC', 'U+ABC'],
    ['u+a', 'U+A'], ['u+aa', 'U+AA'], ['u+aaa', 'U+AAA'], ['u+aaaa', 'U+AAAA'], ['u+aaaaa', 'U+AAAAA'],
    ['u+a?', 'U+A0-AF'], ['u+a??', 'U+A00-AFF'], ['u+a???', 'U+A000-AFFF'], ['u+a????', 'U+A0000-AFFFF'],
    ['u/**/+0a/**/?', 'U+A0-AF'], ['u+0a', 'U+A'], ['U+0a0', 'U+A0'], ['u+0aaaaa', 'U+AAAAA'], ['u+0a0000', 'U+A0000'], ['u+00000a', 'U+A'],
    ['u+0a????', 'U+A0000-AFFFF'], ['u+1e9a', 'U+1E9A'],
    ['u/**/+0/**/?', 'U+0-F'], ['u+0', 'U+0'], ['u+00', 'U+0'], ['u+000', 'U+0'], ['u+0000', 'U+0'], ['u+00000', 'U+0'], ['u+000000', 'U+0'],
    ['u+00000?', 'U+0-F'], ['u+0?????', 'U+0-FFFFF'], ['u+1e3', 'U+1E3'], ['u+1e-20', 'U+1E-20'],
    ['u/**/+0/**/-0a', 'U+0-A'], ['u+0-0a', 'U+0-A'], ['u+000000-0aaaaa', 'U+0-AAAAA'],
    ['u/**/+0/**/-1', 'U+0-1'], ['u+0-1', 'U+0-1'], ['u+000000-000001', 'U+0-1'], ['u+0-10ffff', 'U+0-10FFFF'],
    ['u/**/+/**/?', 'U+0-F'], ['u+?', 'U+0-F'], ['u+?????', 'u+0-FFFFF'],
  ]
  const invalid = [
    'u+efg', 'u+ abc', 'u +abc', 'u + abc', 'U + a b c', 'u+aaaaaaa', 'u+aaaaaa?', 'u+aaaaa??', 'u+aaaa???', 'u+aaa????', 'u+aa?????', 'u+a??????',
    'u+a?a', 'u+aaaaaa', 'u+a?????', 'u+0aaaaaa', 'u+0a00000', 'u+0aaaaa0', 'u+00000aa', 'u+00000a0', 'u+000000a', 'u+0a?????', 'u+00a????',
    'u+22222a', 'u/**/0', 'u+0000000', 'u+0?a', 'u+000000?', 'u+00000??', 'u+0??????', 'u+222222', 'u+2?????',
    'u+0000000-0a', 'u+0-0aaaaaa', 'u+0-000000a', 'u+0+0a', 'u+0?-0a', 'u+0-0a?', 'u+222222-22222a',
    'u-0-1', 'u-0+1', 'u+0+1', 'u+0000000-1', 'u+0-0000001', 'u+0-110000', 'u+0-222222', 'u+???????', 'u+?a', 'u+??????', '()U+123',
  ]
  for (const [input, expected] of valid) {
    port('urange-parsing.html', `"${input}" => "${expected}"`, () => expect(urange(input)?.toUpperCase()).toBe(expected.toUpperCase()))
  }
  for (const input of invalid) port('urange-parsing.html', `"${input}" is invalid`, () => expect(urange(input)).toBe(null))
  port('urange-parsing.html', 'u+a is a valid selector', () => {
    expect(tokens('u + a')).toEqual([['ident', 'u'], ' ', '+', ' ', ['ident', 'a']])
    expect(tokens('u+a')).toEqual([['ident', 'u'], '+', ['ident', 'a']])
  })
}

// ---- url-whitespace-consumption.html ----
port('url-whitespace-consumption.html', 'whitespace is optional between url( token and the string token', () => {
  for (const input of ['url("foo")', 'url( "foo")', 'url("foo" )']) {
    const v = parser.parseComponentValue(input)
    expect(v).toBe(0)
    const args = componentsJson(parser, 1, parser.skip(0) - 1).filter((x) => x !== ' ')
    expect([parser.value(0), args]).toEqual(['url', [['string', 'foo']]])
  }
})

// ---- var-with-blocks.html: rule bodies as declaration lists ----
{
  const body = (decl: string) => `\n    color: rgb(2, 2, 2);\n    ${decl}\n    background-color:rgb(1, 1, 1);\n  `
  for (const [name, decl, color] of [
    ['Plain var()', 'color:var(--x); /* Valid */', 'var(--x)'],
    ['Whole-value block with var()', 'color:{var(--x)}; /* Valid */', '{var(--x)}'],
    ['Whole-value block with var() (spaces)', 'color: { var(--x) }; /* Valid */', '{ var(--x) }'],
    ['Trailing block, leading var()', 'color:var(--x) { }; /* Invalid */', 'rgb(2, 2, 2)'],
    ['Leading block, trailing var()', 'color:{ } var(--x); /* Invalid */', 'rgb(2, 2, 2)'],
    ['In-block var() with trailing token', 'color:{ var(--x) } A; /* Invalid */', 'rgb(2, 2, 2)'],
    ['In-block var() with leading token', 'color:A { var(--x) }; /* Invalid */', 'rgb(2, 2, 2)'],
  ] as const) {
    port('var-with-blocks.html', name, () => {
      const d = declTexts(body(decl))
      expect([d.get('color'), d.get('background-color')]).toEqual([color, 'rgb(1, 1, 1)'])
    })
  }
  for (const [name, decl, value] of [
    ['Plain var() (custom property)', '--y:var(--x); /* Valid */', 'var(--x)'],
    ['Whole-value block with var() (custom property)', '--y:{var(--x)}; /* Valid */', '{var(--x)}'],
    ['Whole-value block with var() (spaces, custom property)', '--y: { var(--x) }; /* Valid */', '{ var(--x) }'],
    ['Trailing block, leading var() (custom property)', '--y:var(--x) { }; /* Valid */', 'var(--x) { }'],
    ['Leading block, trailing var() (custom property)', '--y:{ } var(--x); /* Valid */', '{ } var(--x)'],
    ['In-block var() with trailing token (custom property)', '--y:{ var(--x) } A; /* Valid */', '{ var(--x) } A'],
    ['In-block var() with leading token (custom property)', '--y:A { var(--x) }; /* Valid */', 'A { var(--x) }'],
  ] as const) {
    port('var-with-blocks.html', name, () => expect(declTexts(`\n    ${decl}\n  `).get('--y')).toBe(value))
  }
}

// ---- whitespace.html: which code points separate ".a" and "b" ----
for (const cp of [0x9, 0xa, 0xc, 0xd, 0x20]) {
  port('whitespace.html', `U+${cp.toString(16).padStart(4, '0')} is CSS whitespace`, () => {
    expect(tokens(`.a${String.fromCodePoint(cp)}b`)).toEqual(['.', ['ident', 'a'], ' ', ['ident', 'b']])
  })
}
for (const cp of [0xb, 0x85, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2928, 0x2029, 0x202f, 0x205f, 0x3000, 0x180e, 0x200b, 0x200c, 0x200d, 0x2060, 0xfeff]) {
  port('whitespace.html', `U+${cp.toString(16).padStart(4, '0')} is *not* CSS whitespace`, () => {
    expect(tokens(`.a${String.fromCodePoint(cp)}b`)).not.toContain(' ')
  })
}

// ---- crashtests/: no throw, balanced output ----
for (const [file, input] of [
  ['crashtests/atrule-with-escape-character.html', '\n  @\\aaa\n'],
  ['crashtests/unclosed-content-attr-bracket.html', 'content: attr(test) / attr('],
  ['crashtests/unclosed-open-brackets.html', 'content: ' + '('.repeat(60000) + '";'],
] as const) {
  port(file, 'no crash', () => {
    const out = filterDeclarations(input, 0, input.length, compileCssPolicy({ properties: ['content'] }))
    // At most the one declaration, and its blocks closed (it reparses to itself).
    expect(parser.parseDeclarationList(out)).toBeLessThanOrEqual(1)
    expect(filterDeclarations(out, 0, out.length, compileCssPolicy({ properties: ['content'] }))).toBe(out)
  })
}

// Every vendored test file is either ported or listed as not ported.
test('every css/css-syntax file is accounted for', () => {
  const files = readdirSync(DIR).map((f) => (f.endsWith('.html') ? f : `${f}/`))
  const missing = files.filter((f) => !(f in NOT_PORTED) && !(f in PORTED) && !['META.yml', 'WEB_FEATURES.yml'].includes(f.replace(/\/$/, '')))
  expect(missing).toEqual([])
})

const known: Record<string, string> = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, 'utf8')) : {}
const failing: Record<string, string> = {}

for (const [file, cases] of Object.entries(PORTED)) {
  describe(`WPT css-syntax ${file}`, () => {
    for (const [name, check] of cases) {
      const id = `${file} > ${name}`
      test(name, () => {
        let passed = true
        let error: unknown
        try {
          check()
        } catch (e) {
          passed = false
          error = e
        }
        if (!passed) failing[id] = known[id] ?? 'unclassified'
        if (UPDATE) return
        if (id in known) expect(passed, `${id} now passes: run \`pnpm baseline\` to ratchet`).toBe(false)
        else if (error) throw error
      })
    }
  })
}
for (const [id, reason] of Object.entries(NOT_PORTED_TESTS)) test.skip(`${id} (${reason})`, () => {})

afterAll(() => {
  if (UPDATE) writeFileSync(BASELINE, JSON.stringify(failing, Object.keys(failing).sort(), 1) + '\n')
})

