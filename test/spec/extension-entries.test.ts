// SPEC "Extensions > $setAttributes: attributes to set", "Extensions >
// $safeOnAttributes: on* names that are not event handlers" and
// "Extensions > Extensions and the modifiers".
import assert from 'node:assert/strict'
import { describe } from 'node:test'
import { Sanitizer, sanitize, sanitizeUnsafe, type SanitizerConfig } from '../../src/index.ts'
import { assertFormatting, assertTypeError, specTest, got } from '../support/spec.ts'

const test = specTest(import.meta.url)
const SVG = 'http://www.w3.org/2000/svg'

const setOn = (name: string, $setAttributes: unknown, extra: object = {}): { sanitizer: SanitizerConfig } => ({
  sanitizer: { elements: [{ name, attributes: ['href'], $setAttributes, ...extra }] } as SanitizerConfig,
})

describe('Extensions > $setAttributes: attributes to set', () => {
  test("SPEC's example: rel and target set on every kept <a>, whether or not they are allowed", () => {
    const c = setOn('a', { rel: 'noopener', target: '_blank' })
    assertFormatting(sanitize('<a href="/x">l</a>', c), '<a href="/x" rel="noopener" target="_blank">l</a>')
    assertFormatting(sanitize('<a>l</a><b>x</b>', c), '<a rel="noopener" target="_blank">l</a>')
  })

  test('replacing, never merging; at the end, in the order given', () => {
    const c = setOn('a', { rel: 'noopener' })
    assertFormatting(
      sanitize('<a rel="nofollow">l</a>', { sanitizer: { elements: [{ name: 'a', attributes: ['rel'], $setAttributes: { rel: 'noopener' } }] } }),
      '<a rel="noopener">l</a>',
    )
    assertFormatting(sanitize('<a rel="nofollow" href="/y">l</a>', c), '<a href="/y" rel="noopener">l</a>')
    assertFormatting(sanitize('<a>l</a>', setOn('a', { b: '2', a: '1' })), '<a b="2" a="1">l</a>')
  })

  test('names: [a-z_:][a-z0-9_:.-]*, case-insensitive, lowercased, then adjusted for SVG and MathML', () => {
    assertFormatting(sanitize('<a>l</a>', setOn('a', { 'Data-X': '1' })), '<a data-x="1">l</a>')
    const svg = { sanitizer: { elements: [{ name: 'svg', namespace: SVG, $setAttributes: { viewbox: '0 0 1 1', 'xlink:title': 't' } }] } as SanitizerConfig }
    assertFormatting(sanitizeUnsafe('<svg></svg>', svg), '<svg viewBox="0 0 1 1" xlink:title="t"></svg>')
    for (const bad of ['1a', '-a', 'a b', 'a"', 'a>', '', 'é']) assertTypeError(() => new Sanitizer(setOn('a', { [bad]: 'x' }).sanitizer), bad)
  })

  test('a name set twice throws; values must be strings', () => {
    assertTypeError(() => new Sanitizer(setOn('a', { rel: 'a', REL: 'b' }).sanitizer))
    assertTypeError(() => new Sanitizer(setOn('a', { rel: 1 }).sanitizer))
    assertTypeError(() => new Sanitizer(setOn('a', { rel: null }).sanitizer))
  })

  test('trusted: not checked against $value or $urls', () => {
    const c = {
      sanitizer: {
        elements: [
          { name: 'a', attributes: [{ name: 'title', $value: { type: 'exact', allow: ['ok'] } }], $setAttributes: { title: 'set', href: 'http://x.example/' } },
        ],
        $urls: { schemes: { https: true } },
      } as SanitizerConfig,
    }
    assertFormatting(sanitize('<a>l</a>', c), '<a title="set" href="http://x.example/">l</a>')
  })

  test('sanitize skips what remove unsafe would remove; sanitizeUnsafe sets them all', () => {
    const c = setOn('a', { onclick: 'x()', one: '1', href: ' javascript:alert(1)', title: 'JavaScript:x' })
    assertFormatting(sanitize('<a>l</a>', c), '<a one="1">l</a>')
    assertFormatting(sanitizeUnsafe('<a>l</a>', c), '<a onclick="x()" one="1" href=" javascript:alert(1)" title="JavaScript:x">l</a>')
    const safeOn = { sanitizer: { elements: [{ name: 'a', $setAttributes: { onboarding: 'x' } }], $safeOnAttributes: ['onboarding'] } as SanitizerConfig }
    assertFormatting(sanitize('<a>l</a>', safeOn), '<a onboarding="x">l</a>')
    for (const v of ['href', 'xlink:href', 'zlink:href']) {
      const anim = {
        sanitizer: {
          elements: [
            { name: 'svg', namespace: SVG },
            { name: 'set', namespace: SVG, $setAttributes: { attributename: v } },
          ],
        } as SanitizerConfig,
      }
      assertFormatting(sanitize('<svg><set></set></svg>', anim), '<svg><set></set></svg>', v)
      assertFormatting(sanitizeUnsafe('<svg><set></set></svg>', anim), `<svg><set attributeName="${v}"></set></svg>`, v)
    }
  })
})

describe('Extensions > $safeOnAttributes: on* names that are not event handlers', () => {
  test('present: every null-namespace on* attribute is removed, listed or not, unless named here or one', () => {
    const c = { sanitizer: { attributes: ['onclick', 'onboarding', 'one', 'title'], $safeOnAttributes: [] } as SanitizerConfig }
    assertFormatting(sanitizeUnsafe('<b onclick="x" onboarding="y" one="1" title="t">x</b>', c), '<b one="1" title="t">x</b>')
    const named = { sanitizer: { attributes: ['onboarding'], $safeOnAttributes: ['onboarding'] } as SanitizerConfig }
    assertFormatting(sanitize('<b onboarding="y" title="t">x</b>', named), '<b onboarding="y">x</b>')
  })

  test('it applies without a global attributes list too, and only removes', () => {
    const c = { sanitizer: { removeAttributes: ['title'], $safeOnAttributes: ['onboarding'] } as SanitizerConfig }
    assertFormatting(sanitizeUnsafe('<b onclick="x" onboarding="y" title="t">x</b>', c), '<b onboarding="y">x</b>')
    // With a global allowlist, a name it holds must be listed there too.
    const notListed = { sanitizer: { attributes: ['title'], $safeOnAttributes: ['onboarding'] } as SanitizerConfig }
    assertFormatting(sanitizeUnsafe('<b onboarding="y">x</b>', notListed), '<b>x</b>')
  })

  test('absent: sanitizeUnsafe follows the attribute lists exactly', () => {
    assertFormatting(
      sanitizeUnsafe('<b onclick="x" onboarding="y">x</b>', { sanitizer: { attributes: ['onclick', 'onboarding'] } }),
      '<b onclick="x" onboarding="y">x</b>',
    )
    assertFormatting(sanitizeUnsafe('<b onclick="x" onboarding="y">x</b>'), '<b onclick="x" onboarding="y">x</b>')
  })

  test('sanitize always applies the rule', () => {
    assertFormatting(sanitize('<b onboarding="y" one="1">x</b>', { sanitizer: {} }), '<b one="1">x</b>')
    assertFormatting(sanitize('<b onboarding="y">x</b>', { sanitizer: { attributes: ['onboarding'] } }), '<b>x</b>')
    assertFormatting(sanitize('<b onboarding="y">x</b>', { sanitizer: { $safeOnAttributes: ['onboarding'] } }), '<b onboarding="y">x</b>')
  })

  test('entries are lowercased; non-on names and known handlers throw', () => {
    assert.deepEqual(new Sanitizer({ $safeOnAttributes: ['OnBoarding', 'onboarding'] }).get().$safeOnAttributes, ['onboarding', 'onboarding'])
    for (const bad of ['title', 'o', 'on x', 'onclick', 'onload', 'ONCLICK', 'onwebkitanimationend', 'onwebkitfoo', 'onmozfoo', 'onmousewheel']) {
      assertTypeError(() => new Sanitizer({ $safeOnAttributes: [bad] }), bad)
    }
    assertTypeError(() => new Sanitizer({ $safeOnAttributes: 'onboarding' as unknown as string[] }))
  })
})

describe('Extensions > Extensions and the modifiers', () => {
  test('$urls and $safeOnAttributes are top-level; rebuild to change them', () => {
    const s = new Sanitizer({ elements: [{ name: 'a', attributes: ['href'] }], $urls: { schemes: { https: true } } })
    const t = new Sanitizer({ ...s.get(), $urls: { schemes: { http: true } } })
    assert.equal(sanitize('<a href="http://x.example/">l</a>', { sanitizer: t }), '<a href="http://x.example/">l</a>')
    assert.equal(sanitize('<a href="http://x.example/">l</a>', { sanitizer: s }), '<a>l</a>')
  })

  test('a modifier replaces an entry wholesale, data included; the identical entry returns false', () => {
    const rule = { type: 'exact', allow: ['a', 'b'] } as const
    const s = new Sanitizer({ attributes: [{ name: 'title', $value: rule }] })
    assert.equal(s.allowAttribute({ name: 'title', $value: rule }), false)
    assert.equal(s.allowAttribute({ name: 'title', $value: { type: 'exact', allow: ['b', 'a'] } }), true)
    assert.equal(s.allowAttribute('title'), true)
    assert.equal(got(s).attributes!.find((a) => a.name === 'title')!.$value, undefined)
    const e = new Sanitizer({ elements: [{ name: 'a', $setAttributes: { rel: 'x' } }] })
    assert.equal(e.allowElement({ name: 'a', $setAttributes: { rel: 'x' } }), false)
    assert.equal(e.allowElement('a'), true)
    assert.equal(got(e).elements![0]!.$setAttributes, undefined)
  })

  test('the spec fix-ups never merge or move data', () => {
    const s = new Sanitizer({ elements: [{ name: 'a', attributes: [{ name: 'href', $value: { type: 'url' } }] }], attributes: ['title'] })
    s.allowAttribute({ name: 'href', $value: { type: 'exact', allow: ['/x'] } })
    const g = got(s)
    assert.equal(g.elements![0]!.attributes?.some((a) => a.name === 'href') ?? false, false)
    assert.deepEqual(g.attributes!.find((a) => a.name === 'href')!.$value, { type: 'exact', allow: ['/x'] })
    // allowElement drops entries the global list names: the global rule applies.
    const t = new Sanitizer({ attributes: [{ name: 'title', $value: { type: 'exact', allow: ['ok'] } }] })
    t.allowElement({ name: 'b', attributes: [{ name: 'title', $value: { type: 'exact', allow: ['other'] } }] })
    assert.equal(sanitizeUnsafe('<b title="ok">x</b>', { sanitizer: t }), '<b title="ok">x</b>')
    assert.equal(sanitizeUnsafe('<b title="other">x</b>', { sanitizer: t }), '<b>x</b>')
    // removeAttribute deletes per-element entries and their rules.
    const r = new Sanitizer({ elements: [{ name: 'a', attributes: [{ name: 'href', $value: { type: 'url' } }] }], attributes: [] })
    r.removeAttribute('href')
    assert.equal(got(r).elements![0]!.attributes?.length ?? 0, 0)
  })

  test('under a global remove list there is no entry to hold the data: false, nothing changes', () => {
    const s = new Sanitizer({ removeAttributes: ['x'] })
    const before = got(s)
    assert.equal(s.allowAttribute({ name: 'title', $value: { type: 'exact', allow: ['a'] } }), false)
    assert.deepEqual(s.get(), before)
    assertTypeError(() => s.allowAttribute({ name: 'title', $value: { type: 'bogus' } as never }))
    const e = new Sanitizer({ removeElements: ['script'] })
    const eb = got(e)
    assert.equal(e.allowElement({ name: 'a', $setAttributes: { rel: 'x' } }), false)
    assert.deepEqual(e.get(), eb)
    // An empty $setAttributes counts as absent.
    assert.equal(e.allowElement({ name: 'a', $setAttributes: {} }), new Sanitizer({ removeElements: ['script'] }).allowElement('a'))
  })

  test('the removing modifiers ignore $ members, unvalidated', () => {
    const s = new Sanitizer({ elements: ['a'], attributes: ['title'] })
    assert.equal(s.removeAttribute({ name: 'title', $value: { type: 'bogus' } as never }), true)
    assert.equal(s.removeElement({ name: 'a', $setAttributes: 1 } as never), true)
    assert.equal(s.replaceElementWithChildren({ name: 'b', $setAttributes: 1 } as never), true)
  })

  test('get(): omitted extension members stay omitted; pattern lists keep order and duplicates', () => {
    const g = got(
      new Sanitizer({
        attributes: [
          { name: 'href', $value: { type: 'url' } },
          { name: 'class', $value: { type: 'tokens', allow: ['b', 'a', 'b'] } },
        ],
      }),
    )
    assert.deepEqual(g.attributes!.find((a) => a.name === 'href')!.$value, { type: 'url' })
    assert.deepEqual(g.attributes!.find((a) => a.name === 'class')!.$value, { type: 'tokens', allow: ['b', 'a', 'b'] })
    assert.equal('$setAttributes' in got(new Sanitizer({ elements: [{ name: 'a', $setAttributes: {} }] })).elements![0]!, false)
    assert.equal('$safeOnAttributes' in new Sanitizer({}).get(), false)
  })

  test('removeUnsafe(): remaining on* entries go, except one and $safeOnAttributes names', () => {
    const s = new Sanitizer({ attributes: ['onboarding', 'one', 'onfoo', 'OnBar', 'title'], $safeOnAttributes: ['onfoo'] })
    assert.equal(s.removeUnsafe(), true)
    assert.deepEqual(
      got(s).attributes!.map((a) => a.name),
      ['one', 'onfoo', 'title'],
    )
    const e = new Sanitizer({ elements: [{ name: 'a', attributes: ['onboarding', 'href'] }] })
    e.removeUnsafe()
    assert.deepEqual(
      got(e).elements![0]!.attributes!.map((a) => a.name),
      ['href'],
    )
  })

  test('removeUnsafe(): sets $safeOnAttributes: [] in attribute remove-list mode', () => {
    const s = new Sanitizer({ removeAttributes: ['title'] })
    s.removeUnsafe()
    assert.deepEqual(s.get().$safeOnAttributes, [])
    const g = new Sanitizer({ attributes: ['title'] })
    g.removeUnsafe()
    assert.equal('$safeOnAttributes' in g.get(), false)
  })

  test('removeUnsafe(): deletes the javascript key from every schemes map', () => {
    const s = new Sanitizer({
      elements: [
        { name: 'a', attributes: [{ name: 'href', $value: { type: 'url', schemes: { javascript: true } } }] },
        {
          name: 'div',
          attributes: [{ name: 'style', $value: { type: 'style', properties: ['background'], urls: { schemes: { javascript: true, https: true } } } }],
        },
      ],
      $urls: { schemes: { javascript: true, https: true } },
    })
    assert.equal(s.removeUnsafe(), true)
    const g = got(s)
    assert.deepEqual(g.$urls, { schemes: { https: true } })
    assert.deepEqual((g.elements!.find((e) => e.name === 'a')!.attributes![0]!.$value as { schemes: object }).schemes, {})
    assert.deepEqual((g.elements!.find((e) => e.name === 'div')!.attributes![0]!.$value as { urls: { schemes: object } }).urls.schemes, { https: true })
    // A map left empty allows no absolute URLs.
    assert.equal(sanitizeUnsafe('<a href="https://x.example/">l</a>', { sanitizer: s }), '<a>l</a>')
  })

  test('removeUnsafe(): deletes the $setAttributes entries sanitize would skip', () => {
    const s = new Sanitizer({ elements: [{ name: 'a', $setAttributes: { onclick: 'x', href: 'javascript:x', rel: 'noopener' } }] })
    assert.equal(s.removeUnsafe(), true)
    assert.deepEqual(got(s).elements![0]!.$setAttributes, { rel: 'noopener' })
    assert.equal(s.removeUnsafe(), false)
  })

  test('after s.removeUnsafe(), sanitizeUnsafe(h, s) equals sanitize(h, s)', () => {
    const s = new Sanitizer({
      elements: ['a', 'p', 'script', { name: 'b', $setAttributes: { onclick: 'x', title: 't' } }],
      attributes: ['href', 'onclick', 'onboarding', 'one'],
      $urls: { schemes: { javascript: true, https: true } },
    })
    s.removeUnsafe()
    for (const h of ['<a href="javascript:x" onclick="y" onboarding="z" one="1">l</a><script>x</script><b>b</b>', '<p>x<!--c--></p>']) {
      for (const context of ['body', 'td', 'template', 'textarea'] as const) {
        assert.equal(sanitizeUnsafe(h, { sanitizer: s, context }), sanitize(h, { sanitizer: s, context }), `${context}: ${h}`)
      }
    }
  })
})
