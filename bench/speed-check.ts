// Speed regression gate for the public API: `pnpm bench --check`.
// See docs/ARCHITECTURE.md, "Verification" ("Speed and complexity gates").
//
// Absolute times vary 2–3× between CI machines and with load on one machine,
// so each case is timed relative to a calibration workload run in the same
// process, interleaved with it: a fixed pure-JS scanner (string scanning,
// typed-array writes, Map lookups, string building: the operations a
// sanitizer is made of) that shares no code with ours. A machine twice as
// slow is about twice as slow on both. The score is the median of
// `SAMPLES` per-sample ratios (case time per call ÷ calibration time per
// call); the limit per case is the score measured on the reference machine
// × `SLACK`.

// Fixed input for the calibration workload: markup-like text, 32 KB.
const CALIBRATION_INPUT = '<p class="x">Hello <b>world</b> &amp; <a href="https://e.com/?a=1">link</a> more text.</p>\n'
  .repeat(400)
const NAMES = new Map(['p', 'b', 'a', 'i', 'div', 'span', 'class', 'href'].map((n, i) => [n, i]))
const calibrationOut = new Int32Array(CALIBRATION_INPUT.length)

/** A tag-name/attribute scanner that builds an escaped copy of its input. */
export function calibrationWorkload(): number {
  const s = CALIBRATION_INPUT
  const parts: string[] = []
  let known = 0
  let start = 0
  let n = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    calibrationOut[n++] = c
    if (c === 0x3c /* < */ || c === 0x20 || c === 0x3d /* = */) {
      let j = i + 1
      if (s.charCodeAt(j) === 0x2f) j++
      let k = j
      while (k < s.length) {
        const d = s.charCodeAt(k) | 0x20
        if (d < 0x61 || d > 0x7a) break
        k++
      }
      if (k > j && NAMES.has(s.slice(j, k).toLowerCase())) known++
    } else if (c === 0x26 /* & */) {
      parts.push(s.slice(start, i), '&amp;')
      start = i + 1
    }
  }
  parts.push(s.slice(start))
  return parts.join('').length + known + calibrationOut[n - 1]!
}

const SAMPLES = 9
const SAMPLE_MS = 40
/** Allowed slowdown over the reference score (CI machines differ in more than speed). */
export const SLACK = 2

/** Calls per sample so that one sample of `fn` takes about `SAMPLE_MS`. */
function callsFor(fn: () => unknown): number {
  let n = 1
  for (;;) {
    const t0 = performance.now()
    for (let i = 0; i < n; i++) fn()
    const ms = performance.now() - t0
    if (ms >= SAMPLE_MS / 4) return Math.max(1, Math.round((n * SAMPLE_MS) / ms))
    n *= 2
  }
}

function timePerCall(fn: () => unknown, n: number): number {
  const t0 = performance.now()
  for (let i = 0; i < n; i++) fn()
  return (performance.now() - t0) / n
}

/** Median over interleaved samples of (time per call of `fn`) ÷ (time per calibration call). */
export function score(fn: () => unknown): number {
  for (let i = 0; i < 20; i++) fn(), calibrationWorkload()
  const nCase = callsFor(fn)
  const nCal = callsFor(calibrationWorkload)
  const ratios: number[] = []
  for (let s = 0; s < SAMPLES; s++) ratios.push(timePerCall(fn, nCase) / timePerCall(calibrationWorkload, nCal))
  ratios.sort((a, b) => a - b)
  return ratios[SAMPLES >> 1]!
}
