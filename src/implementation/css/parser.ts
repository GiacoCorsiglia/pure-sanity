// CSS Syntax Level 3 parser (§5, css-syntax-3 at 7b4c69e), for declaration
// lists: "parse a list of declarations" (the style attribute, via CSSOM's
// "parse a CSS declaration block"), plus the component-value entry points
// the conformance tests use. Stylesheets, rules and selectors are out of
// scope for now; nothing here assumes they won't be added (at-rules are
// already parsed to their extent, and the tape below is what "consume a
// block's contents" would walk).
//
// The whole input is tokenized first into a reusable struct-of-arrays
// "tape" (the spec's token stream, §5.3). Component values need no tree:
// simple blocks and functions are always bracket-matched the same way in
// every parser algorithm (a closer that doesn't match the innermost open
// block is an ordinary preserved token; EOF closes everything), so each
// opener stores the index of its closer and a component value is a tape
// range. The parser algorithms then only record ranges.

import { CssTokenizer, CssTokenKind as K } from './tokenizer.ts'

/** Tape flags. */
export const TF_VALUE_IN_BUF = 1
/** NUMBER / DIMENSION "integer" type; HASH "id" type. */
export const TF_INTEGER = 2
export const TF_ID = 2
/** A closer that closes a simple block or function. */
export const TF_CLOSES = 4

/** Item records (`items`, ITEM_STRIDE slots each). */
export const ITEM_STRIDE = 5
export const ItemKind = {
  /** a = name token, b..c = value tape range (whitespace-trimmed, without !important), d = important (0/1). */
  DECLARATION: 1,
  /** a = at-keyword token, b..c = prelude tape range, d = `{` token of its block, or -1. */
  AT_RULE: 2,
} as const

const INITIAL_TOKENS = 64

/** The closer kind for an opener kind. */
function closerOf(k: number): number {
  return k === K.OPEN_SQUARE ? K.CLOSE_SQUARE : k === K.OPEN_CURLY ? K.CLOSE_CURLY : K.CLOSE_PAREN
}

export class CssParser {
  readonly tok = new CssTokenizer()
  input = ''
  /** End of the input range. */
  end = 0

  // The tape: one entry per token, in order (closers included).
  n = 0
  kind = new Uint8Array(INITIAL_TOKENS)
  flags = new Uint8Array(INITIAL_TOKENS)
  /** Source range [start, stop). */
  start = new Int32Array(INITIAL_TOKENS)
  stop = new Int32Array(INITIAL_TOKENS)
  /** Value range (in `input`, or in `tok.buf` with TF_VALUE_IN_BUF); UNICODE_RANGE: the bounds. */
  vStart = new Int32Array(INITIAL_TOKENS)
  vEnd = new Int32Array(INITIAL_TOKENS)
  /**
   * Openers: index of the closer, or, when unclosed, -2 - the end of its
   * tokenization pass (the block runs to there; see `skip`). NUMBER/PERCENTAGE/DIMENSION: end of
   * the number's source text. DELIM: the code point.
   */
  aux = new Int32Array(INITIAL_TOKENS)
  private stack = new Int32Array(16)

  /** Parse results (ITEM_STRIDE slots each). */
  items = new Int32Array(ITEM_STRIDE * 8)
  itemCount = 0

  /**
   * "Normalize into a token stream" for a string: tokenizes input [start,
   * end) onto the tape. Returns the tape end.
   */
  tokenize(input: string, start = 0, end = input.length): number {
    this.input = input
    this.end = end
    this.n = 0
    this.itemCount = 0
    this.tok.reset(input, start, end)
    return this.pass()
  }

  /** Tokenizes the tokenizer's current input to EOF, appending to the tape. */
  private pass(): number {
    const tok = this.tok
    let depth = 0
    for (;;) {
      const k = tok.next()
      if (k === K.EOF) break
      const i = this.n
      if (i === this.kind.length) this.growTape()
      this.n = i + 1
      this.kind[i] = k
      this.start[i] = tok.start
      this.stop[i] = tok.stop
      let f = 0
      switch (k) {
        case K.IDENT:
        case K.FUNCTION:
        case K.AT_KEYWORD:
        case K.HASH:
        case K.STRING:
        case K.BAD_STRING:
        case K.URL:
        case K.DIMENSION:
          this.vStart[i] = tok.valueStart
          this.vEnd[i] = tok.valueEnd
          if (tok.valueInBuf) f |= TF_VALUE_IN_BUF
          if (k === K.HASH && tok.isId) f |= TF_ID
          if (k === K.DIMENSION) {
            this.aux[i] = tok.numberEnd
            if (tok.isInteger) f |= TF_INTEGER
          }
          break
        case K.NUMBER:
        case K.PERCENTAGE:
          this.aux[i] = tok.numberEnd
          if (tok.isInteger) f |= TF_INTEGER
          break
        case K.DELIM:
          this.aux[i] = tok.delim
          break
        case K.UNICODE_RANGE:
          this.vStart[i] = tok.rangeStart
          this.vEnd[i] = tok.rangeEnd
          break
      }
      if (k === K.FUNCTION || k === K.OPEN_PAREN || k === K.OPEN_SQUARE || k === K.OPEN_CURLY) {
        if (depth === this.stack.length) this.growStack()
        this.stack[depth++] = i
      } else if ((k === K.CLOSE_PAREN || k === K.CLOSE_SQUARE || k === K.CLOSE_CURLY) && depth > 0) {
        const open = this.stack[depth - 1]!
        if (closerOf(this.kind[open]!) === k) {
          this.aux[open] = i
          f |= TF_CLOSES
          depth--
        }
      }
      this.flags[i] = f
    }
    // Unclosed blocks run to EOF, which is the end of this pass (a
    // unicode-range value is a second pass, appended to the tape).
    while (depth > 0) this.aux[this.stack[--depth]!] = -2 - this.n
    return this.n
  }

  /** The tape index after the component value starting at `i`. */
  skip(i: number): number {
    const k = this.kind[i]!
    if (k === K.FUNCTION || k === K.OPEN_PAREN || k === K.OPEN_SQUARE || k === K.OPEN_CURLY) {
      const close = this.aux[i]!
      return close < 0 ? -2 - close : close + 1
    }
    return i + 1
  }

  // ---- Entry points (§5.4) ----

  /**
   * "Parse a list of declarations" (§5.4.6) from input [start, end):
   * DECLARATION items in order, plus an AT_RULE item for each at-rule it
   * consumes and discards (the style attribute has no valid at-rules; the
   * items only say where they were).
   */
  parseDeclarationList(input: string, start = 0, end = input.length): number {
    const n = this.tokenize(input, start, end)
    let i = 0
    while (i < n) {
      const k = this.kind[i]!
      if (k === K.WHITESPACE || k === K.SEMICOLON) i++
      else if (k === K.AT_KEYWORD) i = this.atRule(i, n)
      else i = this.declaration(i, n)
    }
    return this.itemCount
  }

  /**
   * "Parse a declaration" (§5.4.8): the index of the DECLARATION item, or
   * -1 for a syntax error.
   */
  parseDeclaration(input: string, start = 0, end = input.length): number {
    const n = this.tokenize(input, start, end)
    let i = this.skipWs(0, n)
    if (i >= n) return -1
    i = this.declaration(i, n)
    if (this.itemCount !== 1 || this.skipWs(i, n) < n) return -1
    return 0
  }

  /**
   * "Parse a component value" (§5.4.9): the tape index of the value, or -1
   * for a syntax error.
   */
  parseComponentValue(input: string, start = 0, end = input.length): number {
    const n = this.tokenize(input, start, end)
    const i = this.skipWs(0, n)
    if (i >= n) return -1
    return this.skipWs(this.skip(i), n) < n ? -1 : i
  }

  /** "Parse a list of component values" (§5.4.10) is the whole tape: `tokenize()`. */

  // ---- Parser algorithms (§5.5), top level (nested = false) ----

  private skipWs(i: number, n: number): number {
    while (i < n && this.kind[i] === K.WHITESPACE) i++
    return i
  }

  private item(kind: number, a: number, b: number, c: number, d: number): void {
    let o = this.itemCount * ITEM_STRIDE
    if (o + ITEM_STRIDE > this.items.length) {
      const g = new Int32Array(this.items.length * 2)
      g.set(this.items)
      this.items = g
    }
    const it = this.items
    it[o++] = kind
    it[o++] = a
    it[o++] = b
    it[o++] = c
    it[o] = d
    this.itemCount++
  }

  /** "Consume an at-rule" (§5.5.2), nested = false; returns the index after it. */
  private atRule(i: number, n: number): number {
    let j = i + 1
    while (j < n) {
      const k = this.kind[j]!
      if (k === K.SEMICOLON) {
        this.item(ItemKind.AT_RULE, i, i + 1, j, -1)
        return j + 1
      }
      if (k === K.OPEN_CURLY) {
        // "Consume a block": its contents end at the matching "}" (see the top).
        this.item(ItemKind.AT_RULE, i, i + 1, j, j)
        return this.skip(j)
      }
      // "}" included: appended to the prelude when not nested.
      j = this.skip(j)
    }
    this.item(ItemKind.AT_RULE, i, i + 1, n, -1)
    return n
  }

  /** "Consume the remnants of a bad declaration" (§5.5.6), nested = false. */
  private badDeclaration(i: number, n: number): number {
    while (i < n) {
      if (this.kind[i] === K.SEMICOLON) return i + 1
      i = this.skip(i)
    }
    return n
  }

  /**
   * "Consume a declaration" (§5.5.6), nested = false, from `i`; records a
   * DECLARATION item when one is returned. Returns the index after it (at
   * the ";" that ends it, which the caller discards).
   */
  private declaration(i: number, n: number): number {
    if (this.kind[i] !== K.IDENT) return this.badDeclaration(i, n)
    const name = i
    i = this.skipWs(i + 1, n)
    if (i >= n || this.kind[i] !== K.COLON) return this.badDeclaration(i, n)
    const vs = this.skipWs(i + 1, n)
    // "Consume a list of component values" with ";" as the stop token.
    // Track the last three non-whitespace components for !important and
    // trimming, and whether a top-level {}-block appears.
    let last1 = -1
    let last2 = -1
    let last3 = -1
    let curly = false
    let count = 0
    let j = vs
    while (j < n) {
      const k = this.kind[j]!
      if (k === K.SEMICOLON) break
      if (k !== K.WHITESPACE) {
        last3 = last2
        last2 = last1
        last1 = j
        count++
        if (k === K.OPEN_CURLY) curly = true
      }
      j = this.skip(j)
    }
    const stop = j
    let important = 0
    let valueEnd: number
    if (last2 >= 0 && this.kind[last2] === K.DELIM && this.aux[last2] === 0x21 && this.isImportant(last1)) {
      important = 1
      valueEnd = last3 >= 0 ? this.skip(last3) : vs
      count -= 2
    } else valueEnd = last1 >= 0 ? this.skip(last1) : vs
    if (!this.isCustomName(name)) {
      // A top-level {}-block must be the whole value of a non-custom property.
      if (curly && count > 1) {
        for (let m = vs; m < valueEnd; m = this.skip(m)) if (this.kind[m] === K.OPEN_CURLY) return stop
      }
      if (this.valueIs(name, 'unicode-range')) {
        // "Consume the value of a unicode-range descriptor": retokenize the
        // value's source text with unicode ranges allowed (see SPEC.md, "Deviations" §4).
        const srcStart = vs < valueEnd ? this.start[vs]! : 0
        const srcEnd = vs >= valueEnd ? 0 : valueEnd < n ? this.start[valueEnd]! : this.end
        const first = this.n
        this.tok.reset(this.input, srcStart, srcEnd, true)
        this.tok.bufLen = this.bufMark()
        this.pass()
        this.item(ItemKind.DECLARATION, name, first, this.n, important)
        return stop
      }
    }
    this.item(ItemKind.DECLARATION, name, vs, valueEnd, important)
    return stop
  }

  /** Keeps earlier values in tok.buf when a second pass appends to the tape. */
  private bufMark(): number {
    let m = 0
    for (let i = 0; i < this.n; i++) if (this.flags[i]! & TF_VALUE_IN_BUF && this.vEnd[i]! > m) m = this.vEnd[i]!
    return m
  }

  private isImportant(i: number): boolean {
    return i >= 0 && this.kind[i] === K.IDENT && this.valueIs(i, 'important')
  }

  /** Whether token i's (IDENT) value starts with "--": a custom property name. */
  isCustomName(i: number): boolean {
    return this.vEnd[i]! - this.vStart[i]! >= 2 && this.valueUnit(i, 0) === 0x2d && this.valueUnit(i, 1) === 0x2d
  }

  /** Unit `o` of token i's value. */
  valueUnit(i: number, o: number): number {
    const p = this.vStart[i]! + o
    return this.flags[i]! & TF_VALUE_IN_BUF ? this.tok.buf[p]! : this.input.charCodeAt(p)
  }

  /** Whether token i's value is an ASCII case-insensitive match for `lower` (ASCII lowercase). */
  valueIs(i: number, lower: string): boolean {
    if (this.vEnd[i]! - this.vStart[i]! !== lower.length) return false
    for (let o = 0; o < lower.length; o++) {
      const c = this.valueUnit(i, o)
      if ((c >= 0x41 && c <= 0x5a ? c | 0x20 : c) !== lower.charCodeAt(o)) return false
    }
    return true
  }

  // ---- Materializing (off the hot path) ----

  value(i: number): string {
    const s = this.vStart[i]!
    const e = this.vEnd[i]!
    if (!(this.flags[i]! & TF_VALUE_IN_BUF)) return this.input.slice(s, e)
    let out = ''
    for (let p = s; p < e; p += 8192) {
      out += String.fromCharCode.apply(null, this.tok.buf.subarray(p, Math.min(e, p + 8192)) as unknown as number[])
    }
    return out
  }

  /** Source text of a NUMBER / PERCENTAGE / DIMENSION's number. */
  numberText(i: number): string {
    return this.input.slice(this.start[i]!, this.aux[i]!)
  }

  // ---- Buffers ----

  private growTape(): void {
    const size = this.kind.length * 2
    const u8 = (a: Uint8Array) => {
      const g = new Uint8Array(size)
      g.set(a)
      return g
    }
    const i32 = (a: Int32Array) => {
      const g = new Int32Array(size)
      g.set(a)
      return g
    }
    this.kind = u8(this.kind)
    this.flags = u8(this.flags)
    this.start = i32(this.start)
    this.stop = i32(this.stop)
    this.vStart = i32(this.vStart)
    this.vEnd = i32(this.vEnd)
    this.aux = i32(this.aux)
  }

  private growStack(): void {
    const g = new Int32Array(this.stack.length * 2)
    g.set(this.stack)
    this.stack = g
  }

  /** Bytes held by the reusable buffers. */
  byteSize(): number {
    return this.kind.length * (2 + 5 * 4) + this.stack.byteLength + this.items.byteLength + this.tok.buf.byteLength
  }

  /**
   * Drops the input and, when the buffers exceed `limitBytes` together,
   * reallocates them at their initial sizes (docs/FINDINGS.md, "The memory budget";
   * policy 2).
   */
  releaseIfLarger(limitBytes: number): boolean {
    this.input = ''
    const large = this.byteSize() > limitBytes
    this.tok.releaseIfLarger(large ? 0 : limitBytes)
    this.n = this.itemCount = 0
    if (!large) return false
    const n = INITIAL_TOKENS
    this.kind = new Uint8Array(n)
    this.flags = new Uint8Array(n)
    this.start = new Int32Array(n)
    this.stop = new Int32Array(n)
    this.vStart = new Int32Array(n)
    this.vEnd = new Int32Array(n)
    this.aux = new Int32Array(n)
    this.stack = new Int32Array(16)
    this.items = new Int32Array(ITEM_STRIDE * 8)
    return true
  }
}
