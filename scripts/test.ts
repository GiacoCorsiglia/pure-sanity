// `pnpm test`: fetches the pinned suites, then runs the contract and
// implementation tests with Node's test runner (docs/TESTING.md, "The layers").
//   node scripts/test.ts [node --test arguments…]
import { existsSync, globSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fetchAll } from './fetch-suites.ts'

fetchAll()
const args = process.argv.slice(2)
const patterns = ['test/**/*.test.ts', 'src/implementation/**/*.test.ts'].filter((p) => globSync(p).length > 0)
const r = spawnSync(process.execPath, ['--test', ...args, ...(args.some((a) => !a.startsWith('-') && existsSync(a)) ? [] : patterns)], {
  stdio: 'inherit',
})
process.exit(r.status ?? 1)
