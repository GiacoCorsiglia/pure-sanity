// SPEC "Deviations from the specs > 5. Everything else".
import assert from 'node:assert/strict'
import { describe } from 'node:test'
import { Sanitizer, sanitize, sanitizeUnsafe } from '../../src/index.ts'
import { assertFormatting, assertTypeError, specTest, got } from '../support/spec.ts'

const test = specTest(import.meta.url)
const SVG = 'http://www.w3.org/2000/svg'

describe('Deviations from the specs > 5. Everything else', () => {
  test('html must be a string: anything else throws TypeError, never converted', () => {
    for (const v of [42, null, undefined, {}, { toString: () => '<b>x</b>' }, ['x'], true, Symbol('x')]) {
      assertTypeError(() => sanitize(v as unknown as string), String(typeof v))
      assertTypeError(() => sanitizeUnsafe(v as unknown as string), String(typeof v))
    }
    assertTypeError(() => sanitize(new String('x') as unknown as string))
  })

  test('config entries are compared by name and namespace, not by their attribute lists', () => {
    // Duplicates by name and namespace, whatever their attribute lists.
    assertTypeError(
      () =>
        new Sanitizer({
          elements: [
            { name: 'a', attributes: ['title'] },
            { name: 'a', attributes: ['href'] },
          ],
        }),
    )
    assertTypeError(() => new Sanitizer({ elements: ['a', { name: 'a', attributes: ['title'] }] }))
    // The same name in another namespace is another entry.
    assert.equal(new Sanitizer({ elements: ['a', { name: 'a', namespace: SVG }] }).get().elements?.length, 2)
    // Removal and contains find an entry with attribute lists by name.
    const s = new Sanitizer({ elements: [{ name: 'a', attributes: ['title'] }, 'b'] })
    assert.equal(s.removeElement('a'), true)
    assert.deepEqual(
      got(s).elements?.map((e) => e.name),
      ['b'],
    )
    // Allowing an element already listed with other attributes replaces its entry.
    const t = new Sanitizer({ elements: [{ name: 'a', attributes: ['title'] }] })
    t.allowElement({ name: 'a', attributes: ['href'] })
    assert.deepEqual(
      got(t).elements?.map((e) => [e.name, e.attributes?.map((a) => a.name)]),
      [['a', ['href']]],
    )
  })

  test('customizable <select>: <selectedcontent> is written empty', () => {
    const html = '<select><button><selectedcontent>z</selectedcontent></button><option selected>x</option></select>'
    assertFormatting(sanitizeUnsafe(html), '<select><button><selectedcontent></selectedcontent></button><option selected="">x</option></select>')
  })
})
