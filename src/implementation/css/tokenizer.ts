// CSS Syntax Level 3 tokenizer (§4, w3c/csswg-drafts css-syntax-3 at
// 7b4c69e, 2026-10-16), with input preprocessing (§3.3: CR, FF and CRLF ->
// LF; U+0000 and surrogates -> U+FFFD) folded into scanning. Pull-based and
// allocation-free in steady state, like the HTML tokenizer: each next()
// returns a CssTokenKind and leaves the token's data in fields.
//
// The input is a range [start, end) of a UTF-16 string, so a caller can
// pass an attribute value in place. Token values (names, string and URL
// contents, units) are (start, end) ranges into `input`, or into `buf` when
// they are not a verbatim slice (escapes decoded, U+0000 or a lone
// surrogate replaced). Unlike the HTML tokenizer, `buf` only grows during
// one input: every token's value stays valid until the next reset(), which
// the parser relies on (it keeps the whole token stream).
//
// Preprocessing without a copy: CR, FF and LF are all "newline" and
// whitespace here, CRLF is consumed as one unit wherever one code point is
// consumed (escape terminators, escaped newlines in strings), U+0000 and
// lone surrogates count as U+FFFD (an ident code point) and are written to
// `buf` as such, and surrogate pairs are one code point >= U+10000 (also an
// ident code point). Comments are skipped; parse errors are not reported.

export const CssTokenKind = {
  EOF: 0,
  WHITESPACE: 1,
  IDENT: 2,
  FUNCTION: 3,
  AT_KEYWORD: 4,
  HASH: 5,
  STRING: 6,
  BAD_STRING: 7,
  URL: 8,
  BAD_URL: 9,
  DELIM: 10,
  NUMBER: 11,
  PERCENTAGE: 12,
  DIMENSION: 13,
  /** Only with `unicodeRanges` (the unicode-range descriptor). */
  UNICODE_RANGE: 14,
  CDO: 15,
  CDC: 16,
  COLON: 17,
  SEMICOLON: 18,
  COMMA: 19,
  OPEN_SQUARE: 20,
  CLOSE_SQUARE: 21,
  OPEN_PAREN: 22,
  CLOSE_PAREN: 23,
  OPEN_CURLY: 24,
  CLOSE_CURLY: 25,
} as const
export type CssTokenKind = (typeof CssTokenKind)[keyof typeof CssTokenKind]

const EOF = 0
const WHITESPACE = 1
const IDENT = 2
const FUNCTION = 3
const AT_KEYWORD = 4
const HASH = 5
const STRING = 6
const BAD_STRING = 7
const URL_TOKEN = 8
const BAD_URL = 9
const DELIM = 10
const NUMBER = 11
const PERCENTAGE = 12
const DIMENSION = 13
const UNICODE_RANGE = 14
const CDO = 15
const CDC = 16
const COLON = 17
const SEMICOLON = 18
const COMMA = 19
const OPEN_SQUARE = 20
const CLOSE_SQUARE = 21
const OPEN_PAREN = 22
const CLOSE_PAREN = 23
const OPEN_CURLY = 24
const CLOSE_CURLY = 25

const INITIAL_BUF = 256

/** U+0000..U+0008, U+000B, U+000E..U+001F, U+007F. */
export function isNonPrintable(c: number): boolean {
  return c <= 0x08 || c === 0x0b || (c >= 0x0e && c <= 0x1f) || c === 0x7f
}

export function isHexDigit(c: number): boolean {
  return (c - 0x30) >>> 0 < 10 || ((c | 0x20) - 0x61) >>> 0 < 6
}

function hexValue(c: number): number {
  return c <= 0x39 ? c - 0x30 : (c | 0x20) - 0x57
}

function isDigit(c: number): boolean {
  return (c - 0x30) >>> 0 < 10
}

/** Newline after preprocessing: LF, and CR and FF, which preprocessing turns into LF. */
function isNewline(c: number): boolean {
  return c === 0x0a || c === 0x0d || c === 0x0c
}

function isWs(c: number): boolean {
  return c === 0x20 || c === 0x0a || c === 0x09 || c === 0x0d || c === 0x0c
}

/** A non-ASCII ident code point (§4.2), for a code point >= U+0080. */
export function isNonAsciiIdent(c: number): boolean {
  if (c < 0x37e) return c === 0xb7 || (c >= 0xc0 && c !== 0xd7 && c !== 0xf7)
  if (c < 0x2000) return c !== 0x37e
  if (c < 0x2070) return c === 0x200c || c === 0x200d || c === 0x203f || c === 0x2040
  if (c <= 0x218f) return true
  if (c < 0x2c00) return false
  if (c <= 0x2fef) return true
  if (c < 0x3001) return false
  if (c <= 0xd7ff) return true
  if (c < 0xf900) return false
  if (c <= 0xfdcf) return true
  if (c < 0xfdf0) return false
  return c <= 0xfffd || c >= 0x10000
}

/**
 * Ident-start code point, for one UTF-16 unit (-1 = EOF). U+0000 and
 * surrogates count as ident-start: preprocessing makes U+0000 and lone
 * surrogates U+FFFD, and a pair is a code point >= U+10000.
 */
function isIdentStartUnit(c: number): boolean {
  if (c < 0x80) return ((c | 0x20) - 0x61) >>> 0 < 26 || c === 0x5f || c === 0
  return (c >= 0xd800 && c <= 0xdfff) || isNonAsciiIdent(c)
}

function isIdentUnit(c: number): boolean {
  if (c < 0x80) return ((c | 0x20) - 0x61) >>> 0 < 26 || (c - 0x30) >>> 0 < 10 || c === 0x2d || c === 0x5f || c === 0
  return (c >= 0xd800 && c <= 0xdfff) || isNonAsciiIdent(c)
}

export class CssTokenizer {
  input = ''
  /** Input position of the next unit to consume. */
  pos = 0
  /** End of the input range. */
  end = 0
  /** Whether "consume a token" may produce <unicode-range-token>s. */
  unicodeRanges = false

  /** Side buffer for values that are not verbatim input slices; grows until reset(). */
  buf = new Uint16Array(INITIAL_BUF)
  bufLen = 0

  /** Source range of the last token (comments before it excluded). */
  start = 0
  stop = 0
  /**
   * Value of IDENT, FUNCTION (name), AT_KEYWORD, HASH, STRING, BAD_STRING
   * (what was read), URL, DIMENSION (unit). Range of `input`, or of `buf`
   * when `valueInBuf`.
   */
  valueStart = 0
  valueEnd = 0
  valueInBuf = false
  /** NUMBER, PERCENTAGE, DIMENSION: the number is the source range [start, numberEnd) (ASCII, sign included). */
  numberEnd = 0
  /** NUMBER, DIMENSION: type flag "integer" (else "number"). */
  isInteger = false
  /** HASH: type flag "id" (else "unrestricted"). */
  isId = false
  /** DELIM: the code point. */
  delim = 0
  /** UNICODE_RANGE: inclusive bounds. */
  rangeStart = 0
  rangeEnd = 0

  reset(input: string, start = 0, end = input.length, unicodeRanges = false): void {
    this.input = input
    this.pos = start
    this.end = end
    this.unicodeRanges = unicodeRanges
    this.bufLen = 0
  }

  /** Drops the input and, when larger than `limitBytes`, the side buffer. */
  releaseIfLarger(limitBytes: number): boolean {
    this.input = ''
    this.pos = this.end = this.bufLen = 0
    if (this.buf.byteLength <= limitBytes) return false
    this.buf = new Uint16Array(INITIAL_BUF)
    return true
  }

  /** The unit at `p`, or -1 at the end of the range. */
  private at(p: number): number {
    return p < this.end ? this.input.charCodeAt(p) : -1
  }

  /** "Consume a token" (§4.3.1). */
  next(): CssTokenKind {
    const s = this.input
    const end = this.end
    let p = this.pos
    // Consume comments.
    while (p + 1 < end && s.charCodeAt(p) === 0x2f && s.charCodeAt(p + 1) === 0x2a) {
      const close = s.indexOf('*/', p + 2)
      p = close < 0 || close + 2 > end ? end : close + 2
    }
    this.start = p
    if (p >= end) {
      this.pos = this.stop = end
      return EOF
    }
    const c = s.charCodeAt(p)
    let kind: CssTokenKind
    switch (c) {
      case 0x09:
      case 0x0a:
      case 0x0c:
      case 0x0d:
      case 0x20:
        p++
        while (p < end && isWs(s.charCodeAt(p))) p++
        this.pos = p
        kind = WHITESPACE
        break
      case 0x22: // "
      case 0x27: // '
        kind = this.string(p + 1, c)
        break
      case 0x23: // #
        if (isIdentUnit(this.at(p + 1)) || this.validEscape(p + 1)) {
          this.isId = this.startsIdent(p + 1)
          this.pos = this.identSequence(p + 1)
          kind = HASH
        } else kind = this.delimAt(p, c)
        break
      case 0x28:
        this.pos = p + 1
        kind = OPEN_PAREN
        break
      case 0x29:
        this.pos = p + 1
        kind = CLOSE_PAREN
        break
      case 0x2b: // +
        kind = this.startsNumber(p) ? this.numeric(p) : this.delimAt(p, c)
        break
      case 0x2c:
        this.pos = p + 1
        kind = COMMA
        break
      case 0x2d: // -
        if (this.startsNumber(p)) kind = this.numeric(p)
        else if (this.at(p + 1) === 0x2d && this.at(p + 2) === 0x3e) {
          this.pos = p + 3
          kind = CDC
        } else if (this.startsIdent(p)) kind = this.identLike(p)
        else kind = this.delimAt(p, c)
        break
      case 0x2e: // .
        kind = isDigit(this.at(p + 1)) ? this.numeric(p) : this.delimAt(p, c)
        break
      case 0x3a:
        this.pos = p + 1
        kind = COLON
        break
      case 0x3b:
        this.pos = p + 1
        kind = SEMICOLON
        break
      case 0x3c: // <
        if (this.at(p + 1) === 0x21 && this.at(p + 2) === 0x2d && this.at(p + 3) === 0x2d) {
          this.pos = p + 4
          kind = CDO
        } else kind = this.delimAt(p, c)
        break
      case 0x40: // @
        if (this.startsIdent(p + 1)) {
          this.pos = this.identSequence(p + 1)
          kind = AT_KEYWORD
        } else kind = this.delimAt(p, c)
        break
      case 0x5b:
        this.pos = p + 1
        kind = OPEN_SQUARE
        break
      case 0x5c: // \
        kind = this.validEscape(p) ? this.identLike(p) : this.delimAt(p, c)
        break
      case 0x5d:
        this.pos = p + 1
        kind = CLOSE_SQUARE
        break
      case 0x7b:
        this.pos = p + 1
        kind = OPEN_CURLY
        break
      case 0x7d:
        this.pos = p + 1
        kind = CLOSE_CURLY
        break
      case 0x55: // U
      case 0x75: // u
        if (this.unicodeRanges && this.at(p + 1) === 0x2b) {
          const c2 = this.at(p + 2)
          if (c2 === 0x3f || isHexDigit(c2)) {
            kind = this.unicodeRange(p + 2)
            break
          }
        }
        kind = this.identLike(p)
        break
      default:
        if (isDigit(c)) kind = this.numeric(p)
        else if (isIdentStartUnit(c)) kind = this.identLike(p)
        else kind = this.delimAt(p, c)
    }
    this.stop = this.pos
    return kind
  }

  private delimAt(p: number, c: number): CssTokenKind {
    this.delim = c
    this.pos = p + 1
    return DELIM
  }

  // ---- Checks (§4.3.8–4.3.10); they never consume ----

  /** "Two code points are a valid escape", starting at `p`. */
  private validEscape(p: number): boolean {
    return p < this.end && this.input.charCodeAt(p) === 0x5c && !isNewline(this.at(p + 1))
  }

  /** "Three code points would start an ident sequence", starting at `p`. */
  private startsIdent(p: number): boolean {
    const c = this.at(p)
    if (c === 0x2d) {
      const c1 = this.at(p + 1)
      return isIdentStartUnit(c1) || c1 === 0x2d || this.validEscape(p + 1)
    }
    if (c === 0x5c) return this.validEscape(p)
    return c >= 0 && isIdentStartUnit(c)
  }

  /** "Three code points would start a number", starting at `p`. */
  private startsNumber(p: number): boolean {
    let c = this.at(p)
    if (c === 0x2b || c === 0x2d) c = this.at(++p)
    if (isDigit(c)) return true
    return c === 0x2e && isDigit(this.at(p + 1))
  }

  // ---- Values in buf ----

  private grow(need: number): Uint16Array {
    let size = this.buf.length * 2
    while (size < need) size *= 2
    const g = new Uint16Array(size)
    g.set(this.buf.subarray(0, this.bufLen))
    return (this.buf = g)
  }

  /** Copies input [from, to) to buf. */
  private copy(from: number, to: number): void {
    const need = this.bufLen + (to - from)
    const buf = need > this.buf.length ? this.grow(need) : this.buf
    const s = this.input
    let n = this.bufLen
    for (let i = from; i < to; i++) buf[n++] = s.charCodeAt(i)
    this.bufLen = n
  }

  /** Appends a code point (two units above U+FFFF). */
  private push(cp: number): void {
    const need = this.bufLen + 2
    const buf = need > this.buf.length ? this.grow(need) : this.buf
    if (cp > 0xffff) {
      cp -= 0x10000
      buf[this.bufLen++] = 0xd800 + (cp >> 10)
      buf[this.bufLen++] = 0xdc00 + (cp & 0x3ff)
    } else buf[this.bufLen++] = cp
  }

  /**
   * "Consume an escaped code point" (§4.3.7), `p` just after the "\", and
   * append it to buf. Returns the position after it.
   */
  private escape(p: number): number {
    const s = this.input
    const end = this.end
    if (p >= end) {
      this.push(0xfffd)
      return p
    }
    const c = s.charCodeAt(p)
    if (isHexDigit(c)) {
      let v = hexValue(c)
      let q = p + 1
      for (const max = p + 6; q < max && q < end && isHexDigit(s.charCodeAt(q)); q++) v = v * 16 + hexValue(s.charCodeAt(q))
      if (q < end) {
        const w = s.charCodeAt(q)
        if (w === 0x0d && q + 1 < end && s.charCodeAt(q + 1) === 0x0a) q += 2
        else if (isWs(w)) q++
      }
      this.push(v === 0 || (v >= 0xd800 && v <= 0xdfff) || v > 0x10ffff ? 0xfffd : v)
      return q
    }
    return this.unit(p, c)
  }

  /** Appends the (preprocessed) code point at `p`, whose first unit is `c`; returns the position after it. */
  private unit(p: number, c: number): number {
    if (c === 0) {
      this.push(0xfffd)
      return p + 1
    }
    if (c >= 0xd800 && c <= 0xdfff) {
      if (c <= 0xdbff && p + 1 < this.end) {
        const d = this.input.charCodeAt(p + 1)
        if (d >= 0xdc00 && d <= 0xdfff) {
          this.push(c)
          this.push(d)
          return p + 2
        }
      }
      this.push(0xfffd)
      return p + 1
    }
    this.push(c)
    return p + 1
  }

  /** Whether the unit at `p` (a surrogate) is not half of a pair starting there. */
  private loneSurrogate(p: number, c: number): boolean {
    if (c >= 0xdc00) return true
    const d = this.at(p + 1)
    return !(d >= 0xdc00 && d <= 0xdfff)
  }

  /**
   * "Consume an ident sequence" (§4.3.11) from `p` into the value fields;
   * returns the position after it. Verbatim runs stay input ranges until
   * the first escape, U+0000 or lone surrogate.
   */
  private identSequence(p: number): number {
    const s = this.input
    const end = this.end
    const start = p
    let from = p // start of the pending verbatim run, once in buf
    let bufStart = -1
    while (p < end) {
      const c = s.charCodeAt(p)
      if (c === 0x5c) {
        if (isNewline(this.at(p + 1))) break
        if (bufStart < 0) bufStart = this.bufLen
        this.copy(from, p)
        from = p = this.escape(p + 1)
      } else if (!isIdentUnit(c)) break
      else if (c === 0 || ((c & 0xf800) === 0xd800 && this.loneSurrogate(p, c))) {
        // U+0000 or a lone surrogate: U+FFFD.
        if (bufStart < 0) bufStart = this.bufLen
        this.copy(from, p)
        this.push(0xfffd)
        from = ++p
      } else p += (c & 0xfc00) === 0xd800 ? 2 : 1
    }
    if (bufStart < 0) {
      this.valueStart = start
      this.valueEnd = p
      this.valueInBuf = false
    } else {
      this.copy(from, p)
      this.valueStart = bufStart
      this.valueEnd = this.bufLen
      this.valueInBuf = true
    }
    return p
  }

  /** Whether the current value is an ASCII case-insensitive match for "url". */
  private valueIsUrl(): boolean {
    if (this.valueEnd - this.valueStart !== 3) return false
    const i = this.valueStart
    const a = this.valueInBuf ? this.buf[i]! : this.input.charCodeAt(i)
    const b = this.valueInBuf ? this.buf[i + 1]! : this.input.charCodeAt(i + 1)
    const c = this.valueInBuf ? this.buf[i + 2]! : this.input.charCodeAt(i + 2)
    return (a | 0x20) === 0x75 && (b | 0x20) === 0x72 && (c | 0x20) === 0x6c
  }

  /** "Consume an ident-like token" (§4.3.4). */
  private identLike(p: number): CssTokenKind {
    p = this.identSequence(p)
    if (this.at(p) !== 0x28) {
      this.pos = p
      return IDENT
    }
    p++
    if (this.valueIsUrl()) {
      // While the next two code points are whitespace, consume the next one.
      while (isWs(this.at(p)) && isWs(this.at(p + 1))) p++
      const c = this.at(p)
      const q = c === 0x22 || c === 0x27 ? c : isWs(c) ? this.at(p + 1) : -1
      if (q !== 0x22 && q !== 0x27) return this.url(p)
    }
    this.pos = p
    return FUNCTION
  }

  /** "Consume a string token" (§4.3.5), `p` after the opening quote. */
  private string(p: number, quote: number): CssTokenKind {
    const s = this.input
    const end = this.end
    const start = p
    let from = p
    let bufStart = -1
    let kind: CssTokenKind = STRING
    let valueEnd = -1
    for (;;) {
      if (p >= end) break
      const c = s.charCodeAt(p)
      if (c === quote) {
        valueEnd = p++
        break
      }
      if (isNewline(c)) {
        // Reconsumed: the newline starts the next token.
        kind = BAD_STRING
        break
      }
      if (c === 0x5c) {
        if (p + 1 >= end) {
          // Escaped EOF: nothing appended.
          valueEnd = p++
          break
        }
        if (bufStart < 0) bufStart = this.bufLen
        this.copy(from, p)
        const n = s.charCodeAt(p + 1)
        if (isNewline(n)) from = p = n === 0x0d && p + 2 < end && s.charCodeAt(p + 2) === 0x0a ? p + 3 : p + 2
        else from = p = this.escape(p + 1)
      } else if (c === 0 || ((c & 0xf800) === 0xd800 && this.loneSurrogate(p, c))) {
        if (bufStart < 0) bufStart = this.bufLen
        this.copy(from, p)
        this.push(0xfffd)
        from = ++p
      } else p += (c & 0xfc00) === 0xd800 ? 2 : 1
    }
    if (valueEnd < 0) valueEnd = p
    if (bufStart < 0) {
      this.valueStart = start
      this.valueEnd = valueEnd
      this.valueInBuf = false
    } else {
      this.copy(from, valueEnd)
      this.valueStart = bufStart
      this.valueEnd = this.bufLen
      this.valueInBuf = true
    }
    this.pos = p
    return kind
  }

  /** "Consume a url token" (§4.3.6), `p` after "url(". */
  private url(p: number): CssTokenKind {
    const s = this.input
    const end = this.end
    while (p < end && isWs(s.charCodeAt(p))) p++
    const start = p
    let from = p
    let bufStart = -1
    let valueEnd = -1
    let kind: CssTokenKind = URL_TOKEN
    for (;;) {
      if (p >= end) break
      const c = s.charCodeAt(p)
      if (c === 0x29) {
        valueEnd = p++
        break
      }
      if (isWs(c)) {
        valueEnd = p
        while (p < end && isWs(s.charCodeAt(p))) p++
        if (p >= end) break
        if (s.charCodeAt(p) === 0x29) {
          p++
          break
        }
        p = this.badUrlRemnants(p)
        kind = BAD_URL
        break
      }
      if (c === 0x22 || c === 0x27 || c === 0x28 || (isNonPrintable(c) && c !== 0)) {
        p = this.badUrlRemnants(p + 1)
        kind = BAD_URL
        break
      }
      if (c === 0x5c) {
        if (isNewline(this.at(p + 1))) {
          p = this.badUrlRemnants(p + 1)
          kind = BAD_URL
          break
        }
        if (bufStart < 0) bufStart = this.bufLen
        this.copy(from, p)
        from = p = this.escape(p + 1)
      } else if (c === 0 || ((c & 0xf800) === 0xd800 && this.loneSurrogate(p, c))) {
        if (bufStart < 0) bufStart = this.bufLen
        this.copy(from, p)
        this.push(0xfffd)
        from = ++p
      } else p += (c & 0xfc00) === 0xd800 ? 2 : 1
    }
    if (kind === BAD_URL) {
      this.valueStart = this.valueEnd = 0
      this.valueInBuf = false
    } else {
      if (valueEnd < 0) valueEnd = p
      if (bufStart < 0) {
        this.valueStart = start
        this.valueEnd = valueEnd
        this.valueInBuf = false
      } else {
        this.copy(from, valueEnd)
        this.valueStart = bufStart
        this.valueEnd = this.bufLen
        this.valueInBuf = true
      }
    }
    this.pos = p
    return kind
  }

  /** "Consume the remnants of a bad url" (§4.3.14) from `p`; returns the position after it. */
  private badUrlRemnants(p: number): number {
    const end = this.end
    const mark = this.bufLen
    while (p < end) {
      const c = this.input.charCodeAt(p)
      if (c === 0x29) {
        p++
        break
      }
      // A valid escape: "\)" doesn't end it.
      if (c === 0x5c && !isNewline(this.at(p + 1))) p = this.escape(p + 1)
      else p++
    }
    this.bufLen = mark
    return p
  }

  /** "Consume a numeric token" (§4.3.3) from `p`, which starts a number. */
  private numeric(p: number): CssTokenKind {
    const s = this.input
    const end = this.end
    let c = s.charCodeAt(p)
    let integer = true
    if (c === 0x2b || c === 0x2d) p++
    while (p < end && isDigit(s.charCodeAt(p))) p++
    if (this.at(p) === 0x2e && isDigit(this.at(p + 1))) {
      p += 2
      while (p < end && isDigit(s.charCodeAt(p))) p++
      integer = false
    }
    c = this.at(p)
    if (c === 0x45 || c === 0x65) {
      let q = p + 1
      const d = this.at(q)
      if (d === 0x2b || d === 0x2d) q++
      if (isDigit(this.at(q))) {
        p = q + 1
        while (p < end && isDigit(s.charCodeAt(p))) p++
        integer = false
      }
    }
    this.numberEnd = p
    this.isInteger = integer
    if (this.startsIdent(p)) {
      this.pos = this.identSequence(p)
      return DIMENSION
    }
    if (this.at(p) === 0x25) {
      this.pos = p + 1
      return PERCENTAGE
    }
    this.pos = p
    return NUMBER
  }

  /** "Consume a unicode-range token" (§4.3.12), `p` after "u+". */
  private unicodeRange(p: number): CssTokenKind {
    const s = this.input
    let v = 0
    let digits = 0
    while (digits < 6 && isHexDigit(this.at(p))) {
      v = v * 16 + hexValue(s.charCodeAt(p++))
      digits++
    }
    let hi = v
    let q = 0
    while (digits + q < 6 && this.at(p) === 0x3f) {
      p++
      q++
    }
    if (q > 0) {
      this.rangeStart = v * 16 ** q
      this.rangeEnd = hi * 16 ** q + 16 ** q - 1
    } else {
      this.rangeStart = v
      if (this.at(p) === 0x2d && isHexDigit(this.at(p + 1))) {
        p++
        hi = 0
        for (let n = 0; n < 6 && isHexDigit(this.at(p)); n++) hi = hi * 16 + hexValue(s.charCodeAt(p++))
      }
      this.rangeEnd = hi
    }
    this.pos = p
    return UNICODE_RANGE
  }

  // ---- Materializing (off the hot path) ----

  /** The current token's value as a string. */
  value(): string {
    return this.valueInBuf
      ? String.fromCharCode.apply(null, this.buf.subarray(this.valueStart, this.valueEnd) as unknown as number[])
      : this.input.slice(this.valueStart, this.valueEnd)
  }
}
