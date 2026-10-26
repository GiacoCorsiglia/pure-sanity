// Throughput benchmark: our sanitizer vs. the libraries we aim to replace.
//   pnpm bench                 # everything
//   pnpm bench --only ours     # substring match on implementation name
//   pnpm bench --check         # CI: the public API against bench/speed-baseline.json, exit 1 on regression
//   pnpm bench --check --update-baseline   # re-measure and rewrite the reference scores
//
// Each case runs for a fixed time budget after warm-up, with an iteration cap
// (isomorphic-dompurify exhausted an 8 GB heap in an uncapped loop on 509 KB).

import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { parseArgs } from 'node:util'
import DOMPurify from 'isomorphic-dompurify'
import { Parser } from 'htmlparser2'
import * as parse5 from 'parse5'
import sanitizeHtml from 'sanitize-html'
import { Sanitizer, sanitize } from '../src/index.ts'
import { NotImplementedError, parseFragment } from '../src/implementation/parser-entry.ts'
import { SanitizeEngine, parserSanitizer } from '../src/implementation/sanitize/index.ts'
import { Serializer } from '../src/implementation/serialize/index.ts'
import { Tokenizer } from '../src/implementation/tokenizer/index.ts'
import { TreeBuilder } from '../src/implementation/tree/index.ts'
import { CompiledCssPolicy, CssFilter, CssParser, CssTokenizer } from '../src/implementation/css/index.ts'
import { CORPUS, CSS_BENCH_PROPERTIES, CSS_CORPUS } from './corpus.ts'
import { SLACK, score } from './speed-check.ts'

const { values: opts } = parseArgs({
  options: {
    only: { type: 'string' },
    'budget-ms': { type: 'string', default: '1000' },
    'max-iters': { type: 'string', default: '2000' },
    check: { type: 'boolean', default: false },
    'update-baseline': { type: 'boolean', default: false },
  },
})

const ourParserReady = (() => {
  try {
    parseFragment('')
    return true
  } catch (e) {
    if (e instanceof NotImplementedError) return false
    throw e
  }
})()

const tokenizer = new Tokenizer()
const builder = new TreeBuilder()
const serializer = new Serializer()
const engine = new SanitizeEngine()
const safeDefault = parserSanitizer(undefined, true)
// The public API: the safe default, and a reused Sanitizer for a rich-text
// config using the extensions (comments and data attributes off, as
// sanitize() would default them for the same dictionary).
const publicExtensions = { sanitizer: new Sanitizer({
  elements: ['p', 'b', 'i', 'em', 'strong', 'ul', 'ol', 'li', 'br', 'img', 'div', 'span', 'table', 'tr', 'td', 'tbody',
    { name: 'a', attributes: ['href', 'title'], $setAttributes: { rel: 'noopener nofollow' } }],
  attributes: ['src', { name: 'class', $value: { type: 'tokens', allow: ['lead', 'lang-*'] } }],
  $urls: { schemes: { https: true, mailto: true } },
  comments: false,
  dataAttributes: false,
}) }

const IMPLS: Record<string, (s: string) => unknown> = {
  'floor: indexOf("<") scan': (s) => {
    let n = 0
    let i = -1
    while ((i = s.indexOf('<', i + 1)) !== -1) n++
    return n
  },
  'htmlparser2 tokenize (not spec)': (s) => new Parser({}).end(s),
  'ours: tokenize': (s) => {
    tokenizer.reset(s)
    let n = 0
    while (tokenizer.next() !== 0) n++
    return n
  },
  'parse5 parseFragment (spec, no sanitize)': (s) => parse5.parseFragment(s),
  'sanitize-html': (s) => sanitizeHtml(s),
  'isomorphic-dompurify': (s) => DOMPurify.sanitize(s),
  ...(ourParserReady ? { 'ours: parseFragment': (s: string) => parseFragment(s) } : {}),
  // Serialization, unsanitized: the output side's cost on top of parsing.
  'ours: parseFragment + serialize': (s) => serializer.serialize(builder.parseFragment(s), { context: 'div' }),
  'ours: parseFragment + serialize (sanitize mode)': (s) =>
    serializer.serialize(builder.parseFragment(s), { context: 'div', sanitize: true }),
  // The sanitizer end to end (default config, body context): one round, no
  // reparse when the output is plain. "always verify" reparses every output,
  // so the difference from the line above it is the verification's cost.
  'ours: sanitized parse + serialize, no round trip': (s) =>
    serializer.serialize(builder.parseFragment(s, 'body', { sanitizer: safeDefault }), { context: 'body', sanitize: true }),
  'ours: sanitize (internal engine)': (s) => engine.sanitize(s),
  'ours: sanitize, always verify': (s) => engine.sanitizeChecked(s),
  // The public API (what users call): sanitize(html, { sanitizer }).
  'ours: sanitize()': (s) => sanitize(s),
  'ours: sanitize(extensions Sanitizer)': (s) => sanitize(s, publicExtensions),
}

// CSS (style attribute values). postcss is sanitize-html's CSS parser,
// reached through sanitize-html's own dependency (not a direct one here).
const postcss = createRequire(createRequire(import.meta.url).resolve('sanitize-html'))('postcss') as {
  parse(css: string): { toString(): string }
}
const cssTokenizer = new CssTokenizer()
const cssParser = new CssParser()
const cssFilter = new CssFilter()
const cssPolicy = new CompiledCssPolicy({ properties: CSS_BENCH_PROPERTIES })
const allowedStyles = { '*': Object.fromEntries(CSS_BENCH_PROPERTIES.map((p) => [p, [/[\s\S]*/]])) }
const publicStyle = { sanitizer: new Sanitizer({ elements: [{ name: 'p', attributes: [{ name: 'style', $value: { type: 'style', properties: CSS_BENCH_PROPERTIES } }] }] }) }

const CSS_IMPLS: Record<string, (s: string) => unknown> = {
  'ours: css tokenize': (s) => {
    cssTokenizer.reset(s)
    let n = 0
    while (cssTokenizer.next() !== 0) n++
    return n
  },
  'ours: css parse (declaration list)': (s) => cssParser.parseDeclarationList(s),
  'ours: css filter (parse + check + serialize)': (s) => cssFilter.filter(s, cssPolicy),
  // The same through the public API, HTML included (a style rule on <p>).
  'ours: <p style> via sanitize (incl. HTML)': (s) =>
    sanitize(`<p style="${s.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}">x</p>`, publicStyle),
  'postcss parse': (s) => postcss.parse(s),
  'postcss parse + stringify': (s) => postcss.parse(s).toString(),
  // HTML parsing included: sanitize-html filters styles on a parsed attribute.
  'sanitize-html <p style> (incl. HTML)': (s) =>
    sanitizeHtml(`<p style="${s.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}">x</p>`, {
      allowedTags: ['p'],
      allowedAttributes: { p: ['style'] },
      allowedStyles,
    }),
}

const budget = Number(opts['budget-ms'])
const maxIters = Number(opts['max-iters'])

function run(cases: { name: string; input: string }[], impls: Record<string, (s: string) => unknown>): void {
  for (const { name, input } of cases) {
    console.log(`\n## ${name} (${(input.length / 1024).toFixed(1)} KB)`)
    for (const [impl, fn] of Object.entries(impls)) {
      if (opts.only && !impl.includes(opts.only)) continue
      try {
        fn(input)
      } catch (e) {
        // postcss rejects some invalid CSS a browser recovers from.
        console.log(`${impl.padEnd(48)} throws ${(e as Error).name}`)
        continue
      }
      for (let i = 0; i < Math.min(50, maxIters); i++) fn(input)
      let n = 0
      const t0 = performance.now()
      while (performance.now() - t0 < budget && n < maxIters) {
        fn(input)
        n++
      }
      const ms = (performance.now() - t0) / n
      const mbps = input.length / 1e6 / (ms / 1000)
      console.log(`${impl.padEnd(48)} ${(ms * 1000).toFixed(1).padStart(10)} µs/op ${mbps.toFixed(1).padStart(8)} MB/s`)
    }
  }
}

// The speed gate (bench/speed-check.ts): the public API on every corpus case.
function check(): void {
  const path = new URL('speed-baseline.json', import.meta.url)
  const baseline = JSON.parse(readFileSync(path, 'utf8')) as Record<string, number>
  const cases: [string, () => unknown][] = []
  for (const impl of ['ours: sanitize()', 'ours: sanitize(extensions Sanitizer)'])
    for (const { name, html } of CORPUS) cases.push([`${impl} / ${name}`, () => IMPLS[impl]!(html)])
  const styleImpl = 'ours: <p style> via sanitize (incl. HTML)'
  for (const { name, css } of CSS_CORPUS) cases.push([`${styleImpl} / ${name}`, () => CSS_IMPLS[styleImpl]!(css)])

  const scores: Record<string, number> = {}
  const failures: string[] = []
  console.log(`score = time per call ÷ calibration time per call; limit = reference × ${SLACK}\n`)
  for (const [key, fn] of cases) {
    const got = (scores[key] = score(fn))
    const ref = baseline[key]
    const limit = ref === undefined ? undefined : ref * SLACK
    const verdict = limit === undefined ? 'no reference' : got > limit ? 'FAIL' : 'ok'
    console.log(`${key.padEnd(72)} ${got.toFixed(4).padStart(10)} ${limit?.toFixed(4).padStart(10) ?? ''} ${verdict}`)
    if (!opts['update-baseline'] && verdict !== 'ok') failures.push(key)
  }
  if (opts['update-baseline']) {
    const rounded = Object.fromEntries(Object.entries(scores).map(([k, v]) => [k, Number(v.toPrecision(3))]))
    writeFileSync(path, JSON.stringify(rounded, null, 2) + '\n')
    console.log(`\nWrote ${path.pathname}`)
  } else if (failures.length) {
    console.log(`\n${failures.length} speed regression(s) (or cases without a reference score); see bench/speed-check.ts.`)
    process.exitCode = 1
  } else console.log('\nSpeed check passed.')
}

if (opts.check) check()
else {
  run(CORPUS.map((c) => ({ name: c.name, input: c.html })), IMPLS)
  console.log('\n# CSS (style attribute values)')
  run(CSS_CORPUS.map((c) => ({ name: c.name, input: c.css })), CSS_IMPLS)
}
