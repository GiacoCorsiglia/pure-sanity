// Every SPEC.md heading is named by a spec test's top-level describe
// (docs/TESTING.md, "Spec tests"), by its path: `'Extensions > $urls: a URL
// policy'` (backticks dropped, the document title left out).
import assert from 'node:assert/strict'
import { globSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { repoRoot } from '../support/suites.ts'

// Headings with nothing to test, each with why.
const NOTHING_TO_TEST = new Map<string, string>([
  ['Ecosystem compatibility (informative)', 'informative'],
  ['Deviations from the specs > Known test differences', 'the baselines and their meta tests check it'],
  ['Deviations from the specs > Output stability', 'a release-to-release rule: TESTING.md "Not covered yet"'],
])

export function specHeadings(): string[] {
  const out: string[] = []
  const path: string[] = []
  let fence = false
  for (const line of readFileSync(join(repoRoot, 'docs/SPEC.md'), 'utf8').split('\n')) {
    if (line.startsWith('```')) fence = !fence
    const m = !fence && /^(#{2,6}) (.*)$/.exec(line)
    if (!m) continue
    const depth = m[1]!.length - 2
    path.length = depth
    path.push(m[2]!.replace(/`/g, '').trim())
    out.push(path.join(' > '))
  }
  return out
}

function describedNames(): Set<string> {
  const names = new Set<string>()
  for (const f of globSync('test/spec/**/*.test.ts', { cwd: repoRoot })) {
    const source = readFileSync(join(repoRoot, f), 'utf8')
    for (const m of source.matchAll(/^describe\((['"`])((?:\\.|(?!\1).)*)\1/gm)) names.add(m[2]!.replace(/\\(.)/g, '$1'))
  }
  return names
}

test('every SPEC heading has a spec test', () => {
  const names = describedNames()
  const missing = specHeadings().filter((h) => !names.has(h) && !NOTHING_TO_TEST.has(h))
  assert.deepEqual(missing, [])
})

test('every top-level spec describe names a SPEC heading', () => {
  const headings = new Set(specHeadings())
  assert.deepEqual(
    [...describedNames()].filter((n) => !headings.has(n)),
    [],
  )
})

test('the nothing-to-test list names headings that exist', () => {
  const headings = new Set(specHeadings())
  for (const h of NOTHING_TO_TEST.keys()) assert.ok(headings.has(h), h)
})
