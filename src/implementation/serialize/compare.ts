// The round-trip comparison (docs/SPEC.md, "Deviations" §1, step 2): the
// emitted tree (./walk.ts) against the reparse of its serialization,
// structurally, as DOM node equality defines it but recursing into
// template contents; adjacent text nodes compare as one, `for` on
// templates is never compared (never emitted), and the reparsed children
// of `<selectedcontent>` are ignored. Strings are compared where they are,
// never built beyond the text runs.

import { refLength, refUnit, TextCursor } from '../html/canon.ts'
import { BODY, KNOWN_TAGS, SELECTEDCONTENT, TEMPLATE } from '../html/tags.ts'
import { COMMENT, ELEMENT, NS_HTML, TEXT, type Tree } from '../html/tree.ts'
import { LOG_CLOSE, LOG_END } from './serializer.ts'
import { type Context, emittedAttr, type Sink, Walker } from './walk.ts'

const MISMATCH = Symbol('mismatch')
/** fNext value: the reparsed node's children are not compared. */
const IGNORE = -1

/** Whether `a[af, at)` and `b[bf, bt)` are the same units. */
function same(a: string, af: number, at: number, b: string, bf: number, bt: number): boolean {
  if (at - af !== bt - bf) return false
  for (let i = af, j = bf; i < at; i++, j++) if (a.charCodeAt(i) !== b.charCodeAt(j)) return false
  return true
}

/** Whether `a[af, at)` and `b[bf, bt)` decode to the same units, each read through its references when raw (../html/canon.ts). */
function sameDecoded(a: string, af: number, at: number, aRaw: boolean, b: string, bf: number, bt: number, bRaw: boolean): boolean {
  let i = af
  let j = bf
  while (i < at && j < bt) {
    let x = a.charCodeAt(i)
    if (aRaw && x === 0x26) {
      x = refUnit(a, i)
      i += refLength(a, i)
    } else i++
    let y = b.charCodeAt(j)
    if (bRaw && y === 0x26) {
      y = refUnit(b, j)
      j += refLength(b, j)
    } else j++
    if (x !== y) return false
  }
  return i === at && j === bt
}

export class Comparer implements Sink {
  private readonly walker = new Walker()
  private r!: Tree
  // Per open level, 0 to `top`: the reparsed node's next child to match (kept between calls).
  private fNext = new Int32Array(64)
  private top = 0
  // The reparsed text node the emitted text is being matched against (0: none), and what is left of it.
  private tm = 0
  private readonly b = new TextCursor()
  private readonly a = new TextCursor()

  /**
   * Whether `r`'s root children equal `t`'s emitted tree in `ctx`; `log`:
   * the serializer's record of that walk (./serializer.ts), replayed instead of walking again.
   */
  equal(t: Tree, ctx: Context, r: Tree, log: Int32Array | null = null, logLen = 0): boolean {
    this.r = r
    if (this.fNext.length > 65536) this.fNext = new Int32Array(64)
    this.top = 0
    this.fNext[0] = r.firstChild(r.root)
    this.tm = 0
    this.b.set('', 0, 0, false)
    try {
      if (log === null) this.walker.walk(t, ctx, this)
      else this.replay(t, log, logLen)
      this.flushText()
      return this.top < 0 || this.fNext[this.top] === 0 || this.fNext[this.top] === IGNORE
    } catch (e) {
      if (e === MISMATCH) return false
      throw e
    } finally {
      this.a.release()
      this.b.release()
    }
  }

  private replay(t: Tree, log: Int32Array, len: number): void {
    for (let i = 0; i < len; i++) {
      const e = log[i]!
      if (e === LOG_CLOSE) this.close(t, 0)
      else if (e === LOG_END) this.end()
      else {
        const k = t.kind(e)
        if (k === ELEMENT) this.open(t, e, false)
        else if (k === TEXT) this.text(t, e, false)
        else this.comment(t, e)
      }
    }
  }

  private readonly c = new TextCursor()
  private readonly d = new TextCursor()

  /** Whether attribute `i` of `t` and `j` of `r`, one of them an A_REFS value, decode the same. */
  private sameRefs(t: Tree, i: number, r: Tree, j: number): boolean {
    const c = this.c
    const d = this.d
    if (t.attrRefs(i)) c.set(t.input, t.refsFrom(i), t.refsTo(i), true, true)
    else c.set(t.attrSrc(i), t.attrFrom(i), t.attrTo(i), t.attrRaw(i), true)
    if (r.attrRefs(j)) d.set(r.input, r.refsFrom(j), r.refsTo(j), true, true)
    else d.set(r.attrSrc(j), r.attrFrom(j), r.attrTo(j), r.attrRaw(j), true)
    let ok = true
    while (!c.done() && !d.done()) {
      if (c.next() !== d.next()) {
        ok = false
        break
      }
    }
    ok = ok && c.done() && d.done()
    c.release()
    d.release()
    return ok
  }

  /** The next reparsed node at this level (0: none); a level whose children are ignored has none to match. */
  private next(): number {
    const m = this.fNext[this.top]!
    if (m === IGNORE) throw MISMATCH
    return m
  }

  private advance(m: number): void {
    this.fNext[this.top] = this.r.next(m)
  }

  /** Ends a run of emitted text: it must have ended exactly at the end of a reparsed text node. */
  private flushText(): void {
    if (this.tm === 0) return
    if (!this.b.done()) throw MISMATCH
    this.fNext[this.top] = this.r.next(this.tm)
    this.tm = 0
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
      if (j === je || t.attrNs(i) !== r.attrNs(j) || t.attrLocalName(i) !== r.attrLocalName(j)) throw MISMATCH
      if (t.attrRefs(i) || r.attrRefs(j)) {
        if (!this.sameRefs(t, i, r, j)) throw MISMATCH
      } else if (t.attrRaw(i) || r.attrRaw(j)) {
        if (!sameDecoded(t.attrSrc(i), t.attrFrom(i), t.attrTo(i), t.attrRaw(i), r.attrSrc(j), r.attrFrom(j), r.attrTo(j), r.attrRaw(j))) throw MISMATCH
      } else if (!same(t.attrSrc(i), t.attrFrom(i), t.attrTo(i), r.attrSrc(j), r.attrFrom(j), r.attrTo(j))) throw MISMATCH
      j++
    }
    while (j < je && !emittedAttr(r, m, j)) j++
    if (j !== je) throw MISMATCH
    this.advance(m)
    const html = t.ns(n) === NS_HTML
    if (++this.top === this.fNext.length) {
      const f = new Int32Array(this.fNext.length * 2)
      f.set(this.fNext)
      this.fNext = f
    }
    this.fNext[this.top] = html && a === SELECTEDCONTENT ? IGNORE : html && a === TEMPLATE ? r.firstChild(r.contents(m)) : r.firstChild(m)
  }

  /** Matches emitted text against the reparsed text nodes, which may split it differently; raw text (../html/canon.ts) is read decoded. */
  text(t: Tree, n: number, _raw: boolean): void {
    const a = this.a
    const b = this.b
    a.set(t.dataSrc(n), t.dataFrom(n), t.dataTo(n), t.dataRaw(n))
    const r = this.r
    while (!a.done()) {
      if (b.done()) {
        const m = this.tm === 0 ? this.next() : r.next(this.tm)
        if (m === 0 || r.kind(m) !== TEXT) throw MISMATCH
        this.tm = m
        b.set(r.dataSrc(m), r.dataFrom(m), r.dataTo(m), r.dataRaw(m))
        continue
      }
      const ka = a.run()
      const kb = ka > 0 ? b.run() : 0
      if (kb > 0) {
        const k = ka < kb ? ka : kb
        if (!same(a.src, a.at, a.at + k, b.src, b.at, b.at + k)) throw MISMATCH
        a.skip(k)
        b.skip(k)
        continue
      }
      if (a.next() !== b.next()) throw MISMATCH
    }
  }

  comment(t: Tree, n: number): void {
    this.flushText()
    const r = this.r
    const m = this.next()
    if (m === 0 || r.kind(m) !== COMMENT || !same(t.dataSrc(n), t.dataFrom(n), t.dataTo(n), r.dataSrc(m), r.dataFrom(m), r.dataTo(m))) throw MISMATCH
    this.advance(m)
  }

  close(_t: Tree, _n: number): void {
    this.flushText()
    const rest = this.fNext[this.top--]!
    if (rest !== 0 && rest !== IGNORE) throw MISMATCH
  }

  end(): void {
    // After <plaintext> everything is its text: nothing may follow at any level, but for the empty
    // <body> the end of input implies after a <plaintext> in <head> (a template there, in the html context).
    this.flushText()
    const r = this.r
    for (let i = 0; i <= this.top; i++) {
      const m = this.fNext[i]!
      if (m === 0 || m === IGNORE) continue
      if (r.kind(m) === ELEMENT && r.ns(m) === NS_HTML && r.is(m, BODY) && r.attrLength(m) === 0 && r.firstChild(m) === 0 && r.next(m) === 0) continue
      throw MISMATCH
    }
    this.top = -1
  }
}
