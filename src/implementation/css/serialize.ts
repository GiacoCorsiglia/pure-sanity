// Canonical serialization of parsed CSS: component values from the parser's
// tape, written from the parsed form (decoded values), never by copying
// source text. Follows CSSOM's "serialize an identifier" / "serialize a
// string" (cssom-1 at 5823c7a) and css-syntax-3 §9's round-trip
// requirement: re-tokenizing the output gives the same component values,
// with runs of whitespace collapsed. Deviations, all for that requirement:
//
// - Code points >= U+0080 that are not non-ASCII ident code points (the
//   current css-syntax definition, which CSSOM hasn't caught up with) are
//   escaped in identifiers instead of written as is.
// - A <url-token> is written unquoted (`url(x)`), with escapes, so it
//   re-tokenizes as a <url-token>; CSSOM's `url("x")` would be a function.
// - A dimension unit that would read as an exponent (`1e3` for the number
//   1 with unit "e3") gets its "e" escaped.
// - Numbers are written as their source text, which the tokenizer has
//   validated to be [+-]?digits[.digits][e[+-]digits] (ASCII only), so it
//   keeps the value and the integer/number type exactly.
// - `/**/` is inserted between the token pairs in §9's table, and also
//   between a "<" delim and a "!" delim (else `<!` + `--x` would become a
//   <CDO-token>, a pair the table misses).
// - The identifier "--" is written `-\-` (`--` + a ">" delim is `-->`, a
//   <CDC-token>; another pair the table misses).
// - Spaces and backslashes in identifiers are hex-escaped (`\20 `, `\5c `),
//   not `\ ` and `\\`: Chromium trims whitespace off a custom property's
//   source text, which would leave a bare "\" at the end, and reads a
//   value ending in `\\` as ending in an escaped EOF (it appends U+FFFD).
// - Consecutive whitespace tokens (separated by a comment in the source)
//   are written as one space, as §9 allows.
// - Unclosed blocks and functions are closed.
//
// Output goes to a reused Uint16Array, decoded once per string.

import { TF_ID, TF_VALUE_IN_BUF, type CssParser } from './parser.ts'
import { CssTokenKind as K, isNonAsciiIdent } from './tokenizer.ts'

// ignoreBOM: by default TextDecoder drops a leading U+FEFF (an ident code point here).
const decoder = new TextDecoder('utf-16le', { ignoreBOM: true })

/** Output buffers above this many units (2 MiB) are dropped by `release`. */
const RETAIN_UNITS = 1 << 20

// Token-pair table (css-syntax-3 §9): what a token ends with ("first") and
// what the next one starts with ("second"), as bits.
const F_NONE = 0
const F_IDENT = 1 // ident, and unicode-range
const F_AT = 2
const F_HASH = 3
const F_DIM = 4
const F_DELIM_HASH = 5
const F_DELIM_MINUS = 6
const F_NUMBER = 7
const F_DELIM_AT = 8
const F_DELIM_DOT = 9
const F_DELIM_PLUS = 10
const F_DELIM_SLASH = 11
const F_DELIM_LT = 12
/** A whitespace token: the next one is collapsed into it. */
const F_SPACE = 13

const S_IDENT = 1 << 0
const S_FUNCTION = 1 << 1
const S_URL = 1 << 2
const S_BAD_URL = 1 << 3
const S_DELIM_MINUS = 1 << 4
const S_NUMBER = 1 << 5
const S_PERCENTAGE = 1 << 6
const S_DIMENSION = 1 << 7
const S_CDC = 1 << 8
const S_OPEN_PAREN = 1 << 9
const S_DELIM_STAR = 1 << 10
const S_DELIM_PERCENT = 1 << 11
const S_DELIM_BANG = 1 << 12

const WORDLIKE = S_IDENT | S_FUNCTION | S_URL | S_BAD_URL | S_DELIM_MINUS | S_NUMBER | S_PERCENTAGE | S_DIMENSION | S_CDC
const NUMERIC = S_NUMBER | S_PERCENTAGE | S_DIMENSION
/** Indexed by F_*: the S_* bits that need a comment after it. */
const NEEDS_COMMENT = new Uint16Array([
  0,
  WORDLIKE | S_OPEN_PAREN,
  WORDLIKE,
  WORDLIKE,
  WORDLIKE,
  WORDLIKE,
  WORDLIKE,
  (WORDLIKE & ~S_DELIM_MINUS) | S_DELIM_PERCENT,
  S_IDENT | S_FUNCTION | S_URL | S_BAD_URL | S_DELIM_MINUS | S_CDC,
  NUMERIC,
  NUMERIC,
  S_DELIM_STAR,
  S_DELIM_BANG,
  0,
])

function isDigit(c: number): boolean {
  return (c - 0x30) >>> 0 < 10
}

export class CssWriter {
  out = new Uint16Array(256)
  len = 0
  /** F_* of the last token written. */
  private prev = F_NONE
  private stack = new Int32Array(16)

  /** Starts a new output. */
  reset(): void {
    this.len = 0
    this.prev = F_NONE
  }

  /** The output so far as a string. Every piece is well-formed UTF-16 (values never hold lone surrogates). */
  string(): string {
    const len = this.len
    if (len === 0) return ''
    // TextDecoder has a fixed cost (~0.5 µs) that dominates short outputs.
    if (len <= 128) return String.fromCharCode.apply(null, this.out.subarray(0, len) as unknown as number[])
    return decoder.decode(this.out.subarray(0, len))
  }

  /** Drops an output buffer (or block stack) that grew large. */
  release(): void {
    if (this.out.length > RETAIN_UNITS) this.out = new Uint16Array(256)
    if (this.stack.length > 1024) this.stack = new Int32Array(16)
    this.len = 0
  }

  private reserve(n: number): Uint16Array {
    const need = this.len + n
    if (need <= this.out.length) return this.out
    let size = this.out.length * 2
    while (size < need) size *= 2
    const g = new Uint16Array(size)
    g.set(this.out.subarray(0, this.len))
    return (this.out = g)
  }

  unit(c: number): void {
    const out = this.reserve(1)
    out[this.len++] = c
  }

  /** Writes an ASCII string. */
  ascii(s: string): void {
    const out = this.reserve(s.length)
    for (let i = 0; i < s.length; i++) out[this.len++] = s.charCodeAt(i)
    this.prev = F_NONE
  }

  /** Writes a hex escape: "\" + lowercase hex + " ". */
  private hexEscape(c: number): void {
    this.unit(0x5c)
    const s = c.toString(16)
    for (let i = 0; i < s.length; i++) this.unit(s.charCodeAt(i))
    this.unit(0x20)
  }

  /** Writes the next token's leading comment when the pair needs one. */
  private before(second: number): void {
    if (NEEDS_COMMENT[this.prev]! & second) {
      const out = this.reserve(4)
      out[this.len++] = 0x2f
      out[this.len++] = 0x2a
      out[this.len++] = 0x2a
      out[this.len++] = 0x2f
    }
  }

  /**
   * "Serialize an identifier" for token i's value (with the deviations
   * above). `unit`: a dimension unit (escape a leading exponent-like "e").
   */
  identifier(p: CssParser, i: number, unit = false): void {
    const inBuf = (p.flags[i]! & TF_VALUE_IN_BUF) !== 0
    const s = p.input
    const buf = p.tok.buf
    const start = p.vStart[i]!
    const end = p.vEnd[i]!
    const first = inBuf ? buf[start]! : s.charCodeAt(start)
    if (end - start === 2 && first === 0x2d && (inBuf ? buf[start + 1]! : s.charCodeAt(start + 1)) === 0x2d) {
      // "--" then a ">" delim would read as a <CDC-token>.
      this.unit(0x2d)
      this.unit(0x5c)
      this.unit(0x2d)
      return
    }
    for (let q = start; q < end; q++) {
      const c = inBuf ? buf[q]! : s.charCodeAt(q)
      const o = q - start
      if (c >= 0x80) {
        if (c >= 0xd800 && c <= 0xdbff) {
          // A pair (values never hold lone surrogates): >= U+10000, an ident code point.
          this.unit(c)
          this.unit(inBuf ? buf[++q]! : s.charCodeAt(++q))
        } else if (isNonAsciiIdent(c)) this.unit(c)
        else {
          this.unit(0x5c)
          this.unit(c)
        }
      } else if (c <= 0x20 || c === 0x7f || c === 0x5c) this.hexEscape(c)
      else if (isDigit(c)) {
        if (o === 0 || (o === 1 && first === 0x2d)) this.hexEscape(c)
        else this.unit(c)
      } else if (c === 0x2d) {
        if (end - start === 1) {
          this.unit(0x5c)
          this.unit(c)
        } else this.unit(c)
      } else if (((c | 0x20) - 0x61) >>> 0 < 26 || c === 0x5f) {
        if (unit && o === 0 && (c | 0x20) === 0x65 && exponentAfter(p, i, q + 1)) this.hexEscape(c)
        else this.unit(c)
      } else {
        this.unit(0x5c)
        this.unit(c)
      }
    }
  }

  /** Name serialization for an "unrestricted" hash: ident code points as is, the rest escaped. */
  private name(p: CssParser, i: number): void {
    const inBuf = (p.flags[i]! & TF_VALUE_IN_BUF) !== 0
    for (let q = p.vStart[i]!, end = p.vEnd[i]!; q < end; q++) {
      const c = inBuf ? p.tok.buf[q]! : p.input.charCodeAt(q)
      if (c >= 0x80) {
        if (c >= 0xd800 && c <= 0xdbff) {
          this.unit(c)
          this.unit(inBuf ? p.tok.buf[++q]! : p.input.charCodeAt(++q))
        } else if (isNonAsciiIdent(c)) this.unit(c)
        else {
          this.unit(0x5c)
          this.unit(c)
        }
      } else if (c <= 0x20 || c === 0x7f || c === 0x5c) this.hexEscape(c)
      else if (((c | 0x20) - 0x61) >>> 0 < 26 || isDigit(c) || c === 0x2d || c === 0x5f) this.unit(c)
      else {
        this.unit(0x5c)
        this.unit(c)
      }
    }
  }

  /** "Serialize a string" for token i's value, quoted with ". */
  private string_(p: CssParser, i: number): void {
    const inBuf = (p.flags[i]! & TF_VALUE_IN_BUF) !== 0
    this.unit(0x22)
    for (let q = p.vStart[i]!, end = p.vEnd[i]!; q < end; q++) {
      const c = inBuf ? p.tok.buf[q]! : p.input.charCodeAt(q)
      if (c <= 0x1f || c === 0x7f) this.hexEscape(c)
      else if (c === 0x22 || c === 0x5c) {
        this.unit(0x5c)
        this.unit(c)
      } else this.unit(c)
    }
    this.unit(0x22)
  }

  /** An unquoted <url-token> for token i's value. */
  private url(p: CssParser, i: number): void {
    const inBuf = (p.flags[i]! & TF_VALUE_IN_BUF) !== 0
    this.ascii('url(')
    for (let q = p.vStart[i]!, end = p.vEnd[i]!; q < end; q++) {
      const c = inBuf ? p.tok.buf[q]! : p.input.charCodeAt(q)
      if (c <= 0x20 || c === 0x7f) this.hexEscape(c)
      else if (c === 0x22 || c === 0x27 || c === 0x28 || c === 0x29 || c === 0x5c) {
        this.unit(0x5c)
        this.unit(c)
      } else this.unit(c)
    }
    this.unit(0x29)
  }

  /** Copies a number's source text (validated ASCII). */
  private number(p: CssParser, i: number): void {
    const s = p.input
    for (let q = p.start[i]!, end = p.aux[i]!; q < end; q++) this.unit(s.charCodeAt(q))
  }

  /**
   * Writes the component values in tape range [from, to) (whole component
   * values, as the parser records them), closing unclosed blocks.
   */
  values(p: CssParser, from: number, to: number): void {
    let depth = 0
    for (let i = from; i < to; i++) {
      const k = p.kind[i]!
      switch (k) {
        case K.WHITESPACE:
          // Two in a row only when a comment separated them: collapsed.
          if (this.prev !== F_SPACE) this.unit(0x20)
          this.prev = F_SPACE
          break
        case K.IDENT:
          this.before(S_IDENT)
          this.identifier(p, i)
          this.prev = F_IDENT
          break
        case K.FUNCTION:
          this.before(S_FUNCTION)
          this.identifier(p, i)
          this.unit(0x28)
          this.prev = F_NONE
          break
        case K.AT_KEYWORD:
          this.unit(0x40)
          this.identifier(p, i)
          this.prev = F_AT
          break
        case K.HASH:
          this.unit(0x23)
          if (p.flags[i]! & TF_ID) this.identifier(p, i)
          else this.name(p, i)
          this.prev = F_HASH
          break
        case K.STRING:
          this.string_(p, i)
          this.prev = F_NONE
          break
        case K.BAD_STRING:
          // Re-tokenizes as a <bad-string-token> (an unescaped newline ends it).
          this.unit(0x22)
          this.unit(0x0a)
          this.prev = F_NONE
          break
        case K.URL:
          this.before(S_URL)
          this.url(p, i)
          this.prev = F_NONE
          break
        case K.BAD_URL:
          this.before(S_BAD_URL)
          this.ascii('url(()')
          break
        case K.DELIM: {
          const c = p.aux[i]!
          this.before(c === 0x2d ? S_DELIM_MINUS : c === 0x2a ? S_DELIM_STAR : c === 0x25 ? S_DELIM_PERCENT : c === 0x21 ? S_DELIM_BANG : 0)
          if (c === 0x5c) {
            // Only ever followed by a newline in the source.
            this.unit(0x5c)
            this.unit(0x0a)
          } else this.unit(c)
          this.prev =
            c === 0x23 ? F_DELIM_HASH
            : c === 0x2d ? F_DELIM_MINUS
            : c === 0x40 ? F_DELIM_AT
            : c === 0x2e ? F_DELIM_DOT
            : c === 0x2b ? F_DELIM_PLUS
            : c === 0x2f ? F_DELIM_SLASH
            : c === 0x3c ? F_DELIM_LT
            : F_NONE
          break
        }
        case K.NUMBER:
          this.before(S_NUMBER)
          this.number(p, i)
          this.prev = F_NUMBER
          break
        case K.PERCENTAGE:
          this.before(S_PERCENTAGE)
          this.number(p, i)
          this.unit(0x25)
          this.prev = F_NONE
          break
        case K.DIMENSION:
          this.before(S_DIMENSION)
          this.number(p, i)
          this.identifier(p, i, true)
          this.prev = F_DIM
          break
        case K.UNICODE_RANGE:
          this.before(S_IDENT)
          this.ascii(`U+${p.vStart[i]!.toString(16)}-${p.vEnd[i]!.toString(16)}`)
          this.prev = F_IDENT
          break
        case K.CDO:
          this.ascii('<!--')
          break
        case K.CDC:
          this.before(S_CDC)
          this.ascii('-->')
          break
        case K.COLON:
          this.ascii(':')
          break
        case K.SEMICOLON:
          this.ascii(';')
          break
        case K.COMMA:
          this.ascii(',')
          break
        case K.OPEN_PAREN:
        case K.OPEN_SQUARE:
        case K.OPEN_CURLY:
          this.before(k === K.OPEN_PAREN ? S_OPEN_PAREN : 0)
          this.unit(k === K.OPEN_PAREN ? 0x28 : k === K.OPEN_SQUARE ? 0x5b : 0x7b)
          this.prev = F_NONE
          break
        case K.CLOSE_PAREN:
          this.ascii(')')
          break
        case K.CLOSE_SQUARE:
          this.ascii(']')
          break
        case K.CLOSE_CURLY:
          this.ascii('}')
          break
      }
      // Track unclosed blocks (they run past `to`) to close them at the end.
      if ((k === K.FUNCTION || k === K.OPEN_PAREN || k === K.OPEN_SQUARE || k === K.OPEN_CURLY) && p.aux[i]! < 0) {
        if (depth === this.stack.length) {
          const g = new Int32Array(depth * 2)
          g.set(this.stack)
          this.stack = g
        }
        this.stack[depth++] = k
      }
    }
    while (depth > 0) {
      const k = this.stack[--depth]!
      this.unit(k === K.OPEN_SQUARE ? 0x5d : k === K.OPEN_CURLY ? 0x7d : 0x29)
      this.prev = F_NONE
    }
  }
}

/** Whether a dimension unit's units from `q` on would make "e" + them an exponent: [+-]?digit. */
function exponentAfter(p: CssParser, i: number, q: number): boolean {
  const inBuf = (p.flags[i]! & TF_VALUE_IN_BUF) !== 0
  const end = p.vEnd[i]!
  const at = (r: number) => (r < end ? (inBuf ? p.tok.buf[r]! : p.input.charCodeAt(r)) : -1)
  let c = at(q)
  if (c === 0x2b || c === 0x2d) c = at(q + 1)
  return isDigit(c)
}
