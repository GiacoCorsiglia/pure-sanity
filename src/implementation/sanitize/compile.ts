// Compiles a canonical SanitizerConfig into lookup tables the tree builder's
// parser sanitizer hooks (ParserSanitizer) read while parsing: per
// (namespace, TagId) element actions, hashed tables for other element and
// attribute names, and per-element attribute lists as a flag matrix. A
// decision costs a few typed-array reads; the spec's javascript: URL check
// is a scan of the value in place, nothing is materialized for it.
//
// The algorithms are the spec's "get the sanitizer action for an element
// name" and "sanitizer config allows an attribute" (whatwg/html de953a7),
// with these deviations:
// - Navigating URL attributes also include area href, form action and
//   button/input formaction (as WPT and the earlier Sanitizer API spec do;
//   the spec at de953a7 only marks a href).
// - `$safeOnAttributes` (an extension; "remove unsafe" sets it to `[]` when
//   absent in remove-list mode, and removes the listed on* entries it doesn't
//   name, so sanitize() always gets this rule): when present, a null-namespace
//   attribute whose name starts with "on" is dropped, listed or not, unless
//   the list or NOT_EVENT_HANDLERS holds it, so event handlers the built-in
//   list doesn't know can't get through. Non-standard attributes like
//   `onboarding` are dropped too unless `$safeOnAttributes` names them.
// - [stricter] Where javascript: URLs are removed (javascriptURLs false,
//   always in sanitize()), a URL attribute is also removed when its value
//   fails the URL parser but starts with "javascript:" as the parser would
//   read it (leading C0 controls and spaces stripped, ASCII tabs and
//   newlines removed, ASCII case-insensitive), e.g.
//   `javascript://exa mple/%0Aalert(1)`. The spec keeps it ("contains a
//   javascript: URL" needs a parsed URL) since WHATWG browsers don't
//   navigate to unparsable URLs, but lenient consumers might run it.
//
// The `$` extensions (./extensions.ts) compile into the same tables: a flag
// per attribute id says whether an allowed attribute needs a value rule or a
// URL policy; only those values are materialized. Rules that change a value
// (`tokens`, `style`, `$urls` on style, URL whitespace normalization under a
// URL policy) write it to the tree's side buffer
// and point the record there; `$setAttributes` replaces the element's
// attribute range with a copy plus the set records (addAttributes).

import {
  ADJ_FOREIGN_FIRST, ADJ_LOCAL_NAME, ADJ_MATHML, ADJ_NAMESPACE, ADJ_SVG_FIRST, ADJ_TOKEN_NAME, ATTR_ADJ_SHIFT, ATTR_NAME_IN_BUF,
  ATTR_REMOVED, ATTR_STRIDE, ATTR_VALUE_IN_BUF, NAMESPACE_URI, NamespaceId, NodeFlag, type Tree,
} from '../tree/arena.ts'
import { SanitizerAction, type ParserSanitizer } from '../tree/builder.ts'
import { SVG_TAG_ADJUST, TAG_NAMES, TagId, tagIdOf } from '../tokenizer/tag-ids.ts'
import { CompiledCssPolicy, CssFilter } from '../css/filter.ts'
import type { CanonicalConfig, CanonicalName } from './config.ts'
import { NOT_EVENT_HANDLERS, XLINK_NS } from './constants.ts'
import {
  PatternSet, URL_ATTRIBUTES, UrlChecker, UrlKind, nameKey, normalizeUrlWhitespace, srcsetAllowed, urlListAllowed,
  type ElementExtensions, type PreparedExtensions,
} from './extensions.ts'
import type * as Api from '../../interfaces/public.ts'

// The validated forms: every list an array.
type StylePolicy = Api.WithArrays<Api.StylePolicy>
type UrlPolicy = Api.WithArrays<Api.UrlPolicy>
type ValueRule = Api.WithArrays<Api.ValueRule>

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

/** Does `t`'s range [start, end) equal one of `names`? */
function rangeIsOneOf(t: Tree, start: number, end: number, inBuf: boolean, names: readonly string[]): boolean {
  for (const name of names) if (end - start === name.length && rangeIs(t, start, inBuf, name)) return true
  return false
}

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

/**
 * Does an attributeName value name an href attribute: "href", or one prefix
 * (any, not just xlink: a document can bind its own) and ":href"? WPT
 * (sanitizer-svg-animate.html) expects prefixed forms like "zlink:href"
 * removed too; "xlink:href:x" and " href " name nothing (sanitizer-javascript-url.html).
 */
function animatesHref(t: Tree, start: number, end: number, inBuf: boolean): boolean {
  if (end - start < 4 || !rangeIs(t, end - 4, inBuf, 'href')) return false
  for (let i = start; i < end - 5; i++) if (charAt(t, i, inBuf) === 0x3a) return false
  return end - start === 4 || charAt(t, end - 5, inBuf) === 0x3a
}

const JAVASCRIPT = 'javascript:'

/**
 * Does the value range start with "javascript:" as the basic URL parser
 * reads it? The parser strips leading C0 controls and spaces and removes
 * ASCII tabs and newlines anywhere, then reads the scheme up to ":" (ASCII
 * case-insensitively). True for every value that "contains a javascript:
 * URL" and also for those the parser fails on ([stricter], see the header).
 */
function startsWithJavascriptScheme(t: Tree, start: number, end: number, inBuf: boolean): boolean {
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

/**
 * The spec's "contains a javascript: URL": the basic URL parser succeeds and
 * the scheme is "javascript". Not used by the compiled check, which is
 * stricter (startsWithJavascriptScheme); kept for the tests' spec transcription.
 */
export function containsJavascriptURL(value: string): boolean {
  // URL.canParse runs the basic URL parser with no base.
  if (!URL.canParse(value)) return false
  return new URL(value).protocol === 'javascript:'
}

export interface CompileOptions {
  /** The config's `$` extensions (prepareConfig); null or absent: none. */
  extensions?: PreparedExtensions | null
}

// Compiled value rules.
const R_EXACT = 1
const R_TOKENS = 2
const R_URL = 3
const R_STYLE = 4

type CompiledRule =
  | { kind: typeof R_EXACT | typeof R_TOKENS; patterns: PatternSet }
  /** `css`: the same policy for url() in a presentation attribute's value. */
  | { kind: typeof R_URL; url: UrlChecker; css: CompiledCssPolicy }
  | { kind: typeof R_STYLE; css: CompiledCssPolicy }

/** A `$setAttributes` entry: name (as parsed: lowercase), adjusted name id for the element's namespace, value. */
interface SetAttribute {
  name: string
  adj: number
  value: string
}

/** The compiled extensions of a CompiledSanitizer. */
interface Extensions {
  /** Rule index -> rule (0 unused). */
  rules: CompiledRule[]
  /** Attribute id -> global rule index (0: none). */
  globalRule: Int32Array
  /** (element index * stride + attribute id) -> rule index; 0: the global one. Null if no element has rules. */
  localRule: Int32Array | null
  /** Attribute id -> nonzero if an allowed value needs a look (a rule, or a URL kind under $urls). */
  check: Uint8Array
  /** Attribute id -> UrlKind. */
  urlKind: Uint8Array
  /** $urls, compiled; null if unset. */
  urls: UrlChecker | null
  /** $urls for style attributes without a style rule (any property), and for presentation attributes. */
  urlsStyle: CompiledCssPolicy | null
  urlsValue: CompiledCssPolicy | null
  /** Any URL policy at all ($urls or a url rule): SVG href animations are then always removed. */
  anyUrlPolicy: boolean
  /** Element index -> $setAttributes. */
  set: (SetAttribute[] | undefined)[]
}

/** The CSS filter the value rules share (its buffers obey the retain limit). */
let cssFilter: CssFilter | undefined

/** A CSS policy for a URL policy: every property, url() checked. */
function urlCssPolicy(url: UrlChecker, important: boolean): CompiledCssPolicy {
  return new CompiledCssPolicy({ properties: [], anyProperty: true, allowImportant: important, urlCheck: (u) => url.allows(u) })
}

function compileStyle(rule: StylePolicy, fallback: UrlPolicy | undefined): CompiledCssPolicy {
  const url = new UrlChecker(rule.urls ?? fallback ?? {})
  const props = rule.properties
  const values: Record<string, (value: string) => boolean> = {}
  if (!Array.isArray(props)) {
    for (const [name, patterns] of Object.entries(props)) {
      const set = new PatternSet(patterns)
      values[name] = (v) => set.matches(v)
    }
  }
  return new CompiledCssPolicy({
    properties: Array.isArray(props) ? props : Object.keys(props),
    values,
    allowImportant: rule.important ?? true,
    urlCheck: (u) => url.allows(u),
  })
}

function compileRule(rule: ValueRule, urls: UrlPolicy | undefined): CompiledRule {
  switch (rule.type) {
    case 'exact':
      return { kind: R_EXACT, patterns: new PatternSet(rule.allow) }
    case 'tokens':
      return { kind: R_TOKENS, patterns: new PatternSet(rule.allow) }
    case 'url': {
      const url = new UrlChecker(rule)
      return { kind: R_URL, url, css: urlCssPolicy(url, false) }
    }
    default:
      return { kind: R_STYLE, css: compileStyle(rule, urls) }
  }
}

/** The adjusted attribute name id the parser gives `name` (lowercase) on an element in namespace `ns`, or 0. */
function adjustedId(name: string, ns: number): number {
  for (let id = 1; id < ADJ_TOKEN_NAME.length; id++) {
    if (ADJ_TOKEN_NAME[id] !== name) continue
    if (id === ADJ_MATHML ? ns === MATHML : id < ADJ_FOREIGN_FIRST ? ns === SVG && id >= ADJ_SVG_FIRST : ns !== HTML) return id
  }
  return 0
}

/** Keep the ASCII-whitespace-separated tokens `patterns` match, joined by single spaces. */
function filterTokens(value: string, patterns: PatternSet): string {
  let out = ''
  for (const token of value.split(/[\t\n\f\r ]+/)) {
    if (token !== '' && patterns.matches(token)) out = out === '' ? token : `${out} ${token}`
  }
  return out
}

/**
 * A presentation attribute's value (a CSS value) under a URL policy:
 * unchanged without "(" (no url() possible), else re-serialized through the
 * CSS filter as the declaration `name: value`; null if it doesn't pass.
 */
function cssValue(name: string, value: string, policy: CompiledCssPolicy): string | null {
  if (!value.includes('(')) return value
  if (/[;{}]/.test(value)) return null
  const f = (cssFilter ??= new CssFilter())
  const out = f.filter(`${name}:${value}`, policy)
  if (f.kept !== 1) return null
  // "name: value;"
  return out.slice(name.length + 2, -1)
}

/** Every URL in an attribute value of this kind passes `url`. */
function urlValueAllowed(url: UrlChecker, kind: number, value: string): boolean {
  return kind === UrlKind.LIST ? urlListAllowed(url, value) : kind === UrlKind.SRCSET ? srcsetAllowed(url, value) : url.allows(value)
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
  /** The on* names kept when `$safeOnAttributes` is present (with NOT_EVENT_HANDLERS); null: no on* rule. */
  private readonly safeOn: readonly string[] | null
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

  private readonly ext: Extensions | null = null

  /**
   * `config` may carry `$safeOnAttributes` (present: drop every "on*"
   * attribute it and NOT_EVENT_HANDLERS don't name).
   */
  constructor(config: CanonicalConfig & { $safeOnAttributes?: readonly string[] }, options: CompileOptions = {}) {
    this.comments = config.comments
    this.javascriptURLs = config.javascriptURLs
    this.dataAttributes = config.dataAttributes === true
    this.allowMode = config.attributes !== undefined
    this.safeOn = config.$safeOnAttributes === undefined ? null : [...NOT_EVENT_HANDLERS, ...config.$safeOnAttributes]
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
    // Extensions: every attribute they name gets an id too.
    const x = options.extensions ?? null
    const elementExt = x === null ? [] : elements.map((e) => x.elements.get(nameKey(e.namespace, e.name)))
    const urlIds: [id: number, kind: number][] = []
    if (x !== null) {
      for (const [ns, name, kind] of URL_ATTRIBUTES) urlIds.push([attrId({ name, namespace: ns }), kind])
      for (const r of x.attributes.values()) attrId(r)
      for (const el of elementExt) for (const r of el?.attributes.values() ?? []) attrId(r)
    }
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

    if (x !== null) this.ext = this.compileExtensions(x, elements, elementExt, urlIds, attrId)
  }

  private compileExtensions(
    x: PreparedExtensions,
    elements: readonly CanonicalName[],
    elementExt: readonly (ElementExtensions | undefined)[],
    urlIds: readonly [number, number][],
    attrId: (a: CanonicalName) => number,
  ): Extensions {
    const stride = this.attrStride
    const rules: CompiledRule[] = [undefined as unknown as CompiledRule]
    const add = (rule: ValueRule) => rules.push(compileRule(rule, x.urls)) - 1
    const check = new Uint8Array(stride)
    const urlKind = new Uint8Array(stride)
    const urls = x.urls === undefined ? null : new UrlChecker(x.urls)
    for (const [id, kind] of urlIds) {
      if (id === 0) continue
      urlKind[id] = kind
      if (urls !== null) check[id] = 1
    }
    let anyUrlRule = false
    const globalRule = new Int32Array(stride)
    for (const r of x.attributes.values()) {
      const id = attrId(r)
      if (id === 0) continue
      globalRule[id] = add(r.rule)
      check[id] = 1
      if (r.rule.type === 'url') anyUrlRule = true
    }
    let localRule: Int32Array | null = null
    const set: (SetAttribute[] | undefined)[] = [undefined]
    elementExt.forEach((el, i) => {
      if (el === undefined) return
      for (const r of el.attributes.values()) {
        const id = attrId(r)
        if (id === 0) continue
        localRule ??= new Int32Array((elements.length + 1) * stride)
        localRule[(i + 1) * stride + id] = add(r.rule)
        check[id] = 1
        if (r.rule.type === 'url') anyUrlRule = true
      }
      if (el.set.length > 0) {
        const ns = elementNs(elements[i]!.namespace)
        set[i + 1] = el.set.map(([name, value]) => ({ name, value, adj: adjustedId(name, ns) }))
      }
    })
    return {
      rules,
      globalRule,
      localRule,
      check,
      urlKind,
      urls,
      urlsStyle: urls === null ? null : urlCssPolicy(urls, true),
      urlsValue: urls === null ? null : urlCssPolicy(urls, false),
      anyUrlPolicy: urls !== null || anyUrlRule,
      set,
    }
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
    const safeOn = this.safeOn
    if (safeOn !== null && adj === 0 && rangeStartsWith(t, at[r]!, at[r + 1]!, nameInBuf, 'on') && !rangeIsOneOf(t, at[r]!, at[r + 1]!, nameInBuf, safeOn)) return false
    if (this.allowMode) {
      if ((this.global[id]! & G_ALLOW) === 0 && (lf & L_ALLOW) === 0) {
        // Custom data attributes: "data-" prefix, no namespace.
        if (!this.dataAttributes || adj !== 0 || !rangeStartsWith(t, at[r]!, at[r + 1]!, nameInBuf, 'data-')) return false
      }
    } else if (element !== 0 && this.localAllowList[element] === 1) {
      if ((lf & L_ALLOW) === 0) return false
    } else {
      if ((this.global[id]! & G_REMOVE) !== 0) return false
    }
    const specChecked = id !== 0 && id <= A_FORMACTION
    if (specChecked && !this.specValueAllowed(t, n, i, id)) return false
    const x = this.ext
    if (x === null || x.check[id] === 0) return true
    if (!this.extensionsAllow(t, element, i, id, x)) return false
    // A value rule can rewrite the value (a tokens rule turns "safe
    // javascript:x" into "javascript:x"): the spec's checks also hold for
    // the value actually emitted.
    return !specChecked || this.specValueAllowed(t, n, i, id)
  }

  /** The spec's value checks: navigating URL attributes, MathML href, animating URL attributes. */
  private specValueAllowed(t: Tree, n: number, i: number, id: number): boolean {
    const at = t.attrs
    const r = i * ATTR_STRIDE
    const f = at[r + 4]!
    const ns = t.ns[n]!
    const tag = t.tag[n]!
    if (ns === SVG && id === A_ATTRIBUTE_NAME) {
      // Also under a URL policy: an animated href would bypass it.
      if (this.javascriptURLs && !(this.ext?.anyUrlPolicy ?? false)) return true
      if (tag === TagId.ANIMATE || tag === TagId.ANIMATETRANSFORM || tag === TagId.SET) {
        if (animatesHref(t, at[r + 2]!, at[r + 3]!, (f & ATTR_VALUE_IN_BUF) !== 0)) return false
      }
      return true
    }
    if (this.javascriptURLs) return true
    let url = false
    if (ns === HTML) {
      url = id === A_HREF ? tag === TagId.A || tag === TagId.AREA
        : id === A_ACTION ? tag === TagId.FORM
        : id === A_FORMACTION && (tag === TagId.BUTTON || tag === TagId.INPUT)
    } else if (ns === SVG) {
      url = tag === TagId.A && (id === A_HREF || id === A_XLINK_HREF)
    } else if (ns === MATHML) {
      url = id === A_HREF || id === A_XLINK_HREF
    }
    if (!url) return true
    // [stricter]: not just "contains a javascript: URL" (containsJavascriptURL),
    // which needs the URL parser to succeed; any value with that scheme prefix.
    return !startsWithJavascriptScheme(t, at[r + 2]!, at[r + 3]!, (f & ATTR_VALUE_IN_BUF) !== 0)
  }

  /**
   * The extensions' value checks for an allowed attribute (record `i`,
   * attribute id `id`, config["elements"] index `element`): its value rule
   * (the element's beats the global one), then $urls unless the rule is a
   * url rule. A value a rule rewrites is written to the side buffer.
   */
  private extensionsAllow(t: Tree, element: number, i: number, id: number, x: Extensions): boolean {
    let ri = element !== 0 && x.localRule !== null ? x.localRule[element * this.attrStride + id]! : 0
    if (ri === 0) ri = x.globalRule[id]!
    const rule = ri > 0 ? x.rules[ri]! : undefined
    const kind = x.urlKind[id]!
    const urls = rule?.kind === R_URL ? null : x.urls
    if (rule === undefined && (urls === null || kind === UrlKind.NONE)) return true
    const original = t.attrValue(i)
    let value: string | null = original
    if (rule !== undefined) {
      switch (rule.kind) {
        case R_EXACT:
          if (!rule.patterns.matches(value)) return false
          break
        case R_TOKENS:
          value = filterTokens(value, rule.patterns)
          if (value === '') return false
          break
        case R_URL:
          if (kind === UrlKind.CSS_VALUE) value = cssValue(t.attrLocalName(i), value, rule.css)
          else if (kind === UrlKind.STYLE) value = (cssFilter ??= new CssFilter()).filter(value, rule.css)
          else if (kind === UrlKind.LIST || kind === UrlKind.SRCSET) {
            if (!urlValueAllowed(rule.url, kind, value)) return false
          } else {
            value = normalizeUrlWhitespace(value)
            if (!rule.url.allows(value)) return false
          }
          break
        case R_STYLE:
          value = (cssFilter ??= new CssFilter()).filter(value, rule.css)
          break
      }
      if (value === null || (value === '' && rule.kind === R_STYLE)) return false
    }
    if (urls !== null && kind !== UrlKind.NONE) {
      if (kind === UrlKind.STYLE) {
        if (rule?.kind !== R_STYLE) value = (cssFilter ??= new CssFilter()).filter(value, x.urlsStyle!)
        if (value === '') return false
      } else if (kind === UrlKind.CSS_VALUE) {
        value = cssValue(t.attrLocalName(i), value, x.urlsValue!)
        if (value === null) return false
      } else if (kind === UrlKind.SINGLE) {
        value = normalizeUrlWhitespace(value)
        if (!urls.allows(value)) return false
      } else if (!urlValueAllowed(urls, kind, value)) return false
    }
    if (value !== original) {
      const at = t.attrs
      const r = i * ATTR_STRIDE
      const s = t.pushString(value)
      at[r + 2] = s
      at[r + 3] = s + value.length
      at[r + 4]! |= ATTR_VALUE_IN_BUF
    }
    return true
  }

  /** `$setAttributes` for a kept element `n`: overwrite (remove and re-add) or add each. */
  addAttributes(t: Tree, n: number): void {
    const x = this.ext
    if (x === null) return
    const list = x.set[this.entryElement[this.entryOf(t, n)]!]
    if (list === undefined) return
    const oldStart = t.a[n]!
    const count = t.b[n]! - oldStart
    const start = t.allocAttrs(count + list.length)
    const at = t.attrs
    at.copyWithin(start * ATTR_STRIDE, oldStart * ATTR_STRIDE, (oldStart + count) * ATTR_STRIDE)
    for (let k = 0; k < list.length; k++) {
      const { name, adj, value } = list[k]!
      for (let j = start; j < start + count; j++) {
        const r = j * ATTR_STRIDE
        const f = at[r + 4]!
        if ((f & ATTR_REMOVED) !== 0 || f >>> ATTR_ADJ_SHIFT !== adj) continue
        if (adj !== 0 || (at[r + 1]! - at[r]! === name.length && rangeIs(t, at[r]!, (f & ATTR_NAME_IN_BUF) !== 0, name))) {
          at[r + 4] = f | ATTR_REMOVED
        }
      }
      const r = (start + count + k) * ATTR_STRIDE
      const ns0 = t.pushString(name)
      const vs = t.pushString(value)
      at[r] = ns0
      at[r + 1] = ns0 + name.length
      at[r + 2] = vs
      at[r + 3] = vs + value.length
      at[r + 4] = ATTR_NAME_IN_BUF | ATTR_VALUE_IN_BUF | (adj << ATTR_ADJ_SHIFT)
    }
    t.a[n] = start
    t.b[n] = start + count + list.length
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
