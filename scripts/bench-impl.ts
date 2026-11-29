// `pnpm bench:impl`: the implementation benchmarks, src/implementation/**/*.bench.ts,
// each in its own process (docs/BENCHMARKING.md, "Contract and implementation
// benchmarks"). Never gated. The runner only finds and spawns them; it
// imports nothing from src/. A file may read BENCH_ONLY (a case filter) and
// BENCH_JSON (a path to write its results to) from the environment, and
// ignore them; none is an error, since a rewrite can delete them all.
//   node scripts/bench-impl.ts [--only <text>] [--json <dir>]
import { spawnSync } from 'node:child_process'
import { globSync } from 'node:fs'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: { only: { type: 'string' }, json: { type: 'string' } }, strict: true })
const files = globSync('src/implementation/**/*.bench.ts').sort()
let failed = 0
for (const file of files) {
  const name = file
    .replace(/^src\/implementation\//, '')
    .replace(/\.bench\.ts$/, '')
    .replace(/\//g, '-')
  const env = {
    ...process.env,
    ...(values.only === undefined ? {} : { BENCH_ONLY: values.only }),
    ...(values.json === undefined ? {} : { BENCH_JSON: `${values.json.replace(/\/?$/, '/')}${name}.json` }),
  }
  const r = spawnSync(process.execPath, ['--expose-gc', file], { stdio: 'inherit', env })
  if (r.status !== 0) failed++
  console.log()
}
console.log(files.length === 0 ? 'No implementation benchmark files.' : `${files.length} implementation benchmark files, ${failed} failed.`)
process.exitCode = failed ? 1 : 0
