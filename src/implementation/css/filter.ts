// The CSS filter and the canonical value (docs/SPEC.md, "Deviations" §4):
// a `style` value parsed as a list of declarations, each kept only if it
// passes the filter (and the rule's property list and value patterns), and
// written out canonically; and an SVG presentation attribute's value,
// parsed as a list of component values. The output is always a
// re-serialization, never the source.

import { DECLARATION, Parser, V_HASH_ID, type Values } from './parser.ts'
import * as T from './tokenizer.ts'
import { keyedStart, keyedStep } from '../names/table.ts'
import { free, KEPT, text, units } from '../units.ts'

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
const parser = new Parser()

/** `s` ASCII-lowercased (itself when it has no upper case letter). */
function lower(s: string): string {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c >= 0x41 && c <= 0x5a) return s.replace(/[A-Z]+/g, (m) => m.toLowerCase())
  }
  return s
}

// Open containers while scanning (reused; dropped past 4096 entries): their close index, and whether each is a URL function.
let closes = new Int32Array(64)
let isUrl = new Uint8Array(64)

function pushOpen(top: number, close: number, url: boolean): void {
  if (top === closes.length) {
    const c = new Int32Array(top * 2)
    c.set(closes)
    closes = c
    const u = new Uint8Array(top * 2)
    u.set(isUrl)
    isUrl = u
  }
  closes[top] = close
  isUrl[top] = url ? 1 : 0
}

function dropStacks(): void {
  if (closes.length > 4096) {
    closes = new Int32Array(64)
    isUrl = new Uint8Array(64)
  }
}

/** Whether URL `v.value(i)` passes `url`: read in place where the policy can (../config/values.ts, UrlCheck). */
function urlPasses(v: Values, i: number, url: (u: string) => boolean): boolean {
  const inPlace = (url as { inPlace?: (s: string, from: number, to: number) => number }).inPlace
  if (inPlace !== undefined) {
    const s = v.valueSrc(i)
    const from = v.valueFrom(i)
    const to = v.valueTo(i)
    let plain = true
    for (let k = from; k < to; k++) if (s.charCodeAt(k) <= 0x20) plain = false
    if (plain) {
      const r = inPlace(s, from, to)
      if (r >= 0) return r === 1
    }
  }
  return url(v.value(i))
}

/** Whether values `v[from, to)` pass the filter (everything but the property list). */
function passes(v: Values, from: number, to: number, custom: boolean, url: (u: string) => boolean): boolean {
  let top = 0
  let inUrl = 0
  for (let i = from; i < to; i++) {
    while (top > 0 && i >= closes[top - 1]!) {
      top--
      if (isUrl[top] === 1) inUrl--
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
        if (c >= 0x80 || c === 0x5c || (c === 0x21 && top === 0)) return false
        break
      }
      case T.UNICODE_RANGE:
        if (!custom) return false
        break
      case T.URL:
        if (!urlPasses(v, i, url)) return false
        break
      case T.STRING:
        if (top > 0 && isUrl[top - 1] === 1 && !urlPasses(v, i, url)) return false
        break
      case T.OPEN_CURLY:
        if (!custom) return false
        pushOpen(top++, v.close(i), false)
        break
      case T.OPEN_PAREN:
      case T.OPEN_SQUARE:
        pushOpen(top++, v.close(i), false)
        break
      case T.FUNCTION: {
        const b = functionBase(v, i)
        if (b === F_EXPRESSION) return false
        if (inUrl > 0 && (b === F_ASSEMBLER || v.valueSrc(i).startsWith('--', v.valueFrom(i)))) return false
        pushOpen(top++, v.close(i), b === F_URL)
        if (b === F_URL) inUrl++
        break
      }
    }
  }
  return true
}

const F_OTHER = 0,
  F_EXPRESSION = 1,
  F_URL = 2,
  F_ASSEMBLER = 3

/** What function `v[i]`'s name is, without its vendor prefix (`-webkit-image-set` is `image-set`), ASCII case-insensitively. */
function functionBase(v: Values, i: number): number {
  const s = v.valueSrc(i)
  let from = v.valueFrom(i)
  const to = v.valueTo(i)
  if (s.charCodeAt(from) === 0x2d && s.charCodeAt(from + 1) !== 0x2d) {
    const dash = s.indexOf('-', from + 1)
    if (dash > from + 1 && dash < to) from = dash + 1
  }
  if (named(s, from, to, 'expression') || named(s, from, to, 'attr')) return F_EXPRESSION
  if (named(s, from, to, 'url') || named(s, from, to, 'src') || named(s, from, to, 'image') || named(s, from, to, 'image-set')) return F_URL
  for (const a of ASSEMBLER_NAMES) if (named(s, from, to, a)) return F_ASSEMBLER
  return F_OTHER
}

const ASSEMBLER_NAMES = ['var', 'env', 'inherit', 'string', 'if', 'ident', 'random-item']

/** Whether `s[from, to)` is `word` (lowercase), ASCII case-insensitively. */
function named(s: string, from: number, to: number, word: string): boolean {
  if (to - from !== word.length) return false
  for (let k = 0; k < word.length; k++) {
    let c = s.charCodeAt(from + k)
    if (c >= 0x41 && c <= 0x5a) c += 0x20
    if (c !== word.charCodeAt(k)) return false
  }
  return true
}

// ---- Serialization ----

/** The serialization's units (reused; dropped past 64K units): one string is built, at the end. */
class Buf {
  b: Uint16Array = units(0, 0)
  n = 0
  /** Whether `b` is the shared buffer (../units.ts). */
  private shared = true

  /** Starts an output, in the shared buffer when it is free. */
  begin(): void {
    this.n = 0
    this.shared = free()
    this.b = this.shared ? units(0, 0) : new Uint16Array(1024)
  }

  room(k: number): Uint16Array {
    if (this.n + k > this.b.length) {
      let size = this.b.length * 2
      while (size < this.n + k) size *= 2
      if (this.shared && size <= KEPT) this.b = units(size, this.n)
      else {
        const g = new Uint16Array(size)
        g.set(this.b.subarray(0, this.n))
        this.b = g
        this.shared = false
      }
    }
    return this.b
  }

  c(u: number): void {
    const b = this.n < this.b.length ? this.b : this.room(1)
    b[this.n++] = u
  }

  r(s: string, from: number, to: number): void {
    const b = this.room(to - from)
    let n = this.n
    for (let i = from; i < to; i++) b[n++] = s.charCodeAt(i)
    this.n = n
  }

  /** `\` and `c` in hex, and a space. */
  hex(c: number): void {
    this.c(0x5c)
    let d = 0x100000
    while (d > 1 && d > c) d >>= 4
    for (; d >= 1; d >>= 4) {
      const x = (c / d) & 0xf
      this.c(x < 10 ? 0x30 + x : 0x57 + x)
    }
    this.c(0x20)
  }

  /** The units from `from` on, as a string. They are well-formed: the tokenizer's preprocessing replaced lone surrogates. */
  text(from: number): string {
    return text(this.b, from, this.n, true)
  }

  /** Lets go of a buffer of its own. */
  release(): void {
    this.n = 0
    if (!this.shared) this.b = units(0, 0)
    this.shared = true
  }
}

const w = new Buf()

/** One code unit of an identifier `s[from, to)` at `i`, serialized (CSSOM, with SPEC's additions); `positional`: the rules for its start apply. */
function identChar(s: string, from: number, to: number, i: number, positional: boolean): void {
  const c = s.charCodeAt(i)
  if (c === 0) w.c(0xfffd)
  else if ((c >= 0x01 && c <= 0x1f) || c === 0x7f) w.hex(c)
  else if (positional && c >= 0x30 && c <= 0x39 && (i === from || (i === from + 1 && s.charCodeAt(from) === 0x2d))) w.hex(c)
  else if (positional && i === from && c === 0x2d && to - from === 1) {
    w.c(0x5c)
    w.c(0x2d)
  } else if (c === 0x20 || c === 0x5c) w.hex(c)
  else if (c >= 0x80) {
    if (T.isIdent(c)) w.c(c)
    else w.hex(c)
  } else if (c === 0x2d || c === 0x5f || (c >= 0x30 && c <= 0x39) || ((c | 0x20) >= 0x61 && (c | 0x20) <= 0x7a)) w.c(c)
  else {
    w.c(0x5c)
    w.c(c)
  }
}

/** CSSOM's "serialize an identifier" of `s[from, to)`, with SPEC's additions (§4, "Canonical value"). */
function ident(s: string, from: number, to: number): void {
  if (to - from === 2 && s.charCodeAt(from) === 0x2d && s.charCodeAt(from + 1) === 0x2d) {
    w.c(0x2d)
    w.c(0x5c)
    w.c(0x2d)
    return
  }
  for (let i = from; i < to; i++) identChar(s, from, to, i, true)
}

/** An unrestricted hash's name: ident code points as they are, everything else escaped. */
function hashName(s: string, from: number, to: number): void {
  for (let i = from; i < to; i++) {
    const c = s.charCodeAt(i)
    if (c === 0) w.c(0xfffd)
    else if (c === 0x20 || c === 0x5c || c < 0x20 || c === 0x7f || (c >= 0x80 && !T.isIdent(c))) w.hex(c)
    else if (T.isIdent(c)) w.c(c)
    else {
      w.c(0x5c)
      w.c(c)
    }
  }
}

/** CSSOM's "serialize a string". */
function string(s: string, from: number, to: number): void {
  w.c(0x22)
  for (let i = from; i < to; i++) {
    const c = s.charCodeAt(i)
    if (c === 0) w.c(0xfffd)
    else if ((c >= 0x01 && c <= 0x1f) || c === 0x7f) w.hex(c)
    else if (c === 0x22 || c === 0x5c) {
      w.c(0x5c)
      w.c(c)
    } else w.c(c)
  }
  w.c(0x22)
}

/** A <url-token>'s value, unquoted. */
function unquotedUrl(s: string, from: number, to: number): void {
  for (let i = from; i < to; i++) {
    const c = s.charCodeAt(i)
    if (c <= 0x20 || c === 0x7f || c === 0x22 || c === 0x27 || c === 0x28 || c === 0x29 || c === 0x5c) w.hex(c)
    else w.c(c)
  }
}

const digit = (c: number): boolean => c >= 0x30 && c <= 0x39

/** A dimension's unit: an identifier, its e escaped where it would read as an exponent. */
function unit(s: string, from: number, to: number): void {
  const c0 = s.charCodeAt(from)
  if ((c0 | 0x20) === 0x65) {
    const c1 = from + 1 < to ? s.charCodeAt(from + 1) : -1
    if (digit(c1) || ((c1 === 0x2b || c1 === 0x2d) && from + 2 < to && digit(s.charCodeAt(from + 2)))) {
      w.hex(c0)
      for (let i = from + 1; i < to; i++) identChar(s, from, to, i, false)
      return
    }
  }
  ident(s, from, to)
}

// Token classes for the comment-insertion table (CSS Syntax 3 §9).
const K_NONE = 0,
  K_IDENT = 1,
  K_FUNCTION = 2,
  K_URL = 3,
  K_MINUS = 4,
  K_NUMBER = 5,
  K_PERCENTAGE = 6,
  K_DIMENSION = 7
const K_CDC = 8,
  K_PAREN = 9,
  K_STAR = 10,
  K_PERCENT = 11,
  K_AT = 12,
  K_HASH = 13,
  K_HASH_DELIM = 14,
  K_AT_DELIM = 15
const K_DOT = 16,
  K_PLUS = 17,
  K_SLASH = 18,
  K_LT = 19,
  K_BANG = 20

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

// The canonical value's state: the class of the last token written (for the comment-insertion table).
let prev = K_NONE

/** Writes an empty comment if a token of class `k` after the last one needs it, and makes `k` the last. */
function sep(k: number): void {
  if ((NEEDS[prev]! & (1 << k)) !== 0) {
    w.c(0x2f)
    w.c(0x2a)
    w.c(0x2a)
    w.c(0x2f)
  }
  prev = k
}

// Open containers while writing (reused): their close index, and their closer.
let wCloses = new Int32Array(64)
let wClosers = new Uint16Array(64)

/** Writes the canonical value of values `v[from, to)`. */
function canonical(v: Values, from: number, to: number): void {
  prev = K_NONE
  let top = 0
  // The last thing written is a whitespace token's space.
  let space = false
  for (let i = from; ; i++) {
    while (top > 0 && i >= wCloses[top - 1]!) {
      w.c(wClosers[--top]!)
      prev = K_NONE
      space = false
    }
    if (i >= to) break
    const t = v.type(i)
    space = space && t === T.WHITESPACE
    switch (t) {
      case T.WHITESPACE:
        // Top-level whitespace at either end is dropped; elsewhere a run (two tokens where a comment split it) is one space.
        if ((top === 0 && (i === from || i === to - 1)) || space) break
        w.c(0x20)
        prev = K_NONE
        space = true
        break
      case T.IDENT:
        sep(K_IDENT)
        ident(v.valueSrc(i), v.valueFrom(i), v.valueTo(i))
        break
      case T.FUNCTION:
        sep(K_FUNCTION)
        ident(v.valueSrc(i), v.valueFrom(i), v.valueTo(i))
        w.c(0x28)
        top = pushCloser(top, v.close(i), 0x29)
        prev = K_NONE
        break
      case T.AT_KEYWORD:
        sep(K_AT)
        w.c(0x40)
        ident(v.valueSrc(i), v.valueFrom(i), v.valueTo(i))
        break
      case T.HASH:
        sep(K_HASH)
        w.c(0x23)
        if (v.flags(i) & V_HASH_ID) ident(v.valueSrc(i), v.valueFrom(i), v.valueTo(i))
        else hashName(v.valueSrc(i), v.valueFrom(i), v.valueTo(i))
        break
      case T.STRING:
        sep(K_NONE)
        string(v.valueSrc(i), v.valueFrom(i), v.valueTo(i))
        break
      case T.URL:
        sep(K_URL)
        w.c(0x75)
        w.c(0x72)
        w.c(0x6c)
        w.c(0x28)
        unquotedUrl(v.valueSrc(i), v.valueFrom(i), v.valueTo(i))
        w.c(0x29)
        break
      case T.DELIM: {
        const c = v.delim(i)
        sep(delimClass(c))
        if (c > 0xffff) {
          w.c(0xd800 + ((c - 0x10000) >> 10))
          w.c(0xdc00 + ((c - 0x10000) & 0x3ff))
        } else w.c(c)
        break
      }
      case T.NUMBER:
        sep(K_NUMBER)
        w.r(v.valueSrc(i), v.valueFrom(i), v.valueTo(i))
        break
      case T.PERCENTAGE:
        sep(K_PERCENTAGE)
        w.r(v.valueSrc(i), v.valueFrom(i), v.valueTo(i))
        w.c(0x25)
        break
      case T.DIMENSION:
        sep(K_DIMENSION)
        w.r(v.valueSrc(i), v.valueFrom(i), v.valueTo(i))
        unit(v.unitSrc(i), v.unitFrom(i), v.unitTo(i))
        break
      case T.UNICODE_RANGE:
        sep(K_IDENT)
        w.r(v.input, v.start(i), v.end(i))
        break
      case T.CDO:
        sep(K_NONE)
        w.c(0x3c)
        w.c(0x21)
        w.c(0x2d)
        w.c(0x2d)
        break
      case T.CDC:
        sep(K_CDC)
        w.c(0x2d)
        w.c(0x2d)
        w.c(0x3e)
        break
      case T.COLON:
        sep(K_NONE)
        w.c(0x3a)
        break
      case T.SEMICOLON:
        sep(K_NONE)
        w.c(0x3b)
        break
      case T.COMMA:
        sep(K_NONE)
        w.c(0x2c)
        break
      case T.OPEN_PAREN:
      case T.OPEN_SQUARE:
      case T.OPEN_CURLY:
        sep(t === T.OPEN_PAREN ? K_PAREN : K_NONE)
        w.c(t === T.OPEN_PAREN ? 0x28 : t === T.OPEN_SQUARE ? 0x5b : 0x7b)
        top = pushCloser(top, v.close(i), t === T.OPEN_PAREN ? 0x29 : t === T.OPEN_SQUARE ? 0x5d : 0x7d)
        prev = K_NONE
        break
    }
  }
  if (wCloses.length > 4096) {
    wCloses = new Int32Array(64)
    wClosers = new Uint16Array(64)
  }
}

function pushCloser(top: number, close: number, closer: number): number {
  if (top === wCloses.length) {
    const c = new Int32Array(top * 2)
    c.set(wCloses)
    wCloses = c
    const d = new Uint16Array(top * 2)
    d.set(wClosers)
    wClosers = d
  }
  wCloses[top] = close
  wClosers[top] = closer
  return top + 1
}

// ---- Entry points ----

// filterStyle's state for its per-declaration step (module state, so the step is not a closure per call).
let fRule: CssRule | null = null

/** A `style` value filtered under `rule`: the kept declarations, canonical, or null when none is kept. */
export function filterStyle(input: string, rule: CssRule): string | null {
  w.begin()
  fRule = rule
  try {
    parser.parseDeclarationList(input, declaration)
    if (w.n === 0) return null
    // Already canonical (a common case): the input itself, or the part of it the output is.
    const from = sameAt(input)
    return from >= 0 ? input.slice(from, from + w.n) : w.text(0)
  } finally {
    fRule = null
    parser.release()
    w.release()
    dropStacks()
  }
}

/** Where in `input` the output written so far is, if it is there as it is: at 0 or after leading whitespace; else -1. */
function sameAt(input: string): number {
  if (writtenAt(input, 0)) return 0
  let from = 0
  while (from < input.length && isCssWs(input.charCodeAt(from))) from++
  return from > 0 && writtenAt(input, from) ? from : -1
}

const isCssWs = (c: number): boolean => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0x0c

function writtenAt(input: string, at: number): boolean {
  if (at + w.n > input.length) return false
  const b = w.b
  for (let k = 0; k < w.n; k++) if (b[k] !== input.charCodeAt(at + k)) return false
  return true
}

/** Writes declaration item 0, if it is kept. */
function declaration(): void {
  const it = parser.items
  const v = parser.values
  const rule = fRule!
  if (it.count === 0 || it.kind(0) !== DECLARATION) return // at-rules are dropped
  const at = it.nameAt(0)
  const custom = v.isCustomName(at)
  const name = propertyName(v, at, custom)
  if (LEGACY.has(name)) return
  const props = rule.properties
  if (props !== null && !props.has(name)) return
  const from = it.from(0)
  const to = it.to(0)
  if (!custom && !hasContent(v, from, to)) return
  if (!passes(v, from, to, custom, rule.url)) return
  const mark = w.n
  if (mark !== 0) w.c(0x20)
  ident(name, 0, name.length)
  w.c(0x3a)
  w.c(0x20)
  const value = w.n
  canonical(v, from, to)
  if (props instanceof Map && !(props.get(name) as (value: string) => boolean)(w.text(value))) {
    w.n = mark
    return
  }
  if (rule.important && it.important(0)) w.r(' !important', 0, 11)
  w.c(0x3b)
}

// Property names by a hash of their units (lowercased unless custom), so a name seen before costs no string (bounded).
const names = new Map<number, string>()

/** The property name of value `at`: lowercased unless custom (escapes decoded). */
function propertyName(v: Values, at: number, custom: boolean): string {
  const s = v.valueSrc(at)
  const from = v.valueFrom(at)
  const to = v.valueTo(at)
  if (s !== v.input) return custom ? s : lower(s)
  let h = keyedStart(to - from)
  for (let i = from; i < to; i++) {
    let c = s.charCodeAt(i)
    if (!custom && c >= 0x41 && c <= 0x5a) c += 0x20
    h = keyedStep(h, c)
  }
  h = (h & 0x3ffffffe) | (custom ? 1 : 0)
  const known = names.get(h)
  if (known !== undefined && known.length === to - from && sameName(known, s, from, custom)) return known
  const name = custom ? s.slice(from, to) : lower(s.slice(from, to))
  if (names.size >= 1024) names.clear()
  names.set(h, name)
  return name
}

function sameName(name: string, s: string, from: number, custom: boolean): boolean {
  for (let k = 0; k < name.length; k++) {
    let c = s.charCodeAt(from + k)
    if (!custom && c >= 0x41 && c <= 0x5a) c += 0x20
    if (c !== name.charCodeAt(k)) return false
  }
  return true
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
  try {
    if (!passes(v, 0, v.count, false, url)) return null
    w.begin()
    canonical(v, 0, v.count)
    const from = sameAt(input)
    return from >= 0 ? input.slice(from, from + w.n) : w.text(0)
  } finally {
    parser.release()
    w.release()
    dropStacks()
  }
}
