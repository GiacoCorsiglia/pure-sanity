// Declaration-list filtering for style attributes: parse (css-syntax-3
// "parse a list of declarations"), keep the declarations a policy allows,
// and re-serialize them canonically (serialize.ts). Output never contains
// source text, only what was parsed, so a CSS parser differential between
// us and the browser can't smuggle anything through: what we vetted is
// what the browser reads back.
//
// Internal: the public option names are StylePolicy and UrlPolicy
// (src/implementation/sanitize/extensions.ts), which compile into this policy (globs as
// value predicates, the URL policy as `urlCheck`).

import { CssParser, ItemKind, ITEM_STRIDE, TF_CLOSES, TF_VALUE_IN_BUF } from './parser.ts'
import { CssWriter } from './serialize.ts'
import { CssTokenKind as K } from './tokenizer.ts'

export interface CssPolicy {
  /**
   * Allowed property names. Standard names match ASCII case-insensitively
   * (and are written lowercase); custom properties (`--x`) match exactly.
   * Matched on the parsed name: escapes decoded, comments gone.
   */
  properties: Iterable<string>
  /**
   * Also allow every property not listed (standard names written
   * lowercase, and only of the form `-?[a-z][a-z0-9-]*`), still minus the
   * dangerous ones. Default false.
   */
  anyProperty?: boolean
  /**
   * Per-property value checks (keys as in `properties`): the declaration
   * is kept only if one of the regexes matches (or the predicate accepts)
   * its canonical serialized value (without `!important`). Properties not
   * listed take any value.
   */
  values?: Record<string, readonly RegExp[] | ((value: string) => boolean)>
  /** Keep `!important` (default true); when false it is dropped, not the declaration. */
  allowImportant?: boolean
  /**
   * Schemes allowed in URLs (lowercase, without ":"); default http, https.
   * Applies to every <url-token>, and every string inside `url()`, `src()`,
   * `image()`, `image-set()` (and vendor-prefixed forms) at any depth.
   */
  urlSchemes?: readonly string[]
  /** Allow scheme-less URLs (default true). */
  allowRelativeUrls?: boolean
  /** Allow `//host/...` (default true, as relative URLs; sanitize-html's allowSchemeRelative). */
  allowSchemeRelativeUrls?: boolean
  /**
   * Replaces the three options above: each URL (decoded, as the browser's
   * URL parser gets it) is materialized and kept only if this accepts it.
   */
  urlCheck?: (url: string) => boolean
}

/**
 * Properties dropped whatever the policy says: legacy ways to run script or
 * bind behavior from CSS (IE behaviors, XBL bindings, Opera links).
 */
const DANGEROUS_PROPERTIES = ['behavior', '-ms-behavior', '-moz-binding', '-webkit-binding', '-o-link', '-o-link-source']

// Function name classes (lowercase, vendor prefix stripped).
const FN_OTHER = 0
/** Takes URLs as strings: strings inside are checked. */
const FN_URL = 1
/** Pulls in or computes a value from outside the declaration: not allowed inside FN_URL functions. */
const FN_SUBSTITUTION = 2
/**
 * Drops the declaration wherever it appears: legacy script execution (IE
 * `expression()`), and `attr()`, which reads an attribute at render time.
 * CSS Values 5 forbids attr() from producing URLs (attr-tainting), but
 * Chromium 141 doesn't enforce that on shorthands: `border-image: attr(data-img
 * type(*))` with `data-img="url(https://evil.test/x)"` fetches the URL
 * (docs/FINDINGS.md, "`attr()` defeats URL policies in Chromium").
 */
const FN_DANGEROUS = 3
const FUNCTION_CLASSES: [string, number][] = [
  ['url', FN_URL],
  ['src', FN_URL],
  ['image', FN_URL],
  ['image-set', FN_URL],
  ['var', FN_SUBSTITUTION],
  ['env', FN_SUBSTITUTION],
  ['inherit', FN_SUBSTITUTION],
  // Compute a value from parts: `string()` can concatenate pieces that each
  // pass as relative URLs into a scheme-relative one.
  ['string', FN_SUBSTITUTION],
  ['if', FN_SUBSTITUTION],
  ['ident', FN_SUBSTITUTION],
  ['random-item', FN_SUBSTITUTION],
  ['attr', FN_DANGEROUS],
  ['expression', FN_DANGEROUS],
]

/** A small string set matched against tape values without materializing them. */
class NameSet {
  readonly names: string[] = ['']
  readonly data: number[] = [0]
  private slots = new Int32Array(16)
  private mask = 15

  add(name: string, data: number): number {
    const found = this.findString(name)
    if (found) return found
    const id = this.names.length
    this.names.push(name)
    this.data.push(data)
    if (id * 2 > this.mask) {
      const size = 1 << Math.ceil(Math.log2(this.names.length * 4))
      this.slots = new Int32Array(size)
      this.mask = size - 1
      for (let j = 1; j < this.names.length; j++) this.place(j)
    } else this.place(id)
    return id
  }

  private place(id: number): void {
    const name = this.names[id]!
    let h = 0x811c9dc5
    for (let i = 0; i < name.length; i++) h = Math.imul(h ^ name.charCodeAt(i), 0x01000193)
    let s = h & this.mask
    while (this.slots[s] !== 0) s = (s + 1) & this.mask
    this.slots[s] = id
  }

  findString(name: string): number {
    let h = 0x811c9dc5
    for (let i = 0; i < name.length; i++) h = Math.imul(h ^ name.charCodeAt(i), 0x01000193)
    for (let s = h & this.mask; ; s = (s + 1) & this.mask) {
      const id = this.slots[s]!
      if (id === 0 || this.names[id] === name) return id
    }
  }

  /**
   * The id of token i's value, ASCII-lowercased when `fold`, skipping its
   * first `skip` units; 0 if absent.
   */
  find(p: CssParser, i: number, fold: boolean, skip = 0): number {
    const inBuf = (p.flags[i]! & TF_VALUE_IN_BUF) !== 0
    const buf = p.tok.buf
    const s = p.input
    const start = p.vStart[i]! + skip
    const end = p.vEnd[i]!
    let h = 0x811c9dc5
    for (let q = start; q < end; q++) {
      let c = inBuf ? buf[q]! : s.charCodeAt(q)
      if (fold && c >= 0x41 && c <= 0x5a) c |= 0x20
      h = Math.imul(h ^ c, 0x01000193)
    }
    for (let slot = h & this.mask; ; slot = (slot + 1) & this.mask) {
      const id = this.slots[slot]!
      if (id === 0) return 0
      const name = this.names[id]!
      if (name.length !== end - start) continue
      let q = start
      for (; q < end; q++) {
        let c = inBuf ? buf[q]! : s.charCodeAt(q)
        if (fold && c >= 0x41 && c <= 0x5a) c |= 0x20
        if (c !== name.charCodeAt(q - start)) break
      }
      if (q === end) return id
    }
  }
}

/** Names an unlisted standard property may have (CompiledCssPolicy.anyProperty). */
const PROPERTY_NAME = /^-?[a-z][a-z0-9-]*$/

const FUNCTIONS = new NameSet()
for (const [name, cls] of FUNCTION_CLASSES) FUNCTIONS.add(name, cls)

// Property data bits.
const P_ALLOWED = 1
const P_DANGEROUS = 2

export class CompiledCssPolicy {
  readonly properties = new NameSet()
  readonly anyProperty: boolean
  /** By property id: the value check, or undefined. */
  readonly values: (((value: string) => boolean) | undefined)[] = [undefined]
  readonly allowImportant: boolean
  /** Lowercase schemes. */
  readonly schemes: NameSet = new NameSet()
  readonly allowRelative: boolean
  readonly allowSchemeRelative: boolean
  readonly urlCheck: ((url: string) => boolean) | undefined

  constructor(policy: CssPolicy) {
    for (const name of DANGEROUS_PROPERTIES) this.properties.add(name, P_DANGEROUS)
    for (const raw of policy.properties) {
      const name = raw.startsWith('--') ? raw : raw.toLowerCase()
      const id = this.properties.add(name, P_ALLOWED)
      this.properties.data[id]! |= P_ALLOWED
    }
    for (let id = 1; id < this.properties.names.length; id++) {
      const name = this.properties.names[id]!
      const v = policy.values && Object.entries(policy.values).find(([k]) => (k.startsWith('--') ? k : k.toLowerCase()) === name)
      const check = v?.[1]
      this.values[id] = check === undefined || typeof check === 'function' ? check : (value) => check.some((r) => matches(r, value))
    }
    this.anyProperty = policy.anyProperty ?? false
    this.allowImportant = policy.allowImportant ?? true
    for (const s of policy.urlSchemes ?? ['http', 'https']) this.schemes.add(s.toLowerCase(), 1)
    this.allowRelative = policy.allowRelativeUrls ?? true
    this.allowSchemeRelative = policy.allowSchemeRelativeUrls ?? true
    this.urlCheck = policy.urlCheck
  }
}

export function compileCssPolicy(policy: CssPolicy): CompiledCssPolicy {
  return new CompiledCssPolicy(policy)
}

/** Parser buffers above this are released after a call (docs/FINDINGS.md, "The memory budget"). */
const RETAIN_BYTES = 4 << 20

export class CssFilter {
  readonly parser = new CssParser()
  readonly writer = new CssWriter()
  /** Declarations written by the last call. */
  kept = 0
  private stack = new Int32Array(16)

  /**
   * Filters the declaration list in input [start, end) (a style
   * attribute's decoded value) and returns the kept declarations,
   * canonically serialized as `name: value[ !important];`, joined by
   * spaces ('' if none).
   */
  filter(input: string, policy: CompiledCssPolicy, start = 0, end = input.length): string {
    const p = this.parser
    const w = this.writer
    const count = p.parseDeclarationList(input, start, end)
    w.reset()
    this.kept = 0
    for (let it = 0; it < count; it++) {
      const o = it * ITEM_STRIDE
      if (p.items[o] !== ItemKind.DECLARATION) continue
      const name = p.items[o + 1]!
      const vs = p.items[o + 2]!
      const ve = p.items[o + 3]!
      const custom = p.isCustomName(name)
      // "--" itself is reserved (css-variables), not a custom property.
      if (custom && p.vEnd[name]! - p.vStart[name]! === 2) continue
      const id = policy.properties.find(p, name, !custom)
      // Unlisted standard names (anyProperty): materialized, as they are written.
      let other: string | undefined
      if (id === 0 && policy.anyProperty) {
        if (!custom) {
          other = p.value(name).replace(/[A-Z]+/g, (u) => u.toLowerCase())
          if (!PROPERTY_NAME.test(other)) continue
        }
      } else if (id === 0 || policy.properties.data[id] !== P_ALLOWED) continue
      if (!this.valueAllowed(policy, vs, ve, custom)) continue
      const mark = w.len
      if (mark > 0) w.unit(0x20)
      if (custom) w.identifier(p, name)
      else w.ascii(other ?? policy.properties.names[id]!)
      w.ascii(': ')
      const valueStart = w.len
      w.values(p, vs, ve)
      const check = policy.values[id]
      if (check !== undefined) {
        const value = w.string().slice(valueStart)
        if (!check(value)) {
          w.len = mark
          continue
        }
      }
      if (p.items[o + 4] === 1 && policy.allowImportant) w.ascii(' !important')
      w.unit(0x3b)
      this.kept++
    }
    const out = w.string()
    if (p.byteSize() > RETAIN_BYTES) p.releaseIfLarger(RETAIN_BYTES)
    w.release()
    return out
  }

  /**
   * Whether the value in tape range [vs, ve) may be written: a valid
   * <declaration-value> (no bad strings or URLs, unmatched closers or
   * top-level "!"; non-empty unless custom), no non-ASCII or "\" delims
   * (see there), no {}-blocks or
   * unicode-ranges outside custom properties, no `expression()` or `attr()`
   * (custom properties included), every URL allowed, and no substitution
   * function inside a URL-taking function.
   */
  private valueAllowed(policy: CompiledCssPolicy, vs: number, ve: number, custom: boolean): boolean {
    const p = this.parser
    if (vs === ve && !custom) return false
    // Stack of open blocks: whether each is inside a URL-taking function.
    let depth = 0
    let unclosed = 0
    let inUrl = 0
    for (let i = vs; i < ve; i++) {
      const k = p.kind[i]!
      switch (k) {
        case K.BAD_STRING:
        case K.BAD_URL:
        case K.UNICODE_RANGE:
          return false
        case K.CLOSE_PAREN:
        case K.CLOSE_SQUARE:
        case K.CLOSE_CURLY:
          if (!(p.flags[i]! & TF_CLOSES)) return false
          inUrl = this.stack[--depth]!
          break
        case K.DELIM: {
          const c = p.aux[i]!
          if (c === 0x21 && depth === 0 && unclosed === 0) return false
          // A non-ASCII code point that isn't an ident code point: Chromium
          // still reads it as one (the pre-2024 definition), so it would
          // tokenize the value differently. Not worth a differential.
          if (c >= 0x80) return false
          // "\" is only a delim before a newline, which Chromium trims off
          // the end of a custom property's text (it then reads U+FFFD).
          if (c === 0x5c) return false
          break
        }
        case K.URL:
          if (!urlAllowed(p, i, policy)) return false
          break
        case K.STRING:
          if (inUrl && !urlAllowed(p, i, policy)) return false
          break
        case K.OPEN_CURLY:
          if (!custom) return false
        // fallthrough
        case K.OPEN_PAREN:
        case K.OPEN_SQUARE:
        case K.FUNCTION: {
          let cls = FN_OTHER
          if (k === K.FUNCTION) {
            cls = functionClass(p, i)
            if (cls === FN_DANGEROUS || (cls === FN_SUBSTITUTION && inUrl)) return false
          }
          if (p.aux[i]! >= 0) {
            // Closed: its closer pops this. Unclosed ones run to the end.
            if (depth === this.stack.length) {
              const g = new Int32Array(depth * 2)
              g.set(this.stack)
              this.stack = g
            }
            this.stack[depth++] = inUrl
          } else unclosed++
          if (cls === FN_URL) inUrl = 1
          break
        }
      }
    }
    return true
  }
}

/** A function token's class: its name lowercased, a vendor prefix (`-x-`) ignored. */
function functionClass(p: CssParser, i: number): number {
  const id = FUNCTIONS.find(p, i, true)
  if (id !== 0) return FUNCTIONS.data[id]!
  // "-webkit-image-set" and the like.
  const len = p.vEnd[i]! - p.vStart[i]!
  if (len < 3 || p.valueUnit(i, 0) !== 0x2d || p.valueUnit(i, 1) === 0x2d) {
    // Custom functions (`--f()`) come from the page's stylesheets.
    return len >= 2 && p.valueUnit(i, 0) === 0x2d && p.valueUnit(i, 1) === 0x2d ? FN_SUBSTITUTION : FN_OTHER
  }
  for (let o = 2; o < len; o++) {
    if (p.valueUnit(i, o) === 0x2d) {
      const pid = FUNCTIONS.find(p, i, true, o + 1)
      return pid === 0 ? FN_OTHER : FUNCTIONS.data[pid]!
    }
  }
  return FN_OTHER
}

/**
 * The URL policy for token i's value (a <url-token> or a string in a
 * URL-taking function), with the WHATWG URL parser's scheme detection:
 * leading/trailing C0 controls and spaces stripped, tabs and newlines
 * ignored, then ASCII alpha + (alnum | + - .)* + ":" is a scheme; anything
 * else is relative ("//" or "\\" at the start: scheme-relative).
 */
function urlAllowed(p: CssParser, i: number, policy: CompiledCssPolicy): boolean {
  if (policy.urlCheck !== undefined) return policy.urlCheck(p.value(i))
  const inBuf = (p.flags[i]! & TF_VALUE_IN_BUF) !== 0
  const buf = p.tok.buf
  const s = p.input
  let q = p.vStart[i]!
  let end = p.vEnd[i]!
  const at = (r: number) => (inBuf ? buf[r]! : s.charCodeAt(r))
  while (q < end && at(q) <= 0x20) q++
  while (end > q && at(end - 1) <= 0x20) end--
  // Scheme: letters first, then letters, digits, "+", "-", "." up to ":".
  let r = q
  let len = 0
  let scheme = ''
  for (; r < end; r++) {
    const c = at(r)
    if (c === 0x09 || c === 0x0a || c === 0x0d) continue
    const lower = c >= 0x41 && c <= 0x5a ? c | 0x20 : c
    if ((lower - 0x61) >>> 0 < 26 || (len > 0 && ((c - 0x30) >>> 0 < 10 || c === 0x2b || c === 0x2d || c === 0x2e))) {
      len++
      continue
    }
    if (c === 0x3a && len > 0) {
      // Materialized only here, and only the scheme (a short string).
      for (let t = q; t < r; t++) {
        const u = at(t)
        if (u !== 0x09 && u !== 0x0a && u !== 0x0d) scheme += String.fromCharCode(u >= 0x41 && u <= 0x5a ? u | 0x20 : u)
      }
      return policy.schemes.findString(scheme) !== 0
    }
    break
  }
  // Relative: scheme-relative if it starts with two slashes (either kind).
  let slashes = 0
  for (r = q; r < end && slashes < 2; r++) {
    const c = at(r)
    if (c === 0x09 || c === 0x0a || c === 0x0d) continue
    if (c !== 0x2f && c !== 0x5c) break
    slashes++
  }
  return slashes === 2 ? policy.allowSchemeRelative : policy.allowRelative
}

function matches(r: RegExp, value: string): boolean {
  r.lastIndex = 0
  return r.test(value)
}

const shared = new CssFilter()

/**
 * Internal entry point: filters a style attribute value (input [start,
 * end)) with a compiled policy. See CssFilter.filter.
 */
export function filterDeclarations(input: string, start: number, end: number, policy: CompiledCssPolicy): string {
  return shared.filter(input, policy, start, end)
}
