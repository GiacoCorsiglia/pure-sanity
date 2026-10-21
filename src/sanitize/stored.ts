// A Sanitizer's configuration as it is kept: the canonical WHATWG config
// (./config.ts) with each `$` extension on the entry it belongs to, so the
// spec's modifier algorithms carry, replace and remove it with its entry:
// `$value` on attribute entries, `$setAttributes` on element entries, and
// `$urls` and `$onAttributes` at the top (no modifier touches them; only
// "remove unsafe" sets `$onAttributes`). From here, the compiler's
// view (extensionsOf), "remove unsafe" for the spec and the extensions
// (removeUnsafe() and sanitize()), and get()'s export.

import {
  type CanonicalConfig, type CanonicalElement, type CanonicalName, type CanonicalPI,
  canonicalAttributeOf, canonicalElementOf, canonicalElementWithAttributesOf, canonicalPIOf, compareNames, configure,
  convertSanitizerConfig, removeUnsafe,
} from './config.ts'
import {
  type AttributeRule, type ElementExtensions, type PreparedElement, type PreparedExtensions, type UrlPolicy, type ValueRule,
  nameKey, prepareAttribute, prepareConfig, prepareElement, prepareName, preparePI, safeRule, safeUrls, unsafeSet,
} from './extensions.ts'

export interface StoredAttribute extends CanonicalName {
  $value?: ValueRule
}

export interface StoredElement extends CanonicalElement {
  attributes?: StoredAttribute[]
  /** Lowercase names (as validated). */
  $setAttributes?: Record<string, string>
}

export interface StoredConfig extends CanonicalConfig {
  elements?: StoredElement[]
  attributes?: StoredAttribute[]
  /** Only without a global `attributes` list (canonical form; see removeUnsafeOnAttributes). */
  $onAttributes?: boolean
  $urls?: UrlPolicy
}

/** Put a prepared element's extensions on its canonical entry. */
function attachElement(e: StoredElement, p: PreparedElement): StoredElement {
  p.rules?.forEach((rule, i) => {
    if (rule !== undefined) e.attributes![i]!.$value = rule
  })
  if (p.set.length > 0) e.$setAttributes = Object.fromEntries(p.set)
  return e
}

/**
 * Validate a SanitizerConfig, canonicalize it with the given defaults
 * ("set a configuration": permissive for a Sanitizer and setHTMLUnsafe,
 * restrictive for setHTML's dictionary) and check it (TypeError).
 */
export function storeConfig(raw: unknown, permissiveDefaults: boolean): StoredConfig {
  const p = prepareConfig(raw)
  // Canonicalization maps every list one to one, so the extensions go back by index.
  const c: StoredConfig = configure(convertSanitizerConfig(p.config), permissiveDefaults)
  p.attributeRules?.forEach((rule, i) => {
    if (rule !== undefined) c.attributes![i]!.$value = rule
  })
  p.elements?.forEach((x, i) => attachElement(c.elements![i]!, x))
  if (p.onAttributes !== undefined) {
    // As the spec rejects `dataAttributes` without `attributes`.
    if (c.attributes !== undefined) throw new TypeError('Invalid SanitizerConfig: $onAttributes needs remove-list mode (no global attributes list)')
    c.$onAttributes = p.onAttributes
  }
  if (p.urls !== undefined) c.$urls = p.urls
  return c
}

// ---- Method arguments: validated like config entries, then canonicalized ----

export const storedElement = (v: unknown, where: string): StoredElement => {
  const p = prepareElement(v, where)
  return attachElement(canonicalElementWithAttributesOf(p.plain), p)
}
export const storedElementName = (v: unknown, where: string): CanonicalName => canonicalElementOf(prepareName(v, where))
export const storedAttribute = (v: unknown, where: string): StoredAttribute => {
  const p = prepareAttribute(v, where)
  const a: StoredAttribute = canonicalAttributeOf(p.plain)
  if (p.rule !== undefined) a.$value = p.rule
  return a
}
export const storedAttributeName = (v: unknown, where: string): CanonicalName => canonicalAttributeOf(prepareName(v, where))
export const storedPI = (v: unknown, where: string): CanonicalPI => canonicalPIOf(preparePI(v, where))

/** JSON with object keys sorted. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`
  if (typeof v === 'object' && v !== null) {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}`
  }
  return JSON.stringify(v) ?? 'undefined'
}

/** Whole-entry equality (lists in order, extension data included). */
export const sameEntry = (a: unknown, b: unknown): boolean => stable(a) === stable(b)

export const cloneConfig = (c: StoredConfig): StoredConfig => structuredClone(c)

/**
 * The `$onAttributes` part of "remove unsafe": in remove-list mode (no global
 * `attributes` list), set it to false, so "on*" attributes no list names are
 * dropped too (event handlers the built-in list doesn't know yet). True if
 * it changed. A config the spec layer made (no other `$` data) gets it this
 * way too (parserSanitizer).
 */
export function removeUnsafeOnAttributes(c: CanonicalConfig & { $onAttributes?: boolean }): boolean {
  if (c.attributes !== undefined || c.$onAttributes === false) return false
  c.$onAttributes = false
  return true
}

/**
 * "Remove unsafe" for a configuration with `$` data, in place: the spec's
 * algorithm, then the same for the extensions: `$onAttributes` set to false
 * in remove-list mode, 'javascript' dropped from
 * every URL policy's schemes (`$urls`, `url` rules, style rules' `urls`),
 * and the `$setAttributes` entries the spec's part would remove (event
 * handlers, javascript: URL values, href animations). True if anything
 * changed. Sanitizer.removeUnsafe() runs it on the configuration, sanitize()
 * on its copy, so a Sanitizer after removeUnsafe() gives sanitizeUnsafe()
 * the configuration sanitize() uses.
 */
export function removeUnsafeWithExtensions(c: StoredConfig): boolean {
  let changed = removeUnsafe(c)
  if (removeUnsafeOnAttributes(c)) changed = true
  if (c.$urls !== undefined) {
    const urls = safeUrls(c.$urls)
    if (urls !== c.$urls) {
      c.$urls = urls
      changed = true
    }
  }
  const fix = (a: StoredAttribute) => {
    if (a.$value === undefined) return
    const rule = safeRule(a.$value)
    if (rule !== a.$value) {
      a.$value = rule
      changed = true
    }
  }
  c.attributes?.forEach(fix)
  for (const e of c.elements ?? []) {
    e.attributes?.forEach(fix)
    if (e.$setAttributes === undefined) continue
    const all = Object.entries(e.$setAttributes)
    const kept = all.filter((s) => !unsafeSet(s))
    if (kept.length === all.length) continue
    changed = true
    if (kept.length > 0) e.$setAttributes = Object.fromEntries(kept)
    else delete e.$setAttributes
  }
  return changed
}

/** The extensions as the compiler reads them; null if there are none. */
export function extensionsOf(c: StoredConfig): PreparedExtensions | null {
  let any = c.$urls !== undefined
  const rules = (list: readonly StoredAttribute[] | undefined) => {
    const out = new Map<string, AttributeRule>()
    for (const a of list ?? []) if (a.$value !== undefined) out.set(nameKey(a.namespace, a.name), { name: a.name, namespace: a.namespace, rule: a.$value })
    return out
  }
  const attributes = rules(c.attributes)
  if (attributes.size > 0) any = true
  const elements = new Map<string, ElementExtensions>()
  for (const e of c.elements ?? []) {
    const x: ElementExtensions = { attributes: rules(e.attributes), set: e.$setAttributes === undefined ? [] : Object.entries(e.$setAttributes) }
    if (x.attributes.size > 0 || x.set.length > 0) {
      elements.set(nameKey(e.namespace, e.name), x)
      any = true
    }
  }
  return any ? { urls: c.$urls, attributes, elements } : null
}

// ---- get() ----

const sortNames = <T extends CanonicalName>(list: readonly T[]) => [...list].sort(compareNames)
const exportName = (n: CanonicalName) => ({ name: n.name, namespace: n.namespace })
function exportAttribute(a: StoredAttribute) {
  const out: StoredAttribute = exportName(a)
  if (a.$value !== undefined) out.$value = structuredClone(a.$value)
  return out
}
function exportElement(e: StoredElement) {
  const out: StoredElement = exportName(e)
  if (e.attributes !== undefined) out.attributes = sortNames(e.attributes).map(exportAttribute)
  if (e.removeAttributes !== undefined) out.removeAttributes = sortNames(e.removeAttributes).map(exportName)
  if (e.$setAttributes !== undefined) out.$setAttributes = { ...e.$setAttributes }
  return out
}
const exportPIs = (list: readonly CanonicalPI[]) =>
  [...list].sort((a, b) => (a.target < b.target ? -1 : a.target > b.target ? 1 : 0)).map((p) => ({ target: p.target }))

/**
 * get(): a fresh copy, lists sorted as the spec's get() sorts them, members
 * in WebIDL order (the dictionary's, lexicographic), the `$` data on its
 * entries and `$onAttributes`, `$urls` last.
 */
export function exportConfig(c: StoredConfig): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (c.attributes !== undefined) out.attributes = sortNames(c.attributes).map(exportAttribute)
  out.comments = c.comments
  if (c.dataAttributes !== undefined) out.dataAttributes = c.dataAttributes
  if (c.elements !== undefined) out.elements = sortNames(c.elements).map(exportElement)
  out.javascriptURLs = c.javascriptURLs
  if (c.processingInstructions !== undefined) out.processingInstructions = exportPIs(c.processingInstructions)
  if (c.removeAttributes !== undefined) out.removeAttributes = sortNames(c.removeAttributes).map(exportName)
  if (c.removeElements !== undefined) out.removeElements = sortNames(c.removeElements).map(exportName)
  if (c.removeProcessingInstructions !== undefined) out.removeProcessingInstructions = exportPIs(c.removeProcessingInstructions)
  if (c.replaceWithChildrenElements !== undefined) out.replaceWithChildrenElements = sortNames(c.replaceWithChildrenElements).map(exportName)
  if (c.$onAttributes !== undefined) out.$onAttributes = c.$onAttributes
  if (c.$urls !== undefined) out.$urls = structuredClone(c.$urls)
  return out
}
