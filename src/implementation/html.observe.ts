// The parser interface's HTML functions (../interfaces/parser.ts): the
// tokenizer's tokens in the html5lib format. Test-only (docs/TESTING.md,
// "The parser interface"); the product never imports this module.
import { decodeText } from './html/canon.ts'
import type { HtmlContext, HtmlToken, HtmlTokenizerState } from '../interfaces/parser.ts'
import {
  ATTR_STRIDE as TOK_ATTR_STRIDE, CDATA_SECTION, CHARS, COMMENT, DATA, DOCTYPE, END_TAG, EOF, PI, PLAINTEXT, RAWTEXT, RCDATA, SCRIPT_DATA, START_TAG, Tokenizer,
} from './html/tokenizer.ts'
import { TreeBuilder } from './html/builder.ts'
import { TEMPLATE } from './html/tags.ts'
import { COMMENT as K_COMMENT, DOCTYPE as K_DOCTYPE, ELEMENT, NS_HTML, NS_MATH, NS_SVG, PI as K_PI, TEXT, type Tree } from './html/tree.ts'

const STATES: Record<HtmlTokenizerState, number> = {
  'Data state': DATA,
  'PLAINTEXT state': PLAINTEXT,
  'RCDATA state': RCDATA,
  'RAWTEXT state': RAWTEXT,
  'Script data state': SCRIPT_DATA,
  'CDATA section state': CDATA_SECTION,
}

const tokenizer = new Tokenizer()

export function tokenizeHtml(input: string, options: { initialState: HtmlTokenizerState; lastStartTag?: string | undefined }): HtmlToken[] {
  const t = tokenizer
  t.reset(input)
  t.state = STATES[options.initialState]
  if (options.lastStartTag !== undefined) t.lastStartTag = t.tagNames.idOfString(options.lastStartTag.toLowerCase())
  const out: HtmlToken[] = []
  let chars: string | null = null
  const flush = () => {
    if (chars !== null) out.push(['Character', chars])
    chars = null
  }
  for (;;) {
    const type = t.next()
    if (type === CHARS) {
      chars = (chars ?? '') + t.data()
      continue
    }
    flush()
    if (type === EOF) break
    if (type === START_TAG || type === END_TAG) {
      const name = t.tagNames.names[t.nameId]!
      if (type === END_TAG) {
        out.push(['EndTag', name])
        continue
      }
      const attrs: Record<string, string> = {}
      for (let i = 0; i < t.attrCount; i++) {
        // defineProperty: a name like "__proto__" is an own data property, as JSON has it.
        Object.defineProperty(attrs, t.attrNames.names[t.attrs[i * TOK_ATTR_STRIDE]!]!, { value: t.attrValue(i), enumerable: true, writable: true, configurable: true })
      }
      out.push(t.selfClosing ? ['StartTag', name, attrs, true] : ['StartTag', name, attrs])
    } else if (type === COMMENT) out.push(['Comment', t.data()])
    else if (type === PI) out.push(['ProcessingInstruction', t.piTarget, t.data()])
    else if (type === DOCTYPE) out.push(['DOCTYPE', t.doctypeName, t.publicId, t.systemId, !t.forceQuirks])
  }
  return out
}

let builder: TreeBuilder | undefined

export function parseHtmlDocument(html: string, options: { scripting: boolean }): string {
  builder ??= new TreeBuilder()
  try {
    return dump(builder.parseDocument(html, { scripting: options.scripting, unbounded: true }))
  } finally {
    builder.release()
  }
}

export function parseHtmlFragment(html: string, context: HtmlContext, options: { scripting: boolean }): string {
  builder ??= new TreeBuilder()
  const sp = context.indexOf(' ')
  const prefix = sp < 0 ? '' : context.slice(0, sp)
  const ns = prefix === 'svg' ? NS_SVG : prefix === 'math' ? NS_MATH : NS_HTML
  const name = (sp < 0 ? context : context.slice(sp + 1)).toLowerCase()
  try {
    return dump(builder.parseFragment(html, ns, name, { scripting: options.scripting, unbounded: true }))
  } finally {
    builder.release()
  }
}

// ---- The tree dump ----

const ATTR_PREFIX = ['', 'xlink ', 'xml ', 'xmlns ']

function attrLines(t: Tree, n: number, pad: string, out: string[]): void {
  const attrs: [string, string][] = []
  for (let i = t.attrStart(n), e = i + t.attrLength(n); i < e; i++) {
    if (t.attrFlags(i) & 8 /* A_REMOVED */) continue
    attrs.push([ATTR_PREFIX[t.attrNs(i)] + t.attrLocalName(i), t.attrValue(i)])
  }
  attrs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  for (const [name, value] of attrs) out.push(`${pad}${name}="${value}"`)
}

/** The html5lib tree-construction dump (the `#document` format of the .dat tests) of `root`'s children (default: the tree's root). Iterative: any depth works. */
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
      case K_DOCTYPE: {
        const i = t.d0(n)
        const name = t.strs[i] ?? ''
        const pub = t.strs[i + 1]
        const sys = t.strs[i + 2]
        lines.push(pub || sys ? `${pad}<!DOCTYPE ${name} "${pub ?? ''}" "${sys ?? ''}">` : `${pad}<!DOCTYPE ${name}>`)
        break
      }
      case K_COMMENT:
        lines.push(`${pad}<!-- ${text(t, n)} -->`)
        break
      case K_PI:
        lines.push(`${pad}<?${t.strs[t.d0(n)]} ${t.strs[t.d0(n) + 1]}?>`)
        break
      case TEXT:
        lines.push(`${pad}"${text(t, n)}"`)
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

/** A text, comment or processing instruction node's data, decoded. */
function text(t: Tree, n: number): string {
  const s = t.dataSrc(n)
  return t.dataRaw(n) ? decodeText(s, t.dataFrom(n), t.dataTo(n)) : s.slice(t.dataFrom(n), t.dataTo(n))
}
