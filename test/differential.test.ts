// Differential property tests against parse5, entirely in Node. Cheap enough
// to run thousands of cases on every PR. Real browsers are the final arbiter
// (see fuzz/browser-oracle.ts); parse5 is just a fast first filter.

import fc from 'fast-check'
import { describe, expect, test } from 'vitest'
import { NotImplementedError, parseFragment } from '../src/parser-entry.ts'
import { parse5ComparableInput } from './support/parse5-input.ts'
import { referenceParseFragment } from './support/reference.ts'
import { ours, reference } from './support/run-tree.ts'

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

const input = parse5ComparableInput

describe.skipIf(!parserReady)('differential vs parse5 (fragment in <div>)', () => {
  for (const scripting of [true, false]) {
    test(`same tree, scripting ${scripting ? 'on' : 'off'}`, () => {
      fc.assert(
        fc.property(input, (html) => {
          expect(ours.fragment(html, 'div', scripting)).toBe(reference.fragment(html, 'div', scripting))
        }),
        { numRuns: NUM_RUNS },
      )
    }, Math.max(5000, NUM_RUNS / 5))
  }
})

describe('generator sanity', () => {
  test('produces varied, parseable input', () => {
    const samples = fc.sample(input, 500)
    expect(new Set(samples).size).toBeGreaterThan(400)
    for (const s of samples) referenceParseFragment(s)
  })
})
