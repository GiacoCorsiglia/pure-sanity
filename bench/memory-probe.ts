// One memory measurement (docs/BENCHMARKING.md, "Memory"). bench/memory.ts
// and bench/compare.ts fork one of these per measurement, with --expose-gc
// and a heap cap, so no measurement's retained state reaches another's. It
// receives one task over IPC, sends back results and exits.
//
// "Heap" is V8's used heap plus external memory (typed array backing stores
// are external).

import v8 from 'node:v8'
import { loadDocuments } from '../scripts/fetch-documents.ts'
import { htmlCorpus, styleCorpus } from './cases.ts'
import { CONTEXT_CASES, generatedDocuments, inStyleAttribute, LARGE } from './corpus.ts'
import { flatten, keep, sink } from './support.ts'

/** Where a measured function comes from: one of ours (by target name) or a library row (bench/libraries.ts). */
export type Subject = { kind: 'ours'; target: string; from?: string } | { kind: 'library'; row: string; config: 'default' | 'shared' } | { kind: 'control' }

export type Task =
  | { kind: 'calibrate' }
  | { kind: 'alloc'; subject: Subject; cases: string[] }
  | { kind: 'leak'; subjects: Subject[]; maxCalls: number; budgetMs: number; generated: number; seed: number; measuredSeed: number }
  | { kind: 'retained'; subject: Subject; case: string }
  | { kind: 'footprint'; subject: Subject }
  | { kind: 'throughput'; subject: Subject; cases: string[]; budgetMs: number; maxIters: number }

export interface ThroughputResult {
  case: string
  inputLength: number
  msPerCall: number
}

export interface AllocResult {
  case: string
  inputLength: number
  outputLength: number | null
  /** Whether the output has a code unit above U+00FF (a two-byte string). */
  twoByte: boolean
  /** Median bytes allocated per call over GC-free windows, or the GC-corrected estimate when no window was GC-free. */
  bytesPerCall: number
  /** True when bytesPerCall comes from GC-free windows. */
  gcFree: boolean
  callsPerWindow: number
}

export interface CalibrationResult {
  name: string
  expected: number
  measured: number
  method: 'gc-free' | 'gc-corrected'
}

export interface LeakResult {
  calls: number
  inputs: number
  ms: number
  /** Heap after a full GC minus the post-warm-up heap, at each quarter. */
  checkpoints: { calls: number; growth: number; codeGrowth: number }[]
  growth: number
  /** The part of `growth` that is JIT code and trusted space (excluded from the gate). */
  codeGrowth: number
  /** Growth from the ¼ checkpoint to the end, JIT code excluded: what the gate reads, past one-time caches. */
  lateGrowth: number
  /** Calls from the ¼ checkpoint to the end. */
  lateCalls: number
}

export interface RetainedResult {
  case: string
  inputLength: number
  ms: number
  /** Highest heap during the call, minus the heap before it, JIT code excluded. */
  peak: number
  gcs: number
  /** The rise of the process's max RSS during the call. */
  maxRssGrowth: number
  /** Heap after dropping the result and a full GC, minus the heap before the call, JIT code excluded. */
  retained: number
  outputLength: number | null
}

export interface FootprintResult {
  importMs: number
  importHeap: number
  firstCallMs: number
  /** Heap after the import, the first call and a full GC, minus the heap before the import: what the package keeps once used. */
  firstCallRetained: number
  nextCallsMs: number
}

const gc = globalThis.gc as () => void
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const heap = () => {
  const s = v8.getHeapStatistics()
  return s.used_heap_size + s.external_memory
}
type HeapStats = { usedHeapSize: number; externalMemory: number }
const total = (s: HeapStats) => s.usedHeapSize + s.externalMemory

// Compiled code and its metadata grow while the JIT optimizes new paths,
// which is not the code under test retaining anything.
function codeBytes(): number {
  let n = 0
  for (const s of v8.getHeapSpaceStatistics())
    if (/^(code_space|code_large_object_space|trusted_space|trusted_large_object_space)$/.test(s.space_name)) n += s.space_used_size
  return n
}

// Full GCs with event-loop turns between them, so finalizers and weak
// references settle before a reading.
async function settle(): Promise<void> {
  for (let i = 0; i < 3; i++) {
    gc()
    await sleep(5)
  }
}

/** Resolves a subject to the function it measures, taking the input HTML. */
async function load(subject: Subject): Promise<(s: string) => unknown> {
  if (subject.kind === 'control') return leakControl
  if (subject.kind === 'library') {
    const { libraryRow } = await import('./libraries.ts')
    return libraryRow(subject.row, subject.config)
  }
  const { targets } = await import('./cases.ts')
  const api = (await import(subject.from ?? '../src/index.ts')) as import('./cases.ts').PublicApi
  const all = targets(api)
  const t = Object.values(all).find((x) => x.name === subject.target)
  if (!t) throw new Error(`unknown target: ${subject.target}`)
  return t.fn
}

/** Every named input a task can ask for, built on demand. */
function findInput(name: string): string {
  const html = [...htmlCorpus(loadDocuments()), ...CONTEXT_CASES]
  const c = html.find((x) => x.name === name) ?? styleCorpus().find((x) => x.name === name)
  if (c) return c.html
  const large = LARGE.find((x) => x.name === name)
  if (large) return large.kind === 'style' ? inStyleAttribute(large.make()) : large.make()
  throw new Error(`unknown input: ${name}`)
}

// The leak control: each call keeps a 3-field object (header + 3 fields = 6
// tagged words: 48 bytes without pointer compression) alive.
const tagged = (process.config.variables as Record<string, unknown>).v8_enable_pointer_compression ? 4 : 8
export const LEAK_CONTROL_BYTES_PER_CALL = 6 * tagged
let leaked: { next: unknown; a: number; b: number } | null = null
const leakControl = (s: string) => (leaked = { next: leaked, a: s.length, b: 0 })

interface Window {
  before: number
  delta: number
  gcs: number
  /** Bytes freed by GCs during the window: delta + freed = bytes allocated. */
  freed: number
  /** Highest heap seen (before a GC in the window, or at its end), minus `before`. */
  high: number
  ms: number
}

// GCProfiler reports heap statistics before and after every GC in the
// window: it both detects GCs and lets us add back what they freed. The heap
// only grows between GCs, so the highest reading is right before one of them
// or at the end.
function measureWindow(fn: (s: string) => unknown, input: string, n: number): Window {
  const prof = new v8.GCProfiler()
  prof.start()
  const before = heap()
  const t0 = performance.now()
  for (let i = 0; i < n; i++) keep(fn(input))
  const ms = performance.now() - t0
  const after = heap()
  const { statistics } = prof.stop()
  let freed = 0
  let high = after
  for (const s of statistics) {
    const b = total(s.beforeGC.heapStatistics)
    freed += b - total(s.afterGC.heapStatistics)
    if (b > high) high = b
  }
  return { before, delta: after - before, gcs: statistics.length, freed, high: high - before, ms }
}

const MAX_CALLS_PER_WINDOW = 20_000
// The process gets a 128 MB semi-space (bench/memory.ts); aim to fill half of it.
const WINDOW_BYTES = 64 * 1024 * 1024
const WINDOW_MS = 500
const WINDOWS = 3

function warmUp(fn: (s: string) => unknown, input: string): number {
  const t0 = performance.now()
  let n = 0
  while (n < 3000 && (n < 2 || performance.now() - t0 < 1000)) {
    keep(fn(input))
    n++
  }
  return (performance.now() - t0) / n
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1]!

// Allocation per call: N calls between two heap readings. A window with a GC
// is discarded and N halved; the result is the median of 3 GC-free windows ÷ N.
async function measureAlloc(fn: (s: string) => unknown, input: string): Promise<Omit<AllocResult, 'case' | 'inputLength' | 'outputLength' | 'twoByte'>> {
  const msPerCall = warmUp(fn, input)
  await settle()
  const pilotN = Math.max(1, Math.min(1000, Math.floor(50 / Math.max(msPerCall, 1e-6))))
  const pilot = measureWindow(fn, input, pilotN)
  const estimate = (pilot.delta + pilot.freed) / pilotN
  let n = Math.max(1, Math.min(MAX_CALLS_PER_WINDOW, Math.floor(WINDOW_BYTES / Math.max(estimate, 1)), Math.floor(WINDOW_MS / Math.max(msPerCall, 1e-6))))
  const samples: number[] = []
  for (let attempt = 0; samples.length < WINDOWS && attempt < 16; attempt++) {
    await settle()
    const w = measureWindow(fn, input, n)
    if (w.gcs === 0) samples.push(w.delta / n)
    else if (n > 1) n = Math.floor(n / 2)
    else return { bytesPerCall: w.delta + w.freed, gcFree: false, callsPerWindow: 1 } // one call GCs: the GC-corrected estimate
  }
  if (samples.length === 0) throw new Error('no GC-free window in 16 attempts')
  return { bytesPerCall: median(samples), gcFree: true, callsPerWindow: n }
}

async function calibrate(): Promise<CalibrationResult[]> {
  // FixedArray header (map, length) + JSArray (map, properties, elements, length).
  const arrayBytes = (n: number) => tagged * (n + 6)
  const ring: unknown[] = []
  const eightMB = () => {
    for (let i = 0; i < 1000; i++) ring[i & 7] = new Array(1000).fill(0)
    return ring
  }
  const cases: { name: string; fn: () => unknown; expected: number; forcedGcs?: number }[] = [
    { name: 'no allocation', fn: () => 0, expected: 0 },
    { name: 'Array(1000) of smis', fn: () => new Array(1000).fill(0), expected: arrayBytes(1000) },
    // ArrayBuffer backing stores are external memory; the wrapper objects add ~0.2%.
    { name: '64 KiB Uint8Array (off-heap)', fn: () => new Uint8Array(65536), expected: 65536 },
    { name: '8 MB per call', fn: eightMB, expected: 1000 * arrayBytes(1000) },
    // A window far larger than the young generation: checks the GC-corrected
    // accounting used when no window is GC-free.
    { name: '8 MB per call, forced GCs', fn: eightMB, expected: 1000 * arrayBytes(1000), forcedGcs: 100 },
  ]
  const out: CalibrationResult[] = []
  for (const c of cases) {
    const fn = () => c.fn()
    if (c.forcedGcs) {
      warmUp(fn, '')
      await settle()
      const w = measureWindow(fn, '', c.forcedGcs)
      out.push({ name: c.name, expected: c.expected, measured: (w.delta + w.freed) / c.forcedGcs, method: 'gc-corrected' })
    } else {
      const r = await measureAlloc(fn, '')
      out.push({ name: c.name, expected: c.expected, measured: r.bytesPerCall, method: r.gcFree ? 'gc-free' : 'gc-corrected' })
    }
  }
  return out
}

const outputLength = (r: unknown) => (typeof r === 'string' ? r.length : null)

async function leak(task: Extract<Task, { kind: 'leak' }>): Promise<LeakResult> {
  const fns = await Promise.all(task.subjects.map(load))
  const fixed = [
    ...htmlCorpus(loadDocuments())
      .filter((c) => c.html.length < 100_000)
      .map((c) => c.html),
    ...styleCorpus()
      .filter((c) => c.html.length < 100_000)
      .map((c) => c.html),
  ]
  // The warm-up and the measured run see different generated documents, so a
  // cache keyed by input that fills during the run shows as growth.
  const warmInputs = [...fixed, ...generatedDocuments(task.generated, task.seed)].map(flatten)
  const inputs = [...fixed, ...generatedDocuments(task.generated, task.measuredSeed)].map(flatten)
  // Calls go round-robin over the inputs, and over the subjects (configs).
  const callOn = (xs: string[], i: number) => fns[i % fns.length]!(xs[i % xs.length]!)
  const call = (i: number) => callOn(inputs, i)
  const tw = performance.now()
  for (let pass = 0; pass < 5 && performance.now() - tw < 5000; pass++) for (let i = 0; i < warmInputs.length * fns.length; i++) keep(callOn(warmInputs, i))
  keep(undefined)
  await settle()
  const base = heap()
  const code0 = codeBytes()
  const checkpoints: LeakResult['checkpoints'] = []
  let calls = 0
  const checkpoint = async () => {
    keep(undefined)
    await settle()
    checkpoints.push({ calls, growth: heap() - base, codeGrowth: codeBytes() - code0 })
  }
  const every = Math.ceil(task.maxCalls / 4)
  const t0 = performance.now()
  while (calls < task.maxCalls) {
    keep(call(calls))
    calls++
    const outOfTime = (calls & 63) === 0 && performance.now() - t0 > task.budgetMs
    if (calls % every === 0 || outOfTime) {
      await checkpoint()
      if (outOfTime) break
    }
  }
  const ms = performance.now() - t0
  if (checkpoints.at(-1)?.calls !== calls) await checkpoint()
  const last = checkpoints.at(-1)!
  const first = checkpoints[0]!
  return {
    calls,
    inputs: inputs.length,
    ms,
    checkpoints,
    growth: last.growth,
    codeGrowth: last.codeGrowth,
    lateGrowth: last.growth - last.codeGrowth - (first.growth - first.codeGrowth),
    lateCalls: last.calls - first.calls,
  }
}

async function retained(task: Extract<Task, { kind: 'retained' }>): Promise<RetainedResult> {
  const fn = await load(task.subject)
  // Warm up on small inputs so the measured call runs optimized code.
  for (const c of [...htmlCorpus([]), ...styleCorpus()].filter((c) => c.html.length < 100_000)) warmUp(fn, c.html)
  const input = flatten(findInput(task.case))
  keep(undefined)
  await settle()
  const rss0 = process.resourceUsage().maxRSS
  const code0 = codeBytes()
  const w = measureWindow(fn, input, 1)
  const codeGrowth = codeBytes() - code0
  const out = outputLength(sink)
  const maxRssGrowth = (process.resourceUsage().maxRSS - rss0) * 1024
  keep(undefined)
  await settle()
  return {
    case: task.case,
    inputLength: input.length,
    ms: w.ms,
    peak: w.high - codeGrowth,
    gcs: w.gcs,
    maxRssGrowth,
    retained: heap() - w.before - (codeBytes() - code0),
    outputLength: out,
  }
}

async function footprint(task: Extract<Task, { kind: 'footprint' }>): Promise<FootprintResult> {
  const input = htmlCorpus([]).find((c) => c.name === 'rich text')!.html
  await settle()
  const base = heap()
  const t0 = performance.now()
  // Ours: the module alone (dist/), and its sanitize() with the default config.
  const fn =
    task.subject.kind === 'ours' && task.subject.from
      ? (
          (m: import('./cases.ts').PublicApi) => (s: string) =>
            m.sanitize(s)
        )(await import(task.subject.from))
      : await load(task.subject)
  const importMs = performance.now() - t0
  await settle()
  const importHeap = heap() - base
  const t1 = performance.now()
  keep(fn(input))
  const firstCallMs = performance.now() - t1
  keep(undefined)
  await settle()
  const firstCallRetained = heap() - base
  let n = 0
  const t2 = performance.now()
  while (n < 1000 && performance.now() - t2 < 1000) {
    keep(fn(input))
    n++
  }
  return { importMs, importHeap, firstCallMs, firstCallRetained, nextCallsMs: (performance.now() - t2) / n }
}

const send = (msg: unknown) => new Promise<void>((r) => process.send!(msg, () => r()))

process.once('message', async (task: Task) => {
  try {
    switch (task.kind) {
      case 'calibrate':
        await send({ type: 'result', data: await calibrate() })
        break
      case 'alloc': {
        const fn = await load(task.subject)
        for (const name of task.cases) {
          try {
            const input = flatten(findInput(name))
            const r = await measureAlloc(fn, input)
            const out = fn(input)
            await send({
              type: 'result',
              data: {
                case: name,
                inputLength: input.length,
                outputLength: outputLength(out),
                twoByte: typeof out === 'string' && /[^\u0000-\u00ff]/.test(out),
                ...r,
              } satisfies AllocResult,
            })
          } catch (e) {
            await send({ type: 'error', case: name, message: String(e) })
          }
        }
        break
      }
      case 'leak':
        await send({ type: 'result', data: await leak(task) })
        break
      case 'retained':
        await send({ type: 'result', data: await retained(task) })
        break
      case 'footprint':
        await send({ type: 'result', data: await footprint(task) })
        break
      case 'throughput': {
        const fn = await load(task.subject)
        for (const name of task.cases) {
          try {
            const input = flatten(findInput(name))
            for (let i = 0; i < Math.min(50, task.maxIters); i++) keep(fn(input))
            let n = 0
            const t0 = performance.now()
            while (n < task.maxIters && (n === 0 || performance.now() - t0 < task.budgetMs)) {
              keep(fn(input))
              n++
            }
            await send({ type: 'result', data: { case: name, inputLength: input.length, msPerCall: (performance.now() - t0) / n } satisfies ThroughputResult })
          } catch (e) {
            await send({ type: 'error', case: name, message: String(e) })
          }
        }
        break
      }
    }
  } catch (e) {
    await send({ type: 'error', message: e instanceof Error ? `${e.name}: ${e.message}` : String(e) })
  }
  process.disconnect()
})
