// The head-vs-base speed report (docs/BENCHMARKING.md, "CI", `bench-diff`).
// Checks the base out beside head (a git worktree under .cache/), imports
// both src/index.ts, and runs head's speed cases on both in one process,
// interleaved, so both see the same machine in the same minute. Prints (and
// appends to $GITHUB_STEP_SUMMARY) a table of every case whose median
// changed by more than the threshold. Never fails on a slowdown.
//
//   node bench/diff.ts [--base <ref>] [--repeats <n>] [--only <text>] [--threshold 0.05]
//
// With --repeats 5 and --base poc it is also the M6 comparison
// (docs/REWRITE.md): a case is slower when its median is more than 5%
// slower in at least 4 of the 5 repeats.

import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { parseArgs } from 'node:util'
import * as head from '../src/index.ts'
import { fetchDocuments, loadDocuments } from '../scripts/fetch-documents.ts'
import { callsFor, SAMPLES, timePerCall } from './calibration.ts'
import { speedCases, type PublicApi } from './cases.ts'
import { flatten, ROOT, table, writeResults } from './support.ts'

// Lets `--json` be given with or without a path.
const argv = process.argv.slice(2)
const j = argv.indexOf('--json')
if (j >= 0 && (j === argv.length - 1 || argv[j + 1]!.startsWith('--'))) argv.splice(j + 1, 0, '')
const { values: opts } = parseArgs({
  args: argv,
  options: {
    base: { type: 'string', default: process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : 'main' },
    repeats: { type: 'string', default: '1' },
    only: { type: 'string' },
    threshold: { type: 'string', default: '0.05' },
    json: { type: 'string' },
  },
  strict: true,
})
const repeats = Number(opts.repeats)
const threshold = Number(opts.threshold)

const git = (...args: string[]) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim()
const sha = git('rev-parse', '--verify', `${opts.base}^{commit}`)
const dir = `${ROOT}.cache/bench-diff/${sha}`
// A fresh checkout each run, removed on exit so no worktree stays registered.
if (existsSync(dir)) git('worktree', 'remove', '--force', dir)
mkdirSync(`${ROOT}.cache/bench-diff`, { recursive: true })
git('worktree', 'add', '--detach', '--force', dir, sha)
process.on('exit', () => git('worktree', 'remove', '--force', dir))
const base = (await import(`${dir}/src/index.ts`)) as PublicApi

await fetchDocuments()
const documents = loadDocuments()
const baseCases = new Map(speedCases(base, documents).map((c) => [c.key, c]))
const cases = speedCases(head, documents).filter((c) => (!opts.only || c.key.includes(opts.only)) && baseCases.has(c.key))

/** Median over interleaved samples of head time ÷ base time. */
function ratio(h: () => unknown, b: () => unknown): number {
  for (let i = 0; i < 20; i++) h(), b()
  const nh = callsFor(h)
  const nb = callsFor(b)
  const rs: number[] = []
  for (let s = 0; s < SAMPLES; s++) rs.push(timePerCall(h, nh) / timePerCall(b, nb))
  rs.sort((x, y) => x - y)
  return rs[SAMPLES >> 1]!
}

console.log(`# Speed, head ${git('rev-parse', '--short', 'HEAD')} vs base ${opts.base} (${sha.slice(0, 8)}): head time ÷ base time\n`)
const results: Record<string, number[]> = {}
for (let r = 0; r < repeats; r++)
  for (const c of cases) {
    const input = flatten(c.input)
    const b = baseCases.get(c.key)!
    const x = ratio(() => c.fn(input), () => b.fn(input))
    ;(results[c.key] ??= []).push(x)
    console.log(`${c.key.padEnd(72)} ${x.toFixed(3)}${repeats > 1 ? ` (repeat ${r + 1})` : ''}`)
  }
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1]!
const changed = Object.entries(results).filter(([, xs]) => Math.abs(median(xs) - 1) > threshold)
const slowerIn = (xs: number[]) => xs.filter((x) => x > 1 + threshold).length
const summary = [
  `### Speed: head vs ${opts.base}`,
  '',
  `${cases.length} speed cases, ${repeats} repeat(s), interleaved on one machine. Cases that changed by more than ${threshold * 100}%:`,
  '',
  changed.length === 0
    ? '(none)'
    : table(['case', 'head ÷ base', ...(repeats > 1 ? [`repeats > ${threshold * 100}% slower`] : [])], changed.map(([k, xs]) => [k, median(xs).toFixed(3), ...(repeats > 1 ? [`${slowerIn(xs)} of ${xs.length}`] : [])])),
  '',
].join('\n')
console.log(`\n${summary}`)
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`)
writeResults(opts.json, 'diff', { base: opts.base, sha, repeats, threshold, results })
