// The `$` value checks (docs/SPEC.md, "Extensions"): patterns, URL
// policies (`$urls` and `url` rules), the URL-valued attributes and how
// their values are read (one URL, whitespace-normalized; a list; CSS), and
// `$value` rules, in the order "Order of the value checks" gives.

import { type CssRule, filterPresentation, filterStyle } from '../css/filter.ts'
import type { UrlPolicyC, ValueRuleC } from './extensions.ts'

// ---- URLs ----

/**
 * The scheme of a URL as the WHATWG URL parser finds it (docs/SPEC.md,
 * "Extensions", URLs): C0 controls and spaces stripped from both ends, tabs
 * and newlines removed, ASCII-lowercased; null when it has none.
 */
export function urlScheme(value: string): string | null {
  let s = 0
  let e = value.length
  while (s < e && value.charCodeAt(s) <= 0x20) s++
  while (e > s && value.charCodeAt(e - 1) <= 0x20) e--
  let scheme = ''
  for (let i = s; i < e; i++) {
    const c = value.charCodeAt(i)
    if (c === 0x09 || c === 0x0a || c === 0x0d) continue
    const lower = c | 0x20
    if (lower >= 0x61 && lower <= 0x7a) scheme += String.fromCharCode(lower)
    else if (scheme !== '' && ((c >= 0x30 && c <= 0x39) || c === 0x2b || c === 0x2d || c === 0x2e)) scheme += String.fromCharCode(c)
    else return c === 0x3a && scheme !== '' ? scheme : null
  }
  return null
}

/**
 * Whether the scheme of `s[from, to)`, as urlScheme finds it, is `name`
 * (lowercase), without building it. A raw range (../html/canon.ts) gives
 * the same answer as its decoding: a reference stands for "&", "<", ">",
 * U+00A0 or '"', none of which is stripped, removed, or part of a scheme or
 * ends one with ":".
 */
export function schemeIs(s: string, from: number, to: number, name: string): boolean {
  let a = from
  let e = to
  while (a < e && s.charCodeAt(a) <= 0x20) a++
  while (e > a && s.charCodeAt(e - 1) <= 0x20) e--
  let k = 0
  for (let i = a; i < e; i++) {
    const c = s.charCodeAt(i)
    if (c === 0x09 || c === 0x0a || c === 0x0d) continue
    const lower = c | 0x20
    if (lower >= 0x61 && lower <= 0x7a) {
      if (k >= name.length || name.charCodeAt(k) !== lower) return false
      k++
    } else if (k > 0 && ((c >= 0x30 && c <= 0x39) || c === 0x2b || c === 0x2d || c === 0x2e)) {
      if (k >= name.length || name.charCodeAt(k) !== c) return false
      k++
    } else return c === 0x3a && k === name.length && k > 0
  }
  return false
}

// ---- Patterns ----

/** A pattern matcher over `v[from, to)`: exact, or a glob whose unescaped `*` match any run (SPEC "Patterns"). Linear-ish: indexOf per piece. */
export type Matcher = (v: string, from?: number, to?: number) => boolean

export function pattern(p: string): Matcher {
  const pieces: string[] = []
  let cur = ''
  let star = false
  for (let i = 0; i < p.length; i++) {
    const c = p[i]!
    if (c === '\\') cur += p[++i]!
    else if (c === '*') {
      pieces.push(cur)
      cur = ''
      star = true
    } else cur += c
  }
  pieces.push(cur)
  if (!star) return (v, from = 0, to = v.length) => to - from === cur.length && v.startsWith(cur, from)
  const first = pieces[0]!
  const last = pieces[pieces.length - 1]!
  const middle = pieces.slice(1, -1)
  return (v, from = 0, to = v.length) => {
    if (to - from < first.length + last.length || !v.startsWith(first, from) || !v.startsWith(last, to - last.length)) return false
    let at = from + first.length
    const end = to - last.length
    for (let i = 0; i < middle.length; i++) {
      const m = middle[i]!
      const k = v.indexOf(m, at)
      if (k < 0 || k + m.length > end) return false
      at = k + m.length
    }
    return true
  }
}

export function patterns(list: readonly string[]): Matcher {
  const ms = list.map(pattern)
  return (v, from = 0, to = v.length) => {
    for (let i = 0; i < ms.length; i++) if (ms[i]!(v, from, to)) return true
    return false
  }
}

// ---- URL policies ----

const DEFAULT_PORT: Record<string, string> = { http: '80', https: '443', ws: '80', wss: '443', ftp: '21' }

function hostMatcher(entries: readonly string[]): (u: URL) => boolean {
  const parsed = entries.map((e) => {
    const sub = e.startsWith('*.')
    const rest = sub ? e.slice(2) : e
    const close = rest.lastIndexOf(']')
    const colon = rest.indexOf(':', close + 1)
    return { sub, host: colon < 0 ? rest : rest.slice(0, colon), port: colon < 0 ? null : rest.slice(colon + 1) }
  })
  return (u) => {
    const h = u.hostname
    if (h === '') return false
    const scheme = u.protocol.slice(0, -1)
    return parsed.some((e) => {
      if (e.sub ? !(h.length > e.host.length + 1 && h.endsWith(`.${e.host}`)) : h !== e.host) return false
      if (e.port === null) return u.port === ''
      return u.port === e.port || (u.port === '' && DEFAULT_PORT[scheme] === e.port)
    })
  }
}

const isSlash = (c: number): boolean => c === 0x2f || c === 0x5c

/** A URL policy as a predicate over one (normalized) URL. */
/**
 * A URL policy: a predicate over one normalized URL, and `inPlace`, the
 * same over `s[from, to)` with no unit <= U+0020 (so normalizing leaves it
 * as it is) or a raw range of one (../html/canon.ts, as schemeIs reads it):
 * 1 allowed, 0 not, -1 when only the string can tell (a host list).
 */
export type UrlCheck = ((url: string) => boolean) & { inPlace(s: string, from: number, to: number): number }

export function urlPolicy(p: UrlPolicyC): UrlCheck {
  const schemes = p.schemes
  const hosts = new Map<string, (u: URL) => boolean>()
  if (schemes !== undefined) for (const [k, v] of Object.entries(schemes)) if (v !== true) hosts.set(k, hostMatcher(v))
  const relative = p.relative ?? true
  const sr = p.schemeRelative ?? false
  const srHosts = Array.isArray(sr) ? hostMatcher(sr) : null
  const allowed = schemes === undefined ? [] : Object.keys(schemes).filter((k) => schemes[k] === true)
  const listed = schemes === undefined ? [] : Object.keys(schemes).filter((k) => schemes[k] !== true)
  const inPlace = (s: string, from: number, to: number): number => {
    if (from === to) return relative ? 1 : 0
    if (!hasScheme(s, from, to)) {
      if (isSlash(s.charCodeAt(from)) && isSlash(s.charCodeAt(from + 1))) return sr === true ? 1 : sr === false ? 0 : -1
      return relative ? 1 : 0
    }
    if (schemes === undefined) return schemeIs(s, from, to, 'javascript') ? 0 : 1
    for (let i = 0; i < allowed.length; i++) if (schemeIs(s, from, to, allowed[i]!)) return 1
    for (let i = 0; i < listed.length; i++) if (schemeIs(s, from, to, listed[i]!)) return -1
    return 0
  }
  const check = (url: string): boolean => {
    const scheme = urlScheme(url)
    if (scheme !== null) {
      if (schemes === undefined) return scheme !== 'javascript'
      const v = Object.prototype.hasOwnProperty.call(schemes, scheme) ? schemes[scheme] : undefined
      if (v === undefined) return false
      if (v === true) return true
      let u: URL
      try {
        u = new URL(url)
      } catch {
        return false
      }
      return hosts.get(scheme)!(u)
    }
    // No scheme: scheme-relative if it starts with two slashes (after the URL parser's stripping).
    const s = stripped(url)
    if (isSlash(s.charCodeAt(0)) && isSlash(s.charCodeAt(1))) {
      if (sr === true || sr === false) return sr
      let u: URL
      try {
        u = new URL(url, 'https://base.invalid/')
      } catch {
        return false
      }
      return srHosts!(u)
    }
    return relative
  }
  return Object.assign(check, { inPlace })
}

/** Whether `s[from, to)` (no unit <= U+0020) starts with a scheme and ":", as urlScheme reads it. */
function hasScheme(s: string, from: number, to: number): boolean {
  if (!isAsciiAlpha(s.charCodeAt(from))) return false
  for (let i = from + 1; i < to; i++) {
    const c = s.charCodeAt(i)
    if (c === 0x3a) return true
    if (!isAsciiAlpha(c) && !(c >= 0x30 && c <= 0x39) && c !== 0x2b && c !== 0x2d && c !== 0x2e) return false
  }
  return false
}
const isAsciiAlpha = (c: number): boolean => (c | 0x20) >= 0x61 && (c | 0x20) <= 0x7a

/** Leading and trailing C0 controls and spaces stripped, tabs and newlines removed (as the URL parser reads it). */
function stripped(v: string): string {
  let s = 0
  let e = v.length
  while (s < e && v.charCodeAt(s) <= 0x20) s++
  while (e > s && v.charCodeAt(e - 1) <= 0x20) e--
  return v.slice(s, e).replace(/[\t\n\r]/g, '')
}

/** A single URL's whitespace, normalized as SPEC "Whitespace in one URL" says. */
export function normalizeUrl(v: string): string {
  const s = stripped(v)
  return /[ \f]/.test(s) ? s.replace(/ /g, '%20').replace(/\f/g, '%0C') : s
}

// ---- Where URLs are ----

export const K_OTHER = 0
export const K_ONE = 1
export const K_SRCSET = 2
export const K_SPACED = 3
export const K_STYLE = 4
export const K_PRESENTATION = 5

const ONE = new Set([
  'href',
  'src',
  'action',
  'formaction',
  'cite',
  'poster',
  'background',
  'longdesc',
  'data',
  'codebase',
  'manifest',
  'dynsrc',
  'lowsrc',
  'classid',
  'icon',
])
const PRESENTATION = new Set(['fill', 'stroke', 'clip-path', 'mask', 'filter', 'marker-start', 'marker-mid', 'marker-end', 'cursor'])

/** How `$urls` reads a null-namespace attribute named `name` (or an XLink one, `xlink`). */
export function urlKind(name: string, xlink: boolean): number {
  if (xlink) return name === 'href' ? K_ONE : K_OTHER
  if (ONE.has(name)) return K_ONE
  if (name === 'srcset' || name === 'imagesrcset') return K_SRCSET
  if (name === 'ping' || name === 'archive' || name === 'itemtype') return K_SPACED
  if (name === 'style') return K_STYLE
  if (PRESENTATION.has(name)) return K_PRESENTATION
  return K_OTHER
}

const isWs = (c: number): boolean => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d

/** The URLs of a srcset value, as HTML's "parse a srcset attribute" extracts them. */
export function srcsetUrls(v: string): string[] {
  const out: string[] = []
  let p = 0
  const n = v.length
  for (;;) {
    while (p < n && (isWs(v.charCodeAt(p)) || v.charCodeAt(p) === 0x2c)) p++
    if (p >= n) return out
    const s = p
    while (p < n && !isWs(v.charCodeAt(p))) p++
    let url = v.slice(s, p)
    if (url.endsWith(',')) {
      url = url.replace(/,+$/, '')
    } else {
      // Skip the descriptors: up to a comma outside parentheses.
      let paren = false
      for (; p < n; p++) {
        const c = v.charCodeAt(p)
        if (paren) {
          if (c === 0x29) paren = false
        } else if (c === 0x28) paren = true
        else if (c === 0x2c) {
          p++
          break
        }
      }
    }
    out.push(url)
  }
}

/** An attribute value under URL policy `allows`, read as `kind` says: the value to keep, or null to remove it. */
export function underPolicy(kind: number, value: string, allows: (u: string) => boolean): string | null {
  switch (kind) {
    case K_SRCSET:
      return srcsetUrls(value).every(allows) ? value : null
    case K_SPACED:
      return value.split(/[\t\n\f\r ]+/).every((u) => u === '' || allows(u)) ? value : null
    case K_STYLE:
      return filterStyle(value, { properties: null, url: allows, important: true })
    case K_PRESENTATION:
      return filterPresentation(value, allows)
    default: {
      const u = normalizeUrl(value)
      return allows(u) ? u : null
    }
  }
}

// ---- $value rules ----

const DEFAULT_POLICY = urlPolicy({})

/**
 * A compiled `$value` rule: the value to keep, or null to remove the
 * attribute. `inPlace`, where a rule has one, reads a value in place,
 * `s[from, to)` (not a raw range): 1 kept as it is, 0 removed, -1 when
 * only the string can tell. `css`: the rule reads the value as CSS, so it
 * may be given preprocessed (CSS Syntax §3.3).
 */
export type ValueCheck = ((kind: number, value: string) => string | null) & { inPlace?: (s: string, from: number, to: number) => number; css?: true }

/** Compiles a `$value` rule; `urls` is the config's `$urls` (compiled), if any. */
export function valueCheck(r: ValueRuleC, urls: UrlCheck | null): ValueCheck {
  switch (r.type) {
    case 'exact': {
      const m = patterns(r.allow)
      return Object.assign((_k: number, v: string) => (m(v) ? v : null), { inPlace: (s: string, from: number, to: number) => (m(s, from, to) ? 1 : 0) })
    }
    case 'tokens': {
      const m = patterns(r.allow)
      return Object.assign((_k: number, v: string) => keptTokens(v, m), { inPlace: (s: string, from: number, to: number) => tokensInPlace(s, from, to, m) })
    }
    case 'url': {
      const allows = urlPolicy(r)
      // On the CSS attributes, applied as CSS; on the lists, per URL; else one URL.
      return (k, v) => underPolicy(k === K_OTHER ? K_ONE : k, v, allows)
    }
    case 'style': {
      const props = r.properties
      const rule: CssRule = {
        properties: Array.isArray(props) ? new Set(props) : new Map(Object.entries(props).map(([k, p]) => [k, patterns(p)])),
        url: r.urls !== undefined ? urlPolicy(r.urls) : (urls ?? DEFAULT_POLICY),
        important: r.important ?? true,
      }
      return Object.assign((_k: number, v: string) => filterStyle(v, rule), { css: true as const })
    }
  }
}

/** The tokens of `v` that `m` matches, joined by single spaces (`v` itself when that is all of it), or null for none. */
function keptTokens(v: string, m: Matcher): string | null {
  const n = v.length
  // `out`, once a token is dropped or the spacing differs: the kept tokens so far.
  let out: string | null = null
  let kept = 0
  let p = 0
  for (;;) {
    const ws = p
    while (p < n && isWs(v.charCodeAt(p))) p++
    if (p >= n) {
      if (out === null && ws < n) out = v.slice(0, ws) // trailing whitespace
      break
    }
    const s = p
    while (p < n && !isWs(v.charCodeAt(p))) p++
    const keep = m(v, s, p)
    // Up to here `v` is the kept tokens exactly when each separator is one space.
    if (out === null && (!keep || (s > 0 && (s - ws !== 1 || v.charCodeAt(ws) !== 0x20 || kept === 0)))) out = kept === 0 ? '' : v.slice(0, ws)
    if (!keep) continue
    if (out !== null) out += (out === '' ? '' : ' ') + v.slice(s, p)
    kept++
  }
  if (kept === 0) return null
  return out ?? v
}

/** keptTokens on `s[from, to)`, in place: 1 when it keeps the value as it is, 0 when it keeps none, -1 otherwise. */
function tokensInPlace(s: string, from: number, to: number, m: Matcher): number {
  let kept = 0
  let dropped = false
  let spaced = true
  for (let p = from; ;) {
    const ws = p
    while (p < to && isWs(s.charCodeAt(p))) p++
    if (p > ws && (ws === from || p === to || p - ws !== 1 || s.charCodeAt(ws) !== 0x20)) spaced = false
    if (p >= to) break
    const a = p
    while (p < to && !isWs(s.charCodeAt(p))) p++
    if (m(s, a, p)) kept++
    else dropped = true
  }
  return kept === 0 ? 0 : !dropped && spaced ? 1 : -1
}
