// Baselines (docs/TESTING.md, "Baselines"): test/baselines/<name>.json lists
// each case expected to fail, with its category and its actual output. A
// listed case must still produce exactly that output (so it can't drift, and
// it fails once it passes); an unlisted case must pass; an entry whose case
// no longer exists fails.
//
// `node scripts/baseline.ts` (PURE_SANITY_BASELINE=write) rewrites the files
// from the current results, keeping existing categories and giving new
// entries the category `unclassified`, which the meta tests reject.
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { after } from 'node:test'
import { join } from 'node:path'
import { repoRoot } from './suites.ts'

export interface BaselineEntry {
  category: string
  /** Why this case falls in the category, where the category alone doesn't say. */
  reason?: string
  /** Our actual result: an output string, a dump, or JSON. */
  output: string
}
export interface BaselineFile {
  /** Node's major version when the file was written (`$urls` results depend on its URL parser). */
  node?: string
  cases: Record<string, BaselineEntry>
}

export const WRITE = process.env.PURE_SANITY_BASELINE === 'write'
export const baselinesDir = join(repoRoot, 'test/baselines')

export function readBaseline(name: string): BaselineFile {
  const path = join(baselinesDir, `${name}.json`)
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as BaselineFile) : { cases: {} }
}

/** One baseline file, checked case by case by one test file. */
export class Baseline {
  readonly name: string
  private readonly file: BaselineFile
  private readonly seen = new Set<string>()
  private readonly failing: Record<string, BaselineEntry> = {}

  constructor(name: string, options: { nodeSensitive?: boolean } = {}) {
    this.name = name
    this.file = readBaseline(name)
    after(() => this.finish(options.nodeSensitive ?? false))
  }

  /**
   * Checks one case. `actual` and `expected` are compared as strings; a
   * mismatch is a failure unless the case is listed with exactly this output.
   */
  check(id: string, actual: string, expected: string, message?: string): void {
    if (this.seen.has(id)) throw new Error(`${this.name}: duplicate case id ${id}`)
    this.seen.add(id)
    const entry = this.file.cases[id]
    const passed = actual === expected
    if (!passed) this.failing[id] = { category: entry?.category ?? 'unclassified', ...(entry?.reason ? { reason: entry.reason } : {}), output: actual }
    if (WRITE) return
    if (entry) {
      assert.ok(!passed, `${id} is baselined (${entry.category}) but now passes: remove its entry`)
      assert.equal(actual, entry.output, `${id} is baselined (${entry.category}) but its output changed`)
    } else {
      assert.equal(actual, expected, message ?? id)
    }
  }

  /** Records a case that throws, for runners whose results are errors. */
  checkThrows(id: string, run: () => string, expected: string): void {
    let actual: string
    try {
      actual = run()
    } catch (e) {
      actual = `threw ${(e as Error)?.name}: ${(e as Error)?.message}`
    }
    this.check(id, actual, expected)
  }

  private finish(nodeSensitive: boolean): void {
    const stale = Object.keys(this.file.cases).filter((id) => !this.seen.has(id))
    if (WRITE) {
      const cases: Record<string, BaselineEntry> = {}
      for (const id of Object.keys(this.failing).sort()) cases[id] = this.failing[id]!
      const path = join(baselinesDir, `${this.name}.json`)
      // Nothing fails: no file.
      if (Object.keys(cases).length === 0) return rmSync(path, { force: true })
      const out: BaselineFile = nodeSensitive ? { node: process.versions.node.split('.')[0]!, cases } : { cases }
      writeFileSync(join(baselinesDir, `${this.name}.json`), `${JSON.stringify(out, null, 2)}\n`)
      return
    }
    if (stale.length > 0) {
      throw new Error(`${this.name}: baselined cases that no longer exist: ${stale.slice(0, 10).join(', ')}`)
    }
    if (nodeSensitive && this.file.node && this.file.node !== process.versions.node.split('.')[0]) {
      console.warn(`${this.name}: baseline written with Node ${this.file.node}, running ${process.versions.node}`)
    }
  }
}
