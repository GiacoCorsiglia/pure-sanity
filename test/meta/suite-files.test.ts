// Every file under a suite's used paths is run or skipped with a reason, and
// every rule in test/support/suite-files.ts still matches a file
// (docs/TESTING.md, "Pinning and fetching").
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { RULES, ruleFor } from '../support/suite-files.ts'
import { readManifest, SuiteFiles, type SuiteName } from '../support/suites.ts'

const used = new Set<(typeof RULES)[number]>()

for (const name of Object.keys(readManifest()) as SuiteName[]) {
  test(`${name}: every file is run or skipped`, () => {
    const suite = new SuiteFiles(name)
    const unclaimed: string[] = []
    for (const file of suite.files()) {
      const rule = ruleFor(name, file)
      if (rule) used.add(rule)
      else unclaimed.push(file)
    }
    assert.deepEqual(unclaimed, [], 'files no rule in test/support/suite-files.ts covers')
  })
  test(`${name}: every counted file exists`, () => {
    const suite = new SuiteFiles(name)
    const files = new Set(suite.files())
    assert.deepEqual(
      Object.keys(suite.suite.cases).filter((f) => !files.has(f)),
      [],
    )
  })
}

test('every rule matches a file', () => {
  for (const rule of RULES) {
    assert.ok(rule.runner !== undefined || (rule.skip !== undefined && rule.skip.length > 0), `${rule.pattern}: a rule runs or skips with a reason`)
  }
  assert.deepEqual(
    RULES.filter((r) => !used.has(r)).map((r) => `${r.suite} ${r.pattern}`),
    [],
    'rules that match nothing',
  )
})
