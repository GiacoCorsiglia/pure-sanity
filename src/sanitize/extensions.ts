// The `$` extensions of PureSanitizerConfig (docs/ARCHITECTURE.md, section 7):
// their types, validation, and the compiled forms the engine reads.
//
// A config goes through prepareConfig() once: unknown keys throw at every
// level, the `$` members are validated and taken out, and what is left is a
// plain WHATWG SanitizerConfig for the spec's conversion and validity checks
// (./config.ts). The extensions are compiled next to the spec tables
// (./compile.ts) and run while parsing, on the attributes they name only.
//
// Resolved where section 7 is silent (each the safe reading; listed there):
// - An attribute's `$value` lives on its one entry: the spec's validity rules
//   (no attribute both global and per element, no custom data attribute
//   listed with `dataAttributes: true`) apply unchanged, `$value` or not.
// - `$urls` also applies to attributes that have an `exact` or `tokens`
//   rule; only a `url` rule replaces it. URL syntax is by attribute name:
//   `srcset`/`imagesrcset` candidates and the URL lists `ping`/`archive`
//   are checked one URL at a time (any failure drops the attribute).
// - With a URL policy in force, SVG animations of `href` are removed even
//   when `javascriptURLs` allows them, and SVG/CSS presentation attributes
//   that hold `url()` (`fill`, `mask`, …) are checked like style values.
// - With `hosts`, an absolute URL must parse and have a listed host:
//   host-less URLs (`data:`, `mailto:`) and unparsable ones are dropped.
// - Schemes are ASCII-lowercased and host patterns canonicalized by the URL
//   parser; only entries that aren't a scheme or a host at all throw.
// - `'javascript'` in `schemes` is ignored by `sanitize()`, like
//   `javascriptURLs`; `sanitizeUnsafe()` honors it. Likewise `sanitize()`
//   drops the `$setAttributes` entries "remove unsafe" would remove (event
//   handlers, javascript: URL values, href animations); `sanitizeUnsafe()`
//   sets them. Validation itself is the same for both (safeExtensions()).

import { HTML_NS } from './constants.ts'

// ---- Public extension types ----

/**
 * Exact string, or a glob where `*` matches any run of characters
 * ('lang-*'). No RegExp: configs stay plain JSON, and matching stays linear.
 */
export type Pattern = string

export interface UrlPolicy {
  /** Allowed schemes, lowercase, no colon (e.g. ['https', 'mailto']). Unset: any but javascript:. */
  schemes?: string[]
  /** Scheme-less relative URLs ('/a', 'a', '#x', '?q'). Default true. */
  relative?: boolean
  /** '//host/…'. Default true. */
  protocolRelative?: boolean
  /**
   * Allowed hosts for absolute and protocol-relative URLs: exact, or
   * '*.example.com' (subdomains only). Unset: any host. Hosts are compared
   * after WHATWG URL parsing.
   */
  hosts?: string[]
}

export interface StylePolicy {
  /**
   * Allowed properties (parsed, escape-decoded, lowercase names), optionally
   * with allowed values: patterns matched against the canonical
   * re-serialized value.
   */
  properties: string[] | Record<string, Pattern[]>
  /** URL policy for url()/image-set()/… in values. Default: $urls. */
  urls?: UrlPolicy
  /** Keep `!important`. Default true. */
  important?: boolean
}

export type ValueRule =
  /** Keep the attribute only if its whole value matches one of `allow`. */
  | { type: 'exact'; allow: Pattern[] }
  /**
   * Space-separated token list (class, rel, …): drop tokens not matching
   * `allow`; drop the attribute if none are left.
   */
  | { type: 'tokens'; allow: Pattern[] }
  /**
   * The value is a URL under this policy (overrides $urls for this
   * attribute). Valid on any attribute, e.g. a custom `data-src`.
   */
  | ({ type: 'url' } & UrlPolicy)
  /**
   * `style` only (else TypeError): filter the value as CSS declarations
   * (src/css/). Output is re-serialized, never raw.
   */
  | ({ type: 'style' } & StylePolicy)

// ---- Patterns ----

/** A compiled list of patterns: exact strings in a Set, globs as their literal segments. */
export class PatternSet {
  private readonly exact = new Set<string>()
  private readonly globs: string[][] = []

  constructor(patterns: readonly string[]) {
    for (const p of patterns) {
      if (p.includes('*')) this.globs.push(p.split('*'))
      else this.exact.add(p)
    }
  }

  matches(s: string): boolean {
    if (this.exact.has(s)) return true
    for (const g of this.globs) if (globMatch(g, s)) return true
    return false
  }
}

/**
 * Glob match for a pattern split on `*` (at least two segments): the first
 * segment is a prefix, the last a suffix, the others found left to right.
 * Leftmost matching is exact for `*`-only globs, so no backtracking.
 */
function globMatch(segs: readonly string[], s: string): boolean {
  const first = segs[0]!
  const last = segs[segs.length - 1]!
  if (s.length < first.length + last.length || !s.startsWith(first) || !s.endsWith(last)) return false
  let pos = first.length
  const end = s.length - last.length
  for (let i = 1; i < segs.length - 1; i++) {
    const seg = segs[i]!
    const at = s.indexOf(seg, pos)
    if (at < 0 || at + seg.length > end) return false
    pos = at + seg.length
  }
  return true
}

// ---- URLs ----

/**
 * The scheme of a URL as the WHATWG basic URL parser finds it (leading C0
 * controls and spaces stripped, ASCII tabs and newlines ignored, ASCII alpha
 * then alphanumerics, "+", "-", "." up to ":"), lowercase; null if none.
 */
export function urlScheme(value: string): string | null {
  const n = value.length
  let i = 0
  while (i < n && value.charCodeAt(i) <= 0x20) i++
  const start = i
  let len = 0
  let tabs = false
  for (; i < n; i++) {
    const c = value.charCodeAt(i)
    if (c === 0x09 || c === 0x0a || c === 0x0d) {
      tabs = true
      continue
    }
    const l = c >= 0x41 && c <= 0x5a ? c | 0x20 : c
    if ((l >= 0x61 && l <= 0x7a) || (len > 0 && ((c >= 0x30 && c <= 0x39) || c === 0x2b || c === 0x2d || c === 0x2e))) {
      len++
      continue
    }
    if (c !== 0x3a || len === 0) return null
    const raw = value.slice(start, i)
    return (tabs ? raw.replace(/[\t\n\r]/g, '') : raw).toLowerCase()
  }
  return null
}

/** Base for resolving protocol-relative URLs (its host is never compared). */
const BASE = 'https://base.invalid/'

/** A compiled UrlPolicy. */
export class UrlChecker {
  private readonly schemes: Set<string> | null
  private readonly relative: boolean
  private readonly protocolRelative: boolean
  /** Exact hosts, and '.suffix' entries for '*.suffix'; null: any host. */
  private readonly hosts: Set<string> | null
  private readonly suffixes: string[]

  constructor(policy: UrlPolicy) {
    this.schemes = policy.schemes === undefined ? null : new Set(policy.schemes)
    this.relative = policy.relative ?? true
    this.protocolRelative = policy.protocolRelative ?? true
    this.hosts = policy.hosts === undefined ? null : new Set(policy.hosts.filter((h) => !h.startsWith('*.')))
    this.suffixes = (policy.hosts ?? []).filter((h) => h.startsWith('*.')).map((h) => h.slice(1))
  }

  /** Does one URL (an attribute value, or a URL from a list, srcset or CSS) pass? */
  allows(value: string): boolean {
    const scheme = urlScheme(value)
    if (scheme !== null) {
      if (this.schemes !== null ? !this.schemes.has(scheme) : scheme === 'javascript') return false
      return this.hosts === null || this.hostAllowed(value, undefined)
    }
    // Scheme-less: protocol-relative if it starts with two slashes of
    // either kind (as the URL parser reads it against a special base).
    let i = 0
    const n = value.length
    while (i < n && value.charCodeAt(i) <= 0x20) i++
    let slashes = 0
    for (; i < n && slashes < 2; i++) {
      const c = value.charCodeAt(i)
      if (c === 0x09 || c === 0x0a || c === 0x0d) continue
      if (c !== 0x2f && c !== 0x5c) break
      slashes++
    }
    if (slashes < 2) return this.relative
    return this.protocolRelative && (this.hosts === null || this.hostAllowed(value, BASE))
  }

  private hostAllowed(value: string, base: string | undefined): boolean {
    let host: string
    try {
      host = new URL(value, base).hostname
    } catch {
      return false
    }
    if (host === '') return false
    if (this.hosts!.has(host)) return true
    for (const s of this.suffixes) if (host.length > s.length && host.endsWith(s)) return true
    return false
  }
}

/** How an attribute's value holds URLs. */
export const UrlKind = {
  NONE: 0,
  /** One URL. */
  SINGLE: 1,
  /** URLs separated by ASCII whitespace (ping, archive). */
  LIST: 2,
  /** Image candidate strings (srcset, imagesrcset). */
  SRCSET: 3,
  /** A CSS value that may hold url() (SVG presentation attributes). */
  CSS_VALUE: 4,
  /** A style attribute (a declaration list). */
  STYLE: 5,
} as const

/** URL-valued attributes, by (namespace, name), on any element. */
export const URL_ATTRIBUTES: readonly (readonly [namespace: string | null, name: string, kind: number])[] = [
  ...['href', 'src', 'action', 'formaction', 'cite', 'poster', 'background', 'longdesc', 'data', 'codebase', 'manifest',
    'dynsrc', 'lowsrc', 'classid', 'icon'].map((n) => [null, n, UrlKind.SINGLE] as const),
  ['http://www.w3.org/1999/xlink', 'href', UrlKind.SINGLE],
  [null, 'ping', UrlKind.LIST],
  [null, 'archive', UrlKind.LIST],
  [null, 'srcset', UrlKind.SRCSET],
  [null, 'imagesrcset', UrlKind.SRCSET],
  ...['fill', 'stroke', 'clip-path', 'mask', 'filter', 'marker-start', 'marker-mid', 'marker-end', 'cursor'].map(
    (n) => [null, n, UrlKind.CSS_VALUE] as const,
  ),
  [null, 'style', UrlKind.STYLE],
]

const isSpace = (c: number) => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d

/** Every URL in a whitespace-separated list passes. */
export function urlListAllowed(url: UrlChecker, value: string): boolean {
  for (const part of value.split(/[\t\n\f\r ]+/)) if (part !== '' && !url.allows(part)) return false
  return true
}

/** Every image candidate's URL passes (HTML "parse a srcset attribute", URLs only). */
export function srcsetAllowed(url: UrlChecker, value: string): boolean {
  const n = value.length
  let i = 0
  for (;;) {
    while (i < n && (isSpace(value.charCodeAt(i)) || value.charCodeAt(i) === 0x2c)) i++
    if (i >= n) return true
    const start = i
    while (i < n && !isSpace(value.charCodeAt(i))) i++
    let end = i
    if (value.charCodeAt(end - 1) === 0x2c) {
      // Trailing commas end the candidate (no descriptors).
      while (end > start && value.charCodeAt(end - 1) === 0x2c) end--
    } else {
      // Descriptors: up to a comma outside parentheses.
      let parens = false
      for (; i < n; i++) {
        const c = value.charCodeAt(i)
        if (parens) {
          if (c === 0x29) parens = false
        } else if (c === 0x28) parens = true
        else if (c === 0x2c) {
          i++
          break
        }
      }
    }
    if (!url.allows(value.slice(start, end))) return false
  }
}

// ---- Validation: prepareConfig ----

/** What prepareConfig takes out of a config. */
export interface PreparedExtensions {
  urls: UrlPolicy | undefined
  /** Global `attributes` entries' value rules, by nameKey. */
  attributes: Map<string, AttributeRule>
  /** Per `elements` entry, by nameKey. */
  elements: Map<string, ElementExtensions>
}

export interface AttributeRule {
  name: string
  namespace: string | null
  rule: ValueRule
}

export interface ElementExtensions {
  /** Value rules of the element's `attributes` entries, by nameKey. */
  attributes: Map<string, AttributeRule>
  /** `$setAttributes`: [lowercase name, value]. */
  set: [string, string][]
}

/** Lookup key of a canonical (namespace, name). */
export const nameKey = (namespace: string | null, name: string): string => `${namespace === null ? '\u0000' : namespace + '\u0001'}${name}`

const TOP_KEYS = new Set(['attributes', 'comments', 'dataAttributes', 'elements', 'javascriptURLs', 'processingInstructions',
  'removeAttributes', 'removeElements', 'removeProcessingInstructions', 'replaceWithChildrenElements', '$urls'])
const NAME_KEYS = new Set(['name', 'namespace'])
const ELEMENT_KEYS = new Set(['name', 'namespace', 'attributes', 'removeAttributes', '$setAttributes'])
const ATTRIBUTE_KEYS = new Set(['name', 'namespace', '$value'])
const PI_KEYS = new Set(['target'])
const URL_POLICY_KEYS = new Set(['schemes', 'relative', 'protocolRelative', 'hosts'])
const RULE_KEYS: Record<string, Set<string>> = {
  exact: new Set(['type', 'allow']),
  tokens: new Set(['type', 'allow']),
  url: new Set(['type', ...URL_POLICY_KEYS]),
  style: new Set(['type', 'properties', 'urls', 'important']),
}

const isObject = (v: unknown): v is Record<string, unknown> => (typeof v === 'object' && v !== null) || typeof v === 'function'

function fail(where: string, message: string): never {
  throw new TypeError(`SanitizerConfig${where}: ${message}`)
}

function checkKeys(o: Record<string, unknown>, allowed: Set<string>, where: string): void {
  for (const k of Object.keys(o)) if (!allowed.has(k)) fail(where, `unknown key ${JSON.stringify(k)}`)
}

/** A WebIDL sequence (any iterable object), as an array. */
function sequence(v: unknown, where: string): unknown[] {
  if (!isObject(v) || typeof (v as { [Symbol.iterator]?: unknown })[Symbol.iterator] !== 'function') fail(where, 'not an iterable object')
  return Array.from(v as unknown as Iterable<unknown>)
}

/** A plain array of strings (extension values are JSON). */
function strings(v: unknown, where: string): string[] {
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) fail(where, 'expected an array of strings')
  return v as string[]
}

function boolean(v: unknown, where: string): boolean | undefined {
  if (v !== undefined && typeof v !== 'boolean') fail(where, 'expected a boolean')
  return v
}

function domString(v: unknown, where: string): string {
  if (typeof v === 'symbol') fail(where, 'cannot convert a Symbol to a string')
  return String(v)
}

/** A list entry's canonical (namespace, name) key, as the spec's conversion will read it. */
function entryKey(e: unknown, defaultNamespace: string | null, where: string): { key: string; name: string; namespace: string | null } {
  let name: string
  let namespace = defaultNamespace
  if (isObject(e)) {
    if (e.name === undefined) fail(where, 'required member name is undefined')
    name = domString(e.name, `${where}.name`)
    if (e.namespace !== undefined) namespace = e.namespace === null || e.namespace === '' ? null : domString(e.namespace, `${where}.namespace`)
  } else {
    if (e === null || e === undefined) fail(where, 'required member name is undefined')
    name = domString(e, where)
  }
  return { key: nameKey(namespace, name), name, namespace }
}

/** A name list entry without `$` members ({name, namespace} or a string). */
function plainName(e: unknown, keys: Set<string>, where: string): unknown {
  if (!isObject(e)) return e
  checkKeys(e, keys, where)
  const out: Record<string, unknown> = { name: e.name }
  if (e.namespace !== undefined) out.namespace = e.namespace
  return out
}

function urlPolicy(v: unknown, where: string, keys = URL_POLICY_KEYS): UrlPolicy {
  if (!isObject(v) || Array.isArray(v)) fail(where, 'expected an object')
  checkKeys(v, keys, where)
  const out: UrlPolicy = {}
  if (v.schemes !== undefined) {
    out.schemes = strings(v.schemes, `${where}.schemes`).map((raw) => {
      const s = raw.replace(/[A-Z]+/g, (u) => u.toLowerCase())
      if (!/^[a-z][a-z0-9+.-]*$/.test(s)) fail(`${where}.schemes`, `${JSON.stringify(raw)} is not a scheme (no ":")`)
      return s
    })
  }
  const relative = boolean(v.relative, `${where}.relative`)
  if (relative !== undefined) out.relative = relative
  const protocolRelative = boolean(v.protocolRelative, `${where}.protocolRelative`)
  if (protocolRelative !== undefined) out.protocolRelative = protocolRelative
  if (v.hosts !== undefined) out.hosts = strings(v.hosts, `${where}.hosts`).map((h) => checkHost(h, `${where}.hosts`))
  return out
}

/**
 * A host pattern ('*.' + host for subdomains), canonicalized the way the URL
 * parser canonicalizes the URLs it is compared with ('Example.COM' →
 * 'example.com', 'bücher.de' → 'xn--bcher-kva.de', '0x7f.1' → '127.0.0.1').
 * Throws only if it isn't a host: a scheme, port, path, credentials, or any
 * other '*'.
 */
function checkHost(h: string, where: string): string {
  const wildcard = h.startsWith('*.')
  const host = wildcard ? h.slice(2) : h
  let parsed = ''
  // ':' is only a host character inside an IPv6 literal.
  if (!/[/\\?#@*]/.test(host) && !/:/.test(host.replace(/^\[[^\]]*\]$/, ''))) {
    try {
      parsed = new URL(`https://${host}/`).hostname
    } catch {
      // Not a host.
    }
  }
  if (parsed === '') fail(where, `${JSON.stringify(h)} is not a host (no scheme, port or path)`)
  return (wildcard ? '*.' : '') + parsed
}

const STANDARD_PROPERTY = /^-?[a-z][a-z0-9-]*$/

function stylePolicy(v: Record<string, unknown>, where: string): StylePolicy {
  const props = v.properties
  let properties: string[] | Record<string, Pattern[]>
  if (Array.isArray(props)) properties = strings(props, `${where}.properties`)
  else if (isObject(props)) {
    const record: Record<string, Pattern[]> = {}
    for (const [k, list] of Object.entries(props)) record[k] = strings(list, `${where}.properties[${JSON.stringify(k)}]`)
    properties = record
  } else fail(where, 'properties: expected an array of names or an object of name -> patterns')
  for (const name of Array.isArray(properties) ? properties : Object.keys(properties)) {
    if (name.startsWith('--') ? name.length === 2 : !STANDARD_PROPERTY.test(name)) {
      fail(`${where}.properties`, `${JSON.stringify(name)} is not a lowercase property name or a custom property`)
    }
  }
  const out: StylePolicy = { properties }
  if (v.urls !== undefined) out.urls = urlPolicy(v.urls, `${where}.urls`)
  const important = boolean(v.important, `${where}.important`)
  if (important !== undefined) out.important = important
  return out
}

function valueRule(v: unknown, attribute: { name: string; namespace: string | null }, where: string): ValueRule {
  if (!isObject(v) || Array.isArray(v)) fail(where, 'expected an object')
  const type = v.type
  const keys = typeof type === 'string' && Object.hasOwn(RULE_KEYS, type) ? RULE_KEYS[type]! : undefined
  if (keys === undefined) fail(`${where}.type`, `expected 'exact', 'tokens', 'url' or 'style', got ${JSON.stringify(type)}`)
  checkKeys(v, keys, where)
  switch (type) {
    case 'exact':
    case 'tokens':
      if (v.allow === undefined) fail(where, 'required member allow is undefined')
      return { type: type as 'exact' | 'tokens', allow: strings(v.allow, `${where}.allow`) }
    case 'url':
      return { type: 'url', ...urlPolicy(v, where, RULE_KEYS.url) }
    default:
      if (attribute.name !== 'style' || attribute.namespace !== null) fail(where, `type 'style' is only valid on the style attribute`)
      return { type: 'style', ...stylePolicy(v, where) }
  }
}

/** `$setAttributes` names: what the tokenizer reads as one attribute name, in every context. */
const SET_ATTRIBUTE_NAME = /^[a-z_:][a-z0-9_:.-]*$/

function setAttributes(v: unknown, where: string): [string, string][] {
  if (!isObject(v) || Array.isArray(v)) fail(where, 'expected an object of name -> value')
  const out: [string, string][] = []
  for (const [raw, value] of Object.entries(v)) {
    const name = raw.replace(/[A-Z]+/g, (u) => u.toLowerCase())
    if (!SET_ATTRIBUTE_NAME.test(name)) fail(where, `${JSON.stringify(raw)} is not a supported attribute name`)
    if (out.some(([n]) => n === name)) fail(where, `${JSON.stringify(raw)} is set twice`)
    if (typeof value !== 'string') fail(`${where}[${JSON.stringify(raw)}]`, 'expected a string')
    out.push([name, value])
  }
  return out
}

/** A `$setAttributes` entry "remove unsafe" would remove: an event handler, a javascript: URL value, or an href animation. */
function unsafeSet([name, value]: [string, string]): boolean {
  return name.startsWith('on') || urlScheme(value) === 'javascript' || (name === 'attributename' && /^(?:[^:]*:)?href$/.test(value))
}

/** A URL policy without 'javascript' in `schemes` (the safe methods ignore it, like javascriptURLs). */
function safeUrls<T extends UrlPolicy>(p: T): T {
  return p.schemes?.includes('javascript') ? { ...p, schemes: p.schemes.filter((s) => s !== 'javascript') } : p
}

function safeRule(r: ValueRule): ValueRule {
  if (r.type === 'url') return safeUrls(r)
  if (r.type === 'style' && r.urls !== undefined) return { ...r, urls: safeUrls(r.urls) }
  return r
}

const safeRules = (m: Map<string, AttributeRule>) => new Map([...m].map(([k, a]) => [k, { ...a, rule: safeRule(a.rule) }]))

/**
 * The extensions as `sanitize()` uses them: no 'javascript' scheme in any
 * URL policy, and no `$setAttributes` entry that "remove unsafe" would
 * remove (dropped silently, like a listed `onclick`).
 */
export function safeExtensions(ext: PreparedExtensions): PreparedExtensions {
  const elements = new Map<string, ElementExtensions>()
  for (const [k, e] of ext.elements) elements.set(k, { attributes: safeRules(e.attributes), set: e.set.filter((s) => !unsafeSet(s)) })
  return { urls: ext.urls && safeUrls(ext.urls), attributes: safeRules(ext.attributes), elements }
}

/**
 * Validate a PureSanitizerConfig object and split it into a plain WHATWG
 * SanitizerConfig (for getSanitizerConfig) and its extensions. Throws a
 * TypeError on unknown keys at any level and on invalid extensions; the
 * spec's own checks run on the returned config.
 */
export function prepareConfig(raw: unknown): { config: Record<string, unknown>; ext: PreparedExtensions | null } {
  // WebIDL converts null to an empty dictionary.
  if (raw === null) raw = {}
  if (!isObject(raw) || Array.isArray(raw)) fail('', "expected an object or 'default'")
  checkKeys(raw, TOP_KEYS, '')
  const config: Record<string, unknown> = {}
  const ext: PreparedExtensions = { urls: undefined, attributes: new Map(), elements: new Map() }
  let any = false
  for (const k of ['comments', 'dataAttributes', 'javascriptURLs'] as const) if (raw[k] !== undefined) config[k] = raw[k]
  for (const k of ['removeElements', 'replaceWithChildrenElements'] as const) {
    if (raw[k] !== undefined) config[k] = sequence(raw[k], `.${k}`).map((e, i) => plainName(e, NAME_KEYS, `.${k}[${i}]`))
  }
  for (const k of ['processingInstructions', 'removeProcessingInstructions'] as const) {
    if (raw[k] !== undefined) {
      config[k] = sequence(raw[k], `.${k}`).map((e, i) => {
        if (isObject(e)) checkKeys(e, PI_KEYS, `.${k}[${i}]`)
        return e
      })
    }
  }
  if (raw.removeAttributes !== undefined) {
    config.removeAttributes = sequence(raw.removeAttributes, '.removeAttributes').map((e, i) => plainName(e, NAME_KEYS, `.removeAttributes[${i}]`))
  }
  if (raw.$urls !== undefined) {
    ext.urls = urlPolicy(raw.$urls, '.$urls')
    any = true
  }

  // Attribute allow lists: entries with their `$value`, for the duplicate rules below.
  interface AttrEntry {
    key: string
    name: string
    namespace: string | null
    plain: unknown
    rule: ValueRule | undefined
  }
  const attributeList = (v: unknown, where: string): AttrEntry[] =>
    sequence(v, where).map((e, i) => {
      const w = `${where}[${i}]`
      const plain = plainName(e, ATTRIBUTE_KEYS, w)
      const { key, name, namespace } = entryKey(e, null, w)
      const rule = isObject(e) && e.$value !== undefined ? valueRule(e.$value, { name, namespace }, `${w}.$value`) : undefined
      return { key, name, namespace, plain, rule }
    })
  const allowMode = raw.attributes !== undefined
  const global = allowMode ? attributeList(raw.attributes, '.attributes') : []
  if (allowMode) config.attributes = global.map((a) => a.plain)
  for (const a of global) {
    if (a.rule !== undefined) {
      ext.attributes.set(a.key, { name: a.name, namespace: a.namespace, rule: a.rule })
      any = true
    }
  }

  if (raw.elements !== undefined) {
    config.elements = sequence(raw.elements, '.elements').map((e, i) => {
      const w = `.elements[${i}]`
      if (!isObject(e)) return e
      checkKeys(e, ELEMENT_KEYS, w)
      const { key } = entryKey(e, HTML_NS, w)
      const out: Record<string, unknown> = { name: e.name }
      if (e.namespace !== undefined) out.namespace = e.namespace
      const el: ElementExtensions = { attributes: new Map(), set: [] }
      if (e.attributes !== undefined) {
        // Overlaps with the global list are the spec's validity rules to reject.
        out.attributes = attributeList(e.attributes, `${w}.attributes`).map((a) => {
          if (a.rule !== undefined) el.attributes.set(a.key, { name: a.name, namespace: a.namespace, rule: a.rule })
          return a.plain
        })
      }
      if (e.removeAttributes !== undefined) {
        out.removeAttributes = sequence(e.removeAttributes, `${w}.removeAttributes`).map((a, j) => plainName(a, NAME_KEYS, `${w}.removeAttributes[${j}]`))
      }
      if (e.$setAttributes !== undefined) el.set = setAttributes(e.$setAttributes, `${w}.$setAttributes`)
      if (el.attributes.size > 0 || el.set.length > 0) {
        // Duplicate entries are the spec's to reject; the last one's extensions would be moot.
        ext.elements.set(key, el)
        any = true
      }
      return out
    })
  }
  return { config, ext: any ? ext : null }
}
