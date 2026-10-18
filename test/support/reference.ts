// parse5 as an in-process reference parser (dev-only; never shipped).
// Its trees are converted into our own node types so that the same
// dumpTree() is used for every implementation under comparison.

import * as parse5 from 'parse5'
import { defaultTreeAdapter, type DefaultTreeAdapterMap } from 'parse5'
import {
  NS,
  type Attribute,
  type Document,
  type DocumentFragment,
  type Namespace,
  type Node,
} from '../../src/dom.ts'
import type { ParseOptions } from '../../src/parser.ts'

type P5Node = DefaultTreeAdapterMap['node']
type P5Parent = DefaultTreeAdapterMap['parentNode']

const CONTEXT_NS: Record<string, Namespace> = { svg: NS.svg, math: NS.math }

function convertChildren(parent: P5Parent): Node[] {
  return parent.childNodes.map(convertNode)
}

function convertNode(node: P5Node): Node {
  switch (node.nodeName) {
    case '#text':
      return { type: 'text', data: (node as DefaultTreeAdapterMap['textNode']).value }
    case '#comment':
      return { type: 'comment', data: (node as DefaultTreeAdapterMap['commentNode']).data }
    case '#documentType': {
      const d = node as DefaultTreeAdapterMap['documentType']
      return { type: 'doctype', name: d.name, publicId: d.publicId, systemId: d.systemId }
    }
    default: {
      const el = node as DefaultTreeAdapterMap['element']
      const attrs: Attribute[] = el.attrs.map((a) => {
        const attr: Attribute = { name: a.name, value: a.value }
        if (a.namespace) attr.namespace = a.namespace as Namespace
        if (a.prefix) attr.prefix = a.prefix
        return attr
      })
      const out: Node = {
        type: 'element',
        namespace: el.namespaceURI as Namespace,
        localName: el.tagName,
        attrs,
        children: convertChildren(el),
      }
      if (el.tagName === 'template' && el.namespaceURI === NS.html) {
        out.content = {
          type: 'fragment',
          children: convertChildren((el as DefaultTreeAdapterMap['template']).content),
        }
      }
      return out
    }
  }
}

export function referenceParseDocument(html: string, opts: ParseOptions = {}): Document {
  const doc = parse5.parse(html, { scriptingEnabled: opts.scripting ?? true })
  return { type: 'document', mode: doc.mode, children: convertChildren(doc) }
}

export function referenceParseFragment(
  html: string,
  context = 'div',
  opts: ParseOptions = {},
): DocumentFragment {
  const [prefix, local] = context.includes(' ') ? context.split(' ') : [undefined, context]
  const ns = (prefix && CONTEXT_NS[prefix]) || NS.html
  const ctx = defaultTreeAdapter.createElement(local!, ns as never, [])
  const frag = parse5.parseFragment(ctx, html, { scriptingEnabled: opts.scripting ?? true })
  return { type: 'fragment', children: convertChildren(frag) }
}
