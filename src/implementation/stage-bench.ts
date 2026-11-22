// Shared by the proof of concept's per-stage implementation benchmarks
// (`*.bench.ts` beside the code, `pnpm bench:impl`; docs/BENCHMARKING.md,
// "Contract and implementation benchmarks"). Never gated. Each stage is
// timed on the bench corpus: time per call, MB/s, and the calibrated score
// the speed gate uses, so runs on different machines compare.
//   node src/implementation/<dir>/<file>.bench.ts [--only <text>] [--json <path>]

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { parseArgs } from 'node:util'
import { score } from '../../bench/calibration.ts'
import { CORPUS, CSS_CORPUS, SIZE_SWEEP } from '../../bench/corpus.ts'

export const HTML_INPUTS = [...CORPUS, ...SIZE_SWEEP].map((c) => ({ name: c.name, input: c.html }))
export const CSS_INPUTS = CSS_CORPUS.map((c) => ({ name: c.name, input: c.css }))

export function runStages(file: string, stages: Record<string, (s: string) => unknown>, inputs: { name: string; input: string }[]): void {
  const { values } = parseArgs({ options: { only: { type: 'string' }, json: { type: 'string' } }, strict: true })
  const results: Record<string, { usPerCall: number; mbPerS: number; score: number }> = {}
  console.log(`# ${file}: time per call · MB/s · calibrated score\n`)
  for (const { name, input } of inputs) {
    console.log(`## ${name} (${(input.length / 1024).toFixed(1)} KB)`)
    void input.indexOf('\u0001') // flatten
    for (const [stage, fn] of Object.entries(stages)) {
      const key = `${stage} / ${name}`
      if (values.only && !key.includes(values.only)) continue
      const s = score(() => fn(input))
      let n = 0
      const t0 = performance.now()
      while (n < 3 || (performance.now() - t0 < 300 && n < 100_000)) {
        fn(input)
        n++
      }
      const us = ((performance.now() - t0) / n) * 1000
      results[key] = { usPerCall: us, mbPerS: input.length / us, score: s }
      console.log(`${stage.padEnd(52)} ${us.toFixed(1).padStart(10)} µs ${(input.length / us).toFixed(1).padStart(8)} MB/s ${s.toPrecision(3).padStart(9)}`)
    }
  }
  if (values.json) {
    mkdirSync(dirname(values.json), { recursive: true })
    writeFileSync(values.json, `${JSON.stringify({ file, node: process.version, results }, null, 2)}\n`)
  }
}
