// The external suites pinned in test/suites.json (docs/TESTING.md,
// "Pinning and fetching"): where they are, which files they hold, and how
// many cases each data file has. Tests read suites only through here.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

export const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
export const manifestPath = join(repoRoot, 'test/suites.json')

export interface Suite {
  repo: string
  commit: string
  paths: string[]
  cases: Record<string, number>
}
export type SuiteManifest = Record<string, Suite>
export type SuiteName = 'wpt' | 'html5lib-tests' | 'css-parsing-tests'

export function readManifest(): SuiteManifest {
  return JSON.parse(readFileSync(manifestPath, 'utf8')) as SuiteManifest
}

export function suiteDir(name: string, commit: string): string {
  return join(repoRoot, '.cache/suites', name, commit)
}

/** Every file under the suite's used paths, relative to the suite root, sorted. */
export function listSuiteFiles(name: string, suite: Suite, dir = suiteDir(name, suite.commit)): string[] {
  const out: string[] = []
  const walk = (d: string): void => {
    for (const entry of readdirSync(d)) {
      if (entry === '.git' || entry === '.complete') continue
      const p = join(d, entry)
      if (statSync(p).isDirectory()) walk(p)
      else out.push(relative(dir, p).split('\\').join('/'))
    }
  }
  for (const p of suite.paths) walk(join(dir, p))
  return out.sort()
}

/** The number of cases a data file holds, or undefined for files that aren't case lists. */
export function countCases(_suite: string, file: string, text: string): number | undefined {
  if (file.endsWith('.dat')) return (file.startsWith('sanitizer-api/') ? parseWptTestcases(text) : parseDat(text)).length
  if (file.endsWith('.test')) {
    const json = JSON.parse(text) as { tests?: unknown[]; xmlViolationTests?: unknown[] }
    return (json.tests?.length ?? 0) + (json.xmlViolationTests?.length ?? 0)
  }
  if (file.endsWith('.json') && !file.includes('/') && _suite === 'css-parsing-tests') {
    const json = JSON.parse(text) as unknown
    return Array.isArray(json) ? json.length / 2 : undefined
  }
  return undefined
}

/** A handle on one pinned suite. */
export class SuiteFiles {
  readonly name: SuiteName
  readonly suite: Suite
  readonly dir: string
  constructor(name: SuiteName) {
    const suite = readManifest()[name]
    if (!suite) throw new Error(`test/suites.json has no suite ${name}`)
    this.name = name
    this.suite = suite
    this.dir = suiteDir(name, suite.commit)
  }
  files(): string[] {
    return listSuiteFiles(this.name, this.suite, this.dir)
  }
  read(file: string): string {
    return readFileSync(join(this.dir, file), 'utf8')
  }
  path(file: string): string {
    return join(this.dir, file)
  }
  /** Reads a data file and checks its case count against the manifest. */
  readCounted(file: string, count: (text: string) => number): string {
    const text = this.read(file)
    const expected = this.suite.cases[file]
    const actual = count(text)
    if (expected === undefined) throw new Error(`${this.name}: ${file} is not in test/suites.json "cases"`)
    if (actual !== expected) throw new Error(`${this.name}: ${file} holds ${actual} cases, test/suites.json says ${expected}`)
    return text
  }
}

// ---- the html5lib .dat format (tree construction, Sanitizer API) ----

/** One case: its sections by heading (`data`, `document`, `document-fragment`, …). */
export type DatCase = Record<string, string>

/**
 * Splits a .dat file into cases, as WPT's runner
 * (html/syntax/parsing/resources/test.js) and html5lib-python's TestData do:
 * every `#heading` line starts a section, a new `#data` (or `#description`)
 * starts a new case, and the blank separator line before it is clipped.
 */
export function parseDat(text: string): DatCase[] {
  if (text.endsWith('\n')) text = text.slice(0, -1)
  const fileLines = text.split('\n')
  const cases: DatCase[] = []
  let data: DatCase | null = null
  let key: string | null = null
  const normalise = (obj: DatCase): DatCase => {
    const out: DatCase = {}
    for (const [k, v] of Object.entries(obj)) out[k] = v.endsWith('\n') ? v.slice(0, -1) : v
    return out
  }
  for (let i = 0; i < fileLines.length; i++) {
    const line = fileLines[i] + (i === fileLines.length - 1 ? '' : '\n')
    const heading = line.startsWith('#') ? line.slice(1).trim() || null : null
    if (heading) {
      if (data && (heading === 'description' || (heading === 'data' && key !== 'description'))) {
        if (key !== null && data[key]!.length > 0) data[key] = data[key]!.slice(0, -1)
        cases.push(normalise(data))
        data = null
      }
      data ??= {}
      key = heading
      data[key] = ''
    } else if (data && key !== null) {
      data[key] += line
    }
  }
  if (data) cases.push(normalise(data))
  return cases
}

/**
 * Splits a Sanitizer API .dat file into cases as WPT's own harness does
 * (sanitizer-api/support/html5lib-testcase-support.js,
 * `parse_html5lib_testcases`): a blank line ends a case, `#name` starts a
 * section, and a section's lines are joined with LF.
 */
export function parseWptTestcases(content: string): DatCase[] {
  const cases: DatCase[] = []
  let state: string | undefined
  let current: Record<string, string[]> = {}
  const flush = (): void => {
    const c: DatCase = {}
    for (const [k, v] of Object.entries(current)) c[k] = v.join('\n')
    if (Object.keys(c).length > 0) cases.push(c)
  }
  for (const line of content.split('\n')) {
    if (!line) {
      flush()
      state = undefined
      current = {}
    } else if (line[0] === '#') {
      state = line.substring(1)
      current[state] = []
    } else if (state) {
      current[state]!.push(line)
    }
  }
  flush()
  return cases
}
