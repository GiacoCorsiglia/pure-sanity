// Compiles a canonical SanitizerConfig into lookup tables the tree builder's
// parser sanitizer hooks (ParserSanitizer) read while parsing: per
// (namespace, TagId) element actions, hashed tables for other element and
// attribute names, and per-element attribute lists as a flag matrix. A
// decision costs a few typed-array reads; nothing is materialized except
// attribute values that may hold a javascript: URL, and only once a cheap
// scan says they might.
//
// The algorithms are the spec's "get the sanitizer action for an element
// name" and "sanitizer config allows an attribute" (whatwg/html de953a7),
// with these deviations:
// - Navigating URL attributes also include area href, form action and
//   button/input formaction (as WPT and the earlier Sanitizer API spec do;
//   the spec at de953a7 only marks a href).
// - `dropUnlistedEventHandlers` (set for the safe methods): in remove-list
//   mode, an attribute allowed only because no list names it is also dropped
//   when its name starts with "on", so event handlers the built-in list
//   doesn't know can't get through.

import { ATTR_ADJ_SHIFT, ATTR_NAME_IN_BUF, ATTR_REMOVED, ATTR_STRIDE, ATTR_VALUE_IN_BUF, ADJ_LOCAL_NAME, ADJ_NAMESPACE, NAMESPACE_URI, NamespaceId, NodeFlag, type Tree } from '../tree/arena.ts'
import { SanitizerAction, type ParserSanitizer } from '../tree/builder.ts'
import { SVG_TAG_ADJUST, TAG_NAMES, TagId, tagIdOf } from '../tokenizer/tag-ids.ts'
import type { CanonicalConfig, CanonicalName } from './config.ts'
import { XLINK_NS } from './constants.ts'

const TAG_COUNT = TAG_NAMES.length
const HTML = NamespaceId.HTML
const SVG = NamespaceId.SVG
const MATHML = NamespaceId.MATHML

// Attribute ids every compiled config has (the value checks need them).
const A_HREF = 1
const A_XLINK_HREF = 2
const A_ATTRIBUTE_NAME = 3
const A_ACTION = 4
const A_FORMACTION = 5

// Global attribute list flags, and per-element (local) list flags.
const G_ALLOW = 1
const G_REMOVE = 2
const L_ALLOW = 1
const L_REMOVE = 2

/**
 * A set of (namespace id, name) keys, numbered from 1, findable by string or
 * by a range of a tree's strings (input or side buffer) without
 * materializing it: open addressing over a power-of-two Int32Array.
 */
export class NameTable {
  private readonly names: string[] = ['']
  private readonly nss: number[] = [0]
  private slots = new Int32Array(16)
  private mask = 15

  get size(): number {
    return this.names.length - 1
  }

  /** The key's id, adding it if new. */
  add(ns: number, name: string): number {
    const found = this.find(ns, name)
    if (found !== 0) return found
    const id = this.names.length
    this.names.push(name)
    this.nss.push(ns)
    if (id * 2 > this.mask) this.rehash()
    else this.place(id)
    return id
  }

  find(ns: number, name: string): number {
    let h = ns
    for (let i = 0; i < name.length; i++) h = Math.imul(h ^ name.charCodeAt(i), 0x01000193)
    for (let s = mix(h) & this.mask; ; s = (s + 1) & this.mask) {
      const id = this.slots[s]!
      if (id === 0) return 0
      if (this.nss[id] === ns && this.names[id] === name) return id
    }
  }

  /** The id of the name in `t`'s range [start, end) (in `t.chars` if inBuf, else `t.input`), or 0. */
  findRange(t: Tree, start: number, end: number, inBuf: boolean, ns: number): number {
    let h = ns
    if (inBuf) {
      const ch = t.chars
      for (let i = start; i < end; i++) h = Math.imul(h ^ ch[i]!, 0x01000193)
    } else {
      const s = t.input
      for (let i = start; i < end; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193)
    }
    const len = end - start
    for (let s = mix(h) & this.mask; ; s = (s + 1) & this.mask) {
      const id = this.slots[s]!
      if (id === 0) return 0
      const name = this.names[id]!
      if (this.nss[id] !== ns || name.length !== len) continue
      if (rangeIs(t, start, inBuf, name)) return id
    }
  }

  private rehash(): void {
    const size = Math.max(16, 1 << Math.ceil(Math.log2(this.names.length * 4)))
    this.slots = new Int32Array(size)
    this.mask = size - 1
    for (let id = 1; id < this.names.length; id++) this.place(id)
  }

  private place(id: number): void {
    const name = this.names[id]!
    let h = this.nss[id]!
    for (let i = 0; i < name.length; i++) h = Math.imul(h ^ name.charCodeAt(i), 0x01000193)
    let s = mix(h) & this.mask
    while (this.slots[s] !== 0) s = (s + 1) & this.mask
    this.slots[s] = id
  }
}

function mix(h: number): number {
  h ^= h >>> 16
  h = Math.imul(h, 0x45d9f3b)
  return h ^ (h >>> 16)
}

/** Does `t`'s range starting at `start` (length name.length) equal `name`? */
function rangeIs(t: Tree, start: number, inBuf: boolean, name: string): boolean {
  if (inBuf) {
    const ch = t.chars
    for (let i = 0; i < name.length; i++) if (ch[start + i] !== name.charCodeAt(i)) return false
  } else {
    const s = t.input
    for (let i = 0; i < name.length; i++) if (s.charCodeAt(start + i) !== name.charCodeAt(i)) return false
  }
  return true
}

function charAt(t: Tree, i: number, inBuf: boolean): number {
  return inBuf ? t.chars[i]! : t.input.charCodeAt(i)
}

/** Does the range start with the ASCII string `prefix`? */
function rangeStartsWith(t: Tree, start: number, end: number, inBuf: boolean, prefix: string): boolean {
  return end - start >= prefix.length && rangeIs(t, start, inBuf, prefix)
}

const JAVASCRIPT = 'javascript:'

/**
 * Could the value range be a javascript: URL? The basic URL parser strips
 * leading C0 controls and spaces and removes ASCII tabs and newlines
 * anywhere, then reads the scheme up to ":" (ASCII case-insensitively). A
 * cheap scan, before materializing the value for the real check.
 */
function mayBeJavascriptURL(t: Tree, start: number, end: number, inBuf: boolean): boolean {
  let i = start
  while (i < end && charAt(t, i, inBuf) <= 0x20) i++
  for (let k = 0; k < JAVASCRIPT.length; i++) {
    if (i >= end) return false
    let c = charAt(t, i, inBuf)
    if (c === 0x09 || c === 0x0a || c === 0x0d) continue
    if (c >= 0x41 && c <= 0x5a) c += 0x20
    if (c !== JAVASCRIPT.charCodeAt(k)) return false
    k++
  }
  return true
}

/** "Contains a javascript: URL": the basic URL parser succeeds and the scheme is "javascript". */
export function containsJavascriptURL(value: string): boolean {
  // URL.canParse runs the basic URL parser with no base; the scheme check is mayBeJavascriptURL's.
  if (!URL.canParse(value)) return false
  return new URL(value).protocol === 'javascript:'
}

export interface CompileOptions {
  /**
   * Drop "on*" attributes that only remove-list mode would allow (no list
   * names them). Set for the safe methods, after "remove unsafe".
   */
  dropUnlistedEventHandlers?: boolean
}

/** Namespace id of a namespace URL for element names (HTML, SVG, MathML), or -1. */
function elementNs(ns: string | null): number {
  const i = ns === null ? -1 : NAMESPACE_URI.indexOf(ns)
  return i >= HTML && i <= MATHML ? i : -1
}

/** Namespace id of an attribute namespace (0 = null), or -1 if no parsed attribute can have it. */
function attributeNs(ns: string | null): number {
  return ns === null ? 0 : ns === '' ? -1 : NAMESPACE_URI.indexOf(ns)
}

/** A canonical SanitizerConfig, compiled for the tree builder. */
export class CompiledSanitizer implements ParserSanitizer {
  readonly comments: boolean
  private readonly javascriptURLs: boolean
  private readonly dataAttributes: boolean
  /** Attribute allow-list mode (config["attributes"] exists), else remove-list mode. */
  private readonly allowMode: boolean
  private readonly dropOn: boolean
  /** Action for elements no list names. */
  private readonly defaultAction: number

  /** Element names in any list -> entry id; entry -> action, and index into config["elements"] (1-based, 0 = none). */
  private readonly elementNames = new NameTable()
  private readonly entryAction: Uint8Array
  private readonly entryElement: Uint16Array
  /** (namespace id * TAG_COUNT + TagId) -> entry id, for known tag names. */
  private readonly tagEntry = new Uint16Array(4 * TAG_COUNT)

  private readonly attributeNames = new NameTable()
  /** Adjusted attribute name id (foreign content) -> attribute id. */
  private readonly adjAttribute: Int32Array
  /** Attribute id -> G_* flags. */
  private readonly global: Uint8Array
  /** (element index * attrStride + attribute id) -> L_* flags. */
  private readonly local: Uint8Array
  private readonly attrStride: number
  /** Element index -> has a local attributes (allow) list. */
  private readonly localAllowList: Uint8Array

  private readonly piAllow: readonly string[] | null
  private readonly piRemove: readonly string[]

  constructor(config: CanonicalConfig, options: CompileOptions = {}) {
    this.comments = config.comments
    this.javascriptURLs = config.javascriptURLs
    this.dataAttributes = config.dataAttributes === true
    this.allowMode = config.attributes !== undefined
    this.dropOn = (options.dropUnlistedEventHandlers ?? false) && !this.allowMode
    this.defaultAction = config.elements !== undefined ? SanitizerAction.REMOVE : SanitizerAction.KEEP

    // Elements.
    const actions: number[] = [0]
    const elementIndex: number[] = [0]
    const addElement = (e: CanonicalName, action: number, index: number) => {
      const ns = elementNs(e.namespace)
      if (ns < 0) return // No parsed element has this namespace.
      const id = tagIdOf(e.name.toLowerCase())
      if (id !== 0) {
        const local = ns === SVG ? (SVG_TAG_ADJUST.get(id) ?? TAG_NAMES[id]!) : TAG_NAMES[id]!
        // A parsed element with this name (ignoring case) always gets its canonical local name.
        if (local !== e.name) return
      }
      const entry = this.elementNames.add(ns, e.name)
      actions[entry] = action
      elementIndex[entry] = index
      if (id !== 0) this.tagEntry[ns * TAG_COUNT + id] = entry
    }
    const elements = config.elements ?? []
    elements.forEach((e, i) => addElement(e, SanitizerAction.KEEP, i + 1))
    for (const e of config.removeElements ?? []) addElement(e, SanitizerAction.REMOVE, 0)
    for (const e of config.replaceWithChildrenElements ?? []) addElement(e, SanitizerAction.REPLACE_WITH_CHILDREN, 0)
    this.entryAction = Uint8Array.from(actions)
    this.entryElement = Uint16Array.from(elementIndex)

    // Attributes: ids for the value checks first, then every listed name.
    const attrs = this.attributeNames
    attrs.add(0, 'href')
    attrs.add(NAMESPACE_URI.indexOf(XLINK_NS), 'href')
    attrs.add(0, 'attributeName')
    attrs.add(0, 'action')
    attrs.add(0, 'formaction')
    const attrId = (a: CanonicalName) => {
      const ns = attributeNs(a.namespace)
      return ns < 0 ? 0 : attrs.add(ns, a.name)
    }
    const globalIds = (config.attributes ?? config.removeAttributes ?? []).map(attrId)
    const localIds = elements.map((e) => [(e.attributes ?? []).map(attrId), (e.removeAttributes ?? []).map(attrId)] as const)
    const stride = attrs.size + 1
    this.attrStride = stride
    this.global = new Uint8Array(stride)
    for (const id of globalIds) if (id !== 0) this.global[id] = this.allowMode ? G_ALLOW : G_REMOVE
    this.local = new Uint8Array((elements.length + 1) * stride)
    this.localAllowList = new Uint8Array(elements.length + 1)
    localIds.forEach(([allow, remove], i) => {
      const row = (i + 1) * stride
      if (elements[i]!.attributes !== undefined) this.localAllowList[i + 1] = 1
      for (const id of allow) if (id !== 0) this.local[row + id]! |= L_ALLOW
      for (const id of remove) if (id !== 0) this.local[row + id]! |= L_REMOVE
    })
    this.adjAttribute = Int32Array.from(ADJ_LOCAL_NAME, (name, adj) => (adj === 0 ? 0 : attrs.find(ADJ_NAMESPACE[adj]!, name)))

    this.piAllow = config.processingInstructions?.map((p) => p.target) ?? null
    this.piRemove = config.removeProcessingInstructions?.map((p) => p.target) ?? []
  }

  /** Entry id of element `n`'s name (0: no list names it). */
  private entryOf(t: Tree, n: number): number {
    const tag = t.tag[n]!
    const ns = t.ns[n]!
    if (tag !== 0) return this.tagEntry[ns * TAG_COUNT + tag]!
    if (this.elementNames.size === 0) return 0
    return this.elementNames.findRange(t, t.c[n]!, t.d[n]!, (t.flags[n]! & NodeFlag.NAME_IN_BUF) !== 0, ns)
  }

  elementAction(t: Tree, n: number): SanitizerAction {
    const entry = this.entryOf(t, n)
    return (entry === 0 ? this.defaultAction : this.entryAction[entry]!) as SanitizerAction
  }

  filterAttributes(t: Tree, n: number, first: number, end: number): void {
    const element = this.entryElement[this.entryOf(t, n)]!
    const at = t.attrs
    for (let i = first; i < end; i++) {
      const f = at[i * ATTR_STRIDE + 4]!
      if ((f & ATTR_REMOVED) === 0 && !this.allowsAttribute(t, n, element, i)) at[i * ATTR_STRIDE + 4] = f | ATTR_REMOVED
    }
  }

  /** "Sanitizer config allows an attribute", for record `i` of element `n` (config["elements"] index `element`). */
  private allowsAttribute(t: Tree, n: number, element: number, i: number): boolean {
    const at = t.attrs
    const r = i * ATTR_STRIDE
    const f = at[r + 4]!
    const adj = f >>> ATTR_ADJ_SHIFT
    const nameInBuf = (f & ATTR_NAME_IN_BUF) !== 0
    const id = adj !== 0 ? this.adjAttribute[adj]! : this.attributeNames.findRange(t, at[r]!, at[r + 1]!, nameInBuf, 0)
    const lf = element !== 0 && id !== 0 ? this.local[element * this.attrStride + id]! : 0
    if ((lf & L_REMOVE) !== 0) return false
    if (this.allowMode) {
      if ((this.global[id]! & G_ALLOW) === 0 && (lf & L_ALLOW) === 0) {
        // Custom data attributes: "data-" prefix, no namespace.
        if (!this.dataAttributes || adj !== 0 || !rangeStartsWith(t, at[r]!, at[r + 1]!, nameInBuf, 'data-')) return false
      }
    } else if (element !== 0 && this.localAllowList[element] === 1) {
      if ((lf & L_ALLOW) === 0) return false
    } else {
      if ((this.global[id]! & G_REMOVE) !== 0) return false
      if (this.dropOn && adj === 0 && rangeStartsWith(t, at[r]!, at[r + 1]!, nameInBuf, 'on')) return false
    }
    if (this.javascriptURLs || id === 0 || id > A_FORMACTION) return true

    // Value checks: navigating URL attributes, MathML href, animating URL attributes.
    const ns = t.ns[n]!
    const tag = t.tag[n]!
    let url = false
    if (ns === HTML) {
      url = id === A_HREF ? tag === TagId.A || tag === TagId.AREA
        : id === A_ACTION ? tag === TagId.FORM
        : id === A_FORMACTION && (tag === TagId.BUTTON || tag === TagId.INPUT)
    } else if (ns === SVG) {
      if (id === A_ATTRIBUTE_NAME) {
        if (tag === TagId.ANIMATE || tag === TagId.ANIMATETRANSFORM || tag === TagId.SET) {
          const vs = at[r + 2]!
          const len = at[r + 3]! - vs
          const inBuf = (f & ATTR_VALUE_IN_BUF) !== 0
          if ((len === 4 && rangeIs(t, vs, inBuf, 'href')) || (len === 10 && rangeIs(t, vs, inBuf, 'xlink:href'))) return false
        }
        return true
      }
      url = tag === TagId.A && (id === A_HREF || id === A_XLINK_HREF)
    } else if (ns === MATHML) {
      url = id === A_HREF || id === A_XLINK_HREF
    }
    if (!url) return true
    const vs = at[r + 2]!
    const inBuf = (f & ATTR_VALUE_IN_BUF) !== 0
    return !(mayBeJavascriptURL(t, vs, at[r + 3]!, inBuf) && containsJavascriptURL(t.attrValue(i)))
  }

  allowsProcessingInstruction(t: Tree, n: number): boolean {
    const s = t.c[n]!
    const len = t.d[n]! - s
    const inBuf = (t.flags[n]! & NodeFlag.NAME_IN_BUF) !== 0
    return this.piAllow !== null ? listIncludes(this.piAllow, t, s, len, inBuf) : !listIncludes(this.piRemove, t, s, len, inBuf)
  }
}

function listIncludes(list: readonly string[], t: Tree, start: number, len: number, inBuf: boolean): boolean {
  for (const x of list) if (x.length === len && rangeIs(t, start, inBuf, x)) return true
  return false
}
