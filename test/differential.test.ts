// Differential property tests against parse5, entirely in Node. Cheap enough
// to run thousands of cases on every PR. Real browsers are the final arbiter
// (see fuzz/browser-oracle.ts); parse5 is just a fast first filter.

import fc from 'fast-check'
import { describe, expect, test } from 'vitest'
import { NotImplementedError, dumpTree, parseFragment } from '../src/index.ts'
import { loadSuite } from './support/dat.ts'
import { seededHtmlArbitrary } from './support/html-arbitrary.ts'
import { referenceParseFragment } from './support/reference.ts'

const NUM_RUNS = Number(process.env.FC_RUNS ?? 2000)

const parserReady = (() => {
  try {
    parseFragment('')
    return true
  } catch (e) {
    if (e instanceof NotImplementedError) return false
    throw e
  }
})()

// Areas where parse5 8.0.1 is known to lag the current spec (see
// test/baseline/parse5.tree-construction.json). Inputs touching them are
// left to the browser oracle.
const PARSE5_BLIND_SPOTS = /<\?|<(?:select|option|optgroup|selectedcontent|menuitem|search)\b|CDATA/i

const seeds = loadSuite('tree-construction')
  .filter((c) => c.fields['document-fragment'] === undefined)
  .map((c) => c.fields.data ?? '')

const input = seededHtmlArbitrary(seeds).filter((s) => !PARSE5_BLIND_SPOTS.test(s))

describe.skipIf(!parserReady)('differential vs parse5 (fragment in <div>)', () => {
  for (const scripting of [true, false]) {
    test(`same tree, scripting ${scripting ? 'on' : 'off'}`, () => {
      fc.assert(
        fc.property(input, (html) => {
          expect(dumpTree(parseFragment(html, 'div', { scripting }))).toBe(
            dumpTree(referenceParseFragment(html, 'div', { scripting })),
          )
        }),
        { numRuns: NUM_RUNS },
      )
    })
  }
})

describe('generator sanity', () => {
  test('produces varied, parseable input', () => {
    const samples = fc.sample(input, 500)
    expect(new Set(samples).size).toBeGreaterThan(400)
    for (const s of samples) referenceParseFragment(s)
  })
})
