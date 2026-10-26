// The `$` extensions of SanitizerConfig (docs/ARCHITECTURE.md, section 7):
// their validation and the compiled forms the engine reads (their types
// are the public ones, declared in ../../interfaces/public.ts).
//
// A config goes through prepareConfig() (a modifier argument through
// prepareElement() and friends): unknown keys are ignored at every level, as
// WebIDL ignores unknown dictionary members (`$`-prefixed ones included), the
// known `$` members are validated and taken out, and what is left is a plain
// WHATWG SanitizerConfig for the spec's conversion and validity checks
// (./config.ts). The extensions then go back on their canonical entries
// (./stored.ts), and are compiled next to the spec tables (./compile.ts) to
// run while parsing, on the attributes they name only.
//
// Resolved where section 7 is silent (each the safe reading; listed there):
// - An attribute's `$value` lives on its one entry: the spec's validity rules
//   (no attribute both global and per element, no custom data attribute
//   listed with `dataAttributes: true`) apply unchanged, `$value` or not.
// - `$urls` also applies to attributes that have an `exact` or `tokens`
//   rule; only a `url` rule replaces it. URL syntax is by attribute name:
//   `srcset`/`imagesrcset` candidates and the URL lists `ping`/`archive`/
//   `itemtype` are checked one URL at a time (any failure drops the
//   attribute). A single-URL value (and any `url` rule's) is first
//   whitespace-normalized as the URL parser reads it (normalizeUrlWhitespace),
//   checked in that form and written out in it.
// - With a URL policy in force, SVG animations of `href` are removed even
//   when `javascriptURLs` allows them, and SVG/CSS presentation attributes
//   that hold `url()` (`fill`, `mask`, …) are checked like style values.
// - `schemes` maps each allowed scheme to `true` (any URL with it) or a
//   host list (only URLs that parse and have a matching host; host-less
//   and unparsable ones are dropped). A host list on a scheme whose URLs
//   never have a host (`mailto`, `tel`, `sms`, `data`, `javascript`,
//   `about`, `blob`) throws rather than silently matching nothing (mailto
//   is reserved for recipient-domain matching). `schemeRelative` takes a
//   host list too, matched against the URL resolved with an https: base.
//   A host entry without a port matches only URLs whose port is empty after
//   URL parsing (none, or the scheme's default); one with a port matches
//   URLs whose port, or else their scheme's default port, is that port, so
//   'example.com:443' matches 'https://example.com/' and
//   'http://example.com:443/' (the entry keeps its port: the URL parser
//   would drop 443 as https's default).
// - Scheme keys are ASCII-lowercased (two keys equal after that throw) and
//   host patterns canonicalized by the URL parser; only keys and entries
//   that aren't a scheme or a host[:port] at all throw.
// - Extension values convert as WebIDL would convert their types: lists
//   (`allow`, host lists, property and pattern lists) from any iterable
//   object, dictionaries from any object (null: empty), with unknown
//   members ignored. Our own name -> value maps (`$setAttributes`,
//   `schemes`, `properties` as a map) are plain objects only. `properties`
//   is a list if iterable, else a map. Scalars stay strict: list items
//   and record values must be strings, flags booleans (no ToString or
//   ToBoolean, so 'false' is not silently true).
// - A `javascript` key in `schemes` is ignored by `sanitize()`, like
//   `javascriptURLs`; `sanitizeUnsafe()` honors it. Likewise `sanitize()`
//   drops the `$setAttributes` entries "remove unsafe" would remove (event
//   handlers, javascript: URL values, href animations); `sanitizeUnsafe()`
//   sets them. `Sanitizer.removeUnsafe()` removes both from the
//   configuration, as sanitize() does on its copy (removeUnsafeWithExtensions
//   in ./stored.ts).
// - `$safeOnAttributes` (names starting with "on" that are not event
//   handlers) is ASCII-lowercased, as parsed attribute names are; an entry
//   that isn't an attribute name starting with "on", or that names an event
//   handler some engine is known to have, throws. Its presence is the switch: with it, every other "on*" attribute
//   is dropped, listed or not, in either attribute mode (CompiledSanitizer).

import { dictionary, toSequence } from './config.ts'
import { EVENT_HANDLER_ATTRIBUTES, HTML_NS, OTHER_ENGINE_EVENT_HANDLERS } from './constants.ts'

// The public extension types are declared in ../../interfaces/public.ts (normative).
import type * as Api from '../../interfaces/public.ts'

type Pattern = Api.Pattern
// The validated forms: every list an array.
type StylePolicy = Api.WithArrays<Api.StylePolicy>
type UrlPolicy = Api.WithArrays<Api.UrlPolicy>
type ValueRule = Api.WithArrays<Api.ValueRule>

// ---- Patterns ----

/**
 * A pattern's literal segments, unescaped: one segment if it is exact, else
 * the parts between its unescaped `*`s. `\*` is a literal `*` and `\\` a
 * literal `\`; any other `\` (or a trailing one) throws a TypeError, so a
 * pattern's meaning is never ambiguous.
 */
export function patternSegments(p: string, where = 'Pattern'): string[] {
  if (!p.includes('\\')) return p.split('*')
  const segs: string[] = []
  let seg = ''
  for (let i = 0; i < p.length; i++) {
    const c = p[i]!
    if (c === '*') {
      segs.push(seg)
      seg = ''
    } else if (c === '\\') {
      const next = p[++i]
      if (next !== '*' && next !== '\\') {
        fail(where, `${JSON.stringify(p)}: a backslash must be followed by * or \\ (at index ${i - 1})`)
      }
      seg += next
    } else seg += c
  }
  segs.push(seg)
  return segs
}

/** A compiled list of patterns: exact strings in a Set, globs as their literal segments. */
export class PatternSet {
  private readonly exact = new Set<string>()
  private readonly globs: string[][] = []

  constructor(patterns: readonly string[]) {
    for (const p of patterns) {
      const segs = patternSegments(p)
      if (segs.length > 1) this.globs.push(segs)
      else this.exact.add(segs[0]!)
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
 * Leftmost matching is exact for `*`-only globs (segments are literal, an
 * escaped `*` included), so no backtracking.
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

/**
 * A single-URL attribute value's whitespace, normalized as the WHATWG URL
 * parser treats it: leading and trailing C0 controls and spaces stripped,
 * ASCII tabs and newlines removed, then each remaining space written `%20`
 * and form feed `%0C` (as the parser percent-encodes them in a path, query
 * or fragment). Existing `%` are left alone. The URL a browser resolves is
 * unchanged, and nothing is left for a script to split the value on.
 */
export function normalizeUrlWhitespace(value: string): string {
  let start = 0
  let end = value.length
  while (start < end && value.charCodeAt(start) <= 0x20) start++
  while (end > start && value.charCodeAt(end - 1) <= 0x20) end--
  const v = start === 0 && end === value.length ? value : value.slice(start, end)
  return URL_WHITESPACE.test(v) ? v.replace(URL_WHITESPACE_ALL, urlWhitespace) : v
}

const URL_WHITESPACE = /[\t\n\f\r ]/
const URL_WHITESPACE_ALL = /[\t\n\f\r ]/g
const urlWhitespace = (c: string): string => (c === ' ' ? '%20' : c === '\f' ? '%0C' : '')

/** Base for resolving scheme-relative URLs: https:, so its default port applies (its host is never compared). */
const BASE = 'https://base.invalid/'

/** The WHATWG URL standard's special schemes' default ports, by `URL.protocol`. */
const DEFAULT_PORTS: Record<string, string> = { 'http:': '80', 'https:': '443', 'ws:': '80', 'wss:': '443', 'ftp:': '21' }

/** A canonical host entry: '*.' for subdomains, a hostname, ':' and a port. */
const HOST_ENTRY = /^(\*\.)?(\[[^\]]*\]|[^:]*)(?::(\d+))?$/

/** A compiled host list. */
class HostMatcher {
  /** Exact hosts as `hostKey`s. */
  private readonly hosts = new Set<string>()
  /** '*.suffix' entries: ['.suffix', port or '']. */
  private readonly suffixes: [string, string][] = []

  constructor(entries: readonly string[]) {
    for (const h of entries) {
      const [, wildcard, host, port = ''] = HOST_ENTRY.exec(h)!
      if (wildcard !== undefined) this.suffixes.push(['.' + host!, port])
      else this.hosts.add(hostKey(host!, port))
    }
  }

  /** Does the URL (resolved against `base`) parse and have a matching host? */
  allows(value: string, base: string | undefined): boolean {
    let url: URL
    try {
      url = new URL(value, base)
    } catch {
      return false
    }
    const host = url.hostname
    if (host === '') return false
    // Portless entries match an empty port; entries with a port, the
    // explicit port or else the scheme's default.
    const port = url.port
    const effective = port !== '' ? port : DEFAULT_PORTS[url.protocol] ?? ''
    if ((port === '' && this.hosts.has(host)) || (effective !== '' && this.hosts.has(hostKey(host, effective)))) return true
    for (const [s, p] of this.suffixes) {
      if ((p === '' ? port === '' : p === effective) && host.length > s.length && host.endsWith(s)) return true
    }
    return false
  }
}

/** A compiled UrlPolicy. */
export class UrlChecker {
  /** Scheme -> null (any URL) or its host list; null: any scheme but javascript. */
  private readonly schemes: Map<string, HostMatcher | null> | null
  private readonly relative: boolean
  /** true: any host; false: none. */
  private readonly schemeRelative: boolean | HostMatcher

  constructor(policy: UrlPolicy) {
    const schemes = policy.schemes
    this.schemes = schemes === undefined
      ? null
      : new Map(
          Object.entries(schemes).flatMap(([k, v]) => (v === false ? [] : [[k, v === true ? null : new HostMatcher(v)] as const])),
        )
    this.relative = policy.relative ?? true
    const pr = policy.schemeRelative ?? false
    this.schemeRelative = typeof pr === 'boolean' ? pr : new HostMatcher(pr)
  }

  /** Does one URL (an attribute value, or a URL from a list, srcset or CSS) pass? */
  allows(value: string): boolean {
    const scheme = urlScheme(value)
    if (scheme !== null) {
      if (this.schemes === null) return scheme !== 'javascript'
      const hosts = this.schemes.get(scheme)
      return hosts === null || (hosts !== undefined && hosts.allows(value, undefined))
    }
    // Scheme-less: scheme-relative if it starts with two slashes of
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
    const pr = this.schemeRelative
    return typeof pr === 'boolean' ? pr : pr.allows(value, BASE)
  }
}

const hostKey = (host: string, port: string): string => (port === '' ? host : `${host} ${port}`)

/** How an attribute's value holds URLs. */
export const UrlKind = {
  NONE: 0,
  /** One URL. */
  SINGLE: 1,
  /** URLs separated by ASCII whitespace (ping, archive, itemtype). */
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
  [null, 'itemtype', UrlKind.LIST],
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

// ---- Compiler input, and validation ----

/** A config's extensions as the compiler reads them (extensionsOf in ./stored.ts). */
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

const RULE_TYPES: ReadonlySet<unknown> = new Set(['exact', 'tokens', 'url', 'style'])

const isObject = (v: unknown): v is Record<string, unknown> => (typeof v === 'object' && v !== null) || typeof v === 'function'
/** A plain object: a null or Object.prototype (any realm) prototype; not a class instance, array, Map or function. */
const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== 'object' || v === null) return false
  const proto = Object.getPrototypeOf(v) as object | null
  return proto === null || Object.getPrototypeOf(proto) === null
}
/** Our own name -> value fields: a plain object's own enumerable string keys (not WebIDL's any-object record). */
function plainRecord(v: unknown, where: string, expected: string): [string, unknown][] {
  if (!isPlainObject(v)) fail(where, `expected ${expected} (a plain object)`)
  if (Object.getOwnPropertySymbols(v).some((k) => Object.prototype.propertyIsEnumerable.call(v, k))) fail(where, 'symbol keys are not names')
  return Object.entries(v)
}
const isIterable = (v: unknown): boolean => isObject(v) && typeof (v as { [Symbol.iterator]?: unknown })[Symbol.iterator] === 'function'

function fail(where: string, message: string): never {
  throw new TypeError(`${where}: ${message}`)
}

/** A WebIDL sequence (any iterable object), as an array. */
function sequence(v: unknown, where: string): unknown[] {
  if (!isIterable(v)) fail(where, 'not an iterable object')
  return toSequence(v, where, (x) => x)
}

/** A list of strings: any iterable object (as a WebIDL sequence) of strings, as a new array. */
function strings(v: unknown, where: string): string[] {
  if (!isIterable(v)) fail(where, 'expected an iterable object of strings')
  return toSequence(v, where, (x) => {
    if (typeof x !== 'string') fail(where, 'expected an iterable object of strings')
    return x
  })
}

/**
 * A dictionary: any object (null: empty, as WebIDL converts it). Callers
 * read only its known members, so unknown ones are ignored (never copied).
 */
function dict(v: unknown, where: string): Record<string, unknown> {
  if (v !== null && !isObject(v)) fail(where, 'expected an object')
  return dictionary(v, where) as Record<string, unknown>
}

function boolean(v: unknown, where: string): boolean | undefined {
  if (v !== undefined && typeof v !== 'boolean') fail(where, 'expected a boolean')
  return v
}

/** A list of patterns: strings, each with valid escapes (see patternSegments). */
function patterns(v: unknown, where: string): string[] {
  const list = strings(v, where)
  for (const p of list) patternSegments(p, where)
  return list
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

/** A name list entry's spec part ({name, namespace} or a string); other members (`$value` included) are left behind. */
function plainName(e: unknown): unknown {
  if (!isObject(e)) return e
  const out: Record<string, unknown> = { name: e.name }
  if (e.namespace !== undefined) out.namespace = e.namespace
  return out
}

/** Schemes whose URLs never have a host: a host list on them throws (mailto is reserved for recipient-domain matching). */
const HOSTLESS_SCHEMES: ReadonlySet<string> = new Set(['mailto', 'tel', 'sms', 'data', 'javascript', 'about', 'blob'])

const hostList = (v: unknown, where: string): string[] => strings(v, where).map((h) => checkHost(h, where))

function urlPolicy(raw: unknown, where: string): UrlPolicy {
  const v = dict(raw, where)
  const out: UrlPolicy = {}
  if (v.schemes !== undefined) {
    const at = `${where}.schemes`
    const schemes: [string, true | string[]][] = []
    for (const [key, value] of plainRecord(v.schemes, at, 'an object of scheme -> boolean or hosts')) {
      const s = key.replace(/[A-Z]+/g, (u) => u.toLowerCase())
      if (!/^[a-z][a-z0-9+.-]*$/.test(s)) fail(at, `${JSON.stringify(key)} is not a scheme (no ":")`)
      if (schemes.some(([k]) => k === s)) fail(at, `${JSON.stringify(key)} is given twice`)
      const w = `${at}[${JSON.stringify(key)}]`
      if (value === false) continue // the same as leaving the key out
      if (value === true) schemes.push([s, true])
      else if (isIterable(value)) {
        if (HOSTLESS_SCHEMES.has(s)) fail(w, `${s}: URLs have no host, so a host list cannot match`)
        schemes.push([s, hostList(value, w)])
      } else fail(w, 'expected a boolean or an iterable object of hosts')
    }
    // fromEntries defines properties: any scheme name stays an own key.
    out.schemes = Object.fromEntries(schemes)
  }
  const relative = boolean(v.relative, `${where}.relative`)
  if (relative !== undefined) out.relative = relative
  const pr = v.schemeRelative
  if (typeof pr === 'boolean') out.schemeRelative = pr
  else if (isIterable(pr)) out.schemeRelative = hostList(pr, `${where}.schemeRelative`)
  else if (pr !== undefined) fail(`${where}.schemeRelative`, 'expected a boolean or an iterable object of hosts')
  return out
}

/**
 * A host pattern ('*.' + host for subdomains, optionally ':' + port),
 * canonicalized the way the URL parser canonicalizes the URLs it is
 * compared with ('Example.COM' → 'example.com', 'bücher.de' →
 * 'xn--bcher-kva.de', '0x7f.1' → '127.0.0.1', ':08080' → ':8080'). The port
 * is kept even when it is a scheme's default ('example.com:443'): the entry
 * then means that port, explicit or default (UrlChecker). Throws if it
 * isn't a host[:port]: a scheme, path, credentials, any other '*', or an
 * empty or out-of-range port.
 */
function checkHost(h: string, where: string): string {
  const wildcard = h.startsWith('*.')
  const rest = wildcard ? h.slice(2) : h
  // ':' is only a host character inside an IPv6 literal; after the host it
  // starts the port: one or more ASCII digits, at most 65535.
  const m = /^(\[[^\]]*\]|[^:]*)(?::([0-9]+))?$/.exec(rest)
  let parsed = ''
  let port = ''
  if (m !== null && !/[/\\?#@*]/.test(m[1]!)) {
    if (m[2] !== undefined) port = String(Number(m[2]))
    if (port === '' || Number(port) <= 65535) {
      try {
        parsed = new URL(`https://${m[1]}/`).hostname
      } catch {
        // Not a host.
      }
    }
  }
  if (parsed === '') fail(where, `${JSON.stringify(h)} is not a host[:port] (no scheme or path, port 0-65535)`)
  return (wildcard ? '*.' : '') + parsed + (port === '' ? '' : ':' + port)
}

const STANDARD_PROPERTY = /^-?[a-z][a-z0-9-]*$/

function stylePolicy(v: Record<string, unknown>, where: string): StylePolicy {
  const props = v.properties
  let properties: string[] | Record<string, Pattern[]>
  // (sequence<DOMString> or record<DOMString, sequence<Pattern>>): an iterable object is the list.
  if (isIterable(props)) properties = strings(props, `${where}.properties`)
  else {
    // fromEntries defines properties, so a '__proto__' key stays a key (and is rejected below).
    const entries = plainRecord(props, `${where}.properties`, 'an iterable object of names or an object of name -> patterns')
    properties = Object.fromEntries(entries.map(([k, x]) => [k, patterns(x, `${where}.properties[${JSON.stringify(k)}]`)]))
  }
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

function valueRule(raw: unknown, attribute: { name: string; namespace: string | null }, where: string): ValueRule {
  if (raw !== null && !isObject(raw)) fail(where, 'expected an object')
  const v = dictionary(raw, where) as Record<string, unknown>
  // `type` is a required member: missing or not one of the four, it throws. Each
  // type reads only its own members; any other member (another type's
  // included) is ignored.
  const type = v.type
  if (!RULE_TYPES.has(type)) fail(`${where}.type`, `expected 'exact', 'tokens', 'url' or 'style', got ${JSON.stringify(type)}`)
  switch (type) {
    case 'exact':
    case 'tokens':
      if (v.allow === undefined) fail(where, 'required member allow is undefined')
      return { type: type as 'exact' | 'tokens', allow: patterns(v.allow, `${where}.allow`) }
    case 'url':
      return { type: 'url', ...urlPolicy(v, where) }
    default:
      if (attribute.name !== 'style' || attribute.namespace !== null) fail(where, `type 'style' is only valid on the style attribute`)
      return { type: 'style', ...stylePolicy(v, where) }
  }
}

/** `$setAttributes` names: what the tokenizer reads as one attribute name, in every context. */
const SET_ATTRIBUTE_NAME = /^[a-z_:][a-z0-9_:.-]*$/

function setAttributes(v: unknown, where: string): [string, string][] {
  const out: [string, string][] = []
  for (const [raw, value] of plainRecord(v, where, 'an object of name -> value')) {
    const name = raw.replace(/[A-Z]+/g, (u) => u.toLowerCase())
    if (!SET_ATTRIBUTE_NAME.test(name)) fail(where, `${JSON.stringify(raw)} is not a supported attribute name`)
    if (out.some(([n]) => n === name)) fail(where, `${JSON.stringify(raw)} is set twice`)
    if (typeof value !== 'string') fail(`${where}[${JSON.stringify(raw)}]`, 'expected a string')
    out.push([name, value])
  }
  return out
}

/**
 * `$safeOnAttributes`: strings, ASCII-lowercased, each an attribute name
 * (as `$setAttributes` names) starting with "on", and none an event handler
 * we know of in any engine. The escape hatch is for names that are not
 * handlers, such as `onboarding`; it can't catch a handler no list knows.
 */
function safeOnAttributes(v: unknown, where: string): string[] {
  return strings(v, where).map((raw) => {
    const name = raw.replace(/[A-Z]+/g, (u) => u.toLowerCase())
    if (!name.startsWith('on')) fail(where, `${JSON.stringify(raw)} does not start with "on"`)
    if (!SET_ATTRIBUTE_NAME.test(name)) fail(where, `${JSON.stringify(raw)} is not a supported attribute name`)
    if (EVENT_HANDLER_ATTRIBUTES.includes(name) || OTHER_ENGINE_EVENT_HANDLERS.includes(name) || /^on(?:webkit|moz)/.test(name)) {
      fail(where, `${JSON.stringify(raw)} is an event handler`)
    }
    return name
  })
}

/**
 * A `$setAttributes` entry "remove unsafe" would remove: an event handler
 * (a name starting with "on" not in `safeOn`, the names kept by the on*
 * rule), a javascript: URL value, or an href animation.
 */
export function unsafeSet([name, value]: [string, string], safeOn: readonly string[]): boolean {
  return (name.startsWith('on') && !safeOn.includes(name)) || urlScheme(value) === 'javascript' || (name === 'attributename' && /^(?:[^:]*:)?href$/.test(value))
}

/** A URL policy without the `javascript` scheme key (the safe methods ignore it, like javascriptURLs); the same object if it has none. */
export function safeUrls<T extends UrlPolicy>(p: T): T {
  if (p.schemes === undefined || !Object.hasOwn(p.schemes, 'javascript')) return p
  const { javascript: _, ...schemes } = p.schemes
  return { ...p, schemes }
}

/** A value rule without the 'javascript' scheme; the same object if it has none. */
export function safeRule(r: ValueRule): ValueRule {
  if (r.type === 'url') return safeUrls(r)
  if (r.type === 'style' && r.urls !== undefined) {
    const urls = safeUrls(r.urls)
    return urls === r.urls ? r : { ...r, urls }
  }
  return r
}

/** A validated attribute allow-list entry: the spec part, and its `$value`. */
export interface PreparedAttribute {
  /** A string or {name, namespace?}, for the spec's conversion. */
  plain: unknown
  rule: ValueRule | undefined
}

/** A validated `elements` entry: the spec part, its attributes' `$value`s (by index) and `$setAttributes`. */
export interface PreparedElement {
  plain: unknown
  /** Aligned with the entry's `attributes` list; undefined: no list. */
  rules: (ValueRule | undefined)[] | undefined
  /** `$setAttributes`: [lowercase name, value]. */
  set: [string, string][]
}

/** A name list entry (removeElements, removeAttributes, …): `$` members are not read there (ignored). */
export function prepareName(e: unknown): unknown {
  return plainName(e)
}

/** A processing instruction entry, as is: the spec's conversion reads `target` alone. */
export function preparePI(e: unknown): unknown {
  return e
}

/** An attribute allow-list entry, with its optional `$value`. */
export function prepareAttribute(e: unknown, where: string): PreparedAttribute {
  const plain = plainName(e)
  const { name, namespace } = entryKey(e, null, where)
  const rule = isObject(e) && e.$value !== undefined ? valueRule(e.$value, { name, namespace }, `${where}.$value`) : undefined
  return { plain, rule }
}

/** An `elements` entry, with its attributes' `$value`s and `$setAttributes`. */
export function prepareElement(e: unknown, where: string): PreparedElement {
  if (!isObject(e)) return { plain: e, rules: undefined, set: [] }
  entryKey(e, HTML_NS, where)
  const plain: Record<string, unknown> = { name: e.name }
  if (e.namespace !== undefined) plain.namespace = e.namespace
  let rules: (ValueRule | undefined)[] | undefined
  if (e.attributes !== undefined) {
    const list = sequence(e.attributes, `${where}.attributes`).map((a, i) => prepareAttribute(a, `${where}.attributes[${i}]`))
    plain.attributes = list.map((a) => a.plain)
    rules = list.map((a) => a.rule)
  }
  if (e.removeAttributes !== undefined) {
    plain.removeAttributes = sequence(e.removeAttributes, `${where}.removeAttributes`).map((a) => prepareName(a))
  }
  const set = e.$setAttributes !== undefined ? setAttributes(e.$setAttributes, `${where}.$setAttributes`) : []
  return { plain, rules, set }
}

/** What prepareConfig returns: the spec config, and the extensions by list index. */
export interface PreparedConfig {
  /** A plain WHATWG SanitizerConfig (for convertSanitizerConfig). */
  config: Record<string, unknown>
  urls: UrlPolicy | undefined
  safeOnAttributes: string[] | undefined
  /** Aligned with config.attributes; undefined: no list. */
  attributeRules: (ValueRule | undefined)[] | undefined
  /** Aligned with config.elements; undefined: no list. */
  elements: PreparedElement[] | undefined
}

/**
 * Validate a SanitizerConfig object and split it into a plain WHATWG
 * SanitizerConfig and its extensions (by list index, so they can be put
 * back on the canonical entries). Unknown keys are ignored at every level
 * (WebIDL dictionary semantics) and never reach the result; invalid values
 * of known members throw a TypeError. The spec's own checks run on the
 * returned config.
 */
export function prepareConfig(raw: unknown): PreparedConfig {
  // WebIDL converts null to an empty dictionary.
  if (raw === null) raw = {}
  const root = 'SanitizerConfig'
  if (!isObject(raw)) fail(root, 'expected an object')
  const config: Record<string, unknown> = {}
  for (const k of ['comments', 'dataAttributes', 'javascriptURLs'] as const) if (raw[k] !== undefined) config[k] = raw[k]
  for (const k of ['removeElements', 'replaceWithChildrenElements', 'removeAttributes'] as const) {
    if (raw[k] !== undefined) config[k] = sequence(raw[k], `${root}.${k}`).map((e) => prepareName(e))
  }
  for (const k of ['processingInstructions', 'removeProcessingInstructions'] as const) {
    if (raw[k] !== undefined) config[k] = sequence(raw[k], `${root}.${k}`).map((e) => preparePI(e))
  }
  // `$` members in WebIDL's (lexicographic) order.
  const safeOn = raw.$safeOnAttributes !== undefined ? safeOnAttributes(raw.$safeOnAttributes, `${root}.$safeOnAttributes`) : undefined
  const urls = raw.$urls !== undefined ? urlPolicy(raw.$urls, `${root}.$urls`) : undefined
  let attributeRules: (ValueRule | undefined)[] | undefined
  if (raw.attributes !== undefined) {
    const list = sequence(raw.attributes, `${root}.attributes`).map((a, i) => prepareAttribute(a, `${root}.attributes[${i}]`))
    config.attributes = list.map((a) => a.plain)
    attributeRules = list.map((a) => a.rule)
  }
  let elements: PreparedElement[] | undefined
  if (raw.elements !== undefined) {
    elements = sequence(raw.elements, `${root}.elements`).map((e, i) => prepareElement(e, `${root}.elements[${i}]`))
    config.elements = elements.map((e) => e.plain)
  }
  return { config, urls, safeOnAttributes: safeOn, attributeRules, elements }
}
