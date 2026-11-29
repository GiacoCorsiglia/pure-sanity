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

import { flatBuilder, text } from '../units.ts'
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
  const first = s.indexOf('&', from)
  if (first < 0 || first >= to) return s.slice(from, to)
  const b = flatBuilder(to - from)
  if (b !== null) {
    let n = 0
    let wf = true
    for (let i = from; i < to;) {
      const c = s.charCodeAt(i)
      if (c === 0x26) {
        b[n++] = refUnit(s, i)
        i += refLength(s, i)
        continue
      }
      if ((c & 0xf800) === 0xd800) wf = pairAt(s, i, from, to, wf)
      b[n++] = c
      i++
    }
    return text(b, 0, n, wf)
  }
  let out = ''
  let seg = from
  for (let i = first; i < to;) {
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

/** `wf`, and false unless the surrogate at `s[i]` is half of a pair in `s[from, to)`. */
function pairAt(s: string, i: number, from: number, to: number, wf: boolean): boolean {
  const c = s.charCodeAt(i)
  if (c <= 0xdbff) return wf && i + 1 < to && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00
  return wf && i > from && (s.charCodeAt(i - 1) & 0xfc00) === 0xd800
}

const ref: RefMatch = { end: 0, value: '', code: -1 }

/**
 * The decoding of attribute value `s[from, to)`, read through its
 * character references as the tokenizer read them (in an attribute value,
 * matchReference reads only what follows, and stops before the quote or the
 * whitespace or ">" that ended the value), with U+0000 as U+FFFD and CR or
 * CRLF as LF. With `css`, the result may also be preprocessed as CSS is
 * (CSS Syntax §3.3), which the CSS tokenizer then need not do again.
 */
export function decodeAttr(s: string, from: number, to: number, css = false): string {
  const b = flatBuilder(to - from)
  if (b === null) return decodeAttrJoined(s, from, to)
  // A reference's decoding is never longer than the reference.
  let n = 0
  let wf = true
  for (let i = from; i < to;) {
    const c = s.charCodeAt(i)
    if (c === 0x26) {
      matchReference(s, i, true, ref)
      if (ref.end >= 0) {
        const v = ref.value
        for (let k = 0; k < v.length; k++) b[n++] = v.charCodeAt(k)
        i = ref.end
        continue
      }
    } else if (c === 0) {
      b[n++] = 0xfffd
      i++
      continue
    } else if (c === 0x0d) {
      b[n++] = 0x0a
      i += i + 1 < to && s.charCodeAt(i + 1) === 0x0a ? 2 : 1
      continue
    } else if ((c & 0xf800) === 0xd800) wf = pairAt(s, i, from, to, wf)
    b[n++] = c
    i++
  }
  if (!css) return text(b, 0, n, wf)
  return text(b, 0, cssPreprocessed(b, n), true)
}

/** Preprocesses `b[0, n)` as CSS (CR, CRLF and FF as LF, U+0000 and lone surrogates as U+FFFD) in place; returns its new length. */
function cssPreprocessed(b: Uint16Array, n: number): number {
  let m = 0
  for (let k = 0; k < n; k++) {
    let u = b[k]!
    if (u === 0x0d) {
      u = 0x0a
      if (k + 1 < n && b[k + 1] === 0x0a) k++
    } else if (u === 0x0c) u = 0x0a
    else if (u === 0) u = 0xfffd
    else if ((u & 0xf800) === 0xd800) {
      if (u <= 0xdbff && k + 1 < n && (b[k + 1]! & 0xfc00) === 0xdc00) {
        b[m++] = u
        u = b[++k]!
      } else u = 0xfffd
    }
    b[m++] = u
  }
  return m
}

/** decodeAttr by concatenation. */
function decodeAttrJoined(s: string, from: number, to: number): string {
  let out = ''
  let seg = from
  for (let i = from; i < to;) {
    const c = s.charCodeAt(i)
    if (c === 0x26) {
      matchReference(s, i, true, ref)
      if (ref.end < 0) {
        i++
        continue
      }
      out += s.slice(seg, i) + ref.value
      i = seg = ref.end
    } else if (c === 0) {
      out += s.slice(seg, i) + '\ufffd'
      seg = ++i
    } else if (c === 0x0d) {
      out += s.slice(seg, i) + '\n'
      i += i + 1 < to && s.charCodeAt(i + 1) === 0x0a ? 2 : 1
      seg = i
    } else i++
  }
  return seg === from ? s.slice(from, to) : out + s.slice(seg, to)
}

/** The decoding of raw text `s[from, to)`. */
export function decodeText(s: string, from: number, to: number): string {
  let out = ''
  let seg = from
  for (let i = from; i < to;) {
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

/**
 * Whether every reference in attribute value `s[from, to)` (decodeAttr)
 * decodes to units above U+0020 that are not ASCII alphanumerics, "+",
 * "-", ".", ":", "/" or "\\". Then URL checks may read the value in place,
 * as schemeIs reads a raw range: a reference's "&" stands for such a unit.
 */
export function refsInert(s: string, from: number, to: number): boolean {
  for (let i = from; i < to; i++) {
    const c = s.charCodeAt(i)
    if (c === 0 || c === 0x0d) return false
  }
  for (let i = s.indexOf('&', from); i >= 0 && i < to; i = s.indexOf('&', i + 1)) {
    matchReference(s, i, true, ref, true)
    if (ref.end < 0) continue
    if (ref.code >= 0) {
      if (!inertUnit(ref.code)) return false
    } else for (let k = 0; k < ref.value.length; k++) if (!inertUnit(ref.value.charCodeAt(k))) return false
  }
  return true
}

const inertUnit = (c: number): boolean =>
  c > 0x20 &&
  !((c | 0x20) >= 0x61 && (c | 0x20) <= 0x7a) &&
  !(c >= 0x30 && c <= 0x39) &&
  c !== 0x2b &&
  c !== 0x2d &&
  c !== 0x2e &&
  c !== 0x3a &&
  c !== 0x2f &&
  c !== 0x5c

/** Reads raw text (or any text, with `raw` false) unit by unit, decoded. */
export class TextCursor {
  private s = ''
  private i = 0
  private end = 0
  private raw = false
  private attr = false
  // The rest of a reference's decoding not yet read: a string and where in it, or a low surrogate.
  private pend = ''
  private pendAt = 0
  private low = -1
  /** Raw: where the run of units read as they are ends (the next "&", CR or U+0000), once found. */
  private stop = -1
  private readonly ref: RefMatch = { end: 0, value: '', code: -1 }

  /** `attr`: an attribute value's references (decodeAttr), raw or A_REFS, instead of raw text. */
  set(s: string, from: number, to: number, raw: boolean, attr = false): void {
    this.s = s
    this.i = from
    this.end = to
    this.raw = raw
    this.attr = attr
    this.pend = ''
    this.pendAt = 0
    this.low = -1
    this.stop = -1
  }

  done(): boolean {
    return this.i >= this.end && this.low < 0 && this.pendAt >= this.pend.length
  }

  /** How many units from `at` read as they are (for comparing in bulk): none while a reference's decoding is pending. */
  run(): number {
    if (this.low >= 0 || this.pendAt < this.pend.length) return 0
    if (!this.raw) return this.end - this.i
    if (this.stop < this.i) {
      const s = this.s
      let j = this.i
      while (j < this.end) {
        const c = s.charCodeAt(j)
        if (c === 0x26 || c === 0x0d || c === 0) break
        j++
      }
      this.stop = j
    }
    return this.stop - this.i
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
    if (this.raw && c === 0) {
      // Only in an A_REFS value (raw text has none).
      this.i++
      return 0xfffd
    }
    if (this.raw && c === 0x26) {
      const r = this.ref
      matchReference(s, this.i, this.attr, r, true)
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
