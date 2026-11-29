// The HTML fragment serialization algorithm (whatwg/html §13.3) over the
// emitted tree (./walk.ts), with SPEC's additions ("Deviations" §1):
// CR as `&#13;`, the extra LF after `<pre>`, `<textarea>` and `<listing>`.
// It also computes the "plain" flag (docs/FINDINGS.md §7): output whose
// reparse can't differ, so the round-trip check can skip it.

import { decodeText } from '../html/canon.ts'
import * as G from '../html/tags.ts'
import {
  A_ADJ_SHIFT,
  A_RAW,
  A_REFS,
  A_REMOVED,
  A_STR,
  ANS_NONE,
  ANS_XLINK,
  ANS_XML,
  ANS_XMLNS,
  ATTR_STRIDE,
  ELEMENT,
  isWellFormed,
  NS_HTML,
  NS_MATH,
  NS_SVG,
  type Tree,
} from '../html/tree.ts'
import { Out } from './out.ts'
import { type Context, emittedAttr, firstUnit, isVoid, type Sink, Walker } from './walk.ts'

/** Writes a space, an attribute's serialized name (§13.3) and `="`. */
function attrName(out: Out, t: Tree, i: number): void {
  const local = t.attrLocalName(i)
  switch (t.attrNs(i)) {
    case ANS_XML:
      out.str(' xml:')
      break
    case ANS_XMLNS:
      out.str(local !== 'xmlns' ? ' xmlns:' : ' ')
      break
    case ANS_XLINK:
      out.str(' xlink:')
      break
    default:
      out.wrapped(0x20, -1, local, 0x3d)
      out.unit(0x22)
      return
  }
  out.wrapped(-1, -1, local, 0x3d)
  out.unit(0x22)
}

// The plain flag. An element is plain when its start tag, as the current
// node's child in "in body", inserts it there with no other effect on the
// stack (no p closed, no li, dd or dt closed, no adoption agency, no mode
// or tokenizer change), and its end tag pops exactly it. Then the reparse
// of output made only of plain elements, text and comments is the tree.
// What decides it, per open element (bits of what its children see):
const S_P = 1 // a p in button scope
const S_LI = 2 // an li the li start tag steps would reach
const S_DD = 4 // a dd or dt those steps would reach
const S_A = 8 // an a ancestor
const S_NOBR = 16 // a nobr ancestor
const S_BUTTON = 32 // a button ancestor
const S_FORM = 64 // a form ancestor
const S_HEADING = 128 // the element is h1 to h6
// What the children are, in bits 8 to 10: flow content ("in body"), a
// table's parts, or foreign content. In the table kinds only the parts the
// parser inserts there as they are can be plain (each in its own parent:
// a tr only in a tbody, thead or tfoot), and only whitespace text, which
// "in table text" inserts where it is. In foreign content (not an
// integration point) every emitted element is plain: the walk emits only
// what the parser creates there (./walk.ts, nsFits), and a start tag there
// inserts a foreign element and its end tag pops it. An integration point's
// children are flow content again (annotation-xml's are not plain).
const S_SELECT = 1 << 11 // a select in scope
const K_SHIFT = 8
const K_BODY = 0
const K_TABLE = 1 << K_SHIFT // children of a table
const K_SECTION = 2 << K_SHIFT // of a tbody, thead or tfoot
const K_ROW = 3 << K_SHIFT // of a tr
const K_COLGROUP = 4 << K_SHIFT // of a colgroup
const K_FOREIGN = 5 << K_SHIFT // of an SVG or MathML element (not an integration point)
const K_MASK = 7 << K_SHIFT
/** What a cell's or a caption's children see: in body again, past the list's marker and a scope boundary. */
const CELL_CLEAR = S_P | S_LI | S_DD | S_A | S_NOBR | S_BUTTON | S_SELECT | S_HEADING | K_MASK
/**
 * What an integration point's children (svg foreignObject, desc and title;
 * MathML mi, mo, mn, ms and mtext) see: in body again, past a scope
 * boundary that is special, but with no marker (an a ancestor still counts).
 */
const INTEGRATION_CLEAR = S_P | S_LI | S_DD | S_NOBR | S_BUTTON | S_SELECT | S_HEADING | K_MASK

/** The "in body" start tag groups that can be plain (the rest never are). */
const PLAIN_GROUP = new Uint8Array(G.B_IGNORE + 1)
for (const g of [
  G.B_OTHER,
  G.B_FORMATTING,
  G.B_VOID,
  G.B_INPUT,
  G.B_PARAM,
  G.B_BLOCK,
  G.B_HEADING,
  G.B_PRE,
  G.B_FORM,
  G.B_LI,
  G.B_DD_DT,
  G.B_BUTTON,
  G.B_A,
  G.B_NOBR,
  G.B_APPLET,
  G.B_HR,
  G.B_TEXTAREA,
  G.B_NOSCRIPT,
  G.B_SELECT,
  G.B_OPTION,
  G.B_OPTGROUP,
  G.B_IFRAME,
  G.B_NOEMBED,
  G.B_XMP,
]) {
  PLAIN_GROUP[g] = 1
}

/** What "generate implied end tags" pops (optgroup is bit 1: option's steps leave it). */
const IMPLIED = new Uint8Array(G.KNOWN_TAGS)
for (const id of [G.DD, G.DT, G.LI, G.OPTION, G.P, G.RB, G.RP, G.RT, G.RTC]) IMPLIED[id] = 1
IMPLIED[G.OPTGROUP] = 2

/** Whether "generate implied end tags" (except optgroup, for `mask` 1) would pop `n`'s parent, the current node. */
function parentImplied(t: Tree, n: number, mask: number): boolean {
  const p = t.parent(n)
  return t.kind(p) === ELEMENT && t.ns(p) === NS_HTML && t.id(p) < G.KNOWN_TAGS && (IMPLIED[t.id(p)]! & mask) !== 0
}

/** Log entries (Serializer.log) besides emitted nodes. */
export const LOG_CLOSE = 0
export const LOG_END = -1
/** The longest log (kept between calls): a longer walk is not recorded. */
const LOG_MAX = 1 << 16

/** Contexts that parse as "in body". */
const isBodyContext = (id: number): boolean => id === G.BODY || id === G.TD || id === G.TH || id === G.CAPTION || id === G.FORM || id === G.SELECT

/** The state a context's children see (K_*), or -1 when no output in it is plain. */
function contextState(id: number): number {
  if (isBodyContext(id)) return K_BODY
  if (id === G.TABLE) return K_TABLE
  if (id === G.TBODY || id === G.THEAD || id === G.TFOOT) return K_SECTION
  if (id === G.TR) return K_ROW
  if (id === G.COLGROUP) return K_COLGROUP
  return -1
}

/** Whether `s[from, to)` is only whitespace (what "in table text" inserts where it is). */
function isWhitespace(s: string, from: number, to: number): boolean {
  for (let i = from; i < to; i++) {
    const c = s.charCodeAt(i)
    if (c !== 0x20 && c !== 0x0a && c !== 0x09 && c !== 0x0c && c !== 0x0d) return false
  }
  return true
}

/** Whether foreign element `n` is an HTML or MathML text integration point (whose children the parser reads as HTML). */
function isIntegrationPoint(t: Tree, n: number): boolean {
  const id = t.id(n)
  if (t.ns(n) === NS_SVG) return id === G.FOREIGNOBJECT || id === G.DESC || id === G.TITLE
  return id === G.MI || id === G.MO || id === G.MN || id === G.MS || id === G.MTEXT || id === G.ANNOTATION_XML
}

export class Serializer implements Sink {
  private readonly walker = new Walker()
  private readonly out = new Out()
  /** Whether the output so far is plain; after serialize(), whether the output is. */
  plain = true
  private formContext = false
  private selectContext = false
  /** Per open element, 0 to `sTop`: the S_* state its children see (index 0: the context; kept between calls). */
  private state = new Int32Array(64)
  private sTop = 0
  /** A pre, listing or textarea start tag was just written without the extra LF: a leading LF next would be dropped. */
  private lfDropped = false
  /**
   * The walk's calls, for the round-trip comparison to replay (./compare.ts)
   * instead of walking again: an emitted node, LOG_CLOSE or LOG_END; null
   * when the walk made more than LOG_MAX (it walks again then).
   */
  get log(): Int32Array | null {
    return this.logFull ? null : this.logBuf
  }
  logLen = 0
  private logBuf = new Int32Array(256)
  private logFull = false

  /** The serialization of `t`'s emitted tree in `ctx` (then `plain` says whether it is plain). */
  serialize(t: Tree, ctx: Context): string {
    this.out.reset(!t.setIllFormed && isWellFormed(t.input))
    const k = contextState(ctx.id)
    this.plain = k !== -1
    this.formContext = ctx.id === G.FORM
    this.selectContext = ctx.id === G.SELECT
    if (this.state.length > 65536) this.state = new Int32Array(64)
    this.sTop = 0
    this.state[0] = k === -1 ? 0 : k
    this.lfDropped = false
    this.logLen = 0
    this.logFull = false
    try {
      this.walker.walk(t, ctx, this)
      return this.out.result()
    } finally {
      this.out.release()
    }
  }

  /** Updates the plain flag for an element opened as the current node's child, and pushes its state. */
  private plainOpen(t: Tree, n: number, lf: boolean): void {
    this.lfDropped = false
    const s = this.state[this.sTop]!
    if ((s & K_MASK) !== K_BODY) {
      this.plainOpenIn(t, n, s)
      return
    }
    const id = t.id(n)
    const group = id < G.KNOWN_TAGS ? G.BODY_START[id]! : G.B_OTHER
    if (id === G.TITLE && t.ns(n) === NS_HTML) {
      // In body, a title start tag inserts a title element where it is and
      // closes nothing; its content is RCDATA, text the serializer escapes
      // (so it holds no "</title"), with no leading LF dropped.
      this.pushState(this.state[this.sTop]!)
      return
    }
    if (t.ns(n) !== NS_HTML) {
      // svg and math in body, and mglyph and malignmark in a MathML text
      // integration point: inserted where they are, closing nothing.
      this.pushState((s & ~(S_HEADING | K_MASK)) | K_FOREIGN)
      return
    }
    if (group === G.B_HEAD_RULES && id !== G.TEMPLATE) {
      // In body these are inserted where they are and close nothing: base,
      // basefont, bgsound, link and meta are popped at once, and noframes,
      // script and style hold raw text, which the walk emits only when it
      // can't end them early (no "</" or "<!--").
      this.pushState(s & ~(S_HEADING | K_MASK))
      return
    }
    if (group === G.B_TABLE) {
      if (s & S_P) this.plain = false
      else this.pushState((s & ~(S_HEADING | K_MASK)) | K_TABLE)
      return
    }
    if (PLAIN_GROUP[group] !== 1 || id === G.SELECTEDCONTENT) {
      // (A reparse copies an option's content into selectedcontent.)
      this.plain = false
      return
    }
    switch (group) {
      case G.B_BLOCK:
        if (s & S_P) this.plain = false
        break
      case G.B_HR:
        if (s & S_P || (s & S_SELECT && parentImplied(t, n, 3))) this.plain = false
        break
      case G.B_SELECT:
      case G.B_INPUT:
        // In a select (in scope, or the context) these close it or are ignored.
        if (s & S_SELECT || this.selectContext) this.plain = false
        break
      case G.B_OPTION:
        if (s & S_SELECT ? parentImplied(t, n, 1) : t.is(t.parent(n), G.OPTION)) this.plain = false
        break
      case G.B_OPTGROUP:
        if (s & S_SELECT ? parentImplied(t, n, 3) : t.is(t.parent(n), G.OPTION)) this.plain = false
        break
      case G.B_HEADING:
        if (s & (S_P | S_HEADING)) this.plain = false
        break
      case G.B_PRE:
        if (s & S_P) this.plain = false
        if (!lf) this.lfDropped = true
        break
      case G.B_TEXTAREA:
        // RCDATA, which the serializer escapes (so it holds no "</textarea"); a leading LF is dropped as after pre.
        if (!lf) this.lfDropped = true
        break
      // B_NOSCRIPT: raw text (scripting is on), which the walk emits only without "<", "&" or CR.
      // B_IFRAME, B_NOEMBED: raw text, which the walk emits only without "</" or "<!--".
      case G.B_XMP:
        if (s & S_P) this.plain = false
        break
      case G.B_LI:
        if (s & (S_P | S_LI)) this.plain = false
        break
      case G.B_DD_DT:
        if (s & (S_P | S_DD)) this.plain = false
        break
      case G.B_FORM:
        if (s & (S_P | S_FORM) || this.formContext) this.plain = false
        break
      case G.B_BUTTON:
        if (s & S_BUTTON) this.plain = false
        break
      case G.B_A:
        if (s & S_A) this.plain = false
        break
      case G.B_NOBR:
        if (s & S_NOBR) this.plain = false
        break
    }
    // What this element's children see.
    let c = s & ~S_HEADING
    if (id === G.P) c |= S_P
    else if (group === G.B_BUTTON) c &= ~S_P // a button scope boundary
    else if (group === G.B_APPLET) c &= ~(S_P | S_SELECT) // a scope boundary
    if (id === G.SELECT) c |= S_SELECT
    if (id === G.LI) c = (c & ~S_DD) | S_LI
    else if (id === G.DD || id === G.DT) c = (c & ~S_LI) | S_DD
    else if ((G.category(id) & G.SPECIAL) !== 0 && id !== G.ADDRESS && id !== G.DIV && id !== G.P) c &= ~(S_LI | S_DD)
    if (id === G.A) c |= S_A
    if (id === G.NOBR) c |= S_NOBR
    if (id === G.BUTTON) c |= S_BUTTON
    if (id === G.FORM) c |= S_FORM
    if (group === G.B_HEADING) c |= S_HEADING
    this.pushState(c)
  }

  /** plainOpen for an element whose parent's children are a table's parts or foreign content (state `s`). */
  private plainOpenIn(t: Tree, n: number, s: number): void {
    const k = s & K_MASK
    if (k === K_FOREIGN) {
      if (t.ns(n) === NS_HTML || (t.ns(n) === NS_MATH && t.id(n) === G.ANNOTATION_XML)) this.plain = false
      else if (isIntegrationPoint(t, n)) this.pushState((s & ~INTEGRATION_CLEAR) | K_BODY)
      else this.pushState(s & ~S_HEADING)
      return
    }
    if (t.ns(n) !== NS_HTML) {
      this.plain = false
      return
    }
    const id = t.id(n)
    let c: number
    if (k === K_TABLE && (id === G.TBODY || id === G.THEAD || id === G.TFOOT)) c = K_SECTION
    else if (k === K_TABLE && id === G.COLGROUP) c = K_COLGROUP
    else if (k === K_TABLE && id === G.CAPTION) c = K_BODY
    else if (k === K_SECTION && id === G.TR) c = K_ROW
    else if (k === K_ROW && (id === G.TD || id === G.TH)) c = K_BODY
    else if (k === K_COLGROUP && id === G.COL) c = K_COLGROUP // void: no children
    else {
      this.plain = false
      return
    }
    this.pushState((s & ~CELL_CLEAR) | c)
  }

  private pushState(c: number): void {
    if (++this.sTop === this.state.length) {
      const g = new Int32Array(this.state.length * 2)
      g.set(this.state)
      this.state = g
    }
    this.state[this.sTop] = c
  }

  private record(e: number): void {
    if (this.logLen === this.logBuf.length && !this.growLog()) return
    this.logBuf[this.logLen++] = e
  }

  /** Room for one more log entry, or false when the log is full (then it stays full). */
  private growLog(): boolean {
    if (this.logFull) return false
    if (this.logBuf.length >= LOG_MAX) {
      this.logFull = true
      return false
    }
    const log = new Int32Array(this.logBuf.length * 2)
    log.set(this.logBuf)
    this.logBuf = log
    return true
  }

  open(t: Tree, n: number, lf: boolean): void {
    this.record(n)
    if (this.plain) this.plainOpen(t, n, lf)
    const out = this.out
    out.wrapped(0x3c, -1, t.localName(n), -1)
    const attrs = t.attrs
    const template = t.is(n, G.TEMPLATE)
    for (let i = t.attrStart(n), e = i + t.attrLength(n); i < e; i++) {
      const fl = attrs[i * ATTR_STRIDE + 3]!
      if ((fl & A_REMOVED) !== 0 || (template && !emittedAttr(t, n, i))) continue
      if ((fl & 3) === ANS_NONE && fl >>> A_ADJ_SHIFT === 0) {
        out.wrapped(0x20, -1, t.attrNames.names[attrs[i * ATTR_STRIDE]!]!, 0x3d)
        out.unit(0x22)
      } else attrName(out, t, i)
      // The record read once (../html/tree.ts): a value the sanitizer set, an
      // A_REFS range, a string, or an input range (raw: its own serialization, ../html/canon.ts).
      const ov = t.over[i]!
      const o = i * ATTR_STRIDE
      const f = attrs[o + 3]!
      if (ov !== 0) out.escaped(t.strs[ov - 1]!, 0, t.strs[ov - 1]!.length, true)
      else if ((f & A_REFS) !== 0) out.escapedText(t.input, attrs[o + 1]!, attrs[o + 2]!, true)
      else if ((f & A_STR) !== 0) {
        const v = t.strs[attrs[o + 1]!]!
        if ((f & A_RAW) !== 0) out.range(v, 0, v.length)
        else out.escaped(v, 0, v.length, true)
      } else if ((f & A_RAW) !== 0) out.range(t.input, attrs[o + 1]!, attrs[o + 2]!)
      else out.escaped(t.input, attrs[o + 1]!, attrs[o + 2]!, true)
      out.unit(0x22)
    }
    out.unit(0x3e)
    if (lf) out.unit(0x0a)
  }

  text(t: Tree, n: number, raw: boolean): void {
    this.record(n)
    if (this.lfDropped) this.afterDroppedLf(t, n)
    if (this.plain && (this.state[this.sTop]! & K_MASK) !== K_BODY && (this.state[this.sTop]! & K_MASK) !== K_FOREIGN) this.tableText(t, n)
    if (raw || t.dataRaw(n)) this.rawText(t, n, raw)
    else this.out.escaped(t.dataSrc(n), t.dataFrom(n), t.dataTo(n), false)
  }

  /** Text among a table's parts is plain when it is whitespace, which "in table text" inserts where it is. */
  private tableText(t: Tree, n: number): void {
    if (t.dataRaw(n) || !isWhitespace(t.dataSrc(n), t.dataFrom(n), t.dataTo(n))) this.plain = false
  }

  private afterDroppedLf(t: Tree, n: number): void {
    if (firstUnit(t, n) === 0x0a) this.plain = false
    this.lfDropped = false
  }

  /** Text in raw text content (`raw`), or raw text (../html/canon.ts), read through its references. */
  private rawText(t: Tree, n: number, raw: boolean): void {
    const src = t.dataSrc(n)
    const from = t.dataFrom(n)
    const to = t.dataTo(n)
    if (t.dataRaw(n)) {
      if (raw) this.out.str(decodeText(src, from, to))
      else this.out.escapedText(src, from, to)
    } else this.out.range(src, from, to)
  }

  comment(t: Tree, n: number): void {
    this.record(n)
    this.lfDropped = false
    const out = this.out
    out.str('<!--')
    out.range(t.dataSrc(n), t.dataFrom(n), t.dataTo(n))
    out.str('-->')
  }

  close(t: Tree, n: number): void {
    this.record(LOG_CLOSE)
    this.lfDropped = false
    if (this.plain) this.sTop--
    if (t.ns(n) === NS_HTML && isVoid(t.id(n))) return
    this.out.wrapped(0x3c, 0x2f, t.localName(n), 0x3e)
  }

  end(): void {
    this.record(LOG_END)
  }
}
