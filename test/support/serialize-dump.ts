// The spec's "serializing HTML fragments" over dump trees (test code). Used
// to tell whether an expected tree is representable: a tree is when this
// string parses back to it (docs/TESTING.md, "Properties", content).
import type { DumpNode, ElementNode } from './dump.ts'

const VOID = new Set([
  'area',
  'base',
  'basefont',
  'bgsound',
  'br',
  'col',
  'embed',
  'frame',
  'hr',
  'img',
  'input',
  'keygen',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
])
const RAW = new Set(['style', 'script', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext'])

function escapeText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/ /g, '&nbsp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}
function escapeAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/ /g, '&nbsp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** The serialized attribute name for a dump attribute name (`xlink href` → `xlink:href`). */
export function attrName(dumpName: string): string {
  const sp = dumpName.indexOf(' ')
  return sp < 0 ? dumpName : `${dumpName.slice(0, sp)}:${dumpName.slice(sp + 1)}`
}

function isRawParent(el: { ns: string; name: string } | null, scripting: boolean): boolean {
  return el !== null && el.ns === 'html' && (RAW.has(el.name) || (scripting && el.name === 'noscript'))
}

/**
 * Serializes `nodes` as the children of `context` (an HTML element name, or
 * null for a document or fragment root).
 */
export function serializeDump(nodes: DumpNode[], context: string | null, options: { scripting: boolean }): string {
  let out = ''
  const walk = (list: DumpNode[], parent: { ns: string; name: string } | null): void => {
    for (const n of list) {
      switch (n.type) {
        case 'text':
          out += isRawParent(parent, options.scripting) ? n.data : escapeText(n.data)
          break
        case 'comment':
          out += `<!--${n.data}-->`
          break
        case 'pi':
          out += `<?${n.target} ${n.data}>`
          break
        case 'doctype':
          out += `<!DOCTYPE ${n.raw.split(' ')[0]}>`
          break
        case 'element':
          element(n)
          break
      }
    }
  }
  const element = (n: ElementNode): void => {
    out += `<${n.name}`
    for (const [k, v] of n.attrs) out += ` ${attrName(k)}="${escapeAttr(v)}"`
    out += '>'
    if (n.ns === 'html' && VOID.has(n.name)) return
    walk(n.ns === 'html' && n.name === 'template' && n.content ? n.content : n.children, n)
    out += `</${n.name}>`
  }
  walk(nodes, context === null ? null : { ns: 'html', name: context })
  return out
}
