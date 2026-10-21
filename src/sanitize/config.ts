// SanitizerConfig handling (whatwg/html de953a7, "HTML sanitization"): the
// WebIDL conversion of a JavaScript value into a SanitizerConfig dictionary,
// "canonicalize the configuration", the validity check, "remove unsafe" and
// "get a sanitizer config from options". Off the hot path: a config is
// processed once, then compiled into lookup tables (./compile.ts).
//
// Notes:
// - Element entries are identified by (name, namespace) wherever the spec
//   compares list items (duplicates, intersections, "contains", "remove").
//   The spec's map equality would also compare an `elements` entry's
//   attribute lists, so ["div", {name: "div", attributes: []}] would not be
//   duplicates and `elements` could never intersect
//   `replaceWithChildrenElements`; WPT (sanitizer-config.html) expects the
//   name-and-namespace reading, as browsers implement it.
// - There is no Sanitizer class (yet): a Sanitizer's configuration is what
//   `configure()` returns, and its modifier methods are not implemented
//   beyond the "remove an element / attribute" algorithms "remove unsafe"
//   needs.

import {
  EVENT_HANDLER_ATTRIBUTES,
  HTML_NS,
  NON_REPLACEABLE_ELEMENTS,
  SAFE_BASELINE_REMOVE_ELEMENTS,
  builtinSafeDefaultConfig,
} from './constants.ts'

// ---- The IDL types (what callers write) ----

export interface SanitizerElementNamespace {
  name: string
  /** Default: the HTML namespace. */
  namespace?: string | null | undefined
}
export interface SanitizerElementNamespaceWithAttributes extends SanitizerElementNamespace {
  attributes?: SanitizerAttribute[] | undefined
  removeAttributes?: SanitizerAttribute[] | undefined
}
export interface SanitizerAttributeNamespace {
  name: string
  /** Default: null (no namespace). */
  namespace?: string | null | undefined
}
export interface SanitizerProcessingInstruction {
  target: string
}
export type SanitizerElement = string | SanitizerElementNamespace
export type SanitizerElementWithAttributes = string | SanitizerElementNamespaceWithAttributes
export type SanitizerAttribute = string | SanitizerAttributeNamespace
export type SanitizerPI = string | SanitizerProcessingInstruction

export interface SanitizerConfig {
  elements?: SanitizerElementWithAttributes[] | undefined
  removeElements?: SanitizerElement[] | undefined
  replaceWithChildrenElements?: SanitizerElement[] | undefined
  processingInstructions?: SanitizerPI[] | undefined
  removeProcessingInstructions?: SanitizerPI[] | undefined
  attributes?: SanitizerAttribute[] | undefined
  removeAttributes?: SanitizerAttribute[] | undefined
  comments?: boolean | undefined
  dataAttributes?: boolean | undefined
  javascriptURLs?: boolean | undefined
}

export type SanitizerPresets = 'default'

// ---- Canonical configurations ----

export interface CanonicalName {
  name: string
  namespace: string | null
}
export interface CanonicalElement extends CanonicalName {
  attributes?: CanonicalName[]
  removeAttributes?: CanonicalName[]
}
export interface CanonicalPI {
  target: string
}

/** A canonicalized SanitizerConfig (members that canonicalization guarantees are required). */
export interface CanonicalConfig {
  elements?: CanonicalElement[]
  removeElements?: CanonicalName[]
  replaceWithChildrenElements?: CanonicalName[]
  processingInstructions?: CanonicalPI[]
  removeProcessingInstructions?: CanonicalPI[]
  attributes?: CanonicalName[]
  removeAttributes?: CanonicalName[]
  comments: boolean
  dataAttributes?: boolean
  javascriptURLs: boolean
}

// ---- WebIDL conversion ----

/** A converted IDL name: a DOMString, or a dictionary with its namespace default applied. */
type IdlName = string | { name: string; namespace: string | null }
type IdlElement = string | { name: string; namespace: string | null; attributes?: IdlName[]; removeAttributes?: IdlName[] }
type IdlPI = string | { target: string }

/** A SanitizerConfig after WebIDL conversion: only members that were present. */
export interface IdlSanitizerConfig {
  attributes?: IdlName[]
  comments?: boolean
  dataAttributes?: boolean
  elements?: IdlElement[]
  javascriptURLs?: boolean
  processingInstructions?: IdlPI[]
  removeAttributes?: IdlName[]
  removeElements?: IdlName[]
  removeProcessingInstructions?: IdlPI[]
  replaceWithChildrenElements?: IdlName[]
}

const isObject = (v: unknown): v is object => (typeof v === 'object' && v !== null) || typeof v === 'function'

/** WebIDL DOMString conversion (ECMAScript ToString; Symbols throw). */
function toDOMString(v: unknown): string {
  if (typeof v === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string')
  return String(v)
}

/** WebIDL sequence<T> conversion: any iterable object. */
function toSequence<T>(v: unknown, what: string, item: (x: unknown) => T): T[] {
  if (!isObject(v)) throw new TypeError(`${what} is not an iterable object`)
  const method: unknown = (v as { [Symbol.iterator]?: unknown })[Symbol.iterator]
  if (typeof method !== 'function') throw new TypeError(`${what} is not an iterable object`)
  const it = method.call(v) as Iterator<unknown>
  if (!isObject(it)) throw new TypeError(`${what}: the iterator is not an object`)
  const out: T[] = []
  for (let r = it.next(); !r.done; r = it.next()) out.push(item(r.value))
  return out
}

/** A dictionary's member values: undefined and null are empty dictionaries; other non-objects throw. */
function dictionary(v: unknown, what: string): Record<PropertyKey, unknown> {
  if (v === undefined || v === null) return {}
  if (!isObject(v)) throw new TypeError(`${what} is not an object`)
  return v as Record<PropertyKey, unknown>
}

/** A required DOMString member. */
function requiredString(d: Record<PropertyKey, unknown>, key: string, what: string): string {
  const v = d[key]
  if (v === undefined) throw new TypeError(`${what}: required member ${key} is undefined`)
  return toDOMString(v)
}

/** A `DOMString?` member with a default. */
function nullableString(d: Record<PropertyKey, unknown>, key: string, dflt: string | null): string | null {
  const v = d[key]
  return v === undefined ? dflt : v === null ? null : toDOMString(v)
}

/** (DOMString or dictionary { required DOMString name; DOMString? namespace = dflt; }). */
function toIdlName(v: unknown, dflt: string | null, what: string): { name: string; namespace: string | null } | string {
  // A union with a dictionary converts null, undefined and objects to the dictionary.
  if (v === undefined || v === null || isObject(v)) {
    const d = dictionary(v, what)
    const name = requiredString(d, 'name', what)
    return { name, namespace: nullableString(d, 'namespace', dflt) }
  }
  return toDOMString(v)
}

const toIdlAttribute = (v: unknown): IdlName => toIdlName(v, null, 'SanitizerAttribute')
const toIdlElement = (v: unknown): IdlName => toIdlName(v, HTML_NS, 'SanitizerElement')

function toIdlElementWithAttributes(v: unknown): IdlElement {
  const base = toIdlName(v, HTML_NS, 'SanitizerElementWithAttributes')
  if (typeof base === 'string') return base
  // Inherited members (name, namespace) first, then this dictionary's.
  const d = v as Record<PropertyKey, unknown>
  const out: Exclude<IdlElement, string> = base
  if (d.attributes !== undefined) out.attributes = toSequence(d.attributes, 'attributes', toIdlAttribute)
  if (d.removeAttributes !== undefined) out.removeAttributes = toSequence(d.removeAttributes, 'removeAttributes', toIdlAttribute)
  return out
}

function toIdlPI(v: unknown): IdlPI {
  if (v === undefined || v === null || isObject(v)) {
    return { target: requiredString(dictionary(v, 'SanitizerProcessingInstruction'), 'target', 'SanitizerProcessingInstruction') }
  }
  return toDOMString(v)
}

/**
 * Convert a JavaScript value to a SanitizerConfig dictionary, as WebIDL does
 * (members in lexicographic order; unknown members ignored). Throws a
 * TypeError on values WebIDL rejects.
 */
export function convertSanitizerConfig(v: unknown): IdlSanitizerConfig {
  const d = dictionary(v, 'SanitizerConfig')
  const out: IdlSanitizerConfig = {}
  let x: unknown
  if ((x = d.attributes) !== undefined) out.attributes = toSequence(x, 'attributes', toIdlAttribute)
  if ((x = d.comments) !== undefined) out.comments = !!x
  if ((x = d.dataAttributes) !== undefined) out.dataAttributes = !!x
  if ((x = d.elements) !== undefined) out.elements = toSequence(x, 'elements', toIdlElementWithAttributes)
  if ((x = d.javascriptURLs) !== undefined) out.javascriptURLs = !!x
  if ((x = d.processingInstructions) !== undefined) out.processingInstructions = toSequence(x, 'processingInstructions', toIdlPI)
  if ((x = d.removeAttributes) !== undefined) out.removeAttributes = toSequence(x, 'removeAttributes', toIdlAttribute)
  if ((x = d.removeElements) !== undefined) out.removeElements = toSequence(x, 'removeElements', toIdlElement)
  if ((x = d.removeProcessingInstructions) !== undefined) {
    out.removeProcessingInstructions = toSequence(x, 'removeProcessingInstructions', toIdlPI)
  }
  if ((x = d.replaceWithChildrenElements) !== undefined) {
    out.replaceWithChildrenElements = toSequence(x, 'replaceWithChildrenElements', toIdlElement)
  }
  return out
}

// ---- Canonicalization ----

/** "Canonicalize a sanitizer name". */
function canonicalName(n: IdlName, defaultNamespace: string | null): CanonicalName {
  if (typeof n === 'string') return { name: n, namespace: defaultNamespace }
  return { name: n.name, namespace: n.namespace === '' ? null : n.namespace }
}

const canonicalList = (list: IdlName[], dflt: string | null): CanonicalName[] => list.map((n) => canonicalName(n, dflt))
const canonicalPIs = (list: IdlPI[]): CanonicalPI[] => list.map((p) => ({ target: typeof p === 'string' ? p : p.target }))

/** "Canonicalize a SanitizerElementWithAttributes". */
function canonicalElement(e: IdlElement): CanonicalElement {
  const result: CanonicalElement = canonicalName(e, HTML_NS)
  if (typeof e !== 'string') {
    if (e.attributes !== undefined) result.attributes = canonicalList(e.attributes, null)
    if (e.removeAttributes !== undefined) result.removeAttributes = canonicalList(e.removeAttributes, null)
  }
  if (result.attributes === undefined && result.removeAttributes === undefined) result.removeAttributes = []
  return result
}

/** "Canonicalize the configuration" (into a new object; the input is not modified). */
export function canonicalizeConfig(c: IdlSanitizerConfig, permissiveDefaults: boolean): CanonicalConfig {
  const out: CanonicalConfig = { comments: c.comments ?? permissiveDefaults, javascriptURLs: c.javascriptURLs ?? permissiveDefaults }
  if (c.elements !== undefined) out.elements = c.elements.map(canonicalElement)
  if (c.removeElements !== undefined) out.removeElements = canonicalList(c.removeElements, HTML_NS)
  if (c.elements === undefined && c.removeElements === undefined) out.removeElements = []
  if (c.attributes !== undefined) out.attributes = canonicalList(c.attributes, null)
  if (c.removeAttributes !== undefined) out.removeAttributes = canonicalList(c.removeAttributes, null)
  if (c.attributes === undefined && c.removeAttributes === undefined) out.removeAttributes = []
  if (c.replaceWithChildrenElements !== undefined) {
    out.replaceWithChildrenElements = canonicalList(c.replaceWithChildrenElements, HTML_NS)
  }
  if (c.processingInstructions !== undefined) out.processingInstructions = canonicalPIs(c.processingInstructions)
  if (c.removeProcessingInstructions !== undefined) out.removeProcessingInstructions = canonicalPIs(c.removeProcessingInstructions)
  if (c.processingInstructions === undefined && c.removeProcessingInstructions === undefined) {
    if (permissiveDefaults) out.removeProcessingInstructions = []
    else out.processingInstructions = []
  }
  if (c.dataAttributes !== undefined) out.dataAttributes = c.dataAttributes
  else if (out.attributes !== undefined) out.dataAttributes = permissiveDefaults
  return out
}

// ---- List helpers (items identified by name and namespace, or PI target) ----

const same = (a: CanonicalName, b: CanonicalName) => a.name === b.name && a.namespace === b.namespace
const indexOf = (list: readonly CanonicalName[], x: CanonicalName) => list.findIndex((y) => same(x, y))
const contains = (list: readonly CanonicalName[] | undefined, x: CanonicalName) => list !== undefined && indexOf(list, x) >= 0

function hasDuplicates(list: readonly CanonicalName[]): boolean {
  const seen = new Set<string>()
  for (const x of list) {
    const key = `${x.namespace ?? ''}\u0000${x.namespace === null ? 0 : 1}\u0000${x.name}`
    if (seen.has(key)) return true
    seen.add(key)
  }
  return false
}

const piDuplicates = (list: readonly CanonicalPI[]) => new Set(list.map((p) => p.target)).size !== list.length
const intersects = (a: readonly CanonicalName[], b: readonly CanonicalName[]) => a.some((x) => contains(b, x))

/** "Remove" an item from a list (that may not exist); true if it was there. */
function removeFrom(list: CanonicalName[] | undefined, x: CanonicalName): boolean {
  if (list === undefined) return false
  let removed = false
  for (let i = list.length - 1; i >= 0; i--) {
    if (same(list[i]!, x)) {
      list.splice(i, 1)
      removed = true
    }
  }
  return removed
}

const isCustomDataAttribute = (a: CanonicalName) => a.namespace === null && isDataAttributeName(a.name)

/**
 * A custom data attribute name: "data-", at least one more character, no
 * ASCII upper alphas, XML-compatible. The parser's attribute names are
 * already lowercase, so the check that matters is the prefix and length.
 */
export function isDataAttributeName(name: string): boolean {
  if (name.length <= 5 || !name.startsWith('data-')) return false
  for (let i = 5; i < name.length; i++) {
    const c = name.charCodeAt(i)
    if (c >= 0x41 && c <= 0x5a) return false
  }
  return true
}

// ---- Validity ----

/** "Determine whether a canonical SanitizerConfig is valid". */
export function isValidConfig(c: CanonicalConfig): boolean {
  if (c.elements !== undefined && c.removeElements !== undefined) return false
  if (c.processingInstructions !== undefined && c.removeProcessingInstructions !== undefined) return false
  if (c.attributes !== undefined && c.removeAttributes !== undefined) return false
  if (c.elements !== undefined ? hasDuplicates(c.elements) : hasDuplicates(c.removeElements ?? [])) return false
  if (c.replaceWithChildrenElements !== undefined && hasDuplicates(c.replaceWithChildrenElements)) return false
  if (piDuplicates(c.processingInstructions ?? c.removeProcessingInstructions ?? [])) return false
  if (c.attributes !== undefined ? hasDuplicates(c.attributes) : hasDuplicates(c.removeAttributes ?? [])) return false
  if (c.replaceWithChildrenElements !== undefined) {
    for (const e of c.replaceWithChildrenElements) {
      if (NON_REPLACEABLE_ELEMENTS.some(([name, ns]) => e.name === name && e.namespace === ns)) return false
    }
    if (intersects(c.elements ?? c.removeElements ?? [], c.replaceWithChildrenElements)) return false
  }
  if (c.attributes !== undefined) {
    for (const e of c.elements ?? []) {
      if (e.attributes !== undefined && hasDuplicates(e.attributes)) return false
      if (e.removeAttributes !== undefined && hasDuplicates(e.removeAttributes)) return false
      if (intersects(c.attributes, e.attributes ?? [])) return false
      if (!(e.removeAttributes ?? []).every((a) => contains(c.attributes, a))) return false
      if (c.dataAttributes === true && (e.attributes ?? []).some(isCustomDataAttribute)) return false
    }
    if (c.dataAttributes === true && c.attributes.some(isCustomDataAttribute)) return false
  } else {
    const remove = c.removeAttributes ?? []
    for (const e of c.elements ?? []) {
      if (e.attributes !== undefined && e.removeAttributes !== undefined) return false
      if (e.attributes !== undefined && hasDuplicates(e.attributes)) return false
      if (e.removeAttributes !== undefined && hasDuplicates(e.removeAttributes)) return false
      if (intersects(remove, e.attributes ?? [])) return false
      if (intersects(remove, e.removeAttributes ?? [])) return false
    }
    if (c.dataAttributes !== undefined) return false
  }
  return true
}

/** "Configure": canonicalize a converted config and check it (TypeError if invalid). */
export function configure(c: IdlSanitizerConfig, permissiveDefaults: boolean): CanonicalConfig {
  const fresh = canonicalizeConfig(c, permissiveDefaults)
  if (!isValidConfig(fresh)) throw new TypeError('Invalid SanitizerConfig')
  return fresh
}

// ---- Modification ("remove unsafe" and what it needs) ----

/** "Remove an element" from a valid configuration; true if it changed. */
export function removeElement(c: CanonicalConfig, element: CanonicalName): boolean {
  const modified = removeFrom(c.replaceWithChildrenElements, element)
  if (c.elements !== undefined) return removeFrom(c.elements, element) || modified
  const remove = (c.removeElements ??= [])
  if (contains(remove, element)) return modified
  remove.push({ name: element.name, namespace: element.namespace })
  return true
}

/** "Remove an attribute" from a valid configuration; true if it changed. */
export function removeAttribute(c: CanonicalConfig, attribute: CanonicalName): boolean {
  if (c.attributes !== undefined) {
    let modified = removeFrom(c.attributes, attribute)
    for (const e of c.elements ?? []) {
      if (removeFrom(e.attributes, attribute)) modified = true
      // (The spec asserts modified here: a valid config's local remove lists are subsets of the global allow list.)
      removeFrom(e.removeAttributes, attribute)
    }
    return modified
  }
  const remove = (c.removeAttributes ??= [])
  if (contains(remove, attribute)) return false
  for (const e of c.elements ?? []) {
    removeFrom(e.attributes, attribute)
    removeFrom(e.removeAttributes, attribute)
  }
  remove.push({ name: attribute.name, namespace: attribute.namespace })
  return true
}

/** "Remove unsafe" from a valid configuration, in place; true if it changed. */
export function removeUnsafe(c: CanonicalConfig): boolean {
  let result = false
  for (const [name, namespace] of SAFE_BASELINE_REMOVE_ELEMENTS) {
    if (removeElement(c, { name, namespace })) result = true
  }
  // The baseline's removeAttributes list is empty.
  for (const name of EVENT_HANDLER_ATTRIBUTES) {
    if (removeAttribute(c, { name, namespace: null })) result = true
  }
  if (c.javascriptURLs) {
    result = true
    c.javascriptURLs = false
  }
  return result
}

/**
 * "Get a sanitizer config from options", given the `sanitizer` member's value
 * (undefined when absent): a Sanitizer configuration, the preset "default",
 * or a SanitizerConfig dictionary. `safe` is true for the safe methods
 * (setHTML, parseHTML), which default to "default" and always remove unsafe
 * markup; the unsafe ones return null (no sanitizing) without a sanitizer.
 */
export function getSanitizerConfig(sanitizer: unknown, safe: boolean): CanonicalConfig | null {
  if (sanitizer === undefined) {
    if (!safe) return null
    sanitizer = 'default'
  }
  let input: IdlSanitizerConfig
  if (sanitizer === null || isObject(sanitizer)) {
    input = convertSanitizerConfig(sanitizer)
  } else {
    // (Sanitizer or SanitizerConfig or SanitizerPresets): other values convert to the enum.
    const preset = toDOMString(sanitizer)
    if (preset !== 'default') throw new TypeError(`'${preset}' is not a valid SanitizerPresets value`)
    input = convertSanitizerConfig(builtinSafeDefaultConfig())
  }
  const config = configure(input, !safe)
  if (safe) removeUnsafe(config)
  return config
}

/** A Sanitizer's configuration: `new Sanitizer(configuration)` (default: "default"). */
export function sanitizerConfiguration(configuration: unknown = 'default'): CanonicalConfig {
  if (configuration === null || isObject(configuration)) return configure(convertSanitizerConfig(configuration), true)
  const preset = toDOMString(configuration)
  if (preset !== 'default') throw new TypeError(`'${preset}' is not a valid SanitizerPresets value`)
  return configure(convertSanitizerConfig(builtinSafeDefaultConfig()), true)
}
