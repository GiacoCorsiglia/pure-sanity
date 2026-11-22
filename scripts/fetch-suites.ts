// Makes each external test suite in test/suites.json available at
// .cache/suites/<name>/<commit>/ (docs/TESTING.md, "Pinning and fetching"):
// a shallow fetch of the pinned commit with a sparse checkout of the paths
// used, into a temporary directory renamed into place only when complete.
//
//   node scripts/fetch-suites.ts                 # fetch what's missing
//   node scripts/fetch-suites.ts --update <name> [sha]
//                                                # repin (default: upstream HEAD) and recount cases
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { countCases, listSuiteFiles, manifestPath, readManifest, repoRoot, suiteDir, type SuiteManifest } from '../test/support/suites.ts'

const MARKER = '.complete'

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim()
}

export function fetchSuite(name: string, suite: SuiteManifest[string]): string {
  const dir = suiteDir(name, suite.commit)
  // The marker records what was fetched, so a change to the paths fetches again.
  const marker = `${JSON.stringify({ commit: suite.commit, paths: suite.paths })}\n`
  if (existsSync(join(dir, MARKER)) && readFileSync(join(dir, MARKER), 'utf8') === marker) return dir
  const tmp = `${dir}.tmp-${process.pid}`
  rmSync(tmp, { recursive: true, force: true })
  mkdirSync(tmp, { recursive: true })
  git(tmp, 'init', '-q')
  git(tmp, 'remote', 'add', 'origin', suite.repo)
  git(tmp, 'sparse-checkout', 'set', '--no-cone', ...suite.paths.map((p) => (p === '.' ? '/*' : `/${p}/`)))
  git(tmp, 'fetch', '-q', '--depth', '1', '--filter=blob:none', 'origin', suite.commit)
  git(tmp, 'checkout', '-q', 'FETCH_HEAD')
  const head = git(tmp, 'rev-parse', 'HEAD')
  if (head !== suite.commit) throw new Error(`${name}: fetched ${head}, expected ${suite.commit}`)
  rmSync(join(tmp, '.git'), { recursive: true, force: true })
  writeFileSync(join(tmp, MARKER), marker)
  rmSync(dir, { recursive: true, force: true })
  renameSync(tmp, dir)
  return dir
}

export function fetchAll(): void {
  const manifest = readManifest()
  for (const [name, suite] of Object.entries(manifest)) fetchSuite(name, suite)
}

function update(name: string, sha: string | undefined): void {
  const manifest = readManifest()
  const suite = manifest[name]
  if (!suite) throw new Error(`no suite named ${name}`)
  const commit = sha ?? git(repoRoot, 'ls-remote', suite.repo, 'HEAD').split(/\s/)[0]!
  suite.commit = commit
  const dir = fetchSuite(name, suite)
  const cases: Record<string, number> = {}
  for (const file of listSuiteFiles(name, suite, dir)) {
    const n = countCases(name, file, readFileSync(join(dir, file), 'utf8'))
    if (n !== undefined) cases[file] = n
  }
  suite.cases = cases
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  console.log(`${name}: pinned ${commit}, ${Object.keys(cases).length} files`)
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args[0] === '--update') update(args[1]!, args[2])
  else fetchAll()
}
