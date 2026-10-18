// Test-only adapter: drains our pull tokenizer into html5lib tokenizer-test
// JSON tokens (vendor/html5lib-tests/tokenizer/README.md), with adjacent
// Character tokens coalesced.

import { type State, type Tokenizer, TokenKind } from '../../src/tokenizer/index.ts'

export function tokenJson(tok: Tokenizer, k: TokenKind): unknown {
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

export function coalesce(tokens: unknown[]): unknown[] {
  const out: unknown[] = []
  for (const t of tokens) {
    const prev = out[out.length - 1]
    if (Array.isArray(t) && t[0] === 'Character' && Array.isArray(prev) && prev[0] === 'Character') {
      out[out.length - 1] = ['Character', prev[1] + t[1]]
    } else {
      out.push(t)
    }
  }
  return out
}

/** Tokenize to EOF. `afterToken` runs after each token, as tree construction would. */
export function tokenize(
  tok: Tokenizer,
  input: string,
  state: State,
  lastStartTag = '',
  afterToken?: (tok: Tokenizer, k: TokenKind) => void,
): unknown[] {
  tok.reset(input, state, lastStartTag)
  const out: unknown[] = []
  // Every token consumes input, so more tokens than characters means a loop.
  for (let n = 0; n <= input.length + 1; n++) {
    const k = tok.next()
    if (k === TokenKind.EOF) return coalesce(out)
    out.push(tokenJson(tok, k))
    afterToken?.(tok, k)
  }
  throw new Error('tokenizer did not reach EOF')
}
