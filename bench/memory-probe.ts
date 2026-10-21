// Measurement process for `pnpm bench:memory`. bench/memory.ts forks one of
// these per measurement, so every number comes from a process that loaded
// only the implementation under test. It receives one task over IPC, sends
// back results and exits.
//
// "Heap" below is V8's used heap plus external memory: typed array backing
// stores (our buffers) live outside the JS heap, in external memory.

import v8 from 'node:v8'
import { ADVERSARIAL, CORPUS, CSS_ADVERSARIAL, CSS_CORPUS } from './corpus.ts'
import { implByName, isCss } from './memory-impls.ts'

export type Task =
  | { kind: 'calibrate' }
  | { kind: 'alloc'; impl: string; cases: string[] }
  | { kind: 'leak'; impl: string; maxCalls: number; budgetMs: number; generated: number; seed: number }
  | { kind: 'peak'; impl: string; case: string }
  | { kind: 'footprint'; impl: string; from?: string }

export interface AllocResult {
  case: string
  inputLength: number
  outputLength: number | null
  /** Median bytes allocated per call over GC-free windows, or the GC-corrected estimate when no window was GC-free. */
  bytesPerCall: number
  /** True when bytesPerCall comes from GC-free windows. */
  gcFree: boolean
  /** Without a GC-free window: the raw heap delta per call, a lower bound. */
  lowerBound: number | null
  callsPerWindow: number
  windows: number
}

export interface CalibrationResult {
  name: string
  expected: number
  measured: number
  method: 'gc-free' | 'gc-corrected'
  gcs: number
}

export interface LeakResult {
  calls: number
  inputs: number
  ms: number
  /** Heap after GC minus the post-warm-up baseline, at each checkpoint. */
  checkpoints: { calls: number; growth: number; codeGrowth: number }[]
  growth: number
  /** Part of growth that is JIT code (code and trusted spaces). */
  codeGrowth: number
}

export interface PeakResult {
  case: string
  inputLength: number
  ms: number
  /** Highest heap during the call, minus the baseline before it and JIT code compiled meanwhile. */
  peak: number
  gcs: number
  /** Growth of the process's peak RSS during the call. */
  maxRssGrowth: number
  /** Heap after the call and a GC, minus the baseline (both excluding JIT code). */
  retained: number
  /** JIT code compiled during the call (excluded from peak and retained). */
  codeGrowth: number
  outputLength: number | null
}

export interface FootprintResult {
  importMs: number
  importHeap: number
  firstCallMs: number
  steadyCallMs: number
}

const gc = globalThis.gc as () => void
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
// Results land here so V8 cannot optimize the calls away.
let sink: unknown

function heap(): number {
  const s = v8.getHeapStatistics()
  return s.used_heap_size + s.external_memory
}

type HeapStats = { usedHeapSize: number; externalMemory: number }
const total = (s: HeapStats) => s.usedHeapSize + s.externalMemory

// Full GCs with event-loop turns between them, so finalizers and weak
// references settle before a reading.
async function settle(): Promise<void> {
  for (let i = 0; i < 3; i++) {
    gc()
    await sleep(5)
  }
}

interface Window {
  before: number
  delta: number
  gcs: number
  /** Bytes freed by GCs during the window: delta + freed = bytes allocated. */
  freed: number
  /** Highest heap seen: before any GC in the window, or at its end. */
  high: number
  ms: number
}

// GCProfiler reports heap statistics before and after every GC in the
// window, synchronously: it both detects GCs and lets us add back what they
// freed. The heap only grows between GCs, so the highest reading is right
// before one of them or at the end.
function measureWindow(fn: (s: string) => unknown, input: string, n: number): Window {
  const prof = new v8.GCProfiler()
  prof.start()
  const before = heap()
  const t0 = performance.now()
  for (let i = 0; i < n; i++) sink = fn(input)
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

const WARM_MIN = 2
const WARM_MAX = 3000
const WARM_MS = 1000
const MAX_CALLS_PER_WINDOW = 20_000
// The forked process gets a 128 MB semi-space; aim to fill half of it.
const WINDOW_BYTES = 64 * 1024 * 1024
const WINDOW_MS = 500
const SAMPLES = 3

function warmUp(fn: (s: string) => unknown, input: string): number {
  const t0 = performance.now()
  let n = 0
  while (n < WARM_MAX && (n < WARM_MIN || performance.now() - t0 < WARM_MS)) {
    sink = fn(input)
    n++
  }
  return (performance.now() - t0) / n
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1]!

// Allocation per call: grow the window as far as the young generation allows,
// shrink it until no GC runs inside, and take the median of a few windows.
async function measureAlloc(fn: (s: string) => unknown, input: string) {
  const msPerCall = warmUp(fn, input)
  await settle()
  const pilotN = Math.max(1, Math.min(1000, Math.floor(50 / Math.max(msPerCall, 1e-6))))
  const pilot = measureWindow(fn, input, pilotN)
  const estimate = (pilot.delta + pilot.freed) / pilotN
  let n = Math.max(
    1,
    Math.min(
      MAX_CALLS_PER_WINDOW,
      Math.floor(WINDOW_BYTES / Math.max(estimate, 1)),
      Math.floor(WINDOW_MS / Math.max(msPerCall, 1e-6)),
    ),
  )
  const samples: number[] = []
  for (let attempt = 0; samples.length < SAMPLES && attempt < 16; attempt++) {
    await settle()
    const w = measureWindow(fn, input, n)
    if (w.gcs === 0) samples.push(w.delta / n)
    else if (n > 1) n = Math.floor(n / 2)
    else {
      // A single call GCs: report the GC-corrected estimate, and the raw
      // delta as a lower bound (a GC can only shrink the delta).
      return {
        bytesPerCall: w.delta + w.freed,
        gcFree: false,
        lowerBound: w.delta,
        callsPerWindow: 1,
        windows: 1,
      }
    }
  }
  return { bytesPerCall: median(samples), gcFree: true, lowerBound: null, callsPerWindow: n, windows: samples.length }
}

async function calibrate(): Promise<CalibrationResult[]> {
  const tagged = (process.config.variables as Record<string, unknown>).v8_enable_pointer_compression ? 4 : 8
  // FixedArray header (map, length) + JSArray (map, properties, elements, length).
  const arrayBytes = (n: number) => tagged * (n + 6)
  const ring: unknown[] = []
  const cases: { name: string; fn: () => unknown; expected: number; forceGcs?: number }[] = [
    { name: 'no allocation', fn: () => 0, expected: 0 },
    { name: 'Array(1000) of smis', fn: () => new Array(1000).fill(0), expected: arrayBytes(1000) },
    // ArrayBuffer backing stores are external memory; the wrapper objects add ~0.2%.
    { name: '64 KiB Uint8Array (off-heap)', fn: () => new Uint8Array(65536), expected: 65536 },
    {
      name: '1000 × Array(1000), 8 MB/call',
      fn: () => {
        for (let i = 0; i < 1000; i++) ring[i & 7] = new Array(1000).fill(0)
        return ring
      },
      expected: 1000 * arrayBytes(1000),
    },
    {
      // Same, with a window far larger than the young generation: checks the
      // GC-corrected accounting used when no window is GC-free.
      name: '1000 × Array(1000), forced GCs',
      fn: () => {
        for (let i = 0; i < 1000; i++) ring[i & 7] = new Array(1000).fill(0)
        return ring
      },
      expected: 1000 * arrayBytes(1000),
      forceGcs: 100,
    },
  ]
  const out: CalibrationResult[] = []
  for (const c of cases) {
    const fn = () => c.fn()
    if (c.forceGcs) {
      warmUp(fn, '')
      await settle()
      const w = measureWindow(fn, '', c.forceGcs)
      out.push({ name: c.name, expected: c.expected, measured: (w.delta + w.freed) / c.forceGcs, method: 'gc-corrected', gcs: w.gcs })
    } else {
      const r = await measureAlloc(fn, '')
      out.push({ name: c.name, expected: c.expected, measured: r.bytesPerCall, method: r.gcFree ? 'gc-free' : 'gc-corrected', gcs: r.gcFree ? 0 : 1 })
    }
  }
  return out
}

function findCase(name: string): string {
  const c = CORPUS.find((x) => x.name === name)
  if (c) return c.html
  const a = ADVERSARIAL.find((x) => x.name === name)
  if (a) return a.make()
  const css = CSS_CORPUS.find((x) => x.name === name)
  if (css) return css.css
  const cssA = CSS_ADVERSARIAL.find((x) => x.name === name)
  if (cssA) return cssA.make()
  throw new Error(`unknown case: ${name}`)
}

// Strings built by repeat() / concatenation are ropes until first read;
// flatten before any baseline so the flattening isn't charged to a call.
function flatten(s: string): string {
  sink = s.indexOf('\u0001')
  return s
}

const outputLength = (r: unknown) => (typeof r === 'string' ? r.length : null)

async function loadImpl(name: string, from?: string) {
  const fn = await implByName(name).load(from)
  if (!fn) throw new Error(`${name} is not implemented yet`)
  return fn
}

const LEAK_WARM_PASSES = 5
const LEAK_WARM_MS = 5000

// Compiled code and its metadata: grows while the JIT is still optimizing
// (new paths, deopt/reopt), which is not a leak in the code under test.
function codeBytes(): number {
  let n = 0
  for (const s of v8.getHeapSpaceStatistics()) {
    if (/^(code_space|code_large_object_space|trusted_space|trusted_large_object_space)$/.test(s.space_name)) n += s.space_used_size
  }
  return n
}

async function leak(task: Extract<Task, { kind: 'leak' }>): Promise<LeakResult> {
  const fn = await loadImpl(task.impl)
  const fc = (await import('fast-check')).default
  const { htmlArbitrary } = await import('../test/support/html-arbitrary.ts')
  const { cssArbitrary } = await import('../test/support/css-arbitrary.ts')
  const inputs = (
    isCss(implByName(task.impl).kind)
      ? [...CSS_CORPUS.filter((c) => c.css.length < 100_000).map((c) => c.css), ...fc.sample(cssArbitrary, { numRuns: task.generated, seed: task.seed })]
      : [...CORPUS.filter((c) => c.html.length < 100_000).map((c) => c.html), ...fc.sample(htmlArbitrary, { numRuns: task.generated, seed: task.seed })]
  ).map(flatten)
  // Warm-up passes: JIT, lazy tables and caches reach steady state first.
  const tw = performance.now()
  for (let pass = 0; pass < LEAK_WARM_PASSES && performance.now() - tw < LEAK_WARM_MS; pass++) for (const s of inputs) sink = fn(s)
  sink = undefined
  await settle()
  const base = heap()
  const code0 = codeBytes()
  const checkpoints: LeakResult['checkpoints'] = []
  const checkpoint = async () => {
    sink = undefined
    await settle()
    checkpoints.push({ calls, growth: heap() - base, codeGrowth: codeBytes() - code0 })
  }
  const every = Math.ceil(task.maxCalls / 4)
  const t0 = performance.now()
  let calls = 0
  while (calls < task.maxCalls) {
    sink = fn(inputs[calls % inputs.length]!)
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
  return { calls, inputs: inputs.length, ms, checkpoints, growth: last.growth, codeGrowth: last.codeGrowth }
}

async function peak(task: Extract<Task, { kind: 'peak' }>): Promise<PeakResult> {
  const fn = await loadImpl(task.impl)
  // Warm up on small inputs so the call measured below runs optimized code.
  const small = isCss(implByName(task.impl).kind) ? CSS_CORPUS.map((c) => c.css) : CORPUS.map((c) => c.html)
  for (const s of small.filter((s) => s.length < 100_000)) warmUp(fn, s)
  const input = flatten(findCase(task.case))
  sink = undefined
  await settle()
  const rss0 = process.resourceUsage().maxRSS
  const code0 = codeBytes()
  const w = measureWindow(fn, input, 1)
  const codeGrowth = codeBytes() - code0
  const out = outputLength(sink)
  const maxRssGrowth = (process.resourceUsage().maxRSS - rss0) * 1024
  sink = undefined
  await settle()
  const retained = heap() - w.before - (codeBytes() - code0)
  return {
    case: task.case,
    inputLength: input.length,
    ms: w.ms,
    peak: w.high - codeGrowth,
    gcs: w.gcs,
    maxRssGrowth,
    retained,
    codeGrowth,
    outputLength: out,
  }
}

async function footprint(task: Extract<Task, { kind: 'footprint' }>): Promise<FootprintResult> {
  const input = CORPUS.find((c) => c.name === 'rich text')!.html
  await settle()
  const base = heap()
  const t0 = performance.now()
  const fn = await loadImpl(task.impl, task.from)
  const importMs = performance.now() - t0
  await settle()
  const importHeap = heap() - base
  const t1 = performance.now()
  sink = fn(input)
  const firstCallMs = performance.now() - t1
  let n = 0
  const t2 = performance.now()
  while (n < 1000 && performance.now() - t2 < 1000) {
    sink = fn(input)
    n++
  }
  return { importMs, importHeap, firstCallMs, steadyCallMs: (performance.now() - t2) / n }
}

const send = (msg: unknown) => new Promise<void>((r) => process.send!(msg, () => r()))

process.once('message', async (task: Task) => {
  try {
    switch (task.kind) {
      case 'calibrate':
        await send({ type: 'result', data: await calibrate() })
        break
      case 'alloc': {
        const fn = await loadImpl(task.impl)
        for (const name of task.cases) {
          try {
            const input = flatten(findCase(name))
            const r = await measureAlloc(fn, input)
            const data: AllocResult = { case: name, inputLength: input.length, outputLength: outputLength(fn(input)), ...r }
            await send({ type: 'result', data })
          } catch (e) {
            await send({ type: 'error', case: name, message: String(e) })
          }
        }
        break
      }
      case 'leak':
        await send({ type: 'result', data: await leak(task) })
        break
      case 'peak':
        await send({ type: 'result', data: await peak(task) })
        break
      case 'footprint':
        await send({ type: 'result', data: await footprint(task) })
        break
    }
  } catch (e) {
    await send({ type: 'error', message: e instanceof Error ? `${e.name}: ${e.message}` : String(e) })
  }
  process.disconnect()
})
