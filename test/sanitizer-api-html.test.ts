// WPT sanitizer-api .html tests that can be checked without a live DOM,
// ported to the public API: setHTML -> createSanitizer(c).sanitize,
// setHTMLUnsafe -> createSanitizer(c).sanitizeUnsafe, `new Sanitizer(c)` ->
// createSanitizer(c) (throws on an invalid config), a div context -> 'body'
// (it parses the same), and DOM inspection -> the output string or its
// reparse. Not ported: tests of
// the Sanitizer class (get(), modifiers, removeUnsafe(), immutability),
// document parsing (parseHTML, XML documents), custom elements, declarative
// shadow roots, form owners, Trusted Types, and live animation/loading.
// (The html5lib-format cases inside .html runners are in
// test/sanitizer-api-wpt.test.ts.)

import { describe, expect, test } from 'vitest'
import { createSanitizer, type PureSanitizerConfig, type SanitizeOptions } from '../src/index.ts'
import { sanitizerConfiguration } from '../src/sanitize/index.ts'
import { TreeBuilder, dumpArena } from '../src/tree/index.ts'

const HTML_NS = 'http://www.w3.org/1999/xhtml'
const SVG_NS = 'http://www.w3.org/2000/svg'
const MATHML_NS = 'http://www.w3.org/1998/Math/MathML'

const safe = (html: string, config?: unknown) => createSanitizer(config as PureSanitizerConfig).sanitize(html)
const unsafe = (html: string, config?: unknown) => createSanitizer(config as PureSanitizerConfig).sanitizeUnsafe(html)
/** `new Sanitizer(c)`'s configuration, as a plain config (the WPT passes Sanitizer objects). */
const sanitizerObject = (c?: unknown) => sanitizerConfiguration(c) as unknown

describe('sanitizer-boolean-defaults.html', () => {
  test('comments', () => {
    const tryUnsafe = (c?: unknown) => unsafe('<!--bla-->', c).includes('<!--')
    const trySafe = (c?: unknown) => safe('<!--bla-->', c).includes('<!--')
    expect(tryUnsafe()).toBe(true)
    expect(trySafe()).toBe(false)
    expect(tryUnsafe({})).toBe(true)
    expect(trySafe({})).toBe(false)
    expect(tryUnsafe({ comments: true })).toBe(true)
    expect(trySafe({ comments: true })).toBe(true)
    expect(tryUnsafe({ comments: false })).toBe(false)
    expect(trySafe({ comments: false })).toBe(false)
  })

  test('data attributes', () => {
    const tryUnsafe = (c?: unknown) => unsafe("<div data-foo='bar'>", c).includes('data-foo')
    const trySafe = (c?: unknown) => safe("<div data-foo='bar'>", c).includes('data-foo')
    expect(tryUnsafe()).toBe(true)
    expect(trySafe()).toBe(false)
    expect(tryUnsafe({})).toBe(true)
    expect(trySafe({})).toBe(true)
    expect(tryUnsafe({ attributes: [], dataAttributes: true })).toBe(true)
    expect(trySafe({ attributes: [], dataAttributes: true })).toBe(true)
    expect(tryUnsafe({ attributes: [], dataAttributes: false })).toBe(false)
    expect(trySafe({ attributes: [], dataAttributes: false })).toBe(false)
    expect(tryUnsafe({ attributes: [] })).toBe(true)
    expect(trySafe({ attributes: [] })).toBe(false)
  })

  test('javascript URLs', () => {
    const tryUnsafe = (c?: unknown) => unsafe("<a href='javascript:alert(1)'>", c).includes('javascript:')
    const trySafe = (c?: unknown) => safe("<a href='javascript:alert(1)'>", c).includes('javascript:')
    expect(tryUnsafe()).toBe(true)
    expect(trySafe()).toBe(false)
    expect(tryUnsafe(sanitizerObject())).toBe(false)
    expect(trySafe(sanitizerObject())).toBe(false)
    expect(tryUnsafe({})).toBe(true)
    expect(trySafe({})).toBe(false)
    expect(tryUnsafe(sanitizerObject({}))).toBe(true)
    expect(trySafe(sanitizerObject({}))).toBe(false)
    for (const c of [{ javascriptURLs: true }, sanitizerObject({ javascriptURLs: true })]) {
      expect(tryUnsafe(c)).toBe(true)
      expect(trySafe(c)).toBe(false)
    }
    for (const c of [{ javascriptURLs: false }, sanitizerObject({ javascriptURLs: false })]) {
      expect(tryUnsafe(c)).toBe(false)
      expect(trySafe(c)).toBe(false)
    }
  })
})

describe('sanitizer-svg-animate.html (is attributeName kept?)', () => {
  const config = {
    elements: [{ name: 'svg', namespace: SVG_NS }, { name: 'a', namespace: SVG_NS }, { name: 'set', namespace: SVG_NS }],
    attributes: ['href', 'hreflang', 'xlink:href', 'xmlns:zlink', 'attributeName', 'to', 'begin'],
  }
  // [input, setHTML, setHTMLUnsafe]: "remove" drops attributeName; "inert" and "animate" keep it.
  const CASES: [string, string, string][] = [
    ['<svg><a href="about:blank"><set attributeName="href" to="https://example.org/" begin="0s">', 'remove', 'animate'],
    ['<svg ><a href="about:blank"><set attributeName="xlink:href" to="https://example.org/" begin="0s">', 'remove', 'inert'],
    ['<svg><a href="about:blank" hreflang="en"><set attributeName="hreflang" to="https://example.org/" begin="0s">', 'inert', 'inert'],
    ['<svg><a href="about:blank"><set attributeName="xref" to="https://example.org/" begin="0s">', 'inert', 'inert'],
    ['<svg><a href="about:blank"><set attributeName="ylink:href" to="https://example.org/" begin="0s">', 'remove', 'inert'],
    ['<svg><a xmlns:zlink="https://www.w3.org/1999/xlink" href="about:blank"><set attributeName="zlink:href" to="https://example.org/" begin="0s">', 'remove', 'inert'],
    ['<svg xmlns:zlink="https://www.w3.org/1999/xlink"><a href="about:blank"><set attributeName="zlink:href" to="https://example.org/" begin="0s">', 'remove', 'inert'],
    ['<svg><a xmlns:zlink="https://www.w3.org/1999/xlink" xlink:href="about:blank"><set attributeName="zlink:href" to="https://example.org/" begin="0s">', 'remove', 'inert'],
    ['<svg xmlns:zlink="https://www.w3.org/1999/xlink"><a xlink:href="about:blank"><set attributeName="zlink:href" to="https://example.org/" begin="0s">', 'remove', 'inert'],
    ['<svg><a href="about:blank"><set attributeName="xlink:href:x" to="https://example.org/" begin="0s">', 'inert', 'inert'],
    ['<svg xmlns:xlink="http://www.w3.org/1999/xlink"><a id="foo"><set attributeName="xlink:href:x" to="javascript:alert()" begin="0s"></set></a></svg>', 'inert', 'inert'],
  ]
  for (const [input, safeExpect, unsafeExpect] of CASES) {
    for (const [method, run, expectation] of [['setHTML', safe, safeExpect], ['setHTMLUnsafe', unsafe, unsafeExpect]] as const) {
      test(`${method} ${input}`, () => {
        const kept = run(input, config).includes('attributeName=')
        expect(kept).toBe(expectation !== 'remove')
      })
    }
  }
})

describe('sethtml-context.tentative.html', () => {
  test('benign context', () => {
    // A div parses like body.
    expect(createSanitizer().sanitize('abc', { context: 'body' })).toBe('abc')
    expect(createSanitizer().sanitizeUnsafe('abc', { context: 'body' })).toBe('abc')
  })
  test('script context', () => {
    // Deviation (decided): SanitizeOptions.context is a closed list without
    // script (setHTML does nothing there; setHTMLUnsafe would insert "abc"
    // into the script, and script text is never sanitizer output).
    const script = { context: 'script' } as unknown as SanitizeOptions
    expect(() => createSanitizer().sanitize('abc', script)).toThrow(TypeError)
    expect(() => createSanitizer().sanitizeUnsafe('abc', script)).toThrow(TypeError)
  })
  // svg:script and prefixed (x:script) contexts: not in the list either.
})

describe('sethtml-noscript.html', () => {
  const input = '<noscript><p>x</noscript>y'
  const b = new TreeBuilder()
  test('noscript is parsed as raw text (scripting on)', () => {
    // The serializer keeps noscript text only without "<", "&" or CR, so it
    // means the same with scripting on and off (section 4): the raw text
    // child the WPT test looks for is dropped, the rest is as expected.
    for (const out of [unsafe(input), unsafe(input, {}), safe(input, { elements: ['noscript'] })]) {
      expect(out).toBe('<noscript></noscript>y')
    }
    expect(dumpArena(b.parseFragment(unsafe(input), 'div'))).toBe('| <noscript>\n| "y"')
  })
  test('setHTML removes noscript with its raw text content by default', () => {
    expect(safe(input)).toBe('y')
  })
})

describe('sethtml-replace-with-children.html', () => {
  for (const run of [safe, unsafe]) {
    test(`children of a replaced element (${run === safe ? 'setHTML' : 'setHTMLUnsafe'})`, () => {
      expect(run('<div><span id="child">text</span></div>', { replaceWithChildrenElements: ['div'] })).toBe('<span id="child">text</span>')
    })
    test(`a declarative shadow root inside a replaced element (${run === safe ? 'setHTML' : 'setHTMLUnsafe'})`, () => {
      const out = run('<div><span id="child">text</span><template shadowrootmode="open"><p>dsd</p></template></div>', {
        replaceWithChildrenElements: ['div'],
      })
      expect(out).toContain('<span id="child">text</span>')
      // No shadow roots here: the template stays a plain template.
      if (run === unsafe) expect(out).toContain('<template shadowrootmode="open"><p>dsd</p></template>')
    })
  }
  test('a custom element inside a replaced element', () => {
    expect(unsafe('<div><replaced-child-ce></replaced-child-ce></div>', {
      elements: ['replaced-child-ce'],
      replaceWithChildrenElements: ['div'],
    })).toBe('<replaced-child-ce></replaced-child-ce>')
  })
  test('a custom element inside a foster-parented replaced element', () => {
    expect(unsafe('<table><div><replaced-child-ce></replaced-child-ce></div><td>cell</td></table>', {
      elements: ['replaced-child-ce', 'table', 'tbody', 'tr', 'td'],
      replaceWithChildrenElements: ['div'],
    })).toBe('<replaced-child-ce></replaced-child-ce><table><tbody><tr><td>cell</td></tr></tbody></table>')
  })
})

describe('sanitizer-inert-document.html (as output)', () => {
  test('setHTML drops the handler; setHTMLUnsafe with removeElements drops the img', () => {
    expect(safe('<img src="data:image/png," onerror="globalThis.failsafe(\'x\')">')).toBe('')
    expect(safe('<img src="data:image/png," onerror="x">', { elements: ['img'], attributes: ['src'] })).toBe('<img src="data:image/png,">')
    expect(unsafe('<img src="data:image/png," onerror="globalThis.failunsafe()">', { removeElements: ['img'] })).toBe('')
    expect(safe('<img src="/x">', { removeElements: ['img'] })).toBe('')
  })
})

describe('sanitizer-config.html (validity: createSanitizer throws TypeError)', () => {
  const bad = (c: unknown) => {
    expect(() => createSanitizer(c as PureSanitizerConfig), JSON.stringify(c)).toThrow(TypeError)
  }
  const DUPLICATE_NAMES: [unknown, unknown][] = [
    ['', ''],
    ['abc', 'abc'],
    ['data-xyz', 'data-xyz'],
    ['abc', { name: 'abc' }],
    [{ name: 'abc', namespace: 'xyz' }, { name: 'abc', namespace: 'xyz' }],
    [{ name: 'abc', namespace: '' }, { name: 'abc', namespace: null }],
  ]
  const DUPLICATE_ELEMENT_NAMES = [...DUPLICATE_NAMES, ['abc', { name: 'abc', namespace: HTML_NS }], [{ name: 'abc' }, { name: 'abc', namespace: HTML_NS }]]
  const DUPLICATE_ATTRIBUTE_NAMES = [...DUPLICATE_NAMES, ['abc', { name: 'abc', namespace: null }], [{ name: 'abc' }, { name: 'abc', namespace: null }]]
  const DUPLICATE_TARGETS = [['', ''], ['abc', 'abc'], ['data-xyz', 'data-xyz'], ['abc', { target: 'abc' }], [{ target: 'abc' }, { target: 'abc' }]]
  const NON_REPLACEABLE_ELEMENTS = ['html', { name: 'html', namespace: HTML_NS }, { name: 'svg', namespace: SVG_NS }, { name: 'math', namespace: MATHML_NS }]

  test('constructor', () => {
    // null: WebIDL reads it as an empty dictionary ("Sanitizer constructor with null as config").
    for (const c of [undefined, {}, null as unknown as PureSanitizerConfig]) {
      const s = createSanitizer(c)
      expect(s.sanitize('<b>x</b>')).toBe('<b>x</b>')
      expect(s.sanitizeUnsafe('<b>x</b>')).toBe('<b>x</b>')
    }
    // Deviation (rule 4): unknown keys throw.
    bad({ testConfig: [1, 2, 3], attr: ['test', 'i', 'am'] })
  })
  test('exclusive lists', () => {
    bad({ elements: [], removeElements: [] })
    bad({ attributes: [], removeAttributes: [] })
    bad({ processingInstructions: [], removeProcessingInstructions: [] })
  })
  test('no duplicates', () => {
    for (const names of DUPLICATE_ELEMENT_NAMES) {
      bad({ elements: names })
      bad({ removeElements: names })
      bad({ replaceWithChildrenElements: names })
      bad({ elements: [names[0]], replaceWithChildrenElements: [names[1]] })
      bad({ removeElements: [names[0]], replaceWithChildrenElements: [names[1]] })
    }
    for (const names of DUPLICATE_ATTRIBUTE_NAMES) {
      bad({ attributes: names })
      bad({ removeAttributes: names })
      bad({ attributes: [], elements: [{ name: 'div', attributes: names }] })
      bad({ attributes: [], elements: [{ name: 'div', removeAttributes: names }] })
      bad({ attributes: [names[0]], elements: [{ name: 'div', attributes: [names[1]] }] })
      bad({ removeAttributes: [], elements: [{ name: 'div', attributes: names }] })
      bad({ removeAttributes: [], elements: [{ name: 'div', removeAttributes: names }] })
      bad({ removeAttributes: [names[0]], elements: [{ name: 'div', attributes: [names[1]] }] })
      bad({ removeAttributes: [names[0]], elements: [{ name: 'div', removeAttributes: [names[1]] }] })
    }
    for (const targets of DUPLICATE_TARGETS) {
      bad({ processingInstructions: targets })
      bad({ removeProcessingInstructions: targets })
    }
  })
  test('non-replaceable elements', () => {
    for (const e of NON_REPLACEABLE_ELEMENTS) bad({ replaceWithChildrenElements: [e] })
  })
  test('local attribute lists', () => {
    bad({ attributes: ['class'], elements: [{ name: 'div', removeAttributes: ['title'] }] })
    bad({ attributes: [], dataAttributes: true, elements: [{ name: 'div', attributes: ['data-foo'] }] })
    bad({ attributes: [], dataAttributes: true, elements: [{ name: 'div', attributes: [{ name: 'data-bar', namespace: null }] }] })
    bad({ attributes: ['data-bar'], dataAttributes: true })
    bad({ attributes: [{ name: 'data-foo', namespace: null }], dataAttributes: true })
    bad({ removeAttributes: [], elements: [{ name: 'div', attributes: [], removeAttributes: [] }] })
    bad({ removeAttributes: [], dataAttributes: true })
    bad({ removeAttributes: [], dataAttributes: false })
  })
})
