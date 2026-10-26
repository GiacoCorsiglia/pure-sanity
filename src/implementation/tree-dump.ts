// Serializes a tree into the html5lib-tests "#document" format, so our parser
// can be compared directly against WPT expectations, parse5 and browsers.

import { NS, type Attribute, type Node, type ParentNode } from './dom.ts'

const PREFIX: Record<string, string> = {
  [NS.svg]: 'svg',
  [NS.math]: 'math',
  [NS.xlink]: 'xlink',
  [NS.xml]: 'xml',
  [NS.xmlns]: 'xmlns',
}

function attrName(a: Attribute): string {
  return a.namespace ? `${PREFIX[a.namespace]} ${a.name}` : a.name
}

export function dumpTree(root: ParentNode): string {
  const lines: string[] = []
  const walk = (nodes: Node[], depth: number) => {
    const pad = '| ' + '  '.repeat(depth)
    for (const node of nodes) {
      switch (node.type) {
        case 'doctype':
          lines.push(
            node.publicId || node.systemId
              ? `${pad}<!DOCTYPE ${node.name} "${node.publicId}" "${node.systemId}">`
              : `${pad}<!DOCTYPE ${node.name}>`,
          )
          break
        case 'comment':
          lines.push(`${pad}<!-- ${node.data} -->`)
          break
        case 'pi':
          lines.push(`${pad}<?${node.target} ${node.data}?>`)
          break
        case 'text':
          lines.push(`${pad}"${node.data}"`)
          break
        case 'element': {
          const tag = node.namespace === NS.html ? node.localName : `${PREFIX[node.namespace]} ${node.localName}`
          lines.push(`${pad}<${tag}>`)
          const attrPad = '| ' + '  '.repeat(depth + 1)
          const attrs = node.attrs.map((a) => [attrName(a), a.value] as const)
          attrs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
          for (const [name, value] of attrs) lines.push(`${attrPad}${name}="${value}"`)
          if (node.content) {
            lines.push(`${attrPad}content`)
            walk(node.content.children, depth + 2)
          }
          walk(node.children, depth + 1)
          break
        }
      }
    }
  }
  walk(root.children, 0)
  return lines.join('\n')
}
