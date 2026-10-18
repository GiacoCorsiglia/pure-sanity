// WHATWG HTML tokenizer (§13.2.5), with input stream preprocessing (§13.2.3.5)
// folded into scanning. Pull-based and allocation-free in steady state: each
// next() returns a TokenKind and leaves the token's data in fields of the
// tokenizer. Strings are (start, end) ranges into `input`, or into `buf` when
// the token text is not a verbatim slice of the input (character references,
// CR/CRLF -> LF, NUL -> U+FFFD, lowercased names).
//
// Between next() calls the state machine is always in one of the text states
// (State.*): every markup construct is tokenized to completion within one
// call, and a text run that ends at markup returns first, leaving `pos` at
// the "<" so the next call starts there.

import { NODE_CHAR, NODE_COUNT, NODE_FIRST, NODE_VALUE, VALUES } from './named-refs.ts'
import { TAG_HASH_MASK, TAG_HASH_MUL, TAG_HASH_SHIFT, TAG_HASH_TABLE, TAG_NAMES, tagIdOf } from './tag-ids.ts'

export const TokenKind = {
  EOF: 0,
  /** A run of characters (never containing U+0000 in the Data or CDATA section states). */
  CHARACTERS: 1,
  /** A run of U+0000 characters, emitted as-is in the Data and CDATA section states. */
  NULL: 2,
  START_TAG: 3,
  END_TAG: 4,
  COMMENT: 5,
  DOCTYPE: 6,
  PROCESSING_INSTRUCTION: 7,
} as const
export type TokenKind = (typeof TokenKind)[keyof typeof TokenKind]

/** The tokenizer states a consumer may switch to between tokens. */
export const State = {
  DATA: 0,
  RCDATA: 1,
  RAWTEXT: 2,
  SCRIPT_DATA: 3,
  PLAINTEXT: 4,
  CDATA_SECTION: 5,
} as const
export type State = (typeof State)[keyof typeof State]

/** Int32 slots per attribute in `attrs`. */
export const ATTR_STRIDE = 5
/** Slot offsets within an attribute's record in `attrs`. */
export const ATTR_NAME_START = 0
export const ATTR_NAME_END = 1
export const ATTR_VALUE_START = 2
export const ATTR_VALUE_END = 3
/** Bit set: ATTR_NAME_IN_BUF | ATTR_VALUE_IN_BUF. */
export const ATTR_FLAGS = 4
export const ATTR_NAME_IN_BUF = 1
export const ATTR_VALUE_IN_BUF = 2

const EOF = 0
const CHARACTERS = 1
const NULL = 2
const START_TAG = 3
const END_TAG = 4
const COMMENT = 5
const DOCTYPE = 6
const PROCESSING_INSTRUCTION = 7

const DATA = 0
const RCDATA = 1
const RAWTEXT = 2
const SCRIPT_DATA = 3
const PLAINTEXT = 4
const CDATA_SECTION = 5

// Internal results of construct parsers, besides token kinds.
const REDISPATCH = -1
const NOT_MARKUP = -2

// Above this many attributes on one tag, duplicate detection switches from a
// linear scan to a Set, so hostile inputs can't go quadratic.
const DUP_SET_MIN = 32

// Initial capacities of the reusable buffers (units, attributes).
const INITIAL_BUF = 1024
const INITIAL_ATTRS = 16

// Longest verbatim stretch copied into a decoded text run (see dataText).
const MAX_COPY = 32

// Numeric character reference end state: C1 controls remapped per the spec
// table (0 = left as is).
const C1_REMAP = new Uint16Array([
  0x20ac, 0, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0, 0x017d, 0,
  0, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0, 0x017e, 0x0178,
])

// First trie step for named references, indexed by ASCII code.
const REF_ROOT = new Uint16Array(128)
for (let i = NODE_FIRST[0]!, n = i + NODE_COUNT[0]!; i < n; i++) REF_ROOT[NODE_CHAR[i]!] = i

function isAlpha(c: number): boolean {
  return ((c | 0x20) - 0x61) >>> 0 < 26
}

function isDigit(c: number): boolean {
  return (c - 0x30) >>> 0 < 10
}

function isAlnum(c: number): boolean {
  return ((c | 0x20) - 0x61) >>> 0 < 26 || (c - 0x30) >>> 0 < 10
}

function isWs(c: number): boolean {
  return c === 0x20 || c === 0x0a || c === 0x09 || c === 0x0c || c === 0x0d
}

export class Tokenizer {
  input = ''
  /** Current tokenizer state; set it between tokens as tree construction requires. */
  state: number = DATA
  /** Whether `<![CDATA[` opens a CDATA section: there is an adjusted current node and it is not in the HTML namespace. */
  cdataAllowed = false
  /** Input position of the next character to consume. */
  pos = 0

  /** Side buffer for token text that is not a verbatim input slice; overwritten by the next next(). */
  buf = new Uint16Array(INITIAL_BUF)
  bufLen = 0

  /** CHARACTERS / NULL text, COMMENT data, PROCESSING_INSTRUCTION data. */
  textStart = 0
  textEnd = 0
  textInBuf = false
  /** CHARACTERS: count of leading ASCII whitespace (tab, LF, FF, space); equals the length when whitespace-only. */
  textWsLen = 0

  /** Tag name (lowercased), DOCTYPE name (nameStart -1 when missing), PROCESSING_INSTRUCTION target. */
  nameStart = 0
  nameEnd = 0
  nameInBuf = false
  /** TagId of the tag name, 0 if unknown. */
  tagId = 0
  selfClosing = false
  /** Attributes of the current tag (duplicates already dropped), ATTR_STRIDE slots each. */
  attrCount = 0
  attrs = new Int32Array(ATTR_STRIDE * INITIAL_ATTRS)

  /** DOCTYPE identifiers; start is -1 when missing. */
  publicStart = -1
  publicEnd = -1
  publicInBuf = false
  systemStart = -1
  systemEnd = -1
  systemInBuf = false
  forceQuirks = false

  private len = 0
  // Next position >= the scan point of "&", CR, NUL ("len" when none), so
  // text scanning jumps between specials with native indexOf speed.
  private nLt = -1
  private nAmp = -1
  private nCR = -1
  private nNul = -1
  // Decoded character reference: one or two UTF-16 units (refB -1 if one).
  private refA = 0
  private refB = -1
  // A reference decoded while scanning a verbatim run, reused by the
  // decodedRun() that the run hands over to.
  private refPos = -1
  private refEnd = -1
  // Last start tag, for "appropriate end tag": a TagId, or (when 0) its
  // name in lastStartBuf. lastStartLen -1 means no start tag yet.
  private lastStartId = 0
  private lastStartLen = -1
  private lastStartBuf = new Uint16Array(32)
  private dupSet = new Set<string>()
  private dupSetCount = 0

  /** Start tokenizing `input` from scratch; the tokenizer is reusable across inputs. */
  reset(input: string, state: State = State.DATA, lastStartTag = ''): void {
    this.input = input
    this.len = input.length
    this.pos = 0
    this.state = state
    this.cdataAllowed = false
    this.nLt = this.nAmp = this.nCR = this.nNul = -1
    this.refPos = -1
    this.setLastStartTag(lastStartTag)
    this.bufLen = 0
    this.textStart = this.textEnd = this.textWsLen = 0
    this.attrCount = 0
  }

  /** Switch tokenizer state (between tokens), e.g. to RCDATA after a `<title>` start tag. */
  setState(state: State): void {
    this.state = state
  }

  /** Set "the last start tag emitted" (lowercase name; '' for none), e.g. for fragment parsing. */
  setLastStartTag(name: string): void {
    const id = tagIdOf(name)
    this.lastStartId = id
    this.lastStartLen = name.length === 0 ? -1 : name.length
    if (id === 0 && name.length > 0) {
      if (this.lastStartBuf.length < name.length) this.lastStartBuf = new Uint16Array(name.length * 2)
      for (let i = 0; i < name.length; i++) this.lastStartBuf[i] = name.charCodeAt(i)
    }
  }

  next(): TokenKind {
    this.bufLen = 0
    for (;;) {
      let k: number
      switch (this.state) {
        case DATA:
          k = this.data()
          break
        case SCRIPT_DATA:
          k = this.scriptData()
          break
        case CDATA_SECTION:
          k = this.cdataSection()
          break
        default:
          k = this.rawText()
      }
      if (k >= 0) return k as TokenKind
    }
  }

  // ---- Memory ----

  /** Bytes held by the reusable buffers (the duplicate-attribute set estimated). */
  byteSize(): number {
    return this.buf.byteLength + this.attrs.byteLength + this.lastStartBuf.byteLength + this.dupSet.size * 64
  }

  /**
   * Shrink the reusable buffers back to their initial sizes if they hold more
   * than `limitBytes`, and drop the input reference. Call between inputs.
   * Returns whether anything was reallocated.
   */
  releaseIfLarger(limitBytes: number): boolean {
    this.reset('')
    if (this.dupSet.size > 0) this.dupSet = new Set()
    if (this.byteSize() <= limitBytes) return false
    this.buf = new Uint16Array(INITIAL_BUF)
    this.attrs = new Int32Array(ATTR_STRIDE * INITIAL_ATTRS)
    this.lastStartBuf = new Uint16Array(32)
    return true
  }

  // ---- Materializing strings (off the hot path) ----

  str(start: number, end: number, inBuf: boolean): string {
    if (!inBuf) return this.input.slice(start, end)
    let r = ''
    for (let i = start; i < end; i += 8192) {
      r += String.fromCharCode.apply(null, this.buf.subarray(i, Math.min(end, i + 8192)) as unknown as number[])
    }
    return r
  }

  text(): string {
    return this.str(this.textStart, this.textEnd, this.textInBuf)
  }

  /** Tag name, DOCTYPE name ('' if missing) or processing instruction target. */
  name(): string {
    return this.nameStart < 0 ? '' : this.str(this.nameStart, this.nameEnd, this.nameInBuf)
  }

  attrName(i: number): string {
    const a = this.attrs
    const b = i * ATTR_STRIDE
    return this.str(a[b]!, a[b + 1]!, (a[b + 4]! & ATTR_NAME_IN_BUF) !== 0)
  }

  attrValue(i: number): string {
    const a = this.attrs
    const b = i * ATTR_STRIDE
    return this.str(a[b + 2]!, a[b + 3]!, (a[b + 4]! & ATTR_VALUE_IN_BUF) !== 0)
  }

  publicId(): string | null {
    return this.publicStart < 0 ? null : this.str(this.publicStart, this.publicEnd, this.publicInBuf)
  }

  systemId(): string | null {
    return this.systemStart < 0 ? null : this.str(this.systemStart, this.systemEnd, this.systemInBuf)
  }

  // ---- Buffer helpers ----

  private grow(need: number): void {
    let n = this.buf.length * 2
    while (n < need) n *= 2
    const b = new Uint16Array(n)
    b.set(this.buf.subarray(0, this.bufLen))
    this.buf = b
  }

  /** Append input[from, to) to the buffer. */
  private copy(from: number, to: number): void {
    const n = this.bufLen + (to - from)
    if (n > this.buf.length) this.grow(n)
    const s = this.input
    const b = this.buf
    let j = this.bufLen
    for (let i = from; i < to; i++) b[j++] = s.charCodeAt(i)
    this.bufLen = j
  }

  private push(u: number): void {
    if (this.bufLen >= this.buf.length) this.grow(this.bufLen + 1)
    this.buf[this.bufLen++] = u
  }

  private pushRef(): void {
    this.push(this.refA)
    if (this.refB >= 0) this.push(this.refB)
  }

  /** Append input[from, to) ASCII-lowercased, NUL -> U+FFFD. */
  private copyName(from: number, to: number): void {
    const n = this.bufLen + (to - from)
    if (n > this.buf.length) this.grow(n)
    const s = this.input
    const b = this.buf
    let j = this.bufLen
    for (let i = from; i < to; i++) {
      const c = s.charCodeAt(i)
      b[j++] = (c - 0x41) >>> 0 < 26 ? c + 0x20 : c === 0 ? 0xfffd : c
    }
    this.bufLen = j
  }

  /**
   * Preprocess input[start, end) into the buffer if it contains CR (CR/CRLF
   * -> LF) or, when `nul`, U+0000 (-> U+FFFD). Returns the buffer start, or
   * -1 if the range is verbatim. The buffer end is then `bufLen`.
   */
  private normalize(start: number, end: number, nul: boolean): number {
    if (this.crFrom(start) >= end && (!nul || this.nulFrom(start) >= end)) return -1
    const b0 = this.bufLen
    const s = this.input
    let seg = start
    for (let i = start; i < end; i++) {
      const c = s.charCodeAt(i)
      if (c === 0x0d) {
        this.copy(seg, i)
        this.push(0x0a)
        if (i + 1 < end && s.charCodeAt(i + 1) === 0x0a) i++
        seg = i + 1
      } else if (c === 0 && nul) {
        this.copy(seg, i)
        this.push(0xfffd)
        seg = i + 1
      }
    }
    this.copy(seg, end)
    return b0
  }

  private ltFrom(p: number): number {
    let n = this.nLt
    if (n < p) {
      n = this.input.indexOf('<', p)
      this.nLt = n = n < 0 ? this.len : n
    }
    return n
  }

  private ampFrom(p: number): number {
    let n = this.nAmp
    if (n < p) {
      n = this.input.indexOf('&', p)
      this.nAmp = n = n < 0 ? this.len : n
    }
    return n
  }

  private crFrom(p: number): number {
    let n = this.nCR
    if (n < p) {
      n = this.input.indexOf('\r', p)
      this.nCR = n = n < 0 ? this.len : n
    }
    return n
  }

  private nulFrom(p: number): number {
    let n = this.nNul
    if (n < p) {
      n = this.input.indexOf('\0', p)
      this.nNul = n = n < 0 ? this.len : n
    }
    return n
  }

  private at(p: number): number {
    return p < this.len ? this.input.charCodeAt(p) : -1
  }

  private eof(): number {
    this.pos = this.len
    return EOF
  }

  // ---- Text runs ----

  /** Emit a text run: input[start, end), or buffer[b0, bufLen) when b0 >= 0. */
  private emitText(start: number, end: number, b0: number): number {
    let ws = 0
    if (b0 < 0) {
      this.textStart = start
      this.textEnd = end
      this.textInBuf = false
      const s = this.input
      while (start + ws < end && isWs(s.charCodeAt(start + ws))) ws++
    } else {
      const e = this.bufLen
      this.textStart = b0
      this.textEnd = e
      this.textInBuf = true
      const b = this.buf
      while (b0 + ws < e && isWs(b[b0 + ws]!)) ws++
    }
    this.textWsLen = ws
    return CHARACTERS
  }

  private nullRun(p: number): number {
    const s = this.input
    const len = this.len
    let q = p + 1
    while (q < len && s.charCodeAt(q) === 0) q++
    this.textStart = p
    this.textEnd = q
    this.textInBuf = false
    this.textWsLen = 0
    this.pos = q
    return NULL
  }

  // Text that needs decoding (character references, lone CR -> LF, NUL ->
  // U+FFFD) goes to the buffer, but copying verbatim text there costs more
  // than an extra token once the stretch is long. So a buffered run absorbs
  // verbatim gaps of up to MAX_COPY units, and a verbatim run longer than
  // that ends where decoding starts. A CRLF at a run start begins a verbatim
  // run at the LF, so CRLF input stays mostly verbatim too.

  /** Data state run from `start`, scanning from `from` (past a literal "<" or "&"). */
  private dataText(start: number, from: number): number {
    const s = this.input
    const len = this.len
    let pos = from
    let seg = start
    let b0 = -1
    for (;;) {
      let stop = this.ltFrom(pos)
      let n = this.ampFrom(pos)
      if (n < stop) stop = n
      n = this.crFrom(pos)
      if (n < stop) stop = n
      n = this.nulFrom(pos)
      if (n < stop) stop = n
      if (b0 >= 0 && stop - seg > MAX_COPY) break
      pos = stop
      if (pos >= len) break
      const c = s.charCodeAt(pos)
      if (c === 0x3c) {
        // Stop where markup() would take over; "<" is literal otherwise.
        const c1 = pos + 1 < len ? s.charCodeAt(pos + 1) : -1
        if (isAlpha(c1) || c1 === 0x21 || c1 === 0x3f || (c1 === 0x2f && pos + 2 < len)) break
        pos++
      } else if (c === 0x26) {
        const e = pos === this.refPos ? this.refEnd : this.charRef(pos, false)
        if (e < 0) {
          pos++
          continue
        }
        if (b0 < 0) {
          if (pos - start > MAX_COPY) {
            this.refPos = pos
            this.refEnd = e
            break
          }
          b0 = this.bufLen
        }
        this.copy(seg, pos)
        this.pushRef()
        pos = seg = e
      } else if (c === 0x0d) {
        if (b0 < 0) {
          if (pos - start > MAX_COPY) break
          b0 = this.bufLen
        }
        this.copy(seg, pos)
        this.push(0x0a)
        pos++
        if (pos < len && s.charCodeAt(pos) === 0x0a) pos++
        seg = pos
      } else {
        break // NUL: its own token
      }
    }
    this.pos = pos
    if (b0 < 0) return this.emitText(start, pos, -1)
    this.copy(seg, pos)
    return this.emitText(0, 0, b0)
  }

  /**
   * Decode a run of character references (if `amp`), CRs and (if `nul`)
   * NULs at p into the buffer. Returns NOT_MARKUP if nothing at p decodes.
   */
  private decodedRun(p: number, amp: boolean, nul: boolean): number {
    const s = this.input
    const len = this.len
    const b0 = this.bufLen
    let pos = p
    while (pos < len) {
      const c = s.charCodeAt(pos)
      if (c === 0x26 && amp) {
        const e = pos === this.refPos ? this.refEnd : this.charRef(pos, false)
        if (e < 0) break
        this.pushRef()
        pos = e
      } else if (c === 0x0d) {
        this.push(0x0a)
        pos++
        if (pos < len && s.charCodeAt(pos) === 0x0a) pos++
      } else if (c === 0 && nul) {
        this.push(0xfffd)
        pos++
      } else {
        break
      }
    }
    if (pos === p) return NOT_MARKUP
    this.pos = pos
    return this.emitText(0, 0, b0)
  }

  private data(): number {
    const s = this.input
    const pos = this.pos
    if (pos >= this.len) return EOF
    const c = s.charCodeAt(pos)
    if (c === 0x3c) {
      const k = this.markup(pos)
      if (k !== NOT_MARKUP) return k
      return this.dataText(pos, pos + 1)
    }
    if (c === 0x0d && pos + 1 < this.len && s.charCodeAt(pos + 1) === 0x0a) return this.dataText(pos + 1, pos + 1)
    if (c === 0) return this.nullRun(pos)
    return this.dataText(pos, pos)
  }

  /**
   * RCDATA, RAWTEXT and PLAINTEXT: verbatim runs up to an appropriate end tag
   * or EOF, split where decoding is needed (rare in these elements).
   */
  private rawText(): number {
    const s = this.input
    const len = this.len
    const state = this.state
    let start = this.pos
    if (start >= len) return EOF
    let pos = start
    let c = s.charCodeAt(start)
    if (c === 0x0d || c === 0 || (c === 0x26 && state === RCDATA)) {
      if (c === 0x0d && start + 1 < len && s.charCodeAt(start + 1) === 0x0a) {
        pos = ++start
      } else {
        const k = this.decodedRun(start, state === RCDATA, true)
        if (k !== NOT_MARKUP) return k
        pos++
      }
    }
    for (;;) {
      let stop = len
      if (state !== PLAINTEXT) {
        stop = this.ltFrom(pos)
        if (state === RCDATA) {
          const n = this.ampFrom(pos)
          if (n < stop) stop = n
        }
      }
      let n = this.crFrom(pos)
      if (n < stop) stop = n
      n = this.nulFrom(pos)
      if (n < stop) stop = n
      pos = stop
      if (pos >= len) break
      c = s.charCodeAt(pos)
      if (c === 0x3c) {
        if (this.isAppropriateEndTag(pos)) {
          if (pos > start) break
          return this.tag(pos + 2, true)
        }
        pos++
      } else if (c === 0x26) {
        const e = this.charRef(pos, false)
        if (e >= 0) {
          this.refPos = pos
          this.refEnd = e
          break
        }
        pos++
      } else {
        break // CR, NUL
      }
    }
    this.pos = pos
    return this.emitText(start, pos, -1)
  }

  /** Script data and its escaped / double-escaped substates, as one run. */
  private scriptData(): number {
    const s = this.input
    const len = this.len
    const start = this.pos
    let pos = start
    let seg = start
    let b0 = -1
    // 0 script data; 1-3 escaped (+dash, +dash dash); 4-6 double escaped (same).
    let sub = 0
    for (;;) {
      if (sub === 0) {
        let stop = this.ltFrom(pos)
        let n = this.crFrom(pos)
        if (n < stop) stop = n
        n = this.nulFrom(pos)
        if (n < stop) stop = n
        pos = stop
      }
      if (pos >= len) break
      let c = s.charCodeAt(pos)
      if (c === 0x0d || c === 0) {
        if (b0 < 0) b0 = this.bufLen
        this.copy(seg, pos)
        pos++
        if (c === 0x0d) {
          this.push(0x0a)
          if (pos < len && s.charCodeAt(pos) === 0x0a) pos++
        } else {
          this.push(0xfffd)
        }
        seg = pos
        // LF and NUL both act as "anything else" here.
        if (sub === 2 || sub === 3) sub = 1
        else if (sub === 5 || sub === 6) sub = 4
        continue
      }
      pos++
      if (sub === 0) {
        // c is "<"
        c = pos < len ? s.charCodeAt(pos) : -1
        if (c === 0x2f) {
          if (this.isAppropriateEndTag(pos - 1)) {
            if (pos - 1 > start) {
              pos--
              break
            }
            return this.tag(pos + 1, true)
          }
        } else if (c === 0x21) {
          pos++
          if (pos < len && s.charCodeAt(pos) === 0x2d) {
            pos++
            if (pos < len && s.charCodeAt(pos) === 0x2d) {
              pos++
              sub = 3
            }
          }
        }
      } else if (sub <= 3) {
        if (c === 0x2d) {
          sub = sub === 1 ? 2 : 3
        } else if (c === 0x3c) {
          sub = 1
          c = pos < len ? s.charCodeAt(pos) : -1
          if (c === 0x2f) {
            if (this.isAppropriateEndTag(pos - 1)) {
              if (pos - 1 > start) {
                pos--
                break
              }
              return this.tag(pos + 1, true)
            }
          } else if (isAlpha(c)) {
            const k = this.alphaRunEnd(pos)
            if (this.isScriptWord(pos, k)) sub = 4
            pos = k
          }
        } else if (c === 0x3e && sub === 3) {
          sub = 0
        } else {
          sub = 1
        }
      } else {
        if (c === 0x2d) {
          sub = sub === 4 ? 5 : 6
        } else if (c === 0x3c) {
          sub = 4
          if (pos < len && s.charCodeAt(pos) === 0x2f) {
            pos++
            const k = this.alphaRunEnd(pos)
            if (this.isScriptWord(pos, k)) sub = 1
            pos = k
          }
        } else if (c === 0x3e && sub === 6) {
          sub = 0
        } else {
          sub = 4
        }
      }
    }
    this.pos = pos
    if (pos === start) return EOF
    if (b0 >= 0) this.copy(seg, pos)
    return this.emitText(start, pos, b0)
  }

  private alphaRunEnd(p: number): number {
    const s = this.input
    const len = this.len
    while (p < len && isAlpha(s.charCodeAt(p))) p++
    return p
  }

  /** Script data double escape start/end: is input[p, k) "script", followed by whitespace, "/" or ">"? */
  private isScriptWord(p: number, k: number): boolean {
    if (k - p !== 6 || k >= this.len) return false
    const t = this.input.charCodeAt(k)
    if (!(isWs(t) || t === 0x2f || t === 0x3e)) return false
    const s = this.input
    const w = 'script'
    for (let i = 0; i < 6; i++) if ((s.charCodeAt(p + i) | 0x20) !== w.charCodeAt(i)) return false
    return true
  }

  /** At "</" (lt is the "<"): is an appropriate end tag name followed by whitespace, "/" or ">"? */
  private isAppropriateEndTag(lt: number): boolean {
    const L = this.lastStartLen
    if (L <= 0) return false
    const s = this.input
    const len = this.len
    let q = lt + 2
    if (q + L >= len || s.charCodeAt(lt + 1) !== 0x2f) return false
    const id = this.lastStartId
    const known = id !== 0 ? TAG_NAMES[id]! : ''
    for (let k = 0; k < L; k++, q++) {
      let c = s.charCodeAt(q)
      if ((c - 0x41) >>> 0 < 26) c += 0x20
      else if ((c - 0x61) >>> 0 >= 26) return false
      if (c !== (id !== 0 ? known.charCodeAt(k) : this.lastStartBuf[k])) return false
    }
    const t = s.charCodeAt(q)
    return isWs(t) || t === 0x2f || t === 0x3e
  }

  private cdataSection(): number {
    const s = this.input
    const len = this.len
    const start = this.pos
    if (start < len && s.charCodeAt(start) === 0) return this.nullRun(start)
    let end = s.indexOf(']]>', start)
    if (end < 0) end = len
    let pos = start
    let seg = start
    let b0 = -1
    for (;;) {
      let stop = end
      const cr = this.crFrom(pos)
      if (cr < stop) stop = cr
      const nul = this.nulFrom(pos)
      if (nul < stop) stop = nul
      pos = stop
      if (pos === end || s.charCodeAt(pos) === 0) break
      if (b0 < 0) b0 = this.bufLen
      this.copy(seg, pos)
      this.push(0x0a)
      pos++
      if (pos < len && s.charCodeAt(pos) === 0x0a) pos++
      seg = pos
    }
    if (pos === end && end < len) {
      this.pos = end + 3
      this.state = DATA
    } else {
      this.pos = pos
    }
    if (pos === start) return pos < len ? REDISPATCH : EOF
    if (b0 >= 0) this.copy(seg, pos)
    return this.emitText(start, pos, b0)
  }

  // ---- Character references ----

  /**
   * At "&": decode a character reference into refA/refB and return the
   * position after it, or -1 if the "&" is literal (no reference, or the
   * attribute "historical reasons" rule applies).
   */
  private charRef(p: number, inAttr: boolean): number {
    const s = this.input
    const len = this.len
    this.refPos = -1
    let q = p + 1
    if (q >= len) return -1
    let c = s.charCodeAt(q)
    if (c === 0x23) return this.numericRef(q + 1)
    if (c >= 128) return -1
    let node = REF_ROOT[c]!
    if (node === 0) return -1
    let val = 0
    let end = -1
    q++
    for (;;) {
      const v = NODE_VALUE[node]!
      if (v !== 0) {
        val = v
        end = q
      }
      const first = NODE_FIRST[node]!
      const n = first + NODE_COUNT[node]!
      if (q >= len || first === n) break
      c = s.charCodeAt(q)
      let next = 0
      for (let i = first; i < n; i++) {
        const ch = NODE_CHAR[i]!
        if (ch >= c) {
          if (ch === c) next = i
          break
        }
      }
      if (next === 0) break
      node = next
      q++
    }
    if (end < 0) return -1
    if (inAttr && s.charCodeAt(end - 1) !== 0x3b && end < len) {
      c = s.charCodeAt(end)
      if (c === 0x3d || isAlnum(c)) return -1
    }
    const off = val >> 2
    this.refA = VALUES.charCodeAt(off)
    this.refB = (val & 3) === 2 ? VALUES.charCodeAt(off + 1) : -1
    return end
  }

  /** After "&#". */
  private numericRef(q: number): number {
    const s = this.input
    const len = this.len
    let code = 0
    let c = q < len ? s.charCodeAt(q) : -1
    if (c === 0x78 || c === 0x58) {
      q++
      c = q < len ? s.charCodeAt(q) : -1
      if (!(isDigit(c) || ((c | 0x20) - 0x61) >>> 0 < 6)) return -1
      for (;;) {
        let d: number
        if (isDigit(c)) d = c - 0x30
        else if (((c | 0x20) - 0x61) >>> 0 < 6) d = (c | 0x20) - 0x57
        else break
        code = code * 16 + d
        if (code > 0x10ffff) code = 0x110000
        q++
        c = q < len ? s.charCodeAt(q) : -1
      }
    } else if (isDigit(c)) {
      do {
        code = code * 10 + (c - 0x30)
        if (code > 0x10ffff) code = 0x110000
        q++
        c = q < len ? s.charCodeAt(q) : -1
      } while (isDigit(c))
    } else {
      return -1
    }
    if (c === 0x3b) q++
    if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) code = 0xfffd
    else if (code >= 0x80 && code <= 0x9f && C1_REMAP[code - 0x80] !== 0) code = C1_REMAP[code - 0x80]!
    if (code > 0xffff) {
      code -= 0x10000
      this.refA = 0xd800 | (code >> 10)
      this.refB = 0xdc00 | (code & 0x3ff)
    } else {
      this.refA = code
      this.refB = -1
    }
    return q
  }

  // ---- Markup ----

  /** At "<" in the data state. */
  private markup(pos: number): number {
    const c1 = this.at(pos + 1)
    if (isAlpha(c1)) return this.tag(pos + 1, false)
    if (c1 === 0x2f) {
      const c2 = this.at(pos + 2)
      if (isAlpha(c2)) return this.tag(pos + 2, true)
      if (c2 === 0x3e) {
        this.pos = pos + 3
        return REDISPATCH
      }
      if (c2 < 0) return NOT_MARKUP
      return this.bogusComment(pos + 2)
    }
    if (c1 === 0x21) return this.markupDeclaration(pos + 2)
    if (c1 === 0x3f) return this.processingInstruction(pos + 1)
    return NOT_MARKUP
  }

  /** Tag name state onwards; p is the first character of the name (ASCII alpha). */
  private tag(p: number, isEnd: boolean): number {
    const s = this.input
    const len = this.len
    let pos = p
    let h = 0
    let rewrite = false
    for (;;) {
      if (pos >= len) return this.eof()
      let c = s.charCodeAt(pos)
      if (c > 0x5a) {
        // fast path: lowercase letters and everything above
      } else if (c >= 0x41) {
        c += 0x20
        rewrite = true
      } else if (c === 0x3e || c === 0x2f || c === 0x20 || c === 0x0a || c === 0x09 || c === 0x0c || c === 0x0d) {
        break
      } else if (c === 0) {
        rewrite = true
      }
      h = (Math.imul(h, TAG_HASH_MUL) + c) | 0
      pos++
    }
    let id = TAG_HASH_TABLE[(h ^ (h >>> TAG_HASH_SHIFT)) & TAG_HASH_MASK]!
    if (id !== 0) {
      // The hash only proposes a candidate; verify it (natively when no case folding is needed).
      const name = TAG_NAMES[id]!
      const n = name.length
      if (n !== pos - p || !(rewrite || n <= 6 ? this.isTagName(name, p) : s.startsWith(name, p))) id = 0
    }
    this.tagId = id
    if (rewrite) {
      this.nameStart = this.bufLen
      this.copyName(p, pos)
      this.nameEnd = this.bufLen
      this.nameInBuf = true
    } else {
      this.nameStart = p
      this.nameEnd = pos
      this.nameInBuf = false
    }
    this.selfClosing = false
    this.attrCount = 0
    this.dupSetCount = 0

    let c = 0
    for (;;) {
      // Before attribute name state.
      for (;;) {
        if (pos >= len) return this.eof()
        c = s.charCodeAt(pos)
        if (!isWs(c)) break
        pos++
      }
      if (c === 0x3e) {
        pos++
        break
      }
      if (c === 0x2f) {
        // Self-closing start tag state.
        pos++
        if (pos >= len) return this.eof()
        if (s.charCodeAt(pos) === 0x3e) {
          this.selfClosing = true
          pos++
          break
        }
        continue
      }

      // Attribute name state. The first character is part of the name even if it is "=".
      const ns = pos
      rewrite = (c - 0x41) >>> 0 < 26 || c === 0
      pos++
      for (;;) {
        if (pos >= len) return this.eof()
        c = s.charCodeAt(pos)
        if (c > 0x5a) {
          // fast path
        } else if (c >= 0x41) {
          rewrite = true
        } else if (c === 0x3d || c === 0x3e || c === 0x2f || isWs(c)) {
          break
        } else if (c === 0) {
          rewrite = true
        }
        pos++
      }
      const ai = this.attrCount
      let b = ai * ATTR_STRIDE
      if (b + ATTR_STRIDE > this.attrs.length) {
        const g = new Int32Array(this.attrs.length * 2)
        g.set(this.attrs)
        this.attrs = g
      }
      const a = this.attrs
      if (rewrite) {
        a[b] = this.bufLen
        this.copyName(ns, pos)
        a[b + 1] = this.bufLen
        a[b + 4] = ATTR_NAME_IN_BUF
      } else {
        a[b] = ns
        a[b + 1] = pos
        a[b + 4] = 0
      }
      a[b + 2] = a[b + 3] = 0
      // A duplicate stays in the uncounted slot ai, which absorbs its value.
      if (ai === 0 || !this.isDuplicateAttr(ai)) this.attrCount = ai + 1

      // After attribute name state.
      while (isWs(c)) {
        if (++pos >= len) return this.eof()
        c = s.charCodeAt(pos)
      }
      if (c !== 0x3d) continue // "/", ">" or a new attribute: as before attribute name

      // Before attribute value state.
      pos++
      for (;;) {
        if (pos >= len) return this.eof()
        c = s.charCodeAt(pos)
        if (!isWs(c)) break
        pos++
      }
      if (c === 0x22 || c === 0x27) {
        const vs = pos + 1
        const ve = s.indexOf(c === 0x22 ? '"' : "'", vs)
        if (ve < 0) return this.eof()
        b += 2
        if (this.ampFrom(vs) >= ve && this.crFrom(vs) >= ve && this.nulFrom(vs) >= ve) {
          a[b] = vs
          a[b + 1] = ve
        } else {
          this.decodeAttrValue(vs, ve, b)
        }
        pos = ve + 1
        // After attribute value (quoted) state: every branch matches the
        // before attribute name state, including the missing-whitespace error.
        continue
      }
      if (c === 0x3e) {
        pos++
        break
      }
      // Attribute value (unquoted) state.
      const vs = pos
      let seg = vs
      let b0 = -1
      for (;;) {
        if (pos >= len) return this.eof()
        c = s.charCodeAt(pos)
        if (c > 0x3e) {
          pos++
        } else if (isWs(c) || c === 0x3e) {
          break
        } else if (c === 0x26) {
          const e = this.charRef(pos, true)
          if (e < 0) {
            pos++
            continue
          }
          if (b0 < 0) b0 = this.bufLen
          this.copy(seg, pos)
          this.pushRef()
          pos = seg = e
        } else if (c === 0) {
          if (b0 < 0) b0 = this.bufLen
          this.copy(seg, pos)
          this.push(0xfffd)
          seg = ++pos
        } else {
          pos++
        }
      }
      b += 2
      if (b0 < 0) {
        a[b] = vs
        a[b + 1] = pos
      } else {
        this.copy(seg, pos)
        a[b] = b0
        a[b + 1] = this.bufLen
        a[b + 2] = a[b + 2]! | ATTR_VALUE_IN_BUF
      }
      if (c === 0x3e) {
        pos++
        break
      }
    }

    this.pos = pos
    this.state = DATA
    if (isEnd) return END_TAG
    this.lastStartId = id
    const nl = this.nameEnd - this.nameStart
    this.lastStartLen = nl
    if (id === 0) {
      if (this.lastStartBuf.length < nl) this.lastStartBuf = new Uint16Array(nl * 2)
      if (this.nameInBuf) this.lastStartBuf.set(this.buf.subarray(this.nameStart, this.nameEnd))
      else for (let i = 0; i < nl; i++) this.lastStartBuf[i] = s.charCodeAt(p + i)
    }
    return START_TAG
  }

  /** Quoted attribute value input[vs, ve) that needs decoding; b indexes its value-start slot. */
  private decodeAttrValue(vs: number, ve: number, b: number): void {
    const s = this.input
    // Decoding never lengthens: every reference is at least as long as its value.
    if (this.bufLen + (ve - vs) > this.buf.length) this.grow(this.bufLen + (ve - vs))
    const buf = this.buf
    const b0 = this.bufLen
    let j = b0
    let pos = vs
    while (pos < ve) {
      const c = s.charCodeAt(pos)
      if (c > 0x26) {
        buf[j++] = c
        pos++
      } else if (c === 0x26) {
        const e = this.charRef(pos, true)
        if (e < 0) {
          buf[j++] = c
          pos++
        } else {
          buf[j++] = this.refA
          if (this.refB >= 0) buf[j++] = this.refB
          pos = e
        }
      } else if (c === 0x0d) {
        buf[j++] = 0x0a
        pos++
        if (pos < ve && s.charCodeAt(pos) === 0x0a) pos++
      } else {
        buf[j++] = c === 0 ? 0xfffd : c
        pos++
      }
    }
    this.bufLen = j
    const a = this.attrs
    a[b] = b0
    a[b + 1] = j
    a[b + 2] = a[b + 2]! | ATTR_VALUE_IN_BUF
  }

  /** Does input at `start` match `name` (same length), ASCII case-insensitively? */
  private isTagName(name: string, start: number): boolean {
    const s = this.input
    for (let i = 0; i < name.length; i++) {
      let c = s.charCodeAt(start + i)
      if ((c - 0x41) >>> 0 < 26) c += 0x20
      if (c !== name.charCodeAt(i)) return false
    }
    return true
  }

  private isDuplicateAttr(ai: number): boolean {
    if (ai >= DUP_SET_MIN) {
      const set = this.dupSet
      if (this.dupSetCount === 0) {
        set.clear()
        for (let j = 0; j < ai; j++) set.add(this.attrName(j))
        this.dupSetCount = ai
      }
      const name = this.attrName(ai)
      if (set.has(name)) return true
      set.add(name)
      return false
    }
    const a = this.attrs
    const b = ai * ATTR_STRIDE
    const ns = a[b]!
    const n = a[b + 1]! - ns
    const nb = (a[b + 4]! & ATTR_NAME_IN_BUF) !== 0
    for (let j = 0; j < ai * ATTR_STRIDE; j += ATTR_STRIDE) {
      const os = a[j]!
      if (a[j + 1]! - os !== n) continue
      const ob = (a[j + 4]! & ATTR_NAME_IN_BUF) !== 0
      let k = 0
      while (k < n && this.unitAt(os + k, ob) === this.unitAt(ns + k, nb)) k++
      if (k === n) return true
    }
    return false
  }

  private unitAt(i: number, inBuf: boolean): number {
    return inBuf ? this.buf[i]! : this.input.charCodeAt(i)
  }

  /** After "<!". */
  private markupDeclaration(p: number): number {
    const s = this.input
    const len = this.len
    if (p + 1 < len && s.charCodeAt(p) === 0x2d && s.charCodeAt(p + 1) === 0x2d) return this.comment(p + 2)
    if (p + 7 <= len) {
      if (s.startsWith('[CDATA[', p)) {
        if (this.cdataAllowed) {
          this.pos = p + 7
          this.state = CDATA_SECTION
          return REDISPATCH
        }
      } else if (this.matchesCaseless(p, 'doctype')) {
        return this.doctype(p + 7)
      }
    }
    return this.bogusComment(p)
  }

  private matchesCaseless(p: number, lower: string): boolean {
    const s = this.input
    if (p + lower.length > this.len) return false
    for (let i = 0; i < lower.length; i++) {
      let c = s.charCodeAt(p + i)
      if ((c - 0x41) >>> 0 < 26) c += 0x20
      if (c !== lower.charCodeAt(i)) return false
    }
    return true
  }

  /** Emit a comment whose data is input[start, end), preprocessed. */
  private emitComment(start: number, end: number, pos: number): number {
    const b0 = this.normalize(start, end, true)
    if (b0 < 0) {
      this.textStart = start
      this.textEnd = end
      this.textInBuf = false
    } else {
      this.textStart = b0
      this.textEnd = this.bufLen
      this.textInBuf = true
    }
    this.pos = pos
    this.state = DATA
    return COMMENT
  }

  /** Bogus comment state; data starts at p. */
  private bogusComment(p: number): number {
    let gt = this.input.indexOf('>', p)
    if (gt < 0) return this.emitComment(p, this.len, this.len)
    return this.emitComment(p, gt, gt + 1)
  }

  /**
   * Comment start state onwards; p follows "<!--". The comment data is
   * always input[p, x) where x trails the current position by the dashes
   * (and "!") the spec holds back, so only that count is tracked.
   */
  private comment(p: number): number {
    const s = this.input
    const len = this.len
    let pos = p
    // 0 start, 1 start dash, 2 comment, 3 lt, 4 lt bang, 5 lt bang dash,
    // 6 lt bang dash dash, 7 end dash, 8 end, 9 end bang
    let sub = 0
    for (;;) {
      if (pos >= len) {
        const held = sub === 1 || sub === 5 || sub === 7 ? 1 : sub === 6 || sub === 8 ? 2 : sub === 9 ? 3 : 0
        return this.emitComment(p, len - held, len)
      }
      const c = s.charCodeAt(pos)
      switch (sub) {
        case 0:
          if (c === 0x2d) {
            sub = 1
            pos++
          } else if (c === 0x3e) {
            return this.emitComment(p, p, pos + 1)
          } else {
            sub = 2
          }
          break
        case 1:
          if (c === 0x2d) {
            sub = 8
            pos++
          } else if (c === 0x3e) {
            return this.emitComment(p, p, pos + 1)
          } else {
            sub = 2
          }
          break
        case 2: {
          // Skip to the next "<" or "-".
          while (pos < len) {
            const d = s.charCodeAt(pos)
            if (d === 0x3c || d === 0x2d) break
            pos++
          }
          if (pos >= len) break
          sub = s.charCodeAt(pos) === 0x3c ? 3 : 7
          pos++
          break
        }
        case 3:
          if (c === 0x21) {
            sub = 4
            pos++
          } else if (c === 0x3c) {
            pos++
          } else {
            sub = 2
          }
          break
        case 4:
          if (c === 0x2d) {
            sub = 5
            pos++
          } else {
            sub = 2
          }
          break
        case 5:
          if (c === 0x2d) {
            sub = 6
            pos++
          } else {
            sub = 7
          }
          break
        case 6:
          sub = 8
          break
        case 7:
          if (c === 0x2d) {
            sub = 8
            pos++
          } else {
            sub = 2
          }
          break
        case 8:
          if (c === 0x3e) return this.emitComment(p, pos - 2, pos + 1)
          if (c === 0x21) {
            sub = 9
            pos++
          } else if (c === 0x2d) {
            pos++
          } else {
            sub = 2
          }
          break
        default:
          if (c === 0x2d) {
            sub = 7
            pos++
          } else if (c === 0x3e) {
            return this.emitComment(p, pos - 3, pos + 1)
          } else {
            sub = 2
          }
      }
    }
  }

  /** p is at the "?" of "<?". */
  private processingInstruction(p: number): number {
    const s = this.input
    const len = this.len
    let c = this.at(p + 1)
    if (c < 0) return this.eof()
    if (!(isAlpha(c) || c === 0x5f)) return this.bogusComment(p)
    let k = p + 1
    for (;;) {
      if (++k >= len) return this.eof()
      c = s.charCodeAt(k)
      if (!(isAlnum(c) || c === 0x2d || c === 0x5f)) break
    }
    if (!(isWs(c) || c === 0x3f || c === 0x3e)) return this.bogusComment(p)
    const tl = k - p - 1
    if ((tl === 3 || tl === 14) && this.matchesCaseless(p + 1, tl === 3 ? 'xml' : 'xml-stylesheet')) {
      return this.bogusComment(p)
    }
    this.nameStart = p + 1
    this.nameEnd = k
    this.nameInBuf = false
    while (k < len && isWs(s.charCodeAt(k))) k++
    const gt = s.indexOf('>', k)
    if (gt < 0) return this.eof()
    // The processing instruction data state drops exactly one "?" before ">".
    const end = gt > k && s.charCodeAt(gt - 1) === 0x3f ? gt - 1 : gt
    const b0 = this.normalize(k, end, false)
    if (b0 < 0) {
      this.textStart = k
      this.textEnd = end
      this.textInBuf = false
    } else {
      this.textStart = b0
      this.textEnd = this.bufLen
      this.textInBuf = true
    }
    this.pos = gt + 1
    this.state = DATA
    return PROCESSING_INSTRUCTION
  }

  // ---- DOCTYPE (rare: a straightforward transcription of the spec states) ----

  private emitDoctype(pos: number, forceQuirks: boolean): number {
    if (forceQuirks) this.forceQuirks = true
    this.pos = pos
    this.state = DATA
    return DOCTYPE
  }

  /** DOCTYPE state; p follows "<!DOCTYPE". */
  private doctype(p: number): number {
    const s = this.input
    const len = this.len
    this.nameStart = -1
    this.nameEnd = -1
    this.nameInBuf = false
    this.publicStart = this.publicEnd = this.systemStart = this.systemEnd = -1
    this.publicInBuf = this.systemInBuf = false
    this.forceQuirks = false
    let pos = p
    if (pos >= len) return this.emitDoctype(len, true)
    if (isWs(s.charCodeAt(pos))) pos++
    // Before DOCTYPE name state.
    while (pos < len && isWs(s.charCodeAt(pos))) pos++
    if (pos >= len) return this.emitDoctype(len, true)
    if (s.charCodeAt(pos) === 0x3e) return this.emitDoctype(pos + 1, true)
    // DOCTYPE name state.
    const ns = pos
    let rewrite = false
    let c = s.charCodeAt(pos)
    for (;;) {
      if ((c - 0x41) >>> 0 < 26 || c === 0) rewrite = true
      if (++pos >= len) break
      c = s.charCodeAt(pos)
      if (isWs(c) || c === 0x3e) break
    }
    if (rewrite) {
      this.nameStart = this.bufLen
      this.copyName(ns, pos)
      this.nameEnd = this.bufLen
      this.nameInBuf = true
    } else {
      this.nameStart = ns
      this.nameEnd = pos
    }
    if (pos >= len) return this.emitDoctype(len, true)
    if (c === 0x3e) return this.emitDoctype(pos + 1, false)
    // After DOCTYPE name state.
    while (pos < len && isWs(s.charCodeAt(pos))) pos++
    if (pos >= len) return this.emitDoctype(len, true)
    if (s.charCodeAt(pos) === 0x3e) return this.emitDoctype(pos + 1, false)
    let system: boolean
    if (this.matchesCaseless(pos, 'public')) system = false
    else if (this.matchesCaseless(pos, 'system')) system = true
    else return this.bogusDoctype(pos, true)
    pos += 6
    // After DOCTYPE public/system keyword state, then before identifier.
    for (let id = 0; ; id++) {
      if (pos >= len) return this.emitDoctype(len, true)
      while (pos < len && isWs(s.charCodeAt(pos))) pos++
      if (pos >= len) return this.emitDoctype(len, true)
      c = s.charCodeAt(pos)
      if (c === 0x3e) {
        // Missing identifier after a keyword forces quirks; after the public
        // identifier, ">" just ends the token.
        return this.emitDoctype(pos + 1, id === 0)
      }
      if (c !== 0x22 && c !== 0x27) return this.bogusDoctype(pos, true)
      // DOCTYPE identifier (quoted) state.
      const vs = pos + 1
      let ve = vs
      let d = 0
      while (ve < len && (d = s.charCodeAt(ve)) !== c && d !== 0x3e) ve++
      const b0 = this.normalize(vs, ve, true)
      const start = b0 < 0 ? vs : b0
      const end = b0 < 0 ? ve : this.bufLen
      if (system) {
        this.systemStart = start
        this.systemEnd = end
        this.systemInBuf = b0 >= 0
      } else {
        this.publicStart = start
        this.publicEnd = end
        this.publicInBuf = b0 >= 0
      }
      if (ve >= len) return this.emitDoctype(len, true)
      if (d === 0x3e) return this.emitDoctype(ve + 1, true)
      pos = ve + 1
      if (system) break
      // After DOCTYPE public identifier: only a system identifier, or ">", may follow.
      system = true
    }
    // After DOCTYPE system identifier state.
    while (pos < len && isWs(s.charCodeAt(pos))) pos++
    if (pos >= len) return this.emitDoctype(len, true)
    if (s.charCodeAt(pos) === 0x3e) return this.emitDoctype(pos + 1, false)
    return this.bogusDoctype(pos, false)
  }

  private bogusDoctype(pos: number, forceQuirks: boolean): number {
    const gt = this.input.indexOf('>', pos)
    return this.emitDoctype(gt < 0 ? this.len : gt + 1, forceQuirks)
  }
}
