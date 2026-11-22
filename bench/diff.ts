// The head-vs-base speed report (docs/BENCHMARKING.md, "CI", `bench-diff`).
// Checks the base out beside head (a git worktree under .cache/), imports
// both src/index.ts, and runs head's speed cases on both in one process,
// interleaved, so both see the same machine in the same minute. Prints (and
// appends to $GITHUB_STEP_SUMMARY) a table of every case whose median
// changed by more than the threshold. Never fails on a slowdown.
//
//   node bench/diff.ts [--base <ref>] [--repeats <n>] [--only <text>] [--threshold 0.05]
//
// With more than one repeat, a case is slower when its ratio is more than
// the threshold slower in at least 4 of every 5 repeats (rounded up); with
// --repeats 5 and --base poc that is the M6 comparison (docs/REWRITE.md).
// Each sample times head and base in alternating order (ABBA), so neither
// side always runs on a cache or a frequency step the other left.

import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { parseArgs } from 'node:util'
import * as head from '../src/index.ts'
import { fetchDocuments, loadDocuments } from '../scripts/fetch-documents.ts'
import { fetchPoc } from '../scripts/poc.ts'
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
// `--base poc`: the proof of concept's commit (scripts/poc.ts).
const sha = opts.base === 'poc' ? fetchPoc(ROOT) : git('rev-parse', '--verify', `${opts.base}^{commit}`)
const dir = `${ROOT}.cache/bench-diff/${sha}`
// A fresh checkout each run, removed on exit so no worktree stays registered.
if (existsSync(dir)) git('worktree', 'remove', '--force', dir)
mkdirSync(`${ROOT}.cache/bench-diff`, { recursive: true })
git('worktree', 'add', '--detach', '--force', dir, sha)
process.on('exit', () => git('worktree', 'remove', '--force', dir))
// A signal skips 'exit' handlers unless it exits through them.
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, () => process.exit(130))
const base = (await import(`${dir}/src/index.ts`)) as PublicApi

await fetchDocuments()
const documents = loadDocuments()
const baseCases = new Map(speedCases(base, documents).map((c) => [c.key, c]))
/** Whether `fn` runs on `input`; a case that throws on either side (a stub, a bug) is left out, and listed. */
const runs = (fn: (s: string) => unknown, input: string): string | undefined => {
  try {
    fn(input)
    return undefined
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
}
const skipped: { key: string; why: string }[] = []
const cases = speedCases(head, documents).filter((c) => {
  if ((opts.only && !c.key.includes(opts.only)) || !baseCases.has(c.key)) return false
  const why = runs(c.fn, c.input) ?? runs(baseCases.get(c.key)!.fn, c.input)
  if (why !== undefined) skipped.push({ key: c.key, why })
  return why === undefined
})

/** Median over interleaved samples of head time ÷ base time. */
function ratio(h: () => unknown, b: () => unknown): number {
  // Warm up until both sides have run for 100 ms, so both are optimized before the first sample.
  for (const t0 = performance.now(); performance.now() - t0 < 200; ) h(), b()
  const nh = callsFor(h)
  const nb = callsFor(b)
  const rs: number[] = []
  for (let s = 0; s < SAMPLES; s++) {
    // ABBA: head first on even samples, base first on odd ones.
    if (s % 2 === 0) {
      const th = timePerCall(h, nh)
      rs.push(th / timePerCall(b, nb))
    } else {
      const tb = timePerCall(b, nb)
      rs.push(timePerCall(h, nh) / tb)
    }
  }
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
/** Slower: more than the threshold slower in at least 4 of every 5 repeats (rounded up). */
const needed = Math.ceil((repeats * 4) / 5)
const slower = Object.entries(results).filter(([, xs]) => repeats > 1 && slowerIn(xs) >= needed).map(([k]) => k)
const summary = [
  `### Speed: head vs ${opts.base}`,
  '',
  `${cases.length} speed cases, ${repeats} repeat(s), interleaved on one machine. Cases that changed by more than ${threshold * 100}%:`,
  '',
  changed.length === 0
    ? '(none)'
    : table(['case', 'head ÷ base', ...(repeats > 1 ? [`repeats > ${threshold * 100}% slower`, 'verdict'] : [])], changed.map(([k, xs]) => [k, median(xs).toFixed(3), ...(repeats > 1 ? [`${slowerIn(xs)} of ${xs.length}`, slower.includes(k) ? 'slower' : ''] : [])])),
  '',
  ...(repeats > 1 ? [`Slower (more than ${threshold * 100}% slower in at least ${needed} of ${repeats} repeats): ${slower.length === 0 ? 'none' : slower.join('; ')}.`, ''] : []),
  ...(skipped.length ? [`Left out, because they throw on head or base: ${skipped.map((s) => `${s.key} (${s.why})`).join('; ')}.`, ''] : []),
].join('\n')
console.log(`\n${summary}`)
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`)
writeResults(opts.json, 'diff', { base: opts.base, sha, repeats, threshold, results, slower, skipped })
