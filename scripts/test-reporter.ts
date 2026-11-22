// A node:test reporter that records, per test file, how many tests ran and
// which were skipped (with their reasons) or marked todo, as JSON lines.
// scripts/test.ts runs it beside the usual reporter and enforces
// docs/TESTING.md, "Principles" 5 on its output.
import type { TestEvent } from 'node:test/reporters'

export interface FileReport {
  file: string
  /** Tests (not suites) that ran: passed or failed. */
  ran: number
  /** Skip reasons (`true` when none was given), one per skipped test. */
  skips: (string | true)[]
  todos: number
}

export default async function* reporter(source: AsyncIterable<TestEvent>): AsyncGenerator<string> {
  const files = new Map<string, FileReport>()
  for await (const event of source) {
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue
    const { file, details, skip, todo } = event.data as typeof event.data & { skip?: string | boolean; todo?: string | boolean }
    if (!file || details.type === 'suite') continue
    let r = files.get(file)
    if (!r) files.set(file, (r = { file, ran: 0, skips: [], todos: 0 }))
    if (skip !== undefined && skip !== false) r.skips.push(skip === true || skip === '' ? true : skip)
    else if (todo !== undefined && todo !== false) r.todos++
    else r.ran++
  }
  for (const r of files.values()) yield `${JSON.stringify(r)}\n`
}
