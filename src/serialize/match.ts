// Does a reparsed tree equal the tree a sanitize-mode serialization emitted?
// Compared on the arenas, without materializing strings: the emitted side is
// the Serializer's `log` over the original tree (what it skipped, unwrapped
// or dropped is already left out), the other side is the reparse, walked
// from its root. Equality is the DOM's (isEqualNode) modulo text merging: a
// run of adjacent emitted text nodes must reparse as one text node with
// their concatenated data, or as none if that is empty.
//
// One rule the log doesn't capture is repeated here: a sanitize-mode
// <template> never has its `for` attribute emitted. And <selectedcontent>
// is emitted empty, so its reparsed children (the parser's clone of the
// selected option, which browsers recreate anyway) are not compared.

import {
  ATTR_ADJ_SHIFT,
  ATTR_NAME_IN_BUF,
  ATTR_REMOVED,
  ATTR_STRIDE,
  ATTR_VALUE_IN_BUF,
  NamespaceId,
  NodeFlag,
  NodeKind,
  type Tree,
} from '../tree/arena.ts'
import { TagId as T } from '../tokenizer/tag-ids.ts'

const HTML = NamespaceId.HTML

/** Reusable (its stack grows on demand); not reentrant. */
export class TreeMatcher {
  private stack = new Int32Array(64)

  // Cursor over the reparsed text node's segments (textMatches).
  private segNext = 0
  private pos = 0
  private end = 0
  private inBuf = false

  /**
   * Does `b` (a reparse, from its root) hold exactly the tree that
   * `log[0, logLen)` (Serializer.log, over `a`) emitted?
   */
  matches(a: Tree, log: Int32Array, logLen: number, b: Tree): boolean {
    const next = b.nextSibling
    let stack = this.stack
    let sp = 0
    let i = 0
    let r = b.firstChild[b.root]!
    for (;;) {
      if (i === logLen && sp === 0) return r === 0
      // An end, or the end of the log (output cut short by <plaintext>).
      const e = i < logLen ? log[i]! : 0
      if (e === 0) {
        if (r !== 0 || sp === 0) return false
        if (i < logLen) i++
        r = next[stack[--sp]!]!
        continue
      }
      switch (a.kind[e]) {
        case NodeKind.TEXT: {
          let j = i + 1
          while (j < logLen && log[j] !== 0 && a.kind[log[j]!] === NodeKind.TEXT) j++
          const m = this.textMatches(a, log, i, j, b, r)
          if (m < 0) return false
          i = j
          r = m
          continue
        }
        case NodeKind.ELEMENT: {
          if (r === 0 || !this.elementMatches(a, e, b, r)) return false
          i++
          if (a.tag[e] === T.SELECTEDCONTENT && a.ns[e] === HTML) {
            // Emitted empty (log: start, end); the reparse may fill it.
            i++
            r = next[r]!
            continue
          }
          if (sp === stack.length) {
            const g = new Int32Array(stack.length * 2)
            g.set(stack)
            stack = this.stack = g
          }
          stack[sp++] = r
          const c = b.templateContents(r)
          r = b.firstChild[c !== 0 ? c : r]!
          continue
        }
        case NodeKind.COMMENT:
          if (r === 0 || b.kind[r] !== NodeKind.COMMENT || !this.dataEq(a, e, b, r)) return false
          break
        case NodeKind.DOCTYPE:
          if (r === 0 || b.kind[r] !== NodeKind.DOCTYPE || a.doctypeName(e) !== b.doctypeName(r)) return false
          break
        default:
          return false
      }
      i++
      r = next[r]!
    }
  }

  private elementMatches(a: Tree, e: number, b: Tree, r: number): boolean {
    if (b.kind[r] !== NodeKind.ELEMENT || a.ns[e] !== b.ns[r] || a.tag[e] !== b.tag[r]) return false
    if (a.tag[e] === 0 && !rangeEq(
      a, a.c[e]!, a.d[e]!, (a.flags[e]! & NodeFlag.NAME_IN_BUF) !== 0,
      b, b.c[r]!, b.d[r]!, (b.flags[r]! & NodeFlag.NAME_IN_BUF) !== 0,
    )) return false
    const dropFor = a.tag[e] === T.TEMPLATE && a.ns[e] === HTML
    const aa = a.attrs
    const ba = b.attrs
    let j = b.a[r]!
    const bEnd = b.b[r]!
    for (let i = a.a[e]!, aEnd = a.b[e]!; i < aEnd; i++) {
      const p = i * ATTR_STRIDE
      const f = aa[p + 4]!
      if ((f & ATTR_REMOVED) !== 0) continue
      const adj = f >>> ATTR_ADJ_SHIFT
      const nameInBuf = (f & ATTR_NAME_IN_BUF) !== 0
      if (dropFor && adj === 0 && rangeIsFor(a, aa[p]!, aa[p + 1]!, nameInBuf)) continue
      // The reparse has no removed records.
      if (j === bEnd) return false
      const q = j * ATTR_STRIDE
      const g = ba[q + 4]!
      if (adj !== g >>> ATTR_ADJ_SHIFT) return false
      if (adj === 0 && !rangeEq(a, aa[p]!, aa[p + 1]!, nameInBuf, b, ba[q]!, ba[q + 1]!, (g & ATTR_NAME_IN_BUF) !== 0)) return false
      if (!rangeEq(
        a, aa[p + 2]!, aa[p + 3]!, (f & ATTR_VALUE_IN_BUF) !== 0,
        b, ba[q + 2]!, ba[q + 3]!, (g & ATTR_VALUE_IN_BUF) !== 0,
      )) return false
      j++
    }
    return j === bEnd
  }

  private dataEq(a: Tree, e: number, b: Tree, r: number): boolean {
    return rangeEq(
      a, a.a[e]!, a.b[e]!, (a.flags[e]! & NodeFlag.DATA_IN_BUF) !== 0,
      b, b.a[r]!, b.b[r]!, (b.flags[r]! & NodeFlag.DATA_IN_BUF) !== 0,
    )
  }

  /**
   * Text nodes log[i, j) of `a`, concatenated, against reparsed node `r`.
   * Returns the reparsed node after the match (`r` itself if the run is
   * empty), or -1.
   */
  private textMatches(a: Tree, log: Int32Array, i: number, j: number, b: Tree, r: number): number {
    let total = 0
    for (let k = i; k < j; k++) total += textLength(a, log[k]!)
    if (total === 0) return r
    if (r === 0 || b.kind[r] !== NodeKind.TEXT || textLength(b, r) !== total) return -1
    // Walk r's segments with the cursor while walking the run's.
    this.pos = b.a[r]!
    this.end = b.b[r]!
    this.inBuf = (b.flags[r]! & NodeFlag.DATA_IN_BUF) !== 0
    this.segNext = b.c[r]!
    const g = a.segs
    for (let k = i; k < j; k++) {
      const n = log[k]!
      if (!this.segMatches(a, a.a[n]!, a.b[n]!, (a.flags[n]! & NodeFlag.DATA_IN_BUF) !== 0, b)) return -1
      for (let s = a.c[n]!; s !== 0; s = g[s + 3]!) {
        if (!this.segMatches(a, g[s]!, g[s + 1]!, (g[s + 2]! & 1) !== 0, b)) return -1
      }
    }
    return b.nextSibling[r]!
  }

  /** Range [s, e) of `a` against the next e - s units under the cursor (there are that many). */
  private segMatches(a: Tree, s: number, e: number, inBuf: boolean, b: Tree): boolean {
    const ac = a.chars
    const ai = a.input
    const bc = b.chars
    const bi = b.input
    for (let k = s; k < e; k++) {
      while (this.pos === this.end) {
        const g = b.segs
        const x = this.segNext
        this.pos = g[x]!
        this.end = g[x + 1]!
        this.inBuf = (g[x + 2]! & 1) !== 0
        this.segNext = g[x + 3]!
      }
      const ca = inBuf ? ac[k]! : ai.charCodeAt(k)
      const cb = this.inBuf ? bc[this.pos]! : bi.charCodeAt(this.pos)
      if (ca !== cb) return false
      this.pos++
    }
    return true
  }
}

function textLength(t: Tree, n: number): number {
  let len = t.b[n]! - t.a[n]!
  const g = t.segs
  for (let s = t.c[n]!; s !== 0; s = g[s + 3]!) len += g[s + 1]! - g[s]!
  return len
}

/** Are two string ranges (each in its tree's input, or `chars` if inBuf) equal? */
function rangeEq(a: Tree, as: number, ae: number, aBuf: boolean, b: Tree, bs: number, be: number, bBuf: boolean): boolean {
  if (ae - as !== be - bs) return false
  const ac = a.chars
  const bc = b.chars
  const ai = a.input
  const bi = b.input
  for (let i = as, j = bs; i < ae; i++, j++) {
    if ((aBuf ? ac[i]! : ai.charCodeAt(i)) !== (bBuf ? bc[j]! : bi.charCodeAt(j))) return false
  }
  return true
}

function rangeIsFor(t: Tree, s: number, e: number, inBuf: boolean): boolean {
  if (e - s !== 3) return false
  if (!inBuf) return t.input.startsWith('for', s)
  return t.chars[s] === 0x66 && t.chars[s + 1] === 0x6f && t.chars[s + 2] === 0x72
}
