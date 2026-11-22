// The serializer's output buffer (docs/DESIGN.md, "Output"): UTF-16 code
// units in a reused Uint16Array, turned into one string at the end. With
// well-formed content TextDecoder('utf-16le') does it (it replaces lone
// surrogates, so only then); otherwise String.fromCharCode over chunks.
// The buffer is kept between calls up to MAX_KEPT units and dropped past it.

import { matchReference, type RefMatch } from '../html/entities.ts'

const MAX_KEPT = 1 << 20 // 2 MB
const CHUNK = 8192
const decoder = typeof TextDecoder === 'function' ? new TextDecoder('utf-16le') : null

export class Out {
  buf = new Uint16Array(4096)
  len = 0

  reset(): void {
    this.len = 0
  }

  /** Room for `n` more units; returns the buffer (which may have moved). */
  room(n: number): Uint16Array {
    const want = this.len + n
    if (want > this.buf.length) {
      let size = this.buf.length * 2
      while (size < want) size *= 2
      const b = new Uint16Array(size)
      b.set(this.buf.subarray(0, this.len))
      this.buf = b
    }
    return this.buf
  }

  unit(c: number): void {
    const b = this.len < this.buf.length ? this.buf : this.room(1)
    b[this.len++] = c
  }

  str(s: string): void {
    const n = s.length
    const b = this.room(n)
    let l = this.len
    for (let i = 0; i < n; i++) b[l++] = s.charCodeAt(i)
    this.len = l
  }

  range(s: string, from: number, to: number): void {
    const b = this.room(to - from)
    let l = this.len
    for (let i = from; i < to; i++) b[l++] = s.charCodeAt(i)
    this.len = l
  }

  /** `s[from, to)` escaped as §13.3 escapes text (`attr` false) or an attribute value, with CR as `&#13;`. */
  escaped(s: string, from: number, to: number, attr: boolean): void {
    // Worst case, every unit becomes `&nbsp;`.
    let b = this.room(to - from)
    let l = this.len
    for (let i = from; i < to; i++) {
      const c = s.charCodeAt(i)
      if (c > 0x3e ? c !== 0xa0 : c !== 0x26 && c !== 0x3c && c !== 0x3e && c !== 0x0d && (c !== 0x22 || !attr)) {
        b[l++] = c
        continue
      }
      this.len = l
      b = this.room(6 + (to - i))
      l = this.len
      if (c === 0x26) l = put(b, l, 0x26, 0x61, 0x6d, 0x70, 0x3b) // &amp;
      else if (c === 0xa0) l = put6(b, l, 0x26, 0x6e, 0x62, 0x73, 0x70, 0x3b) // &nbsp;
      else if (c === 0x3c) l = put4(b, l, 0x26, 0x6c, 0x74, 0x3b) // &lt;
      else if (c === 0x3e) l = put4(b, l, 0x26, 0x67, 0x74, 0x3b) // &gt;
      else if (c === 0x0d) l = put(b, l, 0x26, 0x23, 0x31, 0x33, 0x3b) // &#13;
      else l = put6(b, l, 0x26, 0x71, 0x75, 0x6f, 0x74, 0x3b) // &quot;
    }
    this.len = l
  }

  /** Raw text `s[from, to)` (../html/canon.ts) decoded and escaped as text. */
  escapedText(s: string, from: number, to: number): void {
    const r = this.ref
    let seg = from
    for (let i = from; i < to; ) {
      const c = s.charCodeAt(i)
      if (c === 0x0d) {
        // CR and CRLF are LF.
        this.escaped(s, seg, i, false)
        this.unit(0x0a)
        i += i + 1 < to && s.charCodeAt(i + 1) === 0x0a ? 2 : 1
        seg = i
        continue
      }
      if (c !== 0x26) {
        i++
        continue
      }
      matchReference(s, i, false, r, true)
      if (r.end < 0) {
        i++
        continue
      }
      this.escaped(s, seg, i, false)
      if (r.code < 0) this.escaped(r.value, 0, r.value.length, false)
      else if (r.code > 0xffff) {
        const v = r.code - 0x10000
        this.unit(0xd800 + (v >> 10))
        this.unit(0xdc00 + (v & 0x3ff))
      } else if (r.code === 0x26 || r.code === 0x3c || r.code === 0x3e || r.code === 0xa0 || r.code === 0x0d) this.escaped(String.fromCharCode(r.code), 0, 1, false)
      else this.unit(r.code)
      i = seg = r.end
    }
    this.escaped(s, seg, to, false)
  }

  private readonly ref: RefMatch = { end: 0, value: '', code: -1 }

  /** The output as a string; `wellFormed`: no lone surrogates were written. */
  result(wellFormed: boolean): string {
    const len = this.len
    let s: string
    if (len === 0) s = ''
    else if (wellFormed && decoder !== null) s = decoder.decode(this.buf.subarray(0, len))
    else {
      s = ''
      for (let i = 0; i < len; i += CHUNK) s += String.fromCharCode.apply(null, this.buf.subarray(i, Math.min(len, i + CHUNK)) as unknown as number[])
    }
    this.len = 0
    if (this.buf.length > MAX_KEPT) this.buf = new Uint16Array(4096)
    return s
  }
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
