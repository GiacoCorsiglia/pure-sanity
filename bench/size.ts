// The bundle-size gate (docs/BENCHMARKING.md, "Bundle size"): dist/index.js
// bundled alone with rolldown, minified and gzipped, within 0.95–1.05 × the
// reference in bench/size-baseline.json. Raw and minified sizes are reported.
// Run by bench/run.ts after `pnpm build`; `node bench/size.ts` runs it alone.

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { bytes, finish, gateOptions, ROOT, table, writeResults } from './support.ts'

const BASELINE = new URL('size-baseline.json', import.meta.url)
const KEY = 'dist/index.js, minified + gzipped'
export const MAX = 1.05
export const MIN = 0.95

async function bundle(input: string, minify: boolean): Promise<string> {
  const { Rolldown } = await import('vite-plus/pack')
  const r = await Rolldown.build({ input, write: false, logLevel: 'silent', output: { format: 'esm', minify } })
  // Every chunk and asset: a split bundle (a dynamic import) ships all of them.
  return r.output.map((o) => (o.type === 'chunk' ? o.code : typeof o.source === 'string' ? o.source : Buffer.from(o.source).toString('latin1'))).join('\n')
}

if (import.meta.main) {
  const opts = gateOptions()
  const entry = `${ROOT}dist/index.js`
  if (!existsSync(entry)) throw new Error('dist/index.js is missing: run `pnpm build` first')
  const raw = Buffer.byteLength(await bundle(entry, false))
  const min = await bundle(entry, true)
  const sizes = { raw, minified: Buffer.byteLength(min), gzipped: gzipSync(min, { level: 9 }).length }
  const reference = JSON.parse(readFileSync(BASELINE, 'utf8')) as Record<string, number>
  const ref = reference[KEY]
  const failures: { what: string }[] = []
  console.log('# Bundle size\n')
  console.log(
    table(
      ['dist/index.js', 'raw', 'minified', 'minified + gzipped (gated)', 'reference', 'limits'],
      [
        [
          'bundled alone (rolldown)',
          bytes(sizes.raw),
          bytes(sizes.minified),
          `${sizes.gzipped} B`,
          ref === undefined ? '—' : `${ref} B`,
          ref === undefined ? '—' : `${Math.ceil(ref * MIN)}–${Math.floor(ref * MAX)} B`,
        ],
      ],
    ),
  )
  if (ref === undefined) failures.push({ what: `no "${KEY}" reference in bench/size-baseline.json` })
  else if (sizes.gzipped > ref * MAX) failures.push({ what: `${sizes.gzipped} B > ${MAX} × the reference ${ref} B` })
  else if (sizes.gzipped < ref * MIN) failures.push({ what: `${sizes.gzipped} B < ${MIN} × the reference ${ref} B: lower the reference to keep the saving` })
  for (const key of Object.keys(reference)) if (key !== KEY) failures.push({ what: `${key}: a reference with no case` })
  if (opts.updateBaseline) {
    writeFileSync(BASELINE, `${JSON.stringify({ [KEY]: sizes.gzipped }, null, 2)}\n`)
    console.log(`\nWrote bench/size-baseline.json (${sizes.gzipped} B)`)
  } else finish('size', opts, failures, 'An intended change? `pnpm bench --gates size --check --update-baseline`, and commit the reference with the reason.')
  writeResults(opts.json, 'size', { sizes, reference })
}
