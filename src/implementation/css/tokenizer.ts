// The CSS tokenizer (CSS Syntax 3 §4, at the revision docs/SPEC.md pins),
// with input preprocessing (§3.3) done up front, as a pull tokenizer: next()
// returns a token type and leaves the token in fields, overwritten by the
// next call. A value (an ident's, a string's, a function's name, …) is a
// range of `input`, or a decoded string when escapes made it differ. Parse
// errors are not reported, except that a string or URL closed by the end of
// input sets `eof` (the parser interface writes it).

// ---- Token types ----

export const EOF = 0
export const IDENT = 1
export const FUNCTION = 2
export const AT_KEYWORD = 3
export const HASH = 4
export const STRING = 5
export const BAD_STRING = 6
export const URL = 7
export const BAD_URL = 8
export const DELIM = 9
export const NUMBER = 10
export const PERCENTAGE = 11
export const DIMENSION = 12
export const UNICODE_RANGE = 13
export const WHITESPACE = 14
export const CDO = 15
export const CDC = 16
export const COLON = 17
export const SEMICOLON = 18
export const COMMA = 19
export const OPEN_SQUARE = 20
export const CLOSE_SQUARE = 21
export const OPEN_PAREN = 22
export const CLOSE_PAREN = 23
export const OPEN_CURLY = 24
export const CLOSE_CURLY = 25

/** The closing token of an opening one ({, [, ( or a function), else -1. */
export const mirror = (t: number): number =>
  t === OPEN_CURLY ? CLOSE_CURLY : t === OPEN_SQUARE ? CLOSE_SQUARE : t === OPEN_PAREN || t === FUNCTION ? CLOSE_PAREN : -1

// ---- Code point classes (on UTF-16 units: after preprocessing every surrogate is paired, so it is part of a code point ≥ U+10000) ----

const isDigit = (c: number): boolean => c >= 0x30 && c <= 0x39
const isHex = (c: number): boolean => (c >= 0x30 && c <= 0x39) || ((c | 0x20) >= 0x61 && (c | 0x20) <= 0x66)
const hexValue = (c: number): number => (c <= 0x39 ? c - 0x30 : (c | 0x20) - 0x57)
const isWs = (c: number): boolean => c === 0x20 || c === 0x0a || c === 0x09

function isNonAsciiIdent(c: number): boolean {
  return (
    c === 0xb7 || (c >= 0xc0 && c <= 0xd6) || (c >= 0xd8 && c <= 0xf6) || (c >= 0xf8 && c <= 0x37d) ||
    (c >= 0x37f && c <= 0x1fff) || c === 0x200c || c === 0x200d || c === 0x203f || c === 0x2040 ||
    (c >= 0x2070 && c <= 0x218f) || (c >= 0x2c00 && c <= 0x2fef) || (c >= 0x3001 && c <= 0xd7ff) ||
    // A surrogate is half of a code point ≥ U+10000.
    (c >= 0xd800 && c <= 0xdfff) || (c >= 0xf900 && c <= 0xfdcf) || (c >= 0xfdf0 && c <= 0xfffd)
  )
}

/** An ident-start code point (letter, `_`, non-ASCII ident). */
/** ASCII ident code points: 1 ident start, 2 ident (letters and "_" are both); 0x7f (also what -1, "none", masks to) is neither. */
const ASCII_IDENT = new Uint8Array(0x80)
for (let c = 0; c < 0x80; c++) {
  if (((c | 0x20) >= 0x61 && (c | 0x20) <= 0x7a) || c === 0x5f) ASCII_IDENT[c] = 3
  else if (c === 0x2d || (c >= 0x30 && c <= 0x39)) ASCII_IDENT[c] = 2
}

export function isIdentStart(c: number): boolean {
  return c < 0x80 ? (ASCII_IDENT[c & 0x7f]! & 1) !== 0 : isNonAsciiIdent(c)
}

/** An ident code point. */
export function isIdent(c: number): boolean {
  return c < 0x80 ? ASCII_IDENT[c & 0x7f]! !== 0 : isNonAsciiIdent(c)
}


/** "Filter code points": CR, FF and CRLF as LF; NUL and lone surrogates as U+FFFD. */
/** Whether `s` has a CR, form feed, U+0000 or a lone surrogate (a scan, which a regex test with lookarounds would allocate for). */
function needsPreprocess(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c > 0x0d && c < 0xd800) continue
    if (c === 0x0d || c === 0x0c || c === 0) return true
    if (c >= 0xd800 && c <= 0xdfff) {
      if (c <= 0xdbff) {
        const d = s.charCodeAt(i + 1)
        if (d >= 0xdc00 && d <= 0xdfff) {
          i++
          continue
        }
      }
      return true
    }
  }
  return false
}

export function preprocess(s: string): string {
  if (!needsPreprocess(s)) return s
  // One pass: CRLF, CR and FF as LF, U+0000 and lone surrogates as U+FFFD.
  return s.replace(PREPROCESS_ALL, (m) => (m === '\r\n' || m === '\r' || m === '\f' ? '\n' : '\ufffd'))
}
const PREPROCESS_ALL = /\r\n?|\f|\0|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g

const POW10 = Array.from({ length: 23 }, (_, i) => 10 ** i)

export class Tokenizer {
  /** The preprocessed input. Ranges index into it. */
  input = ''
  private len = 0
  private pos = 0
  /** Whether U+… starts a unicode-range token (only for the unicode-range descriptor). */
  unicodeRanges = false

  // ---- The current token ----
  type = EOF
  /** The token's source range. */
  start = 0
  end = 0
  /** The value's range (ident, function and at-keyword names, hash, string and URL values, a dimension's number). */
  vs = 0
  ve = 0
  /** The value when escapes made it differ from `input[vs, ve)`, else null. */
  decoded: string | null = null
  /** Numeric tokens: the value, and whether the type flag is "integer". */
  num = 0
  integer = false
  /** A dimension's unit: `input[ve, end)`, or this when escaped. */
  unitDecoded: string | null = null
  /** A hash token's type flag is "id". */
  hashId = false
  /** A string or URL token closed by the end of input. */
  eof = false
  /** A unicode-range token's bounds. */
  rangeStart = 0
  rangeEnd = 0

  // An escape's result, from escape().
  private escCode = 0

  reset(input: string, unicodeRanges = false): void {
    this.input = preprocess(input)
    this.len = this.input.length
    this.pos = 0
    this.unicodeRanges = unicodeRanges
    this.type = EOF
  }

  /** The current token's value as a string (see `vs`). */
  value(): string {
    return this.decoded ?? this.input.slice(this.vs, this.ve)
  }

  /** A dimension's unit. */
  unit(): string {
    return this.unitDecoded ?? this.input.slice(this.ve, this.end)
  }

  private at(p: number): number {
    return p < this.len ? this.input.charCodeAt(p) : -1
  }

  /** Two code points at `p` are a valid escape. */
  private validEscape(p: number): boolean {
    return this.at(p) === 0x5c && this.at(p + 1) !== 0x0a
  }

  /** Three code points at `p` would start an ident sequence. */
  private startsIdent(p: number): boolean {
    const c = this.at(p)
    if (c === 0x2d) {
      const d = this.at(p + 1)
      return d === 0x2d || (d >= 0 && isIdentStart(d)) || this.validEscape(p + 1)
    }
    if (c === 0x5c) return this.validEscape(p)
    return c >= 0 && isIdentStart(c)
  }

  /** Three code points at `p` would start a number. */
  private startsNumber(p: number): boolean {
    const c = this.at(p)
    if (c === 0x2b || c === 0x2d) {
      const d = this.at(p + 1)
      return isDigit(d) || (d === 0x2e && isDigit(this.at(p + 2)))
    }
    if (c === 0x2e) return isDigit(this.at(p + 1))
    return isDigit(c)
  }

  /** Consumes an escaped code point after the "\" at `p - 1`; the code point is in `escCode`. Returns the position after it. */
  private escape(p: number): number {
    if (p >= this.len) {
      this.escCode = 0xfffd
      return p
    }
    const s = this.input
    const c = s.charCodeAt(p)
    if (isHex(c)) {
      let v = hexValue(c)
      let q = p + 1
      while (q < p + 6 && q < this.len && isHex(s.charCodeAt(q))) v = v * 16 + hexValue(s.charCodeAt(q++))
      if (q < this.len && isWs(s.charCodeAt(q))) q++
      this.escCode = v === 0 || (v >= 0xd800 && v <= 0xdfff) || v > 0x10ffff ? 0xfffd : v
      return q
    }
    // A surrogate pair escapes as one code point.
    this.escCode = s.codePointAt(p)!
    return p + (this.escCode > 0xffff ? 2 : 1)
  }

  /**
   * Consumes an ident sequence from `p`; returns its end. `decoded` is the
   * value if it held an escape (else null, and the value is `input[p, end)`).
   */
  private name(p: number): number {
    const s = this.input
    const len = this.len
    let out: string | null = null
    let seg = p
    while (p < len) {
      const c = s.charCodeAt(p)
      if (isIdent(c)) p++
      else if (c === 0x5c && this.at(p + 1) !== 0x0a) {
        out = (out ?? '') + s.slice(seg, p)
        p = this.escape(p + 1)
        out += String.fromCodePoint(this.escCode)
        seg = p
      } else break
    }
    this.decoded = out === null ? null : out + s.slice(seg, p)
    return p
  }

  /** The next token. */
  next(): number {
    const s = this.input
    const len = this.len
    let p = this.pos
    // Consume comments.
    while (p + 1 < len && s.charCodeAt(p) === 0x2f && s.charCodeAt(p + 1) === 0x2a) {
      const close = s.indexOf('*/', p + 2)
      p = close < 0 ? len : close + 2
    }
    this.start = p
    this.decoded = null
    this.eof = false
    if (p >= len) {
      this.pos = this.end = len
      return (this.type = EOF)
    }
    const c = s.charCodeAt(p)
    let t: number
    switch (c) {
      case 0x20:
      case 0x0a:
      case 0x09:
        p++
        while (p < len && isWs(s.charCodeAt(p))) p++
        t = WHITESPACE
        break
      case 0x22:
      case 0x27:
        return this.finish(this.string(p + 1, c))
      case 0x23:
        if ((p + 1 < len && isIdent(s.charCodeAt(p + 1))) || this.validEscape(p + 1)) {
          this.hashId = this.startsIdent(p + 1)
          this.vs = p + 1
          this.ve = this.name(p + 1)
          this.pos = this.end = this.ve
          return (this.type = HASH)
        }
        p++
        t = DELIM
        break
      case 0x28:
        p++
        t = OPEN_PAREN
        break
      case 0x29:
        p++
        t = CLOSE_PAREN
        break
      case 0x2b:
        if (this.startsNumber(p)) return this.finish(this.numeric(p))
        p++
        t = DELIM
        break
      case 0x2c:
        p++
        t = COMMA
        break
      case 0x2d:
        if (this.startsNumber(p)) return this.finish(this.numeric(p))
        if (this.at(p + 1) === 0x2d && this.at(p + 2) === 0x3e) {
          p += 3
          t = CDC
          break
        }
        if (this.startsIdent(p)) return this.finish(this.identLike(p))
        p++
        t = DELIM
        break
      case 0x2e:
        if (this.startsNumber(p)) return this.finish(this.numeric(p))
        p++
        t = DELIM
        break
      case 0x3a:
        p++
        t = COLON
        break
      case 0x3b:
        p++
        t = SEMICOLON
        break
      case 0x3c:
        if (this.at(p + 1) === 0x21 && this.at(p + 2) === 0x2d && this.at(p + 3) === 0x2d) {
          p += 4
          t = CDO
          break
        }
        p++
        t = DELIM
        break
      case 0x40:
        if (this.startsIdent(p + 1)) {
          this.vs = p + 1
          this.ve = this.name(p + 1)
          this.pos = this.end = this.ve
          return (this.type = AT_KEYWORD)
        }
        p++
        t = DELIM
        break
      case 0x5b:
        p++
        t = OPEN_SQUARE
        break
      case 0x5c:
        if (this.validEscape(p)) return this.finish(this.identLike(p))
        p++
        t = DELIM
        break
      case 0x5d:
        p++
        t = CLOSE_SQUARE
        break
      case 0x7b:
        p++
        t = OPEN_CURLY
        break
      case 0x7d:
        p++
        t = CLOSE_CURLY
        break
      default:
        if (isDigit(c)) return this.finish(this.numeric(p))
        if ((c | 0x20) === 0x75 && this.unicodeRanges && this.at(p + 1) === 0x2b) {
          const d = this.at(p + 2)
          if (d === 0x3f || isHex(d)) return this.finish(this.unicodeRange(p))
        }
        if (isIdentStart(c)) return this.finish(this.identLike(p))
        // A delim is one code point.
        p += c >= 0xd800 && c <= 0xdbff && p + 1 < len ? 2 : 1
        t = DELIM
    }
    this.pos = this.end = p
    return (this.type = t)
  }

  /** Ends a token that set `end` itself. */
  private finish(t: number): number {
    this.pos = this.end
    return (this.type = t)
  }

  /** A string token whose content starts at `p`, ended by `quote`. */
  private string(p: number, quote: number): number {
    const s = this.input
    const len = this.len
    this.vs = p
    let out: string | null = null
    let seg = p
    for (;;) {
      if (p >= len) {
        this.eof = true
        this.ve = p
        this.end = p
        break
      }
      const c = s.charCodeAt(p)
      if (c === quote) {
        this.ve = p
        this.end = p + 1
        break
      }
      if (c === 0x0a) {
        // Reconsumed: the newline is not part of the bad string.
        this.end = p
        this.decoded = null
        return BAD_STRING
      }
      if (c === 0x5c) {
        out = (out ?? '') + s.slice(seg, p)
        if (p + 1 >= len) {
          p++
          seg = p
          continue
        }
        if (s.charCodeAt(p + 1) === 0x0a) p += 2
        else {
          p = this.escape(p + 1)
          out += String.fromCodePoint(this.escCode)
        }
        seg = p
        continue
      }
      p++
    }
    this.decoded = out === null ? null : out + s.slice(seg, this.ve)
    return STRING
  }

  /** A numeric token from `p`: the number is `input[start, ve)`, a dimension's unit `input[ve, end)`. */
  private numeric(p: number): number {
    const s = this.input
    const len = this.len
    const start = p
    let integer = true
    let c = s.charCodeAt(p)
    let negative = false
    if (c === 0x2b || c === 0x2d) {
      negative = c === 0x2d
      p++
    }
    // The digits as an integer mantissa, exact while it has at most 15 digits.
    let mantissa = 0
    let digits = 0
    let scale = 0
    while (p < len && isDigit((c = s.charCodeAt(p)))) {
      if (digits < 15) mantissa = mantissa * 10 + (c - 0x30)
      if (mantissa > 0 || digits > 0) digits++
      p++
    }
    if (c === 0x2e && isDigit(this.at(p + 1))) {
      p++
      integer = false
      while (p < len && isDigit((c = s.charCodeAt(p)))) {
        if (digits < 15) {
          mantissa = mantissa * 10 + (c - 0x30)
          scale++
        }
        if (mantissa > 0 || digits > 0) digits++
        p++
      }
    }
    let exact = digits <= 15
    c = this.at(p)
    if (c === 0x45 || c === 0x65) {
      const d = this.at(p + 1)
      if (isDigit(d) || ((d === 0x2b || d === 0x2d) && isDigit(this.at(p + 2)))) {
        p += isDigit(d) ? 2 : 3
        while (p < len && isDigit(s.charCodeAt(p))) p++
        integer = false
        exact = false
      }
    }
    this.vs = start
    this.ve = p
    this.integer = integer
    // Both operands exact and 10^scale ≤ 10^22: the quotient is correctly rounded, as Number() would give.
    if (exact && scale <= 22) this.num = (negative ? -mantissa : mantissa) / POW10[scale]!
    else this.num = Number(s.slice(start, p))
    if (this.startsIdent(p)) {
      this.end = this.name(p)
      this.unitDecoded = this.decoded
      this.decoded = null
      return DIMENSION
    }
    if (this.at(p) === 0x25) {
      this.end = p + 1
      return PERCENTAGE
    }
    this.end = p
    return NUMBER
  }

  /** An ident, function, URL or bad URL token from `p`. */
  private identLike(p: number): number {
    const s = this.input
    this.vs = p
    p = this.name(p)
    this.ve = p
    if (this.at(p) === 0x28) {
      p++
      // /i without the u flag folds ASCII letters only.
      if (this.decoded !== null ? /^url$/i.test(this.decoded) : this.ve - this.vs === 3 && (s.charCodeAt(this.vs) | 0x20) === 0x75 && (s.charCodeAt(this.vs + 1) | 0x20) === 0x72 && (s.charCodeAt(this.vs + 2) | 0x20) === 0x6c) {
        while (isWs(this.at(p)) && isWs(this.at(p + 1))) p++
        const c = this.at(p)
        const d = isWs(c) ? this.at(p + 1) : c
        if (d !== 0x22 && d !== 0x27) return this.url(p)
      }
      this.end = p
      return FUNCTION
    }
    this.end = p
    return IDENT
  }

  /** A URL token whose content (after "url(") starts at `p`. */
  private url(p: number): number {
    const s = this.input
    const len = this.len
    this.decoded = null
    while (p < len && isWs(s.charCodeAt(p))) p++
    this.vs = p
    let out: string | null = null
    let seg = p
    for (;;) {
      if (p >= len) {
        this.eof = true
        this.ve = this.end = p
        break
      }
      const c = s.charCodeAt(p)
      if (c === 0x29) {
        this.ve = p
        this.end = p + 1
        break
      }
      if (isWs(c)) {
        const ve = p
        while (p < len && isWs(s.charCodeAt(p))) p++
        if (p >= len) {
          this.eof = true
          this.ve = ve
          this.end = p
          break
        }
        if (s.charCodeAt(p) === 0x29) {
          this.ve = ve
          this.end = p + 1
          break
        }
        return this.badUrl(p)
      }
      if (c === 0x22 || c === 0x27 || c === 0x28 || c <= 0x08 || c === 0x0b || (c >= 0x0e && c <= 0x1f) || c === 0x7f) return this.badUrl(p)
      if (c === 0x5c) {
        if (!this.validEscape(p)) return this.badUrl(p)
        out = (out ?? '') + s.slice(seg, p)
        p = this.escape(p + 1)
        out += String.fromCodePoint(this.escCode)
        seg = p
        continue
      }
      p++
    }
    this.decoded = out === null ? null : out + s.slice(seg, this.ve)
    return URL
  }

  /** Consumes the remnants of a bad URL from `p`. */
  private badUrl(p: number): number {
    const s = this.input
    const len = this.len
    while (p < len) {
      const c = s.charCodeAt(p)
      if (c === 0x29) {
        p++
        break
      }
      if (c === 0x5c && this.validEscape(p)) p = this.escape(p + 1)
      else p++
    }
    this.end = p
    this.decoded = null
    return BAD_URL
  }

  /** A unicode-range token from `p` ("U+" follows). */
  private unicodeRange(p: number): number {
    const s = this.input
    const len = this.len
    p += 2
    const first = p
    while (p < len && p - first < 6 && isHex(s.charCodeAt(p))) p++
    const hexEnd = p
    while (p < len && p - first < 6 && s.charCodeAt(p) === 0x3f) p++
    const seg = s.slice(first, p)
    if (p > hexEnd) {
      this.rangeStart = parseInt(seg.replace(/\?/g, '0'), 16)
      this.rangeEnd = parseInt(seg.replace(/\?/g, 'F'), 16)
    } else {
      this.rangeStart = parseInt(seg, 16)
      this.rangeEnd = this.rangeStart
      if (this.at(p) === 0x2d && isHex(this.at(p + 1))) {
        const q = ++p
        while (p < len && p - q < 6 && isHex(s.charCodeAt(p))) p++
        this.rangeEnd = parseInt(s.slice(q, p), 16)
      }
    }
    this.end = p
    return UNICODE_RANGE
  }
}
