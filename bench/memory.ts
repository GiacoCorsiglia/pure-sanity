// The memory gates (docs/BENCHMARKING.md, "Memory"): allocation per call,
// leaks and retained memory through sanitize(), plus what is reported and
// not gated (peak memory, max RSS, import cost). Every measurement runs in
// its own forked process (bench/memory-probe.ts) with --expose-gc, a 4 GB
// heap cap and a time limit. Run by bench/run.ts; `node bench/memory.ts`
// runs it alone (after `pnpm build`, for the import cost).

import { fork } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { loadDocuments } from '../scripts/fetch-documents.ts'
import { htmlCorpus, styleCorpus } from './cases.ts'
import { LARGE } from './corpus.ts'
import type { AllocResult, CalibrationResult, FootprintResult, LeakResult, RetainedResult, Subject, Task } from './memory-probe.ts'
import { bytes, finish, gateOptions, KB, MB, ms, ROOT, table, writeResults } from './support.ts'

export const LIMITS = {
  /** The calibrators and the leak control must read back within this fraction (16 bytes absolute for zero). */
  calibrationTolerance: 0.05,
  /**
   * Bytes allocated per call ≤ 2 × output length + 4 KB, or 2.5 × when the
   * output is two-byte (a code unit above U+00FF): V8 stores it at 2 bytes a
   * unit, so the string alone takes the 2× (decided on PR #30).
   */
  allocation: (outputLength: number, twoByte = false) => (twoByte ? 2.5 : 2) * outputLength + 4 * KB,
  /** Heap growth after a full GC, JIT code excluded, from the leak run's ¼ checkpoint to its end. */
  leakBytes: 256 * KB,
  /** Heap retained after a large or adversarial call and a full GC, and after the import and first call: 6 MB + 256 KB. */
  retainedBytes: 6 * MB + 256 * KB,
}

/** Targets the allocation gate covers, and the corpus each runs on (docs/BENCHMARKING.md, "Memory"). */
export const ALLOCATION_TARGETS: { target: string; style: boolean }[] = [
  { target: 'sanitize default', style: false },
  { target: 'sanitize extensions', style: false },
  { target: 'sanitize style', style: true },
]
/** Measured and reported only: a dictionary config compiled on every call (see BENCHMARKING.md). */
export const ALLOCATION_REPORTED = ['sanitize dictionary']
/** The leak run's subjects: calls cycle through these configs. */
const LEAK_SUBJECTS = ['sanitize default', 'sanitize extensions', 'sanitize dictionary', 'sanitize style']
/** `seed` generates the warm-up's documents, `measuredSeed` the measured run's. */
export const LEAK = { maxCalls: 100_000, budgetMs: 20_000, generated: 2_000, seed: 42, measuredSeed: 43 }

/** A listed known failure fails again past this multiple of its recorded bytes. */
const KNOWN_SLACK = 1.5
const CHILD_HEAP_MB = 4096
const TIMEOUT_MS = { calibrate: 120_000, alloc: 600_000, leak: 180_000, retained: 120_000, footprint: 60_000 }
const PROBE = fileURLToPath(new URL('./memory-probe.ts', import.meta.url))

export interface Outcome<T> {
  results: T[]
  errors: { case?: string; message: string }[]
}

/** Runs one task in a fresh process. `youngGen`: a 128 MB semi-space, so allocation windows can run without a scavenge. */
export function probe<T>(task: Task, timeoutMs: number, youngGen = false): Promise<Outcome<T>> {
  return new Promise((resolve) => {
    const child = fork(PROBE, [], {
      execArgv: ['--expose-gc', `--max-old-space-size=${CHILD_HEAP_MB}`, ...(youngGen ? ['--min-semi-space-size=128', '--max-semi-space-size=128'] : [])],
      stdio: ['ignore', 'inherit', 'pipe', 'ipc'],
    })
    const out: Outcome<T> = { results: [], errors: [] }
    let stderr = ''
    let timedOut = false
    child.stderr!.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-4096)
    })
    child.on('message', (m: { type: string; data?: T; case?: string; message?: string }) => {
      if (m.type === 'result') out.results.push(m.data!)
      else out.errors.push({ ...(m.case === undefined ? {} : { case: m.case }), message: m.message! })
    })
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMs)
    child.on('exit', (code, signal) => {
      clearTimeout(timer)
      if (timedOut) out.errors.push({ message: `timeout after ${timeoutMs / 1000} s` })
      else if (/heap out of memory|Reached heap limit/.test(stderr)) out.errors.push({ message: `out of memory (${CHILD_HEAP_MB / 1024} GB heap cap)` })
      else if (code !== 0) out.errors.push({ message: `exited with ${code ?? signal}: ${stderr.trim().split('\n').filter(Boolean).at(-1) ?? ''}` })
      resolve(out)
    })
    child.send(task)
  })
}

const calOk = (r: CalibrationResult) =>
  r.expected === 0 ? Math.abs(r.measured) <= 16 : Math.abs(r.measured - r.expected) / r.expected <= LIMITS.calibrationTolerance
const calError = (r: CalibrationResult) => (r.expected === 0 ? `${r.measured.toFixed(2)} B` : `${(((r.measured - r.expected) / r.expected) * 100).toFixed(2)}%`)

/** The calibrators: the method must read back known allocations, or nothing it measures counts. */
export async function calibrate(failures: { what: string }[]): Promise<CalibrationResult[]> {
  const c = await probe<CalibrationResult[]>({ kind: 'calibrate' }, TIMEOUT_MS.calibrate, true)
  const cal = c.results[0] ?? []
  for (const e of c.errors) failures.push({ what: `calibration: ${e.message}` })
  console.log(
    table(
      ['calibrator', 'expected', 'measured', 'error', 'method'],
      cal.map((r) => [r.name, bytes(r.expected), bytes(r.measured), calError(r), r.method]),
    ),
  )
  for (const r of cal)
    if (!calOk(r)) failures.push({ what: `calibration "${r.name}": expected ${bytes(r.expected)}, measured ${bytes(r.measured)}; the method is off` })
  if (cal.length !== 5) failures.push({ what: `calibration: ${cal.length} of 5 calibrators ran` })
  return cal
}

export async function allocation(subject: Subject, cases: string[]): Promise<(AllocResult | { case: string; error: string })[]> {
  const r = await probe<AllocResult>({ kind: 'alloc', subject, cases }, TIMEOUT_MS.alloc, true)
  return cases.map((name) => {
    const ok = r.results.find((x) => x.case === name)
    if (ok) return ok
    const err = r.errors.find((e) => e.case === name) ?? r.errors.find((e) => e.case === undefined)
    return { case: name, error: err?.message ?? 'no result' }
  })
}

export async function leak(subjects: Subject[]): Promise<LeakResult | { error: string }> {
  const r = await probe<LeakResult>({ kind: 'leak', subjects, ...LEAK }, TIMEOUT_MS.leak)
  return r.results[0] ?? { error: r.errors.map((e) => e.message).join('; ') || 'no result' }
}

export async function retained(subject: Subject, name: string, timeoutMs = TIMEOUT_MS.retained): Promise<RetainedResult | { error: string }> {
  const r = await probe<RetainedResult>({ kind: 'retained', subject, case: name }, timeoutMs)
  return r.results[0] ?? { error: r.errors.map((e) => e.message).join('; ') || 'no result' }
}

export async function footprint(subject: Subject): Promise<FootprintResult | { error: string }> {
  const r = await probe<FootprintResult>({ kind: 'footprint', subject }, TIMEOUT_MS.footprint)
  return r.results[0] ?? { error: r.errors.map((e) => e.message).join('; ') || 'no result' }
}

const allocCell = (r: AllocResult | { error: string }) =>
  'error' in r ? r.error : `${r.gcFree ? '' : '≈ '}${bytes(Math.max(0, r.bytesPerCall))} (${(Math.max(0, r.bytesPerCall) / r.inputLength).toFixed(2)}×)`

if (import.meta.main) {
  const opts = gateOptions()
  const failures: { what: string }[] = []
  // Known failures (bench/memory-known.json): a ratchet like complexity-known.json.
  // A listed case must still fail, an unlisted one must pass, and a listed
  // one must not grow past KNOWN_SLACK × the bytes recorded for it.
  const known = JSON.parse(readFileSync(new URL('memory-known.json', import.meta.url), 'utf8')) as Record<string, { bytes: number; reason: string }>
  const seenKnown = new Set<string>()
  const judge = (key: string, value: number, limit: number, detail: string): string => {
    const listed = key in known
    const over = value > limit
    if (listed) seenKnown.add(key)
    if (over && !listed) failures.push({ what: `${key}: ${detail}` })
    if (!over && listed) failures.push({ what: `${key}: listed in bench/memory-known.json but within the limit; remove it` })
    const worse = listed && over && value > known[key]!.bytes * KNOWN_SLACK
    if (worse) failures.push({ what: `${key}: ${bytes(value)}, over ${KNOWN_SLACK} × the ${bytes(known[key]!.bytes)} recorded in bench/memory-known.json` })
    return over ? (listed ? (worse ? 'FAIL: worse' : 'known') : 'FAIL') : listed ? 'FAIL: listed' : 'ok'
  }
  const report: Record<string, unknown> = { limits: { ...LIMITS, allocation: '2 × output length + 4 KB' }, leakRun: LEAK }
  const ours = (target: string): Subject => ({ kind: 'ours', target })
  const selected = (name: string) => !opts.only || name.includes(opts.only)

  console.log('# Memory\n\n## Calibration: the allocation method against known allocations\n')
  report.calibration = await calibrate(failures)

  // Allocation per call.
  console.log('\n## Allocation per call (bytes; × input length)\n')
  const html = htmlCorpus(loadDocuments()).map((c) => c.name)
  const style = styleCorpus().map((c) => c.name)
  const alloc: Record<string, (AllocResult | { case: string; error: string })[]> = {}
  for (const { target, style: isStyle } of [...ALLOCATION_TARGETS, ...ALLOCATION_REPORTED.map((target) => ({ target, style: false }))]) {
    const cases = (isStyle ? style : html).filter((c) => selected(`${target} / ${c}`))
    if (cases.length === 0) continue
    const results = (alloc[target] = await allocation(ours(target), cases))
    const gated = ALLOCATION_TARGETS.some((t) => t.target === target)
    console.log(`### ${target}${gated ? '' : ' (reported, not gated)'}\n`)
    console.log(
      table(
        ['input', 'input length', 'output length', 'allocated per call', 'limit', ''],
        results.map((r) => {
          if ('error' in r) {
            if (gated) failures.push({ what: `allocation ${target} / ${r.case}: ${r.error}` })
            return [r.case, '', '', r.error, '', 'FAIL']
          }
          const limit = LIMITS.allocation(r.outputLength ?? 0, r.twoByte)
          const verdict = gated
            ? judge(`allocation ${target} / ${r.case}`, r.bytesPerCall, limit, `${bytes(r.bytesPerCall)} per call, limit ${bytes(limit)}`)
            : r.bytesPerCall > limit
              ? 'over'
              : 'ok'
          return [r.case, String(r.inputLength), String(r.outputLength), allocCell(r), bytes(limit), verdict]
        }),
      ),
    )
    console.log()
  }
  console.log('Median of 3 GC-free windows (heap + external memory delta ÷ calls). "≈": one call already GCs, so the number adds back what each GC freed.')
  report.allocation = alloc

  // Leaks, with the control first.
  if (selected('leak')) {
    console.log(`\n## Leaks: heap growth after a full GC over up to ${LEAK.maxCalls.toLocaleString('en')} varied calls\n`)
    const control = await leak([{ kind: 'control' }])
    const run = await leak(LEAK_SUBJECTS.map(ours))
    const row = (name: string, r: LeakResult | { error: string }) =>
      'error' in r
        ? [name, r.error, '', '', '', '', '']
        : [
            name,
            r.calls.toLocaleString('en'),
            ms(r.ms),
            r.checkpoints
              .slice(0, -1)
              .map((c) => bytes(c.growth - c.codeGrowth))
              .join(', '),
            bytes(r.growth - r.codeGrowth),
            bytes(r.lateGrowth),
            bytes(r.codeGrowth),
          ]
    console.log(
      table(
        ['subject', 'calls', 'time', 'at ¼, ½, ¾', 'at the end', 'from ¼ to the end (gated)', 'JIT code (excluded)'],
        [row('control', control), row(`sanitize, cycling ${LEAK_SUBJECTS.length} configs`, run)],
      ),
    )
    console.log(
      `\nInputs: the corpus under 100 KB and ${LEAK.generated} generated documents (seed ${LEAK.measuredSeed}; the warm-up's are seed ${LEAK.seed}), round-robin; configs: ${LEAK_SUBJECTS.join(', ')} (the dictionary built afresh on each of its calls).`,
    )
    if ('error' in control) failures.push({ what: `leak control: ${control.error}` })
    else {
      const LEAK_CONTROL_BYTES_PER_CALL = controlBytes()
      const expected = control.lateCalls * LEAK_CONTROL_BYTES_PER_CALL
      const got = control.lateGrowth
      console.log(
        `Control: retains ${LEAK_CONTROL_BYTES_PER_CALL} B per call; expected ${bytes(expected)}, measured ${bytes(got)} (${(((got - expected) / expected) * 100).toFixed(2)}%).`,
      )
      if (Math.abs(got - expected) / expected > LIMITS.calibrationTolerance)
        failures.push({ what: `leak control: expected ${bytes(expected)}, measured ${bytes(got)}; the method is off` })
    }
    if ('error' in run) failures.push({ what: `leak run: ${run.error}` })
    else
      judge(
        'leak',
        run.lateGrowth,
        LIMITS.leakBytes,
        `heap grew ${bytes(run.lateGrowth)} over the last ${run.lateCalls} of ${run.calls} calls, limit ${bytes(LIMITS.leakBytes)}`,
      )
    report.leak = { control, run }
  }

  // Retained (gated), with peak memory and max RSS (reported).
  console.log('\n## Retained after a large or adversarial call (gated), and peak memory during it (reported)\n')
  const kept: Record<string, RetainedResult | { error: string }> = {}
  const rows: string[][] = []
  for (const c of LARGE.filter((c) => selected(c.name))) {
    const target = c.kind === 'style' ? 'sanitize style' : 'sanitize default'
    const r = (kept[c.name] = await retained(ours(target), c.name))
    if ('error' in r) {
      rows.push([c.name, target, r.error, '', '', '', '', 'FAIL'])
      failures.push({ what: `retained ${c.name}: ${r.error}` })
      continue
    }
    const verdict = judge(
      `retained ${target} / ${c.name}`,
      r.retained,
      LIMITS.retainedBytes,
      `${bytes(r.retained)} after the call, limit ${bytes(LIMITS.retainedBytes)}`,
    )
    rows.push([
      c.name,
      target,
      bytes(r.inputLength),
      ms(r.ms),
      `${bytes(r.peak)} (${(r.peak / r.inputLength).toFixed(1)}×)`,
      bytes(r.maxRssGrowth),
      bytes(Math.max(0, r.retained)),
      verdict,
    ])
  }
  console.log(table(['input', 'through', 'input length', 'time', 'peak heap (× input)', 'max RSS rise', 'retained', ''], rows))
  console.log(`\nLimit ${bytes(LIMITS.retainedBytes)}. Each row a fresh process; JIT code compiled during the call is excluded.`)
  report.retained = kept

  // Import cost (reported), and what the package keeps once imported and called (gated), from the built package.
  const dist = `${ROOT}dist/index.js`
  if (!opts.only) {
    console.log('\n## Import cost (reported) and retained after the first call (gated): dist/index.js in a fresh process\n')
    if (!existsSync(dist)) failures.push({ what: 'retained after the first call: dist/index.js is missing; run `pnpm build` first' })
    else {
      const f = await footprint({ kind: 'ours', target: 'sanitize default', from: dist })
      if ('error' in f) {
        console.log(f.error)
        failures.push({ what: `retained after the first call: ${f.error}` })
      } else {
        const verdict = judge(
          'retained after the first call',
          f.firstCallRetained,
          LIMITS.retainedBytes,
          `${bytes(f.firstCallRetained)} after the import, the first call and a GC, limit ${bytes(LIMITS.retainedBytes)}`,
        )
        console.log(
          table(
            ['import time', 'heap after import', 'first call (rich text)', 'retained after it (gated)', 'mean of the next ≤ 1,000 calls', ''],
            [[ms(f.importMs), bytes(f.importHeap), ms(f.firstCallMs), bytes(f.firstCallRetained), ms(f.nextCallsMs), verdict]],
          ),
        )
      }
      report.footprint = f
    }
  }

  if (!opts.only)
    for (const key of Object.keys(known)) if (!seenKnown.has(key)) failures.push({ what: `${key}: listed in bench/memory-known.json but no such case` })
  console.log(`\n${seenKnown.size} case(s) listed as known failures in bench/memory-known.json.`)
  finish('memory', opts, failures, 'Limits: LIMITS in bench/memory.ts, from docs/BENCHMARKING.md "The gates".')
  writeResults(opts.json, 'memory', { ...report, failures })
}

// The control's size per call, as bench/memory-probe.ts defines it.
function controlBytes(): number {
  return 6 * ((process.config.variables as Record<string, unknown>).v8_enable_pointer_compression ? 4 : 8)
}
