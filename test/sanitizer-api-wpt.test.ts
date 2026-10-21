// The WPT Sanitizer API suite through the public API: every .dat case and
// every inline html5lib-format case of the .html runners (see
// test/support/sanitizer-wpt.ts), with setHTML mapped to
// createSanitizer(config).sanitize and setHTMLUnsafe to .sanitizeUnsafe, and
// the contexts that parse like body (div, p) to 'body'. The output is
// reparsed (no sanitizer, same context) and compared with the expected tree:
// what a browser would build from it. Every output must also be idempotent.
//
// Ratchet baseline (test/baseline/sanitizer-api.json, case id -> reason):
// a case outside it must pass, a case in it must still fail; `pnpm
// baseline` rewrites it (keeping the reasons of cases still listed).

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { afterAll, describe, expect, test } from 'vitest'
import { createSanitizer, type SanitizeOptions } from '../src/index.ts'
import { TreeBuilder, dumpArena } from '../src/tree/index.ts'
import { loadSuite } from './support/dat.ts'
import { datCase, inlineRuns, normalize } from './support/sanitizer-wpt.ts'

const UPDATE = process.env.UPDATE_BASELINE === '1'
const BASELINE = new URL('./baseline/sanitizer-api.json', import.meta.url).pathname
const known: Record<string, string> = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, 'utf8')) : {}
const failing: Record<string, string> = {}

/** Reasons for cases whose expected tree no markup reparses to (the output still round-trips). */
const UNREPRESENTABLE: Record<string, string> = {
  // Removing table structure leaves rows, cells, sections and cols where the
  // parser never builds them: on reparse they vanish or move (or, with the
  // table kept, an implied tbody/tr appears). The fixpoint then sanitizes
  // the output again: what is left is the content without that structure,
  // or nothing when every reparse re-creates an element the config replaces.
  'sethtml-tree-construction.sub.dat#71': 'unrepresentable: table parts outside a table (output <div></div>)',
  'sethtml-tree-construction.sub.dat#87': 'unrepresentable: table parts outside a table (output xy)',
  'sethtml-tree-construction.sub.dat#88': 'unrepresentable: table parts outside a table (output yx)',
  'sethtml-tree-construction.sub.dat#89': 'unrepresentable: table parts outside a table (output y<div>x</div>)',
  'sethtml-tree-construction.sub.dat#90': 'unrepresentable: table parts outside a table (output aybc)',
  'sethtml-tree-construction.sub.dat#91': 'unrepresentable: table parts outside a table (output yx)',
  'sethtml-tree-construction.sub.dat#104': "unrepresentable: td directly in tbody (tr replaced); a reparse implies the tr again (output '')",
  'sethtml-tree-construction.sub.dat#105': 'unrepresentable: table parts outside a table (output <!-- x -->y)',
  'sethtml-tree-construction.sub.dat#115': "unrepresentable: tr directly in table (tbody replaced); a reparse implies the tbody again (output '')",
  'sethtml-tree-construction.sub.dat#116': "unrepresentable: col directly in table (colgroup replaced); a reparse implies the colgroup again (output '')",
  // foreignObject replaced with its children leaves an HTML div directly in
  // svg; the serializer drops it (it would reparse outside the svg).
  'sethtml-tree-construction.sub.dat#119': 'unrepresentable: HTML element directly in svg (output <svg></svg>)',
}

interface Outcome {
  passed: boolean
  threw?: Error
  out?: string
}

/** Why a failing case fails, for a new baseline entry. */
function classify(id: string, safe: boolean, context: string, expected: string, o: Outcome): string {
  if (o.threw?.message.includes('unknown key')) return 'unknown keys throw (rule 4); WebIDL ignores them'
  if (/^\| *<\?/m.test(expected)) return 'processing instructions are never output (decided default 2)'
  if (o.threw?.message.includes('SanitizeOptions.context')) return `${context} context: not a SanitizeOptions.context (TypeError, §7)`
  return UNREPRESENTABLE[id] ?? `unclassified: output ${JSON.stringify(o.out)}`
}

const b = new TreeBuilder()

/** WPT contexts that parse exactly like body. */
const LIKE_BODY = new Set(['div', 'p'])

function check(id: string, safe: boolean, config: unknown, html: string, wptContext: string, expected: string, error?: string): void {
  let o: Outcome
  let run: ((html: string, options?: SanitizeOptions) => string) | undefined
  const context = LIKE_BODY.has(wptContext) ? 'body' : wptContext
  const options = { context } as SanitizeOptions
  try {
    const s = createSanitizer(config as never)
    run = safe ? s.sanitize.bind(s) : s.sanitizeUnsafe.bind(s)
    // A config invalid only with sanitizeUnsafe's permissive defaults, or an unsupported context, throws here.
    run('', options)
  } catch (e) {
    run = undefined
    o = { passed: (e as Error).name === error, threw: e as Error }
  }
  if (run !== undefined) {
    const out = run(html, options)
    expect(run(out, options), `idempotent: ${JSON.stringify(out)}`).toBe(out)
    const reparsed = normalize(dumpArena(b.parseFragment(out, context)), true)
    o = { passed: error === undefined && reparsed === expected, out }
    if (!o.passed && !(id in known) && !UPDATE) expect(reparsed, `output: ${JSON.stringify(out)}`).toBe(expected)
  }
  if (!o!.passed) failing[id] = known[id] ?? classify(id, safe, context, expected, o!)
  if (UPDATE) return
  if (id in known) expect(o!.passed, `${id} now passes: run \`pnpm baseline\` to ratchet`).toBe(false)
  else expect(o!.passed, o!.threw ? `threw ${o!.threw}` : `output ${JSON.stringify(o!.out)}`).toBe(true)
}

describe('WPT sanitizer-api .dat cases, public API', () => {
  for (const c of loadSuite('sanitizer-api')) {
    const f = c.fields
    test(`${c.id} ${JSON.stringify(f.data)} config=${f.config ?? '-'}`, () => {
      const d = datCase(c)
      check(c.id, d.safe, d.config, d.html, d.context, d.expected, d.error)
    })
  }
})

describe('WPT sanitizer-api inline testcases, public API', () => {
  for (const r of inlineRuns()) {
    test(`${r.id} ${JSON.stringify(r.html)}`, () => {
      check(r.id, r.safe, r.sanitizer, r.html, r.context, r.expected)
    })
  }
})

afterAll(() => {
  if (UPDATE) writeFileSync(BASELINE, JSON.stringify(Object.fromEntries(Object.entries(failing).sort(([a], [b]) => (a < b ? -1 : 1))), null, 1) + '\n')
})
