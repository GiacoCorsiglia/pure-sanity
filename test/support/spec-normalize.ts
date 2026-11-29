// What SPEC does to output, applied to an *expected* tree (docs/TESTING.md,
// "How each suite runs"): the serializer rules of "Deviations" §1 and §2,
// and §3's depth limit. The actual side (our output, reparsed) is never
// normalized. Each step cites its rule.
import { mergeText, type DumpNode, type ElementNode } from './dump.ts'

/** SPEC "Deviations" §3: nodes deeper than this below the root are dropped. */
export const MAX_DEPTH = 256

// §1 "Elements whose content is text only".
const RAW_TEXT = new Set(['style', 'script', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext', 'noscript'])
const ESCAPED_TEXT = new Set(['textarea', 'title'])
// §1, the select rule.
const SELECT_DROPPED = new Set(['style', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext'])
// The tree construction dispatcher's breakout tags (§1, the namespace rule).
const BREAKOUT = new Set([
  'b',
  'big',
  'blockquote',
  'body',
  'br',
  'center',
  'code',
  'dd',
  'div',
  'dl',
  'dt',
  'em',
  'embed',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'head',
  'hr',
  'i',
  'img',
  'li',
  'listing',
  'menu',
  'meta',
  'nobr',
  'ol',
  'p',
  'pre',
  'ruby',
  's',
  'small',
  'span',
  'strong',
  'strike',
  'sub',
  'sup',
  'table',
  'tt',
  'u',
  'ul',
  'var',
])

type Parent = { ns: 'html' | 'svg' | 'math'; name: string; attrs: [string, string][] }

function isHtmlIntegrationPoint(p: Parent): boolean {
  if (p.ns === 'svg') return p.name === 'foreignObject' || p.name === 'desc' || p.name === 'title'
  if (p.ns === 'math' && p.name === 'annotation-xml') {
    const enc = p.attrs.find(([k]) => k === 'encoding')?.[1].toLowerCase()
    return enc === 'text/html' || enc === 'application/xhtml+xml'
  }
  return false
}

/** §1, the namespace rule: the namespace the parser gives `el` as a child of `parent`, or null if it can't be one. */
function namespaceAsChild(el: ElementNode, parent: Parent): 'html' | 'svg' | 'math' | null {
  const name = el.name.toLowerCase()
  const asHtml = (): 'html' | 'svg' | 'math' => (name === 'svg' ? 'svg' : name === 'math' ? 'math' : 'html')
  if (parent.ns === 'html' || isHtmlIntegrationPoint(parent)) return asHtml()
  if (parent.ns === 'math' && ['mi', 'mo', 'mn', 'ms', 'mtext'].includes(parent.name)) {
    return name === 'mglyph' || name === 'malignmark' ? 'math' : asHtml()
  }
  if (parent.ns === 'math' && parent.name === 'annotation-xml' && name === 'svg') return 'svg'
  const fontBreakout = name === 'font' && el.attrs.some(([k]) => k === 'color' || k === 'face' || k === 'size')
  if (BREAKOUT.has(name) || fontBreakout) return null
  return parent.ns
}

/** §1: a comment that wouldn't tokenize back as one comment. */
export function commentRoundTrips(data: string): boolean {
  return !(data.includes('-->') || data.includes('--!>') || data.startsWith('>') || data.startsWith('->'))
}

/**
 * Normalizes the children of an HTML `context` element (fragment case), as
 * `sanitizeUnsafe` with that context would emit them. Returns a new tree;
 * the input is not changed.
 */
export function specNormalize(nodes: DumpNode[], context: string): DumpNode[] {
  let ended = false // §1: `<plaintext>`: its text, then the output ends.
  const ctx: Parent = { ns: 'html', name: context, attrs: [] }

  const walk = (list: DumpNode[], parent: Parent, depth: number, inSelect: boolean, parentIsContext: boolean): DumpNode[] => {
    const out: DumpNode[] = []
    for (const n of list) {
      if (ended) break
      if (depth > MAX_DEPTH) break // §3: depth
      const textOnly = parent.ns === 'html' && (RAW_TEXT.has(parent.name) || ESCAPED_TEXT.has(parent.name))
      switch (n.type) {
        case 'pi':
          break // §2: processing instructions are never output
        case 'doctype':
          out.push(n)
          break
        case 'comment':
          if (!textOnly && commentRoundTrips(n.data)) out.push(n) // §1: text only; comments that don't round-trip
          break
        case 'text': {
          if (parent.ns === 'html' && RAW_TEXT.has(parent.name)) {
            // §1: raw text containing `</` or `<!--` is dropped, except directly under a raw-text context,
            // and in `<plaintext>`, which nothing ends ("its text, then the output ends").
            if (!parentIsContext && parent.name !== 'plaintext' && (n.data.includes('</') || n.data.includes('<!--'))) break
            // §2: noscript text only without `<`, `&` or CR.
            if (parent.name === 'noscript' && /[<&\r]/.test(n.data)) break
          }
          out.push(n)
          break
        }
        case 'element': {
          if (textOnly) break // §1: text-only elements keep only their text children
          if (namespaceAsChild(n, parent) !== n.ns) break // §1: the namespace rule
          const html = n.ns === 'html'
          if (html && SELECT_DROPPED.has(n.name) && inSelect) break // §1: the select rule
          const el: ElementNode = { type: 'element', ns: n.ns, name: n.name, attrs: n.attrs, children: [] }
          if (html && n.name === 'template') {
            el.attrs = n.attrs.filter(([k]) => k !== 'for') // §2: `for` removed from every HTML template
            el.content = walk(n.content ?? [], n, depth + 1, false, false) // §3: a template's contents are its children
          }
          const childSelect = html && n.name === 'select' ? true : html && n.name === 'template' ? false : inSelect
          // §2: `<selectedcontent>` written empty; `<command>` without children.
          if (!(html && (n.name === 'selectedcontent' || n.name === 'command'))) {
            el.children = walk(n.children, n, depth + 1, childSelect, false)
          }
          out.push(el)
          if (html && n.name === 'plaintext') ended = true
          break
        }
      }
    }
    return out
  }
  return mergeText(walk(nodes, ctx, 1, context === 'select', true))
}

/** Drops the children of every `<selectedcontent>`: §1 lets the reparsed ones differ (the parser fills it in). */
export function emptySelectedContent(nodes: DumpNode[]): DumpNode[] {
  return nodes.map((n) => {
    if (n.type !== 'element') return n
    const children = n.ns === 'html' && n.name === 'selectedcontent' ? [] : emptySelectedContent(n.children)
    return { ...n, children, ...(n.content ? { content: emptySelectedContent(n.content) } : {}) }
  })
}
