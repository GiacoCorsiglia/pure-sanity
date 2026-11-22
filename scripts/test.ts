// `pnpm test`: fetches the pinned suites, then runs the contract and
// implementation tests with Node's test runner (docs/TESTING.md, "The
// layers"), and enforces "Principles" 5 on what ran: every contract test
// file runs at least one test, no test is todo, and every skip gives its
// reason. The skips are printed, grouped by reason.
//
//   node scripts/test.ts [node --test arguments…] [files…]
//
// Given files, only those run (and are checked).
import { spawnSync } from 'node:child_process'
import { existsSync, globSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fetchAll } from './fetch-suites.ts'
import type { FileReport } from './test-reporter.ts'

const root = resolve(import.meta.dirname, '..')
const PATTERNS = ['test/**/*.test.ts', 'src/implementation/**/*.test.ts']

export function runTests(args: string[], env: NodeJS.ProcessEnv = process.env): number {
  fetchAll()
  const given = args.filter((a) => !a.startsWith('-') && existsSync(a))
  const options = args.filter((a) => !given.includes(a))
  const files = (given.length ? given : PATTERNS.flatMap((p) => globSync(p, { cwd: root }))).map((f) => resolve(root, f))
  const reportPath = join(root, '.cache', 'test-report.jsonl')
  mkdirSync(join(root, '.cache'), { recursive: true })
  rmSync(reportPath, { force: true })
  const r = spawnSync(
    process.execPath,
    [
      '--test',
      '--test-reporter=spec',
      '--test-reporter-destination=stdout',
      `--test-reporter=${join(root, 'scripts', 'test-reporter.ts')}`,
      `--test-reporter-destination=${reportPath}`,
      ...options,
      ...files,
    ],
    { stdio: 'inherit', cwd: root, env },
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
  const problems: string[] = []
  const skips = new Map<string, number>()
  // A run filtered by name (--test-name-pattern, …) legitimately runs fewer tests.
  const filtered = options.some((o) => /^--test-(name-pattern|skip-pattern|only)/.test(o))
  for (const file of files) {
    const rel = relative(root, file)
    const report = reports.get(file)
    const contract = rel.startsWith('test/')
    if (contract && !filtered && !report?.ran) problems.push(`${rel}: ran no tests`)
    if (report?.todos) problems.push(`${rel}: ${report.todos} todo tests`)
    for (const s of report?.skips ?? []) {
      if (s === true) problems.push(`${rel}: a test is skipped without a reason`)
      else skips.set(s, (skips.get(s) ?? 0) + 1)
    }
  }
  if (skips.size) {
    console.log('\nSkipped, by reason:')
    for (const [reason, n] of [...skips].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(5)}  ${reason}`)
  }
  if (problems.length) {
    console.error(`\n${problems.join('\n')}`)
    status ||= 1
  }
  return status
}

if (import.meta.main) process.exit(runTests(process.argv.slice(2)))
