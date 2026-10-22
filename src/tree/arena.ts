// The parsed tree as a struct-of-arrays arena. A node is an integer index into
// parallel typed arrays; 0 is the null node. Strings are never stored as JS
// strings: they are (start, end) ranges into `input`, or into `chars` (the
// arena's own UTF-16 side buffer) when a flag says so. Nothing here allocates
// per node; the arrays grow by doubling and shrink back on release().
//
// Per-kind meaning of the four data fields a, b, c, d:
//
//   kind        a                 b                 c                      d
//   ELEMENT     first attr record end attr record   name start (tag 0) or  name end (tag 0) or
//                                                   template contents      option's select
//   TEXT        data start        data end          first extra segment    last extra segment
//   COMMENT     data start        data end          -                      -
//   PI          data start        data end          target start           target end
//   DOCTYPE     attr record (name: doctype name, value: public id), then a record whose value is the system id
//
// Element names: `tag` is a TagId; when it is 0 (unknown name) the name is
// the c..d range. Adjusted SVG names (foreignObject) come from the TagId.

import { SVG_TAG_ADJUST, TAG_NAMES } from '../tokenizer/tag-ids.ts'

export const NodeKind = {
  ELEMENT: 1,
  TEXT: 3,
  PROCESSING_INSTRUCTION: 7,
  COMMENT: 8,
  DOCUMENT: 9,
  DOCTYPE: 10,
  FRAGMENT: 11,
} as const
export type NodeKind = (typeof NodeKind)[keyof typeof NodeKind]

/** Element namespaces (`ns`), and attribute namespaces (`ATTR_NS_*`). */
export const NamespaceId = {
  NONE: 0,
  HTML: 1,
  SVG: 2,
  MATHML: 3,
  XLINK: 4,
  XML: 5,
  XMLNS: 6,
} as const
export type NamespaceId = (typeof NamespaceId)[keyof typeof NamespaceId]

export const NAMESPACE_URI: readonly string[] = [
  '',
  'http://www.w3.org/1999/xhtml',
  'http://www.w3.org/2000/svg',
  'http://www.w3.org/1998/Math/MathML',
  'http://www.w3.org/1999/xlink',
  'http://www.w3.org/XML/1998/namespace',
  'http://www.w3.org/2000/xmlns/',
]

/** Node flags (`flags`). */
export const NodeFlag = {
  /** Data (a..b) is in `chars`, not `input`. */
  DATA_IN_BUF: 1,
  /** Name / PI target (c..d) is in `chars`. */
  NAME_IN_BUF: 2,
  /** MathML annotation-xml whose start tag had encoding text/html or application/xhtml+xml. */
  HTML_INTEGRATION_POINT: 4,
  /** option selectedness. */
  SELECTED: 8,
  /** selectedcontent disabledness. */
  SELECTEDCONTENT_DISABLED: 16,
  /** Builder-internal: on the stack of open elements. */
  IN_STACK: 32,
  /** Builder-internal: in the list of active formatting elements. */
  IN_FORMATTING: 64,
  /** Parsing with a sanitizer: the element is removed (created and pushed, never inserted). */
  SANITIZE_REMOVE: 128,
  /** Parsing with a sanitizer: the element is replaced with its children (insertions into it are redirected). */
  SANITIZE_REPLACE: 256,
} as const

/** Int32 slots per attribute record in `attrs`. */
export const ATTR_STRIDE = 5
/** Attribute record flags (slot 4): bits 0-1 in-buf flags, bit 2 removed, bits 8+ the adjusted name id. */
export const ATTR_NAME_IN_BUF = 1
export const ATTR_VALUE_IN_BUF = 2
/**
 * Removed by the sanitizer. The record stays: the list of active formatting
 * elements compares elements by the attributes they were parsed with.
 */
export const ATTR_REMOVED = 4
export const ATTR_ADJ_SHIFT = 8

/** Int32 slots per text segment in `segs`: start, end, flags (1 = in chars), next. */
export const SEG_STRIDE = 4

// Adjusted attribute names (foreign content): id -> local name, prefix, namespace.
// Id 0 is "not adjusted"; the name is then the record's name range.
const ADJ: readonly (readonly [token: string, local: string, prefix: string, ns: number])[] = [
  ['', '', '', 0],
  ['definitionurl', 'definitionURL', '', 0],
  ...[
    'attributeName', 'attributeType', 'baseFrequency', 'baseProfile', 'calcMode', 'clipPathUnits',
    'diffuseConstant', 'edgeMode', 'filterUnits', 'glyphRef', 'gradientTransform', 'gradientUnits',
    'kernelMatrix', 'kernelUnitLength', 'keyPoints', 'keySplines', 'keyTimes', 'lengthAdjust',
    'limitingConeAngle', 'markerHeight', 'markerUnits', 'markerWidth', 'maskContentUnits', 'maskUnits',
    'numOctaves', 'pathLength', 'patternContentUnits', 'patternTransform', 'patternUnits', 'pointsAtX',
    'pointsAtY', 'pointsAtZ', 'preserveAlpha', 'preserveAspectRatio', 'primitiveUnits', 'refX', 'refY',
    'repeatCount', 'repeatDur', 'requiredExtensions', 'requiredFeatures', 'specularConstant',
    'specularExponent', 'spreadMethod', 'startOffset', 'stdDeviation', 'stitchTiles', 'surfaceScale',
    'systemLanguage', 'tableValues', 'targetX', 'targetY', 'textLength', 'viewBox', 'viewTarget',
    'xChannelSelector', 'yChannelSelector', 'zoomAndPan',
  ].map((n) => [n.toLowerCase(), n, '', 0] as const),
  ['xlink:actuate', 'actuate', 'xlink', NamespaceId.XLINK],
  ['xlink:arcrole', 'arcrole', 'xlink', NamespaceId.XLINK],
  ['xlink:href', 'href', 'xlink', NamespaceId.XLINK],
  ['xlink:role', 'role', 'xlink', NamespaceId.XLINK],
  ['xlink:show', 'show', 'xlink', NamespaceId.XLINK],
  ['xlink:title', 'title', 'xlink', NamespaceId.XLINK],
  ['xlink:type', 'type', 'xlink', NamespaceId.XLINK],
  ['xml:lang', 'lang', 'xml', NamespaceId.XML],
  ['xml:space', 'space', 'xml', NamespaceId.XML],
  ['xmlns', 'xmlns', '', NamespaceId.XMLNS],
  ['xmlns:xlink', 'xlink', 'xmlns', NamespaceId.XMLNS],
]

/** Adjusted attribute name id -> token name (lowercase), local name, prefix, namespace. */
export const ADJ_TOKEN_NAME: readonly string[] = ADJ.map((x) => x[0])
export const ADJ_LOCAL_NAME: readonly string[] = ADJ.map((x) => x[1])
export const ADJ_PREFIX: readonly string[] = ADJ.map((x) => x[2])
export const ADJ_NAMESPACE: Uint8Array = Uint8Array.from(ADJ, (x) => x[3])
/** Id ranges: MathML (definitionURL), SVG case fixes, then foreign (namespaced) attributes. */
export const ADJ_MATHML = 1
export const ADJ_SVG_FIRST = 2
export const ADJ_FOREIGN_FIRST = ADJ.findIndex((x) => x[3] !== 0)

const INITIAL_NODES = 256
const INITIAL_ATTRS = 64
const INITIAL_CHARS = 1024
const INITIAL_SEGS = 16

/** Node budget (docs/SPEC.md, "Hostile input protection"): a parse may create at most this many nodes per input code unit, plus NODE_BUDGET_BASE. */
export const NODE_BUDGET_PER_CHAR = 16
export const NODE_BUDGET_BASE = 1024
const NO_LIMIT = 0x7fffffff

/** The most nodes a parse of `inputLength` UTF-16 code units may create. */
export function nodeBudget(inputLength: number): number {
  return Math.min(NODE_BUDGET_PER_CHAR * inputLength + NODE_BUDGET_BASE, NO_LIMIT - 1)
}

/**
 * Thrown by Tree.alloc when a parse would create more nodes than its budget
 * (Tree.limitNodes). The tree builder resets itself and rethrows; the
 * sanitizer turns it into ''.
 */
export class NodeBudgetError extends RangeError {
  /** The budget that was exceeded, in nodes. */
  readonly limit: number
  constructor(limit: number) {
    super(`node budget exceeded: parsing would create more than ${limit} nodes`)
    this.limit = limit
  }
}

export class Tree {
  /** The parsed input; data ranges without an in-buf flag index into it. */
  input = ''
  /** Side buffer for strings that aren't verbatim input slices (decoded text, lowercased names). */
  chars = new Uint16Array(INITIAL_CHARS)
  charsLen = 0

  /** Document (parseDocument) or DocumentFragment (parseFragment) node. */
  root = 0
  /** Document mode: 0 no-quirks, 1 quirks, 2 limited-quirks. */
  quirksMode = 0
  /** Nodes allocated so far, including the null node 0. */
  count = 1
  /** Most nodes (not counting the null node) alloc() may create; see limitNodes(). */
  nodeLimit = NO_LIMIT - 1
  /** min(node array length, nodeLimit + 1): alloc()'s single fast-path bound. */
  private cap = INITIAL_NODES

  kind = new Uint8Array(INITIAL_NODES)
  ns = new Uint8Array(INITIAL_NODES)
  tag = new Uint16Array(INITIAL_NODES)
  flags = new Uint16Array(INITIAL_NODES)
  parent = new Int32Array(INITIAL_NODES)
  firstChild = new Int32Array(INITIAL_NODES)
  lastChild = new Int32Array(INITIAL_NODES)
  nextSibling = new Int32Array(INITIAL_NODES)
  prevSibling = new Int32Array(INITIAL_NODES)
  a = new Int32Array(INITIAL_NODES)
  b = new Int32Array(INITIAL_NODES)
  c = new Int32Array(INITIAL_NODES)
  d = new Int32Array(INITIAL_NODES)

  /** Attribute records, ATTR_STRIDE slots each: name start/end, value start/end, flags. */
  attrs = new Int32Array(INITIAL_ATTRS * ATTR_STRIDE)
  attrsLen = 0
  /** Extra text segments (after a text node's first), SEG_STRIDE slots each; record 0 unused. */
  segs = new Int32Array(INITIAL_SEGS * SEG_STRIDE)
  segsLen = SEG_STRIDE

  /** Start a new tree over `input`. */
  reset(input: string): void {
    this.input = input
    this.charsLen = 0
    this.count = 1
    this.attrsLen = 0
    this.segsLen = SEG_STRIDE
    this.root = 0
    this.quirksMode = 0
  }

  /**
   * Set the node budget: alloc() throws a NodeBudgetError instead of creating
   * node number `max` + 1 (the null node not counted). The tree builder sets
   * it per parse, from that parse's input length (nodeBudget()).
   */
  limitNodes(max: number): void {
    this.nodeLimit = max
    this.cap = Math.min(this.kind.length, max + 1)
  }

  // ---- Allocation ----

  /** A new detached node of `kind`. Its data fields are zeroed. */
  alloc(kind: number): number {
    const n = this.count
    if (n >= this.cap) this.allocSlow(n)
    this.count = n + 1
    this.kind[n] = kind
    this.ns[n] = 0
    this.tag[n] = 0
    this.flags[n] = 0
    this.parent[n] = 0
    this.firstChild[n] = 0
    this.lastChild[n] = 0
    this.nextSibling[n] = 0
    this.prevSibling[n] = 0
    this.a[n] = 0
    this.b[n] = 0
    this.c[n] = 0
    this.d[n] = 0
    return n
  }

  /** alloc() past `cap`: over the budget (throw) or out of room (grow, never past the budget). */
  private allocSlow(n: number): void {
    if (n > this.nodeLimit) throw new NodeBudgetError(this.nodeLimit)
    let len = this.kind.length * 2
    while (len <= n) len *= 2
    this.resizeNodes(Math.min(len, this.nodeLimit + 1))
  }

  private resizeNodes(n: number): void {
    const len = Math.min(this.count, n)
    this.cap = Math.min(n, this.nodeLimit + 1)
    const u8 = (x: Uint8Array) => {
      const y = new Uint8Array(n)
      y.set(x.subarray(0, len))
      return y
    }
    const u16 = (x: Uint16Array) => {
      const y = new Uint16Array(n)
      y.set(x.subarray(0, len))
      return y
    }
    const i32 = (x: Int32Array) => {
      const y = new Int32Array(n)
      y.set(x.subarray(0, len))
      return y
    }
    this.kind = u8(this.kind)
    this.ns = u8(this.ns)
    this.tag = u16(this.tag)
    this.flags = u16(this.flags)
    this.parent = i32(this.parent)
    this.firstChild = i32(this.firstChild)
    this.lastChild = i32(this.lastChild)
    this.nextSibling = i32(this.nextSibling)
    this.prevSibling = i32(this.prevSibling)
    this.a = i32(this.a)
    this.b = i32(this.b)
    this.c = i32(this.c)
    this.d = i32(this.d)
  }

  /** Reserve `n` more attribute records; returns the index of the first. */
  allocAttrs(n: number): number {
    const i = this.attrsLen
    const need = (i + n) * ATTR_STRIDE
    if (need > this.attrs.length) {
      let len = this.attrs.length * 2
      while (len < need) len *= 2
      const g = new Int32Array(len)
      g.set(this.attrs.subarray(0, i * ATTR_STRIDE))
      this.attrs = g
    }
    this.attrsLen = i + n
    return i
  }

  allocSeg(): number {
    const i = this.segsLen
    if (i + SEG_STRIDE > this.segs.length) {
      const g = new Int32Array(this.segs.length * 2)
      g.set(this.segs.subarray(0, i))
      this.segs = g
    }
    this.segsLen = i + SEG_STRIDE
    return i
  }

  /** Make room for `n` more units in `chars`. */
  reserveChars(n: number): void {
    const need = this.charsLen + n
    if (need > this.chars.length) {
      let len = this.chars.length * 2
      while (len < need) len *= 2
      const g = new Uint16Array(len)
      g.set(this.chars.subarray(0, this.charsLen))
      this.chars = g
    }
  }

  /** Append units [start, end) of `src` to `chars`; returns the start offset in `chars`. */
  copyChars(src: Uint16Array, start: number, end: number): number {
    this.reserveChars(end - start)
    const at = this.charsLen
    const ch = this.chars
    // A loop, not set(subarray()): a subarray view is an allocation per call.
    for (let i = start, j = at; i < end; i++, j++) ch[j] = src[i]!
    this.charsLen = at + (end - start)
    return at
  }

  /** Append a JS string to `chars`; returns its start offset (off the hot path). */
  pushString(s: string): number {
    this.reserveChars(s.length)
    const at = this.charsLen
    for (let i = 0; i < s.length; i++) this.chars[at + i] = s.charCodeAt(i)
    this.charsLen = at + s.length
    return at
  }

  // ---- Tree mutation ----

  appendChild(parent: number, node: number): void {
    const last = this.lastChild[parent]!
    this.parent[node] = parent
    this.prevSibling[node] = last
    this.nextSibling[node] = 0
    if (last === 0) this.firstChild[parent] = node
    else this.nextSibling[last] = node
    this.lastChild[parent] = node
  }

  /** Insert `node` (detached) into `parent` before `ref` (0 = append). */
  insertBefore(parent: number, node: number, ref: number): void {
    if (ref === 0) {
      this.appendChild(parent, node)
      return
    }
    const prev = this.prevSibling[ref]!
    this.parent[node] = parent
    this.prevSibling[node] = prev
    this.nextSibling[node] = ref
    this.prevSibling[ref] = node
    if (prev === 0) this.firstChild[parent] = node
    else this.nextSibling[prev] = node
  }

  /** Remove `node` from its parent, if any. */
  detach(node: number): void {
    const p = this.parent[node]!
    if (p === 0) return
    const prev = this.prevSibling[node]!
    const next = this.nextSibling[node]!
    if (prev === 0) this.firstChild[p] = next
    else this.nextSibling[prev] = next
    if (next === 0) this.lastChild[p] = prev
    else this.prevSibling[next] = prev
    this.parent[node] = 0
    this.prevSibling[node] = 0
    this.nextSibling[node] = 0
  }

  /** Move all children of `from` to the end of `to`. */
  moveChildren(from: number, to: number): void {
    let child = this.firstChild[from]!
    if (child === 0) return
    const last = this.lastChild[from]!
    for (let n = child; n !== 0; n = this.nextSibling[n]!) this.parent[n] = to
    const toLast = this.lastChild[to]!
    this.prevSibling[child] = toLast
    if (toLast === 0) this.firstChild[to] = child
    else this.nextSibling[toLast] = child
    this.lastChild[to] = last
    this.firstChild[from] = 0
    this.lastChild[from] = 0
  }

  // ---- Reading strings (allocates; off the hot path) ----

  str(start: number, end: number, inBuf: boolean): string {
    if (!inBuf) return this.input.slice(start, end)
    let r = ''
    for (let i = start; i < end; i += 8192) {
      r += String.fromCharCode.apply(null, this.chars.subarray(i, Math.min(end, i + 8192)) as unknown as number[])
    }
    return r
  }

  /** Text node data (all segments), comment data, or PI data. */
  data(n: number): string {
    let s = this.str(this.a[n]!, this.b[n]!, (this.flags[n]! & NodeFlag.DATA_IN_BUF) !== 0)
    if (this.kind[n] !== NodeKind.TEXT) return s
    const g = this.segs
    for (let i = this.c[n]!; i !== 0; i = g[i + 3]!) s += this.str(g[i]!, g[i + 1]!, (g[i + 2]! & 1) !== 0)
    return s
  }

  /** Element local name, with SVG case adjustments; PI target. */
  localName(n: number): string {
    const t = this.tag[n]!
    if (this.kind[n] === NodeKind.ELEMENT && t !== 0) {
      return this.ns[n] === NamespaceId.SVG ? (SVG_TAG_ADJUST.get(t) ?? TAG_NAMES[t]!) : TAG_NAMES[t]!
    }
    return this.str(this.c[n]!, this.d[n]!, (this.flags[n]! & NodeFlag.NAME_IN_BUF) !== 0)
  }

  /** Template contents fragment of an HTML template element (0 otherwise). */
  templateContents(n: number): number {
    return this.kind[n] === NodeKind.ELEMENT && this.ns[n] === NamespaceId.HTML && this.tag[n] === TEMPLATE_TAG
      ? this.c[n]!
      : 0
  }

  attrLocalName(i: number): string {
    const r = i * ATTR_STRIDE
    const f = this.attrs[r + 4]!
    const adj = f >>> ATTR_ADJ_SHIFT
    if (adj !== 0) return ADJ_LOCAL_NAME[adj]!
    return this.str(this.attrs[r]!, this.attrs[r + 1]!, (f & ATTR_NAME_IN_BUF) !== 0)
  }

  attrValue(i: number): string {
    const r = i * ATTR_STRIDE
    return this.str(this.attrs[r + 2]!, this.attrs[r + 3]!, (this.attrs[r + 4]! & ATTR_VALUE_IN_BUF) !== 0)
  }

  /** Was attribute record `i` removed by the sanitizer? */
  attrRemoved(i: number): boolean {
    return (this.attrs[i * ATTR_STRIDE + 4]! & ATTR_REMOVED) !== 0
  }

  /** Attribute namespace (NamespaceId.*; 0 for none). */
  attrNamespace(i: number): number {
    return ADJ_NAMESPACE[this.attrs[i * ATTR_STRIDE + 4]! >>> ATTR_ADJ_SHIFT]!
  }

  attrPrefix(i: number): string {
    return ADJ_PREFIX[this.attrs[i * ATTR_STRIDE + 4]! >>> ATTR_ADJ_SHIFT]!
  }

  doctypeName(n: number): string {
    return this.attrLocalName(this.a[n]!)
  }

  publicId(n: number): string {
    return this.attrValue(this.a[n]!)
  }

  systemId(n: number): string {
    return this.attrValue(this.a[n]! + 1)
  }

  // ---- Memory ----

  /** Bytes held by this tree's buffers. */
  byteSize(): number {
    const per = 1 + 1 + 2 + 2 + 9 * 4
    return this.kind.length * per + this.attrs.byteLength + this.chars.byteLength + this.segs.byteLength
  }

  /** Drop the input reference and shrink grown buffers back to their initial sizes. The tree is empty afterwards. */
  release(shrink: boolean): void {
    this.reset('')
    if (!shrink) return
    if (this.kind.length > INITIAL_NODES) this.resizeNodes(INITIAL_NODES)
    if (this.attrs.length > INITIAL_ATTRS * ATTR_STRIDE) this.attrs = new Int32Array(INITIAL_ATTRS * ATTR_STRIDE)
    if (this.chars.length > INITIAL_CHARS) this.chars = new Uint16Array(INITIAL_CHARS)
    if (this.segs.length > INITIAL_SEGS * SEG_STRIDE) this.segs = new Int32Array(INITIAL_SEGS * SEG_STRIDE)
  }
}

const TEMPLATE_TAG = TAG_NAMES.indexOf('template')
