// The html5lib tree-construction dump of a tree (the `#document` format of
// the .dat tests), for the parser interface. Iterative: any depth works.

import { ANS_XLINK, ANS_XML, ANS_XMLNS, COMMENT, DOCTYPE, ELEMENT, NS_HTML, NS_MATH, NS_SVG, PI, TEXT, type Tree } from './tree.ts'
import { TEMPLATE } from './tags.ts'

const ATTR_PREFIX = ['', 'xlink ', 'xml ', 'xmlns ']
void ANS_XLINK, ANS_XML, ANS_XMLNS

function attrLines(t: Tree, n: number, pad: string, out: string[]): void {
  const attrs: [string, string][] = []
  for (let i = t.attrStart(n), e = i + t.attrLength(n); i < e; i++) {
    if (t.attrFlags(i) & 8 /* A_REMOVED */) continue
    attrs.push([ATTR_PREFIX[t.attrNs(i)] + t.attrLocalName(i), t.attrValue(i)])
  }
  attrs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  for (const [name, value] of attrs) out.push(`${pad}${name}="${value}"`)
}

/** The dump of `root`'s children (default: the tree's root). */
export function dump(t: Tree, root = t.root): string {
  const lines: string[] = []
  // [node, depth] pairs; a node's children are pushed in reverse so the first pops first.
  const stack: number[] = []
  const pushChildren = (parent: number, depth: number): void => {
    const start = stack.length
    for (let c = t.lastChild(parent); c !== 0; c = t.prev(c)) stack.push(c, depth)
    void start
  }
  pushChildren(root, 0)
  while (stack.length > 0) {
    const depth = stack.pop()!
    const n = stack.pop()!
    const pad = `| ${'  '.repeat(depth)}`
    switch (t.kind(n)) {
      case DOCTYPE: {
        const i = t.d0(n)
        const name = t.strs[i] ?? ''
        const pub = t.strs[i + 1]
        const sys = t.strs[i + 2]
        lines.push(pub || sys ? `${pad}<!DOCTYPE ${name} "${pub ?? ''}" "${sys ?? ''}">` : `${pad}<!DOCTYPE ${name}>`)
        break
      }
      case COMMENT:
        lines.push(`${pad}<!-- ${t.data(n)} -->`)
        break
      case PI:
        lines.push(`${pad}<?${t.strs[t.d0(n)]} ${t.strs[t.d0(n) + 1]}?>`)
        break
      case TEXT:
        lines.push(`${pad}"${t.data(n)}"`)
        break
      case ELEMENT: {
        const ns = t.ns(n)
        const prefix = ns === NS_SVG ? 'svg ' : ns === NS_MATH ? 'math ' : ''
        lines.push(`${pad}<${prefix}${t.localName(n)}>`)
        const attrPad = `| ${'  '.repeat(depth + 1)}`
        attrLines(t, n, attrPad, lines)
        // Children go on the stack first, so the template contents (pushed last) come out first.
        pushChildren(n, depth + 1)
        if (ns === NS_HTML && t.is(n, TEMPLATE)) {
          pushChildren(t.contents(n), depth + 2)
          lines.push(`${attrPad}content`)
        }
        break
      }
    }
  }
  return lines.join('\n')
}
