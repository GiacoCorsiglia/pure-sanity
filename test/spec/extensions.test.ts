// SPEC "Extensions" (the shared rules) and "Extensions > $urls: a URL policy".
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { describe } from 'node:test'
import { Sanitizer, sanitize, sanitizeUnsafe, type SanitizerConfig } from '../../src/index.ts'
import { assertFormatting, assertTypeError, specTest } from '../support/spec.ts'

const test = specTest(import.meta.url)

/** sanitize() of `<a title=…>` with an `exact` rule on title. */
const titleKept = (value: string, allow: string[]): boolean =>
  sanitize(`<a title="${value.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}">x</a>`, {
    sanitizer: { elements: [{ name: 'a', attributes: [{ name: 'title', $value: { type: 'exact', allow } }] }] },
  }).includes('title=')

/** Whether href survives under `$urls: policy` (sanitizeUnsafe unless said otherwise). */
const hrefKept = (href: string, policy: unknown, f = sanitizeUnsafe): boolean =>
  f(`<a href="${href.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}">x</a>`, {
    sanitizer: { elements: [{ name: 'a', attributes: ['href'] }], $urls: policy } as SanitizerConfig,
  }).includes('href=')

describe('Extensions', () => {
  test('a config with $ keys is a spec config the browser would accept: the $ keys only restrict', () => {
    const base = { elements: [{ name: 'a', attributes: ['href'] }] }
    const restricted = { ...base, $urls: { schemes: { https: true } } }
    assert.equal(sanitize('<a href="http://x.example/">l</a>', { sanitizer: base }), '<a href="http://x.example/">l</a>')
    assert.equal(sanitize('<a href="http://x.example/">l</a>', { sanitizer: restricted }), '<a>l</a>')
  })

  test('patterns: exact strings, and globs where * matches any run (possibly empty)', () => {
    assert.equal(titleKept('lang-en', ['lang-*']), true)
    assert.equal(titleKept('lang-', ['lang-*']), true)
    assert.equal(titleKept('xlang-en', ['lang-*']), false)
    assert.equal(titleKept('a', ['a']), true)
    assert.equal(titleKept('ab', ['a']), false)
    assert.equal(titleKept('abc', ['*b*']), true)
    assert.equal(titleKept('', ['*']), true)
  })

  test('patterns: \\* matches a literal *, \\\\ a literal \\; a pattern whose only *s are escaped is exact', () => {
    assert.equal(titleKept('a*b', ['a\\*b']), true)
    assert.equal(titleKept('axb', ['a\\*b']), false)
    assert.equal(titleKept('a\\b', ['a\\\\b']), true)
    assert.equal(titleKept('a\\xb', ['a\\\\*b']), true)
  })

  test('patterns: a \\ before anything else, or a trailing \\, is invalid (TypeError)', () => {
    for (const p of ['a\\b', 'a\\', '\\', '\\n']) {
      assertTypeError(() => new Sanitizer({ elements: [{ name: 'a', attributes: [{ name: 'title', $value: { type: 'exact', allow: [p] } }] }] }), p)
    }
  })

  test('patterns: case-sensitive, over UTF-16 code units', () => {
    assert.equal(titleKept('ABC', ['abc']), false)
    assert.equal(titleKept('😀', ['\uD83D*']), true)
  })

  test('patterns match in time linear in the value for a given pattern (no backtracking blow-up)', () => {
    const value = 'a'.repeat(20000)
    const t0 = performance.now()
    assert.equal(titleKept(value, ['*a*a*a*a*a*a*a*a*b']), false)
    assert.ok(performance.now() - t0 < 2000)
  })

  test('types: lists take any iterable; maps take plain objects of any realm or null-prototype objects', () => {
    const fromOtherRealm = runInNewContext('({ https: true })') as Record<string, boolean>
    assert.equal(hrefKept('https://a.example/', { schemes: fromOtherRealm }), true)
    const nullProto = Object.assign(Object.create(null) as object, { https: true })
    assert.equal(hrefKept('https://a.example/', { schemes: nullProto }), true)
    assert.equal(hrefKept('https://a.example/', { schemes: { https: new Set(['a.example']) } }), true)
  })

  test('types: a Map, array, class instance or other prototype as a map throws TypeError', () => {
    class Schemes {
      https = true
    }
    for (const schemes of [new Map([['https', true]]), [true], new Schemes(), Object.create({ https: true })]) {
      assertTypeError(() => new Sanitizer({ $urls: { schemes } } as SanitizerConfig))
    }
    assertTypeError(() => new Sanitizer({ elements: [{ name: 'a', $setAttributes: new Map([['rel', 'x']]) }] } as unknown as SanitizerConfig))
  })

  test('types: of a map only own enumerable string keys are read; an own enumerable symbol key throws', () => {
    const schemes = Object.defineProperty({ https: true }, 'http', { value: true, enumerable: false })
    assert.equal(hrefKept('http://a.example/', { schemes }), false)
    assert.equal(hrefKept('https://a.example/', { schemes }), true)
    assertTypeError(() => new Sanitizer({ $urls: { schemes: { https: true, [Symbol('s')]: true } } } as SanitizerConfig))
  })

  test('types: no coercion for list items, values and flags', () => {
    assertTypeError(() => new Sanitizer({ $urls: { relative: 'false' } } as unknown as SanitizerConfig))
    assertTypeError(() => new Sanitizer({ $urls: { schemes: { https: 1 } } } as unknown as SanitizerConfig))
    assertTypeError(() => new Sanitizer({ $urls: { schemes: { https: [1] } } } as unknown as SanitizerConfig))
    assertTypeError(() => new Sanitizer({ elements: [{ name: 'a', $setAttributes: { rel: 1 } }] } as unknown as SanitizerConfig))
    assertTypeError(
      () => new Sanitizer({ elements: [{ name: 'a', attributes: [{ name: 'title', $value: { type: 'exact', allow: [1] } }] }] } as unknown as SanitizerConfig),
    )
  })

  test('types: undefined members are absent; null as a dictionary is empty; null elsewhere throws', () => {
    assert.deepEqual(new Sanitizer({ $urls: null } as unknown as SanitizerConfig).get().$urls, new Sanitizer({ $urls: {} }).get().$urls)
    assert.deepEqual(new Sanitizer({ $urls: { schemes: undefined } as unknown as {} }).get(), new Sanitizer({ $urls: {} }).get())
    assertTypeError(() => new Sanitizer({ $urls: { schemes: null } } as unknown as SanitizerConfig))
    assertTypeError(() => new Sanitizer({ $urls: { relative: null } } as unknown as SanitizerConfig))
    assertTypeError(() => new Sanitizer({ $safeOnAttributes: null } as unknown as SanitizerConfig))
  })

  test('types: a missing required member throws TypeError', () => {
    const on = ($value: unknown) => new Sanitizer({ elements: [{ name: 'a', attributes: [{ name: 'title', $value }] }] } as SanitizerConfig)
    assertTypeError(() => on({ allow: ['x'] }))
    assertTypeError(() => on({ type: 'exact' }))
    assertTypeError(() => on({ type: 'tokens' }))
    assertTypeError(
      () => new Sanitizer({ elements: [{ name: 'div', attributes: [{ name: 'style', $value: { type: 'style' } }] }] } as unknown as SanitizerConfig),
    )
  })

  test('URLs: the scheme is found as the URL parser finds it', () => {
    const https = { schemes: { https: true }, relative: false }
    assert.equal(hrefKept('  HTTPS://a.example/', https), true)
    assert.equal(hrefKept('\x01https://a.example/', https), true)
    assert.equal(hrefKept('ht\ttp\ns://a.example/', https), true)
    assert.equal(hrefKept('http://a.example/', https), false)
    // Not a scheme: relative.
    assert.equal(hrefKept('1http://a.example/', https), false)
    assert.equal(hrefKept('1http://a.example/', { schemes: {} }), true)
  })

  test('URLs: two leading slashes of either kind make a value scheme-relative', () => {
    for (const v of ['//h.example/', '\\\\h.example/', '/\\h.example/', '\\/h.example/']) {
      assert.equal(hrefKept(v, {}), false, v)
      assert.equal(hrefKept(v, { schemeRelative: true }), true, v)
    }
    assert.equal(hrefKept('/a', {}), true)
  })
})

describe('Extensions > $urls: a URL policy', () => {
  test('schemes unset: any scheme except javascript', () => {
    assert.equal(hrefKept('ftp://a.example/', {}), true)
    assert.equal(hrefKept('foo:bar', {}), true)
    assert.equal(hrefKept('javascript:alert(1)', {}), false)
  })

  test('a scheme key: true allows any URL; a host list needs a parsed host that matches', () => {
    const p = { schemes: { https: ['a.example'], mailto: true } }
    assert.equal(hrefKept('mailto:x@y.example', p), true)
    assert.equal(hrefKept('https://a.example/x', p), true)
    assert.equal(hrefKept('https://b.example/x', p), false)
    assert.equal(hrefKept('https://', p), false)
    assert.equal(hrefKept('http://a.example/', p), false)
  })

  test('schemes: {} allows no absolute URLs; { javascript: false } too', () => {
    assert.equal(hrefKept('https://a.example/', { schemes: {} }), false)
    assert.equal(hrefKept('https://a.example/', { schemes: { javascript: false } }), false)
    assert.equal(hrefKept('/rel', { schemes: {} }), true)
  })

  test('relative: default true; false rejects relative values', () => {
    for (const v of ['/a', 'a', '#x', '?q', '']) {
      assert.equal(hrefKept(v, {}), true, v)
      assert.equal(hrefKept(v, { relative: false }), false, v)
    }
  })

  test('schemeRelative: false by default, true any, or a host list checked against https://base.invalid/', () => {
    assert.equal(hrefKept('//a.example/', {}), false)
    assert.equal(hrefKept('//a.example/', { schemeRelative: true }), true)
    assert.equal(hrefKept('//a.example/', { schemeRelative: ['a.example'] }), true)
    assert.equal(hrefKept('//A.EXAMPLE:443/', { schemeRelative: ['a.example'] }), true)
    assert.equal(hrefKept('//b.example/', { schemeRelative: ['a.example'] }), false)
    // schemes doesn't apply to them.
    assert.equal(hrefKept('//a.example/', { schemes: {}, schemeRelative: true }), true)
    assert.equal(hrefKept('//other.example/', { schemes: { https: ['a.example'] } }), false)
  })

  test('scheme keys: lowercased; not a scheme, or duplicates after lowercasing, throw', () => {
    assert.equal(hrefKept('https://a.example/', { schemes: { HTTPS: true } }), true)
    assert.deepEqual(Object.keys(new Sanitizer({ $urls: { schemes: { HTTPS: true, Mailto: true } } }).get().$urls!.schemes!), ['https', 'mailto'])
    for (const schemes of [{ 'https:': true }, { '': true }, { 'ht tp': true }, { '1x': true }, { https: true, HTTPS: true }]) {
      assertTypeError(() => new Sanitizer({ $urls: { schemes } }), JSON.stringify(schemes))
    }
  })

  test('scheme values: false is the same as leaving the key out (get() drops it); a string host list throws', () => {
    assert.deepEqual(new Sanitizer({ $urls: { schemes: { https: true, http: false } } }).get().$urls, { schemes: { https: true } })
    assertTypeError(() => new Sanitizer({ $urls: { schemes: { https: 'a.example' } } } as unknown as SanitizerConfig))
  })

  test('a host list on a scheme with no hosts throws; custom schemes take host lists', () => {
    for (const s of ['mailto', 'tel', 'sms', 'data', 'javascript', 'about', 'blob']) {
      assertTypeError(() => new Sanitizer({ $urls: { schemes: { [s]: ['a.example'] } } }), s)
    }
    assert.equal(hrefKept('foo://a.example/x', { schemes: { foo: ['a.example'] } }), true)
    assert.equal(hrefKept('foo://WWW.Example.COM/', { schemes: { foo: ['www.example.com'] } }), false)
  })

  test('javascript: only as an explicit key, and only sanitizeUnsafe honors it', () => {
    const p = { schemes: { javascript: true } }
    assert.equal(hrefKept('javascript:alert(1)', p), true)
    assert.equal(hrefKept('javascript:alert(1)', p, sanitize), false)
  })

  test('host entries are canonicalized with the URL parser', () => {
    const hosts = (entries: string[]) => new Sanitizer({ $urls: { schemes: { https: entries } } }).get().$urls!.schemes!.https as string[]
    assert.deepEqual(hosts(['WWW.Example.COM', 'bücher.de', '0x7f.1', 'a.example:08080', '[::1]:8080', '*.Sub.Example']), [
      'www.example.com',
      'xn--bcher-kva.de',
      '127.0.0.1',
      'a.example:8080',
      '[::1]:8080',
      '*.sub.example',
    ])
  })

  test('invalid host entries throw TypeError', () => {
    for (const e of [
      'https://a.example',
      'a.example/x',
      'a.example?q',
      'a.example#f',
      'u@a.example',
      'a.*.example',
      'a*.example',
      '*',
      'a.example:',
      'a.example:x',
      'a.example:65536',
      '',
    ]) {
      assertTypeError(() => new Sanitizer({ $urls: { schemes: { https: [e] } } }), e)
    }
  })

  test('*. entries match any subdomain, not the host itself', () => {
    const p = { schemes: { https: ['*.a.example'] } }
    assert.equal(hrefKept('https://b.a.example/', p), true)
    assert.equal(hrefKept('https://c.b.a.example/', p), true)
    assert.equal(hrefKept('https://a.example/', p), false)
    assert.equal(hrefKept('https://xa.example/', p), false)
  })

  test('ports: an entry without one matches only an empty port; with one, that port written or as the default', () => {
    const noPort = { schemes: { https: ['example.com'], http: ['example.com'] } }
    assert.equal(hrefKept('https://example.com:443/', noPort), true)
    assert.equal(hrefKept('https://example.com:8080/', noPort), false)
    const port = { schemes: { https: ['example.com:443'], http: ['example.com:443'] } }
    assert.equal(hrefKept('https://example.com/', port), true)
    assert.equal(hrefKept('http://example.com:443/', port), true)
    assert.equal(hrefKept('http://example.com/', port), false)
  })

  test('comparison: special schemes canonicalize the candidate; file localhost is the empty host', () => {
    assert.equal(hrefKept('https://WWW.EXAMPLE.com/', { schemes: { https: ['www.example.com'] } }), true)
    assert.equal(hrefKept('https://bücher.de/', { schemes: { https: ['bücher.de'] } }), true)
    assert.equal(hrefKept('foo://xn--bcher-kva.de/', { schemes: { foo: ['bücher.de'] } }), true)
    assert.equal(hrefKept('foo://bücher.de/', { schemes: { foo: ['bücher.de'] } }), false)
    assert.equal(hrefKept('file://localhost/x', { schemes: { file: ['localhost'] } }), false)
  })

  test('get() returns the policy canonicalized, in the order given', () => {
    const g = new Sanitizer({ $urls: { schemes: { Mailto: true, HTTPS: ['B.example', 'a.example'] }, relative: false, schemeRelative: ['X.example'] } }).get()
    assert.deepEqual(g.$urls, { schemes: { mailto: true, https: ['b.example', 'a.example'] }, relative: false, schemeRelative: ['x.example'] })
  })

  test('where it applies: the one-URL attributes, on any element', () => {
    const attrs = [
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
    ]
    for (const a of attrs) {
      const out = sanitizeUnsafe(`<span ${a}="http://x.example/">x</span>`, { sanitizer: { $urls: { schemes: { https: true } } } })
      assertFormatting(out, '<span>x</span>', a)
    }
    assertFormatting(
      sanitizeUnsafe('<svg><a xlink:href="http://x.example/"></a></svg>', { sanitizer: { $urls: { schemes: { https: true } } } }),
      '<svg><a></a></svg>',
    )
    assertFormatting(
      sanitizeUnsafe('<span title="http://x.example/">x</span>', { sanitizer: { $urls: { schemes: { https: true } } } }),
      '<span title="http://x.example/">x</span>',
    )
  })

  test('where it applies: URL lists; any failing URL removes the whole attribute', () => {
    const c = { sanitizer: { $urls: { schemes: { https: true }, relative: false } } }
    assertFormatting(
      sanitizeUnsafe('<img srcset="https://a.example/1.png 1x, https://a.example/2.png 2x">', c),
      '<img srcset="https://a.example/1.png 1x, https://a.example/2.png 2x">',
    )
    assertFormatting(sanitizeUnsafe('<img srcset="https://a.example/1.png 1x, http://a.example/2.png 2x">', c), '<img>')
    assertFormatting(sanitizeUnsafe('<link imagesrcset="https://a.example/1.png 1x">', c), '<link imagesrcset="https://a.example/1.png 1x">')
    assertFormatting(sanitizeUnsafe('<link imagesrcset="https://a.example/1.png 1x, http://a.example/2.png 2x">', c), '<link>')
    assertFormatting(sanitizeUnsafe('<a ping="https://a.example/ http://b.example/">x</a>', c), '<a>x</a>')
    assertFormatting(sanitizeUnsafe('<a ping="https://a.example/  https://b.example/">x</a>', c), '<a ping="https://a.example/  https://b.example/">x</a>')
    assertFormatting(sanitizeUnsafe('<object archive="https://a.example/x http://b.example/y"></object>', c), '<object></object>')
    assertFormatting(sanitizeUnsafe('<div itemtype="http://schema.example/T">x</div>', c), '<div>x</div>')
  })

  test('where it applies: style and the SVG presentation attributes that take url()', () => {
    const c = { sanitizer: { $urls: { schemes: { https: true }, relative: false } } }
    assertFormatting(sanitizeUnsafe('<div style="background: url(http://x.example/a.png); color: red">x</div>', c), '<div style="color: red;">x</div>')
    for (const a of ['fill', 'stroke', 'clip-path', 'mask', 'filter', 'marker-start', 'marker-mid', 'marker-end', 'cursor']) {
      assertFormatting(sanitizeUnsafe(`<svg><rect ${a}="url(http://x.example/#a)"></rect></svg>`, c), '<svg><rect></rect></svg>', a)
      assertFormatting(
        sanitizeUnsafe(`<svg><rect ${a}="url(https://x.example/#a)"></rect></svg>`, c),
        `<svg><rect ${a}="url(https://x.example/#a)"></rect></svg>`,
        a,
      )
    }
    // Containing `;`, `{` or `}`: removed.
    assertFormatting(sanitizeUnsafe('<svg><rect fill="red; x: y"></rect></svg>', c), '<svg><rect></rect></svg>')
    assertFormatting(sanitizeUnsafe('<svg><rect fill="red"></rect></svg>', c), '<svg><rect fill="red"></rect></svg>')
  })

  test('with $urls set, SVG animations of href lose attributeName, the element stays', () => {
    const c = { sanitizer: { $urls: {} } }
    for (const el of ['animate', 'animateTransform', 'set']) {
      for (const name of ['href', 'xlink:href', 'zlink:href', ':href']) {
        assertFormatting(sanitizeUnsafe(`<svg><${el} attributeName="${name}" to="x"></${el}></svg>`, c), `<svg><${el} to="x"></${el}></svg>`, `${el} ${name}`)
      }
      for (const name of ['HREF', ' href', 'a:b:href', 'hrefx', 'x']) {
        assertFormatting(
          sanitizeUnsafe(`<svg><${el} attributeName="${name}"></${el}></svg>`, c),
          `<svg><${el} attributeName="${name}"></${el}></svg>`,
          `${el} ${name}`,
        )
      }
    }
    // Without a URL policy, sanitizeUnsafe keeps them.
    assertFormatting(sanitizeUnsafe('<svg><set attributeName="href"></set></svg>'), '<svg><set attributeName="href"></set></svg>')
  })

  test('whitespace in one URL is normalized, and written out normalized', () => {
    const c = { sanitizer: { elements: [{ name: 'a', attributes: ['href'] }], $urls: { schemes: { https: true } } } }
    assertFormatting(sanitizeUnsafe('<a href="https://a.example/my file.pdf">x</a>', c), '<a href="https://a.example/my%20file.pdf">x</a>')
    assertFormatting(
      sanitizeUnsafe('<a href="https://ok.example/x javascript:alert(1)">x</a>', c),
      '<a href="https://ok.example/x%20javascript:alert(1)">x</a>',
    )
    assertFormatting(sanitizeUnsafe('<a href=" \x01https://a.example/a\tb\nc\rd \x0c%41 ">x</a>', c), '<a href="https://a.example/abcd%20%0C%41">x</a>')
    // A space in a host fails a host list.
    assert.equal(hrefKept('https://a .example/', { schemes: { https: ['a.example'] } }), false)
    // Without a URL policy, values are kept as they are.
    assertFormatting(sanitizeUnsafe('<a href=" https://a.example/my file ">x</a>'), '<a href=" https://a.example/my file ">x</a>')
  })

  test('$urls still applies under exact and tokens rules; a url rule replaces it', () => {
    const c = (rule: unknown) => ({
      sanitizer: { elements: [{ name: 'a', attributes: [{ name: 'href', $value: rule }] }], $urls: { schemes: { https: true } } } as SanitizerConfig,
    })
    assertFormatting(sanitizeUnsafe('<a href="http://x.example/">x</a>', c({ type: 'exact', allow: ['*'] })), '<a>x</a>')
    assertFormatting(sanitizeUnsafe('<a href="http://x.example/">x</a>', c({ type: 'url', schemes: { http: true } })), '<a href="http://x.example/">x</a>')
  })

  test('without $urls, only the spec javascript: rule applies', () => {
    assertFormatting(sanitize('<a href="http://x.example/">x</a>'), '<a href="http://x.example/">x</a>')
    assertFormatting(sanitize('<a href="javascript:alert(1)">x</a>'), '<a>x</a>')
    assertFormatting(sanitize('<a href="data:text/html,x">x</a>'), '<a href="data:text/html,x">x</a>')
  })
})
