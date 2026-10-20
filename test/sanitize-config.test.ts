// SanitizerConfig conversion, canonicalization, validity and "remove unsafe"
// (mostly ported from WPT sanitizer-config.html, sanitizer-removeUnsafe.html
// and sanitizer-default-config.html), and the compiled tables checked
// against a direct string-based transcription of the spec's "get the
// sanitizer action" and "sanitizer config allows an attribute" on generated
// trees and configs.

import fc from 'fast-check'
import { describe, expect, test } from 'vitest'
import {
  CompiledSanitizer,
  canonicalizeConfig,
  containsJavascriptURL,
  convertSanitizerConfig,
  getSanitizerConfig,
  removeUnsafe,
  sanitizerConfiguration,
  type CanonicalConfig,
} from '../src/sanitize/index.ts'
import { ATTR_REMOVED, ATTR_STRIDE, NAMESPACE_URI, NodeKind, TreeBuilder, dumpArena, type Tree } from '../src/tree/index.ts'
import type { ParserSanitizer } from '../src/tree/builder.ts'
import { htmlArbitrary } from './support/html-arbitrary.ts'

const HTML_NS = 'http://www.w3.org/1999/xhtml'
const SVG_NS = 'http://www.w3.org/2000/svg'
const MATHML_NS = 'http://www.w3.org/1998/Math/MathML'
const XLINK_NS = 'http://www.w3.org/1999/xlink'

const NUM_RUNS = Number(process.env.FC_RUNS ?? 300)

describe('WebIDL conversion', () => {
  test('strings and dictionaries, with each list type’s default namespace', () => {
    expect(convertSanitizerConfig({ elements: ['div', { name: 'b' }, { name: 'c', namespace: null }] }).elements).toEqual([
      'div',
      { name: 'b', namespace: HTML_NS },
      { name: 'c', namespace: null },
    ])
    expect(convertSanitizerConfig({ attributes: ['id', { name: 'x' }] }).attributes).toEqual(['id', { name: 'x', namespace: null }])
  })

  test('non-objects in a list are converted with ToString', () => {
    expect(convertSanitizerConfig({ removeElements: [123, true, 'i'] }).removeElements).toEqual(['123', 'true', 'i'])
    const withToString = { toString: () => 'x' }
    // An object is a dictionary, not a string: it needs a name.
    expect(() => convertSanitizerConfig({ removeElements: [withToString] })).toThrow(TypeError)
    expect(convertSanitizerConfig({ removeElements: [{ name: withToString }] }).removeElements).toEqual([{ name: 'x', namespace: HTML_NS }])
  })

  test('TypeErrors', () => {
    for (const bad of [
      { elements: 'div' }, // not a sequence
      { elements: 1 },
      { elements: {} }, // an object without @@iterator
      { elements: [null] }, // null is an empty dictionary: name is required
      { elements: [{}] },
      { attributes: [Symbol('x')] },
      { processingInstructions: [{}] },
      42,
      'default',
    ]) {
      expect(() => convertSanitizerConfig(bad), JSON.stringify(bad)).toThrow(TypeError)
    }
  })

  test('null and undefined are empty dictionaries; unknown members are ignored; iterables work', () => {
    expect(convertSanitizerConfig(null)).toEqual({})
    expect(convertSanitizerConfig(undefined)).toEqual({})
    expect(convertSanitizerConfig({ testConfig: [1, 2, 3], attr: ['test'] })).toEqual({})
    expect(convertSanitizerConfig({ elements: new Set(['a', 'b']) }).elements).toEqual(['a', 'b'])
  })

  test('booleans use ToBoolean', () => {
    expect(convertSanitizerConfig({ comments: 'abc', javascriptURLs: null, dataAttributes: 0 })).toEqual({
      comments: true,
      javascriptURLs: false,
      dataAttributes: false,
    })
  })

  test('members are read in lexicographic order', () => {
    const order: string[] = []
    const keys = ['replaceWithChildrenElements', 'elements', 'attributes', 'comments', 'removeElements', 'javascriptURLs', 'dataAttributes']
    const proxy = Object.fromEntries(keys.map((k) => [k, undefined]))
    for (const k of keys) {
      Object.defineProperty(proxy, k, {
        get: () => {
          order.push(k)
          return undefined
        },
      })
    }
    convertSanitizerConfig(proxy)
    expect(order).toEqual([...keys].sort())
  })
})

describe('canonicalization', () => {
  const canon = (c: unknown, permissive: boolean) => canonicalizeConfig(convertSanitizerConfig(c), permissive)

  test('defaults depend on permissiveDefaults', () => {
    expect(canon({}, true)).toEqual({ comments: true, javascriptURLs: true, removeElements: [], removeAttributes: [], removeProcessingInstructions: [] })
    expect(canon({}, false)).toEqual({ comments: false, javascriptURLs: false, removeElements: [], removeAttributes: [], processingInstructions: [] })
    expect(canon({ attributes: [] }, true).dataAttributes).toBe(true)
    expect(canon({ attributes: [] }, false).dataAttributes).toBe(false)
    expect('dataAttributes' in canon({ removeAttributes: [] }, true)).toBe(false)
  })

  test('names (sanitizer-config.html "normalization")', () => {
    for (const key of ['elements', 'removeElements', 'replaceWithChildrenElements'] as const) {
      const extra = key === 'elements' ? { removeAttributes: [] } : {}
      const one = (v: unknown) => (canon({ [key]: [v] }, true)[key] as unknown[])[0]
      expect(one('div')).toEqual({ name: 'div', namespace: HTML_NS, ...extra })
      expect(one({ name: 'b' })).toEqual({ name: 'b', namespace: HTML_NS, ...extra })
      expect(one({ name: 'b', namespace: null })).toEqual({ name: 'b', namespace: null, ...extra })
      expect(one({ name: 'b', namespace: '' })).toEqual({ name: 'b', namespace: null, ...extra })
    }
    for (const key of ['attributes', 'removeAttributes'] as const) {
      const one = (v: unknown) => canon({ [key]: [v] }, true)[key]![0]
      expect(one('href')).toEqual({ name: 'href', namespace: null })
      expect(one({ name: 'href', namespace: '' })).toEqual({ name: 'href', namespace: null })
      expect(one({ name: 'href', namespace: XLINK_NS })).toEqual({ name: 'href', namespace: XLINK_NS })
    }
    expect(canon({ processingInstructions: ['a', { target: 'b' }] }, true).processingInstructions).toEqual([{ target: 'a' }, { target: 'b' }])
    expect(canon({ elements: [{ name: 'div', attributes: ['id'] }] }, true).elements).toEqual([
      { name: 'div', namespace: HTML_NS, attributes: [{ name: 'id', namespace: null }] },
    ])
  })
})

describe('validity (TypeError)', () => {
  const ok = (c: unknown) => sanitizerConfiguration(c)
  const bad = (c: unknown) => expect(() => sanitizerConfiguration(c), JSON.stringify(c)).toThrow(TypeError)

  // sanitizer-config.html
  const DUPLICATE_NAMES: [unknown, unknown][] = [
    ['', ''],
    ['abc', 'abc'],
    ['data-xyz', 'data-xyz'],
    ['abc', { name: 'abc' }],
    [{ name: 'abc', namespace: 'xyz' }, { name: 'abc', namespace: 'xyz' }],
    [{ name: 'abc', namespace: '' }, { name: 'abc', namespace: null }],
  ]
  const DUPLICATE_ELEMENTS = [...DUPLICATE_NAMES, ['abc', { name: 'abc', namespace: HTML_NS }], [{ name: 'abc' }, { name: 'abc', namespace: HTML_NS }]]
  const DUPLICATE_ATTRIBUTES = [...DUPLICATE_NAMES, ['abc', { name: 'abc', namespace: null }], [{ name: 'abc' }, { name: 'abc', namespace: null }]]

  test('allow and remove lists are exclusive', () => {
    bad({ elements: [], removeElements: [] })
    bad({ attributes: [], removeAttributes: [] })
    bad({ processingInstructions: [], removeProcessingInstructions: [] })
  })

  test('no duplicates', () => {
    for (const names of DUPLICATE_ELEMENTS) {
      bad({ elements: names })
      bad({ removeElements: names })
      bad({ replaceWithChildrenElements: names })
      bad({ elements: [names[0]], replaceWithChildrenElements: [names[1]] })
      bad({ removeElements: [names[0]], replaceWithChildrenElements: [names[1]] })
    }
    for (const names of DUPLICATE_ATTRIBUTES) {
      bad({ attributes: names })
      bad({ removeAttributes: names })
      bad({ attributes: [], elements: [{ name: 'div', attributes: names }] })
      bad({ attributes: [names[0]], elements: [{ name: 'div', removeAttributes: names }] })
      bad({ removeAttributes: [], elements: [{ name: 'div', attributes: names }] })
      bad({ removeAttributes: [], elements: [{ name: 'div', removeAttributes: names }] })
      bad({ attributes: [names[0]], elements: [{ name: 'div', attributes: [names[1]] }] })
      bad({ removeAttributes: [names[0]], elements: [{ name: 'div', attributes: [names[1]] }] })
      bad({ removeAttributes: [names[0]], elements: [{ name: 'div', removeAttributes: [names[1]] }] })
    }
    for (const targets of [['', ''], ['abc', 'abc'], ['abc', { target: 'abc' }], [{ target: 'abc' }, { target: 'abc' }]]) {
      bad({ processingInstructions: targets })
      bad({ removeProcessingInstructions: targets })
    }
    // Elements are identified by name and namespace, not by their attribute lists.
    bad({ elements: ['div', { name: 'div', attributes: [] }] })
    bad({ elements: [{ name: 'div', attributes: ['id'] }], replaceWithChildrenElements: ['div'] })
  })

  test('non-replaceable elements', () => {
    bad({ replaceWithChildrenElements: ['html'] })
    bad({ replaceWithChildrenElements: [{ name: 'svg', namespace: SVG_NS }] })
    bad({ replaceWithChildrenElements: [{ name: 'math', namespace: MATHML_NS }] })
    ok({ replaceWithChildrenElements: ['svg', 'math', { name: 'html', namespace: SVG_NS }] })
  })

  test('local attribute lists against the global ones', () => {
    // Global allow list: local remove lists must be subsets of it.
    ok({ attributes: ['id'], elements: [{ name: 'div', removeAttributes: ['id'] }] })
    bad({ attributes: ['id'], elements: [{ name: 'div', removeAttributes: ['title'] }] })
    ok({ attributes: ['id'], elements: [{ name: 'div', attributes: ['title'], removeAttributes: ['id'] }] })
    // Global remove list: not both local lists.
    bad({ removeAttributes: [], elements: [{ name: 'div', attributes: ['title'], removeAttributes: ['id'] }] })
    bad({ elements: [{ name: 'div', attributes: ['id'], removeAttributes: ['id'] }] })
  })

  test('dataAttributes', () => {
    ok({ attributes: [], dataAttributes: true })
    bad({ removeAttributes: [], dataAttributes: false })
    bad({ dataAttributes: true })
    bad({ attributes: ['data-x'], dataAttributes: true })
    ok({ attributes: ['data-x'], dataAttributes: false })
    bad({ attributes: [], dataAttributes: true, elements: [{ name: 'div', attributes: ['data-x'] }] })
    // "data-" alone isn't a custom data attribute.
    ok({ attributes: ['data-'], dataAttributes: true })
  })

  test('presets', () => {
    expect(() => getSanitizerConfig('other', true)).toThrow(TypeError)
    expect(() => getSanitizerConfig(42, false)).toThrow(TypeError)
    expect(getSanitizerConfig(undefined, false)).toBe(null)
    expect(getSanitizerConfig(null, false)).toEqual(canonicalizeConfig({}, true))
  })
})

describe('built-in configurations', () => {
  test('the safe default', () => {
    const c = sanitizerConfiguration()
    expect(c.comments).toBe(false)
    expect(c.dataAttributes).toBe(false)
    expect(c.javascriptURLs).toBe(false)
    expect(c.processingInstructions).toEqual([])
    expect(c.elements!.some((e) => e.name === 'script')).toBe(false)
    expect(c.elements!.find((e) => e.name === 'a' && e.namespace === HTML_NS)!.attributes!.map((a) => a.name)).toEqual(['href', 'hreflang', 'type'])
    expect(c.elements!.find((e) => e.name === 'foreignObject')!.namespace).toBe(SVG_NS)
    expect(c.elements!.find((e) => e.name === 'mtd')!.attributes!.map((a) => a.name)).toEqual(['columnspan', 'rowspan'])
    expect(c.attributes!.length).toBe(58)
    // Only `elements` and `attributes` lists (sanitizer-removeUnsafe.html "removeUnsafe with default config").
    const after = sanitizerConfiguration()
    removeUnsafe(after)
    expect(after.elements!.length).toBe(c.elements!.length)
    expect(after.attributes!.length).toBe(c.attributes!.length)
    expect('removeElements' in after || 'removeAttributes' in after || 'replaceWithChildrenElements' in after).toBe(false)
  })

  test('remove unsafe on an empty configuration', () => {
    const c = sanitizerConfiguration({})
    expect(removeUnsafe(c)).toBe(true)
    expect(c.removeElements!.map((e) => `${e.namespace} ${e.name}`)).toEqual([
      `${HTML_NS} base`, `${HTML_NS} embed`, `${HTML_NS} frame`, `${HTML_NS} iframe`, `${HTML_NS} object`,
      `${HTML_NS} script`, `${SVG_NS} script`, `${SVG_NS} use`,
    ])
    expect(c.removeAttributes!.length).toBeGreaterThan(80)
    for (const a of c.removeAttributes!) {
      expect(a.name.startsWith('on')).toBe(true)
      expect(a.namespace).toBe(null)
    }
    expect(c.javascriptURLs).toBe(false)
    expect(removeUnsafe(c)).toBe(false)
  })

  test('remove unsafe on allow lists', () => {
    const c = sanitizerConfiguration({
      elements: ['div', 'script', { name: 'use', namespace: SVG_NS }, { name: 'p', attributes: ['onclick', 'id'] }],
      attributes: ['onload', 'title'],
      replaceWithChildrenElements: ['embed'],
    })
    expect(removeUnsafe(c)).toBe(true)
    expect(c.elements!.map((e) => e.name)).toEqual(['div', 'p'])
    expect(c.elements![1]!.attributes).toEqual([{ name: 'id', namespace: null }])
    expect(c.attributes).toEqual([{ name: 'title', namespace: null }])
    expect(c.replaceWithChildrenElements).toEqual([])
  })

  test('safe methods always remove unsafe', () => {
    const c = getSanitizerConfig({ elements: ['script', 'div'], javascriptURLs: true }, true)!
    expect(c.elements!.map((e) => e.name)).toEqual(['div'])
    expect(c.javascriptURLs).toBe(false)
    expect(getSanitizerConfig(undefined, true)!.elements!.length).toBe(sanitizerConfiguration().elements!.length)
  })
})

describe('javascript: URLs', () => {
  test('per the basic URL parser', () => {
    for (const v of ['javascript:alert(1)', 'JaVaScRiPt:x', ' \u0001javascript:x', 'java\tscript:x', 'java\nscript:x', 'javascript:']) {
      expect(containsJavascriptURL(v), v).toBe(true)
    }
    // Not URLs with the javascript scheme: other schemes, no scheme, or the parser fails.
    for (const v of ['', 'https://x/', 'javascript', 'java script:x', ' javascript:x', 'javascript://exa mple/']) {
      expect(containsJavascriptURL(v), v).toBe(false)
    }
  })
})

// ---- Compiled tables vs. the spec's algorithms, transcribed over strings ----

const sameName = (a: { name: string; namespace: string | null }, name: string, ns: string | null) => a.name === name && a.namespace === ns

/** "Get the sanitizer action for an element name". */
function specAction(c: CanonicalConfig, name: string, ns: string | null): number {
  if (c.replaceWithChildrenElements?.some((e) => sameName(e, name, ns))) return 2
  if (c.elements !== undefined) return c.elements.some((e) => sameName(e, name, ns)) ? 0 : 1
  return c.removeElements!.some((e) => sameName(e, name, ns)) ? 1 : 0
}

const NAVIGATING: [string, string, string, string | null][] = [
  ['a', HTML_NS, 'href', null], ['area', HTML_NS, 'href', null], ['form', HTML_NS, 'action', null],
  ['button', HTML_NS, 'formaction', null], ['input', HTML_NS, 'formaction', null],
  ['a', SVG_NS, 'href', null], ['a', SVG_NS, 'href', XLINK_NS],
]

/** "Sanitizer config allows an attribute" (plus the safe methods' unlisted "on*" rule). */
function specAllows(c: CanonicalConfig, name: string, ns: string | null, value: string, el: string, elNs: string | null, dropOn: boolean): boolean {
  const local = c.elements?.find((e) => sameName(e, el, elNs))
  if (local?.removeAttributes?.some((a) => sameName(a, name, ns))) return false
  if (c.attributes !== undefined) {
    if (!c.attributes.some((a) => sameName(a, name, ns)) && !(local?.attributes ?? []).some((a) => sameName(a, name, ns))) {
      if (!name.startsWith('data-') || ns !== null || c.dataAttributes !== true) return false
    }
  } else if (local?.attributes !== undefined) {
    if (!local.attributes.some((a) => sameName(a, name, ns))) return false
  } else {
    if (c.removeAttributes!.some((a) => sameName(a, name, ns))) return false
    if (dropOn && ns === null && name.startsWith('on')) return false
  }
  if (c.javascriptURLs) return true
  if (NAVIGATING.some(([e, en, a, an]) => e === el && en === elNs && a === name && an === ns) && containsJavascriptURL(value)) return false
  if (elNs === MATHML_NS && name === 'href' && (ns === null || ns === XLINK_NS) && containsJavascriptURL(value)) return false
  if (elNs === SVG_NS && ['animate', 'animateTransform', 'set'].includes(el) && name === 'attributeName' && ns === null && (value === 'href' || value === 'xlink:href')) return false
  return true
}

const ELEMENT_NAMES = ['div', 'DIV', 'a', 'b', 'p', 'span', 'svg', 'math', 'path', 'foreignObject', 'foreignobject', 'animate', 'set',
  'mi', 'annotation-xml', 'table', 'td', 'template', 'select', 'option', 'x-custom', 'image', 'img', 'form', 'input']
const NAMESPACES = [HTML_NS, HTML_NS, SVG_NS, MATHML_NS, null, '', 'urn:x']
const ATTR_NAMES = ['href', 'id', 'onclick', 'onerror', 'onfoo', 'data-x', 'data-', 'style', 'xlink:href', 'definitionURL', 'definitionurl',
  'attributeName', 'action', 'formaction', 'encoding', 'xmlns', 'src', 'type', 'title', 'Id']
const ATTR_NS = [null, null, null, XLINK_NS, 'http://www.w3.org/2000/xmlns/', '']

const elementName = fc.oneof(
  fc.constantFrom(...ELEMENT_NAMES),
  fc.record({ name: fc.constantFrom(...ELEMENT_NAMES), namespace: fc.constantFrom(...NAMESPACES) }),
)
const attrName = fc.oneof(
  fc.constantFrom(...ATTR_NAMES),
  fc.record({ name: fc.constantFrom(...ATTR_NAMES), namespace: fc.constantFrom(...ATTR_NS) }),
)
const elementWithAttributes = fc.oneof(
  elementName,
  fc.record(
    { name: fc.constantFrom(...ELEMENT_NAMES), namespace: fc.constantFrom(...NAMESPACES), attributes: fc.array(attrName, { maxLength: 4 }), removeAttributes: fc.array(attrName, { maxLength: 4 }) },
    { requiredKeys: ['name'] },
  ),
)
const list = <T>(item: fc.Arbitrary<T>, maxLength: number) => fc.array(item, { maxLength })
/** Generated configs: one list of each exclusive pair (or neither), so most are valid. */
const configArbitrary = fc
  .tuple(
    fc.oneof(fc.record({ elements: list(elementWithAttributes, 8) }), fc.record({ removeElements: list(elementName, 6) }), fc.constant({})),
    fc.oneof(fc.record({ attributes: list(attrName, 6), dataAttributes: fc.boolean() }), fc.record({ removeAttributes: list(attrName, 6) }), fc.constant({})),
    fc.record({ replaceWithChildrenElements: list(elementName, 4) }, { requiredKeys: [] }),
    fc.record({ comments: fc.boolean(), javascriptURLs: fc.boolean() }, { requiredKeys: [] }),
  )
  .map((parts) => Object.assign({}, ...parts) as Record<string, unknown>)

/** A valid config (or null), as the safe or unsafe methods would get it. */
function tryConfig(raw: unknown, safe: boolean): CanonicalConfig | null {
  try {
    return getSanitizerConfig(raw, safe)
  } catch (e) {
    if (e instanceof TypeError) return null
    throw e
  }
}

/** Every element reachable from the root, template contents included. */
function elements(t: Tree): number[] {
  const out: number[] = []
  const stack = [t.root]
  while (stack.length > 0) {
    const n = stack.pop()!
    for (let c = t.firstChild[n]!; c !== 0; c = t.nextSibling[c]!) {
      if (t.kind[c] !== NodeKind.ELEMENT) continue
      out.push(c)
      stack.push(c)
      const content = t.templateContents(c)
      if (content !== 0) stack.push(content)
    }
  }
  return out
}

describe('compiled config agrees with the spec algorithms', () => {
  test('element actions and attribute filtering on generated trees', () => {
    const b = new TreeBuilder()
    let checked = 0
    fc.assert(
      fc.property(configArbitrary, fc.boolean(), htmlArbitrary, (raw, safe, html) => {
        const c = tryConfig(raw, safe)
        if (c === null) return
        checked++
        const san = new CompiledSanitizer(c, { dropUnlistedEventHandlers: safe })
        // Parse without a sanitizer, then ask the compiled tables about every element and attribute.
        const t = b.parseFragment(html, 'div')
        for (const n of elements(t)) {
          const el = t.localName(n)
          const elNs = NAMESPACE_URI[t.ns[n]!]!
          expect(san.elementAction(t, n), `${elNs} ${el}`).toBe(specAction(c, el, elNs))
          san.filterAttributes(t, n, t.a[n]!, t.b[n]!)
          for (let i = t.a[n]!; i < t.b[n]!; i++) {
            const ns = t.attrNamespace(i)
            const name = t.attrLocalName(i)
            const expected = specAllows(c, name, ns === 0 ? null : NAMESPACE_URI[ns]!, t.attrValue(i), el, elNs, safe)
            expect(!t.attrRemoved(i), `${el} ${name}=${t.attrValue(i)}`).toBe(expected)
          }
        }
      }),
      { numRuns: NUM_RUNS * 5 },
    )
    expect(checked).toBeGreaterThan(NUM_RUNS)
  })

  test('the safe default config, on its own element names', () => {
    const c = getSanitizerConfig(undefined, true)!
    const san = new CompiledSanitizer(c, { dropUnlistedEventHandlers: true })
    const b = new TreeBuilder()
    const t = b.parseFragment('<p title=x id=y dir=rtl><a href="https://x/" hreflang=en onclick=1>a</a><img src=x><svg viewBox="0 0 1 1" viewbox=z><foreignObject width=1><div lang=en></div></foreignObject></svg><math><mo fence=true>x</mo></math></p>')
    const kept: string[] = []
    for (const n of elements(t)) {
      san.filterAttributes(t, n, t.a[n]!, t.b[n]!)
      const attrs = []
      for (let i = t.a[n]!; i < t.b[n]!; i++) if (!t.attrRemoved(i)) attrs.push(t.attrLocalName(i))
      kept.push(`${san.elementAction(t, n)} ${t.localName(n)}[${attrs.join(',')}]`)
    }
    expect(kept).toEqual([
      '0 p[title,dir]', '0 a[href,hreflang]', '1 img[]', '0 svg[viewBox]', '0 math[]', '0 mo[fence]', '0 foreignObject[width]', '0 div[lang]',
    ])
  })
})

describe('builder hooks with generated configs', () => {
  /** Structural checks: links agree, no cycles, nothing removed is reachable, no removed attribute record left visible. */
  function checkTree(t: Tree, san: CompiledSanitizer): void {
    const seen = new Set<number>()
    const stack = [t.root]
    while (stack.length > 0) {
      const p = stack.pop()!
      let prev = 0
      for (let c = t.firstChild[p]!; c !== 0; c = t.nextSibling[c]!) {
        expect(seen.has(c), 'node reachable twice').toBe(false)
        seen.add(c)
        expect(t.parent[c]).toBe(p)
        expect(t.prevSibling[c]).toBe(prev)
        prev = c
        if (t.kind[c] === NodeKind.ELEMENT) {
          expect(san.elementAction(t, c), t.localName(c)).toBe(0)
          stack.push(c)
          const content = t.templateContents(c)
          if (content !== 0) stack.push(content)
        } else if (t.kind[c] === NodeKind.COMMENT) {
          expect(san.comments).toBe(true)
        } else if (t.kind[c] === NodeKind.PROCESSING_INSTRUCTION) {
          expect(san.allowsProcessingInstruction(t, c)).toBe(true)
        }
      }
      expect(t.lastChild[p]).toBe(prev)
    }
  }

  test('sanitized parses are well-formed trees of allowed nodes', () => {
    const b = new TreeBuilder()
    fc.assert(
      fc.property(configArbitrary, fc.boolean(), htmlArbitrary, fc.constantFrom('div', 'body', 'html', 'table', 'template', 'svg path', 'math mi', 'select'), (raw, safe, html, context) => {
        const c = tryConfig(raw, safe)
        if (c === null) return
        const san = new CompiledSanitizer(c, { dropUnlistedEventHandlers: safe })
        checkTree(b.parseFragment(html, context, { sanitizer: san }), san)
      }),
      { numRuns: NUM_RUNS * 5 },
    )
  })

  /**
   * The tree under the root as indented lines, with HTML elements named in
   * `unwrap` replaced by their children (or dropped with them, if `drop`) and
   * adjacent text merged (a sanitized parse appends to the text before a
   * replaced element; unwrapping a DOM leaves separate text nodes).
   */
  function shape(t: Tree, names: ReadonlySet<string>, drop: boolean): string {
    const out: string[] = []
    const walk = (parent: number, depth: number) => {
      const pad = '  '.repeat(depth)
      let text: string | null = null
      const flush = () => {
        if (text !== null) out.push(`${pad}"${text}"`)
        text = null
      }
      const visit = (p: number) => {
        for (let c = t.firstChild[p]!; c !== 0; c = t.nextSibling[c]!) {
          const k = t.kind[c]
          if (k === NodeKind.TEXT) {
            text = (text ?? '') + t.data(c)
            continue
          }
          if (k === NodeKind.ELEMENT && t.ns[c] === 1 && names.has(t.localName(c))) {
            if (!drop) visit(c)
            continue
          }
          flush()
          if (k !== NodeKind.ELEMENT) {
            out.push(`${pad}#${k} ${t.data(c)}`)
            continue
          }
          out.push(`${pad}<${t.ns[c]} ${t.localName(c)}>`)
          walk(c, depth + 1)
          const content = t.templateContents(c)
          if (content !== 0) {
            out.push(`${pad}  content`)
            walk(content, depth + 2)
          }
        }
      }
      visit(parent)
      flush()
    }
    walk(t.root, 0)
    return out.join('\n')
  }

  // Replacing an element that is neither special nor in scope-related lists
  // with its children, or removing a void element, gives the tree that
  // unwrapping (deleting) it after the parse would. (Not so for special
  // elements: the adoption agency then moves content differently, e.g.
  // `<b><div><section>Text</b>after`; that's what the WPT cases cover.)
  for (const [key, names, drop] of [
    ['replaceWithChildrenElements', ['span', 'x-custom', 'font'], false],
    ['replaceWithChildrenElements', ['b', 'a', 'nobr'], false],
    ['removeElements', ['img', 'br', 'input', 'hr'], true],
    ['removeElements', ['span', 'b', 'a'], true],
  ] as const) {
    test(`${key} ${names.join(' ')} matches ${drop ? 'deleting' : 'unwrapping'} after the parse`, () => {
      const b = new TreeBuilder()
      const set = new Set<string>(names)
      const san = new CompiledSanitizer(getSanitizerConfig({ [key]: names }, false)!)
      fc.assert(
        fc.property(htmlArbitrary, fc.constantFrom(...names), (raw, name) => {
          // Make the chosen element common: it takes over some generic tags.
          const html = raw.replace(/<(\/?)(div|p|span)\b/gi, (_, slash: string) => `<${slash}${name}`)
          const expected = shape(b.parseFragment(html, 'div'), set, drop)
          expect(shape(b.parseFragment(html, 'div', { sanitizer: san }), new Set(), drop), html).toBe(expected)
        }),
        { numRuns: NUM_RUNS * 3 },
      )
    })
  }

  test('html and body start tags merge only allowed attributes, and removed ones don\'t block them', () => {
    // A sanitizer that removes attributes by value, which the built-in rules only do for URLs.
    const byValue: ParserSanitizer = {
      comments: true,
      elementAction: () => 0,
      allowsProcessingInstruction: () => true,
      filterAttributes(t, _n, first, end) {
        for (let i = first; i < end; i++) if (t.attrValue(i) === 'bad') t.attrs[i * ATTR_STRIDE + 4]! |= ATTR_REMOVED
      },
    }
    const t = new TreeBuilder().parseFragment('<body title=bad lang=en><p><body title=ok lang=fr dir=bad id=x>', 'html', { sanitizer: byValue })
    expect(dumpArena(t)).toBe(['| <head>', '| <body>', '|   id="x"', '|   lang="en"', '|   title="ok"', '|   <p>'].join('\n'))
  })

  test('a config that keeps everything gives the unsanitized tree', () => {
    const b = new TreeBuilder()
    const keepAll = new CompiledSanitizer(getSanitizerConfig({}, false)!)
    fc.assert(
      fc.property(htmlArbitrary, (html) => {
        const plain = dumpArena(b.parseFragment(html, 'div'))
        expect(dumpArena(b.parseFragment(html, 'div', { sanitizer: keepAll }))).toBe(plain)
      }),
      { numRuns: NUM_RUNS },
    )
  })
})
