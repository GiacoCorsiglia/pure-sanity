// The browser side of the oracles (docs/TESTING.md, "Oracles"): one
// no-quirks page per browser, with an in-page dump writer and the built
// package loaded, plus the budget, deviation and findings bookkeeping.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { after, before } from 'node:test'
import { fileURLToPath } from 'node:url'
import fc from 'fast-check'
import { chromium, firefox, webkit, type Browser, type Page } from 'playwright'

export type Engine = 'chromium' | 'firefox' | 'webkit'
const LAUNCHERS = { chromium, firefox, webkit }

/**
 * Launches an engine. Chromium as the full browser (the `chromium`
 * channel), not the headless shell: the two can be different versions
 * with different Sanitizer API behavior, and CI's image and a local
 * install must run the same one.
 */
export function launch(engine: Engine): Promise<Browser> {
  return LAUNCHERS[engine].launch(engine === 'chromium' ? { channel: 'chromium' } : {})
}

export const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** `ORACLE_BROWSERS` (comma-separated), default all three. */
export const ENGINES: Engine[] = (process.env.ORACLE_BROWSERS ?? 'chromium,firefox,webkit').split(',').map((s) => {
  const e = s.trim() as Engine
  if (!(e in LAUNCHERS)) throw new Error(`ORACLE_BROWSERS: unknown browser ${JSON.stringify(s)}`)
  return e
})

/** Runs per property: `FC_RUNS`, else the oracle's pull-request budget. */
export function budget(pullRequestRuns: number): number {
  return process.env.FC_RUNS ? Number(process.env.FC_RUNS) : pullRequestRuns
}

/** The seed: `FC_SEED` (an integer), else fixed. */
export const SEED = process.env.FC_SEED === undefined ? 0x0ac1e : Number(process.env.FC_SEED)

/**
 * The html5lib dump of a node list, written in the page (docs/TESTING.md:
 * the trees are compared in the format parseHtmlFragment returns).
 */
const IN_PAGE = String.raw`
window.__dump = (nodes) => {
  const NS = { 'http://www.w3.org/1999/xhtml': 'html', 'http://www.w3.org/2000/svg': 'svg', 'http://www.w3.org/1998/Math/MathML': 'math' }
  const PREFIX = { 'http://www.w3.org/1999/xlink': 'xlink', 'http://www.w3.org/XML/1998/namespace': 'xml', 'http://www.w3.org/2000/xmlns/': 'xmlns' }
  const lines = []
  const walk = (list, depth) => {
    const pad = '| ' + '  '.repeat(depth)
    for (const n of list) {
      if (n.nodeType === 3) lines.push(pad + '"' + n.data + '"')
      else if (n.nodeType === 8) lines.push(pad + '<!-- ' + n.data + ' -->')
      else if (n.nodeType === 7) lines.push(pad + '<?' + n.target + ' ' + n.data + '?>')
      else if (n.nodeType === 10) lines.push(pad + '<!DOCTYPE ' + n.name + (n.publicId || n.systemId ? ' "' + n.publicId + '" "' + n.systemId + '"' : '') + '>')
      else if (n.nodeType === 1) {
        const ns = NS[n.namespaceURI] ?? 'html'
        lines.push(pad + (ns === 'html' ? '<' + n.localName + '>' : '<' + ns + ' ' + n.localName + '>'))
        const attrs = [...n.attributes].map((a) => [a.namespaceURI ? (PREFIX[a.namespaceURI] ?? a.namespaceURI) + ' ' + a.localName : a.localName, a.value])
        attrs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        const inner = '| ' + '  '.repeat(depth + 1)
        for (const [k, v] of attrs) lines.push(inner + k + '="' + v + '"')
        if (ns === 'html' && n.localName === 'template') {
          lines.push(inner + 'content')
          walk(n.content.childNodes, depth + 2)
        }
        walk(n.childNodes, depth + 1)
      }
    }
  }
  walk(nodes, 0)
  return lines.join('\n')
}
/** innerHTML in a context element of the document (SPEC "Context"), dumped. */
window.__parse = (html, context) => {
  const el = document.createElement(context)
  el.innerHTML = html
  return window.__dump(context === 'template' ? el.content.childNodes : el.childNodes)
}
`

export interface OraclePage {
  engine: Engine
  page: Page
  version: string
}

const PAGE = '<!DOCTYPE html><html><head><title>oracle</title></head><body></body></html>'

/** A fresh no-quirks page with the helpers (and, with `pkg`, the built package as `window.__ps`). */
export async function freshPage(browser: Browser, engine: Engine, options: { pkg?: boolean } = {}): Promise<Page> {
  const page = await browser.newPage()
  // Nothing leaves the page: every request fails at once (an <img src> errors, a navigation stays put).
  await page.route('**/*', (route) =>
    route.request().url() === 'https://oracle.invalid/' ? route.fulfill({ contentType: 'text/html', body: PAGE }) : route.abort(),
  )
  await page.goto('https://oracle.invalid/')
  assert.equal(await page.evaluate(() => document.compatMode), 'CSS1Compat', `${engine}: the oracle page must be no-quirks`)
  await page.addScriptTag({ content: IN_PAGE })
  if (options.pkg) {
    const dist = join(root, 'dist', 'index.js')
    assert.ok(existsSync(dist), 'run `pnpm build` first: the oracles load the built package')
    // The ES module's one export statement, turned into a global.
    const code = readFileSync(dist, 'utf8').replace(/^\/\/# sourceMappingURL=.*$/m, '')
    const exported = /^export \{([^}]*)\};?$/m
    assert.match(code, exported, 'dist/index.js: one export statement')
    await page.addScriptTag({ type: 'module', content: code.replace(exported, 'window.__ps = {$1}') })
    await page.waitForFunction(() => 'sanitize' in ((window as unknown as { __ps?: object }).__ps ?? {}))
  }
  return page
}

/**
 * One browser per engine for the file, launched before its tests and
 * closed after. `pages()` gives each engine's page.
 */
export function useBrowsers(options: { pkg?: boolean } = {}): () => OraclePage[] {
  const open: { engine: Engine; browser: Browser; page: Page; version: string }[] = []
  before(async () => {
    for (const engine of ENGINES) {
      const browser = await launch(engine)
      open.push({ engine, browser, page: await freshPage(browser, engine, options), version: browser.version() })
      console.log(`# ${engine} ${browser.version()}`)
    }
  })
  after(async () => {
    for (const o of open) await o.browser.close()
  })
  return () => open
}

// ---- Deviations ----

/**
 * Where a browser deviates from the spec (or SPEC's deviations make a
 * comparison not apply): a predicate over inputs, confirmed by a probe.
 * Every run checks each probe: the browser must still disagree with us on
 * it, so a deviation the browser has fixed fails the run. A deviation
 * filtering more than its share of the inputs fails it too, so a broad
 * predicate can't hide a whole feature. One that filtered nothing is
 * printed, not failed: several match one input in a thousand, so a random
 * seed would make that flaky, and the probe already shows the predicate
 * covers a real disagreement.
 */
export interface Deviation<I> {
  engines: readonly Engine[]
  reason: string
  /** An input it covers, on which the browser disagrees with us (`pnpm oracle:probe`). */
  probe: I
  /**
   * One of SPEC's own deviations, not the browser's: it stays until SPEC
   * changes, and some builds of a browser agree with us on the probe
   * (Chromium's setHTML keeps processing instructions in some builds and not
   * others), so only the predicate's covering it is checked.
   */
  spec?: true
  maxShare: number
  matches(input: I): boolean
}

export class Deviations<I> {
  readonly #list: Deviation<I>[]
  readonly #name: string
  readonly #hits = new Map<string, number>()
  readonly #seen = new Map<Engine, number>()

  constructor(name: string, list: Deviation<I>[]) {
    this.#name = name
    this.#list = list
    after(() => this.#finish())
  }

  /** Whether a deviation for `engine` covers `input`; counts the input either way. */
  covers(engine: Engine, input: I): boolean {
    this.#seen.set(engine, (this.#seen.get(engine) ?? 0) + 1)
    const d = this.#list.find((d) => d.engines.includes(engine) && d.matches(input))
    if (d) this.#hits.set(`${engine}\0${d.reason}`, (this.#hits.get(`${engine}\0${d.reason}`) ?? 0) + 1)
    return d !== undefined
  }

  /** Checks every probe for `engine`: its predicate covers it, and `differs` (the browser against us) is still true. */
  async confirmProbes(engine: Engine, differs: (input: I) => Promise<boolean>): Promise<void> {
    for (const d of this.#list.filter((d) => d.engines.includes(engine))) {
      assert.ok(d.matches(d.probe), `${this.#name}: a probe its own predicate doesn't cover: ${d.reason}`)
      if (!d.spec)
        assert.ok(
          await differs(d.probe),
          `${this.#name}: ${engine} now agrees on the probe ${JSON.stringify(d.probe)}: the deviation is fixed, remove it: ${d.reason}`,
        )
    }
  }

  #finish(): void {
    if (process.env.ORACLE_DEVIATIONS_LOG) {
      for (const [k, n] of this.#hits) console.log(`${this.#name}: ${n}/${this.#seen.get(k.split('\0')[0] as Engine)} ${k.replace('\0', ': ')}`)
    }
    for (const d of this.#list) {
      for (const engine of d.engines.filter((e) => this.#seen.has(e))) {
        const n = this.#hits.get(`${engine}\0${d.reason}`) ?? 0
        const total = this.#seen.get(engine)!
        assert.ok(n / total <= d.maxShare, `${this.#name}: ${engine} deviation filtered ${n} of ${total}, over its share ${d.maxShare}: ${d.reason}`)
        if (n === 0 && process.env.ORACLE_DEVIATIONS_LOG) console.log(`${this.#name}: 0/${total} ${engine}: ${d.reason}`)
      }
    }
  }
}

// ---- Running a property ----

/**
 * Runs an async property with the oracle's seed and budget. On failure it
 * writes a finding to oracles/findings/ (input, seed, engine, minimized
 * case) and fails with it. With `ORACLE_SURVEY=<n>` it runs n seeds (the
 * seed and the next n-1) and fails with every finding, so one CI run shows
 * many deviations at once.
 */
export async function check<T>(name: string, engine: Engine, arbitrary: fc.Arbitrary<T>, predicate: (input: T) => Promise<void>, runs: number): Promise<void> {
  const survey = Number(process.env.ORACLE_SURVEY ?? 1)
  const failures: string[] = []
  for (let attempt = 0; attempt < survey; attempt++) {
    const result = await fc.check(fc.asyncProperty(arbitrary, predicate), { seed: SEED + attempt, numRuns: budget(runs) })
    if (!result.failed) {
      assert.ok(result.numRuns > 0, `${name}: ${engine} checked no inputs`)
      continue
    }
    const finding = {
      oracle: name,
      engine,
      seed: result.seed,
      path: result.counterexamplePath,
      minimized: result.counterexample,
      error: String((result.errorInstance as Error | undefined)?.message ?? result.errorInstance),
    }
    const dir = join(root, 'oracles', 'findings')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${name}-${engine}-${result.seed}.json`), `${JSON.stringify(finding, null, 2)}\n`)
    failures.push(`${finding.error}\nminimized: ${JSON.stringify(finding.minimized)}\nseed ${finding.seed}, path ${finding.path}`)
  }
  if (failures.length) assert.fail(`${name} (${engine}): ${failures.join('\n\n')}`)
}
