// The speed gate (docs/BENCHMARKING.md, "Speed"): every case's calibrated
// score ≤ 2 × its reference in bench/speed-baseline.json. Run by bench/run.ts
// in its own process; `node --expose-gc bench/speed.ts [gate options]` runs it alone.

import { readFileSync, writeFileSync } from 'node:fs'
import * as api from '../src/index.ts'
import { loadDocuments } from '../scripts/fetch-documents.ts'
import { calibrationWorkload, score } from './calibration.ts'
import { speedCases } from './cases.ts'
import { finish, flatten, gateOptions, ms, table, writeResults } from './support.ts'

/** Allowed slowdown over the reference score (CI machines differ in more than speed). */
export const SLACK = 2
const BASELINE = new URL('speed-baseline.json', import.meta.url)

/** Time per call in ms, best of a few short runs (for the reported throughput only). */
function msPerCall(fn: () => unknown): number {
  let n = 1
  for (;;) {
    const t0 = performance.now()
    for (let i = 0; i < n; i++) fn()
    const t = performance.now() - t0
    if (t >= 20) return t / n
    n *= 2
  }
}

if (import.meta.main) {
  const opts = gateOptions()
  const cases = speedCases(api, loadDocuments()).filter((c) => !opts.only || c.key.includes(opts.only))
  const reference = JSON.parse(readFileSync(BASELINE, 'utf8')) as Record<string, number>
  const scores: Record<string, number> = {}
  const failures: { what: string }[] = []
  const rows: string[][] = []
  console.log(`# Speed: score = time per call ÷ calibration time per call; limit = reference × ${SLACK}\n`)
  for (const c of cases) {
    const input = flatten(c.input)
    const ref = reference[c.key]
    let got: number
    try {
      got = scores[c.key] = score(() => c.fn(input))
    } catch (e) {
      // A case that throws (a stub, a bug) fails on its own; the others still run.
      const message = e instanceof Error ? e.message : String(e)
      rows.push([c.key, 'threw', ref === undefined ? '—' : (ref * SLACK).toPrecision(3), 'FAIL'])
      console.log(`${c.key.padEnd(72)} threw: ${message}`)
      failures.push({ what: `${c.key}: threw: ${message}` })
      continue
    }
    const verdict = ref === undefined ? 'no reference' : got > ref * SLACK ? 'FAIL' : 'ok'
    rows.push([c.key, got.toPrecision(3), ref === undefined ? '—' : (ref * SLACK).toPrecision(3), verdict])
    console.log(`${c.key.padEnd(72)} ${got.toPrecision(3).padStart(9)} ${ref === undefined ? '' : (ref * SLACK).toPrecision(3).padStart(9)} ${verdict}`)
    if (verdict === 'FAIL') failures.push({ what: `${c.key}: score ${got.toPrecision(3)} > limit ${(ref! * SLACK).toPrecision(3)}` })
    if (verdict === 'no reference') failures.push({ what: `${c.key}: no reference in bench/speed-baseline.json` })
  }
  const caseKeys = new Set(cases.map((c) => c.key))
  if (!opts.only) for (const key of Object.keys(reference)) if (!caseKeys.has(key)) failures.push({ what: `${key}: a reference with no case` })

  // Reported, not gated: the targets (docs/FINDINGS.md, "Targets").
  const byKey = new Map(cases.map((c) => [c.key, c]))
  const rich = byKey.get('sanitize default / rich text')
  const plain = byKey.get('sanitize default / plain text')
  const targets: Record<string, unknown> = {}
  if (rich && plain && 'sanitize default / rich text' in scores && 'sanitize default / plain text' in scores) {
    const richMs = msPerCall(() => rich.fn(rich.input))
    const plainMs = msPerCall(() => plain.fn(plain.input))
    const floorMs = msPerCall(() => plain.input.indexOf('<'))
    targets.richTextMBps = rich.input.length / 1e3 / richMs
    targets.plainTextOverIndexOf = plainMs / floorMs
    console.log('\n## Targets (reported, not gated)\n')
    console.log(
      table(
        ['target', 'goal', 'measured'],
        [
          ['rich text, sanitize default', '50–100 MB/s', `${(targets.richTextMBps as number).toFixed(1)} MB/s (${ms(richMs)} per call)`],
          ['plain text, sanitize default', "near indexOf('<')", `${(targets.plainTextOverIndexOf as number).toFixed(0)}× indexOf (${ms(plainMs)} per call)`],
        ],
      ),
    )
  }
  keepCalibration()

  if (opts.updateBaseline && !opts.only && failures.some((f) => f.what.includes(': threw: '))) {
    console.log('\nNot writing bench/speed-baseline.json: some cases threw.')
    finish('speed', opts, failures, '')
  } else if (opts.updateBaseline && !opts.only) {
    const rounded = Object.fromEntries(Object.entries(scores).map(([k, v]) => [k, Number(v.toPrecision(3))]))
    writeFileSync(BASELINE, `${JSON.stringify(rounded, null, 2)}\n`)
    console.log(`\nWrote bench/speed-baseline.json (${Object.keys(rounded).length} references)`)
  } else finish('speed', opts, failures, 'An intended change? `pnpm bench --check --update-baseline` on CI (bench-reference), commit with the reason.')
  writeResults(opts.json, 'speed', { slack: SLACK, scores, reference, targets, rows })
}

// The calibration's time per call, for the record.
function keepCalibration(): void {
  console.log(`\nCalibration workload: ${ms(msPerCall(calibrationWorkload))} per call.`)
}
