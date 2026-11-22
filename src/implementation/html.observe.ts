// The parser interface's HTML functions (../interfaces/parser.ts): the
// tokenizer's tokens in the html5lib format. Test-only (docs/TESTING.md,
// "The parser interface"); the product never imports this module.
import type { HtmlContext, HtmlToken, HtmlTokenizerState } from '../interfaces/parser.ts'
import {
  CDATA_SECTION, CHARS, COMMENT, DATA, DOCTYPE, END_TAG, EOF, PI, PLAINTEXT, RAWTEXT, RCDATA, SCRIPT_DATA, START_TAG, Tokenizer,
} from './html/tokenizer.ts'
import { TreeBuilder } from './html/builder.ts'
import { dump } from './html/dump.ts'
import { NS_HTML, NS_MATH, NS_SVG } from './html/tree.ts'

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
      const name = t.tagName()
      if (type === END_TAG) {
        out.push(['EndTag', name])
        continue
      }
      const attrs: Record<string, string> = {}
      for (let i = 0; i < t.attrCount; i++) {
        // defineProperty: a name like "__proto__" is an own data property, as JSON has it.
        Object.defineProperty(attrs, t.attrName(i), { value: t.attrValue(i), enumerable: true, writable: true, configurable: true })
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
