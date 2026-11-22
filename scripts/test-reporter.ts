// A node:test reporter that records, per test file, how many tests ran,
// which were skipped (with their reasons) or marked todo, and each test's
// outcome by its full name, as JSON lines. scripts/test.ts runs it beside
// the usual reporter and enforces docs/TESTING.md, "Principles" 5 on its
// output, and the gating list during the rewrite ("During the rewrite").
import type { TestEvent } from 'node:test/reporters'

export interface FileReport {
  file: string
  /** Tests (not suites) that ran: passed or failed. */
  ran: number
  /** Skip reasons (`true` when none was given), one per skipped test. */
  skips: (string | true)[]
  todos: number
  /** Every test and suite that ran, by its names from the outermost, joined by ' > ', and whether it passed. */
  results: { name: string; ok: boolean }[]
  /** The file failed outside any test (it threw at import, say). */
  fileFailed: boolean
}

export default async function* reporter(source: AsyncIterable<TestEvent>): AsyncGenerator<string> {
  const files = new Map<string, FileReport>()
  // Per file, the names of the tests now running at each nesting level (files run in parallel, so their events interleave).
  const paths = new Map<string, string[]>()
  const get = (file: string): FileReport => {
    let r = files.get(file)
    if (!r) files.set(file, (r = { file, ran: 0, skips: [], todos: 0, results: [], fileFailed: false }))
    return r
  }
  for await (const event of source) {
    if (event.type === 'test:start') {
      const { file, name, nesting } = event.data
      if (!file) continue
      const p = paths.get(file) ?? []
      p.length = nesting
      p.push(name)
      paths.set(file, p)
      continue
    }
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue
    const { file, name, nesting, details, skip, todo } = event.data as typeof event.data & { skip?: string | boolean; todo?: string | boolean }
    if (!file) continue
    const r = get(file)
    // A failure reported for the file itself (an error at import): its name is the file's path, at nesting 0, with no start event.
    const p = paths.get(file) ?? []
    const full = p[nesting] === name ? [...p.slice(0, nesting), name] : [name]
    if (event.type === 'test:fail' && nesting === 0 && p[0] !== name) r.fileFailed = true
    const skipped = skip !== undefined && skip !== false
    if (!skipped) r.results.push({ name: full.join(' > '), ok: event.type === 'test:pass' })
    if (details.type === 'suite') continue
    if (skipped) r.skips.push(skip === true || skip === '' ? true : skip)
    else if (todo !== undefined && todo !== false) r.todos++
    else r.ran++
  }
  for (const r of files.values()) yield `${JSON.stringify(r)}\n`
}
