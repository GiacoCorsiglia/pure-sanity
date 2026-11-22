// What CI runs, so every job can be run locally the same way
// (docs/TESTING.md and docs/BENCHMARKING.md, "CI"). The workflow only sets up
// Node and pnpm and calls `node scripts/ci.ts <job>`.
//   node scripts/ci.ts check                 typecheck, build, test
//   node scripts/ci.ts package-oldest-node   build, then the package tests on Node 22.12
//   node scripts/ci.ts properties-nightly    the properties, random seed (printed), more runs
//   node scripts/ci.ts oracles               build, then the browser oracles (fixed seed, small budgets)
//   node scripts/ci.ts oracles-nightly       the same, random seed (printed), more runs
//   node scripts/ci.ts gates                 build, every benchmark gate (pnpm bench --check)
//   node scripts/ci.ts bench-diff            head vs base speed report; never fails on a slowdown
//   node scripts/ci.ts bench-nightly         the library comparison and the full memory report, to bench/results/
//   node scripts/ci.ts bench-reference       re-measure the references (bench/*-baseline.json) on this machine
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

function run(cmd: string, ...args: string[]): void {
  console.log(`\n$ ${[cmd, ...args].join(' ')}`)
  const r = spawnSync(cmd, args, { stdio: 'inherit', shell: process.platform === 'win32' })
  if (r.status !== 0) process.exit(r.status ?? 1)
}

// Gates that only report during the rewrite (docs/BENCHMARKING.md, "The
// rewrite"): empty until M0, then every gate but the parser complexity
// cases (from M2), and empty again at M5b.
const REPORT_ONLY: string[] = []

// The oracles job runs in Playwright's image (docs/TESTING.md, "CI"); its tag must be the pinned version, or the
// browsers it ships aren't the ones this playwright drives.
function oracles(): void {
  const pinned = (JSON.parse(readFileSync('package.json', 'utf8')) as { devDependencies: Record<string, string> }).devDependencies.playwright
  const images = [...readFileSync('.github/workflows/ci.yml', 'utf8').matchAll(/mcr\.microsoft\.com\/playwright:v([^\s-]+)-/g)].map((m) => m[1])
  if (images.length === 0 || images.some((v) => v !== pinned)) {
    console.error(`the workflow's Playwright image (${images.join(', ') || 'none'}) is not the pinned playwright ${pinned}`)
    process.exit(1)
  }
  run('pnpm', 'build')
  run(process.execPath, '--test', 'oracles/*.test.ts')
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
  'properties-nightly'() {
    // One seed for the whole run, printed, so a failure reruns with FC_SEED=<it>.
    process.env.FC_SEED ??= String((Math.random() * 2 ** 31) | 0)
    process.env.FC_RUNS ??= '5000'
    console.log(`FC_SEED=${process.env.FC_SEED} FC_RUNS=${process.env.FC_RUNS}`)
    run(process.execPath, '--test', 'test/properties/*.test.ts')
  },
  oracles() {
    process.env.ORACLE_SURVEY ??= '8' // TEMPORARY while calibrating Firefox and WebKit on this PR's CI
    oracles()
  },
  'oracles-nightly'() {
    process.env.FC_SEED ??= String((Math.random() * 2 ** 31) | 0)
    process.env.FC_RUNS ??= '2000'
    console.log(`FC_SEED=${process.env.FC_SEED} FC_RUNS=${process.env.FC_RUNS}`)
    oracles()
  },
  gates() {
    run(process.execPath, 'bench/run.ts', '--check', '--json', ...(REPORT_ONLY.length ? ['--report-only', REPORT_ONLY.join(',')] : []))
  },
  'bench-diff'() {
    run(process.execPath, 'bench/diff.ts', '--json')
  },
  'bench-nightly'() {
    run('pnpm', 'build')
    run(process.execPath, 'bench/compare.ts', '--json')
    run(process.execPath, 'bench/run.ts', '--gates', 'memory', '--json')
  },
  'bench-reference'() {
    run(process.execPath, 'bench/run.ts', '--check', '--update-baseline', '--json')
    run(process.execPath, 'scripts/bench-impl.ts', '--json', 'bench/results/impl')
    // Also in the log, so they can be committed without downloading the artifact.
    for (const f of ['bench/speed-baseline.json', 'bench/size-baseline.json']) console.log(`\n${f}:\n${readFileSync(f, 'utf8')}`)
  },
}

const job = process.argv[2]
const fn = job ? JOBS[job] : undefined
if (!fn) {
  console.error(`usage: node scripts/ci.ts <${Object.keys(JOBS).join('|')}>`)
  process.exit(2)
}
fn()
