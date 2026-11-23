// The serializer's output buffer (docs/DESIGN.md, "Output"): UTF-16 code
// units in the reused buffer of ../units.ts, of at most LIMIT units; when it fills, its
// units become a piece of the output string and it starts again, so what
// is kept between calls stays bounded and a large output is never copied
// while it grows. Pieces are large: an output the round-trip check reparses
// is read flat, so a rope of small pieces would be copied again. With
// well-formed content TextDecoder('utf-16le') makes each piece (it replaces
// lone surrogates, so only then; a piece never ends between the two halves
// of a pair); otherwise String.fromCharCode over chunks. An output that is
// its whole input unchanged (plain text) is that string, never copied.

import { matchReference, type RefMatch } from '../html/entities.ts'
import { acquire, KEPT, release, text, units } from '../units.ts'

const LIMIT = KEPT
/** Units read per step by the writers, so a step's worst case (6 units each) fits in LIMIT. */
const BLOCK = 8192

export class Out {
  buf: Uint16Array = units(0, 0)
  len = 0
  /** Whether `buf` is the shared buffer, held until `release`. */
  private held = false
  /** The output before `buf`. */
  private pieces = ''
  private wellFormed = true
  /** An output that so far is all of this string (written by `escaped` with nothing to escape), not yet copied to `buf`. */
  private whole: string | null = null
  /** `buf` while `whole` is set (`buf` is then empty, so every write goes through `room`). */
  private saved: Uint16Array = EMPTY

  /** Starts an output; `wellFormed`: no lone surrogates will be written. */
  reset(wellFormed: boolean): void {
    this.len = 0
    this.pieces = ''
    this.wellFormed = wellFormed
    this.whole = null
    this.saved = EMPTY
    this.held = acquire()
    this.buf = this.held ? units(0, 0) : new Uint16Array(4096)
  }

  /** Gives the shared buffer back (after `result`, or when serializing failed). */
  release(): void {
    if (this.held) release()
    this.held = false
  }

  /** Room for `n` (at most LIMIT) more units; returns the buffer (which may have moved, and `len` changed). */
  room(n: number): Uint16Array {
    if (this.whole !== null) this.unwhole()
    const want = this.len + n
    if (want <= this.buf.length) return this.buf
    if (want > LIMIT) {
      this.flush()
      if (this.len + n <= this.buf.length) return this.buf
    }
    let size = this.buf.length * 2
    while (size < this.len + n) size *= 2
    size = Math.min(size, LIMIT)
    let b: Uint16Array
    if (this.held) b = units(size, this.len)
    else {
      b = new Uint16Array(size)
      b.set(this.buf.subarray(0, this.len))
    }
    this.buf = b
    return b
  }

  /** Copies `whole` to the buffer. */
  private unwhole(): void {
    const s = this.whole!
    this.whole = null
    this.buf = this.saved
    this.saved = EMPTY
    this.range(s, 0, s.length)
  }

  /** Moves the buffer's units to `pieces`, but a high surrogate at its end. */
  private flush(): void {
    const b = this.buf
    let cut = this.len
    const last = cut > 0 ? b[cut - 1]! : 0
    if (this.wellFormed && last >= 0xd800 && last <= 0xdbff) cut--
    this.pieces += this.decode(cut)
    if (cut < this.len) b[0] = last
    this.len -= cut
  }

  private decode(len: number): string {
    return text(this.buf, 0, len, this.wellFormed)
  }

  unit(c: number): void {
    const b = this.len < this.buf.length ? this.buf : this.room(1)
    b[this.len++] = c
  }

  str(s: string): void {
    this.range(s, 0, s.length)
  }

  /** Units `a` and `b` (each skipped when -1), then `s`, then `z` (skipped when -1): a tag's or attribute's punctuation and name in one step. */
  wrapped(a: number, b: number, s: string, z: number): void {
    const k = s.length
    if (k > BLOCK) {
      if (a >= 0) this.unit(a)
      if (b >= 0) this.unit(b)
      this.str(s)
      if (z >= 0) this.unit(z)
      return
    }
    const buf = this.room(k + 3)
    let l = this.len
    if (a >= 0) buf[l++] = a
    if (b >= 0) buf[l++] = b
    for (let i = 0; i < k; i++) buf[l++] = s.charCodeAt(i)
    if (z >= 0) buf[l++] = z
    this.len = l
  }

  range(s: string, from: number, to: number): void {
    for (let i = from; i < to; ) {
      const end = Math.min(to, i + BLOCK)
      const b = this.room(end - i)
      let l = this.len
      for (; i < end; i++) b[l++] = s.charCodeAt(i)
      this.len = l
    }
  }

  /** `s[from, to)` escaped as §13.3 escapes text (`attr` false) or an attribute value, with CR as `&#13;`. */
  escaped(s: string, from: number, to: number, attr: boolean): void {
    if (from === 0 && to === s.length && this.len === 0 && this.pieces === '' && this.whole === null && to > 0 && !needsEscape(s, attr)) {
      // The output may be the input as it is (plain text): kept as the string, copied only if more follows.
      this.whole = s
      this.saved = this.buf
      this.buf = EMPTY
      return
    }
    const special = attr ? SPECIAL_ATTR : SPECIAL_TEXT
    for (let i = from; i < to; ) {
      const end = Math.min(to, i + BLOCK)
      // Worst case, every unit becomes `&nbsp;`.
      const b = this.room(6 * (end - i))
      let l = this.len
      for (;;) {
        // The units with nothing to escape, then one to escape.
        let c = 0
        while (i < end && ((c = s.charCodeAt(i)) > 0x3e ? c !== 0xa0 : special[c] === 0)) {
          b[l++] = c
          i++
        }
        if (i === end) break
        i++
        if (c === 0x26) l = put(b, l, 0x26, 0x61, 0x6d, 0x70, 0x3b) // &amp;
        else if (c === 0xa0) l = put6(b, l, 0x26, 0x6e, 0x62, 0x73, 0x70, 0x3b) // &nbsp;
        else if (c === 0x3c) l = put4(b, l, 0x26, 0x6c, 0x74, 0x3b) // &lt;
        else if (c === 0x3e) l = put4(b, l, 0x26, 0x67, 0x74, 0x3b) // &gt;
        else if (c === 0x0d) l = put(b, l, 0x26, 0x23, 0x31, 0x33, 0x3b) // &#13;
        else l = put6(b, l, 0x26, 0x71, 0x75, 0x6f, 0x74, 0x3b) // &quot;
      }
      this.len = l
    }
  }

  /** Raw text `s[from, to)` (../html/canon.ts) decoded and escaped as text, or (`attr`) an A_REFS attribute value as a value. */
  escapedText(s: string, from: number, to: number, attr = false): void {
    const r = this.ref
    let seg = from
    for (let i = from; i < to; ) {
      const c = s.charCodeAt(i)
      if (c === 0) {
        // Only in an A_REFS value (raw text has none).
        this.escaped(s, seg, i, attr)
        this.unit(0xfffd)
        seg = ++i
        continue
      }
      if (c === 0x0d) {
        // CR and CRLF are LF.
        this.escaped(s, seg, i, attr)
        this.unit(0x0a)
        i += i + 1 < to && s.charCodeAt(i + 1) === 0x0a ? 2 : 1
        seg = i
        continue
      }
      if (c !== 0x26) {
        i++
        continue
      }
      matchReference(s, i, attr, r, true)
      if (r.end < 0) {
        i++
        continue
      }
      this.escaped(s, seg, i, attr)
      if (r.code < 0) this.escaped(r.value, 0, r.value.length, attr)
      else if (r.code > 0xffff) {
        const v = r.code - 0x10000
        this.unit(0xd800 + (v >> 10))
        this.unit(0xdc00 + (v & 0x3ff))
      } else if (r.code === 0x26 || r.code === 0x3c || r.code === 0x3e || r.code === 0xa0 || r.code === 0x0d || (r.code === 0x22 && attr)) this.escaped(String.fromCharCode(r.code), 0, 1, attr)
      else this.unit(r.code)
      i = seg = r.end
    }
    this.escaped(s, seg, to, attr)
  }

  private readonly ref: RefMatch = { end: 0, value: '', code: -1 }

  /** The output as a string. */
  result(): string {
    if (this.whole !== null) {
      const w = this.whole
      this.whole = null
      this.buf = this.saved
      this.saved = EMPTY
      return w
    }
    this.flush()
    const s = this.len === 0 ? this.pieces : this.pieces + this.decode(this.len)
    this.pieces = ''
    this.len = 0
    return s
  }
}

const EMPTY = new Uint16Array(0)

/** For units below 0x3f: 1 when `escaped` escapes it in text, or in an attribute value. */
const SPECIAL_TEXT = new Uint8Array(0x3f)
SPECIAL_TEXT[0x26] = SPECIAL_TEXT[0x3c] = SPECIAL_TEXT[0x3e] = SPECIAL_TEXT[0x0d] = 1
const SPECIAL_ATTR = SPECIAL_TEXT.slice()
SPECIAL_ATTR[0x22] = 1

/** Whether `escaped` would change any unit of `s`. */
function needsEscape(s: string, attr: boolean): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c > 0x3e ? c === 0xa0 : (attr ? SPECIAL_ATTR : SPECIAL_TEXT)[c] === 1) return true
  }
  return false
}

function put4(b: Uint16Array, l: number, a: number, c: number, d: number, e: number): number {
  b[l] = a
  b[l + 1] = c
  b[l + 2] = d
  b[l + 3] = e
  return l + 4
}

function put(b: Uint16Array, l: number, a: number, c: number, d: number, e: number, f: number): number {
  b[l] = a
  b[l + 1] = c
  b[l + 2] = d
  b[l + 3] = e
  b[l + 4] = f
  return l + 5
}

function put6(b: Uint16Array, l: number, a: number, c: number, d: number, e: number, f: number, g: number): number {
  b[l] = a
  b[l + 1] = c
  b[l + 2] = d
  b[l + 3] = e
  b[l + 4] = f
  b[l + 5] = g
  return l + 6
}
