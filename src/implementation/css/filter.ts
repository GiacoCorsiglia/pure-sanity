// The CSS filter and the canonical value (docs/SPEC.md, "Deviations" §4):
// a `style` value parsed as a list of declarations, each kept only if it
// passes the filter (and the rule's property list and value patterns), and
// written out canonically; and an SVG presentation attribute's value,
// parsed as a list of component values. The output is always a
// re-serialization, never the source.

import { DECLARATION, Parser, V_HASH_ID, type Values } from './parser.ts'
import * as T from './tokenizer.ts'

/** What a declaration needs to pass besides the filter. */
export interface CssRule {
  /** Allowed property names (escape-decoded; lowercased unless custom), with value patterns or not; null: any. */
  readonly properties: ReadonlySet<string> | ReadonlyMap<string, (value: string) => boolean> | null
  /** The URL policy, for every URL in a value. */
  readonly url: (url: string) => boolean
  /** Keep `!important`. */
  readonly important: boolean
}

const LEGACY = new Set(['behavior', '-ms-behavior', '-moz-binding', '-webkit-binding', '-o-link', '-o-link-source'])
const URL_FUNCTIONS = new Set(['url', 'src', 'image', 'image-set'])
/** Functions that could assemble a URL we never see, inside a URL function. */
const ASSEMBLERS = new Set(['var', 'env', 'inherit', 'string', 'if', 'ident', 'random-item'])

const parser = new Parser()

const lower = (s: string): string => s.replace(/[A-Z]+/g, (m) => m.toLowerCase())

/** A function name without its vendor prefix (`-webkit-image-set` → `image-set`), ASCII-lowercased. */
function base(name: string): string {
  const n = lower(name)
  if (n.charCodeAt(0) !== 0x2d || n.charCodeAt(1) === 0x2d) return n
  const dash = n.indexOf('-', 1)
  return dash > 1 ? n.slice(dash + 1) : n
}

/** Whether values `v[from, to)` pass the filter (everything but the property list). */
function passes(v: Values, from: number, to: number, custom: boolean, url: (u: string) => boolean): boolean {
  // Open containers: their close index, and whether each is a URL function.
  const closes: number[] = []
  const isUrl: boolean[] = []
  let inUrl = 0
  for (let i = from; i < to; i++) {
    while (closes.length > 0 && i >= closes[closes.length - 1]!) {
      closes.pop()
      if (isUrl.pop()) inUrl--
    }
    switch (v.type(i)) {
      case T.BAD_STRING:
      case T.BAD_URL:
      case T.CLOSE_PAREN:
      case T.CLOSE_SQUARE:
      case T.CLOSE_CURLY:
        return false // not a valid <declaration-value> (closers in component values are unmatched)
      case T.DELIM: {
        const c = v.delim(i)
        if (c >= 0x80 || c === 0x5c || (c === 0x21 && closes.length === 0)) return false
        break
      }
      case T.UNICODE_RANGE:
        if (!custom) return false
        break
      case T.URL:
        if (!url(v.value(i))) return false
        break
      case T.STRING:
        if (isUrl.length > 0 && isUrl[isUrl.length - 1] && !url(v.value(i))) return false
        break
      case T.OPEN_CURLY:
        if (!custom) return false
        closes.push(v.close(i))
        isUrl.push(false)
        break
      case T.OPEN_PAREN:
      case T.OPEN_SQUARE:
        closes.push(v.close(i))
        isUrl.push(false)
        break
      case T.FUNCTION: {
        const name = v.value(i)
        const b = base(name)
        if (b === 'expression' || b === 'attr') return false
        if (inUrl > 0 && (ASSEMBLERS.has(b) || name.startsWith('--'))) return false
        const u = URL_FUNCTIONS.has(b)
        closes.push(v.close(i))
        isUrl.push(u)
        if (u) inUrl++
        break
      }
    }
  }
  return true
}

// ---- Serialization ----

const hex = (c: number): string => `\\${c.toString(16)} `

/** One code point of an identifier at position `i` of `s`, serialized (CSSOM, with SPEC's additions). */
function identChar(s: string, i: number, positional: boolean): string {
  const c = s.charCodeAt(i)
  if (c === 0) return '\ufffd'
  if ((c >= 0x01 && c <= 0x1f) || c === 0x7f) return hex(c)
  if (positional && c >= 0x30 && c <= 0x39 && (i === 0 || (i === 1 && s.charCodeAt(0) === 0x2d))) return hex(c)
  if (positional && i === 0 && c === 0x2d && s.length === 1) return '\\-'
  if (c === 0x20 || c === 0x5c) return hex(c)
  if (c >= 0x80) return T.isIdent(c) ? s[i]! : hex(c)
  if (c === 0x2d || c === 0x5f || (c >= 0x30 && c <= 0x39) || ((c | 0x20) >= 0x61 && (c | 0x20) <= 0x7a)) return s[i]!
  return `\\${s[i]}`
}

/** CSSOM's "serialize an identifier", with SPEC's additions (§4, "Canonical value"). */
export function ident(s: string): string {
  if (s === '--') return '-\\-'
  let out = ''
  for (let i = 0; i < s.length; i++) out += identChar(s, i, true)
  return out
}

/** An unrestricted hash's name: ident code points as they are, everything else escaped. */
function hashName(s: string): string {
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c === 0) out += '�'
    else if (c === 0x20 || c === 0x5c || c < 0x20 || c === 0x7f || (c >= 0x80 && !T.isIdent(c))) out += hex(c)
    else if (T.isIdent(c)) out += s[i]
    else out += `\\${s[i]}`
  }
  return out
}

/** CSSOM's "serialize a string". */
export function string(s: string): string {
  let out = '"'
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c === 0) out += '�'
    else if ((c >= 0x01 && c <= 0x1f) || c === 0x7f) out += hex(c)
    else if (c === 0x22 || c === 0x5c) out += `\\${s[i]}`
    else out += s[i]
  }
  return `${out}"`
}

/** A <url-token>'s value, unquoted. */
function unquotedUrl(s: string): string {
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c <= 0x20 || c === 0x7f || c === 0x22 || c === 0x27 || c === 0x28 || c === 0x29 || c === 0x5c) out += hex(c)
    else out += s[i]
  }
  return out
}

/** A dimension's unit: an identifier, its e escaped where it would read as an exponent. */
function unit(u: string): string {
  const c0 = u.charCodeAt(0)
  if ((c0 | 0x20) === 0x65) {
    const c1 = u.charCodeAt(1)
    const digit = (c: number): boolean => c >= 0x30 && c <= 0x39
    if (digit(c1) || ((c1 === 0x2b || c1 === 0x2d) && digit(u.charCodeAt(2)))) {
      let out = hex(c0)
      for (let i = 1; i < u.length; i++) out += identChar(u, i, false)
      return out
    }
  }
  return ident(u)
}

// Token classes for the comment-insertion table (CSS Syntax 3 §9).
const K_NONE = 0, K_IDENT = 1, K_FUNCTION = 2, K_URL = 3, K_MINUS = 4, K_NUMBER = 5, K_PERCENTAGE = 6, K_DIMENSION = 7
const K_CDC = 8, K_PAREN = 9, K_STAR = 10, K_PERCENT = 11, K_AT = 12, K_HASH = 13, K_HASH_DELIM = 14, K_AT_DELIM = 15
const K_DOT = 16, K_PLUS = 17, K_SLASH = 18, K_LT = 19, K_BANG = 20

const bit = (...ks: number[]): number => ks.reduce((m, k) => m | (1 << k), 0)
const FIRST9 = bit(K_IDENT, K_FUNCTION, K_URL, K_MINUS, K_NUMBER, K_PERCENTAGE, K_DIMENSION, K_CDC)
/** Per class of the first token: the classes of a second token that need /** / between them. */
const NEEDS = new Int32Array(21)
NEEDS[K_IDENT] = FIRST9 | bit(K_PAREN)
NEEDS[K_AT] = FIRST9
NEEDS[K_HASH] = FIRST9
NEEDS[K_DIMENSION] = FIRST9
NEEDS[K_HASH_DELIM] = FIRST9
NEEDS[K_MINUS] = FIRST9
NEEDS[K_NUMBER] = bit(K_IDENT, K_FUNCTION, K_URL, K_NUMBER, K_PERCENTAGE, K_DIMENSION, K_CDC, K_PERCENT)
NEEDS[K_AT_DELIM] = bit(K_IDENT, K_FUNCTION, K_URL, K_MINUS, K_CDC)
NEEDS[K_DOT] = bit(K_NUMBER, K_PERCENTAGE, K_DIMENSION)
NEEDS[K_PLUS] = bit(K_NUMBER, K_PERCENTAGE, K_DIMENSION)
NEEDS[K_SLASH] = bit(K_STAR)
// Beyond the table: < then ! (it would start <!--).
NEEDS[K_LT] = bit(K_BANG)

function delimClass(c: number): number {
  switch (c) {
    case 0x2d:
      return K_MINUS
    case 0x2a:
      return K_STAR
    case 0x25:
      return K_PERCENT
    case 0x23:
      return K_HASH_DELIM
    case 0x40:
      return K_AT_DELIM
    case 0x2e:
      return K_DOT
    case 0x2b:
      return K_PLUS
    case 0x2f:
      return K_SLASH
    case 0x3c:
      return K_LT
    case 0x21:
      return K_BANG
  }
  return K_NONE
}

/** The canonical value of values `v[from, to)`. */
export function canonical(v: Values, from: number, to: number): string {
  let out = ''
  let prev = K_NONE
  const closes: number[] = []
  const closers: string[] = []
  const put = (k: number, s: string): void => {
    if ((NEEDS[prev]! & (1 << k)) !== 0) out += '/**/'
    out += s
    prev = k
  }
  for (let i = from; ; i++) {
    while (closes.length > 0 && i >= closes[closes.length - 1]!) {
      closes.pop()
      out += closers.pop()!
      prev = K_NONE
    }
    if (i >= to) break
    const t = v.type(i)
    switch (t) {
      case T.WHITESPACE:
        // Top-level whitespace at either end is dropped; elsewhere a run is one space.
        if (closes.length === 0 && (i === from || i === to - 1)) break
        out += ' '
        prev = K_NONE
        break
      case T.IDENT:
        put(K_IDENT, ident(v.value(i)))
        break
      case T.FUNCTION:
        put(K_FUNCTION, `${ident(v.value(i))}(`)
        closes.push(v.close(i))
        closers.push(')')
        prev = K_NONE
        break
      case T.AT_KEYWORD:
        put(K_AT, `@${ident(v.value(i))}`)
        break
      case T.HASH:
        put(K_HASH, `#${v.flags(i) & V_HASH_ID ? ident(v.value(i)) : hashName(v.value(i))}`)
        break
      case T.STRING:
        put(K_NONE, string(v.value(i)))
        break
      case T.URL:
        put(K_URL, `url(${unquotedUrl(v.value(i))})`)
        break
      case T.DELIM: {
        const c = v.delim(i)
        put(delimClass(c), String.fromCharCode(c))
        break
      }
      case T.NUMBER:
        put(K_NUMBER, v.value(i))
        break
      case T.PERCENTAGE:
        put(K_PERCENTAGE, `${v.value(i)}%`)
        break
      case T.DIMENSION:
        put(K_DIMENSION, v.value(i) + unit(v.unit(i)))
        break
      case T.UNICODE_RANGE:
        put(K_IDENT, v.input.slice(v.start(i), v.end(i)))
        break
      case T.CDO:
        put(K_NONE, '<!--')
        break
      case T.CDC:
        put(K_CDC, '-->')
        break
      case T.COLON:
        put(K_NONE, ':')
        break
      case T.SEMICOLON:
        put(K_NONE, ';')
        break
      case T.COMMA:
        put(K_NONE, ',')
        break
      case T.OPEN_PAREN:
      case T.OPEN_SQUARE:
      case T.OPEN_CURLY:
        put(t === T.OPEN_PAREN ? K_PAREN : K_NONE, t === T.OPEN_PAREN ? '(' : t === T.OPEN_SQUARE ? '[' : '{')
        closes.push(v.close(i))
        closers.push(t === T.OPEN_PAREN ? ')' : t === T.OPEN_SQUARE ? ']' : '}')
        prev = K_NONE
        break
    }
  }
  return out
}

// ---- Entry points ----

/** A `style` value filtered under `rule`: the kept declarations, canonical, or null when none is kept. */
export function filterStyle(input: string, rule: CssRule): string | null {
  parser.parseDeclarationList(input)
  const it = parser.items
  const v = parser.values
  let out = ''
  for (let k = 0; k < it.count; k++) {
    if (it.kind(k) !== DECLARATION) continue // at-rules are dropped
    const at = it.nameAt(k)
    const custom = v.isCustomName(at)
    const name = custom ? v.value(at) : lower(v.value(at))
    if (LEGACY.has(name)) continue
    const props = rule.properties
    if (props !== null && !props.has(name)) continue
    const from = it.from(k)
    const to = it.to(k)
    if (!custom && !hasContent(v, from, to)) continue
    if (!passes(v, from, to, custom, rule.url)) continue
    const value = canonical(v, from, to)
    if (props instanceof Map && !(props.get(name) as (value: string) => boolean)(value)) continue
    if (out !== '') out += ' '
    out += `${ident(name)}: ${value}${rule.important && it.important(k) ? ' !important' : ''};`
  }
  return out === '' ? null : out
}

function hasContent(v: Values, from: number, to: number): boolean {
  for (let i = from; i < to; i++) if (v.type(i) !== T.WHITESPACE) return true
  return false
}

/** An SVG presentation attribute's value under URL policy `url`: re-serialized, or null to remove it. */
export function filterPresentation(input: string, url: (u: string) => boolean): string | null {
  if (/[;{}]/.test(input)) return null
  if (!input.includes('(')) return input
  parser.parseComponentValueList(input)
  const v = parser.values
  if (!passes(v, 0, v.count, false, url)) return null
  return canonical(v, 0, v.count)
}
