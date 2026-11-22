// The parser interface's HTML functions (src/interfaces/parser.ts) for the
// proof of concept: its tokenizer and tree builder, converted to the
// html5lib formats. Imported only by src/parser.ts (docs/TESTING.md,
// "Keeping the seam honest").
import type { HtmlToken, HtmlTokenizerState } from '../interfaces/parser.ts'
import { State, Tokenizer, TokenKind } from './tokenizer/index.ts'
import { TreeBuilder } from './tree/builder.ts'
import { dumpArena } from './tree/dump.ts'

const STATES: Record<HtmlTokenizerState, State> = {
  'Data state': State.DATA,
  'PLAINTEXT state': State.PLAINTEXT,
  'RCDATA state': State.RCDATA,
  'RAWTEXT state': State.RAWTEXT,
  'Script data state': State.SCRIPT_DATA,
  'CDATA section state': State.CDATA_SECTION,
}

const tok = new Tokenizer()

function token(k: TokenKind): HtmlToken {
  switch (k) {
    case TokenKind.CHARACTERS:
    case TokenKind.NULL:
      return ['Character', tok.text()]
    case TokenKind.START_TAG: {
      const attrs: Record<string, string> = {}
      for (let i = 0; i < tok.attrCount; i++) attrs[tok.attrName(i)] = tok.attrValue(i)
      return tok.selfClosing ? ['StartTag', tok.name(), attrs, true] : ['StartTag', tok.name(), attrs]
    }
    case TokenKind.END_TAG:
      return ['EndTag', tok.name()]
    case TokenKind.COMMENT:
      return ['Comment', tok.text()]
    case TokenKind.DOCTYPE:
      return ['DOCTYPE', tok.nameStart < 0 ? null : tok.name(), tok.publicId(), tok.systemId(), !tok.forceQuirks]
    case TokenKind.PROCESSING_INSTRUCTION:
      return ['ProcessingInstruction', tok.name(), tok.text()]
    default:
      throw new Error(`unexpected token kind ${k}`)
  }
}

export function tokenizeHtml(
  input: string,
  options: { initialState: HtmlTokenizerState; lastStartTag?: string | undefined },
): HtmlToken[] {
  tok.reset(input, STATES[options.initialState], options.lastStartTag ?? '')
  const out: HtmlToken[] = []
  // Every token consumes input, so more tokens than characters means a loop.
  for (let n = 0; n <= input.length + 1; n++) {
    const k = tok.next()
    if (k === TokenKind.EOF) return out
    const t = token(k)
    const prev = out[out.length - 1]
    if (t[0] === 'Character' && prev?.[0] === 'Character') out[out.length - 1] = ['Character', prev[1] + t[1]]
    else out.push(t)
  }
  throw new Error('tokenizer did not reach EOF')
}

const builder = new TreeBuilder()

export function parseHtmlDocument(html: string, options: { scripting: boolean }): string {
  return dumpArena(builder.parseDocument(html, { scripting: options.scripting, unbounded: true }))
}

export function parseHtmlFragment(html: string, context: string, options: { scripting: boolean }): string {
  return dumpArena(builder.parseFragment(html, context, { scripting: options.scripting, unbounded: true }))
}
