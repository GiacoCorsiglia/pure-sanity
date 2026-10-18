import { parseDocument, parseFragment } from '../../src/parser.ts'
import { dumpArena } from '../../src/tree/dump.ts'
import { dumpTree } from '../../src/tree-dump.ts'
import { referenceParseDocument, referenceParseFragment } from './reference.ts'

/** A parser under test, reduced to its html5lib-format tree dumps. */
export interface ParserImpl {
  document(html: string, scripting: boolean): string
  fragment(html: string, context: string, scripting: boolean): string
}

/** Our parser: arena dumps, no object tree. */
export const ours: ParserImpl = {
  document: (html, scripting) => dumpArena(parseDocument(html, { scripting })),
  fragment: (html, context, scripting) => dumpArena(parseFragment(html, context, { scripting })),
}

/** parse5, converted to src/dom.ts objects and dumped with src/tree-dump.ts. */
export const reference: ParserImpl = {
  document: (html, scripting) => dumpTree(referenceParseDocument(html, { scripting })),
  fragment: (html, context, scripting) => dumpTree(referenceParseFragment(html, context, { scripting })),
}

export function runTree(impl: ParserImpl, fields: Record<string, string>, scripting: boolean): string {
  const html = fields.data ?? ''
  const context = fields['document-fragment']
  return context !== undefined ? impl.fragment(html, context, scripting) : impl.document(html, scripting)
}
