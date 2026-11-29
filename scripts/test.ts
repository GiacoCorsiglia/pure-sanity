// `pnpm test`: fetches the pinned suites, then runs the contract and
// implementation tests with Node's test runner (docs/TESTING.md, "The
// layers"), and enforces "Principles" 5 on what ran: every contract test
// file runs at least one test, no test is todo, and every skip gives its
// reason. The skips are printed, grouped by reason.
//
// During the rewrite (docs/TESTING.md, "During the rewrite"), only the
// tests test/milestones.json lists gate: the others run and report. With no
// test/milestones.json, or with PURE_SANITY_GATE=all, every test gates.
//
//   node scripts/test.ts [node --test arguments…] [files…]
//
// Given files, only those run (and are checked).
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, globSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fetchAll } from './fetch-suites.ts'
import type { FileReport } from './test-reporter.ts'

const root = resolve(import.meta.dirname, '..')
const PATTERNS = ['test/**/*.test.ts', 'src/implementation/**/*.test.ts']
const MILESTONES = join(root, 'test', 'milestones.json')

export interface RunOptions {
  /** The command that runs node, and its leading arguments (default: this node). */
  node?: string[]
  /** Files to run when none are given in `args`. */
  patterns?: string[]
  /** What the summary calls this run. */
  label?: string
  /** Fetch the pinned suites first (default true). */
  fetch?: boolean
}

/** The gating list: entries are a file (repo-relative) or `<file> > <test name> [> <subtest name>…]`, gating that test and everything under it. */
export function gatingList(env: NodeJS.ProcessEnv = process.env): string[] | undefined {
  if (env.PURE_SANITY_GATE === 'all' || !existsSync(MILESTONES)) return undefined
  return (JSON.parse(readFileSync(MILESTONES, 'utf8')) as { gate: string[] }).gate
}

const under = (name: string, entry: string): boolean => name === entry || name.startsWith(`${entry} > `)

export function runTests(args: string[], env: NodeJS.ProcessEnv = process.env, opts: RunOptions = {}): number {
  if (opts.fetch !== false) fetchAll()
  const given = args.filter((a) => !a.startsWith('-') && existsSync(a))
  const options = args.filter((a) => !given.includes(a))
  const files = (given.length ? given : (opts.patterns ?? PATTERNS).flatMap((p) => globSync(p, { cwd: root }))).map((f) => resolve(root, f))
  const reportPath = join(root, '.cache', 'test-report.jsonl')
  mkdirSync(join(root, '.cache'), { recursive: true })
  rmSync(reportPath, { force: true })
  const gate = gatingList(env)
  // Under the gating list, failing properties outside it report their first counterexample unshrunk.
  if (gate !== undefined && env.FC_SHRINK === undefined) env = { ...env, FC_SHRINK: '0' }
  const [cmd, ...pre] = opts.node ?? [process.execPath]
  const r = spawnSync(
    cmd!,
    [
      ...pre,
      '--test',
      '--test-reporter=spec',
      '--test-reporter-destination=stdout',
      `--test-reporter=${join(root, 'scripts', 'test-reporter.ts')}`,
      `--test-reporter-destination=${reportPath}`,
      ...options,
      ...files,
    ],
    { stdio: 'inherit', cwd: root, env, shell: process.platform === 'win32' && cmd !== process.execPath },
  )
  let status = r.status ?? 1
  const reports = new Map<string, FileReport>()
  if (existsSync(reportPath)) {
    for (const line of readFileSync(reportPath, 'utf8').split('\n')) {
      if (line) {
        const report = JSON.parse(line) as FileReport
        reports.set(report.file, report)
      }
    }
  }
  const gated = (name: string): boolean => gate === undefined || gate.some((e) => under(name, e))
  const problems: string[] = []
  const reported: string[] = []
  const skips = new Map<string, number>()
  // A run filtered by name (--test-name-pattern, …) legitimately runs fewer tests.
  const filtered = options.some((o) => /^--test-(name-pattern|skip-pattern|only)/.test(o))
  const summary: string[][] = []
  for (const file of files) {
    const rel = relative(root, file)
    const report = reports.get(file)
    const contract = rel.startsWith('test/') || rel.startsWith('oracles/')
    // A file's own problems (and failures outside its tests, such as an after() hook) gate when the whole file does.
    // A file with only some tests gated that fails to load runs none of them, which the stale-entry check reports.
    const fileGated = gate === undefined || gate.includes(rel)
    const fileProblems: string[] = []
    if (contract && !filtered && !report?.ran) fileProblems.push(`${rel}: ran no tests`)
    if (report?.fileFailed) fileProblems.push(`${rel}: failed outside a test (at import?)`)
    if (report?.todos) fileProblems.push(`${rel}: ${report.todos} todo tests`)
    for (const s of report?.skips ?? []) {
      if (s === true) fileProblems.push(`${rel}: a test is skipped without a reason`)
      else skips.set(s, (skips.get(s) ?? 0) + 1)
    }
    ;(fileGated ? problems : reported).push(...fileProblems)
    const results = (report?.results ?? []).map((x) => ({ ...x, name: `${rel} > ${x.name}` }))
    const failing = results.filter((x) => !x.ok)
    const gatedFailing = failing.filter((x) => gated(x.name))
    for (const x of gatedFailing) problems.push(`failed (gated): ${x.name}`)
    summary.push([
      rel,
      String(results.length - failing.length),
      String(failing.length),
      gate === undefined ? 'all' : String(results.filter((x) => gated(x.name)).length),
    ])
  }
  if (gate !== undefined && !filtered && given.length === 0) {
    // An entry that gates nothing is stale (renamed test) or wrong.
    const names = [...reports.values()].flatMap((rep) => {
      const rel = relative(root, rep.file)
      return [rel, ...rep.results.map((x) => `${rel} > ${x.name}`)]
    })
    for (const e of gate) {
      const inRun = files.some((f) => e === relative(root, f) || e.startsWith(`${relative(root, f)} > `))
      if (inRun && !names.some((n) => under(n, e))) problems.push(`test/milestones.json: "${e}" matches no test that ran`)
    }
  }
  if (skips.size) {
    console.log('\nSkipped, by reason:')
    for (const [reason, n] of [...skips].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(5)}  ${reason}`)
  }
  if (gate !== undefined) {
    const table = [
      `### ${opts.label ?? 'Tests'}: gated by test/milestones.json`,
      '',
      '| file | passed | failed | gated tests |',
      '|---|--:|--:|--:|',
      ...summary.map((r) => `| ${r.join(' | ')} |`),
      '',
    ].join('\n')
    console.log(`\n${table}`)
    if (reported.length) console.log(`Not gated: ${reported.length} file problem(s), e.g. ${reported.slice(0, 3).join('; ')}`)
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${table}\n`)
    // Only what the list gates decides the outcome.
    status = 0
  }
  if (problems.length) {
    console.error(`\n${problems.join('\n')}`)
    status ||= 1
  }
  return status
}

if (import.meta.main) process.exit(runTests(process.argv.slice(2)))
