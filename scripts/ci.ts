// What CI runs, so every job can be run locally the same way
// (docs/TESTING.md and docs/BENCHMARKING.md, "CI"). The workflow only sets up
// Node and pnpm and calls `node scripts/ci.ts <job>`.
//   node scripts/ci.ts check                 typecheck, build, test
//   node scripts/ci.ts package-oldest-node   build, then the package tests on Node 22.12
//   node scripts/ci.ts properties-nightly    the properties, random seed (printed), more runs
//   node scripts/ci.ts oracles               build, then the browser oracles (fixed seed, small budgets)
//   node scripts/ci.ts oracles-nightly       the same, random seed (printed), more runs
//   node scripts/ci.ts gates                 build, every benchmark gate (pnpm bench --check)
//   node scripts/ci.ts bench-diff            head vs base (reports), and until M6 the speed gate: head vs the proof of concept
//   node scripts/ci.ts bench-nightly         the library comparison and the full memory report, to bench/results/
//   node scripts/ci.ts bench-reference       re-measure the references (bench/*-baseline.json) on this machine
//   node scripts/ci.ts overlay               head's tests and benchmarks on the proof of concept's src/; only reports
//
// During the rewrite (docs/TESTING.md, "During the rewrite") the test jobs
// gate only what test/milestones.json lists, and the benchmark gates only
// reported until M5b (REPORT_ONLY below).
import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fetchPoc } from './poc.ts'
import { runTests } from './test.ts'

function run(cmd: string, ...args: string[]): void {
  console.log(`\n$ ${[cmd, ...args].join(' ')}`)
  const r = spawnSync(cmd, args, { stdio: 'inherit', shell: process.platform === 'win32' })
  if (r.status !== 0) process.exit(r.status ?? 1)
}

// Gates that only report during the rewrite (docs/BENCHMARKING.md, "The
// rewrite"): every gate from M0, every gate but the parser complexity
// cases from M2 (complexity:sanitize instead of complexity), and from M5b
// every gate but speed. The rewrite is about 1.4× slower than the proof of
// concept on `sanitize()` (`bench/diff.ts --base poc`), over the 2× limit on
// CI's calibration; speed gates with the PR that closes that gap (decided
// on PR #30).
const REPORT_ONLY: string[] = ['speed']

/**
 * Whether head against the proof of concept blocks (bench-diff). Off while
 * the speed work closes the gap; then speed leaves REPORT_ONLY too.
 */
const SPEED_GATE = false

/** Like run(), but a failure is only reported. */
function report(cmd: string, ...args: string[]): void {
  console.log(`\n$ ${[cmd, ...args].join(' ')}`)
  const r = spawnSync(cmd, args, { stdio: 'inherit', shell: process.platform === 'win32' })
  if (r.status !== 0) console.log(`(exit ${r.status}: only reported)`)
}

/** Runs test files through scripts/test.ts (so test/milestones.json decides what gates), exiting on failure. */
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

const JOBS: Record<string, () => void> = {
  check() {
    run('pnpm', 'typecheck')
    run('pnpm', 'build')
    run(process.execPath, 'scripts/test.ts')
  },
  'package-oldest-node'() {
    run('pnpm', 'build')
    // The oldest Node package.json supports, fetched by npx (the `node` package), so this runs the same locally.
    tests('Package, Node 22.12', ['test/package/package.test.ts'], ['npx', '--yes', 'node@22.12.0', '--experimental-strip-types', '--no-warnings'])
  },
  'properties-nightly'() {
    // One seed for the whole run, printed, so a failure reruns with FC_SEED=<it>.
    process.env.FC_SEED ??= String((Math.random() * 2 ** 31) | 0)
    process.env.FC_RUNS ??= '5000'
    console.log(`FC_SEED=${process.env.FC_SEED} FC_RUNS=${process.env.FC_RUNS}`)
    tests('Properties, nightly', ['test/properties/*.test.ts'])
  },
  oracles() {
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
    run(process.execPath, 'bench/diff.ts', '--repeats', '3', '--json')
    // Until M6, the speed gate (decided on PR #31): head against the proof
    // of concept on this runner, 5 repeats (docs/REWRITE.md, M6). First the
    // procedure on the proof of concept against itself, which must pass.
    run(process.execPath, 'bench/diff.ts', '--head', 'poc', '--base', 'poc', '--repeats', '5', '--check')
    const poc = ['bench/diff.ts', '--base', 'poc', '--repeats', '5', '--check']
    if (SPEED_GATE) run(process.execPath, ...poc)
    else report(process.execPath, ...poc)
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
  overlay() {
    overlay()
  },
}

// The overlay job (docs/TESTING.md, "During the rewrite"): head's test/ and
// bench/ against the proof of concept's src/ (the oracles stay in their own
// job, which needs the browsers' image). It runs in a
// worktree of HEAD (so committed changes only), never touching this
// checkout's src/, and only reports: a failure here is a test or benchmark
// that disagrees with the proof of concept, to tell apart from a rewrite bug.
function overlay(): void {
  const root = resolve(import.meta.dirname, '..')
  const dir = join(root, '.cache', 'overlay')
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'inherit' })
  if (existsSync(dir)) git('worktree', 'remove', '--force', dir)
  mkdirSync(join(root, '.cache'), { recursive: true })
  git('worktree', 'add', '--detach', '--force', dir, 'HEAD')
  process.on('exit', () => execFileSync('git', ['worktree', 'remove', '--force', dir], { cwd: root, stdio: 'ignore' }))
  const sha = fetchPoc(root)
  execFileSync('git', ['checkout', sha, '--', 'src/'], { cwd: dir, stdio: 'inherit' })
  // Share the installed packages and the fetched suites and documents.
  symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'), 'dir')
  mkdirSync(join(root, '.cache', 'suites'), { recursive: true })
  mkdirSync(join(root, '.cache', 'bench'), { recursive: true })
  mkdirSync(join(dir, '.cache'), { recursive: true })
  for (const d of ['suites', 'bench']) symlinkSync(join(root, '.cache', d), join(dir, '.cache', d), 'dir')
  const step = (what: string, cmd: string, ...args: string[]): string => {
    console.log(`\n$ (overlay) ${[cmd, ...args].join(' ')}`)
    const r = spawnSync(cmd, args, { cwd: dir, stdio: 'inherit', env: { ...process.env, PURE_SANITY_GATE: 'all' }, shell: process.platform === 'win32' })
    return `| ${what} | ${r.status === 0 ? 'pass' : `fail (exit ${r.status ?? r.signal})`} |`
  }
  const rows = [
    step('build', 'pnpm', 'build'),
    step('tests, every one gating', process.execPath, 'scripts/test.ts'),
    step('benchmark gates', process.execPath, 'bench/run.ts', '--check'),
  ]
  const summary = [`### Overlay: head's tests and benchmarks on the proof of concept (${sha.slice(0, 8)})`, '', '| step | result |', '|---|---|', ...rows, ''].join('\n')
  console.log(`\n${summary}`)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`)
  rmSync(join(dir, 'node_modules'))
}

const job = process.argv[2]
const fn = job ? JOBS[job] : undefined
if (!fn) {
  console.error(`usage: node scripts/ci.ts <${Object.keys(JOBS).join('|')}>`)
  process.exit(2)
}
fn()
