// Throughput benchmark: our sanitizer vs. the libraries we aim to replace.
//   pnpm bench                 # everything
//   pnpm bench --only ours     # substring match on implementation name
//
// Each case runs for a fixed time budget after warm-up, with an iteration cap
// (isomorphic-dompurify exhausted an 8 GB heap in an uncapped loop on 509 KB).

import { parseArgs } from 'node:util'
import DOMPurify from 'isomorphic-dompurify'
import { Parser } from 'htmlparser2'
import * as parse5 from 'parse5'
import sanitizeHtml from 'sanitize-html'
import { NotImplementedError, parseFragment } from '../src/index.ts'
import { SanitizeEngine, parserSanitizer } from '../src/sanitize/index.ts'
import { Serializer } from '../src/serialize/index.ts'
import { Tokenizer } from '../src/tokenizer/index.ts'
import { TreeBuilder } from '../src/tree/index.ts'
import { CORPUS } from './corpus.ts'

const { values: opts } = parseArgs({
  options: {
    only: { type: 'string' },
    'budget-ms': { type: 'string', default: '1000' },
    'max-iters': { type: 'string', default: '2000' },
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
  'ours: sanitize': (s) => engine.sanitize(s),
  'ours: sanitize, always verify': (s) => engine.sanitizeChecked(s),
}

const budget = Number(opts['budget-ms'])
const maxIters = Number(opts['max-iters'])

for (const { name, html } of CORPUS) {
  console.log(`\n## ${name} (${(html.length / 1024).toFixed(1)} KB)`)
  for (const [impl, fn] of Object.entries(IMPLS)) {
    if (opts.only && !impl.includes(opts.only)) continue
    for (let i = 0; i < Math.min(50, maxIters); i++) fn(html)
    let n = 0
    const t0 = performance.now()
    while (performance.now() - t0 < budget && n < maxIters) {
      fn(html)
      n++
    }
    const ms = (performance.now() - t0) / n
    const mbps = html.length / 1e6 / (ms / 1000)
    console.log(`${impl.padEnd(48)} ${(ms * 1000).toFixed(1).padStart(10)} µs/op ${mbps.toFixed(1).padStart(8)} MB/s`)
  }
}
