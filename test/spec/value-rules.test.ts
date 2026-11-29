// SPEC "Extensions > $value: attribute value rules".
import assert from 'node:assert/strict'
import { describe } from 'node:test'
import { Sanitizer, sanitize, sanitizeUnsafe, type SanitizerConfig } from '../../src/index.ts'
import { assertFormatting, assertStable, assertTypeError, specTest } from '../support/spec.ts'

const test = specTest(import.meta.url)

/** A config allowing `el` with one attribute entry carrying `$value`. */
const on = (el: string, attr: string, $value: unknown, extra: Partial<SanitizerConfig> = {}): { sanitizer: SanitizerConfig } => ({
  sanitizer: { elements: [{ name: el, attributes: [{ name: attr, $value }] }], ...extra } as SanitizerConfig,
})

describe('Extensions > $value: attribute value rules', () => {
  test('goes on a global or a per-element entry; a per-element rule applies to that element only', () => {
    const global = { sanitizer: { elements: ['a', 'b'], attributes: [{ name: 'title', $value: { type: 'exact', allow: ['ok'] } }] } as SanitizerConfig }
    assertFormatting(sanitize('<a title="ok">x</a><b title="no">y</b>', global), '<a title="ok">x</a><b>y</b>')
    const perElement = {
      sanitizer: {
        elements: [
          { name: 'a', attributes: [{ name: 'title', $value: { type: 'exact', allow: ['ok'] } }] },
          { name: 'b', attributes: ['title'] },
        ],
      } as SanitizerConfig,
    }
    assertFormatting(sanitize('<a title="no">x</a><b title="no">y</b>', perElement), '<a>x</a><b title="no">y</b>')
  })

  test('an attribute listed both globally and on an element throws TypeError', () => {
    assertTypeError(() => new Sanitizer({ elements: [{ name: 'a', attributes: ['title'] }], attributes: ['title'] }))
  })

  test('the attribute must first be allowed; the rule only removes or narrows', () => {
    // A rule on the a entry doesn't allow title on another element.
    const c = {
      sanitizer: {
        elements: [{ name: 'a', attributes: [{ name: 'title', $value: { type: 'exact', allow: ['*'] } }] }, 'b'],
        attributes: [],
      } as SanitizerConfig,
    }
    assertFormatting(sanitize('<b title="x">y</b>', c), '<b>y</b>')
    assertFormatting(sanitize('<a title="x">y</a>', c), '<a title="x">y</a>')
  })

  test('a missing or unknown type throws; members of other types are ignored', () => {
    assertTypeError(() => new Sanitizer(on('a', 'title', { allow: ['x'] }).sanitizer))
    assertTypeError(() => new Sanitizer(on('a', 'title', { type: 'regex', allow: ['x'] }).sanitizer))
    assertTypeError(() => new Sanitizer(on('a', 'title', { type: 'EXACT', allow: ['x'] }).sanitizer))
    assertFormatting(sanitize('<a title="x">y</a>', on('a', 'title', { type: 'exact', allow: ['x'], schemes: 'bogus', properties: 1 })), '<a title="x">y</a>')
  })

  test('exact: the whole decoded value must match a pattern (\'a&b\' matches title="a&amp;b")', () => {
    const c = on('a', 'title', { type: 'exact', allow: ['a&b', 'lang-*'] })
    assertFormatting(sanitize('<a title="a&amp;b">x</a>', c), '<a title="a&amp;b">x</a>')
    assertFormatting(sanitize('<a title="lang-en">x</a>', c), '<a title="lang-en">x</a>')
    assertFormatting(sanitize('<a title="a&amp;bc">x</a>', c), '<a>x</a>')
  })

  test('tokens: kept in order with duplicates, joined by single spaces; removed if none remain', () => {
    const c = on('a', 'class', { type: 'tokens', allow: ['btn', 'btn-*'] })
    assertFormatting(sanitize('<a class="  btn x btn-lg\tbtn\nbad ">x</a>', c), '<a class="btn btn-lg btn">x</a>')
    assertFormatting(sanitize('<a class="x y">x</a>', c), '<a>x</a>')
    // Only ASCII whitespace splits.
    assertFormatting(sanitize('<a class="btn x">x</a>', c), '<a>x</a>')
  })

  test('url: one URL under the rule policy, replacing $urls; unset members take their defaults', () => {
    const c = on('a', 'href', { type: 'url', schemes: { https: true } }, { $urls: { schemes: { http: true }, relative: false } } as SanitizerConfig)
    assertFormatting(sanitizeUnsafe('<a href="https://a.example/">x</a>', c), '<a href="https://a.example/">x</a>')
    assertFormatting(sanitizeUnsafe('<a href="http://a.example/">x</a>', c), '<a>x</a>')
    // relative defaults to true, not to $urls's false.
    assertFormatting(sanitizeUnsafe('<a href="/rel">x</a>', c), '<a href="/rel">x</a>')
    assertFormatting(sanitizeUnsafe('<a href="https://a.example/a b">x</a>', c), '<a href="https://a.example/a%20b">x</a>')
  })

  test('url: valid on any attribute; on a data-* attribute in a global list it needs dataAttributes: false', () => {
    const c = {
      sanitizer: {
        elements: ['img'],
        attributes: [{ name: 'data-src', $value: { type: 'url', schemes: { https: true } } }],
        dataAttributes: false,
      } as SanitizerConfig,
    }
    assertFormatting(sanitizeUnsafe('<img data-src="http://a.example/x.png">', c), '<img>')
    assertFormatting(sanitizeUnsafe('<img data-src="https://a.example/x.png">', c), '<img data-src="https://a.example/x.png">')
    assertTypeError(() => new Sanitizer({ attributes: [{ name: 'data-src', $value: { type: 'url' } }] }))
  })

  test('url: on the list attributes, every URL in the list, in that syntax', () => {
    const c = on('img', 'srcset', { type: 'url', schemes: { https: true }, relative: false })
    assertFormatting(
      sanitizeUnsafe('<img srcset="https://a.example/1.png 1x, https://a.example/2.png 2x">', c),
      '<img srcset="https://a.example/1.png 1x, https://a.example/2.png 2x">',
    )
    assertFormatting(sanitizeUnsafe('<img srcset="https://a.example/1.png 1x, /2.png 2x">', c), '<img>')
  })

  test('style: only on style, else TypeError', () => {
    assertTypeError(() => new Sanitizer(on('a', 'title', { type: 'style', properties: ['color'] }).sanitizer))
    assert.ok(new Sanitizer(on('a', 'style', { type: 'style', properties: ['color'] }).sanitizer))
  })

  test('order: the spec checks run first, on the parsed value', () => {
    // javascript: is removed before any rule sees it.
    assertFormatting(sanitize('<a href="javascript:alert(1)">x</a>', on('a', 'href', { type: 'exact', allow: ['*'] })), '<a>x</a>')
  })

  test('order: on style and the CSS attributes, a url rule is applied as CSS, never as one URL', () => {
    const c = on('div', 'style', { type: 'url', schemes: { https: true }, relative: false })
    assertFormatting(sanitizeUnsafe('<div style="background: url(http://x.example/a.png); color: red">x</div>', c), '<div style="color: red;">x</div>')
    assertFormatting(sanitizeUnsafe('<div style="color: red">x</div>', c), '<div style="color: red;">x</div>')
  })

  test("order: $urls checks the rule's output (tokens allowing https://* on ping)", () => {
    const c = on('a', 'ping', { type: 'tokens', allow: ['https://*', 'javascript:*'] }, { $urls: { schemes: { https: true } } } as SanitizerConfig)
    assertFormatting(sanitizeUnsafe('<a ping="javascript:x https://ok.example/">x</a>', c), '<a>x</a>')
    const narrowed = on('a', 'ping', { type: 'tokens', allow: ['https://*'] }, { $urls: { schemes: { https: true } } } as SanitizerConfig)
    assertFormatting(sanitizeUnsafe('<a ping="javascript:x https://ok.example/">x</a>', narrowed), '<a ping="https://ok.example/">x</a>')
  })

  test('order: the spec checks run again on the narrowed value', () => {
    const c = on('a', 'href', { type: 'tokens', allow: ['javascript:*'] })
    assertFormatting(sanitize('<a href="safe javascript:alert(1)">x</a>', c), '<a>x</a>')
    const anim = {
      sanitizer: {
        elements: [
          { name: 'set', namespace: 'http://www.w3.org/2000/svg', attributes: [{ name: 'attributeName', $value: { type: 'tokens', allow: ['href'] } }] },
          { name: 'svg', namespace: 'http://www.w3.org/2000/svg' },
        ],
      } as SanitizerConfig,
    }
    assertFormatting(sanitize('<svg><set attributeName="x href"></set></svg>', anim), '<svg><set></set></svg>')
  })

  test('style rule: a declaration is kept only if its name is listed (escape-decoded, lowercased unless custom)', () => {
    const c = on('div', 'style', { type: 'style', properties: ['color', '--Brand'] })
    assertStable(
      sanitize('<div style="COLOR: red; c\\6f lor: blue; width: 1px; --Brand: x; --brand: y">x</div>', c),
      '<div style="color: red; color: blue; --Brand: x;">x</div>',
    )
  })

  test('style rule: property names must be lowercase standard names or custom properties', () => {
    for (const p of ['Color', '--', 'not a name', '', 'colour-x!', 'COLOR']) {
      assertTypeError(() => new Sanitizer(on('div', 'style', { type: 'style', properties: [p] }).sanitizer), p)
    }
  })

  test('style rule: with a map, the canonical value must match a pattern; [] allows no value', () => {
    const c = on('div', 'style', { type: 'style', properties: { color: ['red', 'rgb(*)'], width: [] } })
    assertStable(sanitize('<div style="color: rgb( 1 , 2 ,3 ); width: 1px">x</div>', c), '<div style="color: rgb( 1 , 2 ,3 );">x</div>')
    assertStable(sanitize('<div style="color: RED">x</div>', c), '<div>x</div>')
  })

  test('style rule: URLs use urls, else $urls, else the policy {}', () => {
    const decl = 'background: url(http://x.example/a.png)'
    const props = { type: 'style', properties: ['background'] }
    assertStable(sanitizeUnsafe(`<div style="${decl}">x</div>`, on('div', 'style', props)), '<div style="background: url(http://x.example/a.png);">x</div>')
    assertStable(sanitizeUnsafe('<div style="background: url(javascript:x)">x</div>', on('div', 'style', props)), '<div>x</div>')
    assertStable(sanitizeUnsafe('<div style="background: url(//x.example/a.png)">x</div>', on('div', 'style', props)), '<div>x</div>')
    assertStable(
      sanitizeUnsafe(`<div style="${decl}">x</div>`, on('div', 'style', props, { $urls: { schemes: { https: true } } } as SanitizerConfig)),
      '<div>x</div>',
    )
    assertStable(
      sanitizeUnsafe(
        `<div style="${decl}">x</div>`,
        on('div', 'style', { ...props, urls: { schemes: { http: true } } }, { $urls: { schemes: { https: true } } } as SanitizerConfig),
      ),
      '<div style="background: url(http://x.example/a.png);">x</div>',
    )
  })

  test('style rule: important defaults to true; false drops !important', () => {
    assertStable(
      sanitize('<div style="color: red !important">x</div>', on('div', 'style', { type: 'style', properties: ['color'] })),
      '<div style="color: red !important;">x</div>',
    )
    assertStable(
      sanitize('<div style="color: red !important">x</div>', on('div', 'style', { type: 'style', properties: ['color'], important: false })),
      '<div style="color: red;">x</div>',
    )
  })

  test('style rule: no declaration kept removes the attribute; the output is re-serialized, never the source', () => {
    const c = on('div', 'style', { type: 'style', properties: ['color', 'margin'] })
    assertStable(sanitize('<div style="width: 1px">x</div>', c), '<div>x</div>')
    assertStable(sanitize('<div style="  margin:1px   2px;;color:\\72 ed  ">x</div>', c), '<div style="margin: 1px 2px; color: red;">x</div>')
  })
})
