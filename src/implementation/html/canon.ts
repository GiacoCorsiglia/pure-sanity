// Text and attribute values kept as their range of the input, flagged raw,
// instead of being decoded into strings (docs/DESIGN.md, "Output"), and
// read through their character references where they are used.
//
// Raw text is input the tokenizer read in the data or RCDATA state: every
// "&" in it is a reference that decodes, or a literal "&", exactly as
// matchReference finds it again at the same position of the same input
// (it reads only what follows, and the tokenizer stopped the run where
// it did). A CR in it is an LF, and so is a CRLF (preprocessing,
// §13.2.3.5): runs never end between the two.
//
// A raw value is canonical: its decoding is what the serializer would
// write back, so the serializer copies it and URL checks can read it in
// place. Its only "&" start `&amp;`, `&lt;`, `&gt;`, `&nbsp;` or `&quot;`,
// and it has no "<", ">", U+00A0 or '"' (which the serializer escapes).
// It has no CR.

import { matchReference, type RefMatch } from './entities.ts'

/** The length of the canonical reference at `s[p]` ("&"), or 0: 5 `&amp;`, 4 `&lt;` `&gt;`, 6 `&nbsp;` (and `&quot;` when `attr`). */
export function canonicalRef(s: string, p: number, attr: boolean): number {
  const c = s.charCodeAt(p + 1)
  if (c === 0x61) return s.startsWith('&amp;', p) ? 5 : 0
  if (c === 0x6c) return s.startsWith('&lt;', p) ? 4 : 0
  if (c === 0x67) return s.startsWith('&gt;', p) ? 4 : 0
  if (c === 0x6e) return s.startsWith('&nbsp;', p) ? 6 : 0
  if (c === 0x71 && attr) return s.startsWith('&quot;', p) ? 6 : 0
  return 0
}

/** Whether `s[from, to)`, with no references, may be part of a raw range (no unit the serializer escapes). */
export function plainCanonical(s: string, from: number, to: number, attr: boolean): boolean {
  for (let i = from; i < to; i++) {
    const c = s.charCodeAt(i)
    if (c === 0x26 || c === 0x3c || c === 0x3e || c === 0xa0 || (c === 0x22 && attr)) return false
  }
  return true
}

/** The unit a canonical reference at `s[p]` stands for (its length from canonicalRef). */
export function refUnit(s: string, p: number): number {
  const c = s.charCodeAt(p + 1)
  return c === 0x61 ? 0x26 : c === 0x6c ? 0x3c : c === 0x67 ? 0x3e : c === 0x6e ? 0xa0 : 0x22
}

/** The length of the canonical reference at `s[p]`, which is one. */
export function refLength(s: string, p: number): number {
  const c = s.charCodeAt(p + 1)
  return c === 0x61 ? 5 : c === 0x6c || c === 0x67 ? 4 : 6
}

/** The decoding of raw value `s[from, to)`. */
export function decodeRaw(s: string, from: number, to: number): string {
  let out = ''
  let seg = from
  for (let i = from; i < to; ) {
    if (s.charCodeAt(i) !== 0x26) {
      i++
      continue
    }
    out += s.slice(seg, i) + String.fromCharCode(refUnit(s, i))
    i += refLength(s, i)
    seg = i
  }
  return out + s.slice(seg, to)
}

const ref: RefMatch = { end: 0, value: '', code: -1 }

/** The decoding of raw text `s[from, to)`. */
export function decodeText(s: string, from: number, to: number): string {
  let out = ''
  let seg = from
  for (let i = from; i < to; ) {
    const c = s.charCodeAt(i)
    if (c === 0x0d) {
      out += s.slice(seg, i) + '\n'
      i += i + 1 < to && s.charCodeAt(i + 1) === 0x0a ? 2 : 1
      seg = i
      continue
    }
    if (c !== 0x26) {
      i++
      continue
    }
    matchReference(s, i, false, ref)
    if (ref.end < 0) {
      i++
      continue
    }
    out += s.slice(seg, i) + ref.value
    i = seg = ref.end
  }
  return out + s.slice(seg, to)
}

/** Reads raw text (or any text, with `raw` false) unit by unit, decoded. */
export class TextCursor {
  private s = ''
  private i = 0
  private end = 0
  private raw = false
  // The rest of a reference's decoding not yet read: a string and where in it, or a low surrogate.
  private pend = ''
  private pendAt = 0
  private low = -1
  private readonly ref: RefMatch = { end: 0, value: '', code: -1 }

  set(s: string, from: number, to: number, raw: boolean): void {
    this.s = s
    this.i = from
    this.end = to
    this.raw = raw
    this.pend = ''
    this.pendAt = 0
    this.low = -1
  }

  done(): boolean {
    return this.i >= this.end && this.low < 0 && this.pendAt >= this.pend.length
  }

  /** With nothing pending and not raw: the plain range left (for comparing in bulk). */
  plain(): boolean {
    return !this.raw && this.low < 0 && this.pendAt >= this.pend.length
  }

  get at(): number {
    return this.i
  }

  get to(): number {
    return this.end
  }

  get src(): string {
    return this.s
  }

  skip(k: number): void {
    this.i += k
  }

  next(): number {
    if (this.low >= 0) {
      const u = this.low
      this.low = -1
      return u
    }
    if (this.pendAt < this.pend.length) return this.pend.charCodeAt(this.pendAt++)
    const s = this.s
    const c = s.charCodeAt(this.i)
    if (this.raw && c === 0x0d) {
      this.i += this.i + 1 < this.end && s.charCodeAt(this.i + 1) === 0x0a ? 2 : 1
      return 0x0a
    }
    if (this.raw && c === 0x26) {
      const r = this.ref
      matchReference(s, this.i, false, r, true)
      if (r.end >= 0) {
        this.i = r.end
        if (r.code >= 0) {
          if (r.code <= 0xffff) return r.code
          const v = r.code - 0x10000
          this.low = 0xdc00 + (v & 0x3ff)
          return 0xd800 + (v >> 10)
        }
        this.pend = r.value
        this.pendAt = 1
        return r.value.charCodeAt(0)
      }
    }
    this.i++
    return c
  }

  release(): void {
    this.s = ''
    this.pend = ''
  }
}
