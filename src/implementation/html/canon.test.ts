// The readers of raw ranges (./canon.ts): decodeRaw and decodeAttr, by
// concatenation (short values, or while the serializer holds the shared
// buffer) and through the shared buffer (long values), with the CSS
// preprocessing a style rule asks for; refsInert; TextCursor.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { acquire, release } from '../units.ts'
import { decodeAttr, decodeRaw, refsInert, TextCursor } from './canon.ts'

/** Each value, and a long one made of it, decoded both ways. */
function both(f: (s: string) => string, input: string, want: string): void {
  assert.equal(f(input), want, JSON.stringify(input))
  const k = Math.ceil(600 / Math.max(1, input.length))
  assert.equal(f(input.repeat(k)), want.repeat(k), `${JSON.stringify(input)} × ${k}, shared buffer`)
  assert.ok(acquire())
  try {
    assert.equal(f(input.repeat(k)), want.repeat(k), `${JSON.stringify(input)} × ${k}, buffer busy`)
  } finally {
    release()
  }
}

test('decodeRaw: the canonical references', () => {
  both((s) => decodeRaw(s, 0, s.length), 'a&amp;b&lt;c&gt;d&nbsp;e&quot;f', 'a&b<c>d e"f')
  both((s) => decodeRaw(s, 0, s.length), 'no references', 'no references')
  // Lone surrogates stay (the buffer then builds by chunks, not TextDecoder).
  both((s) => decodeRaw(s, 0, s.length), '\ud800&amp;\udc00x😀', '\ud800&\udc00x😀')
})

test('decodeAttr: references as in an attribute value, U+0000, CR and CRLF', () => {
  const d = (s: string): string => decodeAttr(s, 0, s.length)
  both(d, 'a&notit;b&not;c&ampx&amp=&#x41;&#0;', 'a&notit;b¬c&ampx&amp=A�')
  both(d, 'x\0y\r\nz\rw\nv', 'x�y\nz\nw\nv')
  both(d, '&NotEqualTilde;&#128512;', '≂̸😀')
})

test('decodeAttr for CSS: preprocessed as CSS Syntax §3.3 does, after decoding', () => {
  const d = (s: string): string => decodeAttr(s, 0, s.length, true)
  // A long value takes the one-pass path; a short one is left to the CSS tokenizer.
  const k = 100
  assert.equal(d('a\fb&#13;&#10;c&#12;\ud800d😀\r\n'.repeat(k)), 'a\nb\nc\n�d😀\n'.repeat(k))
  assert.equal(d('a&#13;\nb'.repeat(k)), 'a\nb'.repeat(k))
})

test('refsInert: references that decode to units a URL check can read in place, and no U+0000 or CR', () => {
  const r = (s: string): boolean => refsInert(s, 0, s.length)
  assert.equal(r('https://x/?a=1&amp;b=2'), true)
  assert.equal(r('&#106;avascript:'), false)
  assert.equal(r('java&Tab;script:'), false)
  assert.equal(r('a&colon;b'), false)
  assert.equal(r('a&lt;b'), true)
  assert.equal(r('a\rb&lt;'), false)
  assert.equal(r('a\0b&lt;'), false)
})

test('TextCursor reads raw text and attribute values unit by unit, decoded', () => {
  const read = (s: string, attr: boolean): string => {
    const c = new TextCursor()
    c.set(s, 0, s.length, true, attr)
    let out = ''
    while (!c.done()) out += String.fromCharCode(c.next())
    return out
  }
  assert.equal(read('a&amp;b\r\nc\rd&#128512;', false), 'a&b\nc\nd😀')
  for (const s of ['a&notit;b&not;c\0d\r\ne&NotEqualTilde;f&#x41;', '&amp=&ampx&quot;']) assert.equal(read(s, true), decodeAttr(s, 0, s.length))
})
