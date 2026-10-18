// Browser oracle: parses generated inputs in real engines and compares the
// resulting trees against our parser (or parse5, to validate the harness).
// Browsers are the ground truth: sanitized HTML is ultimately parsed by one.
//
//   pnpm fuzz:browser --runs 20000 --browsers chromium,firefox,webkit
//   pnpm fuzz:browser --impl parse5 --seed 42
//   pnpm fuzz:browser --browsers chromium --probe '<table><form>' --probe '<p>x'
//
// --probe prints the browser's tree next to ours for the given inputs and
// exits, without fuzzing; --probe-file takes a JSON array of inputs instead.
//
// Each divergence is minimized and written to fuzz/findings/. Exit code 1 if
// anything diverged.

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import fc from 'fast-check'
import { chromium, firefox, webkit, type Browser, type BrowserType, type Page } from 'playwright'
import { NotImplementedError, parseFragment } from '../src/index.ts'
import { loadSuite } from '../test/support/dat.ts'
import { seededHtmlArbitrary } from '../test/support/html-arbitrary.ts'
import { ours as oursImpl, reference as referenceImpl } from '../test/support/run-tree.ts'

const { values: opts } = parseArgs({
  options: {
    runs: { type: 'string', default: '5000' },
    seed: { type: 'string' },
    browsers: { type: 'string', default: 'chromium,firefox,webkit' },
    impl: { type: 'string' },
    batch: { type: 'string', default: '500' },
    'max-findings': { type: 'string', default: '25' },
    probe: { type: 'string', multiple: true },
    'probe-file': { type: 'string' },
  },
})

const ENGINES: Record<string, BrowserType> = { chromium, firefox, webkit }
const FINDINGS_DIR = new URL('./findings/', import.meta.url).pathname

type Mode = { scripting: boolean }
type Impl = (html: string, mode: Mode) => string

function pickImpl(): [string, Impl] {
  const reference: Impl = (h, { scripting }) => referenceImpl.fragment(h, 'div', scripting)
  const ours: Impl = (h, { scripting }) => oursImpl.fragment(h, 'div', scripting)
  if (opts.impl === 'parse5') return ['parse5', reference]
  if (opts.impl === 'ours') return ['ours', ours]
  try {
    parseFragment('')
    return ['ours', ours]
  } catch (e) {
    if (!(e instanceof NotImplementedError)) throw e
    console.warn('Parser not implemented yet; validating harness with --impl parse5.')
    return ['parse5', reference]
  }
}

// Runs inside the page. Must stay self-contained (it is serialized by
// Playwright) and must produce exactly the format of src/tree-dump.ts.
function browserDump(inputs: string[], scripting: boolean): string[] {
  const PREFIX: Record<string, string> = {
    'http://www.w3.org/2000/svg': 'svg',
    'http://www.w3.org/1998/Math/MathML': 'math',
    'http://www.w3.org/1999/xlink': 'xlink',
    'http://www.w3.org/XML/1998/namespace': 'xml',
    'http://www.w3.org/2000/xmlns/': 'xmlns',
  }
  const HTML = 'http://www.w3.org/1999/xhtml'
  // Live document => scripting on; an inert document => scripting off.
  const doc = scripting ? document : document.implementation.createHTMLDocument('')
  const dump = (root: Node): string => {
    const lines: string[] = []
    const walk = (nodes: NodeListOf<ChildNode>, depth: number) => {
      const pad = '| ' + '  '.repeat(depth)
      for (const node of nodes) {
        if (node.nodeType === Node.DOCUMENT_TYPE_NODE) {
          const d = node as DocumentType
          lines.push(d.publicId || d.systemId ? `${pad}<!DOCTYPE ${d.name} "${d.publicId}" "${d.systemId}">` : `${pad}<!DOCTYPE ${d.name}>`)
        } else if (node.nodeType === Node.COMMENT_NODE) {
          lines.push(`${pad}<!-- ${(node as Comment).data} -->`)
        } else if (node.nodeType === Node.PROCESSING_INSTRUCTION_NODE) {
          const pi = node as ProcessingInstruction
          lines.push(`${pad}<?${pi.target} ${pi.data}?>`)
        } else if (node.nodeType === Node.TEXT_NODE) {
          lines.push(`${pad}"${(node as Text).data}"`)
        } else if (node.nodeType === Node.ELEMENT_NODE) {
          const el = node as Element
          const tag = el.namespaceURI === HTML ? el.localName : `${PREFIX[el.namespaceURI ?? '']} ${el.localName}`
          lines.push(`${pad}<${tag}>`)
          const attrPad = '| ' + '  '.repeat(depth + 1)
          const attrs = [...el.attributes].map((a) => [(a.namespaceURI ? PREFIX[a.namespaceURI] + ' ' : '') + a.localName, a.value] as const)
          attrs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
          for (const [name, value] of attrs) lines.push(`${attrPad}${name}="${value}"`)
          if (el.namespaceURI === HTML && el.localName === 'template') {
            lines.push(`${attrPad}content`)
            walk((el as HTMLTemplateElement).content.childNodes, depth + 2)
          }
          walk(el.childNodes, depth + 1)
        }
      }
    }
    walk(root.childNodes, 0)
    return lines.join('\n')
  }
  return inputs.map((html) => {
    const div = doc.createElement('div')
    div.innerHTML = html
    div.normalize()
    return dump(div)
  })
}

// default-src 'none' keeps inline handlers (e.g. <img onerror>) from running
// and blocks network fetches while the live document parses with scripting on.
const PAGE = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'">`

async function openPage(browser: Browser): Promise<Page> {
  const page = await browser.newPage()
  await page.setContent(PAGE)
  // page.evaluate serializes its callback, so browserDump must live in the page.
  await page.evaluate(`globalThis.browserDump = ${browserDump.toString()}`)
  return page
}

class Engine {
  private page!: Page
  readonly name: string
  readonly browser: Browser
  constructor(name: string, browser: Browser) {
    this.name = name
    this.browser = browser
  }
  async init() {
    this.page = await openPage(this.browser)
    return this
  }
  async dump(inputs: string[], mode: Mode): Promise<string[]> {
    try {
      return await this.page.evaluate(([i, s]) => browserDump(i, s), [inputs, mode.scripting] as const)
    } catch (e) {
      // A crashed or wedged page: replace it and report the batch as failed.
      await this.page.close().catch(() => {})
      this.page = await openPage(this.browser)
      throw e
    }
  }
}

/** Greedy chunk removal while the divergence persists. Candidates are batched per round trip. */
async function minimize(input: string, stillDiverges: (candidates: string[]) => Promise<boolean[]>): Promise<string> {
  let current = input
  for (let size = Math.max(1, current.length >> 1); size >= 1; size = size === 1 ? 0 : size >> 1) {
    let progressed = true
    while (progressed) {
      progressed = false
      const candidates: string[] = []
      for (let i = 0; i < current.length; i += size) candidates.push(current.slice(0, i) + current.slice(i + size))
      const results = await stillDiverges(candidates)
      const hit = results.findIndex(Boolean)
      if (hit >= 0) {
        current = candidates[hit]!
        progressed = true
      }
    }
  }
  return current
}

async function main() {
  const [implName, impl] = pickImpl()
  const runs = Number(opts.runs)
  const batchSize = Number(opts.batch)
  const maxFindings = Number(opts['max-findings'])
  const seed = opts.seed !== undefined ? Number(opts.seed) : Date.now() % 2 ** 31

  const engines: Engine[] = []
  for (const name of opts.browsers.split(',')) {
    const type = ENGINES[name]
    if (!type) throw new Error(`unknown browser: ${name}`)
    try {
      engines.push(await new Engine(name, await type.launch()).init())
    } catch (e) {
      console.warn(`skipping ${name}: ${(e as Error).message.split('\n')[0]}`)
    }
  }
  if (engines.length === 0) throw new Error('no browsers could be launched')

  const probes = opts['probe-file'] ? (JSON.parse(readFileSync(opts['probe-file'], 'utf8')) as string[]) : opts.probe
  if (probes) {
    for (const mode of [{ scripting: true }, { scripting: false }]) {
      for (const engine of engines) {
        const got = await engine.dump(probes, mode)
        for (const [i, html] of probes.entries()) {
          const mine = impl(html, mode)
          console.log(`\n== ${JSON.stringify(html)} [${engine.name}, scripting ${mode.scripting ? 'on' : 'off'}] ${mine === got[i] ? 'SAME' : 'DIFFERENT'}`)
          console.log(`-- ${engine.name}\n${got[i]}`)
          if (mine !== got[i]) console.log(`-- ${implName}\n${mine}`)
        }
      }
    }
    await Promise.all(engines.map((e) => e.browser.close()))
    return
  }

  const seeds = loadSuite('tree-construction')
    .filter((c) => c.fields['document-fragment'] === undefined)
    .map((c) => c.fields.data ?? '')
  const inputs = [...new Set(fc.sample(seededHtmlArbitrary(seeds), { numRuns: runs, seed }))]

  console.log(`impl=${implName} seed=${seed} inputs=${inputs.length} browsers=${engines.map((e) => e.name).join(',')}`)
  mkdirSync(FINDINGS_DIR, { recursive: true })

  let findings = 0
  let engineDisagreements = 0
  const seen = new Set<string>()

  for (const mode of [{ scripting: true }, { scripting: false }]) {
    for (let start = 0; start < inputs.length && findings < maxFindings; start += batchSize) {
      const batch = inputs.slice(start, start + batchSize)
      const perEngine = await Promise.all(engines.map((e) => e.dump(batch, mode)))

      for (let i = 0; i < batch.length && findings < maxFindings; i++) {
        const html = batch[i]!
        const trees = perEngine.map((r) => r[i]!)
        if (new Set(trees).size > 1) engineDisagreements++

        let actual: string
        try {
          actual = impl(html, mode)
        } catch (e) {
          actual = `<threw ${(e as Error).name}: ${(e as Error).message}>`
        }

        for (const [k, engine] of engines.entries()) {
          if (trees[k] === actual) continue
          const diverges = async (cands: string[]) => {
            const got = await engine.dump(cands, mode)
            return cands.map((c, j) => {
              try {
                return impl(c, mode) !== got[j]
              } catch {
                return true
              }
            })
          }
          const minimal = await minimize(html, diverges)
          const key = `${engine.name}:${mode.scripting}:${minimal}`
          if (seen.has(key)) continue
          seen.add(key)
          findings++
          const [expected] = await engine.dump([minimal], mode)
          let minimalActual: string
          try {
            minimalActual = impl(minimal, mode)
          } catch (e) {
            minimalActual = String(e)
          }
          const finding = {
            engine: engine.name, impl: implName, scripting: mode.scripting, context: 'div',
            minimal, browser: expected, actual: minimalActual, original: html, seed,
          }
          const hash = createHash('sha1').update(key).digest('hex').slice(0, 10)
          writeFileSync(`${FINDINGS_DIR}${engine.name}-${hash}.json`, JSON.stringify(finding, null, 2) + '\n')
          console.log(`\n[${engine.name}, scripting ${mode.scripting ? 'on' : 'off'}] ${JSON.stringify(minimal)}`)
          console.log(`-- browser\n${expected}\n-- ${implName}\n${minimalActual}`)
        }
      }
    }
  }

  console.log(`\n${findings} divergence(s) written to fuzz/findings/; ${engineDisagreements} input(s) where browsers disagreed with each other.`)
  await Promise.all(engines.map((e) => e.browser.close()))
  process.exitCode = findings > 0 ? 1 : 0
}

await main()
