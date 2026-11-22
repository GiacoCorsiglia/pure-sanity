// The HTML tokenizer (HTML §13.2.5), with input stream preprocessing
// (§13.2.3.5), as a pull tokenizer (docs/DESIGN.md, "Token interface"):
// next() returns a token type and leaves the token in fields, overwritten
// by the next call. Character data is a range of `input`, or a decoded
// string when it isn't verbatim. Names are ids (../names/table.ts). Parse
// errors are not reported.
//
// The content states (data, RCDATA, RAWTEXT, script data and its escape
// states, PLAINTEXT, CDATA) persist between calls in `state`; a tag,
// comment, doctype or processing instruction is consumed whole by one call,
// from its "<" to its end.

import { ATTR_NAMES } from '../names/attrs.ts'
import { hashStep, NameTable, nameUnit } from '../names/table.ts'
import { TAG_NAMES } from '../names/tags.ts'
import { canonicalRef, decodeAttr, decodeRaw } from './canon.ts'
import { matchReference, type RefMatch } from './entities.ts'

// ---- Token types ----

export const CHARS = 1
export const START_TAG = 2
export const END_TAG = 3
export const COMMENT = 4
export const DOCTYPE = 5
export const PI = 6
export const EOF = 7

// ---- Content states (the ones the tree builder can set) ----

export const DATA = 0
export const RCDATA = 1
export const RAWTEXT = 2
export const SCRIPT_DATA = 3
export const PLAINTEXT = 4
export const CDATA_SECTION = 5
// Script data's escape states (internal).
const SCRIPT_ESCAPED = 6
const SCRIPT_DOUBLE_ESCAPED = 7
const AT_EOF = 8

/** Int32 slots per attribute record in `attrs`: name id, value start, value end, value index in `attrValues` + 1 (0: verbatim; RAW_VALUE: a raw range, ./canon.ts; REFS_VALUE: a range with other references). */
export const ATTR_STRIDE = 4
export const RAW_VALUE = -1
/** Slot 3: the value is its range, read through its references (./canon.ts, decodeAttr). */
export const REFS_VALUE = -2

/** `s` with U+0000 as U+FFFD and CRLF and CR as LF (for data the tokenizer returns as a string). */
export function clean(s: string): string {
  return s.includes('\0') ? s.replace(NUL_OR_CR, (m) => (m === '\0' ? '\ufffd' : '\n')) : s.replace(CRS, '\n')
}
const NUL_OR_CR = /\0|\r\n?/g
const CRS = /\r\n?/g

/** Whether `s` at `p` is `word` (lowercase letters), ASCII case-insensitively. */
function asciiCaseless(s: string, p: number, word: string): boolean {
  for (let i = 0; i < word.length; i++) if ((s.charCodeAt(p + i) | 0x20) !== word.charCodeAt(i)) return false
  return true
}

const isAlpha = (c: number): boolean => (c | 0x20) >= 0x61 && (c | 0x20) <= 0x7a
const isWs = (c: number): boolean => c === 0x20 || c === 0x0a || c === 0x09 || c === 0x0c || c === 0x0d

export class Tokenizer {
  /**
   * The input, not preprocessed: a CR, or a CRLF, is an LF wherever it is
   * read (§13.2.3.5). It is whitespace in tags, and data that has one is
   * returned as a string with it as LF (and as raw text, ./canon.ts).
   */
  input = ''
  private len = 0
  private pos = 0
  /** The content state (DATA, RCDATA, …); the tree builder sets it after start tags. */
  state = DATA
  /** Whether the adjusted current node is not in the HTML namespace: `<![CDATA[` starts a CDATA section. The tree builder keeps it current. */
  cdataAllowed = false

  readonly tagNames = new NameTable(TAG_NAMES)
  readonly attrNames = new NameTable(ATTR_NAMES)
  /** The last start tag's name id, for "appropriate end tag"; -1 for none. */
  lastStartTag = -1

  // ---- The current token ----

  type = 0
  /** CHARS, COMMENT, PI data: a range of `input` when `text` is null. */
  start = 0
  end = 0
  text: string | null = null
  /** CHARS: `text` is the decoding of input[start, end) as raw text (./canon.ts): a character reference, or a run with a CR. */
  canon = false
  /** CHARS: the run is U+0000 characters, in the data state (the tree builder has rules for them). */
  nul = false
  /** START_TAG, END_TAG: the name's id in `tagNames`. */
  nameId = 0
  selfClosing = false
  /** START_TAG: `attrCount` records of ATTR_STRIDE slots. */
  attrs = new Int32Array(16 * ATTR_STRIDE)
  attrCount = 0
  /** Decoded attribute values (a record's slot 3 is its index + 1). */
  attrValues: string[] = []
  /** How many of `attrValues` are the current tag's (the rest are stale). */
  private attrValueCount = 0
  /** DOCTYPE. */
  doctypeName: string | null = null
  publicId: string | null = null
  systemId: string | null = null
  forceQuirks = false
  /** PI: the target. */
  piTarget = ''

  /** Duplicate attributes: seen[id] === stamp means the id is on the current tag. */
  private seen = new Int32Array(256)
  private stamp = 0
  private readonly ref: RefMatch = { end: 0, value: '', code: -1 }
  // The next "<", "&" and U+0000 at or after the position each was last
  // looked up from (len: none), so scans use indexOf and never rescan.
  private nextLt = -1
  private nextAmp = -1
  private nextNul = -1
  private nextCr = -1

  private lt(p: number): number {
    if (this.nextLt < p) {
      const i = this.input.indexOf('<', p)
      this.nextLt = i < 0 ? this.len : i
    }
    return this.nextLt
  }

  private amp(p: number): number {
    if (this.nextAmp < p) {
      const i = this.input.indexOf('&', p)
      this.nextAmp = i < 0 ? this.len : i
    }
    return this.nextAmp
  }

  private crAt(p: number): number {
    if (this.nextCr < p) {
      const i = this.input.indexOf('\r', p)
      this.nextCr = i < 0 ? this.len : i
    }
    return this.nextCr
  }

  private nul0(p: number): number {
    if (this.nextNul < p) {
      const i = this.input.indexOf('\0', p)
      this.nextNul = i < 0 ? this.len : i
    }
    return this.nextNul
  }

  /** The next "<", "&" or U+0000 at or after `p` (len: none). */
  private dataEnd(p: number): number {
    if (this.len - p < 32) {
      // Short: one loop beats three searches.
      const s = this.input
      for (; p < this.len; p++) {
        const d = s.charCodeAt(p)
        if (d === 0x3c || d === 0x26 || d === 0) return p
      }
      return p
    }
    let q = this.lt(p)
    const a = this.amp(p)
    if (a < q) q = a
    const z = this.nul0(p)
    return z < q ? z : q
  }

  /** Starts tokenizing `input`, in the data state. */
  reset(input: string): void {
    this.input = input
    this.len = this.input.length
    this.pos = 0
    this.state = DATA
    this.cdataAllowed = false
    this.lastStartTag = -1
    this.nextLt = this.nextAmp = this.nextNul = this.nextCr = -1
    this.tagNames.reset()
    this.attrNames.reset()
    // A flood of attributes grew these; drop them.
    if (this.attrs.length > 4096 * ATTR_STRIDE) this.attrs = new Int32Array(16 * ATTR_STRIDE)
    if (this.seen.length > 65536) this.seen = new Int32Array(256)
    this.attrValues.length = 0
    this.attrValueCount = 0
  }

  /** The current token's data (CHARS, COMMENT, PI) as a string. */
  data(): string {
    return this.text ?? this.input.slice(this.start, this.end)
  }

  /** The value of attribute record `i` of the current tag. */
  attrValue(i: number): string {
    const o = i * ATTR_STRIDE
    const d = this.attrs[o + 3]!
    if (d === RAW_VALUE) return decodeRaw(this.input, this.attrs[o + 1]!, this.attrs[o + 2]!)
    if (d === REFS_VALUE) return decodeAttr(this.input, this.attrs[o + 1]!, this.attrs[o + 2]!)
    return d !== 0 ? this.attrValues[d - 1]! : this.input.slice(this.attrs[o + 1]!, this.attrs[o + 2]!)
  }

  // ---- Emitting ----

  private chars(start: number, end: number): number {
    this.start = start
    this.end = end
    this.canon = false
    if (this.crAt(start) < end) {
      // A run with a CR is a string (CR and CRLF as LF). In the data and
      // RCDATA states its range is raw text too (./canon.ts), which reads
      // CR so; in the others, no range holds a CR.
      this.text = clean(this.input.slice(start, end))
      this.canon = this.state === DATA || this.state === RCDATA
    } else this.text = null
    this.nul = false
    return (this.type = CHARS)
  }

  private decoded(text: string): number {
    this.text = text
    this.canon = false
    this.nul = false
    return (this.type = CHARS)
  }

  private eof(): number {
    this.state = AT_EOF
    this.pos = this.len
    return (this.type = EOF)
  }

  /** The next token. */
  next(): number {
    const s = this.input
    const len = this.len
    let p = this.pos
    switch (this.state) {
      case DATA: {
        if (p >= len) return this.eof()
        const c = s.charCodeAt(p)
        if (c === 0x3c) return this.tagOpen(p)
        if (c === 0x26) return this.reference(p, DATA)
        if (c === 0) {
          let q = p + 1
          while (q < len && s.charCodeAt(q) === 0) q++
          this.pos = q
          this.chars(p, q)
          this.nul = true
          return CHARS
        }
        const q = this.dataEnd(p + 1)
        this.pos = q
        return this.chars(p, q)
      }
      case RCDATA:
      case RAWTEXT: {
        if (p >= len) return this.eof()
        const rc = this.state === RCDATA
        const c = s.charCodeAt(p)
        if (c === 0) {
          this.pos = p + 1
          return this.decoded('�')
        }
        if (c === 0x26 && rc) return this.reference(p, RCDATA)
        if (c === 0x3c) {
          const t = this.endTagIn(p)
          if (t !== 0) return t
          // "</" and any letters are text; go on scanning after them.
        }
        let q = p + 1
        while (q < len) {
          const d = s.charCodeAt(q)
          if (d === 0x3c || d === 0 || (d === 0x26 && rc)) break
          q++
        }
        this.pos = q
        return this.chars(p, q)
      }
      case SCRIPT_DATA:
      case SCRIPT_ESCAPED:
      case SCRIPT_DOUBLE_ESCAPED:
        return this.scriptData(p)
      case PLAINTEXT: {
        if (p >= len) return this.eof()
        if (s.charCodeAt(p) === 0) {
          this.pos = p + 1
          return this.decoded('�')
        }
        let q = s.indexOf('\0', p)
        if (q < 0) q = len
        this.pos = q
        return this.chars(p, q)
      }
      case CDATA_SECTION: {
        if (p >= len) return this.eof()
        const e = s.indexOf(']]>', p)
        const end = e < 0 ? len : e
        if (p === end) {
          this.state = DATA
          this.pos = e + 3
          return this.next()
        }
        // U+0000s are their own runs, as in the data state: foreign content turns them into U+FFFD.
        if (s.charCodeAt(p) === 0) {
          let q = p + 1
          while (q < end && s.charCodeAt(q) === 0) q++
          this.pos = q
          this.chars(p, q)
          this.nul = true
          return CHARS
        }
        const z = this.nul0(p)
        const q = z < end ? z : end
        this.pos = q
        return this.chars(p, q)
      }
      default:
        return this.eof()
    }
  }

  // ---- Character references ----

  /** A character reference in the data or RCDATA state at `p` ("&"). */
  private reference(p: number, state: number): number {
    matchReference(this.input, p, false, this.ref)
    if (this.ref.end < 0) {
      // A literal "&": text up to the next special character.
      const q = this.dataEnd(p + 1)
      this.pos = q
      return this.chars(p, q)
    }
    this.pos = this.ref.end
    this.state = state
    this.decoded(this.ref.value)
    this.canon = true
    this.start = p
    this.end = this.ref.end
    return CHARS
  }

  // ---- Tag open, end tag open, markup declarations (data state) ----

  /** The tag open state at `p` ("<"). */
  private tagOpen(p: number): number {
    const s = this.input
    const len = this.len
    const c = p + 1 < len ? s.charCodeAt(p + 1) : -1
    if (isAlpha(c)) return this.tag(p + 1, false)
    if (c === 0x2f /* / */) {
      const d = p + 2 < len ? s.charCodeAt(p + 2) : -1
      if (isAlpha(d)) return this.tag(p + 2, true)
      if (d === 0x3e /* > */) {
        this.pos = p + 3
        return this.next()
      }
      if (d < 0) {
        this.pos = len
        return this.chars(p, len)
      }
      return this.bogusComment(p + 2)
    }
    if (c === 0x21 /* ! */) return this.markupDeclaration(p + 2)
    if (c === 0x3f /* ? */) return this.processingInstruction(p + 1)
    // A lone "<": text, with what follows it.
    let q = p + 1
    while (q < len) {
      const d = s.charCodeAt(q)
      if (d === 0x3c || d === 0x26 || d === 0) break
      q++
    }
    this.pos = q
    return this.chars(p, q)
  }

  /** The markup declaration open state; `p` follows "<!". */
  private markupDeclaration(p: number): number {
    const s = this.input
    if (s.startsWith('--', p)) return this.comment(p + 2)
    if (p + 7 <= this.len && asciiCaseless(s, p, 'doctype')) return this.doctype(p + 7)
    if (this.cdataAllowed && s.startsWith('[CDATA[', p)) {
      this.pos = p + 7
      this.state = CDATA_SECTION
      return this.next()
    }
    return this.bogusComment(p)
  }

  /** The bogus comment state from `p`: data to the next ">". */
  private bogusComment(p: number): number {
    const s = this.input
    let e = s.indexOf('>', p)
    this.pos = e < 0 ? this.len : e + 1
    if (e < 0) e = this.len
    this.commentData(p, e, this.nul0(p) < e)
    this.state = DATA
    return (this.type = COMMENT)
  }

  private commentData(start: number, end: number, hasNul: boolean): void {
    this.start = start
    this.end = end
    this.text = hasNul || this.crAt(start) < end ? clean(this.input.slice(start, end)) : null
  }

  /** The comment start state; `p` follows "<!--". */
  private comment(p: number): number {
    const s = this.input
    const len = this.len
    const start = p
    let end = p // the end of the data appended so far
    let c = p < len ? s.charCodeAt(p) : -1
    // Comment start and comment start dash.
    if (c === 0x3e) return this.emitComment(start, end, false, p + 1)
    if (c === 0x2d) {
      p++
      c = p < len ? s.charCodeAt(p) : -1
      if (c === 0x3e) return this.emitComment(start, end, false, p + 1)
      if (c < 0) return this.emitComment(start, end, false, len)
      if (c === 0x2d) return this.commentBody(start, end, p + 1, false, true)
      end = p // append "-", reconsume in the comment state
    }
    return this.commentBody(start, end, p, false)
  }

  /**
   * The comment state at `p` (or, with `atEnd`, the comment end state, with
   * "--" consumed and not appended), with data `input[start, end)` appended
   * so far. One loop, so that a run of "--!" doesn't recurse per run.
   */
  private commentBody(start: number, end: number, p: number, nul: boolean, atEnd = false): number {
    const s = this.input
    const len = this.len
    for (;;) {
      if (p >= len) return this.emitComment(start, end, nul, len)
      const c = s.charCodeAt(p)
      if (atEnd) {
        if (c === 0x3e) return this.emitComment(start, end, nul, p + 1)
        if (c === 0x21) {
          // Comment end bang.
          p++
          if (p >= len) return this.emitComment(start, end, nul, len)
          const d = s.charCodeAt(p)
          if (d === 0x3e) return this.emitComment(start, end, nul, p + 1)
          end = p // append "--!"
          atEnd = false
          if (d === 0x2d) {
            // Comment end dash.
            p++
            if (p >= len) return this.emitComment(start, end, nul, len)
            if (s.charCodeAt(p) === 0x2d) {
              p++
              atEnd = true
              continue
            }
            end = p
          }
          continue
        }
        if (c === 0x2d) {
          // Append one "-" of the three.
          end = p - 1
          p++
          continue
        }
        end = p // append "--", reconsume in the comment state
        atEnd = false
        continue
      }
      if (c === 0x2d) {
        // Comment end dash.
        p++
        if (p >= len) return this.emitComment(start, end, nul, len)
        if (s.charCodeAt(p) === 0x2d) {
          p++
          atEnd = true
          continue
        }
        end = p // append "-", reconsume in the comment state
        continue
      }
      if (c === 0) nul = true
      if (c === 0x3c) {
        // Comment less-than sign: "<" and any "!" and "<" are appended.
        end = ++p
        if (p < len && s.charCodeAt(p) === 0x21) {
          end = ++p
          // Comment less-than sign bang dash, dash dash: reconsume in comment end dash / comment end.
          if (p < len && s.charCodeAt(p) === 0x2d) {
            p++
            if (p < len && s.charCodeAt(p) === 0x2d) {
              p++
              atEnd = true
              continue
            }
            // Comment end dash with the "-" consumed.
            if (p >= len) return this.emitComment(start, end, nul, len)
            end = p
            continue
          }
        }
        continue
      }
      end = ++p
    }
  }

  private emitComment(start: number, end: number, nul: boolean, next: number): number {
    this.pos = next
    this.state = DATA
    this.commentData(start, end, nul && this.input.slice(start, end).includes('\0'))
    return (this.type = COMMENT)
  }

  // ---- Tags ----

  /**
   * A tag whose name starts at `p` (a letter), through its ">": the tag name
   * state and the attribute states. At EOF in the tag, nothing is emitted.
   */
  private tag(p: number, isEnd: boolean): number {
    const s = this.input
    const len = this.len
    // Tag name.
    const nameStart = p
    let h = 0
    let fold = false
    for (;;) {
      if (p >= len) return this.eof()
      let c = s.charCodeAt(p)
      if (c > 0x5a) {
        // Lower case letters and most of what is past them: as they are.
      } else if (c >= 0x41) {
        c += 0x20
        fold = true
      } else if (isWs(c) || c === 0x2f || c === 0x3e) break
      else if (c === 0) {
        c = 0xfffd
        fold = true
      }
      h = hashStep(h, c)
      p++
    }
    this.nameId = this.tagNames.idOf(s, nameStart, p, h, fold)
    return this.tagRest(p, isEnd)
  }

  /** From the tag name's end (at `p`) to the tag's ">": attributes and the self-closing flag. */
  private tagRest(p: number, isEnd: boolean): number {
    const s = this.input
    const len = this.len
    this.selfClosing = false
    this.attrCount = 0
    this.attrValueCount = 0
    const stamp = ++this.stamp
    if (stamp > 0x3fffffff) {
      this.seen.fill(0)
      this.stamp = 1
    }
    let c = 0
    for (;;) {
      // Before attribute name.
      for (;;) {
        if (p >= len) return this.eof()
        c = s.charCodeAt(p)
        if (!isWs(c)) break
        p++
      }
      if (c === 0x3e) {
        this.pos = p + 1
        return this.emitTag(isEnd)
      }
      if (c === 0x2f) {
        // Self-closing start tag state.
        p++
        if (p >= len) return this.eof()
        if (s.charCodeAt(p) === 0x3e) {
          this.selfClosing = true
          this.pos = p + 1
          return this.emitTag(isEnd)
        }
        continue // reconsume in before attribute name
      }
      // Attribute name: the first character is part of it even when it is "=".
      const nameStart = p
      let fold = (c >= 0x41 && c <= 0x5a) || c === 0
      let h = hashStep(0, nameUnit(c))
      p++
      for (;;) {
        if (p >= len) return this.eof()
        c = s.charCodeAt(p)
        let u = c
        if (c > 0x5a) {
          // As it is.
        } else if (c >= 0x41) {
          u += 0x20
          fold = true
        } else if (isWs(c) || c === 0x2f || c === 0x3e || c === 0x3d) break
        else if (c === 0) {
          u = 0xfffd
          fold = true
        }
        h = hashStep(h, u)
        p++
      }
      const id = this.attrNames.idOf(s, nameStart, p, h, fold)
      // After attribute name.
      while (isWs(c)) {
        p++
        if (p >= len) return this.eof()
        c = s.charCodeAt(p)
      }
      let vStart = p
      let vEnd = p
      let decoded: string | null = null
      // While the value is canonical (./canon.ts), references are left in place; raw: some were.
      let canon = true
      let raw = false
      // The value is a range with references that are not all canonical (REFS_VALUE).
      let refs = false
      if (c === 0x3d) {
        // Before attribute value.
        p++
        for (;;) {
          if (p >= len) return this.eof()
          c = s.charCodeAt(p)
          if (!isWs(c)) break
          p++
        }
        if (c === 0x22 || c === 0x27) {
          // Quoted.
          const quote = c
          p++
          vStart = p
          let seg = p
          const close = s.indexOf(quote === 0x22 ? '"' : "'", p)
          if (close < 0) return this.eof()
          // Verbatim unless an "&" or U+0000 comes before the quote.
          if (this.amp(p) > close && this.nul0(p) > close && this.crAt(p) > close) p = close
          for (;;) {
            c = s.charCodeAt(p)
            if (c === quote) break
            if (c === 0x26) {
              matchReference(s, p, true, this.ref)
              if (this.ref.end >= 0) {
                if (canon) {
                  const k = canonicalRef(s, p, true)
                  if (k !== 0 && k === this.ref.end - p) {
                    raw = true
                    p += k
                    continue
                  }
                  canon = false
                  if (this.nul0(p) > close && this.crAt(p) > close) {
                    refs = true
                    p = close
                    break
                  }
                  if (raw) {
                    decoded = decodeRaw(s, seg, p)
                    seg = p
                  }
                }
                decoded = (decoded ?? '') + s.slice(seg, p) + this.ref.value
                p = seg = this.ref.end
                continue
              }
            }
            if (canon && (c === 0x26 || c === 0 || c === 0x0d || c === 0x3c || c === 0x3e || c === 0xa0 || c === 0x22)) {
              canon = false
              if (c !== 0 && c !== 0x0d && this.nul0(p) > close && this.crAt(p) > close) {
                // The rest needs no string: read through its references when used.
                refs = raw || this.amp(p) < close
                p = close
                break
              }
              if (raw) {
                decoded = decodeRaw(s, seg, p)
                seg = p
              }
            }
            if (c === 0) {
              decoded = (decoded ?? '') + s.slice(seg, p) + '�'
              seg = ++p
              continue
            }
            if (c === 0x0d) {
              decoded = (decoded ?? '') + s.slice(seg, p) + '\n'
              if (s.charCodeAt(++p) === 0x0a) p++
              seg = p
              continue
            }
            p++
          }
          vEnd = p
          if (decoded !== null) decoded += s.slice(seg, p)
          p++
          // After attribute value (quoted).
          if (p >= len) return this.eof()
          c = s.charCodeAt(p)
          if (!(isWs(c) || c === 0x2f || c === 0x3e)) {
            // Missing whitespace between attributes: reconsume in before attribute name.
          }
        } else if (c === 0x3e) {
          // Missing value: the attribute's value is empty, and the tag ends.
        } else {
          // Unquoted.
          vStart = p
          let seg = p
          for (;;) {
            if (p >= len) return this.eof()
            c = s.charCodeAt(p)
            if (isWs(c) || c === 0x3e) break
            if (c === 0x26) {
              matchReference(s, p, true, this.ref)
              if (this.ref.end >= 0) {
                if (canon) {
                  const k = canonicalRef(s, p, true)
                  if (k !== 0 && k === this.ref.end - p) {
                    raw = true
                    p += k
                    continue
                  }
                  canon = false
                  if (raw) {
                    decoded = decodeRaw(s, seg, p)
                    seg = p
                  }
                }
                decoded = (decoded ?? '') + s.slice(seg, p) + this.ref.value
                p = seg = this.ref.end
                continue
              }
            }
            if (canon && (c === 0x26 || c === 0 || c === 0x3c || c === 0xa0 || c === 0x22)) {
              canon = false
              if (raw) {
                decoded = decodeRaw(s, seg, p)
                seg = p
              }
            }
            if (c === 0) {
              decoded = (decoded ?? '') + s.slice(seg, p) + '�'
              seg = ++p
              continue
            }
            p++
          }
          vEnd = p
          if (decoded !== null) decoded += s.slice(seg, p)
        }
      }
      this.addAttr(id, vStart, vEnd, decoded, decoded !== null ? 0 : refs ? REFS_VALUE : raw ? RAW_VALUE : 0, stamp)
    }
  }

  /** `kind`, with no `decoded`: 0 (verbatim), RAW_VALUE or REFS_VALUE. */
  private addAttr(id: number, vStart: number, vEnd: number, decoded: string | null, kind: number, stamp: number): void {
    if (id >= this.seen.length) {
      let n = this.seen.length * 2
      while (n <= id) n *= 2
      const g = new Int32Array(n)
      g.set(this.seen)
      this.seen = g
    }
    // A duplicate is dropped: the first wins.
    if (this.seen[id] === stamp) return
    this.seen[id] = stamp
    const o = this.attrCount * ATTR_STRIDE
    if (o + ATTR_STRIDE > this.attrs.length) {
      const g = new Int32Array(this.attrs.length * 2)
      g.set(this.attrs)
      this.attrs = g
    }
    this.attrs[o] = id
    this.attrs[o + 1] = vStart
    this.attrs[o + 2] = vEnd
    if (decoded === null) this.attrs[o + 3] = kind
    else {
      this.attrValues[this.attrValueCount] = decoded
      this.attrs[o + 3] = ++this.attrValueCount
    }
    this.attrCount++
  }

  private emitTag(isEnd: boolean): number {
    if (isEnd) return (this.type = END_TAG)
    this.lastStartTag = this.nameId
    return (this.type = START_TAG)
  }

  // ---- End tags in RCDATA, RAWTEXT and script data ----

  /**
   * At `p` ("<") in RCDATA, RAWTEXT or script data: if "</" and an
   * appropriate end tag's name follow, the end tag (the tag states run as
   * usual), else 0.
   */
  private endTagIn(p: number): number {
    const s = this.input
    const len = this.len
    if (p + 2 >= len || s.charCodeAt(p + 1) !== 0x2f || this.lastStartTag < 0) return 0
    const last = this.tagNames.names[this.lastStartTag]!
    let q = p + 2
    let h = 0
    while (q < len && isAlpha(s.charCodeAt(q))) {
      h = hashStep(h, s.charCodeAt(q) | 0x20)
      q++
    }
    if (q - (p + 2) !== last.length || q >= len) return 0
    const c = s.charCodeAt(q)
    if (!(isWs(c) || c === 0x2f || c === 0x3e)) return 0
    for (let k = 0; k < last.length; k++) if ((s.charCodeAt(p + 2 + k) | 0x20) !== last.charCodeAt(k)) return 0
    this.nameId = this.lastStartTag
    this.state = DATA
    return this.tagRest(q, true)
  }

  // ---- Script data and its escape states ----

  /**
   * Script data, script data escaped and script data double escaped: text
   * up to an appropriate end tag (not while double escaped), with the
   * escape states tracked across the scan.
   */
  private scriptData(p: number): number {
    const s = this.input
    const len = this.len
    if (p >= len) return this.eof()
    const start = p
    let state = this.state
    // In the escaped states: how many "-" just ended the text ("--" before ">" leaves the escape).
    let dashes = 0
    for (;;) {
      if (p >= len) break
      const c = s.charCodeAt(p)
      if (c === 0) {
        if (p > start) break
        this.pos = p + 1
        this.state = state
        return this.decoded('�')
      }
      if (c === 0x2d /* - */) {
        dashes = state === SCRIPT_DATA ? 0 : dashes + 1
        p++
        continue
      }
      if (c === 0x3e /* > */) {
        if (state !== SCRIPT_DATA && dashes >= 2) state = SCRIPT_DATA
        dashes = 0
        p++
        continue
      }
      dashes = 0
      if (c !== 0x3c) {
        p++
        continue
      }
      // "<".
      const c1 = p + 1 < len ? s.charCodeAt(p + 1) : -1
      if (c1 === 0x2f /* / */) {
        if (state === SCRIPT_DOUBLE_ESCAPED) {
          // Script data double escape end: "</script" followed by a delimiter leaves the double escape.
          if (this.isScriptWord(p + 2)) {
            state = SCRIPT_ESCAPED
            p += 8
            continue
          }
          p += 2
          continue
        }
        if (p > start) break // emit the text first; the end tag is the next token
        this.state = state
        const t = this.endTagIn(p)
        if (t !== 0) return t
        p += 2
        continue
      }
      if (state === SCRIPT_DATA) {
        if (c1 === 0x21 && s.startsWith('--', p + 2)) {
          // Script data escape start, escape start dash: "<!--" enters the escaped state.
          state = SCRIPT_ESCAPED
          p += 4
          dashes = 2
          continue
        }
        p++
        continue
      }
      if (state === SCRIPT_ESCAPED && this.isScriptWord(p + 1)) {
        // Script data double escape start.
        state = SCRIPT_DOUBLE_ESCAPED
        p += 7
        continue
      }
      p++
    }
    this.pos = p
    this.state = state
    return this.chars(start, p)
  }

  /** Whether "script", ASCII case-insensitively, starts at `p`, followed by whitespace, "/" or ">". */
  private isScriptWord(p: number): boolean {
    const s = this.input
    if (p + 6 >= this.len) return false
    for (let k = 0; k < 6; k++) if ((s.charCodeAt(p + k) | 0x20) !== 'script'.charCodeAt(k)) return false
    const d = s.charCodeAt(p + 6)
    return isWs(d) || d === 0x2f || d === 0x3e
  }

  // ---- Processing instructions ----

  /** At `p` ("?" of "<?"): a processing instruction, or a bogus comment from the "?". */
  private processingInstruction(p: number): number {
    const s = this.input
    const len = this.len
    let k = p + 1
    if (k >= len) return this.eof()
    let c = s.charCodeAt(k)
    if (!(isAlpha(c) || c === 0x5f)) return this.bogusComment(p)
    for (;;) {
      if (++k >= len) return this.eof()
      c = s.charCodeAt(k)
      if (!(isAlpha(c) || (c >= 0x30 && c <= 0x39) || c === 0x2d || c === 0x5f)) break
    }
    if (!(isWs(c) || c === 0x3f || c === 0x3e)) return this.bogusComment(p)
    const target = s.slice(p + 1, k)
    const lower = target.toLowerCase()
    if (lower === 'xml' || lower === 'xml-stylesheet') return this.bogusComment(p)
    while (k < len && isWs(s.charCodeAt(k))) k++
    const gt = s.indexOf('>', k)
    if (gt < 0) return this.eof()
    // The processing instruction data state drops exactly one "?" before ">".
    const end = gt > k && s.charCodeAt(gt - 1) === 0x3f ? gt - 1 : gt
    this.piTarget = target
    this.start = k
    this.end = end
    const nul = this.nul0(k)
    this.text = nul < end || this.crAt(k) < end ? clean(s.slice(k, end)) : null
    this.pos = gt + 1
    this.state = DATA
    return (this.type = PI)
  }

  // ---- DOCTYPE (rare: a direct transcription of the spec's states) ----

  /** The DOCTYPE state; `p` follows "<!DOCTYPE". */
  private doctype(p: number): number {
    const s = this.input
    const len = this.len
    this.doctypeName = null
    this.publicId = null
    this.systemId = null
    this.forceQuirks = false
    const at = (q: number): number => (q < len ? s.charCodeAt(q) : -1)
    const done = (q: number, quirks: boolean): number => {
      if (quirks) this.forceQuirks = true
      this.pos = q
      this.state = DATA
      return (this.type = DOCTYPE)
    }
    let c = at(p)
    if (c < 0) return done(len, true)
    if (isWs(c)) p++
    // Before DOCTYPE name.
    while (isWs(at(p))) p++
    c = at(p)
    if (c < 0) return done(len, true)
    if (c === 0x3e) return done(p + 1, true)
    // DOCTYPE name.
    const nameStart = p
    let fold = false
    for (;;) {
      c = at(p)
      if (c < 0 || isWs(c) || c === 0x3e) break
      if ((c >= 0x41 && c <= 0x5a) || c === 0) fold = true
      p++
    }
    const raw = s.slice(nameStart, p)
    this.doctypeName = fold ? raw.replace(/[A-Z\0]/g, (u) => String.fromCharCode(nameUnit(u.charCodeAt(0)))) : raw
    if (c < 0) return done(len, true)
    if (c === 0x3e) return done(p + 1, false)
    // After DOCTYPE name.
    while (isWs(at(p))) p++
    c = at(p)
    if (c < 0) return done(len, true)
    if (c === 0x3e) return done(p + 1, false)
    const word = s.slice(p, p + 6).toUpperCase()
    let isPublic: boolean
    if (word === 'PUBLIC') isPublic = true
    else if (word === 'SYSTEM') isPublic = false
    else return this.bogusDoctype(p, true)
    p += 6
    // After DOCTYPE public/system keyword.
    c = at(p)
    if (isWs(c)) {
      while (isWs(at(p))) p++
      c = at(p)
    }
    const readId = (): number => {
      // `c` is a quote at `p`: the identifier up to the matching quote; returns the position after it, or -1 (ended by ">" or EOF).
      const q = c
      let id = ''
      p++
      for (;;) {
        const d = at(p)
        if (d < 0) {
          if (isPublic) this.publicId = id
          else this.systemId = id
          return -2
        }
        if (d === q) break
        if (d === 0x3e) {
          if (isPublic) this.publicId = id
          else this.systemId = id
          return -1
        }
        if (d === 0x0d) {
          id += '\n'
          if (at(p + 1) === 0x0a) p++
        } else id += d === 0 ? '�' : String.fromCharCode(d)
        p++
      }
      if (isPublic) this.publicId = id
      else this.systemId = id
      return ++p
    }
    if (c !== 0x22 && c !== 0x27) {
      if (c < 0) return done(len, true)
      if (c === 0x3e) return done(p + 1, true)
      return this.bogusDoctype(p, true)
    }
    let r = readId()
    if (r === -2) return done(len, true)
    if (r === -1) return done(p + 1, true)
    if (isPublic) {
      // After DOCTYPE public identifier, between public and system identifiers.
      c = at(p)
      if (isWs(c)) {
        while (isWs(at(p))) p++
        c = at(p)
      }
      if (c < 0) return done(len, true)
      if (c === 0x3e) return done(p + 1, false)
      if (c !== 0x22 && c !== 0x27) return this.bogusDoctype(p, true)
      isPublic = false
      r = readId()
      if (r === -2) return done(len, true)
      if (r === -1) return done(p + 1, true)
    }
    // After DOCTYPE system identifier.
    while (isWs(at(p))) p++
    c = at(p)
    if (c < 0) return done(len, true)
    if (c === 0x3e) return done(p + 1, false)
    return this.bogusDoctype(p, false)
  }

  /** The bogus DOCTYPE state: up to ">" or EOF. */
  private bogusDoctype(p: number, quirks: boolean): number {
    if (quirks) this.forceQuirks = true
    const e = this.input.indexOf('>', p)
    this.pos = e < 0 ? this.len : e + 1
    this.state = DATA
    return (this.type = DOCTYPE)
  }
}
