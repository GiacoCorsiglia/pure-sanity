// What CI runs, so every job can be run locally the same way
// (docs/TESTING.md and docs/BENCHMARKING.md, "CI"). The workflow only sets up
// Node and pnpm and calls `node scripts/ci.ts <job>`.
//   node scripts/ci.ts check                 typecheck, build, test
//   node scripts/ci.ts package-oldest-node   build, then the package tests on Node 22.12
import { spawnSync } from 'node:child_process'

function run(cmd: string, ...args: string[]): void {
  console.log(`\n$ ${[cmd, ...args].join(' ')}`)
  const r = spawnSync(cmd, args, { stdio: 'inherit', shell: process.platform === 'win32' })
  if (r.status !== 0) process.exit(r.status ?? 1)
}

const JOBS: Record<string, () => void> = {
  check() {
    run('pnpm', 'typecheck')
    run('pnpm', 'build')
    run(process.execPath, 'scripts/test.ts')
  },
  'package-oldest-node'() {
    run('pnpm', 'build')
    // The oldest Node package.json supports, fetched by npx (the `node` package), so this runs the same locally.
    run('npx', '--yes', 'node@22.12.0', '--experimental-strip-types', '--no-warnings', '--test', 'test/package/package.test.ts')
  },
}

const job = process.argv[2]
const fn = job ? JOBS[job] : undefined
if (!fn) {
  console.error(`usage: node scripts/ci.ts <${Object.keys(JOBS).join('|')}>`)
  process.exit(2)
}
fn()
