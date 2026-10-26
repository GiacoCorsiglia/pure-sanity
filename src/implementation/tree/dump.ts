// Off the hot path: the html5lib-tests "#document" dump of an arena (same
// output as src/implementation/tree-dump.ts for the equivalent object tree), and conversion
// of an arena into src/implementation/dom.ts objects for debugging. Both walk iteratively,
// so arbitrarily deep trees work.

import { NS, type Attribute, type Document, type DocumentFragment, type Namespace as DomNamespace, type Node } from '../dom.ts'
import { NAMESPACE_URI, NamespaceId, NodeKind, type Tree } from './arena.ts'

const PREFIX: readonly string[] = ['', '', 'svg', 'math', 'xlink', 'xml', 'xmlns']

/** Children of `n` to walk: a template's contents are dumped under "content". */
function attrLines(t: Tree, n: number, pad: string): string[] {
  const attrs: [string, string][] = []
  for (let i = t.a[n]!, e = t.b[n]!; i < e; i++) {
    if (t.attrRemoved(i)) continue
    const ns = t.attrNamespace(i)
    attrs.push([ns === 0 ? t.attrLocalName(i) : `${PREFIX[ns]} ${t.attrLocalName(i)}`, t.attrValue(i)])
  }
  attrs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  return attrs.map(([name, value]) => `${pad}${name}="${value}"`)
}

/** Dump the tree under `root` (default: the tree's root) in the html5lib format. */
export function dumpArena(t: Tree, root = t.root): string {
  const lines: string[] = []
  // Explicit stack of [node, depth]; children are pushed in reverse.
  const stack: number[] = []
  const pushChildren = (parent: number, depth: number) => {
    const start = stack.length
    for (let c = t.firstChild[parent]!; c !== 0; c = t.nextSibling[c]!) stack.push(c, depth)
    // Reverse the pairs just pushed so the first child pops first.
    for (let i = start, j = stack.length - 2; i < j; i += 2, j -= 2) {
      const n = stack[i]!
      const d = stack[i + 1]!
      stack[i] = stack[j]!
      stack[i + 1] = stack[j + 1]!
      stack[j] = n
      stack[j + 1] = d
    }
  }
  pushChildren(root, 0)
  while (stack.length > 0) {
    const depth = stack.pop()!
    const n = stack.pop()!
    const pad = '| ' + '  '.repeat(depth)
    switch (t.kind[n]) {
      case NodeKind.DOCTYPE: {
        const pub = t.publicId(n)
        const sys = t.systemId(n)
        lines.push(pub || sys ? `${pad}<!DOCTYPE ${t.doctypeName(n)} "${pub}" "${sys}">` : `${pad}<!DOCTYPE ${t.doctypeName(n)}>`)
        break
      }
      case NodeKind.COMMENT:
        lines.push(`${pad}<!-- ${t.data(n)} -->`)
        break
      case NodeKind.PROCESSING_INSTRUCTION:
        lines.push(`${pad}<?${t.localName(n)} ${t.data(n)}?>`)
        break
      case NodeKind.TEXT:
        lines.push(`${pad}"${t.data(n)}"`)
        break
      case NodeKind.ELEMENT: {
        const ns = t.ns[n]!
        lines.push(ns === NamespaceId.HTML ? `${pad}<${t.localName(n)}>` : `${pad}<${PREFIX[ns]} ${t.localName(n)}>`)
        const attrPad = '| ' + '  '.repeat(depth + 1)
        lines.push(...attrLines(t, n, attrPad))
        // Children first on the stack, so the template contents (pushed last) come out first.
        pushChildren(n, depth + 1)
        const content = t.templateContents(n)
        if (content !== 0) {
          pushChildren(content, depth + 2)
          lines.push(`${attrPad}content`)
        }
        break
      }
    }
  }
  return lines.join('\n')
}

/** Convert the arena into src/implementation/dom.ts objects (allocates; for debugging and tests). */
export function toDom(t: Tree): Document | DocumentFragment {
  const convert = (n: number): Node => {
    switch (t.kind[n]) {
      case NodeKind.DOCTYPE:
        return { type: 'doctype', name: t.doctypeName(n), publicId: t.publicId(n), systemId: t.systemId(n) }
      case NodeKind.COMMENT:
        return { type: 'comment', data: t.data(n) }
      case NodeKind.PROCESSING_INSTRUCTION:
        return { type: 'pi', target: t.localName(n), data: t.data(n) }
      case NodeKind.TEXT:
        return { type: 'text', data: t.data(n) }
      default: {
        const attrs: Attribute[] = []
        for (let i = t.a[n]!, e = t.b[n]!; i < e; i++) {
          if (t.attrRemoved(i)) continue
          const a: Attribute = { name: t.attrLocalName(i), value: t.attrValue(i) }
          const ns = t.attrNamespace(i)
          if (ns !== 0) {
            a.namespace = NAMESPACE_URI[ns] as DomNamespace
            const p = t.attrPrefix(i)
            if (p) a.prefix = p
          }
          attrs.push(a)
        }
        return { type: 'element', namespace: NAMESPACE_URI[t.ns[n]!] as DomNamespace, localName: t.localName(n), attrs, children: [] }
      }
    }
  }
  const rootChildren: Node[] = []
  // Work list of [arena parent, object children array].
  const work: [number, Node[]][] = [[t.root, rootChildren]]
  while (work.length > 0) {
    const [parent, out] = work.pop()!
    for (let c = t.firstChild[parent]!; c !== 0; c = t.nextSibling[c]!) {
      const node = convert(c)
      out.push(node)
      if (node.type === 'element') {
        work.push([c, node.children])
        const content = t.templateContents(c)
        if (content !== 0) {
          node.content = { type: 'fragment', children: [] }
          work.push([content, node.content.children])
        }
      }
    }
  }
  return t.kind[t.root] === NodeKind.DOCUMENT
    ? { type: 'document', mode: (['no-quirks', 'quirks', 'limited-quirks'] as const)[t.quirksMode]!, children: rootChildren }
    : { type: 'fragment', children: rootChildren }
}

void NS
