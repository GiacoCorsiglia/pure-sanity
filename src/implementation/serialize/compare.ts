// The round-trip comparison (docs/SPEC.md, "Deviations" §1, step 2): the
// emitted tree (./walk.ts) against the reparse of its serialization,
// structurally, as DOM node equality defines it but recursing into
// template contents; adjacent text nodes compare as one, `for` on
// templates is never compared (never emitted), and the reparsed children
// of `<selectedcontent>` are ignored. Strings are compared where they are,
// never built beyond the text runs.

import { KNOWN_TAGS, SELECTEDCONTENT, TEMPLATE } from '../html/tags.ts'
import { COMMENT, ELEMENT, NS_HTML, TEXT, type Tree } from '../html/tree.ts'
import { type Context, emittedAttr, type Sink, Walker } from './walk.ts'

const MISMATCH = Symbol('mismatch')
/** fNext value: the reparsed node's children are not compared. */
const IGNORE = -1

export class Comparer implements Sink {
  private readonly walker = new Walker()
  private r!: Tree
  // Per open level: the reparsed node and its next child to match.
  private fNode: number[] = []
  private fNext: number[] = []
  private pending = ''

  /** Whether `r`'s root children equal `t`'s emitted tree in `ctx`. */
  equal(t: Tree, ctx: Context, r: Tree): boolean {
    this.r = r
    this.fNode.length = 0
    this.fNext.length = 0
    this.fNode.push(r.root)
    this.fNext.push(r.firstChild(r.root))
    this.pending = ''
    try {
      this.walker.walk(t, ctx, this)
      this.flushText()
      return this.fNext.length === 0 || this.fNext[this.fNext.length - 1] === 0 || this.fNext[this.fNext.length - 1] === IGNORE
    } catch (e) {
      if (e === MISMATCH) return false
      throw e
    } finally {
      this.pending = ''
    }
  }

  /** The next reparsed node at this level (0: none); a level whose children are ignored has none to match. */
  private next(): number {
    const top = this.fNext.length - 1
    const m = this.fNext[top]!
    if (m === IGNORE) throw MISMATCH
    return m
  }

  private advance(m: number): void {
    this.fNext[this.fNext.length - 1] = this.r.next(m)
  }

  private flushText(): void {
    if (this.pending === '') return
    const r = this.r
    const want = this.pending
    this.pending = ''
    let at = 0
    let m = this.next()
    while (m !== 0 && r.kind(m) === TEXT) {
      const d = r.data(m)
      if (!want.startsWith(d, at)) throw MISMATCH
      at += d.length
      m = r.next(m)
    }
    if (at !== want.length) throw MISMATCH
    this.fNext[this.fNext.length - 1] = m
  }

  open(t: Tree, n: number, _lf: boolean): void {
    this.flushText()
    const r = this.r
    const m = this.next()
    if (m === 0 || r.kind(m) !== ELEMENT || r.ns(m) !== t.ns(n)) throw MISMATCH
    const a = t.id(n)
    const b = r.id(m)
    if (a < KNOWN_TAGS || b < KNOWN_TAGS ? a !== b : t.localName(n) !== r.localName(m)) throw MISMATCH
    // Attributes, in order (the serialization writes them in order and the reparse keeps it).
    let j = r.attrStart(m)
    const je = j + r.attrLength(m)
    for (let i = t.attrStart(n), e = i + t.attrLength(n); i < e; i++) {
      if (!emittedAttr(t, n, i)) continue
      while (j < je && !emittedAttr(r, m, j)) j++
      if (j === je || t.attrNs(i) !== r.attrNs(j) || t.attrLocalName(i) !== r.attrLocalName(j) || t.attrValue(i) !== r.attrValue(j)) throw MISMATCH
      j++
    }
    while (j < je && !emittedAttr(r, m, j)) j++
    if (j !== je) throw MISMATCH
    this.advance(m)
    const html = t.ns(n) === NS_HTML
    this.fNode.push(m)
    this.fNext.push(html && a === SELECTEDCONTENT ? IGNORE : html && a === TEMPLATE ? r.firstChild(r.contents(m)) : r.firstChild(m))
  }

  text(t: Tree, n: number, _raw: boolean): void {
    this.pending += t.data(n)
  }

  comment(t: Tree, n: number): void {
    this.flushText()
    const r = this.r
    const m = this.next()
    if (m === 0 || r.kind(m) !== COMMENT || r.data(m) !== t.data(n)) throw MISMATCH
    this.advance(m)
  }

  close(_t: Tree, _n: number): void {
    this.flushText()
    const rest = this.fNext.pop()!
    this.fNode.pop()
    if (rest !== 0 && rest !== IGNORE) throw MISMATCH
  }

  end(): void {
    // After <plaintext> everything is its text: nothing may follow at any level.
    this.flushText()
    for (const rest of this.fNext) if (rest !== 0 && rest !== IGNORE) throw MISMATCH
    this.fNext.length = 0
  }
}
