// parse5's trees in the html5lib dump format, and its tokens as tokenizeHtml writes them, for the differential layer
// (docs/TESTING.md, "Differential"). parse5 is a fast first filter, not the
// judge: its known gaps are listed in test/differential/parse5-gaps.ts.
import { defaultTreeAdapter, html, parse, parseFragment, Tokenizer, TokenizerMode, type DefaultTreeAdapterMap, type Token } from 'parse5'
import type { HtmlToken, HtmlTokenizerState } from '../../src/parser.ts'
import { writeDump, type DumpNode, type Namespace } from './dump.ts'

type P5Node = DefaultTreeAdapterMap['childNode'] | DefaultTreeAdapterMap['document'] | DefaultTreeAdapterMap['documentFragment']
type P5Parent = DefaultTreeAdapterMap['parentNode']

const NS: Record<string, Namespace> = { [html.NS.HTML]: 'html', [html.NS.SVG]: 'svg', [html.NS.MATHML]: 'math' }
const ATTR_PREFIX: Record<string, string> = { [html.NS.XLINK]: 'xlink', [html.NS.XML]: 'xml', [html.NS.XMLNS]: 'xmlns' }

function convert(nodes: readonly P5Node[]): DumpNode[] {
  const out: DumpNode[] = []
  for (const n of nodes) {
    if (n.nodeName === '#text') out.push({ type: 'text', data: (n as DefaultTreeAdapterMap['textNode']).value })
    else if (n.nodeName === '#comment') out.push({ type: 'comment', data: (n as DefaultTreeAdapterMap['commentNode']).data })
    else if (n.nodeName === '#documentType') {
      const d = n as DefaultTreeAdapterMap['documentType']
      out.push({ type: 'doctype', raw: d.publicId || d.systemId ? `${d.name} "${d.publicId}" "${d.systemId}"` : d.name })
    } else if ('tagName' in n) {
      const el = n as DefaultTreeAdapterMap['element']
      const attrs = el.attrs
        .map((a) => [a.namespace ? `${ATTR_PREFIX[a.namespace] ?? a.namespace} ${a.name}` : a.name, a.value] as [string, string])
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      const ns = NS[el.namespaceURI] ?? 'html'
      const node: DumpNode = { type: 'element', ns, name: el.tagName, attrs, children: convert(el.childNodes) }
      if (ns === 'html' && el.tagName === 'template')
        node.content = convert((defaultTreeAdapter.getTemplateContent(el as DefaultTreeAdapterMap['template']) as P5Parent).childNodes)
      out.push(node)
    }
  }
  return out
}

/** parse5's document parse, as a dump. */
export function parse5Document(input: string, options: { scripting: boolean }): string {
  return writeDump(convert(parse(input, { scriptingEnabled: options.scripting }).childNodes))
}

/**
 * parse5's fragment parse in `context` (`.dat` notation: `td`, `svg path`,
 * `math mi`), as a dump.
 */
export function parse5Fragment(input: string, context: string, options: { scripting: boolean }): string {
  const [first, second] = context.split(' ')
  const ns = second === undefined ? html.NS.HTML : first === 'svg' ? html.NS.SVG : html.NS.MATHML
  const el = defaultTreeAdapter.createElement(second ?? first!, ns, [])
  return writeDump(convert(parseFragment(el, input, { scriptingEnabled: options.scripting }).childNodes))
}

const MODES: Record<HtmlTokenizerState, (typeof TokenizerMode)[keyof typeof TokenizerMode]> = {
  'Data state': TokenizerMode.DATA,
  'PLAINTEXT state': TokenizerMode.PLAINTEXT,
  'RCDATA state': TokenizerMode.RCDATA,
  'RAWTEXT state': TokenizerMode.RAWTEXT,
  'Script data state': TokenizerMode.SCRIPT_DATA,
  'CDATA section state': TokenizerMode.CDATA_SECTION,
}

/** parse5's tokenizer alone, in tokenizeHtml's format: adjacent characters merged, the first of duplicate attributes kept. */
export function parse5Tokens(input: string, options: { initialState: HtmlTokenizerState; lastStartTag?: string | undefined }): HtmlToken[] {
  const out: HtmlToken[] = []
  const chars = (t: Token.CharacterToken): void => {
    const last = out[out.length - 1]
    if (last?.[0] === 'Character') out[out.length - 1] = ['Character', last[1] + t.chars]
    else out.push(['Character', t.chars])
  }
  const attrs = (t: Token.TagToken): Record<string, string> => {
    const r: Record<string, string> = {}
    for (const a of t.attrs) if (!(a.name in r)) r[a.name] = a.value
    return r
  }
  const tokenizer = new Tokenizer(
    {},
    {
      onComment: (t) => out.push(['Comment', t.data]),
      onDoctype: (t) => out.push(['DOCTYPE', t.name, t.publicId, t.systemId, !t.forceQuirks]),
      onStartTag: (t) => out.push(t.selfClosing ? ['StartTag', t.tagName, attrs(t), true] : ['StartTag', t.tagName, attrs(t)]),
      onEndTag: (t) => out.push(['EndTag', t.tagName]),
      onEof: () => {},
      onCharacter: chars,
      onNullCharacter: chars,
      onWhitespaceCharacter: chars,
    },
  )
  tokenizer.state = MODES[options.initialState]
  if (options.lastStartTag !== undefined) tokenizer.lastStartTagName = options.lastStartTag
  tokenizer.write(input, true)
  return out
}
