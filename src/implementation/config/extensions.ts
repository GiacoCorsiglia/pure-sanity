// The `$` extensions' conversion and validation (docs/SPEC.md,
// "Extensions"): patterns, URL policies and host lists, `$value` rules,
// `$setAttributes` and `$safeOnAttributes`. Each returns the canonical
// form `get()` hands back (lowercased names and schemes, canonical hosts,
// omitted members left out), built with a fixed member order so two
// canonical forms are equal when their JSON is.

import { ADJ_FOREIGN_FIRST, ADJ_SVG_FIRST, ADJUSTED_ATTRS } from '../html/tree.ts'
import { EVENT_HANDLERS, NON_HANDLERS, NS_MATHML, NS_SVG, OTHER_ENGINE_HANDLERS } from './tables.ts'
import { dict, fail, flag, isObject, plainEntries, strings } from './webidl.ts'

// ---- Patterns ----

/** A pattern list: strings whose `\` escapes only `*` or `\`. */
export function patterns(v: unknown, where: string): string[] {
  const list = strings(v, where)
  for (const p of list) {
    for (let i = 0; i < p.length; i++) {
      if (p.charCodeAt(i) !== 0x5c) continue
      const c = p.charCodeAt(i + 1)
      if (c !== 0x2a && c !== 0x5c) fail(where, `${JSON.stringify(p)}: a "\\" must escape "*" or "\\"`)
      i++
    }
  }
  return list
}

// ---- URL policies ----

/** Canonical URL policy members, in this order. */
export interface UrlPolicyC {
  schemes?: Record<string, true | string[]>
  relative?: boolean
  schemeRelative?: boolean | string[]
}

/** Schemes whose URLs have no host, where a host list can't match. */
const HOSTLESS = new Set(['mailto', 'tel', 'sms', 'data', 'javascript', 'about', 'blob'])
const SCHEME = /^[a-z][a-z0-9+.-]*$/i

/** A UrlPolicy dictionary's members, read from `d` (a `url` rule shares its members). */
export function urlPolicyMembers(d: Record<string, unknown>, where: string): UrlPolicyC {
  const out: UrlPolicyC = {}
  const relative = d.relative
  const schemeRelative = d.schemeRelative
  const schemes = d.schemes
  if (schemes !== undefined) {
    const map: Record<string, true | string[]> = {}
    const seen = new Set<string>()
    const entries: [string, true | string[]][] = []
    for (const [key, value] of plainEntries(schemes, `${where}.schemes`)) {
      const w = `${where}.schemes[${JSON.stringify(key)}]`
      if (!SCHEME.test(key)) fail(w, 'not a scheme name (no ":")')
      const scheme = key.toLowerCase()
      if (seen.has(scheme)) fail(w, 'given twice (scheme keys are ASCII case-insensitive)')
      seen.add(scheme)
      if (value === true) entries.push([scheme, true])
      else if (value === false) continue
      else if (isObject(value)) {
        if (HOSTLESS.has(scheme)) fail(w, `${scheme}: URLs have no host, so a host list can't match`)
        entries.push([scheme, hostList(value, w)])
      } else fail(w, 'expected true, false or a host list')
    }
    for (const [k, v] of entries) Object.defineProperty(map, k, { value: v, enumerable: true, writable: true, configurable: true })
    out.schemes = map
  }
  if (relative !== undefined) out.relative = flag(relative, `${where}.relative`)
  if (schemeRelative !== undefined) {
    out.schemeRelative =
      typeof schemeRelative === 'boolean'
        ? schemeRelative
        : isObject(schemeRelative)
          ? hostList(schemeRelative, `${where}.schemeRelative`)
          : fail(`${where}.schemeRelative`, 'expected a boolean or a host list')
  }
  return out
}

/** A UrlPolicy dictionary (`null` is `{}`). */
export function urlPolicy(v: unknown, where: string): UrlPolicyC {
  return urlPolicyMembers(dict(v, where), where)
}

/** A host list: entries canonicalized with the URL parser (docs/SPEC.md, "Host lists"). */
export function hostList(v: unknown, where: string): string[] {
  return strings(v, where).map((e) => hostEntry(e, where))
}

function hostEntry(entry: string, where: string): string {
  const bad = (why: string): never => fail(where, `${JSON.stringify(entry)}: ${why}`)
  let rest = entry
  let wildcard = ''
  if (rest.startsWith('*.')) {
    wildcard = '*.'
    rest = rest.slice(2)
  }
  if (rest.includes('*')) bad('a "*" is only allowed as a leading "*."')
  if (/[/?#@\\]/.test(rest)) bad('only a host and a port (no scheme, path, query, fragment or credentials)')
  // The port: after the last ":" outside an IPv6 literal's brackets.
  let host = rest
  let port = ''
  const close = rest.lastIndexOf(']')
  const colon = rest.indexOf(':', close + 1)
  if (colon >= 0) {
    host = rest.slice(0, colon)
    port = rest.slice(colon + 1)
    if (!/^[0-9]+$/.test(port)) bad('the port must be ASCII digits')
    const n = Number(port)
    if (n > 65535) bad('the port is above 65535')
    port = `:${n}`
  }
  if (host === '') bad('no host')
  let url: URL
  try {
    url = new URL(`https://${host}/`)
  } catch {
    return bad('not a host the URL parser accepts')
  }
  if (url.hostname === '' || url.port !== '' || url.username !== '' || url.password !== '' || url.pathname !== '/') bad('not a host')
  return wildcard + url.hostname + port
}

// ---- $value rules ----

/** A canonical `$value` rule. */
export type ValueRuleC =
  | { type: 'exact' | 'tokens'; allow: string[] }
  | ({ type: 'url' } & UrlPolicyC)
  | { type: 'style'; properties: string[] | Record<string, string[]>; urls?: UrlPolicyC; important?: boolean }

const PROPERTY = /^-?[a-z][a-z0-9-]*$/

/** A `$value` rule on attribute `attrName` (null namespace for `style` rules). */
export function valueRule(v: unknown, attrName: string, attrNs: string | null, where: string): ValueRuleC {
  const d = dict(v, where)
  const type = d.type
  if (type === undefined) fail(where, 'type is required')
  switch (type) {
    case 'exact':
    case 'tokens': {
      if (d.allow === undefined) fail(where, 'allow is required')
      return { type: type as 'exact' | 'tokens', allow: patterns(d.allow, `${where}.allow`) }
    }
    case 'url':
      return { type: 'url', ...urlPolicyMembers(d, where) }
    case 'style': {
      if (attrName !== 'style' || attrNs !== null) fail(where, 'a style rule is only valid on the style attribute')
      const props = d.properties
      if (props === undefined) fail(where, 'properties is required')
      let properties: string[] | Record<string, string[]>
      if (isObject(props) && typeof (props as { [Symbol.iterator]?: unknown })[Symbol.iterator] === 'function')
        properties = strings(props, `${where}.properties`)
      else {
        const entries = plainEntries(props, `${where}.properties`).map(([k, x]): [string, string[]] => [
          k,
          patterns(x, `${where}.properties[${JSON.stringify(k)}]`),
        ])
        properties = {}
        for (const [k, x] of entries) Object.defineProperty(properties, k, { value: x, enumerable: true, writable: true, configurable: true })
      }
      for (const name of Array.isArray(properties) ? properties : Object.keys(properties)) {
        if (name.startsWith('--') ? name.length === 2 : !PROPERTY.test(name)) {
          fail(`${where}.properties`, `${JSON.stringify(name)} is not a lowercase property name or a custom property`)
        }
      }
      const out: ValueRuleC = { type: 'style', properties }
      if (d.urls !== undefined) out.urls = urlPolicy(d.urls, `${where}.urls`)
      if (d.important !== undefined) out.important = flag(d.important, `${where}.important`)
      return out
    }
  }
  // oxlint-disable-next-line typescript/no-base-to-string -- any value, only to name it in the error
  return fail(where, `unknown type ${JSON.stringify(typeof type === 'string' ? type : String(type))}`)
}

// ---- $setAttributes ----

const SET_NAME = /^[a-z_:][a-z0-9_:.-]*$/i
const SVG_ADJUST = new Map(ADJUSTED_ATTRS.slice(ADJ_SVG_FIRST, ADJ_FOREIGN_FIRST).map((a) => [a[0], a[1]]))

/** `$setAttributes` for an element in `ns`: [name, value] pairs, in order; names lowercased, then adjusted for SVG and MathML. */
export function setAttributes(v: unknown, ns: string | null, where: string): [string, string][] {
  const out: [string, string][] = []
  const seen = new Set<string>()
  for (const [key, value] of plainEntries(v, where)) {
    const w = `${where}[${JSON.stringify(key)}]`
    if (!SET_NAME.test(key)) fail(w, 'not an attribute name ([a-z_:][a-z0-9_:.-]*)')
    if (typeof value !== 'string') fail(w, 'expected a string')
    let name = key.toLowerCase()
    if (seen.has(name)) fail(w, 'given twice (names are ASCII case-insensitive)')
    seen.add(name)
    if (ns === NS_SVG) name = SVG_ADJUST.get(name) ?? name
    else if (ns === NS_MATHML && name === 'definitionurl') name = 'definitionURL'
    out.push([name, value])
  }
  return out
}

// ---- $safeOnAttributes ----

const KNOWN_HANDLERS = new Set([...EVENT_HANDLERS, ...OTHER_ENGINE_HANDLERS])

/** `$safeOnAttributes`: lowercased on* names that no engine is known to treat as event handlers. */
export function safeOnAttributes(v: unknown, where: string): string[] {
  return strings(v, where).map((s, i) => {
    const name = s.toLowerCase()
    const w = `${where}[${i}]`
    if (!SET_NAME.test(name) || !name.startsWith('on')) fail(w, `${JSON.stringify(s)} is not an attribute name starting with "on"`)
    if (KNOWN_HANDLERS.has(name) || name.startsWith('onwebkit') || name.startsWith('onmoz')) fail(w, `${JSON.stringify(s)} is an event handler`)
    return name
  })
}

/** Whether a null-namespace attribute named `name` is one the on* rule removes, given `$safeOnAttributes`. */
export function onRuleRemoves(name: string, safeOn: readonly string[]): boolean {
  if (name.length < 2 || (name.charCodeAt(0) | 0x20) !== 0x6f || (name.charCodeAt(1) | 0x20) !== 0x6e) return false
  const lower = name.toLowerCase()
  return !NON_HANDLERS.includes(lower) && !safeOn.includes(lower)
}
