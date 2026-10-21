// CSS browser oracle: sets generated style attribute values in a real
// engine and compares the declarations it parsed (element.style) with our
// parser's, and checks that what our filter outputs reads back in the
// browser as exactly what we vetted.
//
//   pnpm fuzz:css --runs 20000
//   pnpm fuzz:css --browsers chromium,firefox --seed 42
//   pnpm fuzz:css --probe 'color: red; --x: (a'
//   pnpm fuzz:css --skip-known --runs 20000
//
// --skip-known doesn't compare, in each engine, inputs that can hit one of
// that engine's documented deviations from the current spec
// (KNOWN_DEVIATIONS); our filter's output for them is still compared (it
// must not depend on the deviation), except where an engine misreports what
// it parsed (WebKit's lossy re-serialization of values with escapes).
//
// The browser validates every standard property against its grammar, which
// we don't model, so the comparison covers what syntax alone decides:
//   - custom properties (`--*`): present iff our value is a valid
//     <declaration-value>?, with the same component values (the browser's
//     value text, re-tokenized by us, whitespace collapsed); importance;
//   - `color`, when every color declaration is a single named color.
// A custom property whose value has a var()-like function isn't compared
// (the browser checks var() syntax at parse time: property grammar).
// Within one declaration block an !important declaration beats a later
// normal one; otherwise the last one wins (both sides model that).
//
// Divergences are minimized and written to fuzz/findings/css-*.json.
// Exit code 1 if anything diverged.

import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import fc from 'fast-check'
import { chromium, firefox, webkit, type Browser, type BrowserType, type Page } from 'playwright'
import { compileCssPolicy, CssParser, CssTokenKind as K, filterDeclarations, isNonAsciiIdent, ItemKind, ITEM_STRIDE, TF_CLOSES } from '../src/css/index.ts'
import { cssListArbitrary } from '../test/support/css-arbitrary.ts'
import { componentsJson, type Json } from '../test/support/css-json.ts'

const { values: opts } = parseArgs({
  options: {
    runs: { type: 'string', default: '5000' },
    seed: { type: 'string' },
    browsers: { type: 'string', default: 'chromium,firefox,webkit' },
    batch: { type: 'string', default: '500' },
    'max-findings': { type: 'string', default: '25' },
    probe: { type: 'string', multiple: true },
    'skip-known': { type: 'boolean', default: false },
  },
})

const ENGINES: Record<string, BrowserType> = { chromium, firefox, webkit }
const FINDINGS_DIR = new URL('./findings/', import.meta.url).pathname

const PROPS = ['--x', '--X', '--a-b', '--\\78', '-\\-y', 'color', 'Color', 'c\\olor', 'width', 'background']
const NAMED_COLORS = new Set(['red', 'blue', 'inherit'])
const POLICY = compileCssPolicy({ properties: ['--x', '--X', '--a-b', '--y', 'color', 'background'] })

const parser = new CssParser()

/** [label, hit, also skip our filter's output when it hits (a deviation in reading values back, not in parsing)] */
type Known = [string, (s: string) => boolean, boolean?][]

const NON_ASCII: Known[number] = [
  'non-ASCII code points outside the ident ranges (e.g. U+0080, U+00A0) are still ident code points',
  (s) => [...s].some((ch) => {
    const c = ch.codePointAt(0)!
    return c >= 0x80 && !isNonAsciiIdent(c) && !(c >= 0xd800 && c <= 0xdfff)
  }),
]

// Where each engine (Playwright 1.56.1: Chromium 141, Firefox 142, WebKit
// 26) deviates from css-syntax-3 at 7b4c69e, each confirmed with --probe
// (docs/ARCHITECTURE.md, "CSS").
const KNOWN_DEVIATIONS: Record<string, Known> = {
  chromium: [
    [
      "a custom property's value is its source text with whitespace trimmed, then re-tokenized, so a trailing escaped space, backslash-newline or whitespace in an unterminated string changes (`\\ ` reads as U+FFFD)",
      (s) => trimmedTextDiffers(s),
    ],
    [
      "a custom property's value ending in an escaped backslash (`\\\\`) reads as if it ended in an escaped EOF (U+FFFD appended)",
      (s) => /\\[ \t\n\r\f]*(?:[;!]|$)/.test(s),
    ],
    ['lone surrogates are kept, not replaced with U+FFFD', (s) => /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s)],
    [
      'with var() in a value, a {}-block not separated from the rest by whitespace is accepted (the spec drops the declaration)',
      (s) => /var\(/i.test(s) && s.includes('{'),
    ],
    NON_ASCII,
  ],
  firefox: [
    NON_ASCII,
    [
      'blocks or a string left open at the end of the input are closed wrongly when a closer or a backslash comes before (`--y:[(()` reads as `[(()]`, `--y:({"}` as `({"}")`, `--y:{(\\)` as `{(\\)}`, `--y:"\\` as `"\\""`)',
      (s) => (openAtEnd(s) || openStringAtEnd(s) !== null) && /[)\]}\\]/.test(s),
    ],
    ['a "}" (closing nothing) at the start of a declaration is dropped alone, not with the declaration', (s) => strayCloseCurly(s)],
  ],
  webkit: [
    NON_ASCII,
    [
      '"!important" inside a block left open at the end of the input counts as the importance',
      (s) => /[([{][^)\]}]*!\s*important\s*$/i.test(s),
    ],
    [
      // Seen on our filter's output too: `-\-` reads back as `--` (so `-\->`
      // as a <CDC-token>), a unit `\65 3` as `e3` (an exponent), `1e3` as `1000`.
      'element.style re-serializes a custom property value that has an escape from its tokens, lossily (identifiers unescaped, numbers by value)',
      (s) => s.includes('\\'),
      true,
    ],
  ],
}

/** One declaration as compared: [name, value as component-value JSON, important]. */
type Decl = [string, string, boolean]

function collapse(v: Json[]): Json[] {
  const out = v.filter((x, i) => !(x === ' ' && v[i - 1] === ' ')).map((x) => {
    if (!Array.isArray(x)) return x
    const head = x[0] === 'function' ? 2 : ['()', '[]', '{}'].includes(x[0] as string) ? 1 : x.length
    return [...x.slice(0, head), ...collapse(x.slice(head))]
  })
  while (out[0] === ' ') out.shift()
  while (out.at(-1) === ' ') out.pop()
  return out
}

/** A value text, as our component values. */
function valueJson(text: string): string {
  return JSON.stringify(collapse(componentsJson(parser, 0, parser.tokenize(text))))
}

/** Whether tape range [a, b) is a <declaration-value>? (no bad tokens, unmatched closers or top-level "!"). */
function validDeclarationValue(a: number, b: number): boolean {
  let depth = 0
  for (let i = a; i < b; i++) {
    const k = parser.kind[i]!
    if (k === K.BAD_STRING || k === K.BAD_URL) return false
    if (k === K.FUNCTION || k === K.OPEN_PAREN || k === K.OPEN_SQUARE || k === K.OPEN_CURLY) depth++
    else if (k === K.CLOSE_PAREN || k === K.CLOSE_SQUARE || k === K.CLOSE_CURLY) {
      if (!(parser.flags[i]! & TF_CLOSES)) return false
      depth--
    } else if (k === K.DELIM && parser.aux[i] === 0x21 && depth === 0) return false
  }
  return true
}

/**
 * Whether some custom property's value reads differently when its source
 * text (first to last value token) is whitespace-trimmed and re-tokenized.
 */
function trimmedTextDiffers(input: string): boolean {
  const n = parser.parseDeclarationList(input)
  const texts: [string, string][] = []
  for (let it = 0; it < n; it++) {
    const o = it * ITEM_STRIDE
    const [a, b] = [parser.items[o + 2]!, parser.items[o + 3]!]
    if (parser.items[o] !== ItemKind.DECLARATION || !parser.isCustomName(parser.items[o + 1]!) || a === b) continue
    const text = input.slice(parser.start[a]!, b < parser.n ? parser.start[b]! : input.length)
    texts.push([text, JSON.stringify(collapse(componentsJson(parser, a, b)))])
  }
  return texts.some(([text, v]) => valueJson(text.replace(/^[ \t\n\r\f]+|[ \t\n\r\f]+$/g, '')) !== v)
}

/** Whether a block or function is left open at the end of the input. */
function openAtEnd(input: string): boolean {
  const n = parser.tokenize(input)
  let depth = 0
  for (let i = 0; i < n; i++) {
    const k = parser.kind[i]
    if (k === K.FUNCTION || k === K.OPEN_PAREN || k === K.OPEN_SQUARE || k === K.OPEN_CURLY) depth++
    else if (parser.flags[i]! & TF_CLOSES) depth--
  }
  return depth > 0
}

/** The source text of a string token left open at the end of the input, if any. */
function openStringAtEnd(input: string): string | null {
  const n = parser.tokenize(input)
  if (n === 0 || parser.kind[n - 1] !== K.STRING) return null
  const text = input.slice(parser.start[n - 1]!)
  const closed = text.length > 1 && text.endsWith(text[0]!) && !/(?:^|[^\\])(?:\\\\)*\\.$/.test(text)
  return closed ? null : text
}

/** Whether a declaration starts with a "}" that closes nothing. */
function strayCloseCurly(input: string): boolean {
  const n = parser.tokenize(input)
  let atStart = true
  for (let i = 0; i < n; i++) {
    const k = parser.kind[i]
    if (k === K.SEMICOLON) atStart = true
    else if (k === K.CLOSE_CURLY && !(parser.flags[i]! & TF_CLOSES)) {
      if (atStart) return true
    } else if (k !== K.WHITESPACE) atStart = false
  }
  return false
}

const SUBSTITUTION = /^(var|env|attr|if|inherit)$|^--/i

/** Whether tape range [a, b) has a var()-like function. */
function hasSubstitution(a: number, b: number): boolean {
  for (let i = a; i < b; i++) if (parser.kind[i] === K.FUNCTION && SUBSTITUTION.test(parser.value(i))) return true
  return false
}

/** Our prediction of the compared part of element.style for a style attribute. */
function ours(input: string): Decl[] {
  const n = parser.parseDeclarationList(input)
  const raw: { name: string; a: number; b: number; important: boolean }[] = []
  for (let it = 0; it < n; it++) {
    const o = it * ITEM_STRIDE
    if (parser.items[o] !== ItemKind.DECLARATION) continue
    raw.push({ name: parser.value(parser.items[o + 1]!), a: parser.items[o + 2]!, b: parser.items[o + 3]!, important: parser.items[o + 4] === 1 })
  }
  const won = new Map<string, [string, boolean]>()
  const colors: [string | null, boolean][] = []
  unpredictable.clear()
  for (const d of raw) {
    let name = d.name
    let value: string
    if (name.startsWith('--')) {
      // "--" itself is reserved, not a custom property.
      if (name === '--' || !validDeclarationValue(d.a, d.b)) continue
      if (hasSubstitution(d.a, d.b)) unpredictable.add(name)
      value = JSON.stringify(collapse(componentsJson(parser, d.a, d.b)))
    } else {
      name = name.toLowerCase()
      if (name !== 'color') continue
      const v = componentsJson(parser, d.a, d.b)
      const single = v.length === 1 && Array.isArray(v[0]) && v[0][0] === 'ident' && NAMED_COLORS.has(String(v[0][1]).toLowerCase())
      colors.push([single ? String((v[0] as Json[])[1]).toLowerCase() : null, d.important])
      if (!single) continue
      value = JSON.stringify([['ident', String((v[0] as Json[])[1]).toLowerCase()]])
    }
    const prev = won.get(name)
    if (!prev || d.important || !prev[1]) won.set(name, [value, d.important])
  }
  // color is only predictable when every color declaration was.
  if (colors.some(([v]) => v === null)) won.delete('color')
  return [...won]
    .filter(([name]) => !unpredictable.has(name))
    .map(([name, [v, imp]]): Decl => [name, v, imp])
    .sort((x, y) => (x[0] < y[0] ? -1 : 1))
}

/** Custom properties of the last `ours` call that aren't compared. */
const unpredictable = new Set<string>()

// Runs in the page (self-contained; serialized by Playwright).
function cssDump(inputs: string[]): [string, string, string][][] {
  const el = document.createElement('div')
  return inputs.map((s) => {
    el.setAttribute('style', s)
    const out: [string, string, string][] = []
    for (let i = 0; i < el.style.length; i++) {
      const n = el.style[i]!
      out.push([n, el.style.getPropertyValue(n), el.style.getPropertyPriority(n)])
    }
    return out
  })
}

/** The browser's element.style, reduced to what `ours` predicts. */
function browserDecls(raw: [string, string, string][], colorPredictable: boolean): Decl[] {
  return raw
    .filter(([n]) => (n.startsWith('--') && !unpredictable.has(n)) || (n === 'color' && colorPredictable))
    .map(([n, v, p]): Decl => [n, valueJson(v), p === 'important'])
    .sort((x, y) => (x[0] < y[0] ? -1 : 1))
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
    this.page = await this.browser.newPage()
    await this.page.setContent(`<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`)
    await this.page.evaluate(`globalThis.cssDump = ${cssDump.toString()}`)
    return this
  }
  dump(inputs: string[]): Promise<[string, string, string][][]> {
    return this.page.evaluate((i) => cssDump(i), inputs)
  }
}

/** Compares one input; returns a description of the divergence, or null. */
function compare(input: string, raw: [string, string, string][]): string | null {
  const mine = ours(input)
  // Ours dropped color iff it was unpredictable; then don't compare it.
  const colorPredictable = mine.some((d) => d[0] === 'color') || !hasColor(input)
  const theirs = browserDecls(raw, colorPredictable)
  const a = JSON.stringify(mine)
  const b = JSON.stringify(theirs)
  return a === b ? null : `browser ${b}\nours    ${a}`
}

function hasColor(input: string): boolean {
  const n = parser.parseDeclarationList(input)
  for (let it = 0; it < n; it++) {
    const o = it * ITEM_STRIDE
    if (parser.items[o] === ItemKind.DECLARATION && parser.valueIs(parser.items[o + 1]!, 'color')) return true
  }
  return false
}

const filtered = (s: string) => filterDeclarations(s, 0, s.length, POLICY)

async function minimize(input: string, stillDiverges: (cands: string[]) => Promise<boolean[]>): Promise<string> {
  let current = input
  for (let size = Math.max(1, current.length >> 1); size >= 1; size = size === 1 ? 0 : size >> 1) {
    let progressed = true
    while (progressed) {
      progressed = false
      const cands: string[] = []
      for (let i = 0; i < current.length; i += size) cands.push(current.slice(0, i) + current.slice(i + size))
      const hit = (await stillDiverges(cands)).findIndex(Boolean)
      if (hit >= 0) {
        current = cands[hit]!
        progressed = true
      }
    }
  }
  return current
}

async function main() {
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

  if (opts.probe) {
    for (const engine of engines) {
      const got = await engine.dump(opts.probe)
      for (const [i, s] of opts.probe.entries()) {
        const diff = compare(s, got[i]!)
        console.log(`\n== ${JSON.stringify(s)} [${engine.name}] ${diff ? 'DIFFERENT' : 'SAME'}`)
        console.log(`-- ${engine.name} element.style: ${JSON.stringify(got[i])}`)
        if (diff) console.log(diff)
        console.log(`-- filtered: ${JSON.stringify(filtered(s))}`)
      }
    }
    await Promise.all(engines.map((e) => e.browser.close()))
    return
  }

  const runs = Number(opts.runs)
  const seed = opts.seed !== undefined ? Number(opts.seed) : Date.now() % 2 ** 31
  const inputs = [...new Set(fc.sample(cssListArbitrary(PROPS), { numRuns: runs, seed }))]
  const known = new Map<string, number>()
  const knownAs = (engine: string, s: string, kind: string) =>
    opts['skip-known'] ? KNOWN_DEVIATIONS[engine]?.find(([, hit, filtered]) => (kind === 'input' || filtered) && hit(s))?.[0] : undefined
  console.log(`seed=${seed} inputs=${inputs.length} browsers=${engines.map((e) => `${e.name} ${e.browser.version()}`).join(', ')}`)
  mkdirSync(FINDINGS_DIR, { recursive: true })

  let findings = 0
  let compared = 0
  const seen = new Set<string>()
  const maxFindings = Number(opts['max-findings'])
  const batchSize = Number(opts.batch)
  for (const engine of engines) {
    for (let start = 0; start < inputs.length && findings < maxFindings; start += batchSize) {
      const batch = inputs.slice(start, start + batchSize)
      // Each input as is, and our filter's output for it.
      const outputs = batch.map(filtered)
      const [got, gotOut] = await Promise.all([engine.dump(batch), engine.dump(outputs)])
      for (let i = 0; i < batch.length && findings < maxFindings; i++) {
        for (const [kind, s, raw] of [['input', batch[i]!, got[i]!], ['filtered', outputs[i]!, gotOut[i]!]] as const) {
          const k = knownAs(engine.name, s, kind)
          if (k) {
            known.set(`${engine.name}: ${k}`, (known.get(`${engine.name}: ${k}`) ?? 0) + 1)
            continue
          }
          compared++
          if (!compare(s, raw)) continue
          const diverges = async (cands: string[]) => {
            const r = await engine.dump(cands)
            return cands.map((c, j) => compare(c, r[j]!) !== null)
          }
          const minimal = await minimize(s, diverges)
          const km = knownAs(engine.name, minimal, kind)
          if (km) {
            known.set(`${engine.name}: ${km}`, (known.get(`${engine.name}: ${km}`) ?? 0) + 1)
            continue
          }
          const key = `${engine.name}:${minimal}`
          if (seen.has(key)) continue
          seen.add(key)
          findings++
          const [raw2] = await engine.dump([minimal])
          const diff = compare(minimal, raw2!)
          const finding = { engine: engine.name, kind, minimal, original: s, from: batch[i], seed, diff }
          const hash = createHash('sha1').update(key).digest('hex').slice(0, 10)
          writeFileSync(`${FINDINGS_DIR}css-${engine.name}-${hash}.json`, JSON.stringify(finding, null, 2) + '\n')
          console.log(`\n[${engine.name}, ${kind}] ${JSON.stringify(minimal)}\n${diff}`)
        }
      }
    }
  }
  for (const [label, n] of known) console.log(`not compared, known deviation (${n} inputs), ${label}`)
  console.log(`\n${compared} comparisons, ${findings} divergence(s) written to fuzz/findings/.`)
  await Promise.all(engines.map((e) => e.browser.close()))
  process.exitCode = findings > 0 ? 1 : 0
}

await main()
