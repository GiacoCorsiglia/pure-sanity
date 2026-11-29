// `pnpm bench:compare`: the library comparison (docs/BENCHMARKING.md,
// "Comparisons"). Report only, never gated. Each row is measured on the
// corpus in its own process, for throughput and for each memory
// measurement, at each library's default and at a shared rich-text policy.
//   pnpm bench:compare [--only <row>] [--budget-ms 700] [--json [path]] [--no-memory]

import { parseArgs } from 'node:util'
import { fetchDocuments, loadDocuments } from '../scripts/fetch-documents.ts'
import { CORPUS, LARGE } from './corpus.ts'
import { ROWS, type ComparisonConfig, type Row } from './libraries.ts'
import { allocation, leak, probe, retained } from './memory.ts'
import type { Subject, ThroughputResult } from './memory-probe.ts'
import { bytes, ms, table, writeResults } from './support.ts'

const argv = process.argv.slice(2)
const j = argv.indexOf('--json')
if (j >= 0 && (j === argv.length - 1 || argv[j + 1]!.startsWith('--'))) argv.splice(j + 1, 0, '')
const { values: opts } = parseArgs({
  args: argv,
  options: {
    only: { type: 'string' },
    'budget-ms': { type: 'string', default: '700' },
    'max-iters': { type: 'string', default: '2000' },
    'no-memory': { type: 'boolean', default: false },
    json: { type: 'string' },
  },
  strict: true,
})

await fetchDocuments()
const cases = [...CORPUS, ...loadDocuments()]
const rows = ROWS.filter((r) => !opts.only || r.name.includes(opts.only))
const ours = 'pure-sanity'
const report: Record<string, unknown> = { rows: rows.map((r) => ({ name: r.name, label: r.label, sharedNote: r.sharedNote })) }

const fits = (row: Row, length: number) => row.maxInput === undefined || length <= row.maxInput
const subject = (row: Row, config: ComparisonConfig): Subject => ({ kind: 'library', row: row.name, config })

for (const config of ['shared', 'default'] as const) {
  console.log(
    `\n# ${config === 'shared' ? 'Shared rich-text policy (the headline comparison)' : "Each library's default (not like for like: the allowlists differ)"}\n`,
  )
  const speed: Record<string, Record<string, ThroughputResult | string>> = {}
  for (const row of rows) {
    const names = cases.filter((c) => fits(row, c.html.length)).map((c) => c.name)
    const r = await probe<ThroughputResult>(
      { kind: 'throughput', subject: subject(row, config), cases: names, budgetMs: Number(opts['budget-ms']), maxIters: Number(opts['max-iters']) },
      600_000,
    )
    speed[row.name] = Object.fromEntries(
      cases.map((c) => {
        const ok = r.results.find((x) => x.case === c.name)
        return [c.name, ok ?? (names.includes(c.name) ? r.errors.map((e) => e.message).join('; ') || 'no result' : 'skipped (input too large)')]
      }),
    )
  }
  console.log(
    table(
      ['row', ...cases.map((c) => `${c.name} (${bytes(c.html.length)})`)],
      rows.map((row) => [
        row.name,
        ...cases.map((c) => {
          const r = speed[row.name]![c.name]!
          return typeof r === 'string' ? r : `${ms(r.msPerCall)} · ${(r.inputLength / 1e3 / r.msPerCall).toFixed(1)} MB/s`
        }),
      ]),
    ),
  )
  const mine = speed[ours]
  if (mine && rows.length > 1) {
    console.log(`\nTime per call of ${ours} ÷ each row's (below 1: ${ours} is faster):\n`)
    console.log(
      table(
        ['row', ...cases.map((c) => c.name)],
        rows
          .filter((r) => r.name !== ours)
          .map((row) => [
            row.name,
            ...cases.map((c) => {
              const a = mine[c.name]!
              const b = speed[row.name]![c.name]!
              return typeof a === 'string' || typeof b === 'string' ? '—' : (a.msPerCall / b.msPerCall).toFixed(2)
            }),
          ]),
      ),
    )
  }
  for (const row of rows) console.log(`- ${row.name}: ${row.label}${config === 'shared' && row.sharedNote ? `; ${row.sharedNote}` : ''}`)
  const mem: Record<string, unknown> = {}
  if (!opts['no-memory']) {
    console.log(`\n## Memory (${config})\n`)
    const memRows: string[][] = []
    const large = LARGE.filter((c) => c.kind === 'html')
    for (const row of rows) {
      const s = subject(row, config)
      const alloc = await allocation(
        s,
        cases.filter((c) => fits(row, c.html.length)).map((c) => c.name),
      )
      const growth = await leak([s])
      // 30 s per input: some libraries are super-linear on the adversarial ones.
      const peaks: Record<string, unknown> = {}
      for (const c of large) peaks[c.name] = fits(row, c.make().length) ? await retained(s, c.name, 30_000) : { error: 'skipped (input too large)' }
      mem[row.name] = { alloc, leak: growth, peaks }
      memRows.push([
        row.name,
        alloc.map((a) => ('error' in a ? a.error : bytes(a.bytesPerCall))).join(' / '),
        'error' in growth ? growth.error : `${bytes(((growth.growth - growth.codeGrowth) / growth.calls) * 1000)} per 1k calls`,
        Object.values(peaks)
          .map((p) => {
            const r = p as { error?: string; peak?: number; ms?: number; retained?: number }
            return r.error ?? `${bytes(r.peak)} · ${ms(r.ms!)} · kept ${bytes(Math.max(0, r.retained!))}`
          })
          .join(' / '),
      ])
    }
    console.log(
      table(
        [
          'row',
          `allocated per call (${cases.map((c) => c.name).join(' / ')})`,
          'heap growth',
          `peak · time · retained (${large.map((c) => c.name).join(' / ')})`,
        ],
        memRows,
      ),
    )
  }
  report[config] = { speed, memory: mem }
}

writeResults(opts.json, 'compare', report)
