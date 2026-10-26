// Generated properties of the public API, over configs with `$` extensions
// and inputs aimed at them (URL and CSS tricks, entity-encoded schemes):
//   - output is idempotent, and re-parses stably: the reparse, serialized
//     again, is the output;
//   - sanitize() never emits what "remove unsafe" removes (checked on the
//     reparse, both scripting modes, body and div);
//   - `$value` / `$urls` never let a disallowed scheme, host or CSS property
//     through: every URL governed by a policy is checked again on the
//     reparse with the WHATWG URL parser (an oracle independent of
//     UrlChecker), and style declarations with our CSS parser.
// FC_RUNS scales the run count.

import fc from 'fast-check'
import { describe, expect, test } from 'vitest'
import { Sanitizer, sanitize, sanitizeUnsafe, type SanitizerConfig, type SanitizeOptions } from '../src/index.ts'
import type { UrlPolicy, ValueRule } from '../src/api.ts'
import { CssParser, CssTokenKind as K, ItemKind, ITEM_STRIDE } from '../src/css/index.ts'
import { EVENT_HANDLER_ATTRIBUTES, SAFE_BASELINE_REMOVE_ELEMENTS } from '../src/sanitize/constants.ts'
import { Serializer } from '../src/serialize/index.ts'
import { NAMESPACE_URI, NodeKind, TreeBuilder, type Tree } from '../src/tree/index.ts'
import { htmlArbitrary } from './support/html-arbitrary.ts'

const NUM_RUNS = Number(process.env.FC_RUNS ?? 400)

const HTML_NS = 'http://www.w3.org/1999/xhtml'
const SVG_NS = 'http://www.w3.org/2000/svg'
const MATHML_NS = 'http://www.w3.org/1998/Math/MathML'
const XLINK_NS = 'http://www.w3.org/1999/xlink'

// ---- Generators ----

const URL_VALUES = ['https://a.example/x', 'HTTPS://x.b.example/', 'http://a.example/', '//a.example/x', '\\\\c.example/', '/\\c.example',
  '/rel', 'rel', '#f', '?q', '', 'javascript:alert(1)', 'java&#9;script:alert(1)', '&#106;avascript:alert(1)', ' &#1;javascript:x',
  'JAVASCRIPT:x', 'jav&#x0A;ascript:x', 'data:text/html,&lt;script&gt;alert(1)&lt;/script&gt;', 'mailto:x@a.example',
  'https://a.example@evil.example/', 'https://evil.example\\@a.example/', 'https://x.b.example/', 'https://b.example/', 'https:a.example',
  'https:///c.example', 'vbscript:x', 'https://a.example.evil.example/', 'ftp://a.example/', 'https://a.example:8443/', 'https://A.EXAMPLE/',
  'https://a.example:443/', 'http://a.example:443/', 'https://x.b.example:443/', 'http://x.b.example/', 'https://x.b.example:8443/', '//a.example:8443/x',
  // Whitespace: normalized under a URL policy (leading/trailing stripped, tab/LF/CR removed, space and FF percent-encoded).
  'https://a.example/my file', ' &#9;https://a.example/x&#10; ', 'https://a.example/x javascript:alert(1)', 'https://a .example/', 'java script:x',
  'https://a.example/a&#12;b%20c', 'ht&#13;tps://evil.example/']
const SRCSET_VALUES = ['/a.png 1x, https://a.example/b.png 2x', '/a.png, javascript:alert(1) 2x', 'https://evil.example/x.png', '/a,https://evil.example/ 2x',
  'data:image/png;base64,AA 1x', '/a.png (1x, //evil.example/) 2x', ', , /x.png']
const STYLE_VALUES = ['color:red', 'background:url(https://a.example/x)', 'background:url(javascript:x)', 'background:u\\72l(javascript:x)',
  'behavior:url(x)', "background:image-set('javascript:x' 1x)", 'color:red !important', '--x:url(//c.example)', 'x:expression(alert(1))',
  'background:url(&quot;javascript:x&quot;)', 'background:url(data:image/png,x)', 'c\\6flor:blue', 'background:url(/rel)',
  "content:'a'", 'margin:0;padding:1px', '-moz-binding:url(https://a.example/x.xml)', "background:url(  'https://evil.example/' )",
  'background:url(https://x.b.example/a.png)', 'background:url(java\\73 cript:x)', 'width:calc(1px + 2px)']
const PRESENTATION_VALUES = ['red', 'url(#a)', 'url(https://evil.example/x.svg#a)', 'url(https://a.example/x.svg#a) blue', 'url(javascript:x)', 'u\\72l(//evil.example/)']
const TOKEN_VALUES = ['a b', 'lang-js x', ' x-1  y ', 'a&#32;b', 'LANG-js', '']

const ELEMENTS = ['a', 'img', 'iframe', 'p', 'div', 'span', 'form', 'button', 'area', 'blockquote', 'video', 'source', 'object', 'embed',
  'link', 'base', 'input', 'code', 'map']
const ATTRS: [name: string, values: string[]][] = [
  ['href', URL_VALUES], ['src', URL_VALUES], ['srcset', SRCSET_VALUES], ['ping', ['/p https://a.example/', '/p javascript:x']],
  ['itemtype', ['https://a.example/T https://a.example/U', 'https://a.example/T https://evil.example/U', 'javascript:x']],
  ['action', URL_VALUES], ['formaction', URL_VALUES], ['poster', URL_VALUES], ['cite', URL_VALUES], ['data-src', URL_VALUES],
  ['style', STYLE_VALUES], ['class', TOKEN_VALUES], ['title', ['t', 'javascript:x']], ['onclick', ['alert(1)']], ['dir', ['ltr', 'rtl', 'x']],
  // Not in the event handler list: only the on* rule (`$safeOnAttributes`) drops them.
  ['onfoo', ['alert(1)']], ['onnewevent', ['alert(1)']], ['ONNEWEVENT', ['alert(1)']],
]

/** Random character references in an attribute value (they decode to the same value). */
const encode = (v: string, mask: number) =>
  v.replace(/"/g, '&quot;').replace(/[a-z:]/gi, (c, i: number) => ((mask >> (i % 30)) & 1 ? `&#${c.charCodeAt(0)};` : c))

const attribute = fc.tuple(fc.constantFrom(...ATTRS), fc.nat(), fc.integer({ min: 0, max: 0x3fffffff }), fc.boolean())
  .map(([[name, values], i, mask, enc]) => ` ${name}="${enc ? encode(values[i % values.length]!, mask) : values[i % values.length]!.replace(/"/g, '&quot;')}"`)
const element = fc.tuple(fc.constantFrom(...ELEMENTS), fc.array(attribute, { maxLength: 3 }), fc.constantFrom('', 'x', '<b>y</b>'), fc.boolean())
  .map(([tag, attrs, text, close]) => `<${tag}${attrs.join('')}>${text}${close ? `</${tag}>` : ''}`)
const svgPart = fc.tuple(fc.constantFrom('a', 'image', 'use', 'rect', 'set', 'animate'), fc.nat(), fc.constantFrom('href', 'xlink:href', 'fill', 'mask', 'attributeName'))
  .map(([tag, i, attr]) => {
    const values = attr === 'fill' || attr === 'mask' ? PRESENTATION_VALUES : attr === 'attributeName' ? ['href', 'xlink:href', 'x:href', 'fill'] : URL_VALUES
    return `<${tag} ${attr}="${values[i % values.length]!.replace(/"/g, '&quot;')}" to="javascript:alert(1)"></${tag}>`
  })
  .map((s) => `<svg>${s}</svg>`)
const mathPart = fc.constantFrom(...URL_VALUES).map((v) => `<math><mi href="${v}" xlink:href="${v}">x</mi></math>`)
const input = fc.oneof(
  { weight: 3, arbitrary: fc.array(fc.oneof(element, svgPart, mathPart, fc.constantFrom('</p>', '<table>', '<td>', 'text', '<!--c-->')), { maxLength: 8 }).map((a) => a.join('')) },
  { weight: 1, arbitrary: htmlArbitrary },
)

const PATTERNS = ['a', 'b', 'x-*', '*', 'lang-*', '*-y', 'a*b', 'red', 'blue', '0', '1px', '*px']
const hostList = fc.subarray(['a.example', '*.b.example', 'c.example', 'a.example:8443', '*.b.example:443'])
const anyOrHosts = fc.oneof(fc.constant(true as const), hostList)
const urlPolicy: fc.Arbitrary<UrlPolicy> = fc.record({
  schemes: fc.record({ https: anyOrHosts, http: anyOrHosts, ftp: anyOrHosts, mailto: fc.constant(true as const), data: fc.constant(true as const) }, { requiredKeys: [] }),
  relative: fc.boolean(),
  schemeRelative: fc.oneof(fc.boolean(), hostList),
}, { requiredKeys: [] })
const patterns = fc.subarray(PATTERNS)
const styleRule = fc.record({
  properties: fc.oneof(
    fc.subarray(['color', 'background', 'background-image', 'margin', 'content', '--x', 'behavior', 'width']),
    fc.dictionary(fc.constantFrom('color', 'background', 'margin', 'width'), patterns, { maxKeys: 3 }),
  ),
  urls: urlPolicy,
  important: fc.boolean(),
}, { requiredKeys: ['properties'] }).map((r) => ({ type: 'style' as const, ...r }))
const ruleFor = (name: string): fc.Arbitrary<ValueRule> =>
  name === 'style'
    ? styleRule
    : fc.oneof(
      patterns.map((allow) => ({ type: 'exact' as const, allow })),
      patterns.map((allow) => ({ type: 'tokens' as const, allow })),
      urlPolicy.map((p) => ({ type: 'url' as const, ...p })),
    )
const ATTR_NAMES = ATTRS.map(([n]) => n).filter((n) => !n.toLowerCase().startsWith('on'))
const attrEntry = fc.constantFrom(...ATTR_NAMES).chain((name) =>
  fc.oneof(fc.constant(name), ruleFor(name).map(($value) => ({ name, $value }))))
const attrList = fc.uniqueArray(attrEntry, { maxLength: 6, selector: (a) => (typeof a === 'string' ? a : a.name) })
const elementEntry = fc.tuple(fc.constantFrom(...ELEMENTS), fc.option(attrList), fc.option(fc.constantFrom({ rel: 'noopener' }, { title: 'set' }, { 'data-x': '1', dir: 'ltr' },
  // Unsafe ones: sanitize() drops them, sanitizeUnsafe() sets them.
  { onclick: 'x()', href: ' javascript:x' }, { attributeName: 'href' })))
  .map(([name, attributes, set]) => (attributes === null && set === null ? name : {
    name,
    ...(attributes !== null ? { attributes } : {}),
    ...(set !== null ? { $setAttributes: set } : {}),
  }))
const FOREIGN = [{ name: 'svg', namespace: SVG_NS }, { name: 'a', namespace: SVG_NS }, { name: 'image', namespace: SVG_NS }, { name: 'rect', namespace: SVG_NS },
  { name: 'set', namespace: SVG_NS }, { name: 'animate', namespace: SVG_NS }, { name: 'math', namespace: MATHML_NS }, { name: 'mi', namespace: MATHML_NS }]
const configArbitrary: fc.Arbitrary<SanitizerConfig> = fc.record({
  elements: fc.option(fc.tuple(fc.uniqueArray(elementEntry, { maxLength: 10, selector: (e) => (typeof e === 'string' ? e : e.name) }), fc.subarray(FOREIGN))
    .map(([html, foreign]) => [...html, ...foreign])),
  attributes: fc.option(fc.tuple(attrList, fc.subarray([{ name: 'href', namespace: XLINK_NS }, 'fill', 'mask', 'attributeName', 'to'])).map(([a, b]) => [...a, ...b])),
  $urls: fc.option(urlPolicy),
  javascriptURLs: fc.boolean(),
  dataAttributes: fc.option(fc.boolean()),
  $safeOnAttributes: fc.option(fc.subarray(['onfoo', 'onboarding', 'one'])),
}).map((r) => {
  const c: Record<string, unknown> = { javascriptURLs: r.javascriptURLs }
  if (r.elements !== null) c.elements = r.elements
  else c.removeElements = ['base']
  if (r.attributes !== null) {
    c.attributes = r.attributes
    if (r.dataAttributes !== null) c.dataAttributes = r.dataAttributes
  }
  if (r.$safeOnAttributes !== null) c.$safeOnAttributes = r.$safeOnAttributes
  if (r.$urls !== null) c.$urls = r.$urls
  return c as SanitizerConfig
})

/** configArbitrary with a `javascript: true` key added to some `schemes` maps ($urls, url rules, style rules' urls). */
const unsafeConfigArbitrary: fc.Arbitrary<SanitizerConfig> = fc.tuple(configArbitrary, fc.integer({ min: 0, max: 0x3fffffff })).map(([config, mask]) => {
  const c = structuredClone(config)
  let i = 0
  const visit = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(visit)
    else if (typeof v === 'object' && v !== null) {
      const o = v as Record<string, unknown>
      if (typeof o.schemes === 'object' && o.schemes !== null && (mask >> (i++ % 30)) & 1) o.schemes = { ...o.schemes, javascript: true }
      Object.values(o).forEach(visit)
    }
  }
  visit(c)
  return c
})

// ---- Oracles ----

/** The policy that governs a URL attribute, as section 7 defines it (re-derived from the config). */
interface Governing {
  url?: UrlPolicy
  style?: { properties: string[]; urls: UrlPolicy | undefined }
}

const URL_SINGLE = new Set(['href', 'src', 'action', 'formaction', 'cite', 'poster', 'background', 'longdesc', 'data', 'codebase', 'manifest', 'dynsrc', 'lowsrc', 'classid', 'icon'])
const PRESENTATION = new Set(['fill', 'stroke', 'clip-path', 'mask', 'filter', 'marker-start', 'marker-mid', 'marker-end', 'cursor'])

function governing(c: SanitizerConfig, elNs: string, el: string, attrNs: string | null, attr: string): Governing {
  const sameAttr = (a: unknown) => (typeof a === 'string' ? attrNs === null && a === attr : (a as { name: string }).name === attr && ((a as { namespace?: string | null }).namespace ?? null) === attrNs)
  const entry = c.elements?.find((e) => typeof e !== 'string' && e.name === el && (e.namespace ?? HTML_NS) === elNs)
  let rule: ValueRule | undefined
  let found = false
  // $setAttributes values are the config's own, set after filtering.
  if (entry !== undefined && typeof entry !== 'string' && attrNs === null && Object.keys(entry.$setAttributes ?? {}).some((k) => k.toLowerCase() === attr.toLowerCase())) return {}
  if (entry !== undefined && typeof entry !== 'string') {
    const a = entry.attributes?.find(sameAttr)
    if (a !== undefined) {
      found = true
      rule = typeof a === 'string' ? undefined : a.$value
    }
  }
  if (!found) {
    const g = c.attributes?.find(sameAttr)
    rule = g === undefined || typeof g === 'string' ? undefined : g.$value
  }
  const urlNamed = (attrNs === null && (URL_SINGLE.has(attr) || PRESENTATION.has(attr) || ['srcset', 'imagesrcset', 'ping', 'archive', 'itemtype', 'style'].includes(attr))) ||
    (attrNs === XLINK_NS && attr === 'href')
  if (rule?.type === 'url') return attr === 'style' ? { style: { properties: [], urls: rule } } : { url: rule }
  const out: Governing = {}
  if (rule?.type === 'style') {
    out.style = { properties: Array.isArray(rule.properties) ? rule.properties : Object.keys(rule.properties), urls: rule.urls ?? c.$urls ?? {} }
  } else if (c.$urls !== undefined && urlNamed) {
    if (attr === 'style') out.style = { properties: [], urls: c.$urls }
    else out.url = c.$urls
  }
  return out
}

const BASE = 'https://base.invalid/dir/'

/** The WHATWG URL parser's verdict on one URL under a policy (unparsable URLs can't be fetched: allowed). */
function oracleAllows(p: UrlPolicy, value: string): boolean {
  let abs: URL | undefined
  try {
    abs = new URL(value)
  } catch {
    // relative, or invalid
  }
  // A portless entry needs an empty port; one with a port, that port or the scheme's default.
  const defaultPort = (u: URL) => ({ 'http:': '80', 'https:': '443', 'ws:': '80', 'wss:': '443', 'ftp:': '21' } as Record<string, string>)[u.protocol] ?? ''
  const hostOk = (hosts: boolean | readonly string[], u: URL) => typeof hosts === 'boolean' ? hosts : u.hostname !== '' && hosts.some((entry) => {
    const [h, port = ''] = entry.split(':') as [string, string?]
    if (port === '' ? u.port !== '' : (u.port || defaultPort(u)) !== port) return false
    return h.startsWith('*.') ? u.hostname.endsWith(h.slice(1)) && u.hostname.length > h.length - 1 : u.hostname === h
  })
  if (abs !== undefined) {
    const scheme = abs.protocol.slice(0, -1)
    if (p.schemes === undefined) return scheme !== 'javascript'
    const rule = Object.hasOwn(p.schemes, scheme) ? p.schemes[scheme] : undefined
    return rule !== undefined && hostOk(rule, abs)
  }
  let r: URL
  try {
    r = new URL(value, BASE)
  } catch {
    return true
  }
  if (r.host !== 'base.invalid') return hostOk(p.schemeRelative ?? true, r)
  return p.relative !== false
}

/** URLs in a srcset value, independently of the sanitizer's parser: the first token, and every token after one ending in ",". */
function srcsetUrls(v: string): string[] {
  const out: string[] = []
  let expectUrl = true
  for (const tok of v.split(/[\t\n\f\r ]+/)) {
    if (tok === '') continue
    if (expectUrl) {
      const lead = tok.replace(/^,+/, '')
      if (lead === '') continue
      out.push(lead.replace(/,+$/, ''))
      expectUrl = lead.endsWith(',')
    } else if (tok.includes(',') && !tok.includes('(')) {
      expectUrl = true
      const rest = tok.slice(tok.indexOf(',') + 1)
      if (rest !== '') {
        out.push(rest.replace(/,+$/, ''))
        expectUrl = rest.endsWith(',')
      }
    }
  }
  return out
}

const cssParser = new CssParser()
const URL_FUNCTION = /^(?:-[a-z]+-)?(?:url|src|image|image-set)$/i
const DANGEROUS_PROPERTIES = ['behavior', '-ms-behavior', '-moz-binding', '-webkit-binding', '-o-link', '-o-link-source']

/** Declarations (names) and URLs in a style value, by our CSS parser (the output is canonical: what browsers read). */
function styleContents(css: string): { names: string[]; urls: string[] } {
  const p = cssParser
  const n = p.parseDeclarationList(css)
  const names: string[] = []
  const urls: string[] = []
  for (let it = 0; it < n; it++) {
    const o = it * ITEM_STRIDE
    if (p.items[o] !== ItemKind.DECLARATION) continue
    const name = p.value(p.items[o + 1]!)
    names.push(name.startsWith('--') ? name : name.toLowerCase())
    const end = p.items[o + 3]!
    let inUrlUntil = -1
    for (let i = p.items[o + 2]!; i < end; i++) {
      const k = p.kind[i]
      if (k === K.URL) urls.push(p.value(i))
      else if (k === K.STRING && i < inUrlUntil) urls.push(p.value(i))
      else if (k === K.FUNCTION && URL_FUNCTION.test(p.value(i)) && i >= inUrlUntil) inUrlUntil = p.aux[i]! >= 0 ? p.aux[i]! : end
    }
  }
  return { names, urls }
}

const ATTR_NS_URI = (t: Tree, i: number) => {
  const ns = t.attrNamespace(i)
  return ns === 0 ? null : NAMESPACE_URI[ns]!
}

/** Violations of the config's URL and style policies in a reparsed tree. */
function policyViolations(c: SanitizerConfig, t: Tree): string[] {
  const found: string[] = []
  walk(t, (n) => {
    const elNs = NAMESPACE_URI[t.ns[n]!]!
    const el = t.localName(n)
    for (let i = t.a[n]!; i < t.b[n]!; i++) {
      const attr = t.attrLocalName(i)
      const value = t.attrValue(i)
      const g = governing(c, elNs, el, ATTR_NS_URI(t, i), attr)
      if (g.url !== undefined) {
        const list = attr === 'ping' || attr === 'archive' || attr === 'itemtype'
        const urls = attr === 'srcset' || attr === 'imagesrcset' ? srcsetUrls(value) : list ? value.split(/\s+/).filter(Boolean)
          : PRESENTATION.has(attr) ? styleContents(`x:${value}`).urls : [value]
        // A policy-checked single URL is whitespace-normalized: nothing left to split on.
        if (urls[0] === value && !list && /[\t\n\f\r ]/.test(value)) found.push(`${el} ${attr}=${JSON.stringify(value)} has whitespace`)
        for (const u of urls) if (!oracleAllows(g.url, u)) found.push(`${el} ${attr}=${JSON.stringify(value)} (${JSON.stringify(u)})`)
      }
      if (g.style !== undefined) {
        const { names, urls } = styleContents(value)
        for (const u of urls) if (!oracleAllows(g.style.urls ?? {}, u)) found.push(`${el} style url ${JSON.stringify(u)}`)
        for (const name of names) {
          if (DANGEROUS_PROPERTIES.includes(name)) found.push(`${el} style ${name}`)
          if (g.style.properties.length > 0 && !g.style.properties.includes(name)) found.push(`${el} style ${name} not allowed`)
        }
        if (/expression\s*\(/i.test(value)) found.push(`${el} style expression()`)
      }
    }
  })
  return found
}

function walk(t: Tree, visit: (n: number) => void): void {
  const stack = [t.root]
  while (stack.length > 0) {
    const n = stack.pop()!
    for (let c = t.firstChild[n]!; c !== 0; c = t.nextSibling[c]!) {
      if (t.kind[c] !== NodeKind.ELEMENT) continue
      visit(c)
      stack.push(c)
      const contents = t.templateContents(c)
      if (contents !== 0) stack.push(contents)
    }
  }
}

const JS_SCHEME = /^[\0- ]*j[\t\n\r]*a[\t\n\r]*v[\t\n\r]*a[\t\n\r]*s[\t\n\r]*c[\t\n\r]*r[\t\n\r]*i[\t\n\r]*p[\t\n\r]*t[\t\n\r]*:/i
const EVENT_HANDLERS = new Set(EVENT_HANDLER_ATTRIBUTES)

/** What "remove unsafe" removes, found in a reparsed tree (on* names in `safeOn` aside, unless they are known handlers). */
function unsafeContent(t: Tree, safeOn: readonly string[] = []): string[] {
  const found: string[] = []
  walk(t, (n) => {
    const elNs = NAMESPACE_URI[t.ns[n]!]!
    const el = t.localName(n)
    if (SAFE_BASELINE_REMOVE_ELEMENTS.some(([name, ns]) => name === el && ns === elNs)) found.push(`<${el}>`)
    for (let i = t.a[n]!; i < t.b[n]!; i++) {
      const attr = t.attrLocalName(i)
      const ns = ATTR_NS_URI(t, i)
      const value = t.attrValue(i)
      if (ns === null && (EVENT_HANDLERS.has(attr) || (attr.toLowerCase().startsWith('on') && !safeOn.includes(attr)))) found.push(`${el} ${attr}`)
      const navigating = (elNs === HTML_NS && ((attr === 'href' && (el === 'a' || el === 'area')) || (attr === 'action' && el === 'form') ||
        (attr === 'formaction' && (el === 'button' || el === 'input')))) ||
        ((elNs === MATHML_NS || (elNs === SVG_NS && el === 'a')) && attr === 'href' && (ns === null || ns === XLINK_NS))
      if (navigating && JS_SCHEME.test(value)) found.push(`${el} ${attr}=${JSON.stringify(value)}`)
      if (elNs === SVG_NS && ['animate', 'animateTransform', 'set'].includes(el) && attr === 'attributeName' && ns === null && /^(?:[^:]*:)?href$/.test(value)) {
        found.push(`${el} attributeName=${value}`)
      }
    }
  })
  return found
}

// ---- Properties ----

const b = new TreeBuilder()
const serializer = new Serializer()
const CONTEXTS = ['body', 'td', 'template', 'html', 'form', 'script'] as const

type Options = Omit<SanitizeOptions, 'sanitizer'>

/**
 * One method for c (undefined: c is invalid for it): through a reused
 * Sanitizer (the permissive defaults, so sanitize() keeps the most), or,
 * when only the restrictive defaults make c valid, the dictionary path.
 */
function compile(safe: boolean, c: SanitizerConfig): { sanitize(html: string, options?: Options): string } | undefined {
  const run = safe ? sanitize : sanitizeUnsafe
  let sanitizer: Sanitizer | SanitizerConfig
  try {
    sanitizer = new Sanitizer(c)
  } catch (e) {
    if (!(e instanceof TypeError)) throw e
    sanitizer = c
  }
  try {
    run('', { sanitizer })
  } catch (e) {
    if (e instanceof TypeError) return undefined
    throw e
  }
  return { sanitize: (html, options) => run(html, { ...options, sanitizer }) }
}

describe('public API properties', () => {
  const stats = { configs: 0, invalid: 0 }

  test('configs are mostly valid', () => {
    fc.assert(fc.property(configArbitrary, fc.boolean(), (c, safe) => {
      stats.configs++
      if (compile(safe, c) === undefined) stats.invalid++
    }), { numRuns: NUM_RUNS })
    expect(stats.invalid).toBeLessThan(stats.configs * 0.6)
  })

  test('idempotent, and the output re-parses stably', () => {
    fc.assert(fc.property(configArbitrary, fc.boolean(), input, fc.constantFrom(...CONTEXTS), (c, safe, html, context) => {
      const s = compile(safe, c)
      if (s === undefined) return
      const out = s.sanitize(html, { context })
      expect(s.sanitize(out, { context }), `idempotent: ${JSON.stringify(html)} -> ${JSON.stringify(out)}`).toBe(out)
      // An html context always parses head and body; a config that removes
      // them can't round-trip, and the sanitizer gives '' (not a reparse).
      if (context === 'html' && out === '') return
      const again = serializer.serialize(b.parseFragment(out, context), { sanitize: true, context })
      expect(again, `re-serialized reparse of ${JSON.stringify(out)}`).toBe(out)
    }), { numRuns: NUM_RUNS })
  }, 120_000)

  test('sanitize() never emits what "remove unsafe" removes', () => {
    fc.assert(fc.property(configArbitrary, input, fc.constantFrom(...CONTEXTS), (c, html, context) => {
      const s = compile(true, c)
      if (s === undefined) return
      const out = s.sanitize(html, { context })
      for (const reparseContext of ['body', 'div']) {
        for (const scripting of [true, false]) {
          const found = unsafeContent(b.parseFragment(out, reparseContext, { scripting }), c.$safeOnAttributes)
          expect(found, `${JSON.stringify(html)} -> ${JSON.stringify(out)} (${reparseContext}, scripting ${scripting})`).toEqual([])
        }
      }
    }), { numRuns: NUM_RUNS })
  }, 120_000)

  test('URL and style policies hold on the reparse (WHATWG URL parser as the oracle)', () => {
    fc.assert(fc.property(configArbitrary, fc.boolean(), input, (c, safe, html) => {
      const s = compile(safe, c)
      if (s === undefined) return
      const out = s.sanitize(html)
      const found = policyViolations(c, b.parseFragment(out, 'body'))
      expect(found, `${JSON.stringify(c)}\n${JSON.stringify(html)} -> ${JSON.stringify(out)}`).toEqual([])
    }), { numRuns: NUM_RUNS * 2 })
  }, 120_000)

  test('after removeUnsafe(), sanitizeUnsafe() gives what sanitize() gives', () => {
    // Unlisted on* attributes included (the on* rule, `$safeOnAttributes`): no exception.
    let unlistedOn = 0
    fc.assert(fc.property(unsafeConfigArbitrary, fc.array(input, { minLength: 1, maxLength: 4 }), (c, inputs) => {
      let s: Sanitizer
      try {
        s = new Sanitizer(c)
      } catch (e) {
        if (e instanceof TypeError) return
        throw e
      }
      for (const html of inputs) if (/ on(foo|newevent)=/.test(sanitizeUnsafe(html, { sanitizer: s }))) unlistedOn++
      const changed = s.removeUnsafe()
      const after = s.get()
      // Nothing unsafe is left in the stored config, and a second call changes nothing.
      expect(s.removeUnsafe()).toBe(false)
      expect(after.javascriptURLs).toBe(false)
      if (after.attributes === undefined) expect(after.$safeOnAttributes).toBeDefined()
      const safeOn = ['one', ...(after.$safeOnAttributes ?? [])]
      expect(JSON.stringify(after)).not.toMatch(/"javascript"/)
      for (const e of after.elements ?? []) {
        if (typeof e === 'string') continue
        for (const [name, value] of Object.entries(e.$setAttributes ?? {})) {
          expect((name.startsWith('on') && !safeOn.includes(name)) || /^\s*javascript:/i.test(value) || (name === 'attributename' && /href$/.test(value)), `${e.name} ${name}=${value}`).toBe(false)
        }
      }
      if (!changed) expect(after).toEqual(new Sanitizer(c).get())
      for (const html of inputs) {
        expect(sanitizeUnsafe(html, { sanitizer: s }), `${JSON.stringify(c)}\n${JSON.stringify(html)}`).toBe(sanitize(html, { sanitizer: s }))
      }
    }), {
      numRuns: NUM_RUNS,
      // Random configs keep an unlisted on* attribute only now and then; this one always does.
      examples: [[{ removeElements: ['base'] }, ['<p onfoo="alert(1)">x</p>']]],
    })
    expect(unlistedOn, 'inputs with unlisted on* attributes that the config kept before removeUnsafe()').toBeGreaterThan(0)
  }, 120_000)

  test('the oracle sees what it checks', () => {
    // Guard against a vacuous oracle: unsanitized markup does violate the policies.
    const c: SanitizerConfig = { attributes: ['href', { name: 'style', $value: { type: 'style', properties: ['color'] } }], $urls: { schemes: { https: ['a.example'] } } }
    expect(policyViolations(c, b.parseFragment('<a href="http://a.example/">x</a><a href="https://evil.example/">y</a><a href="&#106;avascript:x">z</a>', 'body'))).toHaveLength(3)
    expect(policyViolations(c, b.parseFragment('<p style="color:red;margin:0;background:url(https://evil.example/)">x</p>', 'body'))).toHaveLength(3)
    expect(unsafeContent(b.parseFragment('<a href=" java\tscript:x" onclick=y>x</a><svg><set attributeName="z:href"></set></svg><script></script>', 'body'))).toHaveLength(4)
    expect(srcsetUrls('/a.png 1x,/b.png 2x, /c.png,, /d.png')).toEqual(['/a.png', '/b.png', '/c.png', '/d.png'])
  })
})
