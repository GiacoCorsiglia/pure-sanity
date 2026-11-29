// What of a sanitized tree is emitted (docs/SPEC.md, "Deviations" §1–§3):
// one walk, shared by the serializer and the round-trip comparison, so
// both see exactly the same tree. The walk applies the serializer rules
// that drop nodes (namespaces, text-only elements, raw text that could
// end early, comments that wouldn't tokenize back, processing
// instructions, the select rule, depth) and those that cut children
// (void elements, `<selectedcontent>`, `<command>`, the end of output at
// `<plaintext>`). Iterative: any depth works.

import { decodeText, TextCursor } from '../html/canon.ts'
import * as G from '../html/tags.ts'
import { A_REMOVED, ANS_NONE, COMMENT, ELEMENT, NS_HTML, NS_MATH, NS_SVG, TEXT, type Tree } from '../html/tree.ts'

/** Deeper nodes are dropped with their descendants (SPEC "Deviations" §3). */
export const MAX_DEPTH = 256

/** What the walk tells its consumer. */
export interface Sink {
  /** An emitted element; `lf`: write the extra LF after its start tag. Its children follow, then close(). */
  open(t: Tree, n: number, lf: boolean): void
  /** An emitted text node; `raw`: written verbatim (raw text), else escaped. */
  text(t: Tree, n: number, raw: boolean): void
  comment(t: Tree, n: number): void
  close(t: Tree, n: number): void
  /** `<plaintext>` was emitted with its text: the output ends here (no end tags follow). */
  end(): void
}

/** The context element, as the walk needs it (an HTML element name id). */
export interface Context {
  readonly id: number
}

// How an element's children parse, for the namespace rule.
const M_HTML = 0 // HTML parent, the context, or an HTML integration point
const M_MATH_TEXT = 1 // MathML text integration point
const M_ANNOT = 2 // annotation-xml without the HTML flag
const M_SVG = 3
const M_MATH = 4

// What an element's content is.
const C_NORMAL = 0
const C_RAW = 1
const C_NOSCRIPT = 2
const C_RCDATA = 3

// Per known HTML element name: its content kind (C_*, bits 0–1) and these.
const W_SELECT_RAW = 4 // raw text a pre-customizable-select parser would misread inside a select
const W_VOID = 8 // serializes as void
const W_SPECIAL = 16 // its rules in the walk go past the common case: pre, textarea, listing, selectedcontent, plaintext, template, select
const WALK = new Uint8Array(G.KNOWN_TAGS)
for (const id of [G.STYLE, G.SCRIPT, G.XMP, G.IFRAME, G.NOEMBED, G.NOFRAMES, G.PLAINTEXT]) WALK[id] = C_RAW
WALK[G.NOSCRIPT] = C_NOSCRIPT
WALK[G.TEXTAREA] = WALK[G.TITLE] = C_RCDATA
for (const id of [G.STYLE, G.XMP, G.IFRAME, G.NOEMBED, G.NOFRAMES, G.PLAINTEXT]) WALK[id]! |= W_SELECT_RAW
for (const id of [
  G.AREA,
  G.BASE,
  G.BR,
  G.COL,
  G.EMBED,
  G.HR,
  G.IMG,
  G.INPUT,
  G.LINK,
  G.META,
  G.SOURCE,
  G.TRACK,
  G.WBR,
  G.BASEFONT,
  G.BGSOUND,
  G.FRAME,
  G.KEYGEN,
  G.PARAM,
]) {
  WALK[id]! |= W_VOID
}
for (const id of [G.PRE, G.TEXTAREA, G.LISTING, G.SELECTEDCONTENT, G.PLAINTEXT, G.TEMPLATE, G.SELECT]) WALK[id]! |= W_SPECIAL

/** The emitted children's content kind of an HTML element `id` (or of a context). */
const contentOf = (id: number): number => (id < G.KNOWN_TAGS ? WALK[id]! & 3 : C_NORMAL)

/** HTML elements that serialize as void. */
export const isVoid = (id: number): boolean => id < G.KNOWN_TAGS && (WALK[id]! & W_VOID) !== 0

const isCommand = (t: Tree, n: number): boolean => t.id(n) >= G.KNOWN_TAGS && t.localName(n) === 'command'

/** Whether attribute record `i` of element `n` is emitted: kept by the sanitizer, and no `for` on an HTML template. */
export function emittedAttr(t: Tree, n: number, i: number): boolean {
  const f = t.attrFlags(i)
  if ((f & A_REMOVED) !== 0) return false
  return !((f & 3) === ANS_NONE && t.is(n, G.TEMPLATE) && t.attrLocalName(i) === 'for')
}

/** The value of emitted null-namespace attribute `name` of `n`, or null. */
function emittedAttrValue(t: Tree, n: number, name: string): string | null {
  for (let i = t.attrStart(n), e = i + t.attrLength(n); i < e; i++) {
    if (emittedAttr(t, n, i) && t.attrNs(i) === ANS_NONE && t.attrLocalName(i) === name) return t.attrValue(i)
  }
  return null
}

function childMode(t: Tree, n: number): number {
  const ns = t.ns(n)
  const id = t.id(n)
  if (ns === NS_HTML) return M_HTML
  if (ns === NS_SVG) return id === G.FOREIGNOBJECT || id === G.DESC || id === G.TITLE ? M_HTML : M_SVG
  if (id === G.MI || id === G.MO || id === G.MN || id === G.MS || id === G.MTEXT) return M_MATH_TEXT
  if (id === G.ANNOTATION_XML) {
    // The flag as the parser would set it from the emitted start tag.
    const enc = emittedAttrValue(t, n, 'encoding')?.toLowerCase()
    return enc === 'text/html' || enc === 'application/xhtml+xml' ? M_HTML : M_ANNOT
  }
  return M_MATH
}

/** Whether the parser, seeing `n`'s start tag as a child of a parent in `mode`, creates it in `n`'s namespace. */
function nsFits(t: Tree, n: number, mode: number): boolean {
  const id = t.id(n)
  let want: number
  if (mode === M_HTML || (mode === M_MATH_TEXT && id !== G.MGLYPH && id !== G.MALIGNMARK)) {
    want = id === G.SVG ? NS_SVG : id === G.MATH ? NS_MATH : NS_HTML
  } else if (mode === M_MATH_TEXT) want = NS_MATH
  else if (mode === M_ANNOT && id === G.SVG) want = NS_SVG
  else {
    // Foreign content: the breakout tags leave it (there is no foreign context to stay in).
    if ((G.category(id) & G.BREAKOUT) !== 0) return false
    if (id === G.FONT && (emittedAttrValue(t, n, 'color') !== null || emittedAttrValue(t, n, 'face') !== null || emittedAttrValue(t, n, 'size') !== null))
      return false
    want = mode === M_SVG ? NS_SVG : NS_MATH
  }
  return t.ns(n) === want
}

const first = new TextCursor()

/** Text node `n`'s first unit, decoded, or -1 when it is empty. */
export function firstUnit(t: Tree, n: number): number {
  const from = t.dataFrom(n)
  if (from >= t.dataTo(n)) return -1
  const s = t.dataSrc(n)
  const c = s.charCodeAt(from)
  if (!t.dataRaw(n) || (c !== 0x26 && c !== 0x0d)) return c
  first.set(s, from, t.dataTo(n), true)
  const u = first.next()
  first.release()
  return u
}

/** Whether `s[from, to)` contains `</` or `<!--` (one scan of the range only, so many ranges in one input stay linear). */
function hasEndOrComment(s: string, from: number, to: number): boolean {
  for (let i = from; i < to - 1; i++) {
    if (s.charCodeAt(i) !== 0x3c) continue
    const c = s.charCodeAt(i + 1)
    if (c === 0x2f || (c === 0x21 && i + 3 < to && s.charCodeAt(i + 2) === 0x2d && s.charCodeAt(i + 3) === 0x2d)) return true
  }
  return false
}

/** Whether `s[from, to)` contains unit `a`, `b` or `c`. */
function hasUnit(s: string, from: number, to: number, a: number, b: number, c: number): boolean {
  for (let i = from; i < to; i++) {
    const x = s.charCodeAt(i)
    if (x === a || x === b || x === c) return true
  }
  return false
}

/** Whether a comment's data, `s[from, to)`, tokenizes back as one comment with that data. */
function commentFits(s: string, from: number, to: number): boolean {
  if (from < to && (s.charCodeAt(from) === 0x3e || (s.charCodeAt(from) === 0x2d && from + 1 < to && s.charCodeAt(from + 1) === 0x3e))) return false
  // No `-->` or `--!>`, in one scan.
  for (let i = from; i < to - 2; i++) {
    if (s.charCodeAt(i) !== 0x2d || s.charCodeAt(i + 1) !== 0x2d) continue
    const c = s.charCodeAt(i + 2)
    if (c === 0x3e || (c === 0x21 && i + 3 < to && s.charCodeAt(i + 3) === 0x3e)) return false
  }
  return true
}

/** Walks reuse their frame arrays. */
export class Walker {
  // Per open level: the element (the root for level 0), the next child, the children's namespace mode,
  // content kind, and whether the nearest emitted select-or-template ancestor is a select.
  private fNode: Int32Array = new Int32Array(64)
  private fNext: Int32Array = new Int32Array(64)
  private fMode: Uint8Array = new Uint8Array(64)
  private fContent: Uint8Array = new Uint8Array(64)
  private fSelect: Uint8Array = new Uint8Array(64)

  private grow(): void {
    const n = this.fNode.length * 2
    const g32 = (a: Int32Array): Int32Array => {
      const b = new Int32Array(n)
      b.set(a)
      return b
    }
    const g8 = (a: Uint8Array): Uint8Array => {
      const b = new Uint8Array(n)
      b.set(a)
      return b
    }
    this.fNode = g32(this.fNode)
    this.fNext = g32(this.fNext)
    this.fMode = g8(this.fMode)
    this.fContent = g8(this.fContent)
    this.fSelect = g8(this.fSelect)
  }

  /** Walks the children of `t.root`, parsed in context `ctx`, into `sink`. */
  walk(t: Tree, ctx: Context, sink: Sink): void {
    this.fNode[0] = t.root
    this.fNext[0] = t.firstChild(t.root)
    this.fMode[0] = M_HTML
    this.fContent[0] = contentOf(ctx.id)
    this.fSelect[0] = ctx.id === G.SELECT ? 1 : 0
    // Raw text directly in a raw-text context: no end tag follows it.
    const rawContext = this.fContent[0] === C_RAW
    let top = 0
    for (;;) {
      const n = this.fNext[top]!
      if (n === 0) {
        if (top === 0) return
        sink.close(t, this.fNode[top]!)
        top--
        continue
      }
      this.fNext[top] = t.next(n)
      const depth = top + 1
      if (depth > MAX_DEPTH) continue
      const content = this.fContent[top]!
      const kind = t.kind(n)
      if (kind === TEXT) {
        if (content === C_RAW) {
          if (!rawContext || top !== 0) {
            // (Raw text, ../html/canon.ts, is read decoded: it is rare here.)
            const src = t.dataRaw(n) ? decodeText(t.dataSrc(n), t.dataFrom(n), t.dataTo(n)) : t.dataSrc(n)
            const from = t.dataRaw(n) ? 0 : t.dataFrom(n)
            const to = t.dataRaw(n) ? src.length : t.dataTo(n)
            if (hasEndOrComment(src, from, to)) continue
          }
          sink.text(t, n, true)
        } else if (content === C_NOSCRIPT) {
          if (t.dataRaw(n)) {
            const d = decodeText(t.dataSrc(n), t.dataFrom(n), t.dataTo(n))
            if (hasUnit(d, 0, d.length, 0x3c, 0x26, 0x0d)) continue
          } else if (hasUnit(t.dataSrc(n), t.dataFrom(n), t.dataTo(n), 0x3c, 0x26, 0x0d)) continue
          sink.text(t, n, true)
        } else sink.text(t, n, false)
        continue
      }
      if (content !== C_NORMAL) continue // text-only content keeps only text
      if (kind === COMMENT) {
        if (commentFits(t.dataSrc(n), t.dataFrom(n), t.dataTo(n))) sink.comment(t, n)
        continue
      }
      if (kind !== ELEMENT) continue // processing instructions are never output
      const html = t.ns(n) === NS_HTML
      const id = t.id(n)
      // (An HTML element other than svg or math fits in HTML content; the rest are checked.)
      if (!(html && this.fMode[top] === M_HTML && id !== G.SVG && id !== G.MATH) && !nsFits(t, n, this.fMode[top]!)) continue
      const w = html ? (id < G.KNOWN_TAGS ? WALK[id]! : 0) : 0
      if ((w & W_SELECT_RAW) !== 0 && this.fSelect[top] === 1) continue
      // The element is emitted.
      let lf = false
      if ((w & W_SPECIAL) !== 0 && (id === G.PRE || id === G.TEXTAREA || id === G.LISTING) && depth < MAX_DEPTH) {
        const c = t.firstChild(n)
        lf = c !== 0 && t.kind(c) === TEXT && firstUnit(t, c) === 0x0a
      }
      sink.open(t, n, lf)
      if ((w & W_VOID) !== 0 || ((w & W_SPECIAL) !== 0 && id === G.SELECTEDCONTENT) || (html && id >= G.KNOWN_TAGS && isCommand(t, n))) {
        sink.close(t, n)
        continue
      }
      if ((w & W_SPECIAL) !== 0 && id === G.PLAINTEXT) {
        if (depth < MAX_DEPTH) for (let c = t.firstChild(n); c !== 0; c = t.next(c)) if (t.kind(c) === TEXT) sink.text(t, c, true)
        sink.end()
        return
      }
      if (++top === this.fNode.length) this.grow()
      this.fNode[top] = n
      this.fNext[top] = (w & W_SPECIAL) !== 0 && id === G.TEMPLATE ? t.firstChild(t.contents(n)) : t.firstChild(n)
      this.fMode[top] = html ? M_HTML : childMode(t, n)
      this.fContent[top] = w & 3
      this.fSelect[top] = (w & W_SPECIAL) === 0 ? this.fSelect[top - 1]! : id === G.SELECT ? 1 : id === G.TEMPLATE ? 0 : this.fSelect[top - 1]!
    }
  }
}
