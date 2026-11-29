// What CI runs, so every job can be run locally the same way
// (docs/TESTING.md and docs/BENCHMARKING.md, "CI"). The workflow only sets up
// Node and pnpm and calls `node scripts/ci.ts <job>`.
//   node scripts/ci.ts plan                  on a pull request (PLAN_BASE, PLAN_HEAD): code=false to $GITHUB_OUTPUT if it changes only docs
//   node scripts/ci.ts check                 format, lint, typecheck, build, test
//   node scripts/ci.ts package-oldest-node   build, then the package tests on Node 22.12
//   node scripts/ci.ts properties-weekly     the properties, random seed (printed), more runs
//   node scripts/ci.ts oracles               build, then the browser oracles (fixed seed, small budgets)
//   node scripts/ci.ts oracles-weekly        the same, random seed (printed), more runs
//   node scripts/ci.ts gates                 build, every benchmark gate (pnpm bench --check)
//   node scripts/ci.ts speed-weekly          the speed gate: head vs the proof of concept (bench/speed-reference.json)
//   node scripts/ci.ts bench-weekly          the library comparison and the full memory report, to bench/results/
//   node scripts/ci.ts bench-reference       re-measure the references (bench/*-baseline.json) on this machine
//
// Every test blocks (the rewrite's gating list went at M6), and every
// benchmark gate but the calibrated speed scores (REPORT_ONLY below).
import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { runTests } from './test.ts'

function run(cmd: string, ...args: string[]): void {
  console.log(`\n$ ${[cmd, ...args].join(' ')}`)
  const r = spawnSync(cmd, args, { stdio: 'inherit', shell: process.platform === 'win32' })
  if (r.status !== 0) process.exit(r.status ?? 1)
}

// Gates that only report (docs/BENCHMARKING.md, "The rewrite"): during the
// rewrite, every gate until M5b. Since then only the calibrated speed gate:
// PR #31 replaced it with the same-runner gate in speed-weekly, because a
// score calibrated on one CI machine and compared on another moves by up to
// 3x between runs.
const REPORT_ONLY: string[] = ['speed']

/** Runs test files through scripts/test.ts, exiting on failure. */
function tests(label: string, patterns: string[], node?: string[]): void {
  console.log(`\n$ tests: ${patterns.join(' ')}${node ? ` (with ${node.join(' ')})` : ''}`)
  const status = runTests([], process.env, { label, patterns, fetch: false, ...(node ? { node } : {}) })
  if (status !== 0) process.exit(status)
}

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
  tests('Oracles', ['oracles/*.test.ts'])
}

/**
 * Whether a changed file can't affect any job: Markdown, except
 * docs/SPEC.md, which the tests read (its appendix and section list).
 */
export const docsOnly = (file: string): boolean => file.endsWith('.md') && file !== 'docs/SPEC.md'

const JOBS: Record<string, () => void> = {
  // On a pull request, whether the rest of CI runs: not when every changed
  // file is docsOnly. Any other event (no PLAN_BASE) runs everything.
  plan() {
    const base = process.env.PLAN_BASE
    const head = process.env.PLAN_HEAD
    let code = true
    if (base && head) {
      const files = execFileSync('git', ['diff', '--name-only', `${base}...${head}`], { encoding: 'utf8' })
        .split('\n')
        .filter(Boolean)
      console.log(`changed:\n${files.map((f) => `  ${docsOnly(f) ? 'docs' : 'code'}  ${f}`).join('\n')}`)
      code = files.length === 0 || !files.every(docsOnly)
    }
    console.log(`code=${code}${code ? '' : ' (docs only: the other jobs are skipped)'}`)
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `code=${code}\n`)
  },
  check() {
    run('pnpm', 'check')
    run('pnpm', 'typecheck')
    run('pnpm', 'build')
    run(process.execPath, 'scripts/test.ts')
  },
  'package-oldest-node'() {
    run('pnpm', 'build')
    // The oldest Node package.json supports, fetched by npx (the `node` package), so this runs the same locally.
    tests('Package, Node 22.12', ['test/package/package.test.ts'], ['npx', '--yes', 'node@22.12.0', '--experimental-strip-types', '--no-warnings'])
  },
  'properties-weekly'() {
    // One seed for the whole run, printed, so a failure reruns with FC_SEED=<it>.
    process.env.FC_SEED ??= String((Math.random() * 2 ** 31) | 0)
    process.env.FC_RUNS ??= '5000'
    console.log(`FC_SEED=${process.env.FC_SEED} FC_RUNS=${process.env.FC_RUNS}`)
    tests('Properties, weekly', ['test/properties/*.test.ts'])
  },
  oracles() {
    oracles()
  },
  'oracles-weekly'() {
    process.env.FC_SEED ??= String((Math.random() * 2 ** 31) | 0)
    process.env.FC_RUNS ??= '2000'
    console.log(`FC_SEED=${process.env.FC_SEED} FC_RUNS=${process.env.FC_RUNS}`)
    oracles()
  },
  gates() {
    run(process.execPath, 'bench/run.ts', '--check', '--json', ...(REPORT_ONLY.length ? ['--report-only', REPORT_ONLY.join(',')] : []))
  },
  'speed-weekly'() {
    // The speed gate (decided on PR #31): head against the proof of concept
    // on this runner, 5 repeats, no case more than 5% slower than its ratio
    // in bench/speed-reference.json and none past its 1.4x ceiling.
    run(process.execPath, 'bench/diff.ts', '--base', 'poc', '--repeats', '5', '--reference', 'bench/speed-reference.json', '--check')
  },
  'bench-weekly'() {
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
