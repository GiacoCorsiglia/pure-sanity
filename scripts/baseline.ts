// Rewrites test/baselines/*.json from the current results (docs/TESTING.md,
// "Baselines"). Use it only for an intended change, with the reason in the
// commit. Run it on whole files: a file run with a name filter writes only
// the cases it ran.
//   node scripts/baseline.ts [test files…]     (default: every contract test)
import { spawnSync } from 'node:child_process'
import { fetchAll } from './fetch-suites.ts'

fetchAll()
const files = process.argv.slice(2)
const r = spawnSync(process.execPath, ['--test', ...(files.length > 0 ? files : ['test/**/*.test.ts'])], {
  stdio: 'inherit',
  env: { ...process.env, PURE_SANITY_BASELINE: 'write' },
})
process.exit(r.status ?? 1)
