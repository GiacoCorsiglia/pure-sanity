// NameTable: ids for known names are fixed, other names are interned and
// kept across reset() up to KEEP_INTERNED, and lookups by input range fold
// case.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hashStep, hashString, KEEP_INTERNED, NameTable, nameUnit } from './table.ts'

const KNOWN = ['a', 'b', 'div', 'span']

function idOfRange(t: NameTable, input: string, start = 0, end = input.length): number {
  let h = 0
  let fold = false
  for (let i = start; i < end; i++) {
    const c = input.charCodeAt(i)
    if ((c >= 0x41 && c <= 0x5a) || c === 0) fold = true
    h = hashStep(h, nameUnit(c))
  }
  return t.idOf(input, start, end, h, fold)
}

test('known names keep their list index', () => {
  const t = new NameTable(KNOWN)
  KNOWN.forEach((n, i) => assert.equal(t.lookupString(n), i))
  assert.equal(t.lookupString('p'), -1)
})

test('a duplicate known name is refused', () => {
  assert.throws(() => new NameTable(['a', 'a']), /duplicate/)
})

test('a range is looked up lowercased, with U+0000 as U+FFFD', () => {
  const t = new NameTable(KNOWN)
  assert.equal(idOfRange(t, '<DIV>', 1, 4), 2)
  assert.equal(idOfRange(t, 'SpAn'), 3)
  const id = idOfRange(t, 'X\0y')
  assert.equal(id, KNOWN.length)
  assert.equal(t.names[id], 'x�y')
  assert.equal(idOfRange(t, 'x\0Y'), id)
})

test('interned names get ids from known up; reset() keeps them, up to KEEP_INTERNED', () => {
  const t = new NameTable(KNOWN)
  assert.equal(t.idOfString('custom'), 4)
  assert.equal(idOfRange(t, 'other'), 5)
  assert.equal(idOfRange(t, 'CUSTOM'), 4)
  t.reset()
  assert.equal(t.lookupString('custom'), 4)
  assert.equal(idOfRange(t, 'Other'), 5)
  for (let i = 0; i < KEEP_INTERNED; i++) t.idOfString(`n${i}`)
  t.reset()
  assert.equal(t.names.length, KNOWN.length)
  assert.equal(t.lookupString('custom'), -1)
  assert.equal(t.idOfString('other'), 4)
  KNOWN.forEach((n, i) => assert.equal(t.lookupString(n), i))
})

test('growth and reset keep every name findable', () => {
  const t = new NameTable(KNOWN)
  for (let round = 0; round < 3; round++) {
    const names = Array.from({ length: 5000 }, (_, i) => `n${round}-${i}`)
    names.forEach((n, i) => assert.equal(t.idOfString(n), KNOWN.length + i))
    names.forEach((n, i) => assert.equal(idOfRange(t, n.toUpperCase()), KNOWN.length + i))
    KNOWN.forEach((n, i) => assert.equal(t.lookupString(n), i))
    t.reset()
    names.forEach((n) => assert.equal(t.lookupString(n), -1))
  }
})

test('names whose hashes collide are told apart, and removing one keeps the others', () => {
  // h = 31h + c: "ab" is 97 * 31 + 98 and "bC" is 98 * 31 + 67, both 3105.
  assert.equal(hashString('ab'), hashString('bC'))
  const t = new NameTable(['ab'])
  const b = t.idOfString('bC')
  const c = t.idOfString('zz')
  assert.equal(t.lookupString('ab'), 0)
  assert.equal(t.lookupString('bC'), b)
  for (let i = 0; i < KEEP_INTERNED; i++) t.idOfString(`n${i}`)
  t.reset()
  assert.equal(t.lookupString('ab'), 0)
  assert.equal(t.lookupString('bC'), -1)
  assert.equal(t.lookupString('zz'), -1)
  assert.equal(t.idOfString('zz'), c - 1)
})

test('a table that shrinks after a flood still grows (a known count whose quadruple is no power of two)', () => {
  const known = Array.from({ length: 600 }, (_, i) => `k${i}`)
  const t = new NameTable(known)
  for (let round = 0; round < 3; round++) {
    const names = Array.from({ length: 9000 }, (_, i) => `n${round}-${i}`)
    names.forEach((n, i) => assert.equal(t.idOfString(n), known.length + i))
    t.reset()
  }
})
