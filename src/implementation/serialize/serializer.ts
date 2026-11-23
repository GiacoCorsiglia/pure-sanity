// The HTML fragment serialization algorithm (whatwg/html §13.3) over the
// emitted tree (./walk.ts), with SPEC's additions ("Deviations" §1):
// CR as `&#13;`, the extra LF after `<pre>`, `<textarea>` and `<listing>`.
// It also computes the "plain" flag (docs/FINDINGS.md §7): output whose
// reparse can't differ, so the round-trip check can skip it.

import { decodeText } from '../html/canon.ts'
import * as G from '../html/tags.ts'
import { A_ADJ_SHIFT, A_RAW, A_REFS, A_REMOVED, A_STR, ANS_NONE, ANS_XLINK, ANS_XML, ANS_XMLNS, ATTR_STRIDE, isWellFormed, NS_HTML, type Tree } from '../html/tree.ts'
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

/** The "in body" start tag groups that can be plain (the rest never are). */
const PLAIN_GROUP = new Uint8Array(G.B_IGNORE + 1)
for (const g of [G.B_OTHER, G.B_FORMATTING, G.B_VOID, G.B_INPUT, G.B_PARAM, G.B_BLOCK, G.B_HEADING, G.B_PRE, G.B_FORM, G.B_LI, G.B_DD_DT, G.B_BUTTON, G.B_A, G.B_NOBR, G.B_APPLET, G.B_HR]) {
  PLAIN_GROUP[g] = 1
}

/** Log entries (Serializer.log) besides emitted nodes. */
export const LOG_CLOSE = 0
export const LOG_END = -1
/** The longest log (kept between calls): a longer walk is not recorded. */
const LOG_MAX = 1 << 16

/** Contexts that parse as "in body". */
const isBodyContext = (id: number): boolean => id === G.BODY || id === G.TD || id === G.TH || id === G.CAPTION || id === G.FORM

export class Serializer implements Sink {
  private readonly walker = new Walker()
  private readonly out = new Out()
  /** Whether the output so far is plain; after serialize(), whether the output is. */
  plain = true
  private formContext = false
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
    this.plain = isBodyContext(ctx.id)
    this.formContext = ctx.id === G.FORM
    if (this.state.length > 65536) this.state = new Int32Array(64)
    this.sTop = 0
    this.state[0] = 0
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
    const id = t.id(n)
    const group = id < G.KNOWN_TAGS ? G.BODY_START[id]! : G.B_OTHER
    if (id === G.TITLE && t.ns(n) === NS_HTML) {
      // In body, a title start tag inserts a title element where it is and
      // closes nothing; its content is RCDATA, text the serializer escapes
      // (so it holds no "</title"), with no leading LF dropped.
      this.pushState(this.state[this.sTop]!)
      return
    }
    if (t.ns(n) !== NS_HTML || PLAIN_GROUP[group] !== 1) {
      this.plain = false
      return
    }
    const s = this.state[this.sTop]!
    switch (group) {
      case G.B_BLOCK:
      case G.B_HR:
        if (s & S_P) this.plain = false
        break
      case G.B_HEADING:
        if (s & (S_P | S_HEADING)) this.plain = false
        break
      case G.B_PRE:
        if (s & S_P) this.plain = false
        if (!lf) this.lfDropped = true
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
    else if (group === G.B_BUTTON || group === G.B_APPLET) c &= ~S_P // button scope boundaries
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
    if (raw || t.dataRaw(n)) this.rawText(t, n, raw)
    else this.out.escaped(t.dataSrc(n), t.dataFrom(n), t.dataTo(n), false)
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
