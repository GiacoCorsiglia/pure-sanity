// Test-only conversion of CssParser results into the JSON representation of
// SimonSapin/css-parsing-tests (vendor/css-parsing-tests/README.rst).

import { CssParser, CssTokenKind as K, ItemKind, ITEM_STRIDE, TF_CLOSES, TF_ID, TF_INTEGER } from '../../src/css/index.ts'

export type Json = string | number | boolean | null | Json[]

function numeric(p: CssParser, i: number, tag: string): Json[] {
  const repr = p.numberText(i)
  const value = Number(repr)
  return [tag, repr, value === 0 ? 0 : value, p.flags[i]! & TF_INTEGER ? 'integer' : 'number']
}

/** The component value at tape index i. */
export function componentJson(p: CssParser, i: number): Json {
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
      return numeric(p, i, 'number')
    case K.PERCENTAGE:
      // Percentages have no type flag in the current spec; the suite still lists one.
      return numeric(p, i, 'percentage')
    case K.DIMENSION:
      return [...numeric(p, i, 'dimension'), p.value(i)]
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
      return ['function', p.value(i), ...componentsJson(p, i + 1, p.skip(i) - (p.aux[i]! >= 0 ? 1 : 0))]
    case K.OPEN_PAREN:
    case K.OPEN_SQUARE:
    case K.OPEN_CURLY: {
      const tag = k === K.OPEN_PAREN ? '()' : k === K.OPEN_SQUARE ? '[]' : '{}'
      return [tag, ...componentsJson(p, i + 1, p.skip(i) - (p.aux[i]! >= 0 ? 1 : 0))]
    }
    default: {
      // Closers reached here don't close a block.
      if (p.flags[i]! & TF_CLOSES) throw new Error('closer reached as a component value')
      return ['error', k === K.CLOSE_PAREN ? ')' : k === K.CLOSE_SQUARE ? ']' : '}']
    }
  }
}

export function componentsJson(p: CssParser, from: number, to: number): Json[] {
  const out: Json[] = []
  for (let i = from; i < to; i = p.skip(i)) out.push(componentJson(p, i))
  return out
}

/** The parser's items (after parseDeclarationList / parseDeclaration) as JSON. */
export function itemsJson(p: CssParser): Json[] {
  const out: Json[] = []
  for (let it = 0; it < p.itemCount; it++) out.push(itemJson(p, it))
  return out
}

export function itemJson(p: CssParser, it: number): Json {
  const o = it * ITEM_STRIDE
  const [kind, a, b, c, d] = [p.items[o]!, p.items[o + 1]!, p.items[o + 2]!, p.items[o + 3]!, p.items[o + 4]!]
  if (kind === ItemKind.DECLARATION) return ['declaration', p.value(a), componentsJson(p, b, c), d === 1]
  return ['at-rule', p.value(a), componentsJson(p, b, c), d < 0 ? null : componentsJson(p, d + 1, p.skip(d) - (p.aux[d]! >= 0 ? 1 : 0))]
}
