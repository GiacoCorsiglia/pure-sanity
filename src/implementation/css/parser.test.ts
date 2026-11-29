// Implementation tests for the CSS tokenizer and parser (docs/REWRITE.md,
// M3): what css-parsing-tests doesn't reach (preprocessing, the
// unicode-range descriptor, source ranges, hostile input).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseCssComponentValueList, parseCssDeclarationList } from '../../parser.ts'
import { DECLARATION, Parser } from './parser.ts'
import { EOF, preprocess, Tokenizer } from './tokenizer.ts'

const json = (x: unknown): string => JSON.stringify(x)

test('preprocessing: CR, CRLF and FF as LF; NUL and lone surrogates as U+FFFD; pairs kept', () => {
  assert.equal(preprocess('a\r\nb\rc\fd'), 'a\nb\nc\nd')
  assert.equal(preprocess('a\0b'), 'a�b')
  assert.equal(preprocess('\ud800x\udc00😀'), '�x�😀')
  assert.equal(preprocess('plain'), 'plain')
})

test('a code point past U+FFFF is an ident code point, and one delim when it is not', () => {
  assert.equal(json(parseCssComponentValueList('a\u{1f600}b')), json([['ident', 'a\u{1f600}b']]))
  assert.equal(json(parseCssComponentValueList('\\1F600 x')), json([['ident', '\u{1f600}x']]))
  // U+E000 (private use) is not an ident code point.
  assert.equal(json(parseCssComponentValueList('')), json(['']))
})

test('escapes: zero, surrogates and past U+10FFFF are U+FFFD; "\\" at the end is U+FFFD in an ident', () => {
  assert.equal(json(parseCssComponentValueList('\\0 \\D800 \\110000')), json([['ident', '���']]))
  assert.equal(json(parseCssComponentValueList('a\\')), json([['ident', 'a�']]))
})

test('a unicode-range declaration is retokenized from its source, !important and whitespace removed', () => {
  assert.equal(
    json(parseCssDeclarationList('unicode-range: U+0025-00FF, u+4?? !important; x: u+1')),
    json([
      ['declaration', 'unicode-range', [['unicode-range', 0x25, 0xff], ',', ' ', ['unicode-range', 0x400, 0x4ff]], true],
      [
        'declaration',
        'x',
        [
          ['ident', 'u'],
          ['number', '+1', 1, 'integer'],
        ],
        false,
      ],
    ]),
  )
})

test("a declaration's source range is its value as written, for custom properties' original text", () => {
  const p = new Parser()
  const input = '--x:  a  {b}  /* c */ !important ; --y:;'
  p.parseDeclarationList(input)
  assert.equal(p.items.count, 2)
  assert.equal(p.items.kind(0), DECLARATION)
  assert.equal(input.slice(p.items.srcStart(0), p.items.srcEnd(0)), 'a  {b}')
  assert.equal(p.items.srcStart(1), p.items.srcEnd(1))
})

test('a {}-block must be the whole value of a non-custom property', () => {
  assert.equal(
    json(parseCssDeclarationList('a: {x}; b: {x} y; --c: {x} y')),
    json([
      ['declaration', 'a', [['{}', ['ident', 'x']]], false],
      ['error', 'invalid'],
      ['declaration', '--c', [['{}', ['ident', 'x']], ' ', ['ident', 'y']], false],
    ]),
  )
})

test('deep nesting and long runs cost no stack', () => {
  const p = new Parser()
  p.parseDeclarationList('a: ' + '('.repeat(200_000))
  assert.equal(p.items.count, 1)
  assert.equal(p.values.close(1), p.values.count)
  p.parseDeclarationList('a: ' + 'x('.repeat(100_000) + ')'.repeat(100_000) + '; b: c')
  assert.equal(p.items.count, 2)
  const t = new Tokenizer()
  t.reset('/*'.repeat(100_000) + '/*/ x')
  assert.notEqual(t.next(), EOF)
})

test('a parser reused after a large input still parses small ones', () => {
  const p = new Parser()
  p.parseDeclarationList('a: b; '.repeat(50_000))
  assert.equal(p.items.count, 50_000)
  assert.equal(json(parseCssDeclarationList('c: d')), json([['declaration', 'c', [['ident', 'd']], false]]))
  p.parseDeclarationList('e: f')
  assert.equal(p.items.count, 1)
  assert.equal(p.values.value(p.items.nameAt(0)), 'e')
})

test('numeric values survive JSON: -0 is 0, and past the double range the largest finite value', () => {
  const values = (s: string) =>
    parseCssComponentValueList(s)
      .filter(Array.isArray)
      .map((v) => (v as unknown[])[2])
  for (const v of [...values('-0 -0.0 -1e-400 0'), ...values('1e400 -1e400 ' + '9'.repeat(400))]) {
    assert.ok(Object.is(v, JSON.parse(JSON.stringify(v))), String(v))
  }
  assert.deepEqual(values('-0 1e400 -1e400'), [0, Number.MAX_VALUE, -Number.MAX_VALUE])
})
