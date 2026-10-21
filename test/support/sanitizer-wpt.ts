// Shared by the WPT Sanitizer API runners (test/sanitizer-wpt.test.ts runs
// them through the tree builder's hooks, test/sanitizer-api-wpt.test.ts
// through the public API): the .dat case setup, tree dump normalization,
// and the html5lib-format testcases inlined in the .html runners.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { VENDOR_DIR, type SuiteCase } from './dat.ts'

/** `{{host}}` in the .sub.dat files (WPT substitutes the test server's host). */
export const HOST = 'web-platform.test'

/** The method a file's runner uses when a case has no #method. */
const DEFAULT_METHOD: Record<string, string> = {
  'sethtml-unsafety.sub.dat': 'setHTMLUnsafe',
  'sethtmlunsafe-toplevel-template-script.sub.dat': 'setHTMLUnsafe',
}

/** A .dat case's method, `sanitizer` option (JSON; unparsable means absent), context, input and expected dump. */
export function datCase(c: SuiteCase) {
  const f = c.fields
  const method = f.method ?? DEFAULT_METHOD[c.file] ?? 'setHTML'
  let config: unknown
  try {
    config = JSON.parse(f.config ?? '')
  } catch {
    config = undefined
  }
  return {
    safe: method === 'setHTML',
    config,
    context: f['document-fragment'] ?? 'div',
    html: (f.data ?? '').replaceAll('{{host}}', HOST),
    expected: normalize((f.document ?? '').replaceAll('{{host}}', HOST), false),
    error: f.error,
  }
}

/**
 * Normalize a dump for comparison: WPT's harness reads comments as
 * "<!--data-->" (html5lib dumps add a space on each side), reads an odd
 * indent as the next level (a few expectations have one), and attribute order
 * doesn't matter to isEqualNode.
 */
export function normalize(dump: string, ours: boolean): string {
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

// ---- Inline testcases in the .html runners ----
//
// Several runners carry html5lib-format cases in <script type=html5lib-...>
// blocks and run them through setHTML / setHTMLUnsafe on a <div> (or a
// shadow root, which parses the same way). The fragment parsing ones are
// ported; Document.parseHTML (sanitizer-parseHTML.html) needs document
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
export function inlineGroups(file: string): [id: string, cases: Record<string, string>[]][] {
  const html = readFileSync(join(VENDOR_DIR, 'sanitizer-api', file), 'utf8')
  const out: [string, Record<string, string>[]][] = []
  for (const m of html.matchAll(/<script([^>]*type="html5lib-tests?(?:cases)?"[^>]*)>([\s\S]*?)<\/script>/g)) {
    out.push([/id="([^"]*)"/.exec(m[1]!)?.[1] ?? '', parseTestcases(m[2]!)])
  }
  return out
}

export interface Run {
  method: 'setHTML' | 'setHTMLUnsafe'
  /**
   * The `sanitizer` option, as the WPT test passes it: by default the case's
   * #config (JSON: a dictionary or "default"), or absent; a SanitizerSpec
   * for a `new Sanitizer(…)`.
   */
  sanitizer?: unknown
}

/**
 * A `new Sanitizer(config)` in a WPT test (then `removeUnsafe()` if set):
 * each runner builds it its own way (the public API runner as a Sanitizer,
 * the tree builder runner as the configuration).
 */
export class SanitizerSpec {
  readonly config: unknown
  readonly removeUnsafe: boolean
  constructor(config: unknown, removeUnsafe = false) {
    this.config = config
    this.removeUnsafe = removeUnsafe
  }
}

const fromCase = (tc: Record<string, string>) => (tc.config ? JSON.parse(tc.config) : undefined)

/** Per runner: which groups run, and how. */
export const INLINE: Record<string, (group: string, tc: Record<string, string>) => Run[]> = {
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
    { method: 'setHTML', sanitizer: new SanitizerSpec({ javascriptURLs: true }) },
    { method: 'setHTMLUnsafe', sanitizer: { javascriptURLs: false } },
    { method: 'setHTMLUnsafe', sanitizer: new SanitizerSpec({ javascriptURLs: false }) },
    { method: 'setHTMLUnsafe', sanitizer: new SanitizerSpec({}, true) },
  ],
}

/** sanitizer-javascript-url.html's generated MathML cases (its tag list comes from /mathml/support, not vendored). */
const MATHML_TAGS = ['mi', 'mn', 'mo', 'ms', 'mtext', 'mspace', 'mrow', 'mfrac', 'msqrt', 'mroot', 'mstyle',
  'merror', 'mpadded', 'mphantom', 'msub', 'msup', 'msubsup', 'munder', 'mover', 'munderover', 'mmultiscripts',
  'mtable', 'mtr', 'mtd', 'semantics', 'annotation', 'annotation-xml', 'maction', 'menclose', 'mfenced']
export const mathmlCases = MATHML_TAGS.flatMap((tag) =>
  ['href', 'xlink:href'].map((attr) => ({
    data: `<math><${tag} ${attr}="javascript:alert(1)"></${tag}></math>`,
    document: `| <math math>\n|   <math ${tag}>`,
  })))


export interface InlineRun {
  /** Stable id: file, group/index, run number, method. */
  id: string
  safe: boolean
  sanitizer: unknown
  context: string
  html: string
  expected: string
}

/** Every inline testcase × its runner's runs. */
export function inlineRuns(): InlineRun[] {
  const out: InlineRun[] = []
  for (const [file, runsFor] of Object.entries(INLINE)) {
    const groups = inlineGroups(file)
    if (file === 'sanitizer-javascript-url.html') groups.push(['mathml-all-elements', mathmlCases])
    for (const [group, cases] of groups) {
      cases.forEach((tc, index) => {
        runsFor(group, tc).forEach((run, k) => {
          out.push({
            id: `${file} ${group || '-'}/${index} #${k} ${run.method}`,
            safe: run.method === 'setHTML',
            sanitizer: run.sanitizer,
            context: tc['document-fragment'] ?? 'div',
            html: tc.data ?? '',
            expected: normalize(tc.document ?? '', false),
          })
        })
      })
    }
  }
  return out
}
