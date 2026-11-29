// The parser interface's CSS functions (../interfaces/parser.ts): the CSS
// parser's results in the css-parsing-tests JSON format.
import type { CssJson } from '../interfaces/parser.ts'
import { AT_RULE, DECLARATION, ERR_EMPTY, ERR_EXTRA, Parser, V_EOF, V_HASH_ID, V_INTEGER, type Values } from './css/parser.ts'
import * as T from './css/tokenizer.ts'

const parser = new Parser()

const PUNCTUATION: Record<number, string> = {
  [T.WHITESPACE]: ' ',
  [T.CDO]: '<!--',
  [T.CDC]: '-->',
  [T.COLON]: ':',
  [T.SEMICOLON]: ';',
  [T.COMMA]: ',',
}
const BLOCKS: Record<number, string> = { [T.OPEN_CURLY]: '{}', [T.OPEN_SQUARE]: '[]', [T.OPEN_PAREN]: '()' }
const CLOSERS: Record<number, string> = { [T.CLOSE_CURLY]: '}', [T.CLOSE_SQUARE]: ']', [T.CLOSE_PAREN]: ')' }

/** The values `v[from, to)` (a run of siblings), appended to `out`. */
function list(v: Values, from: number, to: number, out: CssJson[] = []): CssJson[] {
  for (let i = from; i < to; i = v.close(i)) {
    out.push(one(v, i))
    if (v.flags(i) & V_EOF) out.push(['error', v.type(i) === T.STRING ? 'eof-in-string' : 'eof-in-url'])
  }
  return out
}

/**
 * Number() of the representation is CSS Syntax's "convert a string to a
 * number", correctly rounded. The interface's values survive JSON, so -0 is
 * 0 and a value past the double range is the largest finite one.
 */
function numeric(v: Values, i: number, kind: string): CssJson[] {
  const n = Number(v.value(i))
  const value = n === Infinity ? Number.MAX_VALUE : n === -Infinity ? -Number.MAX_VALUE : n || 0
  return [kind, v.value(i), value, v.flags(i) & V_INTEGER ? 'integer' : 'number']
}

function one(v: Values, i: number): CssJson {
  const t = v.type(i)
  if (t in PUNCTUATION) return PUNCTUATION[t]!
  if (t in CLOSERS) return ['error', CLOSERS[t]!]
  if (t in BLOCKS) return list(v, i + 1, v.close(i), [BLOCKS[t]!])
  switch (t) {
    case T.FUNCTION:
      return list(v, i + 1, v.close(i), ['function', v.value(i)])
    case T.IDENT:
      return ['ident', v.value(i)]
    case T.AT_KEYWORD:
      return ['at-keyword', v.value(i)]
    case T.HASH:
      return ['hash', v.value(i), v.flags(i) & V_HASH_ID ? 'id' : 'unrestricted']
    case T.STRING:
      return ['string', v.value(i)]
    case T.URL:
      return ['url', v.value(i)]
    case T.BAD_STRING:
      return ['error', 'bad-string']
    case T.BAD_URL:
      return ['error', 'bad-url']
    case T.DELIM:
      return String.fromCodePoint(v.delim(i))
    case T.NUMBER:
      return numeric(v, i, 'number')
    case T.PERCENTAGE:
      return numeric(v, i, 'percentage')
    case T.DIMENSION:
      return [...numeric(v, i, 'dimension'), v.unitSrc(i).slice(v.unitFrom(i), v.unitTo(i))]
    case T.UNICODE_RANGE:
      return ['unicode-range', v.rangeStart(i), v.rangeEnd(i)]
  }
  throw new Error(`unknown CSS value type ${t}`)
}

function item(k: number): CssJson {
  const it = parser.items
  const v = parser.values
  const kind = it.kind(k)
  if (kind === DECLARATION) return ['declaration', v.value(it.nameAt(k)), list(v, it.from(k), it.to(k)), it.important(k)]
  if (kind === AT_RULE) {
    const b = it.data[k * 8 + 5]!
    return ['at-rule', v.value(it.nameAt(k)), list(v, it.from(k), it.to(k)), b < 0 ? null : list(v, b + 1, v.close(b))]
  }
  return ['error', 'invalid']
}

export function parseCssComponentValueList(input: string): CssJson[] {
  parser.parseComponentValueList(input)
  return list(parser.values, 0, parser.values.count)
}

export function parseCssComponentValue(input: string): CssJson {
  const r = parser.parseComponentValue(input)
  if (r === ERR_EMPTY) return ['error', 'empty']
  if (r === ERR_EXTRA) return ['error', 'extra-input']
  const v = parser.values
  // A string or URL closed by the end of input still carries its note.
  const out = list(v, r, v.close(r))
  return out.length === 1 ? out[0]! : out
}

export function parseCssDeclarationList(input: string): CssJson[] {
  parser.parseDeclarationList(input)
  return Array.from({ length: parser.items.count }, (_, k) => item(k))
}

export function parseCssDeclaration(input: string): CssJson {
  const r = parser.parseDeclaration(input)
  if (r === ERR_EMPTY) return ['error', 'empty']
  if (r < 0) return ['error', 'invalid']
  return item(0)
}
