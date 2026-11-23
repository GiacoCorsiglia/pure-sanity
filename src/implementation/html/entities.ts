// Named and numeric character references (HTML §13.2.5.72–80), for the
// tokenizer. The named references are a trie built on first use from the
// generated tables (../names/entities.ts).

import { ENTITY_NAMES, ENTITY_VALUES } from '../names/entities.ts'

// The trie: node 0 is the root. A node's children are edges sorted by code
// unit, `first[node]` to `first[node] + count[node]` in `edgeChar`/`edgeTo`;
// `value[node]` is the index of the reference that ends there, plus one (0:
// none).
let first: Int32Array
let count: Uint8Array
let value: Uint16Array
let edgeChar: Uint16Array
let edgeTo: Int32Array
let values: string[] | undefined

function build(): void {
  values = ENTITY_VALUES.split('\u0001')
  // Children per node, built as arrays first (once per process).
  const kids: Map<number, number>[] = [new Map()]
  const ends: number[] = [0]
  const add = (name: string, i: number): void => {
    let node = 0
    for (let k = 0; k < name.length; k++) {
      const c = name.charCodeAt(k)
      let next = kids[node]!.get(c)
      if (next === undefined) {
        next = kids.length
        kids.push(new Map())
        ends.push(0)
        kids[node]!.set(c, next)
      }
      node = next
    }
    ends[node] = i + 1
  }
  // Undo the front coding (see ../names/entities.ts).
  let prev = ''
  ENTITY_NAMES.split(' ').forEach((coded, i) => {
    const name = prev.slice(0, coded.charCodeAt(0) - 48) + coded.slice(1)
    prev = name
    if (name.endsWith('*')) {
      add(name.slice(0, -1), i)
      add(`${name.slice(0, -1)};`, i)
    } else add(name, i)
  })
  const n = kids.length
  first = new Int32Array(n)
  count = new Uint8Array(n)
  value = Uint16Array.from(ends)
  edgeChar = new Uint16Array(n)
  edgeTo = new Int32Array(n)
  let e = 0
  for (let node = 0; node < n; node++) {
    const sorted = [...kids[node]!].sort((a, b) => a[0] - b[0])
    first[node] = e
    count[node] = sorted.length
    for (const [c, to] of sorted) {
      edgeChar[e] = c
      edgeTo[e] = to
      e++
    }
  }
}

function child(node: number, c: number): number {
  let lo = first[node]!
  let hi = lo + count[node]! - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const m = edgeChar[mid]!
    if (m === c) return edgeTo[mid]!
    if (m < c) lo = mid + 1
    else hi = mid - 1
  }
  return -1
}

/** The result of a match: where it ended and what it decodes to. */
export interface RefMatch {
  /** The position after the reference's last code unit, or -1 when nothing decodes (the "&" is literal). */
  end: number
  /** The decoded characters; for a numeric reference matched with `noString`, '' (and `code` says it). */
  value: string
  /** A numeric reference's code point; -1 for a named one. */
  code: number
}

const C1: Record<number, number> = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021, 0x88: 0x02c6, 0x89: 0x2030, 0x8a: 0x0160,
  0x8b: 0x2039, 0x8c: 0x0152, 0x8e: 0x017d, 0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201c, 0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014,
  0x98: 0x02dc, 0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a, 0x9c: 0x0153, 0x9e: 0x017e, 0x9f: 0x0178,
}

const isAlnum = (c: number): boolean => (c >= 0x30 && c <= 0x39) || ((c | 0x20) >= 0x61 && (c | 0x20) <= 0x7a)
const isHex = (c: number): boolean => (c >= 0x30 && c <= 0x39) || ((c | 0x20) >= 0x61 && (c | 0x20) <= 0x66)

/**
 * The character reference at `input[p]` (which is "&"), as the character
 * reference state and the states after it consume it. `inAttribute`: the
 * return state is an attribute value state. On no decode, `end` is -1, and
 * the "&" and whatever follows are ordinary characters for the caller to
 * reconsume.
 */
export function matchReference(input: string, p: number, inAttribute: boolean, out: RefMatch, noString = false): void {
  out.code = -1
  const len = input.length
  let q = p + 1
  const c = q < len ? input.charCodeAt(q) : -1
  if (c === 0x23 /* # */) {
    q++
    let hex = false
    const x = q < len ? input.charCodeAt(q) : -1
    if (x === 0x78 || x === 0x58) {
      hex = true
      q++
    }
    const d = q < len ? input.charCodeAt(q) : -1
    if (!(hex ? isHex(d) : d >= 0x30 && d <= 0x39)) {
      out.end = -1
      return
    }
    let n = 0
    while (q < len) {
      const e = input.charCodeAt(q)
      let v: number
      if (e >= 0x30 && e <= 0x39) v = e - 0x30
      else if (hex && isHex(e)) v = (e | 0x20) - 0x57
      else break
      if (n <= 0x10ffff) n = n * (hex ? 16 : 10) + v
      q++
    }
    if (q < len && input.charCodeAt(q) === 0x3b) q++
    if (n === 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) n = 0xfffd
    else if (n >= 0x80 && n <= 0x9f && C1[n] !== undefined) n = C1[n]!
    out.end = q
    out.code = n
    out.value = noString ? '' : n <= 0xffff ? String.fromCharCode(n) : String.fromCodePoint(n)
    return
  }
  if (!isAlnum(c)) {
    out.end = -1
    return
  }
  // The commonest references, which no longer name extends.
  if (c === 0x61 /* a */ && input.startsWith('mp;', q + 1)) return common(out, q + 4, '&')
  if (c === 0x6c /* l */ && input.startsWith('t;', q + 1)) return common(out, q + 3, '<')
  if (c === 0x67 /* g */ && input.startsWith('t;', q + 1)) return common(out, q + 3, '>')
  if (c === 0x71 /* q */ && input.startsWith('uot;', q + 1)) return common(out, q + 5, '"')
  if (values === undefined) build()
  // The longest name in the table that the input starts with.
  let node = 0
  let best = 0
  let bestEnd = -1
  while (q < len) {
    const next = child(node, input.charCodeAt(q))
    if (next < 0) break
    node = next
    q++
    if (value[node]! !== 0) {
      best = value[node]!
      bestEnd = q
    }
  }
  if (best === 0) {
    out.end = -1
    return
  }
  if (inAttribute && input.charCodeAt(bestEnd - 1) !== 0x3b && bestEnd < len) {
    const n = input.charCodeAt(bestEnd)
    if (n === 0x3d || isAlnum(n)) {
      out.end = -1
      return
    }
  }
  out.end = bestEnd
  out.value = values![best - 1]!
}

function common(out: RefMatch, end: number, value: string): void {
  out.end = end
  out.value = value
}
