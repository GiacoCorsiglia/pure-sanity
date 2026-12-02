// `pnpm run release <version>`: cuts a release. The GitHub release it creates
// starts .github/workflows/release.yml, which checks, builds and stages it on
// npm; approve it on npmjs.com ("Staged Packages", 2FA) to publish it.
//   pnpm run release patch            0.1.0 → 0.1.1 (also minor, major, prerelease, …)
//   pnpm run release 0.2.0            an exact version
//   pnpm run release prerelease --preid rc
// Everything after `release` goes to `pnpm version`, which bumps package.json,
// commits and tags v<version>. Before that, this checks that main is clean,
// matches origin and that gh is logged in; after, it pushes the commit and the
// tag together and creates the GitHub release with generated notes.
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

function run(cmd: string, ...args: string[]): void {
  console.log(`\n$ ${[cmd, ...args].join(' ')}`)
  const r = spawnSync(cmd, args, { stdio: 'inherit' })
  if (r.status !== 0) throw new Error(`${cmd} exited with ${r.status ?? r.signal}`)
}
const output = (cmd: string, ...args: string[]): string => execFileSync(cmd, args, { encoding: 'utf8' }).trim()
const fail = (message: string): never => {
  console.error(`release: ${message}`)
  process.exit(1)
}
const manifest = () => JSON.parse(readFileSync('package.json', 'utf8')) as { version: string; private?: boolean }

const args = process.argv.slice(2)
if (args.length === 0 || args[0]!.startsWith('-')) {
  fail('usage: pnpm run release <newversion | major | minor | patch | premajor | preminor | prepatch | prerelease> [pnpm version options]')
}

// ---- Before anything changes ----

if (manifest().private) fail('package.json has "private": true, so npm would refuse to publish it. Remove it first.')
if (output('git', 'branch', '--show-current') !== 'main') fail('not on main')
if (output('git', 'status', '--porcelain') !== '') fail('the working tree has uncommitted changes')
run('git', 'fetch', 'origin', 'main', '--tags')
if (output('git', 'rev-parse', 'HEAD') !== output('git', 'rev-parse', 'origin/main')) {
  fail('main and origin/main differ: push or pull first, so the release adds only the version bump')
}
if (spawnSync('gh', ['auth', 'status'], { stdio: 'ignore' }).status !== 0) fail('gh is not logged in (gh auth login)')

// ---- Bump, commit and tag ----

const before = output('git', 'rev-parse', 'HEAD')
run('pnpm', 'version', ...args, '--message', 'Release v%s')
const tag = `v${manifest().version}`

// ---- Push and release ----

try {
  run('git', 'push', '--atomic', 'origin', 'main', tag)
} catch (e) {
  console.error(`\nrelease: the push failed, so nothing left this machine. To undo the bump:
  git tag -d ${tag} && git reset --hard ${before}`)
  throw e
}
try {
  run('gh', 'release', 'create', tag, '--verify-tag', '--generate-notes', '--title', tag)
} catch (e) {
  console.error(`\nrelease: ${tag} is pushed, but the GitHub release wasn't created. Retry with:
  gh release create ${tag} --verify-tag --generate-notes --title ${tag}`)
  throw e
}

console.log(`
Released ${tag} on GitHub. The release workflow is running:
  gh run watch $(gh run list --workflow release.yml --limit 1 --json databaseId --jq '.[0].databaseId')
When it finishes, approve ${tag} on npmjs.com ("Staged Packages") to publish it.`)
