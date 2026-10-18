import type { Document, DocumentFragment } from '../../src/dom.ts'
import type { ParseOptions } from '../../src/parser.ts'
import { dumpTree } from '../../src/tree-dump.ts'

export interface ParserImpl {
  parseDocument(html: string, opts?: ParseOptions): Document
  parseFragment(html: string, context?: string, opts?: ParseOptions): DocumentFragment
}

export function runTree(impl: ParserImpl, fields: Record<string, string>, scripting: boolean): string {
  const html = fields.data ?? ''
  const context = fields['document-fragment']
  const tree = context !== undefined
    ? impl.parseFragment(html, context, { scripting })
    : impl.parseDocument(html, { scripting })
  return dumpTree(tree)
}
