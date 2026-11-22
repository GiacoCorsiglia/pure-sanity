// The parser interface is wired to the product (docs/TESTING.md, "Keeping
// the seam honest", Wiring), and contract tests are black box ("Principles"
// 1 and 5).
import assert from 'node:assert/strict'
import { globSync, readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { test } from 'node:test'
import { importsOf, reachable } from '../support/imports.ts'
import { repoRoot } from '../support/suites.ts'

const rel = (f: string): string => relative(repoRoot, f)
const index = reachable(resolve(repoRoot, 'src/index.ts'))
const parser = reachable(resolve(repoRoot, 'src/parser.ts'))
const isObserve = (f: string): boolean => f.endsWith('.observe.ts')
// Declarations only: no runtime code to wire.
const isInterface = (f: string): boolean => rel(f).startsWith('src/interfaces/')

// Proof-of-concept bugs (docs/REWRITE.md): modules the proof of concept's
// observers reach that the product doesn't: a re-export barrel (the same
// parser, imported by another path), the arena dump, and the object tree it
// writes for debugging. Not a second parser, but outside the rule. Must be
// empty when the rewrite lands.
const PROOF_OF_CONCEPT = new Set(['src/implementation/css/index.ts', 'src/implementation/tree/dump.ts', 'src/implementation/dom.ts'])
const wired = (f: string): boolean => index.has(f) || isInterface(f) || PROOF_OF_CONCEPT.has(rel(f))

test('the proof-of-concept exemptions are still needed', () => {
  for (const f of PROOF_OF_CONCEPT) assert.ok(parser.has(resolve(repoRoot, f)) && !index.has(resolve(repoRoot, f)), `${f} no longer needs its exemption`)
})

test('every module the parser entry reaches, the package entry reaches too (*.observe.ts aside)', () => {
  const extra = [...parser.keys()].filter((f) => !wired(f) && !isObserve(f) && rel(f) !== 'src/parser.ts')
  assert.deepEqual(extra.map(rel), [])
})

test('*.observe.ts modules are imported only by src/parser.ts, and import only what the package entry reaches', () => {
  const all = globSync('src/**/*.ts', { cwd: repoRoot }).map((f) => resolve(repoRoot, f))
  for (const f of all) {
    for (const imported of importsOf(f).local.filter(isObserve)) {
      assert.equal(rel(f), 'src/parser.ts', `${rel(f)} imports ${rel(imported)}`)
    }
  }
  for (const [f, imports] of parser) {
    if (!isObserve(f)) continue
    for (const imported of imports.local) {
      assert.ok(wired(imported), `${rel(f)} imports ${rel(imported)}, which src/index.ts doesn't reach`)
    }
  }
})

test('neither entry reaches a package dependency or a dynamic import()', () => {
  for (const [f, imports] of [...index, ...parser]) {
    assert.deepEqual(imports.bare.filter((s) => !s.startsWith('node:')), [], `${rel(f)} imports a package`)
    assert.equal(imports.dynamic, false, `${rel(f)} uses import()`)
  }
  for (const f of globSync('src/**/*.ts', { cwd: repoRoot })) {
    assert.equal(importsOf(resolve(repoRoot, f)).dynamic, false, `${f} uses import()`)
  }
})

// Contract code: the contract tests, oracles, scripts and contract benchmarks
// (docs/BENCHMARKING.md, "Principles" 1; the implementation benchmarks live
// in src/implementation/ and are exempt).
const contractFiles = ['test/**/*.ts', 'oracles/**/*.ts', 'scripts/**/*.ts', 'bench/**/*.ts'].flatMap((p) => globSync(p, { cwd: repoRoot }))
// Static imports and re-exports (types too), side-effect imports, and dynamic imports of a literal.
const SPECIFIER = /(?:^|[\s;])(?:import|export)\s(?:[^'"`;]*?\sfrom\s*)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g

test('contract code imports src/ only through src/index.ts and src/parser.ts, types and dynamic imports included', () => {
  assert.ok(contractFiles.some((f) => f.startsWith('bench/')), 'bench files exist to check')
  const allowed = new Set(['src/index.ts', 'src/parser.ts'])
  for (const f of contractFiles) {
    for (const m of readFileSync(resolve(repoRoot, f), 'utf8').matchAll(SPECIFIER)) {
      const spec = m[1] ?? m[2]!
      if (!spec.startsWith('.')) continue
      const r = rel(resolve(repoRoot, dirname(f), spec))
      if (r.startsWith('src/')) assert.ok(allowed.has(r), `${f} imports ${r}`)
    }
  }
})

test('no contract test uses .only, .skip or .todo', () => {
  for (const f of contractFiles.filter((f) => f.startsWith('test/') || f.startsWith('oracles/'))) {
    const source = readFileSync(resolve(repoRoot, f), 'utf8')
    const m = /\b(test|it|describe|suite)\.(only|skip|todo)\b|\{\s*(only|todo)\s*:/.exec(source)
    assert.equal(m, null, `${f}: ${m?.[0]}`)
  }
})

test('the internal tag appears once in the public interface, on the export the build strips', () => {
  // tsdown strips every declaration whose doc comment holds it (src/interfaces/public.ts).
  const hits = globSync('src/interfaces/*.ts', { cwd: repoRoot }).flatMap((f) =>
    [...readFileSync(resolve(repoRoot, f), 'utf8').matchAll(/@internal\b/g)].map(() => f),
  )
  assert.deepEqual(hits, ['src/interfaces/public.ts'])
})
