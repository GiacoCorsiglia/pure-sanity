// Sanitizer configurations (docs/SPEC.md, "API > Sanitizer" and
// "Extensions"; whatwg/html "Sanitizer configuration" and the algorithms
// it names): WebIDL conversion, canonicalization, validity, get(), the
// modifiers and "remove unsafe", extended to the `$` data.
//
// A canonical config keeps each list as an insertion-ordered map keyed by
// name and namespace, since the spec compares entries by those (SPEC,
// "Deviations" §5) and only get() exposes an order, which it sorts.

import { onRuleRemoves, safeOnAttributes, setAttributes, urlPolicy, type UrlPolicyC, valueRule, type ValueRuleC } from './extensions.ts'
import { BASELINE_REMOVE_ELEMENTS, DEFAULT_ATTRIBUTES, DEFAULT_ELEMENTS, EVENT_HANDLERS, NON_REPLACEABLE, NS_HTML } from './tables.ts'
import { dict, fail, isObject, seq, toStr } from './webidl.ts'

// ---- Entries ----

export interface Name {
  readonly name: string
  readonly namespace: string | null
}

/** An allowed attribute entry, with its `$value` rule. */
export interface Attr extends Name {
  readonly $value?: ValueRuleC
}

/** An element entry of the `elements` list. */
export interface Elem extends Name {
  attributes?: Items<Attr>
  removeAttributes?: Items<Name>
  /** `$setAttributes`, non-empty: [name, value] pairs in order. */
  readonly $setAttributes?: readonly (readonly [string, string])[]
}

const keyOf = (n: Name): string => (n.namespace === null ? `!${n.name}` : `${n.namespace.length}:${n.namespace}${n.name}`)

/** A list of entries identified by name and namespace, in insertion order. */
export class Items<T extends Name> {
  private readonly m = new Map<string, T>()

  get size(): number {
    return this.m.size
  }

  has(n: Name): boolean {
    return this.m.has(keyOf(n))
  }

  get(n: Name): T | undefined {
    return this.m.get(keyOf(n))
  }

  /** Appends `n` unless an entry of its name is there; returns whether it was appended. */
  add(n: T): boolean {
    const k = keyOf(n)
    if (this.m.has(k)) return false
    this.m.set(k, n)
    return true
  }

  /** Puts `n` in place of the entry of its name (or appends it). */
  set(n: T): void {
    this.m.set(keyOf(n), n)
  }

  delete(n: Name): boolean {
    return this.m.delete(keyOf(n))
  }

  values(): IterableIterator<T> {
    return this.m.values()
  }

  keys(): IterableIterator<string> {
    return this.m.keys()
  }

  /** Removes the entries `drop` returns true for; returns whether any was removed. */
  filterOut(drop: (n: T) => boolean): boolean {
    let changed = false
    for (const [k, v] of this.m) {
      if (drop(v)) {
        this.m.delete(k)
        changed = true
      }
    }
    return changed
  }

  intersects(other: Items<Name>): boolean {
    const [small, big] = this.size <= other.size ? [this as Items<Name>, other] : [other, this as Items<Name>]
    for (const v of small.values()) if (big.has(v)) return true
    return false
  }

  clone(): Items<T> {
    const c = new Items<T>()
    for (const [k, v] of this.m) c.m.set(k, v)
    return c
  }
}

/** A canonical configuration (after "canonicalize the configuration"). */
export interface Config {
  elements?: Items<Elem>
  removeElements?: Items<Name>
  replaceWithChildrenElements?: Items<Name>
  processingInstructions?: Set<string>
  removeProcessingInstructions?: Set<string>
  attributes?: Items<Attr>
  removeAttributes?: Items<Name>
  comments: boolean
  dataAttributes?: boolean
  javascriptURLs: boolean
  $urls?: UrlPolicyC
  $safeOnAttributes?: string[]
}

/** A custom data attribute: no namespace, "data-", at least one more character, no ASCII upper alphas. */
export function isCustomData(a: Name): boolean {
  const n = a.name
  if (a.namespace !== null || n.length <= 5 || !n.startsWith('data-')) return false
  for (let i = 5; i < n.length; i++) {
    const c = n.charCodeAt(i)
    if (c >= 0x41 && c <= 0x5a) return false
  }
  return true
}

// ---- Conversion (WebIDL) and canonicalization ----

/** The union (DOMString or dictionary): a dictionary unless a primitive other than null and undefined. */
const isDictionary = (v: unknown): boolean => v === undefined || v === null || isObject(v)

function required(d: Record<string, unknown>, member: string, where: string): string {
  const v = d[member]
  if (v === undefined) fail(where, `${member} is required`)
  return toStr(v)
}

/** "Canonicalize a sanitizer name": the namespace defaults to `defaultNs`; "" is null. */
function nameOf(v: unknown, defaultNs: string | null, where: string): { d: Record<string, unknown> | null; name: string; namespace: string | null } {
  if (!isDictionary(v)) return { d: null, name: toStr(v), namespace: defaultNs }
  const d = dict(v, where)
  const name = required(d, 'name', where)
  const ns = d.namespace
  const namespace = ns === undefined ? defaultNs : ns === null ? null : toStr(ns)
  return { d, name, namespace: namespace === '' ? null : namespace }
}

/** A SanitizerElement (no `$` members are read). */
export function elementName(v: unknown, where = 'element'): Name {
  const { name, namespace } = nameOf(v, NS_HTML, where)
  return { name, namespace }
}

/** A SanitizerAttribute without its `$value` (removed entries, and the removing modifiers). */
export function attributeName(v: unknown, where = 'attribute'): Name {
  const { name, namespace } = nameOf(v, null, where)
  return { name, namespace }
}

/** An allowed SanitizerAttribute, with its `$value` rule validated. */
export function attribute(v: unknown, where = 'attribute'): Attr {
  const { d, name, namespace } = nameOf(v, null, where)
  if (d === null || d.$value === undefined) return { name, namespace }
  return { name, namespace, $value: valueRule(d.$value, name, namespace, `${where}.$value`) }
}

/** A SanitizerPI's target. */
export function piTarget(v: unknown, where = 'processing instruction'): string {
  if (!isDictionary(v)) return toStr(v)
  return required(dict(v, where), 'target', where)
}

/** Duplicates seen while converting lists: the config is then invalid. */
class Dups {
  found = false
  list<T extends Name>(v: unknown, where: string, item: (x: unknown, w: string) => T): Items<T> {
    const items = new Items<T>()
    for (const x of seq(v, where, item)) if (!items.add(x)) this.found = true
    return items
  }
  targets(v: unknown, where: string): Set<string> {
    const s = new Set<string>()
    for (const t of seq(v, where, (x, w) => piTarget(x, w))) {
      if (s.has(t)) this.found = true
      s.add(t)
    }
    return s
  }
}

/** "Canonicalize a SanitizerElementWithAttributes", with `$setAttributes`. */
export function elementWithAttributes(v: unknown, where = 'element', dups = new Dups()): Elem {
  const { d, name, namespace } = nameOf(v, NS_HTML, where)
  const e: { -readonly [K in keyof Elem]: Elem[K] } = { name, namespace }
  if (d !== null) {
    if (d.attributes !== undefined) e.attributes = dups.list(d.attributes, `${where}.attributes`, attribute)
    if (d.removeAttributes !== undefined) e.removeAttributes = dups.list(d.removeAttributes, `${where}.removeAttributes`, attributeName)
    if (d.$setAttributes !== undefined) {
      const s = setAttributes(d.$setAttributes, namespace, `${where}.$setAttributes`)
      if (s.length > 0) e.$setAttributes = s
    }
  }
  if (e.attributes === undefined && e.removeAttributes === undefined) e.removeAttributes = new Items()
  return e
}

/**
 * Converts a SanitizerConfig dictionary and canonicalizes it with
 * `permissive` defaults; throws a TypeError if it is invalid ("configure"
 * minus storing the result). Conversion makes the copy "clone" asks for.
 */
export function configure(v: unknown, permissive: boolean): Config {
  const d = dict(v, 'config')
  const dups = new Dups()
  // Members in lexicographic order, as WebIDL reads a dictionary ("$" sorts first).
  const safeOn = d.$safeOnAttributes
  const urls = d.$urls
  const attributes = d.attributes
  const comments = d.comments
  const dataAttributes = d.dataAttributes
  const elements = d.elements
  const javascriptURLs = d.javascriptURLs
  const processingInstructions = d.processingInstructions
  const removeAttributes = d.removeAttributes
  const removeElements = d.removeElements
  const removePIs = d.removeProcessingInstructions
  const replace = d.replaceWithChildrenElements
  const c: Config = { comments: comments === undefined ? permissive : !!comments, javascriptURLs: javascriptURLs === undefined ? permissive : !!javascriptURLs }
  if (safeOn !== undefined) c.$safeOnAttributes = safeOnAttributes(safeOn, 'config.$safeOnAttributes')
  if (urls !== undefined) c.$urls = urlPolicy(urls, 'config.$urls')
  if (attributes !== undefined) c.attributes = dups.list(attributes, 'config.attributes', attribute)
  if (elements !== undefined) c.elements = dups.list(elements, 'config.elements', (x, w) => elementWithAttributes(x, w, dups))
  if (processingInstructions !== undefined) c.processingInstructions = dups.targets(processingInstructions, 'config.processingInstructions')
  if (removeAttributes !== undefined) c.removeAttributes = dups.list(removeAttributes, 'config.removeAttributes', attributeName)
  if (removeElements !== undefined) c.removeElements = dups.list(removeElements, 'config.removeElements', elementName)
  if (removePIs !== undefined) c.removeProcessingInstructions = dups.targets(removePIs, 'config.removeProcessingInstructions')
  if (replace !== undefined) c.replaceWithChildrenElements = dups.list(replace, 'config.replaceWithChildrenElements', elementName)
  if (c.elements === undefined && c.removeElements === undefined) c.removeElements = new Items()
  if (c.attributes === undefined && c.removeAttributes === undefined) c.removeAttributes = new Items()
  if (c.processingInstructions === undefined && c.removeProcessingInstructions === undefined) {
    if (permissive) c.removeProcessingInstructions = new Set()
    else c.processingInstructions = new Set()
  }
  if (dataAttributes !== undefined) c.dataAttributes = !!dataAttributes
  else if (c.attributes !== undefined) c.dataAttributes = permissive
  if (dups.found || !isValid(c)) fail('config', 'not a valid configuration (an entry listed twice, or both allowed and removed)')
  return c
}

const NON_REPLACEABLE_ITEMS = new Items<Name>()
for (const [name, namespace] of NON_REPLACEABLE) NON_REPLACEABLE_ITEMS.add({ name, namespace })

/** "Determine whether a canonical SanitizerConfig is valid" (duplicates are caught while converting). */
export function isValid(c: Config): boolean {
  if (c.elements !== undefined && c.removeElements !== undefined) return false
  if (c.processingInstructions !== undefined && c.removeProcessingInstructions !== undefined) return false
  if (c.attributes !== undefined && c.removeAttributes !== undefined) return false
  const rwc = c.replaceWithChildrenElements
  if (rwc !== undefined) {
    if (rwc.intersects(NON_REPLACEABLE_ITEMS)) return false
    if ((c.elements ?? c.removeElements)!.intersects(rwc)) return false
  }
  const elements = c.elements?.values() ?? []
  if (c.attributes !== undefined) {
    const data = c.dataAttributes === true
    for (const e of elements) {
      if (e.attributes !== undefined && c.attributes.intersects(e.attributes)) return false
      if (e.removeAttributes !== undefined) for (const a of e.removeAttributes.values()) if (!c.attributes.has(a)) return false
      if (data && e.attributes !== undefined) for (const a of e.attributes.values()) if (isCustomData(a)) return false
    }
    if (data) for (const a of c.attributes.values()) if (isCustomData(a)) return false
  } else {
    const remove = c.removeAttributes!
    for (const e of elements) {
      if (e.attributes !== undefined && e.removeAttributes !== undefined) return false
      if (e.attributes !== undefined && remove.intersects(e.attributes)) return false
      if (e.removeAttributes !== undefined && remove.intersects(e.removeAttributes)) return false
    }
    if (c.dataAttributes !== undefined) return false
  }
  return true
}

// ---- Copies ----

function cloneElem(e: Elem): Elem {
  const c: { -readonly [K in keyof Elem]: Elem[K] } = { name: e.name, namespace: e.namespace }
  if (e.attributes !== undefined) c.attributes = e.attributes.clone()
  if (e.removeAttributes !== undefined) c.removeAttributes = e.removeAttributes.clone()
  if (e.$setAttributes !== undefined) c.$setAttributes = e.$setAttributes
  return c
}

/**
 * A copy that modifiers can change without touching `c`. The `$` data is
 * never changed in place (modifiers replace it), so it is shared.
 */
export function cloneConfig(c: Config): Config {
  const o: Config = { comments: c.comments, javascriptURLs: c.javascriptURLs }
  if (c.elements !== undefined) {
    o.elements = new Items()
    for (const e of c.elements.values()) o.elements.add(cloneElem(e))
  }
  if (c.removeElements !== undefined) o.removeElements = c.removeElements.clone()
  if (c.replaceWithChildrenElements !== undefined) o.replaceWithChildrenElements = c.replaceWithChildrenElements.clone()
  if (c.processingInstructions !== undefined) o.processingInstructions = new Set(c.processingInstructions)
  if (c.removeProcessingInstructions !== undefined) o.removeProcessingInstructions = new Set(c.removeProcessingInstructions)
  if (c.attributes !== undefined) o.attributes = c.attributes.clone()
  if (c.removeAttributes !== undefined) o.removeAttributes = c.removeAttributes.clone()
  if (c.dataAttributes !== undefined) o.dataAttributes = c.dataAttributes
  if (c.$urls !== undefined) o.$urls = c.$urls
  if (c.$safeOnAttributes !== undefined) o.$safeOnAttributes = c.$safeOnAttributes
  return o
}

// ---- The built-in safe default configuration ----

let builtIn: Config | undefined

/** The built-in safe default configuration (canonical; callers copy it before changing it). */
export function defaultConfig(): Config {
  if (builtIn !== undefined) return builtIn
  const elements = new Items<Elem>()
  for (const [namespace, list] of DEFAULT_ELEMENTS) {
    for (const [name, attrs] of list) {
      const attributes = new Items<Attr>()
      for (const a of attrs) attributes.add({ name: a, namespace: null })
      elements.add({ name, namespace, attributes })
    }
  }
  const attributes = new Items<Attr>()
  for (const a of DEFAULT_ATTRIBUTES) attributes.add({ name: a, namespace: null })
  builtIn = { elements, attributes, processingInstructions: new Set(), comments: false, dataAttributes: false, javascriptURLs: false }
  return builtIn
}

// ---- get() ----

type Out = Record<string, unknown>

/** "Compare sanitizer items": a null namespace first, then by namespace, then by name, in code units. */
function compare(a: Name, b: Name): number {
  if (a.namespace !== b.namespace) {
    if (a.namespace === null) return -1
    if (b.namespace === null) return 1
    return a.namespace < b.namespace ? -1 : 1
  }
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
}

const sorted = <T extends Name>(items: Items<T>): T[] => [...items.values()].sort(compare)

/** A deep copy of canonical `$` data: plain objects and arrays, own properties defined (so any key stays a key). */
export function copyData<T>(v: T): T {
  if (Array.isArray(v)) return v.map(copyData) as T
  if (isObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, copyData(x)])) as T
  return v
}

const nameOut = (n: Name): Out => ({ name: n.name, namespace: n.namespace })

function attrOut(a: Attr): Out {
  const o = nameOut(a)
  if (a.$value !== undefined) o.$value = copyData(a.$value)
  return o
}

function elemOut(e: Elem): Out {
  const o = nameOut(e)
  if (e.attributes !== undefined) o.attributes = sorted(e.attributes).map(attrOut)
  if (e.removeAttributes !== undefined) o.removeAttributes = sorted(e.removeAttributes).map(nameOut)
  if (e.$setAttributes !== undefined) o.$setAttributes = Object.fromEntries(e.$setAttributes)
  return o
}

const pisOut = (s: Set<string>): Out[] => [...s].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map((target) => ({ target }))

/** The get() method steps: a fresh copy, lists sorted, `$` data in its validated form. */
export function configOut(c: Config): Out {
  const o: Out = {}
  if (c.attributes !== undefined) o.attributes = sorted(c.attributes).map(attrOut)
  o.comments = c.comments
  if (c.dataAttributes !== undefined) o.dataAttributes = c.dataAttributes
  if (c.elements !== undefined) o.elements = sorted(c.elements).map(elemOut)
  o.javascriptURLs = c.javascriptURLs
  if (c.processingInstructions !== undefined) o.processingInstructions = pisOut(c.processingInstructions)
  if (c.removeAttributes !== undefined) o.removeAttributes = sorted(c.removeAttributes).map(nameOut)
  if (c.removeElements !== undefined) o.removeElements = sorted(c.removeElements).map(nameOut)
  if (c.removeProcessingInstructions !== undefined) o.removeProcessingInstructions = pisOut(c.removeProcessingInstructions)
  if (c.replaceWithChildrenElements !== undefined) o.replaceWithChildrenElements = sorted(c.replaceWithChildrenElements).map(nameOut)
  if (c.$safeOnAttributes !== undefined) o.$safeOnAttributes = [...c.$safeOnAttributes]
  if (c.$urls !== undefined) o.$urls = copyData(c.$urls)
  return o
}

// ---- Modifiers (on a valid config; each keeps it valid) ----

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

function sameAttrs(a: Items<Attr> | undefined, b: Items<Attr> | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  if (a.size !== b.size) return false
  for (const x of a.values()) {
    const y = b.get(x)
    if (y === undefined || !same(x.$value, y.$value)) return false
  }
  return true
}

function sameNames(a: Items<Name> | undefined, b: Items<Name> | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  if (a.size !== b.size) return false
  for (const x of a.values()) if (!b.has(x)) return false
  return true
}

/** Elements equal as entries: the same lists and the same `$` data. */
function sameElem(a: Elem, b: Elem): boolean {
  return sameAttrs(a.attributes, b.attributes) && sameNames(a.removeAttributes, b.removeAttributes) && same(a.$setAttributes, b.$setAttributes)
}

/** The allowElement(element) steps, for a canonical `element`. */
export function allowElement(c: Config, element: Elem): boolean {
  const e = cloneElem(element)
  if (c.elements !== undefined) {
    const modified = c.replaceWithChildrenElements?.delete(e) ?? false
    if (c.attributes !== undefined) {
      if (e.attributes !== undefined) {
        e.attributes.filterOut((a) => c.attributes!.has(a))
        if (c.dataAttributes === true) e.attributes.filterOut(isCustomData)
      }
      if (e.removeAttributes !== undefined) e.removeAttributes.filterOut((a) => !c.attributes!.has(a))
    } else {
      if (e.attributes !== undefined) {
        const remove = e.removeAttributes
        if (remove !== undefined) e.attributes.filterOut((a) => remove.has(a))
        delete e.removeAttributes
        e.attributes.filterOut((a) => c.removeAttributes!.has(a))
      }
      if (e.removeAttributes !== undefined) e.removeAttributes.filterOut((a) => c.removeAttributes!.has(a))
    }
    const current = c.elements.get(e)
    const index = localIndexes.get(c)
    if (current === undefined) {
      c.elements.add(e)
      if (index !== undefined) indexElem(index, e)
      return true
    }
    if (sameElem(e, current)) return modified
    c.elements.delete(e)
    c.elements.add(e)
    if (index !== undefined) indexElem(index, e)
    return true
  }
  // Element remove-list mode: there is no entry to hold lists or $setAttributes.
  if (e.attributes !== undefined || (e.removeAttributes?.size ?? 0) > 0 || e.$setAttributes !== undefined) return false
  const modified = c.replaceWithChildrenElements?.delete(e) ?? false
  if (!c.removeElements!.has(e)) return modified
  c.removeElements!.delete(e)
  return true
}

/** "Remove an element" from a configuration. */
export function removeElement(c: Config, element: Name): boolean {
  const modified = c.replaceWithChildrenElements?.delete(element) ?? false
  if (c.elements !== undefined) {
    if (c.elements.delete(element)) return true
    return modified
  }
  if (c.removeElements!.has(element)) return modified
  c.removeElements!.add(element)
  return true
}

/** The replaceElementWithChildren(element) steps. */
export function replaceElementWithChildren(c: Config, element: Name): boolean {
  if (NON_REPLACEABLE_ITEMS.has(element)) return false
  let modified = c.elements?.delete(element) ?? false
  if (c.removeElements?.delete(element)) modified = true
  if (c.replaceWithChildrenElements === undefined) c.replaceWithChildrenElements = new Items()
  if (!c.replaceWithChildrenElements.has(element)) {
    c.replaceWithChildrenElements.add(element)
    return true
  }
  return modified
}

// The modifiers that take an attribute out of every element's lists would
// visit every element entry per call; with many entries, many calls are
// quadratic. Instead each config keeps, built on first use, the element
// lists by the attribute names they hold. It may hold lists that no
// longer have the name, or entries no longer in the config (deleting from
// those changes nothing); it must hold every list that has the name, so
// allowElement adds the lists of each entry it puts in.

interface LocalIndex {
  readonly allow: Map<string, Items<Name>[]>
  readonly remove: Map<string, Items<Name>[]>
}

const localIndexes = new WeakMap<Config, LocalIndex>()

function indexList(into: Map<string, Items<Name>[]>, list: Items<Name> | undefined): void {
  if (list === undefined) return
  for (const k of list.keys()) {
    const at = into.get(k)
    if (at === undefined) into.set(k, [list])
    else at.push(list)
  }
}

function indexElem(index: LocalIndex, e: Elem): void {
  indexList(index.allow, e.attributes)
  indexList(index.remove, e.removeAttributes)
}

/** The element lists that may hold `attr`: allow lists and remove lists. */
function localLists(c: Config, attr: Name): { allow: readonly Items<Name>[]; remove: readonly Items<Name>[] } {
  let index = localIndexes.get(c)
  if (index === undefined) {
    index = { allow: new Map(), remove: new Map() }
    for (const e of c.elements!.values()) indexElem(index, e)
    localIndexes.set(c, index)
  }
  const k = keyOf(attr)
  return { allow: index.allow.get(k) ?? [], remove: index.remove.get(k) ?? [] }
}

/** The allowAttribute(attribute) steps; an entry with other `$value` data replaces the existing one. */
export function allowAttribute(c: Config, attr: Attr): boolean {
  if (c.attributes !== undefined) {
    if (c.dataAttributes === true && isCustomData(attr)) return false
    const current = c.attributes.get(attr)
    if (current !== undefined) {
      if (same(current.$value, attr.$value)) return false
      c.attributes.set(attr)
      return true
    }
    if (c.elements !== undefined) for (const l of localLists(c, attr).allow) l.delete(attr)
    c.attributes.add(attr)
    return true
  }
  // Attribute remove-list mode: no entry to hold a $value.
  if (attr.$value !== undefined) return false
  return c.removeAttributes!.delete(attr)
}

/** "Remove an attribute" from a configuration. */
export function removeAttribute(c: Config, attr: Name): boolean {
  if (c.attributes !== undefined) {
    let modified = c.attributes.delete(attr)
    if (c.elements !== undefined) {
      const { allow, remove } = localLists(c, attr)
      for (const l of allow) if (l.delete(attr)) modified = true
      for (const l of remove) if (l.delete(attr)) modified = true
    }
    return modified
  }
  if (c.removeAttributes!.has(attr)) return false
  if (c.elements !== undefined) {
    const { allow, remove } = localLists(c, attr)
    for (const l of allow) l.delete(attr)
    for (const l of remove) l.delete(attr)
  }
  c.removeAttributes!.add(attr)
  return true
}

export function allowProcessingInstruction(c: Config, target: string): boolean {
  if (c.processingInstructions !== undefined) {
    if (c.processingInstructions.has(target)) return false
    c.processingInstructions.add(target)
    return true
  }
  return c.removeProcessingInstructions!.delete(target)
}

export function removeProcessingInstruction(c: Config, target: string): boolean {
  if (c.processingInstructions !== undefined) return c.processingInstructions.delete(target)
  if (c.removeProcessingInstructions!.has(target)) return false
  c.removeProcessingInstructions!.add(target)
  return true
}

export function setComments(c: Config, allow: boolean): boolean {
  if (c.comments === allow) return false
  c.comments = allow
  return true
}

export function setDataAttributes(c: Config, allow: boolean): boolean {
  if (c.attributes === undefined) return false
  if (c.dataAttributes === allow) return false
  if (allow) {
    if (c.elements !== undefined) for (const e of c.elements.values()) e.attributes?.filterOut(isCustomData)
    c.attributes.filterOut(isCustomData)
  }
  c.dataAttributes = allow
  return true
}

export function setJavascriptURLs(c: Config, allow: boolean): boolean {
  if (c.javascriptURLs === allow) return false
  c.javascriptURLs = allow
  return true
}

// ---- Remove unsafe ----

/** Whether `value` contains a javascript: URL (the basic URL parser reads its scheme as javascript). */
export function isJavascriptURL(value: string): boolean {
  try {
    return new URL(value).protocol === 'javascript:'
  } catch {
    return false
  }
}

/** Whether an attributeName value names an href: `href`, or a prefix, ":" and `href` with no other ":". */
export function namesHref(value: string): boolean {
  if (value === 'href') return true
  const colon = value.indexOf(':')
  return colon >= 0 && colon === value.lastIndexOf(':') && value.slice(colon + 1) === 'href'
}

/** Whether `sanitize` skips the `$setAttributes` entry `name` = `value`. */
export function setAttributeIsUnsafe(name: string, value: string, safeOn: readonly string[]): boolean {
  return onRuleRemoves(name, safeOn) || isJavascriptURL(value) || (name === 'attributeName' && namesHref(value))
}

function withoutJavascript(p: UrlPolicyC): UrlPolicyC | undefined {
  if (p.schemes === undefined || !Object.prototype.hasOwnProperty.call(p.schemes, 'javascript')) return undefined
  const schemes = Object.fromEntries(Object.entries(p.schemes).filter(([k]) => k !== 'javascript'))
  return { ...p, schemes }
}

function ruleWithoutJavascript(r: ValueRuleC): ValueRuleC | undefined {
  if (r.type === 'url') return withoutJavascript(r) as ValueRuleC | undefined
  if (r.type === 'style' && r.urls !== undefined) {
    const urls = withoutJavascript(r.urls)
    return urls === undefined ? undefined : { ...r, urls }
  }
  return undefined
}

/** Replaces `javascript` scheme keys in the attributes' rules; returns whether any was. */
function attrsWithoutJavascript(items: Items<Attr>): boolean {
  let changed = false
  // oxlint-disable-next-line unicorn/no-useless-spread -- a snapshot: the loop writes to the map
  for (const a of [...items.values()]) {
    if (a.$value === undefined) continue
    const r = ruleWithoutJavascript(a.$value)
    if (r !== undefined) {
      items.set({ name: a.name, namespace: a.namespace, $value: r })
      changed = true
    }
  }
  return changed
}

/** "Remove unsafe", extended to the `$` data (docs/SPEC.md, "Extensions and the modifiers"). */
export function removeUnsafe(c: Config): boolean {
  let result = false
  for (const [name, namespace] of BASELINE_REMOVE_ELEMENTS) if (removeElement(c, { name, namespace })) result = true
  for (const name of EVENT_HANDLERS) if (removeAttribute(c, { name, namespace: null })) result = true
  if (c.javascriptURLs) {
    c.javascriptURLs = false
    result = true
  }
  const safeOn = c.$safeOnAttributes ?? []
  const onEntry = (a: Name): boolean => a.namespace === null && onRuleRemoves(a.name, safeOn)
  if (c.attributes?.filterOut(onEntry)) result = true
  if (c.attributes === undefined && c.$safeOnAttributes === undefined) {
    c.$safeOnAttributes = []
    result = true
  }
  if (c.$urls !== undefined) {
    const u = withoutJavascript(c.$urls)
    if (u !== undefined) {
      c.$urls = u
      result = true
    }
  }
  if (c.attributes !== undefined && attrsWithoutJavascript(c.attributes)) result = true
  if (c.elements !== undefined) {
    // oxlint-disable-next-line unicorn/no-useless-spread -- a snapshot: the loop writes to the map
    for (const e of [...c.elements.values()]) {
      if (e.attributes !== undefined) {
        if (e.attributes.filterOut(onEntry)) result = true
        if (attrsWithoutJavascript(e.attributes)) result = true
      }
      const set = e.$setAttributes
      if (set !== undefined) {
        const kept = set.filter(([n, v]) => !setAttributeIsUnsafe(n, v, safeOn))
        if (kept.length !== set.length) {
          const next: Elem = { ...e }
          if (kept.length > 0) (next as { $setAttributes?: Elem['$setAttributes'] }).$setAttributes = kept
          else delete (next as { $setAttributes?: Elem['$setAttributes'] }).$setAttributes
          c.elements.set(next)
          result = true
        }
      }
    }
  }
  return result
}
