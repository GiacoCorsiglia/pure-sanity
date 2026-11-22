// The CSS parser (CSS Syntax 3 §5, at the revision docs/SPEC.md pins): the
// entry points a `style` value and the parser interface need, building
// component values into one flat, preorder array (`Values`) instead of
// objects. Blocks and functions are entries whose `close` is the index past
// their last descendant, so a top-level walk is `i = v.close(i)`. Iterative:
// deep nesting costs no stack.

import {
  AT_KEYWORD, CLOSE_CURLY, COLON, DIMENSION, EOF, FUNCTION, HASH, IDENT, mirror, OPEN_CURLY, OPEN_PAREN, OPEN_SQUARE,
  SEMICOLON, Tokenizer, UNICODE_RANGE, WHITESPACE, DELIM, STRING, URL, BAD_URL, BAD_STRING, NUMBER, PERCENTAGE,
} from './tokenizer.ts'

/** Slots per value. */
const STRIDE = 8
// Slots: 0 type | flags << 8; 1 start; 2 end (source range); 3, 4 value range; 5 value string index (-1: the range);
// 6 close (blocks, functions) or unit string index (dimensions) or range start (unicode-range); 7 range end (unicode-range).

export const V_INTEGER = 1
export const V_HASH_ID = 2
/** A string or URL closed by the end of input. */
export const V_EOF = 4

/** Component values, flat. */
export class Values {
  data = new Int32Array(64 * STRIDE)
  nums = new Float64Array(64)
  strs: string[] = []
  count = 0
  input = ''

  /** `presize`: room for the whole input's values up front (else they grow as needed). */
  reset(input: string, presize = true): void {
    this.input = input
    this.count = 0
    this.strs.length = 0
    // About one value per 3 code units; kept up to 16k values (640 KB) between calls.
    const want = presize ? Math.min(Math.max(64, (input.length / 3) | 0), 1 << 20) : 64
    if (this.nums.length > 16384 && want <= 16384) {
      this.data = new Int32Array(64 * STRIDE)
      this.nums = new Float64Array(64)
    }
    if (want > this.nums.length) {
      this.data = new Int32Array(want * STRIDE)
      this.nums = new Float64Array(want)
    }
  }

  type(i: number): number {
    return this.data[i * STRIDE]! & 0xff
  }

  flags(i: number): number {
    return this.data[i * STRIDE]! >> 8
  }

  start(i: number): number {
    return this.data[i * STRIDE + 1]!
  }

  end(i: number): number {
    return this.data[i * STRIDE + 2]!
  }

  /** The index past `i` and its descendants. */
  close(i: number): number {
    const t = this.type(i)
    return t === FUNCTION || t === OPEN_CURLY || t === OPEN_SQUARE || t === OPEN_PAREN ? this.data[i * STRIDE + 6]! : i + 1
  }

  /** The value of an ident, function, at-keyword, hash, string or URL; a numeric token's representation. */
  value(i: number): string {
    const o = i * STRIDE
    const k = this.data[o + 5]!
    return k >= 0 ? this.strs[k]! : this.input.slice(this.data[o + 3]!, this.data[o + 4]!)
  }

  /** value(i) without building it: the string it is in, and its range there. */
  valueSrc(i: number): string {
    const k = this.data[i * STRIDE + 5]!
    return k >= 0 ? this.strs[k]! : this.input
  }

  valueFrom(i: number): number {
    const o = i * STRIDE
    return this.data[o + 5]! >= 0 ? 0 : this.data[o + 3]!
  }

  valueTo(i: number): number {
    const o = i * STRIDE
    const k = this.data[o + 5]!
    return k >= 0 ? this.strs[k]!.length : this.data[o + 4]!
  }

  /** unit(i) without building it, as valueSrc. */
  unitSrc(i: number): string {
    const k = this.data[i * STRIDE + 6]!
    return k >= 0 ? this.strs[k]! : this.input
  }

  unitFrom(i: number): number {
    const o = i * STRIDE
    return this.data[o + 6]! >= 0 ? 0 : this.data[o + 4]!
  }

  unitTo(i: number): number {
    const o = i * STRIDE
    const k = this.data[o + 6]!
    return k >= 0 ? this.strs[k]!.length : this.data[o + 2]!
  }

  /** The length of `value(i)` (escapes decoded). */
  valueLength(i: number): number {
    const o = i * STRIDE
    const k = this.data[o + 5]!
    return k >= 0 ? this.strs[k]!.length : this.data[o + 4]! - this.data[o + 3]!
  }

  /** An ident whose value starts with "--" (a custom property name). */
  isCustomName(i: number): boolean {
    const o = i * STRIDE
    const k = this.data[o + 5]!
    return k >= 0 ? this.strs[k]!.startsWith('--') : this.input.startsWith('--', this.data[o + 3]!)
  }

  /** A delim's code point. */
  delim(i: number): number {
    return this.input.codePointAt(this.data[i * STRIDE + 1]!)!
  }

  rangeStart(i: number): number {
    return this.data[i * STRIDE + 6]!
  }

  rangeEnd(i: number): number {
    return this.data[i * STRIDE + 7]!
  }

  private grow(): void {
    const d = new Int32Array(this.data.length * 2)
    d.set(this.data)
    this.data = d
    const n = new Float64Array(this.nums.length * 2)
    n.set(this.nums)
    this.nums = n
  }

  /** Appends the tokenizer's current token. */
  push(tok: Tokenizer): number {
    const i = this.count++
    if ((i + 1) * STRIDE > this.data.length) this.grow()
    const d = this.data
    const o = i * STRIDE
    const t = tok.type
    let flags = 0
    d[o + 1] = tok.start
    d[o + 2] = tok.end
    d[o + 3] = tok.vs
    d[o + 4] = tok.ve
    d[o + 5] = -1
    d[o + 6] = -1
    switch (t) {
      case IDENT:
      case FUNCTION:
      case AT_KEYWORD:
      case HASH:
      case STRING:
      case URL:
        if (tok.decoded !== null) d[o + 5] = this.strs.push(tok.decoded) - 1
        if (t === HASH && tok.hashId) flags |= V_HASH_ID
        if ((t === STRING || t === URL) && tok.eof) flags |= V_EOF
        break
      case NUMBER:
      case PERCENTAGE:
      case DIMENSION:
        this.nums[i] = tok.num
        if (tok.integer) flags |= V_INTEGER
        if (t === DIMENSION && tok.unitDecoded !== null) d[o + 6] = this.strs.push(tok.unitDecoded) - 1
        break
      case UNICODE_RANGE:
        d[o + 6] = tok.rangeStart
        d[o + 7] = tok.rangeEnd
        break
    }
    d[o] = t | (flags << 8)
    return i
  }

  /** Closes block or function `i`: `close` is the index past it, `end` the source end of its closing token (or of the input). */
  setClose(i: number, close: number, end: number): void {
    this.data[i * STRIDE + 6] = close
    this.data[i * STRIDE + 2] = end
  }

  /** Drops the values from `n` on. */
  truncate(n: number): void {
    this.count = n
  }

  /** Drops the input, the strings, and arrays past 16k values. */
  release(): void {
    this.input = ''
    this.count = 0
    if (this.strs.length > 0) this.strs.length = 0
    if (this.nums.length > 16384) {
      this.data = new Int32Array(64 * STRIDE)
      this.nums = new Float64Array(64)
    }
  }
}

// ---- Results of "parse a list of declarations" ----

export const DECLARATION = 1
export const AT_RULE = 2
/** Where a declaration was consumed and nothing was returned (the parser interface writes it). */
export const INVALID = 3

/**
 * The items of a list of declarations: declarations (name, value as a
 * top-level range of `values`, !important, the value's source range), and
 * at-rules (name, prelude range, the {} block's index or -1), which the
 * spec's algorithm discards and the `style` filter drops. A name is the
 * value of the ident or at-keyword at index `nameAt`, just before `from`.
 */
export class Items {
  /** Eight slots per item: kind, name, from, to, important, an at-rule's {} block (or -1), source start and end. */
  data = new Int32Array(16 * 8)
  count = 0

  reset(): void {
    this.count = 0
  }

  /** Drops arrays past 4096 items. */
  release(): void {
    this.count = 0
    if (this.data.length > 4096 * 8) this.data = new Int32Array(16 * 8)
  }

  add(kind: number, nameAt: number, from: number, to: number, important: boolean, block: number, srcStart: number, srcEnd: number): void {
    const o = this.count++ * 8
    if (o + 8 > this.data.length) {
      const d = new Int32Array(this.data.length * 2)
      d.set(this.data)
      this.data = d
    }
    const d = this.data
    d[o] = kind
    d[o + 1] = nameAt
    d[o + 2] = from
    d[o + 3] = to
    d[o + 4] = important ? 1 : 0
    d[o + 5] = block
    d[o + 6] = srcStart
    d[o + 7] = srcEnd
  }

  kind(k: number): number {
    return this.data[k * 8]!
  }

  nameAt(k: number): number {
    return this.data[k * 8 + 1]!
  }

  /** Declarations: the value; at-rules: the prelude. */
  from(k: number): number {
    return this.data[k * 8 + 2]!
  }

  to(k: number): number {
    return this.data[k * 8 + 3]!
  }

  important(k: number): boolean {
    return this.data[k * 8 + 4] === 1
  }

  /** The source range of a declaration's value (for custom properties' original text). */
  srcStart(k: number): number {
    return this.data[k * 8 + 6]!
  }

  srcEnd(k: number): number {
    return this.data[k * 8 + 7]!
  }
}

/** Syntax errors of the single-item entry points. */
export const ERR_EMPTY = -1
export const ERR_INVALID = -2
export const ERR_EXTRA = -3

const ASCII_IMPORTANT = /^important$/i

/** A stack of ints, kept between parses (dropped past 4096 entries). */
class IntStack {
  a = new Int32Array(64)
  n = 0

  push(x: number): void {
    if (this.n === this.a.length) {
      const g = new Int32Array(this.n * 2)
      g.set(this.a)
      this.a = g
    }
    this.a[this.n++] = x
  }

  pop(): number {
    return this.a[--this.n]!
  }

  top(): number {
    return this.a[this.n - 1]!
  }

  release(): void {
    this.n = 0
    if (this.a.length > 4096) this.a = new Int32Array(64)
  }
}

export class Parser {
  tok = new Tokenizer()
  readonly values = new Values()
  readonly items = new Items()
  private readonly stack = new IntStack()
  // From consumeList(): the last three top-level non-whitespace values, their count, and the {}-blocks among them.
  private nw0 = -1
  private nw1 = -1
  private nw2 = -1
  private nwCount = 0
  private curlyCount = 0
  private readonly inner = new Tokenizer()

  private begin(input: string, unicodeRanges = false, presize = true): void {
    this.tok.reset(input, unicodeRanges)
    this.values.reset(this.tok.input, presize)
    this.items.reset()
    this.tok.next()
  }

  /** Discards whitespace; returns the next token's type. */
  private discardWhitespace(): number {
    while (this.tok.type === WHITESPACE) this.tok.next()
    return this.tok.type
  }

  /**
   * Consume a list of component values, appending them to `values`: until
   * the end, or a top-level ";" (not consumed) when `semicolon`. Not nested:
   * an unmatched "}" is appended as a token. Tracks, at the top level, the
   * last three non-whitespace values (`nw0` the last), how many there are,
   * and how many are {}-blocks.
   */
  private consumeList(semicolon: boolean): void {
    const tok = this.tok
    const v = this.values
    const stack = this.stack
    stack.n = 0
    let closer = -1
    let nw0 = -1, nw1 = -1, nw2 = -1, nw = 0, curly = 0
    for (let t = tok.type; t !== EOF; t = tok.next()) {
      if (closer < 0) {
        if (semicolon && t === SEMICOLON) break
      } else if (t === closer) {
        v.setClose(stack.pop(), v.count, tok.end)
        closer = stack.n > 0 ? mirror(v.type(stack.top())) : -1
        continue
      }
      const i = v.push(tok)
      if (closer < 0 && t !== WHITESPACE) {
        nw2 = nw1
        nw1 = nw0
        nw0 = i
        nw++
        if (t === OPEN_CURLY) curly++
      }
      if (t === FUNCTION || t === OPEN_CURLY || t === OPEN_SQUARE || t === OPEN_PAREN) {
        stack.push(i)
        closer = mirror(t)
      }
    }
    while (stack.n > 0) v.setClose(stack.pop(), v.count, tok.end)
    this.nw0 = nw0
    this.nw1 = nw1
    this.nw2 = nw2
    this.nwCount = nw
    this.curlyCount = curly
  }

  /** Consume a component value (one, with its descendants); returns its index. */
  private consumeComponent(): number {
    const tok = this.tok
    const v = this.values
    const first = v.push(tok)
    const t0 = tok.type
    tok.next()
    if (t0 !== FUNCTION && t0 !== OPEN_CURLY && t0 !== OPEN_SQUARE && t0 !== OPEN_PAREN) return first
    const stack = this.stack
    stack.n = 0
    stack.push(first)
    for (let t = tok.type; ; t = tok.next()) {
      if (t === EOF) break
      if (t === mirror(v.type(stack.top()))) {
        v.setClose(stack.pop(), v.count, tok.end)
        if (stack.n === 0) {
          tok.next()
          return first
        }
        continue
      }
      const i = v.push(tok)
      if (t === FUNCTION || t === OPEN_CURLY || t === OPEN_SQUARE || t === OPEN_PAREN) stack.push(i)
    }
    while (stack.n > 0) v.setClose(stack.pop(), v.count, tok.end)
    return first
  }

  /** Consume the remnants of a bad declaration (not nested). */
  private badDeclaration(): void {
    const tok = this.tok
    const mark = this.values.count
    for (;;) {
      const t = tok.type
      if (t === EOF) break
      if (t === SEMICOLON) {
        tok.next()
        break
      }
      if (t === CLOSE_CURLY) tok.next()
      else this.consumeComponent()
    }
    this.values.truncate(mark)
  }

  /**
   * Consume a declaration (not nested), at an ident or not. Adds it to
   * `items`, or an INVALID item when nothing is returned; true when a
   * declaration was added.
   */
  private consumeDeclaration(): boolean {
    const tok = this.tok
    const v = this.values
    const mark = v.count
    if (tok.type !== IDENT) {
      this.badDeclaration()
      this.items.add(INVALID, -1, mark, mark, false, -1, 0, 0)
      return false
    }
    const nameAt = v.push(tok)
    tok.next()
    if (this.discardWhitespace() !== COLON) {
      v.truncate(mark)
      this.badDeclaration()
      this.items.add(INVALID, -1, mark, mark, false, -1, 0, 0)
      return false
    }
    tok.next()
    this.discardWhitespace()
    const from = v.count
    this.consumeList(true)
    // !important: the last two non-whitespace values.
    let important = false
    let last = this.nw0
    let nw = this.nwCount
    const bang = this.nw1
    if (bang >= 0 && v.type(bang) === DELIM && v.delim(bang) === 0x21 && v.type(last) === IDENT && ASCII_IMPORTANT.test(v.value(last))) {
      important = true
      last = this.nw2
      nw -= 2
    }
    // Trailing whitespace goes: the value ends after its last non-whitespace value.
    const to = last >= 0 ? v.close(last) : from
    v.truncate(to)
    const srcStart = last >= 0 ? v.start(from) : tok.start
    const srcEnd = last >= 0 ? v.end(last) : srcStart
    const custom = v.isCustomName(nameAt)
    if (!custom) {
      // A top-level {}-block must be the whole value.
      if (this.curlyCount > 0 && nw > 1) {
        v.truncate(mark)
        this.items.add(INVALID, -1, mark, mark, false, -1, 0, 0)
        return false
      }
      if (v.valueLength(nameAt) === 13 && /^unicode-range$/i.test(v.value(nameAt))) {
        v.truncate(from)
        this.unicodeRangeValue(srcStart, srcEnd)
      }
    }
    this.items.add(DECLARATION, nameAt, from, v.count, important, -1, srcStart, srcEnd)
    return true
  }

  /** Replaces the value just truncated at `values.count` with the unicode-range tokenization of the source range. */
  private unicodeRangeValue(start: number, end: number): void {
    const outer = this.tok
    const v = this.values
    const t = this.inner
    t.reset(outer.input.slice(start, end), true)
    // Ranges are relative to the slice; the values keep the outer input, so shift them.
    const base = v.count
    this.tok = t
    t.next()
    try {
      this.consumeList(false)
    } finally {
      this.tok = outer
    }
    for (let i = base; i < v.count; i++) {
      const o = i * STRIDE
      for (let k = 1; k <= 4; k++) v.data[o + k]! += start
    }
  }

  /** Consume an at-rule (not nested): name, prelude, and a {} block as component values. */
  private consumeAtRule(): void {
    const tok = this.tok
    const v = this.values
    const nameAt = v.push(tok)
    tok.next()
    const from = v.count
    let block = -1
    for (;;) {
      const t = tok.type
      if (t === EOF) break
      if (t === SEMICOLON) {
        tok.next()
        break
      }
      if (t === OPEN_CURLY) {
        block = this.consumeComponent()
        break
      }
      if (t === CLOSE_CURLY) {
        v.push(tok)
        tok.next()
      } else this.consumeComponent()
    }
    const to = block >= 0 ? block : v.count
    this.items.add(AT_RULE, nameAt, from, to, false, block, 0, 0)
  }

  // ---- Entry points ----

  /** Parse a list of component values: the values are `values[0, count)`. */
  parseComponentValueList(input: string): void {
    this.begin(input)
    this.consumeList(false)
  }

  /** Parse a component value: its index (0), or an ERR_* code. */
  parseComponentValue(input: string): number {
    this.begin(input)
    this.discardWhitespace()
    if (this.tok.type === EOF) return ERR_EMPTY
    const i = this.consumeComponent()
    this.discardWhitespace()
    return this.tok.type === EOF ? i : ERR_EXTRA
  }

  /**
   * Parse a list of declarations, into `items`. With `each`, one item at a
   * time: `values` and `items` hold only the current item (item 0), and
   * `each` is called for it, so memory stays that of the largest item.
   */
  parseDeclarationList(input: string, each?: () => void): void {
    this.begin(input, false, each === undefined)
    const tok = this.tok
    for (;;) {
      this.discardWhitespace()
      const t = tok.type
      if (t === EOF) return
      if (t === SEMICOLON) {
        tok.next()
        continue
      }
      if (each !== undefined) {
        this.values.truncate(0)
        this.items.reset()
      }
      if (t === AT_KEYWORD) this.consumeAtRule()
      else this.consumeDeclaration()
      if (each !== undefined) each()
    }
  }

  /** Drops the input and what the last parse grew past the kept sizes. */
  release(): void {
    this.tok.reset('')
    this.inner.reset('')
    this.values.release()
    this.items.release()
    this.stack.release()
  }

  /** Parse a declaration: 0 (the declaration is item 0), or an ERR_* code. */
  parseDeclaration(input: string): number {
    this.begin(input)
    this.discardWhitespace()
    if (this.tok.type === EOF) return ERR_EMPTY
    if (!this.consumeDeclaration()) return ERR_INVALID
    this.discardWhitespace()
    return this.tok.type === EOF ? 0 : ERR_INVALID
  }
}

export { BAD_STRING, BAD_URL, NUMBER, PERCENTAGE, STRING, URL }
