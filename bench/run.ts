// `pnpm bench`: the gates of docs/BENCHMARKING.md, each in its own process.
//   pnpm bench                                every gate, with a report
//   pnpm bench --check                        exit 1 on a violation (CI)
//   pnpm bench --only <text>                  cases whose name contains the text
//   pnpm bench --gates speed,memory           some gates: speed, complexity, memory, size
//   pnpm bench --check --update-baseline      re-measure and rewrite the references
//   pnpm bench --json [path]                  also write results (default bench/results/)
//   pnpm bench --check --report-only <list>   run these gates (or complexity:<target>) but never fail on them
//
// Fetches the pinned documents first, and builds dist/ for the size and memory gates.

import { spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { fetchDocuments } from '../scripts/fetch-documents.ts'
import { ROOT } from './support.ts'

export const GATES = ['speed', 'complexity', 'memory', 'size'] as const
type Gate = (typeof GATES)[number]

// Lets `--json` be given with or without a path.
const argv = process.argv.slice(2)
const j = argv.indexOf('--json')
if (j >= 0 && (j === argv.length - 1 || argv[j + 1]!.startsWith('--'))) argv.splice(j + 1, 0, '')

const { values } = parseArgs({
  args: argv,
  options: {
    check: { type: 'boolean', default: false },
    only: { type: 'string' },
    gates: { type: 'string' },
    'update-baseline': { type: 'boolean', default: false },
    json: { type: 'string' },
    'report-only': { type: 'string' },
  },
  strict: true,
})

const gates = (values.gates?.split(',') ?? [...GATES]) as Gate[]
for (const g of gates) if (!GATES.includes(g)) throw new Error(`unknown gate ${g}; use ${GATES.join(',')}`)
const forward = [
  ...(values.check ? ['--check'] : []),
  ...(values.only === undefined ? [] : ['--only', values.only]),
  ...(values['update-baseline'] ? ['--update-baseline'] : []),
  ...(values.json === undefined ? [] : ['--json', values.json]),
  ...(values['report-only'] === undefined ? [] : ['--report-only', values['report-only']]),
]

const reportOnly = values['report-only']?.split(',') ?? []

await fetchDocuments()
if (gates.includes('size') || gates.includes('memory')) {
  const b = spawnSync('pnpm', ['run', '--silent', 'build'], { cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32' })
  if (b.status !== 0) process.exit(b.status ?? 1)
}

const failed: Gate[] = []
for (const gate of gates) {
  console.log(`\n${'='.repeat(78)}\n`)
  // Speed and complexity run with --expose-gc and no other V8 flags; the
  // memory gate sets its own per measurement.
  const r = spawnSync(process.execPath, ['--expose-gc', `bench/${gate}.ts`, ...forward], { cwd: ROOT, stdio: 'inherit' })
  // A report-only gate never fails the run, even when its process crashes (a stub that throws at import).
  if (r.status !== 0 && reportOnly.includes(gate)) console.log(`\n${gate}: exited with ${r.status ?? r.signal} (report-only)`)
  else if (r.status !== 0) failed.push(gate)
}
console.log(`\n${failed.length ? `Failed: ${failed.join(', ')}` : `Gates run: ${gates.join(', ')}; none failed.`}`)
process.exitCode = failed.length ? 1 : 0
