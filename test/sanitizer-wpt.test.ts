// The WPT Sanitizer API tree-construction cases (vendor/wpt/sanitizer-api/
// *.dat), run through the tree builder's parser sanitizer hooks with the
// compiled config, and compared as trees (the expectations describe the
// parsed fragment, not markup). Then the same cases through parse, sanitize,
// serialize (sanitize mode) and an unsanitized reparse, compared the same
// way: what a browser would build from our output. Mirrors the .html
// runners: `#config` is JSON (unparsable means absent), `#method` defaults
// per file, `#error` names the exception the config must throw, and the
// result is compared with isEqualNode semantics (attribute order ignored,
// adjacent text nodes kept apart).

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { parserSanitizer, removeUnsafe, sanitizerConfiguration } from '../src/sanitize/index.ts'
import { serialize } from '../src/serialize/index.ts'
import { TreeBuilder, dumpArena } from '../src/tree/index.ts'
import { VENDOR_DIR, loadSuite, type SuiteCase } from './support/dat.ts'

/** `{{host}}` in the .sub.dat files (WPT substitutes the test server's host). */
const HOST = 'web-platform.test'

/** The method a file's runner uses when a case has no #method. */
const DEFAULT_METHOD: Record<string, string> = {
  'sethtml-unsafety.sub.dat': 'setHTMLUnsafe',
  'sethtmlunsafe-toplevel-template-script.sub.dat': 'setHTMLUnsafe',
}

/**
 * Cases this implementation is known to fail, with the reason. A listed case
 * must still fail (so the list only shrinks).
 */
const KNOWN_FAILURES: Record<string, string> = {}

/**
 * Normalize a dump for comparison: WPT's harness reads comments as
 * "<!--data-->" (html5lib dumps add a space on each side), reads an odd
 * indent as the next level (a few expectations have one), and attribute order
 * doesn't matter to isEqualNode.
 */
function normalize(dump: string, ours: boolean): string {
  const lines = dump === '' ? [] : dump.split('\n')
  const out: string[] = []
  let attrs: string[] = []
  let attrIndent = -1
  const flush = () => {
    out.push(...attrs.sort())
    attrs = []
    attrIndent = -1
  }
  for (let line of lines) {
    const m = /^\| ( *)(.*)$/s.exec(line)
    if (m === null) {
      // A continuation line of multi-line text.
      flush()
      out.push(line)
      continue
    }
    const indent = 2 * Math.ceil(m[1]!.length / 2)
    const content = m[2]!
    const pad = ' '.repeat(indent)
    const c = ours ? /^<!-- (.*) -->$/s.exec(content) : null
    line = c !== null ? `| ${pad}<!--${c[1]}-->` : `| ${pad}${content}`
    const isAttr = !content.startsWith('<') && !content.startsWith('"') && content !== 'content' && content.includes('="')
    if (isAttr && (attrIndent === -1 || attrIndent === indent)) {
      attrIndent = indent
      attrs.push(line)
      continue
    }
    flush()
    if (isAttr) {
      attrIndent = indent
      attrs.push(line)
    } else {
      out.push(line)
    }
  }
  flush()
  return out.join('\n')
}

/**
 * Cases whose serialized output reparses to a different tree, with the
 * reason. A listed case must still fail (so the list only shrinks).
 */
const KNOWN_REPARSE_FAILURES: Record<string, string> = {
  // Removing table structure leaves rows, cells, sections and cols where
  // the parser never builds them: on reparse they vanish or move (or, with
  // the table kept, an implied tbody/colgroup appears). The round-trip
  // fixpoint (ARCHITECTURE.md, phases 3-4, step 2) handles these.
  ...Object.fromEntries([71, 87, 88, 89, 90, 91, 104, 105, 115, 116].map((i) => [
    `sethtml-tree-construction.sub.dat#${i}`, 'table parts outside a table do not reparse',
  ])),
  // foreignObject replaced with its children leaves an HTML <div> directly
  // in <svg>; the serializer drops it (it would reparse as SVG).
  'sethtml-tree-construction.sub.dat#119': 'namespace-boundary drop',
  // setHTMLUnsafe on a <script> context: the raw text contains "</", which
  // sanitize mode drops. (The safe methods produce nothing for script.)
  'sethtml-unsafety.sub.dat#1': 'raw text containing "</" is dropped',
}

function run(b: TreeBuilder, c: SuiteCase): { threw?: string; dump?: string; html?: string } {
  const f = c.fields
  const method = f.method ?? DEFAULT_METHOD[c.file] ?? 'setHTML'
  const safe = method === 'setHTML'
  const context = f['document-fragment'] ?? 'div'
  let config: unknown
  try {
    config = JSON.parse(f.config ?? '')
  } catch {
    config = undefined
  }
  let san
  try {
    san = parserSanitizer(config, safe)
  } catch (e) {
    return { threw: (e as Error).name }
  }
  // "Parse HTML for insertion": the safe methods do nothing on a script element.
  if (safe && (context === 'script' || context === 'svg script')) return { dump: '', html: '' }
  const html = (f.data ?? '').replaceAll('{{host}}', HOST)
  const tree = b.parseFragment(html, context, { sanitizer: san })
  return { dump: dumpArena(tree), html: serialize(tree, { context, sanitize: true }) }
}

describe('WPT sanitizer-api tree construction', () => {
  const b = new TreeBuilder()
  for (const c of loadSuite('sanitizer-api')) {
    const f = c.fields
    test(`${c.id} ${JSON.stringify(f.data)} config=${f.config ?? '-'}`, () => {
      const result = run(b, c)
      const expected = normalize((f.document ?? '').replaceAll('{{host}}', HOST), false)
      const passed = f.error !== undefined
        ? result.threw === f.error
        : result.threw === undefined && normalize(result.dump!, true) === expected
      if (c.id in KNOWN_FAILURES) {
        expect(passed, `${c.id} now passes: remove it from KNOWN_FAILURES`).toBe(false)
        return
      }
      if (f.error !== undefined) expect(result.threw).toBe(f.error)
      else {
        expect(result.threw, 'threw').toBeUndefined()
        expect(normalize(result.dump!, true)).toBe(expected)
      }
    })
  }
})

describe('WPT sanitizer-api: serialized output reparses to the expected tree', () => {
  const b = new TreeBuilder()
  for (const c of loadSuite('sanitizer-api')) {
    const f = c.fields
    if (f.error !== undefined) continue
    test(`${c.id} ${JSON.stringify(f.data)} config=${f.config ?? '-'}`, () => {
      const result = run(b, c)
      const context = f['document-fragment'] ?? 'div'
      const reparsed = normalize(dumpArena(b.parseFragment(result.html!, context)), true)
      const expected = normalize((f.document ?? '').replaceAll('{{host}}', HOST), false)
      if (c.id in KNOWN_REPARSE_FAILURES) {
        expect(reparsed === expected, `${c.id} now passes: remove it from KNOWN_REPARSE_FAILURES`).toBe(false)
        return
      }
      expect(reparsed, `output: ${JSON.stringify(result.html)}`).toBe(expected)
    })
  }
})

// ---- Inline testcases in the .html runners ----
//
// Several runners carry html5lib-format cases in <script type=html5lib-...>
// blocks and run them through setHTML / setHTMLUnsafe on a <div> (or a
// shadow root, which parses the same way). Ported here for the fragment
// parsing ones; Document.parseHTML (sanitizer-parseHTML.html) needs document
// parsing with a sanitizer, which the tree builder doesn't take.

/** support/html5lib-testcase-support.js's parse_html5lib_testcases: blank lines separate cases. */
function parseTestcases(text: string): Record<string, string>[] {
  const cases: Record<string, string>[] = []
  let current: Record<string, string[]> = {}
  let state: string | undefined
  const add = () => {
    if (Object.keys(current).length > 0) cases.push(Object.fromEntries(Object.entries(current).map(([k, v]) => [k, v.join('\n')])))
  }
  for (const line of text.split('\n')) {
    if (!line) {
      add()
      state = undefined
      current = {}
    } else if (line[0] === '#') {
      state = line.slice(1)
      current[state] = []
    } else if (state !== undefined) {
      current[state]!.push(line)
    }
  }
  add()
  return cases
}

/** The html5lib-format script blocks of a runner, by id ('' for none). */
function inlineGroups(file: string): [id: string, cases: Record<string, string>[]][] {
  const html = readFileSync(join(VENDOR_DIR, 'sanitizer-api', file), 'utf8')
  const out: [string, Record<string, string>[]][] = []
  for (const m of html.matchAll(/<script([^>]*type="html5lib-tests?(?:cases)?"[^>]*)>([\s\S]*?)<\/script>/g)) {
    out.push([/id="([^"]*)"/.exec(m[1]!)?.[1] ?? '', parseTestcases(m[2]!)])
  }
  return out
}

interface Run {
  method: 'setHTML' | 'setHTMLUnsafe'
  /** The `sanitizer` option; by default the case's #config (JSON), or absent. */
  sanitizer?: unknown
}

const fromCase = (tc: Record<string, string>) => (tc.config ? JSON.parse(tc.config) : undefined)

/** A Sanitizer({}) after removeUnsafe(), as a configuration dictionary. */
function afterRemoveUnsafe(): unknown {
  const c = sanitizerConfiguration({})
  removeUnsafe(c)
  return c
}

/** Per runner: which groups run, and how. */
const INLINE: Record<string, (group: string, tc: Record<string, string>) => Run[]> = {
  'html5lib-basics.html': () => [{ method: 'setHTMLUnsafe', sanitizer: undefined }],
  'sanitizer-basic-filtering.html': (_, tc) => [
    { method: 'setHTML', sanitizer: fromCase(tc) },
    { method: 'setHTMLUnsafe', sanitizer: fromCase(tc) },
  ],
  'sanitizer-in-noahs-ark.html': (_, tc) => [
    { method: 'setHTML', sanitizer: fromCase(tc) },
    ...(tc.config ? [{ method: 'setHTMLUnsafe', sanitizer: fromCase(tc) } as const] : []),
  ],
  'sanitizer-duplicate-html-body.html': (group, tc) => (group === 'fragment' ? [{ method: 'setHTML', sanitizer: fromCase(tc) }] : []),
  'sanitizer-processing-instructions.html': (group, tc) => [
    ...(group !== 'safe-only' ? [{ method: 'setHTMLUnsafe', sanitizer: fromCase(tc) } as const] : []),
    ...(group !== 'unsafe-only' ? [{ method: 'setHTML', sanitizer: fromCase(tc) } as const] : []),
  ],
  'sanitizer-javascript-url.html': () => [
    { method: 'setHTML', sanitizer: {} },
    { method: 'setHTML', sanitizer: { javascriptURLs: false } },
    { method: 'setHTML', sanitizer: { javascriptURLs: true } },
    { method: 'setHTML', sanitizer: sanitizerConfiguration({ javascriptURLs: true }) },
    { method: 'setHTMLUnsafe', sanitizer: { javascriptURLs: false } },
    { method: 'setHTMLUnsafe', sanitizer: sanitizerConfiguration({ javascriptURLs: false }) },
    { method: 'setHTMLUnsafe', sanitizer: afterRemoveUnsafe() },
  ],
}

/** sanitizer-javascript-url.html's generated MathML cases (its tag list comes from /mathml/support, not vendored). */
const MATHML_TAGS = ['mi', 'mn', 'mo', 'ms', 'mtext', 'mspace', 'mrow', 'mfrac', 'msqrt', 'mroot', 'mstyle',
  'merror', 'mpadded', 'mphantom', 'msub', 'msup', 'msubsup', 'munder', 'mover', 'munderover', 'mmultiscripts',
  'mtable', 'mtr', 'mtd', 'semantics', 'annotation', 'annotation-xml', 'maction', 'menclose', 'mfenced']
const mathmlCases = MATHML_TAGS.flatMap((tag) =>
  ['href', 'xlink:href'].map((attr) => ({
    data: `<math><${tag} ${attr}="javascript:alert(1)"></${tag}></math>`,
    document: `| <math math>\n|   <math ${tag}>`,
  })))

describe('WPT sanitizer-api inline testcases', () => {
  const b = new TreeBuilder()
  for (const [file, runsFor] of Object.entries(INLINE)) {
    const groups = inlineGroups(file)
    if (file === 'sanitizer-javascript-url.html') groups.push(['mathml-all-elements', mathmlCases])
    for (const [group, cases] of groups) {
      cases.forEach((tc, index) => {
        for (const run of runsFor(group, tc)) {
          const name = `${file} ${group}/${index} ${run.method} ${JSON.stringify(tc.data)} sanitizer=${(JSON.stringify(run.sanitizer) ?? "-").slice(0, 60)}`
          test(name, () => {
            const context = tc['document-fragment'] ?? 'div'
            const san = parserSanitizer(run.sanitizer, run.method === 'setHTML')
            const tree = b.parseFragment(tc.data ?? '', context, { sanitizer: san })
            const expected = normalize(tc.document ?? '', false)
            expect(normalize(dumpArena(tree), true)).toBe(expected)
            // And through sanitize-mode serialization and an unsanitized reparse.
            const html = serialize(tree, { context, sanitize: true })
            const reparsed = normalize(dumpArena(b.parseFragment(html, context)), true)
            if (/^\| *<\?/m.test(expected)) {
              // Processing instructions are always dropped from sanitized output (decided default 2).
              expect(reparsed).not.toBe(expected)
            } else {
              expect(reparsed, `output: ${JSON.stringify(html)}`).toBe(expected)
            }
          })
        }
      })
    }
  }
})
