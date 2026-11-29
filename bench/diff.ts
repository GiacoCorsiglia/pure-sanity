// The head-vs-base speed report (docs/BENCHMARKING.md, "CI", `speed-weekly`).
// Checks the base out beside head (a git worktree under .cache/), imports
// both src/index.ts, and runs head's speed cases on both in one process,
// interleaved, so both see the same machine in the same minute. Prints (and
// appends to $GITHUB_STEP_SUMMARY) a table of every case whose median
// changed by more than the threshold. Never fails on a slowdown.
//
//   node bench/diff.ts [--base <ref>] [--head <ref>] [--repeats <n>] [--only <text>] [--threshold 0.05] [--reference <json>] [--check]
//
// --reference (the M6 speed gate against poc, bench/speed-reference.json): a
// case is slower past its recorded ratio plus the threshold (the file's,
// unless --threshold is given), or past the file's ceiling, instead of past 1 plus the threshold.
//
// --check exits 1 when a case is slower (the M6 speed gate, decided on PR
// #31: head against `poc` on one runner). --head runs a checked-out ref in
// place of the working tree, so `--head poc --base poc` validates the
// procedure (docs/REWRITE.md, M6): it must pass.
//
// With more than one repeat, a case is slower when its ratio is more than
// the threshold slower in at least 4 of every 5 repeats (rounded up); with
// --repeats 5 and --base poc that is the M6 comparison (docs/REWRITE.md).
// Each sample times head and base in alternating order (ABBA), so neither
// side always runs on a cache or a frequency step the other left.

import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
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
    threshold: { type: 'string' },
    json: { type: 'string' },
    head: { type: 'string' },
    check: { type: 'boolean', default: false },
    reference: { type: 'string' },
  },
  strict: true,
})
const repeats = Number(opts.repeats)
/** --reference: per-case ratios a case may not exceed by more than the threshold, the threshold, and a ceiling (bench/speed-reference.json). */
const reference =
  opts.reference === undefined
    ? undefined
    : (JSON.parse(readFileSync(opts.reference, 'utf8')) as { ratios: Record<string, number>; threshold: number; ceiling: number })
/** --threshold, else the reference's, else 5%. */
const threshold = Number(opts.threshold ?? reference?.threshold ?? 0.05)
/** The ratio above which a repeat counts as slower. */
const limit = (key: string): number => (reference === undefined ? 1 + threshold : Math.min((reference.ratios[key] ?? 1) * (1 + threshold), reference.ceiling))

const git = (...args: string[]) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim()
// `poc`: the proof of concept's commit (scripts/poc.ts).
const resolveRef = (ref: string) => (ref === 'poc' ? fetchPoc(ROOT) : git('rev-parse', '--verify', `${ref}^{commit}`))
const worktrees: string[] = []
// A signal skips 'exit' handlers unless it exits through them.
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, () => process.exit(130))
process.on('exit', () => {
  for (const d of worktrees) git('worktree', 'remove', '--force', d)
})
/** Checks `sha` out under .cache/ (fresh each run, removed on exit) and imports its src/index.ts. */
async function checkout(sha: string, side: string): Promise<PublicApi> {
  const dir = `${ROOT}.cache/bench-diff/${side}-${sha}`
  if (existsSync(dir)) git('worktree', 'remove', '--force', dir)
  mkdirSync(`${ROOT}.cache/bench-diff`, { recursive: true })
  git('worktree', 'add', '--detach', '--force', dir, sha)
  worktrees.push(dir)
  return (await import(`${dir}/src/index.ts`)) as PublicApi
}
const sha = resolveRef(opts.base)
const base = await checkout(sha, 'base')
const headSha = opts.head === undefined ? undefined : resolveRef(opts.head)
const head = headSha === undefined ? ((await import('../src/index.ts')) as PublicApi) : await checkout(headSha, 'head')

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

// A full GC on demand, without a command-line flag (`node bench/diff.ts` takes none).
setFlagsFromString('--expose-gc')
const gc = runInNewContext('gc') as () => void

/** Median over interleaved samples of head time ÷ base time. */
function ratio(h: () => unknown, b: () => unknown): number {
  // Warm up until both sides have run for 100 ms, so both are optimized before the first sample.
  for (const t0 = performance.now(); performance.now() - t0 < 200;) (h(), b())
  // One call count for both sides, and, where a sample is only a few calls (the 1 MB cases), a full GC
  // before each timing: there, garbage one side left was collected in the other's time, which made poc
  // up to 12% slower than itself. Not for the rest: thousands of GCs age out code V8 then recompiles.
  const n = Math.max(callsFor(h), callsFor(b))
  const collect = n <= 4
  const time = (f: () => unknown): number => {
    if (collect) gc()
    return timePerCall(f, n)
  }
  const rs: number[] = []
  for (let s = 0; s < SAMPLES; s++) {
    // ABBA: head first on even samples, base first on odd ones.
    if (s % 2 === 0) {
      const th = time(h)
      rs.push(th / time(b))
    } else {
      const tb = time(b)
      rs.push(time(h) / tb)
    }
  }
  rs.sort((x, y) => x - y)
  return rs[SAMPLES >> 1]!
}

console.log(
  `# Speed, head ${opts.head === undefined ? git('rev-parse', '--short', 'HEAD') : `${opts.head} (${headSha!.slice(0, 8)})`} vs base ${opts.base} (${sha.slice(0, 8)}): head time ÷ base time\n`,
)
const results: Record<string, number[]> = {}
for (let r = 0; r < repeats; r++)
  for (const c of cases) {
    const input = flatten(c.input)
    const b = baseCases.get(c.key)!
    const x = ratio(
      () => c.fn(input),
      () => b.fn(input),
    )
    ;(results[c.key] ??= []).push(x)
    console.log(`${c.key.padEnd(72)} ${x.toFixed(3)}${repeats > 1 ? ` (repeat ${r + 1})` : ''}`)
  }
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1]!
const changed = Object.entries(results).filter(([k, xs]) => Math.abs(median(xs) - 1) > threshold || median(xs) > limit(k))
const slowerIn = (k: string, xs: number[]) => xs.filter((x) => x > limit(k)).length
/** Slower: past the limit in at least 4 of every 5 repeats (rounded up). */
const needed = Math.ceil((repeats * 4) / 5)
const slower = Object.entries(results)
  .filter(([k, xs]) => repeats > 1 && slowerIn(k, xs) >= needed)
  .map(([k]) => k)
const past =
  reference === undefined
    ? `more than ${threshold * 100}% slower`
    : `more than ${threshold * 100}% slower than ${opts.reference}, or past ${reference.ceiling}×,`
const summary = [
  `### Speed: head vs ${opts.base}`,
  '',
  `${cases.length} speed cases, ${repeats} repeat(s), interleaved on one machine. Cases that changed by more than ${threshold * 100}%:`,
  '',
  changed.length === 0
    ? '(none)'
    : table(
        ['case', 'head ÷ base', ...(reference ? ['limit'] : []), ...(repeats > 1 ? ['repeats past it', 'verdict'] : [])],
        changed.map(([k, xs]) => [
          k,
          median(xs).toFixed(3),
          ...(reference ? [limit(k).toFixed(3)] : []),
          ...(repeats > 1 ? [`${slowerIn(k, xs)} of ${xs.length}`, slower.includes(k) ? 'slower' : ''] : []),
        ]),
      ),
  '',
  ...(repeats > 1 ? [`Slower (${past} in at least ${needed} of ${repeats} repeats): ${slower.length === 0 ? 'none' : slower.join('; ')}.`, ''] : []),
  ...(skipped.length ? [`Left out, because they throw on head or base: ${skipped.map((s) => `${s.key} (${s.why})`).join('; ')}.`, ''] : []),
].join('\n')
console.log(`\n${summary}`)
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`)
writeResults(opts.json, 'diff', { base: opts.base, sha, head: opts.head, headSha, repeats, threshold, results, slower, skipped })
if (opts.check && repeats < 5) {
  console.error('--check needs --repeats 5 or more')
  process.exitCode = 2
} else if (opts.check && slower.length > 0) {
  console.error(`speed: ${slower.length} case(s) slower than ${opts.base}`)
  process.exitCode = 1
}
