// Reading WPT Sanitizer API expectations, as its harness
// (sanitizer-api/support/html5lib-testcase-support.js) reads them, and
// comparing them with our output.
import { parseHtmlFragment } from '../../src/parser.ts'
import type { Context } from './contexts.ts'
import { parseDump, writeDump, type DumpNode } from './dump.ts'
import { emptySelectedContent, specNormalize } from './spec-normalize.ts'

/**
 * A WPT `#document` as the html5lib dump format writes it, read the way
 * WPT's harness (`build_node_tree`) reads it: `<!--x-->` is a comment with
 * data `x` (the dump writes `<!-- x -->`), and a line indented by n spaces
 * is at depth n / 2 rounded up (the harness walks `lastChild` while
 * `i < n / 2`; a few test files indent by odd counts).
 */
export function fromWptDump(doc: string): string {
  return doc
    .replace(/^\|( *)/gm, (_, indent: string) => `|${' '.repeat(2 * Math.ceil((indent.length - 1) / 2) + 1)}`)
    .replace(/^(\| *)<!--(.*)-->$/gm, '$1<!-- $2 -->')
}

/** Sorts attributes by name, as the dump of a parse does (WPT compares DOMs, where order doesn't matter). */
export function sortAttrs(nodes: DumpNode[]): DumpNode[] {
  for (const n of nodes) {
    if (n.type !== 'element') continue
    n.attrs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    sortAttrs(n.children)
    if (n.content) sortAttrs(n.content)
  }
  return nodes
}

/** Our output, reparsed in its context, as a comparable dump. */
export function outputTree(output: string, context: Context): string {
  return writeDump(sortAttrs(emptySelectedContent(parseDump(parseHtmlFragment(output, context, { scripting: true })))))
}

/** A WPT expected #document, normalized by SPEC's rules, as a comparable dump. */
export function expectedTree(wptDocument: string, context: Context): string {
  return writeDump(sortAttrs(emptySelectedContent(specNormalize(parseDump(fromWptDump(wptDocument)), context))))
}
