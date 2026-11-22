// Rewrites test/baselines/*.json from the current results (docs/TESTING.md,
// "Baselines"). Use it only for an intended change, with the reason in the
// commit. Run it on whole files: a file run with a name filter writes only
// the cases it ran.
//   node scripts/baseline.ts [test files…]     (default: every test)
import { runTests } from './test.ts'

process.exit(runTests(process.argv.slice(2), { ...process.env, PURE_SANITY_BASELINE: 'write' }))
