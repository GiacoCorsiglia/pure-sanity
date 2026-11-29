// SPEC "Appendix: event handler attributes". The lists are read from SPEC
// itself, so the test follows any edit to them.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe } from 'node:test'
import { Sanitizer, sanitize, sanitizeUnsafe } from '../../src/index.ts'
import { assertFormatting, assertTypeError, specTest, got } from '../support/spec.ts'

const test = specTest(import.meta.url)

const appendix = readFileSync(new URL('../../docs/SPEC.md', import.meta.url), 'utf8').split('\n## Appendix: event handler attributes')[1]!
const [ours, rest] = appendix.split("\nOther engines' handlers")
const [others, nonHandlers] = rest!.split('\nNot event handlers')
const names = (text: string): string[] => [...text.matchAll(/`(on[a-z]+)`/g)].map((m) => m[1]!)
const HANDLERS = names(ours!)
const OTHER_ENGINES = names(others!)
const NON_HANDLERS = names(nonHandlers!)

describe('Appendix: event handler attributes', () => {
  test('the lists parse', () => {
    assert.ok(HANDLERS.length > 100, String(HANDLERS.length))
    assert.ok(OTHER_ENGINES.length > 10, String(OTHER_ENGINES.length))
    assert.deepEqual(NON_HANDLERS, ['one'])
    assert.equal(new Set([...HANDLERS, ...OTHER_ENGINES, ...NON_HANDLERS]).size, HANDLERS.length + OTHER_ENGINES.length + 1)
  })

  test('remove unsafe removes every listed handler, from the allow lists too', () => {
    for (const name of HANDLERS) {
      assertFormatting(sanitize(`<b ${name}="x">y</b>`, { sanitizer: { attributes: [name] } }), '<b>y</b>', name)
      const s = new Sanitizer({ attributes: [name, 'title'] })
      s.removeUnsafe()
      assert.deepEqual(
        got(s).attributes?.map((a) => a.name),
        ['title'],
        name,
      )
    }
  })

  test("other engines' handlers are dropped by sanitize's on* rule", () => {
    for (const name of OTHER_ENGINES) {
      assertFormatting(sanitize(`<b ${name}="x">y</b>`, { sanitizer: { attributes: [name] } }), '<b>y</b>', name)
      assertFormatting(sanitizeUnsafe(`<b ${name}="x">y</b>`, { sanitizer: { $safeOnAttributes: [] } }), '<b>y</b>', name)
    }
  })

  test('$safeOnAttributes rejects every listed handler, and any onwebkit* or onmoz* name', () => {
    for (const name of [...HANDLERS, ...OTHER_ENGINES, 'onwebkitfoo', 'onmozfoo', 'OnMozBar']) {
      assertTypeError(() => new Sanitizer({ $safeOnAttributes: [name] }), name)
    }
    assert.ok(new Sanitizer({ $safeOnAttributes: ['onboarding'] }))
  })

  test('the non-handlers are kept by the on* rule, as if $safeOnAttributes named them', () => {
    for (const name of NON_HANDLERS) {
      assertFormatting(sanitize(`<b ${name}="x">y</b>`, { sanitizer: { attributes: [name] } }), `<b ${name}="x">y</b>`, name)
    }
  })
})
