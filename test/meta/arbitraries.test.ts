// The config generator filters by the implementation's own validity check
// (test/support/arbitraries.ts), so an implementation that wrongly rejects
// valid configs would quietly shrink what the properties see. The share it
// rejects is pinned, on a fixed sample, to the band measured on the proof
// of concept (28%).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fc from 'fast-check'
import { Sanitizer } from '../../src/index.ts'
import { configCandidates } from '../support/arbitraries.ts'

test('the config generator: the constructor rejects 20–35% of candidates', () => {
  const sample = fc.sample(configCandidates, { numRuns: 2000, seed: 1 })
  let rejected = 0
  for (const c of sample) {
    try {
      new Sanitizer(c)
    } catch {
      rejected++
    }
  }
  const share = rejected / sample.length
  assert.ok(share >= 0.2 && share <= 0.35, `the constructor rejected ${rejected} of ${sample.length} generated configs`)
})
