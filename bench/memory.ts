// Memory benchmark: allocation per call, leaks, peak/retained memory on large
// and adversarial inputs, and fixed footprint. See docs/BENCHMARKING.md, "Memory".
//   pnpm bench:memory                      # everything, all implementations
//   pnpm bench:memory --only ours          # substring match on implementation name
//   pnpm bench:memory --sections alloc,leak
//   pnpm bench:memory --check              # ours only; enforce THRESHOLDS, exit 1 on violation
//   pnpm bench:memory --json [path]        # also write results (default bench/results/memory.json)
//   pnpm bench:memory --peak-timeout-s 120 # time limit per implementation × input in section 3
//
// Each measurement runs in a forked process (bench/memory-probe.ts) that loads
// only the implementation under test, under a heap cap and a time limit.

import { fork, spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { gzipSync } from 'node:zlib'
import { ADVERSARIAL, CORPUS, CSS_ADVERSARIAL, CSS_CORPUS } from './corpus.ts'
import { IMPLS, isCss, LEAK_CONTROL, LEAK_CONTROL_BYTES_PER_CALL, type Impl, type ImplKind } from './memory-impls.ts'
import type { AllocResult, CalibrationResult, FootprintResult, LeakResult, PeakResult, Task } from './memory-probe.ts'

const KB = 1024
const MB = 1024 * KB

// ---- Thresholds for --check (ours only) ----

const THRESHOLDS = {
  /** The method must read back known allocations within this fraction (absolute 16 bytes for zero). */
  calibrationTolerance: 0.05,
  /**
   * Allowed bytes allocated per call, by kind of entry point; null = reported
   * but not enforced. Policy: allocation per call ≈ the output string only.
   */
  allocBytesPerCall: {
    tokenize: () => 256,
    // parseFragment returns a DOM by design, so its allocation is the tree.
    // TODO: enforce once the arena tree lands (e.g. tree objects + constant).
    parse: () => null,
    // TODO: tighten once sanitize lands. Output string: ≤ 2 bytes per UTF-16 unit.
    sanitize: (_inputLength: number, outputLength: number | null) => 2 * (outputLength ?? 0) + 4 * KB,
    // The CSS tokenizer is allocation-free like the HTML one; the filter
    // allocates its output string (and a view to decode it from).
    'css-tokenize': () => 256,
    'css-parse': () => null,
    'css-filter': (_inputLength: number, outputLength: number | null) => 2 * (outputLength ?? 0) + 4 * KB,
  } satisfies Record<ImplKind, (inputLength: number, outputLength: number | null) => number | null>,
  /** Heap growth (after GC, excluding JIT code) allowed across the leak run. */
  leakGrowthBytes: 256 * KB,
  /** Buffers above this are released after a call (docs/FINDINGS.md, "The memory budget"). */
  retainLimitBytes: 4 * MB,
  /** Heap retained after a large call may exceed the retain limit by this much. */
  retainSlackBytes: 256 * KB,
  /**
   * sanitize also keeps the serializer's output buffer between calls (up to
   * 1 Mi UTF-16 units, docs/FINDINGS.md "The memory budget"), on top of the tree
   * builders' retain limit.
   */
  serializerRetainBytes: 2 * MB,
}

const LEAK = { maxCalls: 100_000, budgetMs: 20_000, generated: 2_000, seed: 42 }
// isomorphic-dompurify (jsdom) exhausted an 8 GB heap looping on 509 KB.
const DOMPURIFY_MAX_INPUT = 2 * MB
const CHILD_HEAP_MB = 4096
const CHILD_TIMEOUT_MS = { calibrate: 120_000, alloc: 300_000, leak: 120_000, footprint: 60_000 }

const SECTIONS = ['alloc', 'leak', 'peak', 'footprint'] as const
type Section = (typeof SECTIONS)[number]

const { values: opts } = parseArgs({
  options: {
    only: { type: 'string' },
    sections: { type: 'string' },
    check: { type: 'boolean', default: false },
    json: { type: 'string' },
    // Per implementation and input in section 3; some libraries are quadratic on adversarial input.
    'peak-timeout-s': { type: 'string', default: '30' },
  },
  allowPositionals: false,
  strict: true,
  args: jsonFlagWithoutValue(process.argv.slice(2)),
})

// Lets `--json` be given with or without a path.
function jsonFlagWithoutValue(args: string[]): string[] {
  const out = [...args]
  const i = out.indexOf('--json')
  if (i >= 0 && (i === out.length - 1 || out[i + 1]!.startsWith('--'))) out.splice(i + 1, 0, '')
  return out
}

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const PROBE = fileURLToPath(new URL('./memory-probe.ts', import.meta.url))
const RESULTS = fileURLToPath(new URL('./results/', import.meta.url))

const sections = new Set<Section>(
  opts.sections ? (opts.sections.split(',') as Section[]) : opts.check ? ['alloc', 'leak', 'peak'] : SECTIONS,
)
for (const s of sections) if (!SECTIONS.includes(s)) throw new Error(`unknown section ${s}; use ${SECTIONS.join(',')}`)
const only = opts.only ?? (opts.check ? 'ours' : undefined)

// ---- Running probes ----

interface ChildOutcome<T> {
  results: T[]
  errors: { case?: string; message: string }[]
}

function runProbe<T>(task: Task, extraArgs: string[], timeoutMs: number): Promise<ChildOutcome<T>> {
  return new Promise((resolve) => {
    const child = fork(PROBE, [], {
      execArgv: ['--experimental-strip-types', '--no-warnings', '--expose-gc', `--max-old-space-size=${CHILD_HEAP_MB}`, ...extraArgs],
      stdio: ['ignore', 'inherit', 'pipe', 'ipc'],
    })
    const out: ChildOutcome<T> = { results: [], errors: [] }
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
      else if (/heap out of memory|Reached heap limit/.test(stderr)) out.errors.push({ message: `OOM (${CHILD_HEAP_MB / 1024} GB heap cap)` })
      else if (code !== 0) {
        const last = stderr.trim().split('\n').filter(Boolean).at(-1) ?? ''
        out.errors.push({ message: `exited with ${code ?? signal}${last ? `: ${last}` : ''}` })
      }
      resolve(out)
    })
    child.send(task)
  })
}

// ---- Formatting ----

function bytes(n: number | null | undefined): string {
  if (n == null || Number.isNaN(n)) return '—'
  const a = Math.abs(n)
  if (a < 1) return '0 B'
  if (a < KB) return `${n.toFixed(a < 10 ? 1 : 0)} B`
  if (a < MB) return `${(n / KB).toFixed(a < 10 * KB ? 2 : 1)} KB`
  if (a < 1024 * MB) return `${(n / MB).toFixed(a < 10 * MB ? 2 : 1)} MB`
  return `${(n / 1024 / MB).toFixed(2)} GB`
}

const ms = (n: number) => (n < 1 ? `${(n * 1000).toFixed(1)} µs` : n < 1000 ? `${n.toFixed(1)} ms` : `${(n / 1000).toFixed(2)} s`)

function table(head: string[], rows: string[][]): void {
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)))
  const line = (cells: string[]) => `| ${cells.map((c, i) => (i === 0 ? c.padEnd(w[i]!) : c.padStart(w[i]!))).join(' | ')} |`
  console.log(line(head))
  console.log(`|${w.map((n, i) => (i === 0 ? ` ${'-'.repeat(n)} ` : ` ${'-'.repeat(n - 1)}: `)).join('|')}|`)
  for (const r of rows) console.log(line(r))
}

const heading = (s: string) => console.log(`\n## ${s}\n`)
const note = (s: string) => console.log(`\n${s}`)

// ---- Main ----

const readyImpls: Impl[] = []
const notReady: string[] = []
for (const impl of IMPLS) {
  if (only && !impl.name.includes(only)) continue
  if (impl.ours && !(await impl.load())) notReady.push(impl.name)
  else readyImpls.push(impl)
}

const report: Record<string, unknown> = {
  node: process.version,
  date: new Date().toISOString(),
  implementations: readyImpls.map((i) => i.name),
  notImplemented: notReady,
  thresholds: { ...THRESHOLDS, allocBytesPerCall: 'see bench/memory.ts' },
}
const violations: string[] = []
const skippedChecks: string[] = []

console.log(`# pnpm bench:memory (Node ${process.version})`)
if (notReady.length) console.log(`\nNot implemented yet (skipped): ${notReady.join(', ')}`)

// 1. Allocation per call --------------------------------------------------

// The method itself, checked against functions with known allocation.
if (sections.has('alloc')) {
  heading('Calibration: allocation method vs. known allocations')
  const c = await runProbe<CalibrationResult[]>({ kind: 'calibrate' }, youngGenArgs(), CHILD_TIMEOUT_MS.calibrate)
  const cal = c.results[0] ?? []
  for (const e of c.errors) violations.push(`calibration failed: ${e.message}`)
  table(
    ['calibrator', 'expected', 'measured', 'error', 'method'],
    cal.map((r) => [r.name, bytes(r.expected), bytes(r.measured), calError(r), `${r.method}${r.gcs ? ` (${r.gcs} GCs)` : ''}`]),
  )
  for (const r of cal) if (!calOk(r)) violations.push(`calibration "${r.name}": expected ${bytes(r.expected)}, measured ${bytes(r.measured)}; the measurement method is off`)
  report.calibration = cal

  heading('1. Allocation per call (bytes; × input size)')
  const alloc: Record<string, (AllocResult | { case: string; error: string })[]> = {}
  const corpusOf = (impl: Impl) => (isCss(impl.kind) ? CSS_CORPUS.map((c) => ({ name: c.name, length: c.css.length })) : CORPUS.map((c) => ({ name: c.name, length: c.html.length })))
  for (const impl of readyImpls) {
    const cases = corpusOf(impl).map((x) => x.name)
    const r = await runProbe<AllocResult>({ kind: 'alloc', impl: impl.name, cases }, youngGenArgs(), CHILD_TIMEOUT_MS.alloc)
    alloc[impl.name] = cases.map((name) => {
      const ok = r.results.find((x) => x.case === name)
      if (ok) return ok
      const err = r.errors.find((e) => e.case === name) ?? r.errors.find((e) => e.case === undefined)
      return { case: name, error: err?.message ?? 'no result' }
    })
  }
  for (const css of [false, true]) {
    const impls = readyImpls.filter((i) => isCss(i.kind) === css)
    if (impls.length === 0) continue
    if (css) console.log('\nCSS (style attribute values):\n')
    table(
      ['implementation', ...corpusOf(impls[0]!).map((c) => `${c.name} (${bytes(c.length)})`)],
      impls.map((impl) => [
        impl.name,
        ...alloc[impl.name]!.map((r) =>
          'error' in r ? r.error : `${r.gcFree ? '' : '≈ '}${bytes(Math.max(0, r.bytesPerCall))} (${(Math.max(0, r.bytesPerCall) / r.inputLength).toFixed(r.bytesPerCall / r.inputLength < 10 ? 2 : 1)}×)`,
        ),
      ]),
    )
  }
  note(
    'Median of GC-free windows (heap + external memory delta ÷ calls). "≈": even one call triggers GCs, so the\n' +
      'number adds back what each GC freed (V8 GCProfiler); the raw delta, a lower bound, is in the JSON.',
  )
  report.alloc = alloc
  for (const impl of readyImpls.filter((i) => i.ours)) {
    for (const r of alloc[impl.name]!) {
      if ('error' in r) {
        violations.push(`${impl.name} / ${r.case}: ${r.error}`)
        continue
      }
      const limit = THRESHOLDS.allocBytesPerCall[impl.kind](r.inputLength, r.outputLength)
      if (limit === null) {
        skippedChecks.push(`allocation for ${impl.name}: no threshold yet (TODO in THRESHOLDS)`)
        break
      } else if (r.bytesPerCall > limit) violations.push(`${impl.name} / ${r.case}: allocates ${bytes(r.bytesPerCall)} per call, limit ${bytes(limit)}`)
    }
  }
}

// 2. Retention / leaks ------------------------------------------------------

if (sections.has('leak')) {
  heading(`2. Retention: heap growth after GC across up to ${LEAK.maxCalls.toLocaleString('en')} varied calls`)
  const leak: Record<string, LeakResult | { error: string }> = {}
  for (const impl of [LEAK_CONTROL, ...readyImpls]) {
    const r = await runProbe<LeakResult>({ kind: 'leak', impl: impl.name, ...LEAK }, [], CHILD_TIMEOUT_MS.leak)
    leak[impl.name] = r.results[0] ?? { error: r.errors.map((e) => e.message).join('; ') || 'no result' }
  }
  table(
    ['implementation', 'calls', 'time', 'growth at ¼, ½, ¾', 'growth after all calls', 'of which JIT code', 'data growth per 1k calls'],
    [LEAK_CONTROL, ...readyImpls].map((impl) => {
      const r = leak[impl.name]!
      if ('error' in r) return [impl.name, r.error, '', '', '', '', '']
      return [
        impl.name,
        r.calls.toLocaleString('en'),
        ms(r.ms),
        r.checkpoints.slice(0, -1).map((c) => bytes(c.growth)).join(', '),
        bytes(r.growth),
        bytes(r.codeGrowth),
        bytes(((r.growth - r.codeGrowth) / r.calls) * 1000),
      ]
    }),
  )
  note(
    `Inputs: the corpus under 100 KB plus ${LEAK.generated} generated documents (bench/html-arbitrary.ts, seed ${LEAK.seed};\n` +
      'CSS implementations: CSS_CORPUS and bench/css-arbitrary.ts),\n' +
      `round-robin, after up to 5 warm-up passes. Time-boxed at ${LEAK.budgetMs / 1000} s per implementation. Growth is heap +\n` +
      'external memory after a full GC vs. the post-warm-up baseline. "JIT code": code and trusted spaces, which keep\n' +
      'growing a little while V8 optimizes new paths; the check excludes it.',
  )
  report.leak = leak
  // The control must read back as calls × its known size, or the method is off.
  const control = leak[LEAK_CONTROL.name]!
  if ('error' in control) violations.push(`leak control: ${control.error}`)
  else {
    const expected = control.calls * LEAK_CONTROL_BYTES_PER_CALL
    const got = control.growth - control.codeGrowth
    console.log(`\nControl: expected ${bytes(expected)}, measured ${bytes(got)} (${(((got - expected) / expected) * 100).toFixed(2)}%).`)
    if (Math.abs(got - expected) / expected > THRESHOLDS.calibrationTolerance)
      violations.push(`leak control: expected ${bytes(expected)} growth, measured ${bytes(got)}; the measurement method is off`)
  }
  for (const impl of readyImpls.filter((i) => i.ours)) {
    const r = leak[impl.name]!
    if ('error' in r) violations.push(`${impl.name} leak run: ${r.error}`)
    else if (r.growth - r.codeGrowth > THRESHOLDS.leakGrowthBytes)
      violations.push(
        `${impl.name}: heap grew ${bytes(r.growth - r.codeGrowth)} (excluding JIT code) over ${r.calls} calls, limit ${bytes(THRESHOLDS.leakGrowthBytes)}`,
      )
  }
}

// 3. Peak and retained memory on large / adversarial inputs ---------------

if (sections.has('peak')) {
  heading('3. Peak and retained memory, large and adversarial inputs')
  const cases = [
    { name: 'large rich text', css: false, make: () => CORPUS.find((c) => c.name === 'large rich text')!.html },
    ...ADVERSARIAL.map((a) => ({ ...a, css: false })),
    { name: 'large style', css: true, make: () => CSS_CORPUS.find((c) => c.name === 'large style')!.css },
    ...CSS_ADVERSARIAL.map((a) => ({ ...a, css: true })),
  ]
  const peak: Record<string, Record<string, PeakResult | { error: string }>> = {}
  for (const c of cases) {
    const impls = readyImpls.filter((i) => isCss(i.kind) === c.css)
    if (impls.length === 0) continue
    const html = c.make()
    peak[c.name] = {}
    console.log(`### ${c.name} (${bytes(html.length)})\n`)
    const rows: string[][] = []
    for (const impl of impls) {
      let r: PeakResult | { error: string }
      if (impl.name === 'isomorphic-dompurify' && html.length > DOMPURIFY_MAX_INPUT) {
        r = { error: `skipped: input > ${bytes(DOMPURIFY_MAX_INPUT)} (jsdom exhausts the heap)` }
      } else {
        const o = await runProbe<PeakResult>({ kind: 'peak', impl: impl.name, case: c.name }, [], Number(opts['peak-timeout-s']) * 1000)
        r = o.results[0] ?? { error: o.errors.map((e) => e.message).join('; ') || 'no result' }
      }
      peak[c.name]![impl.name] = r
      rows.push(
        'error' in r
          ? [impl.name, r.error, '', '', '', '']
          : [impl.name, ms(r.ms), `${bytes(r.peak)} (${(r.peak / r.inputLength).toFixed(1)}×)`, String(r.gcs), bytes(r.maxRssGrowth), bytes(Math.max(0, r.retained))],
      )
    }
    table(['implementation', 'time', 'peak heap (× input)', 'GCs', 'peak RSS growth', 'retained after GC'], rows)
    console.log()
  }
  note(
    'Peak heap: highest (V8 heap + external) during the call, read before each GC and at the end via GCProfiler; the heap\n' +
      'only grows between GCs, so this is exact at that granularity, and includes the result. Peak RSS growth: rise of the\n' +
      "process's max RSS (includes young-generation reservation and fragmentation; 0 when below an earlier peak). Retained:\n" +
      'heap after the result is dropped and a full GC, minus the baseline before the call. JIT code compiled meanwhile is\n' +
      `excluded from both. Input bytes = UTF-16 code units. Each cell: a fresh process, ${opts['peak-timeout-s']} s limit, ${CHILD_HEAP_MB / 1024} GB heap cap.`,
  )
  report.peak = peak
  for (const impl of readyImpls.filter((i) => i.ours)) {
    const limit = THRESHOLDS.retainLimitBytes + THRESHOLDS.retainSlackBytes +
      (impl.kind === 'sanitize' ? THRESHOLDS.serializerRetainBytes : 0)
    if (impl.kind === 'tokenize' || impl.kind === 'css-tokenize') {
      skippedChecks.push(
        `retain limit for ${impl.name}: not enforced (the tokenizer alone has no shrink-back; the ${impl.kind === 'tokenize' ? 'tree builder' : 'CSS parser'} owns it). ` +
          `Worst retained: ${bytes(Math.max(...Object.values(peak).map((p) => { const r = p[impl.name]; return r && !('error' in r) ? r.retained : 0 })))}`,
      )
      continue
    }
    for (const [name, p] of Object.entries(peak)) {
      const r = p[impl.name]
      if (!r) continue
      if ('error' in r) violations.push(`${impl.name} / ${name}: ${r.error}`)
      else if (r.retained > limit) violations.push(`${impl.name} / ${name}: retains ${bytes(r.retained)} after the call, limit ${bytes(limit)}`)
    }
  }
  if (notReady.length) skippedChecks.push(`retain limit (buffers shrink back) for ${notReady.join(', ')}: not implemented yet`)
}

// 4. Fixed footprint ---------------------------------------------------------

if (sections.has('footprint')) {
  heading('4. Fixed footprint')
  const bundles = await buildBundles()
  table(
    ['bundle', 'raw', 'minified', 'minified + gzip'],
    bundles.map((b) => [b.name, bytes(b.raw), bytes(b.min), bytes(b.minGzip)]),
  )
  note('dist/ is the published build (tsdown); sizes are each entry bundled alone with rolldown. The tokenizer is not exported, so it is bundled separately here.\n')
  const footprint: Record<string, FootprintResult | { error: string }> = {}
  // HTML implementations only (the probe's first call is on rich text).
  const footprintImpls = readyImpls.filter((i) => !isCss(i.kind))
  for (const impl of footprintImpls) {
    const from = impl.ours ? bundles[impl.kind === 'tokenize' ? 2 : impl.kind === 'parse' ? 1 : 0]!.file : undefined
    const r = await runProbe<FootprintResult>({ kind: 'footprint', impl: impl.name, ...(from ? { from } : {}) }, [], CHILD_TIMEOUT_MS.footprint)
    footprint[impl.name] = r.results[0] ?? { error: r.errors.map((e) => e.message).join('; ') || 'no result' }
  }
  table(
    ['implementation', 'import time', 'heap after import', 'first call (rich text)', 'mean of next ≤1k calls'],
    footprintImpls.map((impl) => {
      const r = footprint[impl.name]!
      if ('error' in r) return [impl.name, r.error, '', '', '']
      return [impl.name, ms(r.importMs), bytes(r.importHeap), ms(r.firstCallMs), ms(r.steadyCallMs)]
    }),
  )
  note('Fresh process each. Import time and heap include setup (e.g. our `new Tokenizer()`); ours is imported from the bundle above.')
  report.bundles = bundles.map(({ name, raw, min, minGzip }) => ({ name, raw, min, minGzip }))
  report.footprint = footprint
}

// ---- Check / output ----

report.check = { violations, skipped: skippedChecks }
if (opts.json !== undefined) {
  const path = opts.json || `${RESULTS}memory.json`
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(report, null, 2) + '\n')
  console.log(`\nWrote ${relative(process.cwd(), path)}`)
}

if (opts.check) {
  heading('Check')
  for (const s of skippedChecks) console.log(`skipped: ${s}`)
  if (violations.length) {
    for (const v of violations) console.log(`FAIL: ${v}`)
    console.log(`\n${violations.length} memory threshold violation(s); thresholds are THRESHOLDS in bench/memory.ts.`)
    process.exitCode = 1
  } else {
    console.log('All memory thresholds pass.')
  }
} else if (violations.length) {
  note(`Would fail --check:\n${violations.map((v) => `  ${v}`).join('\n')}`)
}

// ---- Helpers (hoisted) ----

// A 128 MB semi-space lets allocation windows run without a scavenge.
function youngGenArgs(): string[] {
  return ['--min-semi-space-size=128', '--max-semi-space-size=128']
}

function calOk(r: CalibrationResult): boolean {
  return r.expected === 0 ? Math.abs(r.measured) <= 16 : Math.abs(r.measured - r.expected) / r.expected <= THRESHOLDS.calibrationTolerance
}

function calError(r: CalibrationResult): string {
  return r.expected === 0 ? `${r.measured.toFixed(2)} B` : `${(((r.measured - r.expected) / r.expected) * 100).toFixed(2)}%`
}

interface Bundle {
  name: string
  file: string
  raw: number
  min: number
  minGzip: number
}

// Published entries plus a separate tokenizer bundle (not exported). The
// unminified bundle is what the footprint processes import.
async function buildBundles(): Promise<Bundle[]> {
  const b = spawnSync('pnpm', ['run', '--silent', 'build'], { cwd: ROOT, encoding: 'utf8' })
  if (b.status !== 0) throw new Error(`pnpm build failed:\n${b.stdout}${b.stderr}`)
  const dir = `${RESULTS}footprint/`
  mkdirSync(dir, { recursive: true })
  const entries = [
    { name: 'dist/index.js (sanitizer API)', input: `${ROOT}src/index.ts`, file: `${ROOT}dist/index.js` },
    { name: 'parser (src/implementation/parser-entry.ts)', input: `${ROOT}src/implementation/parser-entry.ts`, file: `${dir}parser.js` },
    { name: 'tokenizer (src/implementation/tokenizer/index.ts)', input: `${ROOT}src/implementation/tokenizer/index.ts`, file: `${dir}tokenizer.js` },
  ]
  const out: Bundle[] = []
  for (const e of entries) {
    // Raw: the entry bundled alone, unminified (a dist/ entry file can import a shared chunk).
    const raw = Buffer.byteLength(await bundle(e.input, false, e.file.startsWith(dir) ? e.file : undefined))
    const min = await bundle(e.input, true)
    out.push({ name: e.name, file: e.file, raw, min: Buffer.byteLength(min), minGzip: gzipSync(min, { level: 9 }).length })
  }
  return out
}

async function bundle(input: string, minify: boolean, file?: string): Promise<string> {
  const { Rolldown } = await import('tsdown')
  const r = await Rolldown.build({ input, write: false, logLevel: 'silent', output: { format: 'esm', minify } })
  const code = r.output.find((o) => o.type === 'chunk')!.code
  if (file) writeFileSync(file, code)
  return code
}
