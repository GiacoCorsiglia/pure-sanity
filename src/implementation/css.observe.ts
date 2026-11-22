// The parser interface's CSS functions (src/interfaces/parser.ts) for the
// proof of concept: its CSS parser's tape, converted to the
// css-parsing-tests JSON format. Imported only by src/parser.ts.
import type { CssJson } from '../interfaces/parser.ts'
import { CssParser, CssTokenKind as K, ItemKind, ITEM_STRIDE, TF_ID, TF_INTEGER } from './css/index.ts'

const p = new CssParser()

function numeric(i: number, tag: string): CssJson[] {
  const repr = p.numberText(i)
  const value = Number(repr)
  return [tag, repr, value === 0 ? 0 : value, p.flags[i]! & TF_INTEGER ? 'integer' : 'number']
}

function blockEnd(i: number): number {
  return p.skip(i) - (p.aux[i]! >= 0 ? 1 : 0)
}

function component(i: number): CssJson {
  const k = p.kind[i]!
  switch (k) {
    case K.WHITESPACE:
      return ' '
    case K.IDENT:
      return ['ident', p.value(i)]
    case K.AT_KEYWORD:
      return ['at-keyword', p.value(i)]
    case K.HASH:
      return ['hash', p.value(i), p.flags[i]! & TF_ID ? 'id' : 'unrestricted']
    case K.STRING:
      return ['string', p.value(i)]
    case K.BAD_STRING:
      return ['error', 'bad-string']
    case K.URL:
      return ['url', p.value(i)]
    case K.BAD_URL:
      return ['error', 'bad-url']
    case K.DELIM:
      return String.fromCodePoint(p.aux[i]!)
    case K.NUMBER:
      return numeric(i, 'number')
    case K.PERCENTAGE:
      return numeric(i, 'percentage')
    case K.DIMENSION:
      return [...numeric(i, 'dimension'), p.value(i)]
    case K.UNICODE_RANGE:
      return ['unicode-range', p.vStart[i]!, p.vEnd[i]!]
    case K.CDO:
      return '<!--'
    case K.CDC:
      return '-->'
    case K.COLON:
      return ':'
    case K.SEMICOLON:
      return ';'
    case K.COMMA:
      return ','
    case K.FUNCTION:
      return ['function', p.value(i), ...components(i + 1, blockEnd(i))]
    case K.OPEN_PAREN:
    case K.OPEN_SQUARE:
    case K.OPEN_CURLY:
      return [k === K.OPEN_PAREN ? '()' : k === K.OPEN_SQUARE ? '[]' : '{}', ...components(i + 1, blockEnd(i))]
    default:
      return ['error', k === K.CLOSE_PAREN ? ')' : k === K.CLOSE_SQUARE ? ']' : '}']
  }
}

function components(from: number, to: number): CssJson[] {
  const out: CssJson[] = []
  for (let i = from; i < to; i = p.skip(i)) out.push(component(i))
  return out
}

function item(it: number): CssJson {
  const o = it * ITEM_STRIDE
  const kind = p.items[o]!
  const [a, b, c, d] = [p.items[o + 1]!, p.items[o + 2]!, p.items[o + 3]!, p.items[o + 4]!]
  if (kind === ItemKind.DECLARATION) return ['declaration', p.value(a), components(b, c), d === 1]
  return ['at-rule', p.value(a), components(b, c), d < 0 ? null : components(d + 1, blockEnd(d))]
}

function isBlank(input: string): boolean {
  const n = p.tokenize(input)
  for (let i = 0; i < n; i = p.skip(i)) if (p.kind[i] !== K.WHITESPACE) return false
  return true
}

export function parseCssComponentValueList(input: string): CssJson[] {
  return components(0, p.tokenize(input))
}

export function parseCssComponentValue(input: string): CssJson {
  const i = p.parseComponentValue(input)
  if (i >= 0) return component(i)
  return ['error', isBlank(input) ? 'empty' : 'extra-input']
}

export function parseCssDeclarationList(input: string): CssJson[] {
  const n = p.parseDeclarationList(input)
  const out: CssJson[] = []
  for (let it = 0; it < n; it++) out.push(item(it))
  return out
}

export function parseCssDeclaration(input: string): CssJson {
  if (p.parseDeclaration(input) >= 0) return item(0)
  return ['error', isBlank(input) ? 'empty' : 'invalid']
}
