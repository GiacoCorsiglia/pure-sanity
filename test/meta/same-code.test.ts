// The parser interface runs the product's code (docs/TESTING.md, "Keeping
// the seam honest", Same code): every function under src/implementation/
// that the parser suites execute is also executed through the public API
// (the *.observe.ts modules aside).
//
// Coverage is attributed per call with V8's precise coverage, which resets
// its counts each time it is read: counts read right after a parser call
// belong to the parser side, right after a public call to the public side.
// The parser side is the inputs of the parser suites through the parser
// functions, where the product runs the same algorithm: fragments with
// scripting on (the product never parses a document or runs with
// scripting off), and lists of component values and declarations (it never
// parses a single one). The public side is the same inputs through
// sanitizeUnsafe() and sanitize(), placed where the parser would read them
// (an RCDATA tokenizer input inside a <textarea>, a CSS input as a style
// value or, under $urls, a presentation attribute's).
import assert from 'node:assert/strict'
import { Session } from 'node:inspector/promises'
import { relative } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { sanitize, sanitizeUnsafe } from '../../src/index.ts'
import { parseCssComponentValueList, parseCssDeclarationList, parseHtmlFragment, tokenizeHtml, type HtmlTokenizerState } from '../../src/parser.ts'
import { CONTEXTS, mapContext, type Context } from '../support/contexts.ts'
import { claimFiles } from '../support/suite-files.ts'
import { parseDat, repoRoot, SuiteFiles } from '../support/suites.ts'

// Proof-of-concept bugs (docs/REWRITE.md): functions only the parser
// interface runs, as `file:name`. In the proof of concept they are
// accessors that turn a token or a node into strings for the observers,
// and the arena dump (the product reads its buffers directly). Not a second
// parser, but outside the rule. Must be empty when the rewrite lands.
const PROOF_OF_CONCEPT = new Set<string>([])

const session = new Session()
session.connect()
await session.post('Profiler.enable')
// One-time lazy initialization (the named character reference table, each
// side's reused parser objects) runs before anything is measured, or it
// counts for whichever side runs it first.
sanitizeUnsafe('&notin;')
parseHtmlFragment('&notin;', 'body', { scripting: true })
await session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: false })

const parserSide = new Set<string>()
const publicSide = new Set<string>()

async function collect(into: Set<string>): Promise<void> {
  const { result } = await session.post('Profiler.takePreciseCoverage')
  for (const script of result) {
    if (!script.url.startsWith('file:')) continue
    const file = relative(repoRoot, fileURLToPath(script.url))
    if (!file.startsWith('src/implementation/') || file.endsWith('.observe.ts')) continue
    for (const fn of script.functions) {
      // A function's first range is the function itself; its count is how often it ran.
      if (fn.ranges[0]!.count > 0) into.add(`${file}:${fn.functionName || '(anonymous)'}@${fn.ranges[0]!.startOffset}`)
    }
  }
}

/** Runs `f` and attributes the code it executed to `side` (errors are a conformance matter, not ours). */
async function on(side: Set<string>, f: () => unknown): Promise<void> {
  await collect(new Set()) // drop whatever ran since the last read
  try {
    f()
  } catch {}
  await collect(side)
}

const htmlInputs: { html: string; state: HtmlTokenizerState; lastStartTag: string | undefined }[] = []
const trees: { html: string; context: string | undefined }[] = []
const css: string[] = []

const tokenizer = new SuiteFiles('html5lib-tests')
for (const file of claimFiles(tokenizer, 'tokenizer')) {
  for (const c of (
    JSON.parse(tokenizer.read(file)) as { tests?: { input: string; initialStates?: HtmlTokenizerState[]; lastStartTag?: string; doubleEscaped?: boolean }[] }
  ).tests ?? []) {
    const html = c.doubleEscaped ? c.input.replace(/\\u([0-9a-fA-F]{4})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16))) : c.input
    for (const state of c.initialStates ?? ['Data state']) htmlInputs.push({ html, state, lastStartTag: c.lastStartTag })
  }
}
const wpt = new SuiteFiles('wpt')
for (const file of claimFiles(wpt, 'tree-construction')) {
  for (const c of parseDat(wpt.read(file))) trees.push({ html: c.data ?? '', context: c['document-fragment'] })
}
const cssSuite = new SuiteFiles('css-parsing-tests')
for (const file of claimFiles(cssSuite, 'css-parsing-tests')) {
  const data = JSON.parse(cssSuite.read(file)) as unknown[]
  for (let n = 0; n < data.length; n += 2) css.push(data[n] as string)
}

// Where the public API's tokenizer meets each initial state.
const WRAP: Record<HtmlTokenizerState, (s: string) => { html: string; context: string }[]> = {
  'Data state': (s) => [{ html: s, context: 'body' }],
  'RCDATA state': (s) => [
    { html: `<textarea>${s}`, context: 'body' },
    { html: s, context: 'textarea' },
    { html: s, context: 'title' },
  ],
  'RAWTEXT state': (s) => [
    { html: `<style>${s}`, context: 'body' },
    { html: `<xmp>${s}`, context: 'body' },
  ],
  'Script data state': (s) => [
    { html: `<script>${s}`, context: 'body' },
    { html: s, context: 'script' },
  ],
  'PLAINTEXT state': (s) => [{ html: `<plaintext>${s}`, context: 'body' }],
  'CDATA section state': (s) => [{ html: `<svg><![CDATA[${s}`, context: 'body' }],
}
const everything = { sanitizer: { removeElements: [], removeAttributes: [], comments: true, dataAttributes: true } }

for (const { html, state, lastStartTag } of htmlInputs) {
  await on(parserSide, () => tokenizeHtml(html, { initialState: state, lastStartTag }))
  for (const { html: h, context } of WRAP[state](html)) {
    await on(publicSide, () => sanitizeUnsafe(h, { context: context as 'body' }))
  }
}
for (const { html, context } of trees) {
  if (context !== undefined) await on(parserSide, () => parseHtmlFragment(html, context, { scripting: true }))
  const mapped = context === undefined ? { context: 'body' as const } : mapContext(context)
  const contexts: Context[] = 'context' in mapped ? [mapped.context] : ['body']
  for (const ctx of contexts) {
    await on(publicSide, () => sanitizeUnsafe(html, { context: ctx }))
    await on(publicSide, () => sanitize(html, { context: ctx }))
    await on(publicSide, () => sanitizeUnsafe(html, { context: ctx, ...everything }))
  }
}
const styleRule = (properties: string[]) => ({
  sanitizer: { elements: [{ name: 'div', attributes: [{ name: 'style', $value: { type: 'style' as const, properties } }] }] },
})
const urlsSet = { sanitizer: { removeElements: [], $urls: {} } }
for (const input of css) {
  for (const parse of [parseCssComponentValueList, parseCssDeclarationList]) {
    await on(parserSide, () => parse(input))
  }
  const attr = input.replace(/&/g, '&amp;').replace(/"/g, '&quot;')
  for (const value of [input, `--x: ${input}`, `color: ${input}`, `background: ${input}`]) {
    const v = value.replace(/&/g, '&amp;').replace(/"/g, '&quot;')
    await on(publicSide, () => sanitize(`<div style="${v}"></div>`, styleRule(['--x', 'color', 'background', 'width'])))
  }
  await on(publicSide, () => sanitize(`<div style="${attr}"></div>`, styleRule(['color'])))
  // Written with numeric references, the value is read through them when used.
  await on(publicSide, () => sanitize(`<div style="${input.replace(/&/g, '&#38;').replace(/"/g, '&#34;')}"></div>`, styleRule(['color'])))
  // A presentation attribute under $urls is a list of component values.
  await on(publicSide, () => sanitize(`<svg><path fill="${attr}"></path></svg>`, urlsSet))
}
for (const context of CONTEXTS) await on(publicSide, () => sanitize('<p>x', { context }))

await session.post('Profiler.stopPreciseCoverage')
session.disconnect()

test('every function the parser suites run, the public API runs too', () => {
  const missing = [...parserSide].filter((f) => !publicSide.has(f)).map((f) => f.replace(/@\d+$/, ''))
  assert.deepEqual([...new Set(missing)].filter((f) => !PROOF_OF_CONCEPT.has(f)).sort(), [])
})

test('the proof-of-concept exemptions are still needed', () => {
  const missing = new Set([...parserSide].filter((f) => !publicSide.has(f)).map((f) => f.replace(/@\d+$/, '')))
  for (const f of PROOF_OF_CONCEPT) assert.ok(missing.has(f), `${f} no longer needs its exemption`)
})
