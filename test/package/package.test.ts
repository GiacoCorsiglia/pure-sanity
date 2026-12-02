// The built package, imported as a user would (docs/TESTING.md, "Package").
// Needs `pnpm build` first. CI also runs this file on the oldest supported
// Node (22.12), with --experimental-strip-types there, so it uses only
// erasable syntax and no API newer than 22.12.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const dist = join(root, 'dist')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name: string; engines: { node: string } }
const VALUES = ['Sanitizer', 'sanitize', 'sanitizeUnsafe']

test('dist/ is built', () => {
  assert.ok(existsSync(join(dist, 'index.js')), 'run `pnpm build` first')
})

test('import: exactly the three values, working', async () => {
  const m = (await import(pkg.name)) as typeof import('../../src/index.ts')
  assert.deepEqual(Object.keys(m).sort(), VALUES)
  assert.equal(m.sanitize('<p onclick="x()">a<script>b</script></p>'), '<p>a</p>')
  assert.equal(m.sanitizeUnsafe('<b>x</b>', { sanitizer: new m.Sanitizer({ elements: ['b'] }) }), '<b>x</b>')
})

test('require() of the ES module, through the exports map', () => {
  const require = createRequire(import.meta.url)
  const m = require(pkg.name) as typeof import('../../src/index.ts')
  assert.deepEqual(
    Object.keys(m)
      .filter((k) => k !== '__esModule' && k !== 'module.exports')
      .sort(),
    VALUES,
  )
  assert.equal(m.sanitize('<i>x</i>'), '<i>x</i>')
  assert.equal(require.resolve(pkg.name), join(dist, 'index.js'))
  assert.ok(require(`${pkg.name}/package.json`))
  assert.throws(() => require.resolve(`${pkg.name}/dist/index.js`), /ERR_PACKAGE_PATH_NOT_EXPORTED/)
})

test('the code uses no Node.js built-ins', () => {
  const code = readFileSync(join(dist, 'index.js'), 'utf8')
  assert.doesNotMatch(code, /\bfrom\s*["'](node:)?(fs|path|url|util|buffer|process|module)["']|\brequire\s*\(/)
})

test('dist/index.d.ts exports the five names, with nothing marked internal', () => {
  const dts = readFileSync(join(dist, 'index.d.ts'), 'utf8')
  assert.doesNotMatch(dts, /@internal/)
  const exported = [...dts.matchAll(/^export (?:declare (?:class|function) (\w+)|type \{([^}]*)\})/gm)]
    .flatMap((m) => (m[1] ? [m[1]] : m[2]!.split(',').map((s) => s.trim())))
    .sort()
  assert.deepEqual(exported, ['SanitizeOptions', 'Sanitizer', 'SanitizerConfig', 'sanitize', 'sanitizeUnsafe'])
})

test('dist/index.d.ts is the public interface: identical types', { skip: !existsSync(join(root, 'node_modules', '.bin', 'tsc')) && 'no tsc' }, () => {
  const dir = join(root, '.cache', 'package-types')
  mkdirSync(dir, { recursive: true })
  const rel = (p: string) => relative(dir, p).replaceAll('\\', '/')
  writeFileSync(
    join(dir, 'check.ts'),
    `import type * as Dist from '${rel(join(dist, 'index.js'))}'
import type * as Api from '${rel(join(root, 'src', 'interfaces', 'public.ts'))}'
type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Assert<T extends true> = T
export type Checks = [
  // Each file declares its own nominal Sanitizer class, so what refers to it is compared with it set aside.
  Assert<Same<ReturnType<typeof Dist.sanitize>, ReturnType<typeof Api.sanitize>>>,
  Assert<Same<Parameters<typeof Dist.sanitize>[0], Parameters<typeof Api.sanitize>[0]>>,
  Assert<Same<Parameters<typeof Dist.sanitize>['length'], Parameters<typeof Api.sanitize>['length']>>,
  Assert<Same<typeof Dist.sanitizeUnsafe, typeof Dist.sanitize>>,
  Assert<Same<typeof Api.sanitizeUnsafe, typeof Api.sanitize>>,
  Assert<Same<Omit<Dist.SanitizeOptions, 'sanitizer'>, Omit<Api.SanitizeOptions, 'sanitizer'>>>,
  Assert<Same<Exclude<Dist.SanitizeOptions['sanitizer'], Dist.Sanitizer>, Exclude<Api.SanitizeOptions['sanitizer'], Api.Sanitizer>>>,
  Assert<Same<Extract<Dist.SanitizeOptions['sanitizer'], Dist.Sanitizer>, Dist.Sanitizer>>,
  Assert<Same<ConstructorParameters<typeof Dist.Sanitizer>, ConstructorParameters<typeof Api.Sanitizer>>>,
  Assert<Same<keyof Dist.Sanitizer, keyof Api.Sanitizer>>,
  Assert<Same<ReturnType<Dist.Sanitizer['get']>, ReturnType<Api.Sanitizer['get']>>>,
  Assert<Same<Dist.SanitizerConfig, Api.SanitizerConfig>>,
]
`,
  )
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({ extends: rel(join(root, 'tsconfig.json')), include: ['check.ts'], compilerOptions: { noEmit: true, types: [] } }),
  )
  const r = spawnSync(join(root, 'node_modules', '.bin', 'tsc'), ['-p', dir], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stdout + r.stderr)
})

test('only dist/, the README, the license and package.json are published', () => {
  // pnpm, as the release workflow publishes with it (npm would also refuse
  // to run on a Node other than devEngines.runtime's).
  const r = spawnSync('pnpm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8', shell: process.platform === 'win32' })
  assert.equal(r.status, 0, r.stderr)
  const files = (JSON.parse(r.stdout) as { files: { path: string }[] }).files.map((f) => f.path).sort()
  assert.deepEqual(
    files.filter((f) => !/^LICENSE(\.md)?$/i.test(f)),
    ['README.md', 'dist/index.d.ts', 'dist/index.js', 'dist/index.js.map', 'package.json'],
  )
})

test('engines.node is the oldest version CI runs this file on', () => {
  const oldest = /node@(\d+\.\d+)\.0/.exec(readFileSync(join(root, 'scripts', 'ci.ts'), 'utf8'))?.[1]
  assert.equal(pkg.engines.node, `>=${oldest}`)
})
