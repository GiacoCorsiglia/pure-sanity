// The parsed tree (docs/DESIGN.md, "Tree representation"): an arena in one
// Int32Array, NODE_STRIDE slots per node, and attribute records in a
// second, ATTR_STRIDE slots each. A node is its index; 0 is the null node.
// Text and values are ranges of the input, or, when a flag says so, strings
// in `strs` (decoded characters, merged runs, the rare kinds' data).
//
// Slots: 0 header, 1 parent, 2 first child, 3 last child, 4 next sibling,
// 5 previous sibling, 6 and 7 by kind:
//
//   element              first attribute record, attribute count
//   text, comment        start, end; or F_STR: strs index, -
//   processing instr.    strs index of the target (the data follows it)
//   doctype              strs index of the name (public id, system id follow)
//   document, fragment   quirks mode (document), -
//
// The header packs kind (3 bits), namespace (2), flags (11) and the name id
// (16). A name id past 0xfffe is kept in `bigIds` (only a flood of distinct
// unknown names gets there).

import type { NameTable } from '../names/table.ts'
import { decodeAttr, decodeRaw } from './canon.ts'

const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/
const native = (String.prototype as { isWellFormed?: () => boolean }).isWellFormed

/** Whether `s` has no lone surrogates (String.prototype.isWellFormed where the runtime has it). */
export const isWellFormed: (s: string) => boolean = native !== undefined ? (s) => native.call(s) : (s) => !LONE.test(s)

export const NODE_STRIDE = 8
export const ATTR_STRIDE = 4

// ---- Kinds ----

export const ELEMENT = 1
export const TEXT = 2
export const COMMENT = 3
export const PI = 4
export const DOCTYPE = 5
export const DOCUMENT = 6
export const FRAGMENT = 7

// ---- Element namespaces ----

export const NS_HTML = 1
export const NS_SVG = 2
export const NS_MATH = 3

// ---- Attribute namespaces (record slot 3, bits 0–1) ----

export const ANS_NONE = 0
export const ANS_XLINK = 1
export const ANS_XML = 2
export const ANS_XMLNS = 3

// ---- Node flags (11 bits) ----

/** Text, comment: the data is `strs[slot 6]`. */
export const F_STR = 1
/** MathML annotation-xml whose encoding makes it an HTML integration point. */
export const F_HTML_IP = 2
/** option: selectedness. */
export const F_SELECTED = 4
/** selectedcontent: disabled. */
export const F_SC_DISABLED = 8
/** The parser sanitizer removes the element (created and pushed, never inserted). */
export const F_SAN_REMOVE = 16
/** The parser sanitizer replaces the element with its children (insertions into it are redirected). */
export const F_SAN_REPLACE = 32
/** Flags a clone (adoption agency, reconstruction) keeps. */
/** Removed quietly (detach(n, true)) with its subtree, by the tree builder. */
export const F_GONE = 64
/** Text: the data is its range of the input with character references in it, read through them (raw text, ./canon.ts). */
export const F_RAW = 128
export const F_CLONED = F_HTML_IP | F_SELECTED | F_SAN_REMOVE | F_SAN_REPLACE

// ---- Attribute record flags (slot 3) ----

/** The value is `strs[slot 1]`. */
export const A_STR = 4
/** The value is its range of the input with canonical references in it (./canon.ts). */
export const A_RAW = 16
/**
 * The value is its range of the input, a quoted value that is not
 * canonical, read through its character references, U+0000 and CR
 * (./canon.ts, decodeAttr); it becomes a string (A_STR) when first read,
 * so attrSrc/attrFrom/attrTo never see it.
 */
export const A_REFS = 32
/** Removed by the parser sanitizer; the record stays, since Noah's Ark compares parsed attributes. */
export const A_REMOVED = 8
/** Bits 8+: the adjusted name (ADJUSTED_ATTRS index + 1), for foreign elements. */
export const A_ADJ_SHIFT = 8

const BIG_ID = 0xffff

/** The node budget (docs/SPEC.md, "Hostile input protection"): nodes a parse of `n` code units may create. */
export function nodeBudget(n: number): number {
  return Math.min(16 * n + 1024, 0x3fffffff)
}

/** Thrown at the allocation that would pass the node budget. */
export class NodeBudgetError extends RangeError {
  readonly limit: number
  constructor(limit: number) {
    super(`the parse would create more than ${limit} nodes`)
    this.limit = limit
  }
}

/** Adjusted attribute names for foreign elements: [token name, local name, namespace, prefix]. */
export const ADJUSTED_ATTRS: readonly (readonly [string, string, number, string])[] = [
  ['definitionurl', 'definitionURL', ANS_NONE, ''],
  ...`attributeName attributeType baseFrequency baseProfile calcMode clipPathUnits diffuseConstant
    edgeMode filterUnits glyphRef gradientTransform gradientUnits kernelMatrix kernelUnitLength keyPoints
    keySplines keyTimes lengthAdjust limitingConeAngle markerHeight markerUnits markerWidth
    maskContentUnits maskUnits numOctaves pathLength patternContentUnits patternTransform patternUnits
    pointsAtX pointsAtY pointsAtZ preserveAlpha preserveAspectRatio primitiveUnits refX refY repeatCount
    repeatDur requiredExtensions requiredFeatures specularConstant specularExponent spreadMethod
    startOffset stdDeviation stitchTiles surfaceScale systemLanguage tableValues targetX targetY
    textLength viewBox viewTarget xChannelSelector yChannelSelector zoomAndPan`
    .trim()
    .split(/\s+/)
    .map((n) => [n.toLowerCase(), n, ANS_NONE, ''] as const),
  ...['actuate', 'arcrole', 'href', 'role', 'show', 'title', 'type'].map((n) => [`xlink:${n}`, n, ANS_XLINK, 'xlink'] as const),
  ['xml:lang', 'lang', ANS_XML, 'xml'],
  ['xml:space', 'space', ANS_XML, 'xml'],
  ['xmlns', 'xmlns', ANS_XMLNS, ''],
  ['xmlns:xlink', 'xlink', ANS_XMLNS, 'xmlns'],
]
/** The first SVG-only entry and the first namespaced one (ADJUSTED_ATTRS indexes). */
export const ADJ_SVG_FIRST = 1
export const ADJ_FOREIGN_FIRST = ADJUSTED_ATTRS.findIndex((a) => a[2] !== ANS_NONE)

/** SVG element names whose local name differs from the lowercased token name. */
/** The foreign attribute adjustment flags the parser gives attribute `name` (lowercase) on an element in `ns`. */
export function attrAdjustment(name: string, ns: number): number {
  if (ns === NS_HTML) return 0
  const i0 = ADJUSTED_ATTRS.findIndex((a) => a[0] === name)
  if (i0 < 0) return 0
  const applies = i0 >= ADJ_FOREIGN_FIRST || (ns === NS_SVG ? i0 >= ADJ_SVG_FIRST : i0 < ADJ_SVG_FIRST)
  return applies ? ((i0 + 1) << A_ADJ_SHIFT) | ADJUSTED_ATTRS[i0]![2] : 0
}

export const SVG_ADJUSTED_TAGS: readonly string[] = `altGlyph altGlyphDef altGlyphItem animateColor animateMotion
  animateTransform clipPath feBlend feColorMatrix feComponentTransfer feComposite feConvolveMatrix
  feDiffuseLighting feDisplacementMap feDistantLight feDropShadow feFlood feFuncA feFuncB feFuncG feFuncR
  feGaussianBlur feImage feMerge feMergeNode feMorphology feOffset fePointLight feSpecularLighting
  feSpotLight feTile feTurbulence foreignObject glyphRef linearGradient radialGradient textPath`
  .trim()
  .split(/\s+/)

export class Tree {
  input = ''
  /** Node slots; node n's are [n * NODE_STRIDE, (n + 1) * NODE_STRIDE). */
  nodes: Int32Array
  /** Nodes allocated, the null node included. */
  count = 1
  /** Attribute records; record i's slots are [i * ATTR_STRIDE, (i + 1) * ATTR_STRIDE). */
  attrs: Int32Array
  attrCount = 0
  /** Strings that aren't one range of the input. */
  strs: (string | null)[] = []
  strCount = 0
  root = 0
  /** Bumped whenever a node that had a parent is moved or removed (the select caches check it). */
  moves = 0
  private limit = nodeBudget(0)
  private bigIds = new Map<number, number>()
  /** Element local names by name id, for SVG (adjusted) and others. */
  private svgNames: string[] = []

  readonly tagNames: NameTable
  readonly attrNames: NameTable

  /** The most node slots (Int32s) kept between parses (docs/FINDINGS.md §6, "The memory budget"). */
  private readonly keepNodes: number
  /** The most attribute slots (Int32s) kept: a sixth of keepNodes, a power of two, at least 1 << 16. */
  private readonly keepAttrs: number

  constructor(tagNames: NameTable, attrNames: NameTable, keepNodes = 3 << 18) {
    this.tagNames = tagNames
    this.attrNames = attrNames
    this.keepNodes = keepNodes
    let ka = 1 << 16
    while (ka * 6 < keepNodes) ka *= 2
    this.keepAttrs = ka
    this.nodes = new Int32Array(256 * NODE_STRIDE)
    this.attrs = new Int32Array(64 * ATTR_STRIDE)
    for (const name of SVG_ADJUSTED_TAGS) {
      const id = tagNames.lookupString(name.toLowerCase())
      if (id < 0) throw new Error(`SVG name ${name} is not a known tag`)
      this.svgNames[id] = name
    }
  }

  /** Starts a tree over `input`, with the budget for its length (Infinity: none). */
  reset(input: string, budgetLength: number): void {
    this.input = input
    this.setIllFormed = false
    // About one node per 10 input code units in rich text, fewer in documents: start from that (within what is kept), and grow by doubling.
    const want = Math.min(((input.length / 10) | 0) + 64, this.keepNodes / NODE_STRIDE) * NODE_STRIDE
    if (this.nodes.length < want) this.nodes = new Int32Array(want)
    if (this.attrs.length > this.keepAttrs) this.attrs = new Int32Array(64 * ATTR_STRIDE)
    if (this.over.length > this.keepAttrs / ATTR_STRIDE) this.over = new Int32Array(64)
    this.nodes.fill(0, 0, NODE_STRIDE)
    this.count = 1
    this.attrCount = 0
    this.strCount = 0
    this.root = 0
    this.moves = 0
    this.limit = budgetLength === Infinity ? 0x7fffffff : nodeBudget(budgetLength)
    if (this.bigIds.size) this.bigIds.clear()
  }

  /** Drops what the last parse grew past the kept sizes, and the input. */
  release(): void {
    this.input = ''
    // Drop the strings (they may be slices of the input) but keep the array, up to a size.
    if (this.strs.length > 4096) this.strs.length = 0
    else this.strs.fill(null, 0, this.strCount)
    if (this.nodes.length > this.keepNodes) this.nodes = new Int32Array(256 * NODE_STRIDE)
    if (this.attrs.length > this.keepAttrs) this.attrs = new Int32Array(64 * ATTR_STRIDE)
    if (this.over.length > this.keepAttrs / ATTR_STRIDE) this.over = new Int32Array(64)
    if (this.bigIds.size) this.bigIds.clear()
  }

  byteSize(): number {
    return this.nodes.byteLength + this.attrs.byteLength
  }

  // ---- Allocation ----

  /** A new node of `kind`, unlinked, all slots 0. The single allocation point: the node budget is checked here. */
  alloc(kind: number, ns: number, id: number): number {
    const n = this.count
    if (n > this.limit) throw new NodeBudgetError(this.limit)
    const o = n * NODE_STRIDE
    if (o + NODE_STRIDE > this.nodes.length) this.growNodes(o)
    this.count = n + 1
    const a = this.nodes
    if (id >= BIG_ID) id = this.bigId(n, id)
    a[o] = kind | (ns << 3) | (id << 16)
    a[o + 1] = a[o + 2] = a[o + 3] = a[o + 4] = a[o + 5] = a[o + 6] = a[o + 7] = 0
    return n
  }

  private growNodes(o: number): void {
    // Doubling, but never past the budget: a parse near its limit doesn't hold twice the arena it can use.
    const g = new Int32Array(Math.max(o + NODE_STRIDE, Math.min(this.nodes.length * 2, (this.limit + 1) * NODE_STRIDE)))
    g.set(this.nodes)
    this.nodes = g
  }

  private bigId(n: number, id: number): number {
    this.bigIds.set(n, id)
    return BIG_ID
  }

  /** Room for `n` attribute records; returns the first. */
  allocAttrs(n: number): number {
    const first = this.attrCount
    const need = (first + n) * ATTR_STRIDE
    if (need > this.attrs.length) {
      let len = this.attrs.length * 2
      while (len < need) len *= 2
      const g = new Int32Array(len)
      g.set(this.attrs)
      this.attrs = g
    }
    if (first + n > this.over.length) {
      const g = new Int32Array(this.attrs.length / ATTR_STRIDE)
      g.set(this.over.subarray(0, first))
      this.over = g
    } else this.over.fill(0, first, first + n)
    this.attrCount = first + n
    return first
  }

  /** Per attribute record: the strs index + 1 of the value the sanitizer set (setAttrValue), or 0. */
  over = new Int32Array(64)

  /** Whether a value set after parsing (setAttrValue, setAttr) has a lone surrogate: the tree's strings are otherwise from the input. */
  setIllFormed = false

  str(s: string | null): number {
    this.strs[this.strCount] = s
    return this.strCount++
  }

  // ---- Fields ----

  kind(n: number): number {
    return this.nodes[n * NODE_STRIDE]! & 7
  }

  ns(n: number): number {
    return (this.nodes[n * NODE_STRIDE]! >> 3) & 3
  }

  flags(n: number): number {
    return (this.nodes[n * NODE_STRIDE]! >> 5) & 0x7ff
  }

  setFlag(n: number, f: number): void {
    this.nodes[n * NODE_STRIDE]! |= f << 5
  }

  clearFlag(n: number, f: number): void {
    this.nodes[n * NODE_STRIDE]! &= ~(f << 5)
  }

  id(n: number): number {
    const id = this.nodes[n * NODE_STRIDE]! >>> 16
    return id === BIG_ID ? this.bigIds.get(n)! : id
  }

  /** The element's key: name id and namespace (an HTML element and an SVG one of a name differ). */
  key(n: number): number {
    const h = this.nodes[n * NODE_STRIDE]!
    const id = h >>> 16
    return ((id === BIG_ID ? this.bigIds.get(n)! : id) << 2) | ((h >> 3) & 3)
  }

  /** Whether `n` is an HTML element named by `id`. */
  is(n: number, id: number): boolean {
    return (this.nodes[n * NODE_STRIDE]! & ~(0x7ff << 5)) === (ELEMENT | (NS_HTML << 3) | (id << 16))
  }

  parent(n: number): number {
    return this.nodes[n * NODE_STRIDE + 1]!
  }

  firstChild(n: number): number {
    return this.nodes[n * NODE_STRIDE + 2]!
  }

  lastChild(n: number): number {
    return this.nodes[n * NODE_STRIDE + 3]!
  }

  next(n: number): number {
    return this.nodes[n * NODE_STRIDE + 4]!
  }

  prev(n: number): number {
    return this.nodes[n * NODE_STRIDE + 5]!
  }

  d0(n: number): number {
    return this.nodes[n * NODE_STRIDE + 6]!
  }

  d1(n: number): number {
    return this.nodes[n * NODE_STRIDE + 7]!
  }

  setData(n: number, a: number, b: number): void {
    const o = n * NODE_STRIDE
    this.nodes[o + 6] = a
    this.nodes[o + 7] = b
  }

  /** A template's contents: the fragment allocated right after it. */
  contents(template: number): number {
    return template + 1
  }

  // ---- Links ----

  insertBefore(parent: number, node: number, ref: number): void {
    const a = this.nodes
    const no = node * NODE_STRIDE
    const po = parent * NODE_STRIDE
    a[no + 1] = parent
    if (ref === 0) {
      const last = a[po + 3]!
      a[no + 5] = last
      a[no + 4] = 0
      if (last !== 0) a[last * NODE_STRIDE + 4] = node
      else a[po + 2] = node
      a[po + 3] = node
    } else {
      const prev = a[ref * NODE_STRIDE + 5]!
      a[no + 5] = prev
      a[no + 4] = ref
      a[ref * NODE_STRIDE + 5] = node
      if (prev !== 0) a[prev * NODE_STRIDE + 4] = node
      else a[po + 2] = node
    }
  }

  appendChild(parent: number, node: number): void {
    this.insertBefore(parent, node, 0)
  }

  /**
   * Removes `node` from its parent, if it has one. `quiet`: the caller knows
   * the removal changes nothing that `moves` guards, so it is not counted.
   */
  detach(node: number, quiet = false): void {
    const a = this.nodes
    const o = node * NODE_STRIDE
    const parent = a[o + 1]!
    if (parent === 0) return
    if (!quiet) this.moves++
    const prev = a[o + 5]!
    const next = a[o + 4]!
    if (prev !== 0) a[prev * NODE_STRIDE + 4] = next
    else a[parent * NODE_STRIDE + 2] = next
    if (next !== 0) a[next * NODE_STRIDE + 5] = prev
    else a[parent * NODE_STRIDE + 3] = prev
    a[o + 1] = a[o + 4] = a[o + 5] = 0
  }

  /** Moves all of `from`'s children to the end of `to`, in order (`quiet`: as for detach()). */
  moveChildren(from: number, to: number, quiet = false): void {
    const a = this.nodes
    const first = a[from * NODE_STRIDE + 2]!
    if (first === 0) return
    if (!quiet) this.moves++
    const last = a[from * NODE_STRIDE + 3]!
    for (let c = first; c !== 0; c = a[c * NODE_STRIDE + 4]!) a[c * NODE_STRIDE + 1] = to
    const toLast = a[to * NODE_STRIDE + 3]!
    if (toLast !== 0) {
      a[toLast * NODE_STRIDE + 4] = first
      a[first * NODE_STRIDE + 5] = toLast
    } else a[to * NODE_STRIDE + 2] = first
    a[to * NODE_STRIDE + 3] = last
    a[from * NODE_STRIDE + 2] = a[from * NODE_STRIDE + 3] = 0
  }

  // ---- Strings ----

  // The data and attribute values as ranges, for reading without a slice:
  // the string they are in (the input, or a decoded string), and where.

  dataSrc(n: number): string {
    const o = n * NODE_STRIDE
    return (this.nodes[o]! & (F_STR << 5)) !== 0 ? this.strs[this.nodes[o + 6]!]! : this.input
  }

  dataFrom(n: number): number {
    const o = n * NODE_STRIDE
    return (this.nodes[o]! & (F_STR << 5)) !== 0 ? 0 : this.nodes[o + 6]!
  }

  dataTo(n: number): number {
    const o = n * NODE_STRIDE
    return (this.nodes[o]! & (F_STR << 5)) !== 0 ? this.strs[this.nodes[o + 6]!]!.length : this.nodes[o + 7]!
  }

  /** Attribute record `i`'s A_REFS value as a string (A_STR). */
  private flat(i: number): void {
    const o = i * ATTR_STRIDE
    this.attrs[o + 1] = this.str(decodeAttr(this.input, this.attrs[o + 1]!, this.attrs[o + 2]!))
    this.attrs[o + 2] = 0
    this.attrs[o + 3] = (this.attrs[o + 3]! & ~A_REFS) | A_STR
  }

  attrSrc(i: number): string {
    const ov = this.over[i]!
    if (ov !== 0) return this.strs[ov - 1]!
    const o = i * ATTR_STRIDE
    if ((this.attrs[o + 3]! & A_REFS) !== 0) this.flat(i)
    return (this.attrs[o + 3]! & A_STR) !== 0 ? this.strs[this.attrs[o + 1]!]! : this.input
  }

  attrFrom(i: number): number {
    if (this.over[i] !== 0) return 0
    const o = i * ATTR_STRIDE
    if ((this.attrs[o + 3]! & A_REFS) !== 0) this.flat(i)
    return (this.attrs[o + 3]! & A_STR) !== 0 ? 0 : this.attrs[o + 1]!
  }

  attrTo(i: number): number {
    const ov = this.over[i]!
    if (ov !== 0) return this.strs[ov - 1]!.length
    const o = i * ATTR_STRIDE
    if ((this.attrs[o + 3]! & A_REFS) !== 0) this.flat(i)
    return (this.attrs[o + 3]! & A_STR) !== 0 ? this.strs[this.attrs[o + 1]!]!.length : this.attrs[o + 2]!
  }

  /** An element's local name (SVG names adjusted). */
  localName(n: number): string {
    const id = this.id(n)
    if (this.ns(n) === NS_SVG) {
      const s = this.svgNames[id]
      if (s !== undefined) return s
    }
    return this.tagNames.names[id]!
  }

  /** The element's attribute records are [attrStart(n), attrStart(n) + attrLength(n)). */
  attrStart(n: number): number {
    return this.nodes[n * NODE_STRIDE + 6]!
  }

  attrLength(n: number): number {
    return this.nodes[n * NODE_STRIDE + 7]!
  }

  attrId(i: number): number {
    return this.attrs[i * ATTR_STRIDE]!
  }

  attrFlags(i: number): number {
    return this.attrs[i * ATTR_STRIDE + 3]!
  }

  /** The value, decoded (as the sanitizer left it). */
  attrValue(i: number): string {
    const ov = this.over[i]!
    return ov !== 0 ? this.strs[ov - 1]! : this.parsedValue(i)
  }

  /** The value as parsed, decoded (what Noah's Ark compares). */
  parsedValue(i: number): string {
    const o = i * ATTR_STRIDE
    if ((this.attrs[o + 3]! & A_REFS) !== 0) this.flat(i)
    const f = this.attrs[o + 3]!
    if ((f & A_STR) !== 0) return this.strs[this.attrs[o + 1]!]!
    return (f & A_RAW) !== 0 ? decodeRaw(this.input, this.attrs[o + 1]!, this.attrs[o + 2]!) : this.input.slice(this.attrs[o + 1]!, this.attrs[o + 2]!)
  }

  /** The value, decoded, for a rule that reads it as CSS: an A_REFS range is decoded and preprocessed (../css), and is not kept. */
  cssValue(i: number): string {
    if (!this.attrRefs(i)) return this.attrValue(i)
    const o = i * ATTR_STRIDE
    return decodeAttr(this.input, this.attrs[o + 1]!, this.attrs[o + 2]!, true)
  }

  /** Whether the value is an A_REFS range not yet read as a string: its range is input[refsFrom, refsTo) (./canon.ts, decodeAttr). */
  attrRefs(i: number): boolean {
    return this.over[i] === 0 && (this.attrs[i * ATTR_STRIDE + 3]! & A_REFS) !== 0
  }

  refsFrom(i: number): number {
    return this.attrs[i * ATTR_STRIDE + 1]!
  }

  refsTo(i: number): number {
    return this.attrs[i * ATTR_STRIDE + 2]!
  }

  /** Whether attrSrc/attrFrom/attrTo are a raw range, read through its references. */
  attrRaw(i: number): boolean {
    return this.over[i] === 0 && (this.attrs[i * ATTR_STRIDE + 3]! & A_RAW) !== 0
  }

  /** Whether dataSrc/dataFrom/dataTo are a raw range, read through its references. */
  dataRaw(n: number): boolean {
    return (this.nodes[n * NODE_STRIDE]! & (F_RAW << 5)) !== 0
  }


  /** The attribute's namespace (ANS_*). */
  attrNs(i: number): number {
    return this.attrs[i * ATTR_STRIDE + 3]! & 3
  }

  attrLocalName(i: number): string {
    const adj = this.attrs[i * ATTR_STRIDE + 3]! >>> A_ADJ_SHIFT
    return adj !== 0 ? ADJUSTED_ATTRS[adj - 1]![1] : this.attrNames.names[this.attrs[i * ATTR_STRIDE]!]!
  }

  attrPrefix(i: number): string {
    const adj = this.attrs[i * ATTR_STRIDE + 3]! >>> A_ADJ_SHIFT
    return adj !== 0 ? ADJUSTED_ATTRS[adj - 1]![3] : ''
  }

  /** Replaces attribute record `i`'s value (the parsed one stays, for Noah's Ark). */
  setAttrValue(i: number, value: string): void {
    if (!this.setIllFormed && !isWellFormed(value)) this.setIllFormed = true
    this.over[i] = this.str(value) + 1
  }

  /** Room for `k` more attribute records on element `n` (its records move); returns the first new one. */
  appendAttrs(n: number, k: number): number {
    const start = this.attrStart(n)
    const len = this.attrLength(n)
    if (len === 0 || start + len === this.attrCount) {
      // At the end of the records (as the sanitizer finds a new element's): extend them in place.
      const first = this.allocAttrs(k)
      this.setData(n, len === 0 ? first : start, len + k)
      return first
    }
    const first = this.allocAttrs(len + k)
    this.attrs.copyWithin(first * ATTR_STRIDE, start * ATTR_STRIDE, (start + len) * ATTR_STRIDE)
    this.over.copyWithin(first, start, start + len)
    this.setData(n, first, len + k)
    return first + len
  }

  /** Sets attribute record `i`: name id `id` (the lowercase name), its foreign adjustment flags `adj` (as the parser sets them), and `value`. */
  setAttr(i: number, id: number, adj: number, value: string): void {
    if (!this.setIllFormed && !isWellFormed(value)) this.setIllFormed = true
    this.over[i] = 0
    const o = i * ATTR_STRIDE
    this.attrs[o] = id
    this.attrs[o + 1] = this.str(value)
    this.attrs[o + 2] = 0
    this.attrs[o + 3] = adj | A_STR
  }

  /** The index of element `n`'s (not removed) attribute with name id `id` and no namespace, or -1. */
  findAttr(n: number, id: number): number {
    const at = this.attrs
    for (let i = this.attrStart(n), e = i + this.attrLength(n); i < e; i++) {
      if (at[i * ATTR_STRIDE] === id && (at[i * ATTR_STRIDE + 3]! & (A_REMOVED | 3)) === 0) return i
    }
    return -1
  }
}
