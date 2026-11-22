// The "Content" check (docs/TESTING.md, "Properties"; SPEC "`sanitize` and
// `sanitizeUnsafe`", "Deviations" §1–§3), shared by the tree-construction
// conformance run and the content property.
import { sanitizeUnsafe } from '../../src/index.ts'
import { parseHtmlFragment, tokenizeHtml } from '../../src/parser.ts'
import { parseDump, writeDump } from './dump.ts'
import { serializeDump } from './serialize-dump.ts'
import { emptySelectedContent, specNormalize } from './spec-normalize.ts'

/**
 * Checks `sanitizeUnsafe(html)` with no sanitizer in `context` against
 * `expected`, the dump of `html`'s fragment parse: '' when it holds, else
 * what's wrong. Where the normalized tree can be written as a string, the
 * output must reparse to it; otherwise the output must be '' or a fixed point.
 */
export function checkOutput(html: string, context: string, expected: string): string {
  const output = sanitizeUnsafe(html, { context: context as 'body' })
  const normalized = specNormalize(parseDump(expected), context)
  const want = writeDump(emptySelectedContent(normalized))
  const reparse = (s: string): string => writeDump(emptySelectedContent(parseDump(parseHtmlFragment(s, context, { scripting: true }))))
  const representable = reparse(serializeDump(normalized, context, { scripting: true })) === want
  if (representable) {
    const got = reparse(output)
    return got === want ? '' : `output ${JSON.stringify(output)} reparses to\n${got}\nexpected\n${want}`
  }
  if (output === '' || sanitizeUnsafe(output, { context: context as 'body' }) === output) return ''
  return `unrepresentable tree, and the output ${JSON.stringify(output)} is neither '' nor a fixed point`
}


/**
 * Whether `html` may hold an attribute whose name starts with `"`, which the
 * dump format can't tell from a text node (`|   "=""` is both), so its dump
 * doesn't parse back reliably. Read with the tokenizer from the data
 * state: a guard for generated input, not a parse.
 */
export function dumpIsAmbiguous(html: string): boolean {
  return tokenizeHtml(html, { initialState: 'Data state' }).some((t) => t[0] === 'StartTag' && Object.keys(t[2]).some((k) => k.startsWith('"')))
}
