// The public API (src/index.ts; docs/ARCHITECTURE.md section 7): the two
// factories, every `$` extension, every rule that throws, per-element rules
// beating global ones, JSON round trips of configs, and the mXSS regressions
// through createSanitizer. Generated properties are test/api-properties.test.ts.

import { describe, expect, test } from 'vitest'
import { createSanitizer, createUnsafeSanitizer, type PureSanitizerConfig, type Sanitizer } from '../src/index.ts'
import * as api from '../src/index.ts'
import { TreeBuilder, dumpArena } from '../src/tree/index.ts'
import { MXSS, executable } from './support/mxss.ts'

const SVG_NS = 'http://www.w3.org/2000/svg'
const XLINK_NS = 'http://www.w3.org/1999/xlink'

const b = new TreeBuilder()

/** Throws a TypeError in both factories (or only the safe one). */
function bad(config: unknown, which: 'both' | 'safe' = 'both') {
  const c = config as PureSanitizerConfig
  expect(() => createSanitizer(c), JSON.stringify(config)).toThrow(TypeError)
  if (which === 'both') expect(() => createUnsafeSanitizer(c), JSON.stringify(config)).toThrow(TypeError)
  else expect(() => createUnsafeSanitizer(c), JSON.stringify(config)).not.toThrow()
}

describe('factories', () => {
  test('the main entry exports only the sanitizer API', () => {
    expect(Object.keys(api).sort()).toEqual(['createSanitizer', 'createUnsafeSanitizer'])
  })

  test('isSafe, and a sanitizer is frozen', () => {
    const s = createSanitizer()
    const u = createUnsafeSanitizer()
    expect(s.isSafe).toBe(true)
    expect(u.isSafe).toBe(false)
    expect(Object.isFrozen(s)).toBe(true)
    expect(() => {
      ;(s as { isSafe: boolean }).isSafe = false
    }).toThrow(TypeError)
  })

  test('createSanitizer() is the safe default; createUnsafeSanitizer() only parses and re-serializes', () => {
    const html = '<p onclick="x()" class=c>a<script>alert(1)</script><a href="javascript:x">b</a><!--c--><custom-el>d</custom-el></p>'
    expect(createSanitizer().sanitize(html)).toBe('<p>a<a>b</a></p>')
    expect(createSanitizer('default').sanitize(html)).toBe('<p>a<a>b</a></p>')
    expect(createUnsafeSanitizer().sanitize(html)).toBe(html.replace('class=c', 'class="c"').replace('onclick="x()" class="c"', 'onclick="x()" class="c"'))
    // {} keeps everything in both families, minus "remove unsafe" in the safe one.
    expect(createUnsafeSanitizer({}).sanitize(html)).toBe(createUnsafeSanitizer().sanitize(html))
    expect(createSanitizer({}).sanitize(html)).toBe('<p class="c">a<a>b</a><custom-el>d</custom-el></p>')
    expect(createSanitizer({ comments: true }).sanitize(html)).toBe('<p class="c">a<a>b</a><!--c--><custom-el>d</custom-el></p>')
    // The unsafe 'default' is the default config without "remove unsafe" (which it already satisfies).
    expect(createUnsafeSanitizer('default').sanitize(html)).toBe('<p>a<a>b</a></p>')
  })

  test('presets and argument types', () => {
    bad('other')
    bad('Default')
    bad(42)
    bad([])
    bad(true)
    expect(() => createSanitizer().sanitize(42 as unknown as string)).toThrow(TypeError)
    expect(() => createSanitizer().sanitize(null as unknown as string)).toThrow(TypeError)
  })

  test('context', () => {
    const s = createSanitizer()
    expect(s.sanitize('<td>x</td>')).toBe('x')
    expect(s.sanitize('<td>x</td>', { context: 'tr' })).toBe('<td>x</td>')
    expect(s.sanitize('<td>x</td>', { context: 'TR' })).toBe('<td>x</td>')
    expect(s.sanitize('a<b>c', { context: 'textarea' })).toBe('a&lt;b&gt;c')
    expect(s.sanitize('x', { context: 'script' })).toBe('')
    expect(createUnsafeSanitizer().sanitize('x', { context: 'script' })).toBe('')
    expect(s.sanitize('x', { context: 'br' })).toBe('')
    expect(s.sanitize('x', {})).toBe('x')
    for (const context of ['', ' div', 'div ', 'svg path', 'a/b', '1a', 'a>', 'a\0']) {
      expect(() => s.sanitize('x', { context }), JSON.stringify(context)).toThrow(TypeError)
    }
    expect(() => s.sanitize('x', { context: 1 as unknown as string })).toThrow(TypeError)
  })

  test('sanitizers share nothing per call', () => {
    const a = createSanitizer({ elements: ['b'] })
    const c = createSanitizer({ elements: ['i'] })
    // Unlisted elements are removed with their contents (the spec's answer).
    expect(a.sanitize('<b>1</b><i>2</i>')).toBe('<b>1</b>')
    expect(c.sanitize('<b>1</b><i>2</i>', { context: 'p' })).toBe('<i>2</i>')
    expect(a.sanitize('<b>1</b><i>2</i>')).toBe('<b>1</b>')
  })
})

describe('unknown keys throw, at every level (rule 4)', () => {
  test('spec levels', () => {
    bad({ elementz: [] })
    bad({ elements: [{ name: 'a', attribute: [] }] })
    bad({ elements: [{ name: 'a', attributes: [{ name: 'href', ns: null }] }] })
    bad({ elements: [{ name: 'a', removeAttributes: [{ name: 'href', $value: { type: 'url' } }] }] })
    bad({ removeElements: [{ name: 'a', attributes: [] }] })
    bad({ removeElements: [{ name: 'a', $setAttributes: {} }] })
    bad({ replaceWithChildrenElements: [{ name: 'a', x: 1 }] })
    bad({ attributes: [{ name: 'a', value: 1 }] })
    bad({ removeAttributes: [{ name: 'a', $value: { type: 'exact', allow: [] } }] })
    bad({ processingInstructions: [{ target: 'x', data: 'y' }] })
    bad({ removeProcessingInstructions: [{ name: 'x' }] })
    bad({ $url: {} })
    bad({ $value: {} })
    bad({ $setAttributes: {} })
  })

  test('extension levels', () => {
    bad({ $urls: { scheme: ['https'] } })
    bad({ attributes: [{ name: 'href', $value: { type: 'url', host: ['a.com'] } }] })
    bad({ attributes: [{ name: 'class', $value: { type: 'tokens', allow: [], deny: [] } }] })
    bad({ attributes: [{ name: 'title', $value: { type: 'exact', allow: [], schemes: [] } }] })
    bad({ attributes: [{ name: 'style', $value: { type: 'style', properties: [], url: {} } }] })
    bad({ attributes: [{ name: 'style', $value: { type: 'style', properties: [], urls: { host: [] } } }] })
  })

  test('a known key with undefined is absent', () => {
    expect(createSanitizer({ elements: undefined, $urls: undefined } as unknown as PureSanitizerConfig).sanitize('<b>x</b>')).toBe('<b>x</b>')
  })
})

describe('extension validation (TypeError)', () => {
  test('$value', () => {
    for (const $value of [null, 'url', [], { type: 'regex', allow: [] }, { allow: [] }, { type: 'exact' }, { type: 'tokens', allow: 'a' },
      { type: 'tokens', allow: [1] }, { type: 'exact', allow: [/x/] }, { type: 'url', schemes: 'https' },
      { type: 'url', schemes: ['https:'] }, { type: 'url', relative: 1 }, { type: 'url', protocolRelative: 'no' }]) {
      bad({ attributes: [{ name: 'href', $value }] })
    }
  })

  test("type 'style' only on the style attribute", () => {
    bad({ attributes: [{ name: 'title', $value: { type: 'style', properties: [] } }] })
    bad({ attributes: [{ name: 'style', namespace: XLINK_NS, $value: { type: 'style', properties: [] } }] })
    bad({ elements: [{ name: 'p', attributes: [{ name: 'data-style', $value: { type: 'style', properties: [] } }] }] })
    expect(() => createSanitizer({ attributes: [{ name: 'style', namespace: '', $value: { type: 'style', properties: [] } }] })).not.toThrow()
  })

  test('style policies', () => {
    const style = (v: unknown) => ({ attributes: [{ name: 'style', $value: { type: 'style', ...(v as object) } }] })
    bad(style({}))
    bad(style({ properties: 'color' }))
    bad(style({ properties: ['Color'] }))
    bad(style({ properties: ['color:'] }))
    bad(style({ properties: ['--'] }))
    bad(style({ properties: { color: 'red' } }))
    bad(style({ properties: { color: [1] } }))
    bad(style({ properties: [], important: 'yes' }))
    expect(() => createSanitizer(style({ properties: ['color', '--Custom', '-webkit-box'], important: false }) as PureSanitizerConfig)).not.toThrow()
  })

  test('hosts must be hosts', () => {
    for (const h of ['example.com/', 'example.com:8080', 'example.com:443', 'a@example.com', '', '*', '*.', 'exa mple.com', '*.*.example.com',
      '//example.com', 'https://example.com', 'example.com?x', 'example.com#x', 'a\\b']) {
      bad({ $urls: { hosts: [h] } })
    }
    expect(() => createSanitizer({ $urls: { hosts: ['example.com', 'example.com.', '*.example.com', 'xn--bcher-kva.example', '127.0.0.1', '[::1]'] } })).not.toThrow()
  })

  test('schemes and hosts are canonicalized, not rejected', () => {
    const s = createSanitizer({ elements: [{ name: 'a', attributes: [{ name: 'href', $value: { type: 'url', schemes: ['HTTPS'],
      hosts: ['WWW.Example.COM', '*.Bücher.example', '0x7f.1'] } }] }] })
    for (const url of ['https://www.example.com/', 'https://a.xn--bcher-kva.example/', 'https://127.0.0.1/']) {
      expect(s.sanitize(`<a href="${url}">x</a>`), url).toBe(`<a href="${url}">x</a>`)
    }
    expect(s.sanitize('<a href="https://bücher.example/">x</a>')).toBe('<a>x</a>')
  })

  test("'javascript' in schemes: ignored by the safe factory, like javascriptURLs", () => {
    const html = '<a href="javascript:x()">a</a><a href="https://x/">b</a><img src="javascript:y">'
    const policy = { schemes: ['https', 'javascript'] }
    expect(createSanitizer({ elements: ['a', 'img'], attributes: ['href', 'src'], $urls: policy }).sanitize(html))
      .toBe('<a>a</a><a href="https://x/">b</a><img>')
    expect(createSanitizer({ elements: [{ name: 'a', attributes: [{ name: 'href', $value: { type: 'url', schemes: ['javascript'] } }] }] })
      .sanitize(html)).toBe('<a>a</a><a>b</a>')
    const u = createUnsafeSanitizer({ elements: [{ name: 'a', attributes: [{ name: 'href', $value: { type: 'url', schemes: ['javascript'] } }] }] })
    expect(u.sanitize('<a href="javascript:x()">a</a><a href="https://x/">b</a>')).toBe('<a href="javascript:x()">a</a><a>b</a>')
  })

  test('null is an empty config, as in WebIDL', () => {
    expect(createSanitizer(null as unknown as PureSanitizerConfig).sanitize('<b onclick=x()>a</b><script>y</script>')).toBe(createSanitizer({}).sanitize('<b onclick=x()>a</b><script>y</script>'))
    expect(createUnsafeSanitizer(null as unknown as PureSanitizerConfig).sanitize('<b onclick=x()>a</b>')).toBe('<b onclick="x()">a</b>')
  })

  test('$setAttributes', () => {
    const set = (v: unknown) => ({ elements: [{ name: 'a', $setAttributes: v }] })
    bad(set(null))
    bad(set([]))
    bad(set('rel=x'))
    bad(set({ rel: 1 }))
    bad(set({ 'a b': 'x' }))
    bad(set({ '': 'x' }))
    bad(set({ 'x"': 'x' }))
    bad(set({ '1x': 'x' }))
    bad(set({ rel: 'a', REL: 'b' }))
    // Outside "remove unsafe": only the unsafe factory sets them.
    bad(set({ onclick: 'x()' }), 'safe')
    bad(set({ ONLOAD: 'x()' }), 'safe')
    bad(set({ href: 'javascript:x()' }), 'safe')
    bad(set({ href: ' \tJava\nScript:x()' }), 'safe')
    bad(set({ title: 'javascript:x' }), 'safe')
    bad({ elements: [{ name: 'set', namespace: SVG_NS, $setAttributes: { attributeName: 'href' } }] }, 'safe')
    bad({ elements: [{ name: 'set', namespace: SVG_NS, $setAttributes: { attributeName: 'x:href' } }] }, 'safe')
  })

  test('spec validity still applies around extensions', () => {
    // The same attribute twice in one list, with or without $value.
    bad({ attributes: ['class', { name: 'class', $value: { type: 'tokens', allow: ['a'] } }] })
    // Global and per-element without any $value: the spec's intersection rule.
    bad({ attributes: ['class'], elements: [{ name: 'p', attributes: ['class'] }] })
    bad({ attributes: ['data-x'], dataAttributes: true })
  })
})

describe('$value: exact', () => {
  const s = createSanitizer({
    elements: ['p', 'span'],
    attributes: ['title', { name: 'dir', $value: { type: 'exact', allow: ['ltr', 'rtl'] } }, { name: 'lang', $value: { type: 'exact', allow: ['en', 'en-*', '*-x-*'] } }],
  })
  test('whole value, exact or glob', () => {
    expect(s.sanitize('<p dir=ltr>a</p><p dir=LTR>b</p><p dir=" ltr">c</p>')).toBe('<p dir="ltr">a</p><p>b</p><p>c</p>')
    expect(s.sanitize('<p lang=en>1</p><p lang=en-GB>2</p><p lang=fr>3</p><p lang=en->4</p><p lang=xen-GB>5</p>'))
      .toBe('<p lang="en">1</p><p lang="en-GB">2</p><p>3</p><p lang="en-">4</p><p>5</p>')
    expect(s.sanitize('<p lang=a-x-b>1</p><p lang=-x->2</p><p lang=a-x>3</p><p lang="a-x-b-x-c">4</p>'))
      .toBe('<p lang="a-x-b">1</p><p lang="-x-">2</p><p>3</p><p lang="a-x-b-x-c">4</p>')
    // Matched on the decoded value.
    expect(s.sanitize('<p dir="&#108;tr">a</p>')).toBe('<p dir="ltr">a</p>')
  })
  test('globs are linear', () => {
    const g = createSanitizer({ attributes: [{ name: 'title', $value: { type: 'exact', allow: ['*a*a*a*a*a*a*a*a*a*a*b'] } }] })
    const t0 = performance.now()
    expect(g.sanitize(`<p title="${'a'.repeat(100_000)}">x</p>`)).toBe('<p>x</p>')
    expect(performance.now() - t0).toBeLessThan(2000)
  })
})

describe('$value: tokens', () => {
  const s = createSanitizer({
    elements: ['p', { name: 'a', attributes: ['href', { name: 'rel', $value: { type: 'tokens', allow: ['nofollow', 'noopener', 'noreferrer'] } }] }],
    attributes: [{ name: 'class', $value: { type: 'tokens', allow: ['lead', 'lang-*', '*-muted'] } }],
  })
  test('keeps matching tokens, normalizes whitespace, drops the attribute when none are left', () => {
    expect(s.sanitize('<p class="lead  x lang-js\ttext-muted\n">a</p>')).toBe('<p class="lead lang-js text-muted">a</p>')
    expect(s.sanitize('<p class="x y">a</p><p class="">b</p><p class="  ">c</p>')).toBe('<p>a</p><p>b</p><p>c</p>')
    expect(s.sanitize('<p class="lead">a</p>')).toBe('<p class="lead">a</p>')
    expect(s.sanitize('<a href="/x" rel="noopener evil nofollow">a</a>')).toBe('<a href="/x" rel="noopener nofollow">a</a>')
    // Tokens are matched case-sensitively, after entity decoding.
    expect(s.sanitize('<p class="LEAD l&#101;ad">a</p>')).toBe('<p class="lead">a</p>')
  })
})

describe('$value: url and $urls', () => {
  const s = createSanitizer({
    elements: ['p', 'a', 'img', 'blockquote', 'q', { name: 'div', attributes: [{ name: 'data-src', $value: { type: 'url', schemes: ['https'], relative: false } }] }],
    attributes: ['href', 'src', 'srcset', 'cite', 'title', 'ping'],
    $urls: { schemes: ['https', 'mailto'], protocolRelative: false },
  })
  const href = (v: string) => s.sanitize(`<a href="${v}">x</a>`)
  test('schemes, as the URL parser reads them', () => {
    expect(href('https://a.example/')).toBe('<a href="https://a.example/">x</a>')
    expect(href('HTTPS://a.example/')).toBe('<a href="HTTPS://a.example/">x</a>')
    expect(href('mailto:a@b.c')).toBe('<a href="mailto:a@b.c">x</a>')
    for (const v of ['http://a.example/', 'javascript:x()', 'JaVaScRiPt:x()', ' javascript:x()', '\u0001javascript:x()', 'java\tscript:x()',
      'java&#x09;script:x()', '&#106;avascript:x()', 'java&Tab;script:x()', 'java&NewLine;script:x', 'data:text/html,x', 'vbscript:x',
      'ftp://a', 'h\nttps://a.example/x'.replace('h\nttps', 'ht\rtp')]) {
      expect(href(v), v).toBe('<a>x</a>')
    }
    // Tabs and newlines inside an allowed scheme are ignored by the URL parser, as by the check.
    expect(href('ht&#9;tps://a.example/')).toBe('<a href="ht\ttps://a.example/">x</a>')
  })
  test('relative and protocol-relative', () => {
    for (const v of ['/a', 'a', '#x', '?q', '', './b:c', 'a/b:c']) expect(href(v), v).toBe(`<a href="${v}">x</a>`)
    for (const v of ['//evil.example/', '\\\\evil.example/', '/\\evil.example/', '\\/evil.example', ' //evil.example', '/&#9;/evil.example']) {
      expect(href(v), v).toBe('<a>x</a>')
    }
  })
  test('srcset candidates, URL lists, and every URL attribute by name', () => {
    expect(s.sanitize('<img src="/a.png" srcset="/a.png 1x, https://c.example/b.png 2x">')).toBe('<img src="/a.png" srcset="/a.png 1x, https://c.example/b.png 2x">')
    expect(s.sanitize('<img srcset="/a.png 1x,http://c.example/b.png 2x">')).toBe('<img>')
    // One candidate: a URL only ends at whitespace (or trailing commas), as browsers parse it.
    expect(s.sanitize('<img srcset="/a,http://evil/ 2x">')).toBe('<img srcset="/a,http://evil/ 2x">')
    expect(s.sanitize('<img srcset="/a, http://evil/ 2x">')).toBe('<img>')
    expect(s.sanitize('<img srcset="/a,, http://evil/">')).toBe('<img>')
    expect(s.sanitize('<img srcset="data:image/png;base64,AAAA 1x">')).toBe('<img>')
    expect(s.sanitize('<img srcset="/a.png (x, http://e/) 2x">')).toBe('<img srcset="/a.png (x, http://e/) 2x">')
    expect(s.sanitize('<a ping="/p https://p.example/" href="/">x</a>')).toBe('<a ping="/p https://p.example/" href="/">x</a>')
    expect(s.sanitize('<a ping="/p http://p.example/" href="/">x</a>')).toBe('<a href="/">x</a>')
    expect(s.sanitize('<blockquote cite="http://x/">a</blockquote><q cite="https://x/">b</q>')).toBe('<blockquote>a</blockquote><q cite="https://x/">b</q>')
    // Not a URL attribute: untouched.
    expect(s.sanitize('<p title="http://x/">a</p>')).toBe('<p title="http://x/">a</p>')
  })
  test('a url rule overrides $urls, on any attribute', () => {
    expect(s.sanitize('<div data-src="https://x/a">a</div>')).toBe('<div data-src="https://x/a">a</div>')
    expect(s.sanitize('<div data-src="/a">a</div><div data-src="mailto:x">b</div>')).toBe('<div>a</div><div>b</div>')
  })
  test('hosts', () => {
    const h = createUnsafeSanitizer({
      elements: [{ name: 'iframe', attributes: [{ name: 'src', $value: { type: 'url', schemes: ['https'], hosts: ['www.youtube.com', '*.vimeo.com'] } }] }],
    })
    const src = (v: string) => h.sanitize(`<iframe src="${v}"></iframe>`)
    for (const v of ['https://www.youtube.com/embed/x', 'https://WWW.YOUTUBE.COM/embed/x', 'https://www.youtube.com:443/x', 'https://player.vimeo.com/v',
      'https://a.b.vimeo.com/', '/relative', 'https:www.youtube.com/x', 'https:\\\\www.youtube.com/x', '//www.youtube.com/x', 'https:///www.youtube.com']) {
      expect(src(v), v).toBe(`<iframe src="${v}"></iframe>`)
    }
    for (const v of ['https://www.youtube.com.evil.com/', 'https://evil.com/www.youtube.com', 'https://www.youtube.com@evil.com/',
      'https://evil.com\\@www.youtube.com/', 'https://evil.com#@www.youtube.com', 'https://vimeo.com/', 'https://evilvimeo.com/',
      'https://www.youtube.com./x', 'http://www.youtube.com/', 'https://exa mple.com/',
      'data:text/html,x', 'javascript:x', 'https://[::1]/', 'https://www.xn--youtube-.com/']) {
      expect(src(v), v).toBe('<iframe></iframe>')
    }
    // Relative URLs stay on the page's host: allowed unless relative: false.
    expect(createUnsafeSanitizer({ $urls: { hosts: ['a.example'] } }).sanitize('<img src="/x"><img src="https://b.example/x">'))
      .toBe('<img src="/x"><img>')
    // Host-less absolute URLs never match a host list.
    expect(createUnsafeSanitizer({ $urls: { hosts: ['a.example'] } }).sanitize('<a href="mailto:x@a.example">x</a>')).toBe('<a>x</a>')
  })
  test('the spec rule still applies without a policy, and under one', () => {
    expect(createSanitizer({ attributes: ['href'] }).sanitize('<a href="javascript:x">a</a><a href="http://x/">b</a>')).toBe('<a>a</a><a href="http://x/">b</a>')
    // With a policy, javascript: is removed from every URL attribute (not only navigating ones).
    expect(createUnsafeSanitizer({ $urls: {} }).sanitize('<img src="javascript:x"><iframe src="javascript:x"></iframe>')).toBe('<img><iframe></iframe>')
    expect(createUnsafeSanitizer({}).sanitize('<iframe src="javascript:x"></iframe>')).toBe('<iframe src="javascript:x"></iframe>')
  })
  test('href animations go under any URL policy', () => {
    const svg = '<svg><a href="/x"><set attributeName="href" to="javascript:alert(1)"></set></a></svg>'
    expect(createUnsafeSanitizer({}).sanitize(svg)).toContain('attributeName="href"')
    expect(createUnsafeSanitizer({ $urls: { schemes: ['https'] } }).sanitize(svg)).not.toContain('attributeName')
    expect(createUnsafeSanitizer({ attributes: [{ name: 'data-u', $value: { type: 'url' } }], dataAttributes: false }).sanitize(svg)).not.toContain('attributeName')
  })
  test('xlink:href and SVG presentation attributes', () => {
    const u = createUnsafeSanitizer({ $urls: { schemes: ['https'], hosts: ['a.example'] } })
    expect(u.sanitize('<svg><a xlink:href="https://a.example/">x</a><a xlink:href="https://b.example/">y</a></svg>'))
      .toBe('<svg><a xlink:href="https://a.example/">x</a><a>y</a></svg>')
    expect(u.sanitize('<svg><rect fill="red" mask="url(#m)" filter="url(https://b.example/f.svg#x)" stroke="url(https://a.example/s.svg#g) blue"></rect></svg>'))
      .toBe('<svg><rect fill="red" mask="url(#m)" stroke="url(https://a.example/s.svg#g) blue"></rect></svg>')
    expect(u.sanitize('<svg><rect fill="u\\72l(https://b.example/x)" clip-path="url(a);x:y"></rect></svg>')).toBe('<svg><rect></rect></svg>')
  })
})

describe('$value: style, and $urls in style values', () => {
  const s = createSanitizer({
    elements: [
      { name: 'span', attributes: ['style'] },
      { name: 'p', attributes: [{ name: 'style', $value: { type: 'style', properties: { color: ['red', 'blue', '#*'], 'background-image': ['*'], 'font-weight': ['bold'] }, important: false } }] },
      { name: 'div', attributes: [{ name: 'style', $value: { type: 'style', properties: ['margin', 'background', '--accent'], urls: { schemes: ['https'], relative: false } } }] },
    ],
    $urls: { schemes: ['https', 'data'], hosts: ['img.example'] },
  })
  test('properties and value patterns, on the canonical re-serialization', () => {
    expect(s.sanitize('<p style="COLOR: Red; color:blue !important; margin:0; c\\6flor: #fff; font-weight: bold">x</p>'))
      .toBe('<p style="color: blue; color: #fff; font-weight: bold;">x</p>')
    expect(s.sanitize('<p style="color: green">x</p><p style="">y</p><p style="garbage">z</p>')).toBe('<p>x</p><p>y</p><p>z</p>')
    expect(s.sanitize('<div style="margin:1px 2px;padding:0;--accent:{a};background:none !important">x</div>'))
      .toBe('<div style="margin: 1px 2px; --accent: {a}; background: none !important;">x</div>')
    // Never the raw text: comments, escapes and whitespace are normalized.
    expect(s.sanitize('<div style="ma/**/rgin :  0 ; m\\61rgin:1px">x</div>')).toBe('<div style="margin: 1px;">x</div>')
  })
  test('dangerous constructs never pass', () => {
    for (const v of ['behavior:url(x.htc)', '-moz-binding:url(https://img.example/x.xml#x)', 'background:expression(alert(1))',
      'background:url(javascript:alert(1))', 'background:u\\72l(javascript:alert(1))', "background:url('javascript:alert(1)')",
      "background:image-set('javascript:x' 1x)", "background:-webkit-image-set(url('javascript:x') 1x)", "background:src('javascript:x')", 'background:url(var(--x))', 'background:url(/x)',
      'background:url(http://img.example/x)', 'background:\\75rl(javascript:x)', 'background:url(java\\73 cript:x)',
      'background:url(&#106;avascript:x)']) {
      expect(s.sanitize(`<div style="${v}">x</div>`), v).toBe('<div>x</div>')
    }
  })
  test('the style rule’s urls fall back to $urls', () => {
    expect(s.sanitize('<p style="background-image: url(https://img.example/a.png)">x</p>')).toBe('<p style="background-image: url(https://img.example/a.png);">x</p>')
    expect(s.sanitize('<p style="background-image: url(https://evil.example/a.png)">x</p>')).toBe('<p>x</p>')
    expect(s.sanitize('<p style="background-image: url(data:image/png;base64,AA)">x</p>')).toBe('<p>x</p>')
    // div's own urls: https, no relative, any host (protocol-relative allowed by default).
    expect(s.sanitize('<div style="background: url(https://evil.example/a.png)">x</div>')).toBe('<div style="background: url(https://evil.example/a.png);">x</div>')
    expect(s.sanitize('<div style="background: url(//evil.example/a.png)">x</div>')).toBe('<div style="background: url(//evil.example/a.png);">x</div>')
  })
  test('without a style rule, $urls still checks url() (any property, re-serialized)', () => {
    expect(s.sanitize('<span style="color:red;background:url(https://img.example/a.png)">x</span>'))
      .toBe('<span style="color: red; background: url(https://img.example/a.png);">x</span>')
    expect(s.sanitize('<span style="color:red;background:url(https://evil.example/a.png)">x</span>')).toBe('<span style="color: red;">x</span>')
    expect(s.sanitize('<span style="behavior:url(x)">x</span>')).toBe('<span>x</span>')
    // No $urls and no rule: the spec keeps the value as is.
    expect(createSanitizer({ attributes: ['style'] }).sanitize('<b style="x:url(javascript:y)">x</b>')).toBe('<b style="x:url(javascript:y)">x</b>')
  })
  test('remove-list mode: a per-element style rule', () => {
    const r = createUnsafeSanitizer({ elements: [{ name: 'b', attributes: ['title', { name: 'style', $value: { type: 'style', properties: ['color'] } }] }], replaceWithChildrenElements: ['i'] })
    expect(r.sanitize('<b style="color:red;position:fixed" title=t><i>x</i></b>')).toBe('<b style="color: red;" title="t">x</b>')
  })
})

describe('$setAttributes', () => {
  test('set after filtering, overwriting parsed values', () => {
    const s = createSanitizer({
      elements: [{ name: 'a', attributes: ['href', 'rel'], $setAttributes: { rel: 'noopener noreferrer', target: '_blank' } }, 'p'],
    })
    expect(s.sanitize('<a href="/x" rel="opener" target="_self" onclick="x()">x</a>')).toBe('<a href="/x" rel="noopener noreferrer" target="_blank">x</a>')
    expect(s.sanitize('<p><a>y</a></p>')).toBe('<p><a rel="noopener noreferrer" target="_blank">y</a></p>')
    // Every clone of a formatting element has them too, once.
    expect(s.sanitize('<a href=1><p>x</a>')).toBe('<a href="1" rel="noopener noreferrer" target="_blank"></a><p><a href="1" rel="noopener noreferrer" target="_blank">x</a></p>')
  })
  test('foreign elements get the parser’s adjusted names', () => {
    const s = createSanitizer({ elements: [{ name: 'svg', namespace: SVG_NS, attributes: ['viewBox'], $setAttributes: { viewBox: '0 0 10 10', 'xlink:title': 't' } }] })
    expect(s.sanitize('<svg viewBox="1 1 1 1" VIEWBOX="2"></svg>')).toBe('<svg viewBox="0 0 10 10" xlink:title="t"></svg>')
    const reparsed = dumpArena(b.parseFragment(s.sanitize('<svg></svg>'), 'body'))
    expect(reparsed).toContain('viewBox="0 0 10 10"')
    expect(reparsed).toContain('xlink title="t"')
  })
  test('not on removed or replaced elements; the unsafe factory sets anything', () => {
    const u = createUnsafeSanitizer({ elements: [{ name: 'b', $setAttributes: { onclick: 'go()' } }], replaceWithChildrenElements: ['i'] })
    expect(u.sanitize('<b>x</b><i>y</i><u>z</u>')).toBe('<b onclick="go()">x</b>y')
    // The safe factory drops script whatever the config says; $setAttributes on it is moot.
    expect(createSanitizer({ elements: ['p', { name: 'script', $setAttributes: { src: '/x.js' } }] }).sanitize('<p>a<script>x</script></p>')).toBe('<p>a</p>')
  })
})

describe('value rules follow the spec\'s list rules', () => {
  test('an attribute listed globally and per element throws, $value or not (as in setHTML)', () => {
    bad({ elements: [{ name: 'a', attributes: [{ name: 'href', $value: { type: 'url', schemes: ['mailto'] } }] }],
      attributes: [{ name: 'href', $value: { type: 'url', schemes: ['https'] } }] })
    bad({ elements: [{ name: 'pre', attributes: ['class'] }], attributes: [{ name: 'class', $value: { type: 'tokens', allow: ['lead'] } }] })
    bad({ attributes: [{ name: 'data-src', $value: { type: 'url', schemes: ['https'] } }], dataAttributes: true })
  })
  test('per-element rules apply to their element only', () => {
    const s = createSanitizer({
      elements: [
        { name: 'p', attributes: [{ name: 'class', $value: { type: 'tokens', allow: ['lead'] } }] },
        { name: 'code', attributes: [{ name: 'class', $value: { type: 'tokens', allow: ['language-*'] } }] },
        { name: 'a', attributes: [{ name: 'href', $value: { type: 'url', schemes: ['https', 'mailto'] } }] },
      ],
      attributes: ['title'],
    })
    expect(s.sanitize('<p class="lead language-js">a</p>')).toBe('<p class="lead">a</p>')
    expect(s.sanitize('<code class="lead language-js">a</code>')).toBe('<code class="language-js">a</code>')
    expect(s.sanitize('<a href="mailto:x@y">a</a><a href="http://x/">b</a>')).toBe('<a href="mailto:x@y">a</a><a>b</a>')
  })
})

describe('configs are JSON', () => {
  const CONFIGS: PureSanitizerConfig[] = [
    {},
    { elements: ['p', { name: 'a', attributes: [{ name: 'href', $value: { type: 'url', schemes: ['https'] } }], $setAttributes: { rel: 'nofollow' } }], attributes: ['title'] },
    { removeElements: ['b'], $urls: { schemes: ['https'], hosts: ['*.example.com'], protocolRelative: false } },
    { attributes: [{ name: 'style', $value: { type: 'style', properties: { color: ['red'] }, urls: { relative: false }, important: false } }, { name: 'class', $value: { type: 'tokens', allow: ['x-*'] } }] },
  ]
  const INPUTS = ['<p title=t class="x-1 y" style="color:red;color:blue !important">a<a href="https://a.example.com/" rel=x>b</a><b>c</b></p>',
    '<img src="//a.example.com/x"><a href="http://x/">l</a>', '<svg><a href="https://x.example.com/"><text>t</text></a></svg>']
  test('a config survives JSON.parse(JSON.stringify()) with the same behavior, and is not modified', () => {
    for (const config of CONFIGS) {
      const json = JSON.stringify(config)
      const copy = JSON.parse(json) as PureSanitizerConfig
      for (const make of [createSanitizer, createUnsafeSanitizer]) {
        const a: Sanitizer = make(config)
        const c: Sanitizer = make(copy)
        for (const html of INPUTS) expect(c.sanitize(html), `${json} ${html}`).toBe(a.sanitize(html))
      }
      expect(JSON.stringify(config)).toBe(json)
    }
  })
  test('the recipe in section 7', () => {
    const embeds = createUnsafeSanitizer({
      elements: [
        'p', 'em', 'strong',
        { name: 'a', attributes: [{ name: 'href', $value: { type: 'url', schemes: ['https'] } }] },
        { name: 'iframe', attributes: [
          { name: 'src', $value: { type: 'url', schemes: ['https'], hosts: ['www.youtube.com'] } },
          'allowfullscreen',
        ] },
      ],
      attributes: ['title'],
      javascriptURLs: false,
    })
    expect(embeds.isSafe).toBe(false)
    expect(embeds.sanitize('<p title=t>Watch: <iframe src="https://www.youtube.com/embed/x" allowfullscreen srcdoc="<script>x</script>" onload="x()"></iframe></p>'))
      .toBe('<p title="t">Watch: <iframe src="https://www.youtube.com/embed/x" allowfullscreen=""></iframe></p>')
    expect(embeds.sanitize('<iframe src="https://evil.example/"></iframe><a href="http://x/">a</a><script>x</script><img src=x onerror=y>'))
      .toBe('<iframe></iframe><a>a</a>')
  })
})

// ---- mXSS regressions through the public API ----

/** More patterns aimed at the extensions: values a rule rewrites, URL tricks, CSS escapes. */
const MXSS_EXTENSIONS = [
  '<p style="background:url(javascript:alert(1))">x</p>',
  '<p style="x:&quot;;}</style><img src=x onerror=alert(1)>">x</p>',
  '<p class="&quot;><img src=x onerror=alert(1)>">x</p>',
  '<p style="--x:{}&lt;/style>&lt;img src=x onerror=alert(1)>">x</p>',
  '<a href="https://ok.example/&quot;><img src=x onerror=alert(1)>">x</a>',
  '<img srcset="https://ok.example/a.png 1x, javascript:alert(1) 2x">',
  '<svg><a xlink:href="javascript:alert(1)"><text>x</text></a><set attributeName="xlink:href" to="javascript:alert(1)"></set></svg>',
  '<svg><animate attributeName="x:href" values="javascript:alert(1)"></animate></svg>',
  '<math><mi href="javas&#99;ript:alert(1)">x</mi></math>',
  '<form action="javascript:alert(1)"><button formaction="javascript:alert(1)">x</button></form>',
]

const API_CONFIGS: [string, PureSanitizerConfig | undefined][] = [
  ['default', undefined],
  ['extensions', {
    elements: ['p', 'a', 'img', 'b', 'i', 'form', 'button', { name: 'svg', namespace: SVG_NS }, { name: 'a', namespace: SVG_NS }, { name: 'text', namespace: SVG_NS },
      { name: 'math', namespace: 'http://www.w3.org/1998/Math/MathML' }, { name: 'mi', namespace: 'http://www.w3.org/1998/Math/MathML' }],
    attributes: ['href', 'src', 'srcset', 'action', 'formaction', { name: 'xlink:href', namespace: XLINK_NS },
      { name: 'class', $value: { type: 'tokens', allow: ['*'] } }, { name: 'style', $value: { type: 'style', properties: ['color', 'background', '--x'] } }],
    $urls: { schemes: ['https'], hosts: ['ok.example'] },
  }],
]

describe('mXSS regressions, public API', () => {
  for (const [name, config] of API_CONFIGS) {
    const s = createSanitizer(config)
    for (const html of [...MXSS, ...MXSS_EXTENSIONS]) {
      test(`${name}: ${JSON.stringify(html.length > 100 ? html.slice(0, 60) + '…' + html.slice(-40) : html)}`, () => {
        for (const context of ['body', 'div']) {
          const out = s.sanitize(html, { context })
          expect(s.sanitize(out, { context }), 'idempotent').toBe(out)
          for (const scripting of [true, false]) {
            for (const reparseContext of ['body', 'div']) {
              const t = b.parseFragment(out, reparseContext, { scripting })
              expect(executable(t), `${JSON.stringify(out)} (${reparseContext}, scripting ${scripting})`).toEqual([])
            }
          }
        }
      })
    }
  }
})
