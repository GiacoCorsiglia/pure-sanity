// The HTML fragment serialization algorithm (whatwg/html §13.3) over the
// emitted tree (./walk.ts), with SPEC's additions ("Deviations" §1):
// CR as `&#13;`, the extra LF after `<pre>`, `<textarea>` and `<listing>`.
// It also computes the "plain" flag (docs/FINDINGS.md §7): output whose
// reparse can't differ, so the round-trip check can skip it.

import * as G from '../html/tags.ts'
import { ANS_XLINK, ANS_XML, ANS_XMLNS, NS_HTML, type Tree } from '../html/tree.ts'
import { type Context, emittedAttr, isVoid, type Sink, Walker } from './walk.ts'

const AMP = /[& <>\r]/
const AMP_ATTR = /[& <>"\r]/

function escape(s: string, attr: boolean): string {
  if (!(attr ? AMP_ATTR : AMP).test(s)) return s
  let out = ''
  let last = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    let r: string
    if (c === 0x26) r = '&amp;'
    else if (c === 0xa0) r = '&nbsp;'
    else if (c === 0x3c) r = '&lt;'
    else if (c === 0x3e) r = '&gt;'
    else if (c === 0x0d) r = '&#13;'
    else if (c === 0x22 && attr) r = '&quot;'
    else continue
    out += s.slice(last, i) + r
    last = i + 1
  }
  return out + s.slice(last)
}

/** An attribute's serialized name (§13.3). */
function attrName(t: Tree, i: number): string {
  const local = t.attrLocalName(i)
  switch (t.attrNs(i)) {
    case ANS_XML:
      return `xml:${local}`
    case ANS_XMLNS:
      return local === 'xmlns' ? 'xmlns' : `xmlns:${local}`
    case ANS_XLINK:
      return `xlink:${local}`
  }
  return local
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

/** Contexts that parse as "in body". */
const isBodyContext = (id: number): boolean => id === G.BODY || id === G.TD || id === G.TH || id === G.CAPTION || id === G.FORM

export class Serializer implements Sink {
  private readonly walker = new Walker()
  private parts: string[] = []
  private cur = ''
  /** Whether the output so far is plain. */
  private plain = true
  private formContext = false
  /** Per open element: the S_* state its children see (index 0: the context). */
  private state: number[] = [0]
  /** A pre, listing or textarea start tag was just written without the extra LF: a leading LF next would be dropped. */
  private lfDropped = false

  /** The serialization of `t`'s emitted tree in `ctx`, and whether it is plain. */
  serialize(t: Tree, ctx: Context): { html: string; plain: boolean } {
    this.parts.length = 0
    this.cur = ''
    this.plain = isBodyContext(ctx.id)
    this.formContext = ctx.id === G.FORM
    this.state.length = 1
    this.state[0] = 0
    this.lfDropped = false
    this.walker.walk(t, ctx, this)
    this.flush()
    const html = this.parts.length === 1 ? this.parts[0]! : this.parts.join('')
    this.parts.length = 0
    return { html, plain: this.plain }
  }

  private write(s: string): void {
    this.cur += s
    if (this.cur.length > 4096) this.flush()
  }

  private flush(): void {
    if (this.cur !== '') this.parts.push(this.cur)
    this.cur = ''
  }

  /** Updates the plain flag for an element opened as the current node's child, and pushes its state. */
  private plainOpen(t: Tree, n: number, lf: boolean): void {
    this.lfDropped = false
    const id = t.id(n)
    const group = id < G.KNOWN_TAGS ? G.BODY_START[id]! : G.B_OTHER
    if (t.ns(n) !== NS_HTML || PLAIN_GROUP[group] !== 1) {
      this.plain = false
      return
    }
    const s = this.state[this.state.length - 1]!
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
    this.state.push(c)
  }

  open(t: Tree, n: number, lf: boolean): void {
    if (this.plain) this.plainOpen(t, n, lf)
    let s = `<${t.localName(n)}`
    for (let i = t.attrStart(n), e = i + t.attrLength(n); i < e; i++) {
      if (emittedAttr(t, n, i)) s += ` ${attrName(t, i)}="${escape(t.attrValue(i), true)}"`
    }
    this.write(lf ? `${s}>\n` : `${s}>`)
  }

  text(t: Tree, n: number, raw: boolean): void {
    const d = t.data(n)
    if (this.lfDropped) {
      if (d.charCodeAt(0) === 0x0a) this.plain = false
      this.lfDropped = false
    }
    this.write(raw ? d : escape(d, false))
  }

  comment(t: Tree, n: number): void {
    this.lfDropped = false
    this.write(`<!--${t.data(n)}-->`)
  }

  close(t: Tree, n: number): void {
    this.lfDropped = false
    if (this.plain) this.state.pop()
    if (t.ns(n) === NS_HTML && isVoid(t.id(n))) return
    this.write(`</${t.localName(n)}>`)
  }

  end(): void {}
}
