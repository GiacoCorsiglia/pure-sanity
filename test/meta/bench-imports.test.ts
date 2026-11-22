// The contract benchmarks reach the code only through the locked entries
// (docs/BENCHMARKING.md, "Principles" 1): every module under bench/, and the
// bench scripts, import from src/ only src/index.ts and src/parser.ts. The
// implementation benchmarks (src/implementation/**/*.bench.ts) are exempt.
// TODO: fold this into test/meta/wiring.test.ts's file list when it lands.
import assert from 'node:assert/strict'
import { globSync, readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const FILES = [...globSync('bench/**/*.ts', { cwd: ROOT }), ...globSync('scripts/{bench,fetch-documents}*.ts', { cwd: ROOT })].sort()
const ALLOWED = new Set(['src/index.ts', 'src/parser.ts'])
// Static imports and re-exports (types too), side-effect imports, and dynamic imports of a literal.
const SPECIFIER = /(?:^|[\s;])(?:import|export)\s(?:[^'"`;]*?\sfrom\s*)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g

test('bench files exist to check', () => {
  assert.ok(FILES.length >= 10, `only ${FILES.length} bench files found`)
})

for (const file of FILES) {
  test(`${file} imports from src/ only src/index.ts and src/parser.ts`, () => {
    const source = readFileSync(resolve(ROOT, file), 'utf8')
    const bad: string[] = []
    for (const m of source.matchAll(SPECIFIER)) {
      const spec = m[1] ?? m[2]!
      if (!spec.startsWith('.')) continue
      const target = relative(ROOT, resolve(ROOT, dirname(file), spec)).replace(/\\/g, '/')
      if (target.startsWith('src/') && !ALLOWED.has(target)) bad.push(spec)
    }
    assert.deepEqual(bad, [])
  })
}
