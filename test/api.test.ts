// The public API (src/index.ts; docs/ARCHITECTURE.md section 7): the
// Sanitizer class and its modifier methods, sanitize() / sanitizeUnsafe()
// with each kind of `sanitizer` option, compiled-table caching, every `$`
// extension, every rule that throws, per-element rules beating global ones,
// JSON round trips of configs, and the mXSS regressions through sanitize().
// Generated properties are test/api-properties.test.ts; the WPT Sanitizer
// class tests run as written in test/sanitizer-api-wpt.test.ts.

import { describe, expect, test } from 'vitest'
import { Sanitizer, sanitize, sanitizeUnsafe, type SanitizerConfig, type SanitizeOptions } from '../src/index.ts'
import * as api from '../src/index.ts'
import { TreeBuilder, dumpArena } from '../src/tree/index.ts'
import { MXSS, executable } from './support/mxss.ts'

const HTML_NS = 'http://www.w3.org/1999/xhtml'
const SVG_NS = 'http://www.w3.org/2000/svg'
const XLINK_NS = 'http://www.w3.org/1999/xlink'

const b = new TreeBuilder()

type Options = Omit<SanitizeOptions, 'sanitizer'>

/** Both methods with a reused Sanitizer for c (no c: `new Sanitizer()`). */
function use(c?: SanitizerConfig) {
  const sanitizer = new Sanitizer(c)
  return {
    sanitizer,
    sanitize: (html: string, o?: Options) => sanitize(html, { ...o, sanitizer }),
    sanitizeUnsafe: (html: string, o?: Options) => sanitizeUnsafe(html, { ...o, sanitizer }),
  }
}

/** Both methods with c as a plain dictionary (validated and compiled per call). */
function dict(c: SanitizerConfig) {
  return {
    sanitize: (html: string, o?: Options) => sanitize(html, { ...o, sanitizer: c }),
    sanitizeUnsafe: (html: string, o?: Options) => sanitizeUnsafe(html, { ...o, sanitizer: c }),
  }
}

/** An invalid config: new Sanitizer(c) and both methods' dictionary path throw a TypeError. */
function bad(config: unknown) {
  const c = config as SanitizerConfig
  expect(() => new Sanitizer(c), JSON.stringify(config)).toThrow(TypeError)
  expect(() => sanitize('', { sanitizer: c }), JSON.stringify(config)).toThrow(TypeError)
  expect(() => sanitizeUnsafe('', { sanitizer: c }), JSON.stringify(config)).toThrow(TypeError)
}

/** SanitizeOptions the types reject, for the runtime checks. */
const opts = (o: unknown) => o as SanitizeOptions

const config = (s: Sanitizer) => s.get() as Record<string, unknown>
const names = (list: unknown) => (list as { name: string }[]).map((x) => x.name)

describe('exports and the Sanitizer class', () => {
  test('the main entry exports only Sanitizer, sanitize and sanitizeUnsafe (and types)', () => {
    expect(Object.keys(api).sort()).toEqual(['Sanitizer', 'sanitize', 'sanitizeUnsafe'])
  })

  test('a Sanitizer has the spec methods and no others', () => {
    expect(Object.getOwnPropertyNames(Sanitizer.prototype).sort()).toEqual([
      'allowAttribute', 'allowElement', 'allowProcessingInstruction', 'constructor', 'get', 'removeAttribute', 'removeElement',
      'removeProcessingInstruction', 'removeUnsafe', 'replaceElementWithChildren', 'setComments', 'setDataAttributes', 'setJavascriptURLs',
    ])
    expect(Object.keys(new Sanitizer())).toEqual([])
  })

  test('constructor: no argument is the built-in default; a config is validated now, with the permissive defaults', () => {
    const d = config(new Sanitizer())
    expect(d.comments).toBe(false)
    expect(d.javascriptURLs).toBe(false)
    expect(names(d.elements)).toContain('p')
    expect(config(new Sanitizer(undefined))).toEqual(d)
    const e = config(new Sanitizer({}))
    expect(e).toEqual({ comments: true, javascriptURLs: true, removeAttributes: [], removeElements: [], removeProcessingInstructions: [] })
    // null converts to an empty dictionary, as in WebIDL.
    expect(config(new Sanitizer(null as unknown as SanitizerConfig))).toEqual(e)
    expect(config(new Sanitizer({ attributes: [] })).dataAttributes).toBe(true)
    // A listed custom data attribute conflicts with the permissive dataAttributes default: a construction-time error.
    expect(() => new Sanitizer({ attributes: ['data-x'] })).toThrow(TypeError)
    expect(config(new Sanitizer({ attributes: ['data-x'], dataAttributes: false })).attributes).toEqual([{ name: 'data-x', namespace: null }])
  })

  test("constructor: 'default' is no argument; other strings and non-dictionaries throw", () => {
    expect(new Sanitizer('default').get()).toEqual(new Sanitizer().get())
    const d = new Sanitizer('default')
    expect(sanitize('<p>a<custom-el>b</custom-el><script>x</script></p>', { sanitizer: d })).toBe('<p>a</p>')
    // A modifiable copy, like new Sanitizer(): changing it leaves the default alone.
    expect(d.allowElement('custom-el')).toBe(true)
    expect(sanitize('<custom-el>b</custom-el>', { sanitizer: d })).toBe('<custom-el>b</custom-el>')
    expect(new Sanitizer('default').get()).toEqual(new Sanitizer().get())
    // WebIDL enum conversion: any other string is a TypeError (no case folding, no trimming).
    for (const c of ['other', '', 'Default', 'DEFAULT', ' default', 'default ', 'default\0']) {
      expect(() => new Sanitizer(c as 'default'), JSON.stringify(c)).toThrow(TypeError)
    }
    for (const c of [42, true, 0n, Symbol('x')]) {
      expect(() => new Sanitizer(c as unknown as SanitizerConfig), String(c.toString())).toThrow(TypeError)
    }
    expect(() => new Sanitizer(Object.create(null) as SanitizerConfig)).not.toThrow()
  })

  test('constructor: any object is a dictionary, as WebIDL converts it, a Sanitizer included', () => {
    const all = new Sanitizer({}).get()
    // Class instances, arrays, functions, boxed strings: read as dictionaries (no known members: `{}`).
    for (const c of [[], () => {}, new Date(), new (class X {})(), new String('default'), new Map()]) {
      expect(new Sanitizer(c as unknown as SanitizerConfig).get(), String(c)).toEqual(all)
    }
    // Members are read wherever they live: own properties of an array, getters on a class's prototype.
    const arr = Object.assign([], { elements: ['b'] })
    expect(new Sanitizer(arr as unknown as SanitizerConfig).get()).toEqual(new Sanitizer({ elements: ['b'] }).get())
    class Config {
      get elements() {
        return ['i']
      }
    }
    expect(sanitize('<b>x</b><i>y</i>', { sanitizer: new Sanitizer(new Config() as SanitizerConfig) })).toBe('<i>y</i>')
    // A Sanitizer is not in the constructor's (SanitizerConfig or SanitizerPresets):
    // it is read as a dictionary, which has no config members, so `{}`.
    const s = new Sanitizer({ elements: ['b'] })
    expect(new Sanitizer(s as unknown as SanitizerConfig).get()).toEqual(all)
    expect(new Sanitizer(new Sanitizer() as unknown as SanitizerConfig).get()).toEqual(all)
    // Nor is get() called: a subclass's override is never consulted.
    class Hostile extends Sanitizer {
      override get(): never {
        throw new Error('called')
      }
    }
    expect(new Sanitizer(new Hostile() as unknown as SanitizerConfig).get()).toEqual(all)
    // Members are still read wherever they live, a Sanitizer subclass's included.
    class WithMembers extends Sanitizer {
      get elements() {
        return ['i']
      }
    }
    expect(new Sanitizer(new WithMembers() as unknown as SanitizerConfig).get()).toEqual(new Sanitizer({ elements: ['i'] }).get())
  })
})

describe('sanitize() and sanitizeUnsafe(): the sanitizer option', () => {
  const html = '<p onclick="x()" class=c>a<script>alert(1)</script><a href="javascript:x">b</a><!--c--><custom-el>d</custom-el></p>'
  const raw = html.replace('class=c', 'class="c"')

  test('absent: sanitize() uses the built-in safe default; sanitizeUnsafe() only parses and re-serializes', () => {
    expect(sanitize(html)).toBe('<p>a<a>b</a></p>')
    expect(sanitize(html, {})).toBe('<p>a<a>b</a></p>')
    expect(sanitize(html, { sanitizer: undefined })).toBe('<p>a<a>b</a></p>')
    expect(sanitizeUnsafe(html)).toBe(raw)
    expect(sanitizeUnsafe(html, { context: 'body' })).toBe(raw)
  })

  test('a plain dictionary: the spec defaults for the method', () => {
    // {} keeps everything in both methods, minus "remove unsafe" (and comments, restrictive default) in the safe one.
    expect(sanitizeUnsafe(html, { sanitizer: {} })).toBe(raw)
    expect(sanitize(html, { sanitizer: {} })).toBe('<p class="c">a<a>b</a><custom-el>d</custom-el></p>')
    expect(sanitize(html, { sanitizer: { comments: true } })).toBe('<p class="c">a<a>b</a><!--c--><custom-el>d</custom-el></p>')
    // With `attributes` set, dataAttributes defaults to false for setHTML and true for setHTMLUnsafe.
    expect(sanitize('<b data-x=1 data-y=2>a</b>', { sanitizer: { attributes: ['data-x'] } })).toBe('<b data-x="1">a</b>')
    // ... so listing data-x conflicts under sanitizeUnsafe: per call, for a dictionary (§7 rule 9).
    expect(() => sanitizeUnsafe('<b>a</b>', { sanitizer: { attributes: ['data-x'] } })).toThrow(TypeError)
    // null is an empty dictionary, as in WebIDL.
    expect(sanitize(html, { sanitizer: null as unknown as SanitizerConfig })).toBe(sanitize(html, { sanitizer: {} }))
    expect(sanitizeUnsafe(html, { sanitizer: null as unknown as SanitizerConfig })).toBe(raw)
  })

  test('a Sanitizer: its configuration (permissive defaults), plus "remove unsafe" for sanitize()', () => {
    expect(sanitize(html, { sanitizer: new Sanitizer() })).toBe('<p>a<a>b</a></p>')
    // The unsafe default is the default config without "remove unsafe" (which it already satisfies).
    expect(sanitizeUnsafe(html, { sanitizer: new Sanitizer() })).toBe('<p>a<a>b</a></p>')
    // new Sanitizer({}) allows comments: sanitize() keeps them, unlike the plain {}.
    expect(sanitize(html, { sanitizer: new Sanitizer({}) })).toBe('<p class="c">a<a>b</a><!--c--><custom-el>d</custom-el></p>')
    expect(sanitizeUnsafe(html, { sanitizer: new Sanitizer({}) })).toBe(raw)
  })

  test('dictionary vs Sanitizer defaults', () => {
    const input = '<p data-x=1>a<!--c--></p><b>x</b>'
    expect(sanitize(input, { sanitizer: new Sanitizer({ elements: ['p'] }) })).toBe('<p data-x="1">a<!--c--></p>')
    expect(sanitize(input, { sanitizer: { elements: ['p'] } })).toBe('<p data-x="1">a</p>')
    expect(sanitize(input, { sanitizer: new Sanitizer({ elements: ['p'], attributes: [] }) })).toBe('<p data-x="1">a<!--c--></p>')
    expect(sanitize(input, { sanitizer: { elements: ['p'], attributes: [] } })).toBe('<p>a</p>')
    // javascriptURLs defaults to true for a Sanitizer: honored by sanitizeUnsafe() only.
    const js = '<a href="javascript:x()">a</a>'
    expect(sanitizeUnsafe(js, { sanitizer: new Sanitizer({ elements: [{ name: 'a', attributes: ['href'] }] }) })).toBe(js)
    expect(sanitize(js, { sanitizer: new Sanitizer({ elements: [{ name: 'a', attributes: ['href'] }] }) })).toBe('<a>a</a>')
  })

  test('[stricter] unparsable URLs with the javascript scheme are removed too', () => {
    // The spec keeps these ("contains a javascript: URL" needs the URL parser to succeed).
    const values = ['javascript://exa mple/%0Aalert(1)', ' \u0001\u001fjavascript://exa mple/', 'java\tscr\nipt://exa mple/',
      'JaVa\rScRiPt://exa mple/', '\u0002JAVASCRIPT://exa mple/\u0001 ']
    const cases: [string, string][] = [['a', 'href'], ['area', 'href'], ['form', 'action'], ['button', 'formaction'], ['input', 'formaction']]
    const allowed = { elements: cases.map(([e, a]) => ({ name: e, attributes: [a] })).concat({ name: 'svg', attributes: [] }) }
    for (const v of values) {
      expect(URL.canParse(v), JSON.stringify(v)).toBe(false)
      const esc = v.replace(/&/g, '&amp;').replace(/"/g, '&quot;')
      for (const [e, a] of cases) {
        const input = `<${e} ${a}="${esc}">`
        expect(sanitize(input), input).not.toContain(a)
        expect(sanitize(input, { sanitizer: allowed }), input).not.toContain(a)
      }
      expect(sanitize(`<svg><a href="${esc}"></a><a xlink:href="${esc}"></a></svg>`)).toBe('<svg><a></a><a></a></svg>')
      expect(sanitize(`<math><mi href="${esc}">x</mi></math>`)).toBe('<math><mi>x</mi></math>')
      // sanitizeUnsafe honors javascriptURLs: true (and removes them without it).
      const html = `<a href="${esc}">x</a>`
      expect(sanitizeUnsafe(html, { sanitizer: { javascriptURLs: true } })).toBe(sanitizeUnsafe(html))
      expect(sanitizeUnsafe(html, { sanitizer: { javascriptURLs: true } })).toContain('href=')
      expect(sanitizeUnsafe(html, { sanitizer: { elements: [{ name: 'a', attributes: ['href'] }], javascriptURLs: false } })).toBe('<a>x</a>')
    }
    expect(sanitize('<a href="javascript://exa mple/%0Aalert(1)">x</a>')).toBe('<a>x</a>')
    // Unparsable URLs with other schemes, or without a javascript: prefix, are kept.
    expect(sanitize('<a href="https://exa mple/">x</a>')).toBe('<a href="https://exa mple/">x</a>')
    expect(sanitize('<a href="java script://exa mple/">x</a>')).toBe('<a href="java script://exa mple/">x</a>')
    expect(sanitize('<a href="xjavascript://exa mple/">x</a>')).toBe('<a href="xjavascript://exa mple/">x</a>')
  })

  test('both methods on one Sanitizer, in any order, never mutating it', () => {
    const c: SanitizerConfig = { elements: ['p', 'script', { name: 'a', attributes: ['href', 'onclick'] }], comments: true, javascriptURLs: true }
    const input = '<p>a<script>x()</script><a href="javascript:x()" onclick="y()">b</a><!--c--></p>'
    const safeOut = '<p>a<a>b</a><!--c--></p>'
    const unsafeOut = '<p>a<script>x()</script><a href="javascript:x()" onclick="y()">b</a><!--c--></p>'
    const s = new Sanitizer(c)
    const before = s.get()
    expect(sanitize(input, { sanitizer: s })).toBe(safeOut)
    expect(sanitizeUnsafe(input, { sanitizer: s })).toBe(unsafeOut)
    expect(sanitize(input, { sanitizer: s })).toBe(safeOut)
    expect(s.get()).toEqual(before)
    const t = new Sanitizer(c)
    expect(sanitizeUnsafe(input, { sanitizer: t })).toBe(unsafeOut)
    expect(sanitize(input, { sanitizer: t })).toBe(safeOut)
    // The dictionary path agrees here (every defaulted member is set).
    expect(sanitize(input, { sanitizer: c })).toBe(safeOut)
    expect(sanitizeUnsafe(input, { sanitizer: c })).toBe(unsafeOut)
  })

  test("'default': sanitize() as without a sanitizer; sanitizeUnsafe() the default config, not no sanitizing", () => {
    expect(sanitize(html, { sanitizer: 'default' })).toBe(sanitize(html))
    expect(sanitize(html, { sanitizer: 'default', context: 'td' })).toBe(sanitize(html, { context: 'td' }))
    expect(sanitizeUnsafe(html, { sanitizer: 'default' })).toBe('<p>a<a>b</a></p>')
    expect(sanitizeUnsafe(html, { sanitizer: 'default' })).not.toBe(sanitizeUnsafe(html))
    expect(sanitizeUnsafe(html, { sanitizer: 'default' })).toBe(sanitizeUnsafe(html, { sanitizer: new Sanitizer() }))
    // The built-in default keeps no comments or data attributes in either method (it sets both members).
    for (const run of [sanitize, sanitizeUnsafe]) {
      expect(run('<p data-x=1 title=t>a<!--c--></p>', { sanitizer: 'default' })).toBe('<p title="t">a</p>')
    }
    // Repeated calls (the shared compiled tables) give the same output, and a modified new Sanitizer() does not leak in.
    const s = new Sanitizer()
    s.allowElement('custom-el')
    expect(sanitize(html, { sanitizer: s })).toContain('custom-el')
    expect(sanitize(html, { sanitizer: 'default' })).toBe('<p>a<a>b</a></p>')
    expect(sanitizeUnsafe(html, { sanitizer: 'default' })).toBe('<p>a<a>b</a></p>')
  })

  test('other strings as the sanitizer throw: WebIDL enum conversion', () => {
    for (const sanitizer of ['other', '', 'Default', 'DEFAULT', ' default', 'default ']) {
      expect(() => sanitize('x', opts({ sanitizer })), JSON.stringify(sanitizer)).toThrow(TypeError)
      expect(() => sanitizeUnsafe('x', opts({ sanitizer })), JSON.stringify(sanitizer)).toThrow(TypeError)
    }
  })

  test('any object is a dictionary; primitives other than null and \'default\' throw', () => {
    for (const sanitizer of [42, true, Symbol('x'), 0n]) {
      expect(() => sanitize('x', opts({ sanitizer })), String(sanitizer.toString())).toThrow(TypeError)
      expect(() => sanitizeUnsafe('x', opts({ sanitizer })), String(sanitizer.toString())).toThrow(TypeError)
    }
    class Foreign {
      get() {
        return {}
      }
    }
    // Read as dictionaries with no known members: `{}` (no duck typing on `get`).
    for (const sanitizer of [[], () => {}, new Foreign(), new Map(), new String('default')]) {
      expect(sanitize('<b>x</b><!--c-->', opts({ sanitizer })), String(sanitizer)).toBe('<b>x</b>')
      expect(sanitizeUnsafe('<b>x</b><!--c-->', opts({ sanitizer })), String(sanitizer)).toBe('<b>x</b><!--c-->')
    }
    const arr = Object.assign([], { elements: ['b'] })
    expect(sanitizeUnsafe('<b>x</b><i>y</i>', opts({ sanitizer: arr }))).toBe('<b>x</b>')
    class Config {
      elements = ['i']
    }
    expect(sanitize('<b>x</b><i>y</i>', opts({ sanitizer: new Config() }))).toBe('<i>y</i>')
  })

  test('the brand check: subclasses pass; a lookalike carries the shared marker, and its get() throws', () => {
    const fake = Object.create(Sanitizer.prototype) as Sanitizer
    expect(fake instanceof Sanitizer).toBe(true)
    expect(() => fake.get()).toThrow(TypeError)
    expect(() => sanitize('x', { sanitizer: fake })).toThrow(TypeError)
    expect(() => sanitizeUnsafe('x', { sanitizer: fake })).toThrow(TypeError)
    // The constructor reads it as a dictionary: `{}`.
    expect(new Sanitizer(fake as unknown as SanitizerConfig).get()).toEqual(new Sanitizer({}).get())
    class Mine extends Sanitizer {}
    expect(sanitize('<b>x</b><i>y</i>', { sanitizer: new Mine({ elements: ['b'] }) })).toBe('<b>x</b>')
  })

  test('another copy of pure-sanity\'s Sanitizer: recognized by Symbol.for(\'pure-sanity.Sanitizer\'), used via get()', () => {
    const MARK = Symbol.for('pure-sanity.Sanitizer')
    // The marker is on our prototype, non-enumerable, and returns the configuration.
    const s = new Sanitizer({ elements: ['b'] })
    expect(MARK in s).toBe(true)
    expect(Object.keys(s)).toEqual([])
    expect(Object.getOwnPropertyDescriptor(Sanitizer.prototype, MARK)?.enumerable).toBe(false)
    expect((s as unknown as Record<symbol, () => unknown>)[MARK]!()).toEqual(s.get())
    // A foreign copy: not ours by brand, so its get() gives the configuration, as `new Sanitizer(other.get())`.
    let calls = 0
    const other = {
      [MARK]: () => other.get(),
      elements: ['i'], // ignored by the sanitizer option: a Sanitizer is not read as a dictionary there
      get() {
        calls++
        return new Sanitizer({ elements: ['b'], attributes: ['data-x'], comments: true, dataAttributes: false }).get()
      },
    }
    expect(sanitize('<b>x</b><i>y</i><!--c-->', opts({ sanitizer: other }))).toBe('<b>x</b><!--c-->')
    expect(sanitizeUnsafe('<b>x</b><i>y</i><!--c-->', opts({ sanitizer: other }))).toBe('<b>x</b><!--c-->')
    expect(sanitize('<b data-x=1 data-y=2>x</b>', opts({ sanitizer: other }))).toBe('<b data-x="1">x</b>')
    // The constructor reads it as a dictionary, as WebIDL would: `elements` is used and get() is not called.
    expect(new Sanitizer(other as unknown as SanitizerConfig).get()).toEqual(new Sanitizer({ elements: ['i'] }).get())
    expect(calls).toBe(3)
    // In the sanitizer option, a get() that throws, or none: TypeError. The constructor reads them as `{}`.
    const broken = {
      [MARK]: true,
      get() {
        throw new Error('boom')
      },
    }
    for (const sanitizer of [broken, { [MARK]: true }]) {
      expect(() => sanitize('x', opts({ sanitizer }))).toThrow(TypeError)
      expect(() => sanitizeUnsafe('x', opts({ sanitizer }))).toThrow(TypeError)
      expect(new Sanitizer(sanitizer as unknown as SanitizerConfig).get()).toEqual(new Sanitizer({}).get())
    }
  })

  test('html must be a string', () => {
    for (const o of [undefined, { sanitizer: new Sanitizer() }, { sanitizer: {} }]) {
      expect(() => sanitize(42 as unknown as string, o)).toThrow(TypeError)
      expect(() => sanitize(null as unknown as string, o)).toThrow(TypeError)
      expect(() => sanitizeUnsafe(42 as unknown as string, o)).toThrow(TypeError)
      expect(() => sanitizeUnsafe(undefined as unknown as string, o)).toThrow(TypeError)
    }
  })

  test('context: a closed list', () => {
    expect(sanitize('<td>x</td>')).toBe('x')
    expect(sanitize('<td>x</td>', { context: 'tr' })).toBe('<td>x</td>')
    expect(sanitizeUnsafe('<td>x</td>', { context: 'tr' })).toBe('<td>x</td>')
    expect(sanitize('a<b>c', { context: 'textarea' })).toBe('a&lt;b&gt;c')
    expect(sanitize('x', {})).toBe('x')
    expect(sanitize('x', { context: undefined })).toBe('x')
    expect(sanitize('x', opts(null))).toBe('x')
    expect(sanitize('x', undefined)).toBe('x')
    for (const context of [
      'body', 'html', 'form', 'table', 'caption', 'colgroup', 'tbody', 'thead', 'tfoot', 'tr', 'td', 'th', 'select', 'template',
      'textarea', 'title', 'script',
    ] as const) {
      expect(() => sanitize('<b>x</b>', { context }), context).not.toThrow()
      expect(() => sanitizeUnsafe('<b>x</b>', { context }), context).not.toThrow()
      expect(() => sanitize('<b>x</b>', { context, sanitizer: {} }), context).not.toThrow()
    }
    for (const context of ['div', 'style', 'TR', 'Body', 'HTML', 'Form', 'SCRIPT', 'x', 'p', 'svg script', '', ' body', 1, null]) {
      expect(() => sanitize('x', opts({ context })), JSON.stringify(context)).toThrow(TypeError)
      expect(() => sanitizeUnsafe('x', opts({ context })), JSON.stringify(context)).toThrow(TypeError)
      expect(() => sanitize('x', opts({ context, sanitizer: new Sanitizer() })), JSON.stringify(context)).toThrow(TypeError)
    }
  })

  test("context 'html': the content parses into head and body", () => {
    expect(sanitize('a<b>c', { context: 'html' })).toBe('<head></head><body>a<b>c</b></body>')
    expect(sanitize('<title>t</title><body dir=rtl onload=x()><p>x<script>y</script>', { context: 'html' }))
      .toBe('<head><title>t</title></head><body dir="rtl"><p>x</p></body>')
    expect(sanitizeUnsafe('<title>t</title><body onload=x()><p>x<script>y</script>', { context: 'html' }))
      .toBe('<head><title>t</title></head><body onload="x()"><p>x<script>y</script></p></body>')
  })

  test("context 'form': the form element pointer is the context, so no nested form", () => {
    const s = use({ elements: ['form', 'input', 'b'] })
    for (const run of [s.sanitize, s.sanitizeUnsafe, (h: string, o?: Options) => sanitizeUnsafe(h, o)]) {
      const out = run('<form><input></form>', { context: 'form' })
      expect(out).toBe('<input>')
      expect(run(out, { context: 'form' }), 'round trip').toBe(out)
      // After </form> the pointer is null and a second form parses; it would
      // not reparse under the form context, so the next round drops it.
      expect(run('<form><input></form><form><b>x', { context: 'form' })).toBe('<input><b>x</b>')
    }
    // In a body context the form is kept.
    expect(s.sanitize('<form><input></form>')).toBe('<form><input></form>')
  })

  test("context 'script': sanitize() gives '', sanitizeUnsafe() the script text", () => {
    const u = use({})
    for (const html of ['test', '<p>Hello</p>', 'a</script><img src=x onerror=alert(1)>&amp;<!--<script>']) {
      expect(sanitize(html, { context: 'script' })).toBe('')
      expect(u.sanitize(html, { context: 'script' })).toBe('')
      // Parsed as script data: all text, returned as raw text (no escaping).
      expect(sanitizeUnsafe(html, { context: 'script' })).toBe(html)
      expect(u.sanitizeUnsafe(html, { context: 'script' })).toBe(html)
    }
  })

  test('options: unknown keys are ignored (a WebIDL dictionary); non-objects throw', () => {
    const html = '<table><td><b onclick=x()>x</b><script>y()</script>'
    for (const [o, clean] of [[{ contxt: 'td' }, {}], [{ context: 'td', scripting: false }, { context: 'td' }],
      [{ sanitizer: {}, safe: true }, { sanitizer: {} }], [{ $sanitizer: 'x', sanitizer: { elements: ['b'] } }, { sanitizer: { elements: ['b'] } }]] as const) {
      expect(sanitize(html, opts(o)), JSON.stringify(o)).toBe(sanitize(html, opts(clean)))
      expect(sanitizeUnsafe(html, opts(o)), JSON.stringify(o)).toBe(sanitizeUnsafe(html, opts(clean)))
    }
    for (const o of ['body', 1, true]) {
      expect(() => sanitize('x', opts(o)), JSON.stringify(o)).toThrow(TypeError)
      expect(() => sanitizeUnsafe('x', opts(o)), JSON.stringify(o)).toThrow(TypeError)
    }
  })

  test('sanitizers share nothing per call', () => {
    const a = use({ elements: ['b'] })
    const c = use({ elements: ['i'] })
    // Unlisted elements are removed with their contents (the spec's answer).
    expect(a.sanitize('<b>1</b><i>2</i>')).toBe('<b>1</b>')
    expect(c.sanitize('<b>1</b><i>2</i>', { context: 'td' })).toBe('<i>2</i>')
    expect(a.sanitizeUnsafe('<b>1</b><i>2</i>')).toBe('<b>1</b>')
    expect(sanitize('<b>1</b><i>2</i>', { sanitizer: { elements: ['i'] } })).toBe('<i>2</i>')
    expect(a.sanitize('<b>1</b><i>2</i>')).toBe('<b>1</b>')
  })
})

describe('Sanitizer modifiers: the spec algorithms and return values', () => {
  test('allowElement', () => {
    // Global allow list: add, or replace an entry that differs.
    const s = new Sanitizer({ elements: ['p'], attributes: ['id'], replaceWithChildrenElements: ['b'] })
    expect(s.allowElement('p')).toBe(false)
    expect(s.allowElement('span')).toBe(true)
    expect(s.allowElement('span')).toBe(false)
    expect(s.allowElement('b')).toBe(true)
    expect(config(s).replaceWithChildrenElements).toEqual([])
    // Per-element lists are fixed up against the global one (id is global; data-* only without dataAttributes).
    expect(s.allowElement({ name: 'p', attributes: ['id', 'title', 'title', 'data-x'], removeAttributes: ['id', 'class'] })).toBe(true)
    expect((config(s).elements as unknown[]).find((e) => (e as { name: string }).name === 'p')).toEqual({
      name: 'p', namespace: HTML_NS, attributes: [{ name: 'title', namespace: null }], removeAttributes: [{ name: 'id', namespace: null }],
    })
    expect(s.allowElement({ name: 'p', attributes: ['title'], removeAttributes: ['id'] })).toBe(false)
    // Global remove list: removes from removeElements; per-element lists are "not supported".
    const r = new Sanitizer({ removeElements: ['a'], replaceWithChildrenElements: ['b'] })
    expect(r.allowElement('x')).toBe(false)
    expect(r.allowElement({ name: 'a', attributes: ['href'] })).toBe(false)
    expect(r.allowElement({ name: 'a', removeAttributes: ['href'] })).toBe(false)
    expect(r.allowElement('a')).toBe(true)
    expect(r.allowElement('b')).toBe(true)
    expect(config(r)).toMatchObject({ removeElements: [], replaceWithChildrenElements: [] })
  })

  test('removeElement and replaceElementWithChildren', () => {
    const s = new Sanitizer({ elements: ['p', 'b'], replaceWithChildrenElements: ['i'] })
    expect(s.removeElement('span')).toBe(false)
    expect(s.removeElement('p')).toBe(true)
    expect(s.removeElement('i')).toBe(true)
    expect(names(config(s).elements)).toEqual(['b'])
    expect(s.replaceElementWithChildren('b')).toBe(true)
    expect(s.replaceElementWithChildren('b')).toBe(false)
    expect(s.replaceElementWithChildren('html')).toBe(false)
    expect(s.replaceElementWithChildren({ name: 'svg', namespace: SVG_NS })).toBe(false)
    expect(config(s)).toMatchObject({ elements: [], replaceWithChildrenElements: [{ name: 'b', namespace: HTML_NS }] })
    const r = new Sanitizer({ removeElements: ['p'] })
    expect(r.removeElement('p')).toBe(false)
    expect(r.removeElement('q')).toBe(true)
    expect(names(config(r).removeElements)).toEqual(['p', 'q'])
  })

  test('allowAttribute and removeAttribute', () => {
    const s = new Sanitizer({ attributes: ['id'], elements: [{ name: 'p', attributes: ['title'] }] })
    expect(s.allowAttribute('id')).toBe(false)
    // Allowing globally removes the per-element entry.
    expect(s.allowAttribute('title')).toBe(true)
    expect(config(s).elements).toEqual([{ name: 'p', namespace: HTML_NS, attributes: [] }])
    // dataAttributes is true (permissive default): a data attribute is not added.
    expect(s.allowAttribute('data-x')).toBe(false)
    expect(s.removeAttribute('id')).toBe(true)
    expect(s.removeAttribute('id')).toBe(false)
    expect(names(config(s).attributes)).toEqual(['title'])
    const r = new Sanitizer({ removeAttributes: ['id'] })
    expect(r.allowAttribute('title')).toBe(false)
    expect(r.allowAttribute('id')).toBe(true)
    expect(r.removeAttribute('class')).toBe(true)
    expect(r.removeAttribute('class')).toBe(false)
    expect(config(r).removeAttributes).toEqual([{ name: 'class', namespace: null }])
  })

  test('processing instructions, comments, data attributes', () => {
    const s = new Sanitizer({ processingInstructions: ['a'] })
    expect(s.allowProcessingInstruction('a')).toBe(false)
    expect(s.allowProcessingInstruction({ target: 'b' })).toBe(true)
    expect(s.removeProcessingInstruction('a')).toBe(true)
    expect(s.removeProcessingInstruction('a')).toBe(false)
    expect(config(s).processingInstructions).toEqual([{ target: 'b' }])
    const r = new Sanitizer({})
    expect(r.removeProcessingInstruction('x')).toBe(true)
    expect(r.allowProcessingInstruction('x')).toBe(true)
    expect(r.allowProcessingInstruction('x')).toBe(false)
    expect(r.setComments(true)).toBe(false)
    expect(r.setComments(false)).toBe(true)
    // No global allow list: setDataAttributes changes nothing.
    expect(r.setDataAttributes(true)).toBe(false)
    const d = new Sanitizer({ attributes: ['data-x', 'id'], dataAttributes: false, elements: [{ name: 'p', attributes: ['data-y'] }] })
    expect(d.setDataAttributes(false)).toBe(false)
    expect(d.setDataAttributes(true)).toBe(true)
    // Listed custom data attributes are dropped: dataAttributes covers them.
    expect(config(d)).toMatchObject({ attributes: [{ name: 'id', namespace: null }], dataAttributes: true, elements: [{ name: 'p', attributes: [] }] })
  })

  test('removeUnsafe', () => {
    const s = new Sanitizer({ elements: ['p', 'script', { name: 'a', attributes: ['href', 'onclick'] }], attributes: ['onload'] })
    expect(s.removeUnsafe()).toBe(true)
    expect(names(config(s).elements)).toEqual(['a', 'p'])
    expect(config(s)).toMatchObject({ attributes: [], javascriptURLs: false, elements: [{ name: 'a', attributes: [{ name: 'href' }] }, { name: 'p' }] })
    expect(s.removeUnsafe()).toBe(false)
    expect(new Sanitizer().removeUnsafe()).toBe(false)
    // After removeUnsafe(), sanitizeUnsafe() is as safe as sanitize().
    const t = new Sanitizer({})
    t.removeUnsafe()
    const html = '<p onclick=x()>a<script>y()</script><a href="javascript:z()">b</a></p>'
    expect(sanitizeUnsafe(html, { sanitizer: t })).toBe(sanitize(html, { sanitizer: new Sanitizer({}) }))
  })

  test('arguments are converted and validated like config entries (TypeError)', () => {
    const s = new Sanitizer({ elements: [], attributes: [] })
    for (const f of [
      () => s.allowElement({ namespace: HTML_NS } as never),
      () => s.allowElement(null as never),
      () => s.allowElement({ name: 'p', $setAttributes: { 'a b': 'x' } }),
      () => s.allowAttribute({ name: 'title', $value: { type: 'style', properties: [] } }),
      () => s.allowAttribute({ name: 'href', $value: { type: 'url', schemes: { 'https:': true } } }),
      () => s.removeProcessingInstruction({ name: 'x' } as never),
      () => s.allowAttribute(Symbol('x') as never),
    ]) {
      expect(f, f.toString()).toThrow(TypeError)
    }
    expect(config(s)).toEqual(config(new Sanitizer({ elements: [], attributes: [] })))
    // Strings and other values convert as WebIDL converts them (DOMString; booleans).
    expect(s.allowElement(42 as never)).toBe(true)
    expect(names(config(s).elements)).toEqual(['42'])
    expect(s.setComments('' as never)).toBe(true)
    expect(config(s).comments).toBe(false)
  })

  test('arguments: unknown keys are ignored, as in configs', () => {
    const calls: [(s: Sanitizer) => boolean, (s: Sanitizer) => boolean][] = [
      [(s) => s.allowElement({ name: 'p', attribute: [], $value: 1 } as never), (s) => s.allowElement({ name: 'p' })],
      [(s) => s.allowElement({ name: 'a', attributes: [{ name: 'href', ns: null, $value: { type: 'url', schemes: { https: true }, allow: [] } }] } as never),
        (s) => s.allowElement({ name: 'a', attributes: [{ name: 'href', $value: { type: 'url', schemes: { https: true } } }] })],
      [(s) => s.removeElement({ name: 'p', attributes: [] } as never), (s) => s.removeElement('p')],
      [(s) => s.replaceElementWithChildren({ name: 'p', $setAttributes: { a: 'b' } } as never), (s) => s.replaceElementWithChildren('p')],
      [(s) => s.allowAttribute({ name: 'href', ns: null } as never), (s) => s.allowAttribute('href')],
      [(s) => s.removeAttribute({ name: 'href', $value: { type: 'url' } } as never), (s) => s.removeAttribute('href')],
      [(s) => s.allowProcessingInstruction({ target: 'x', data: 'y' } as never), (s) => s.allowProcessingInstruction('x')],
    ]
    for (const [withUnknown, clean] of calls) {
      for (const c of [{ elements: [], attributes: [] }, {}]) {
        const a = new Sanitizer(c)
        const b = new Sanitizer(c)
        expect(withUnknown(a), withUnknown.toString()).toBe(clean(b))
        expect(config(a), withUnknown.toString()).toEqual(config(b))
      }
    }
  })
})

describe('compiled tables: cached per Sanitizer, dropped by changes', () => {
  test('sanitize, modify, sanitize again reflects the change, in both methods', () => {
    const s = new Sanitizer({ elements: ['p'] })
    const html = '<p>a<b>b</b><i>c</i></p>'
    expect(sanitize(html, { sanitizer: s })).toBe('<p>a</p>')
    expect(sanitizeUnsafe(html, { sanitizer: s })).toBe('<p>a</p>')
    expect(s.allowElement('b')).toBe(true)
    expect(sanitize(html, { sanitizer: s })).toBe('<p>a<b>b</b></p>')
    expect(sanitizeUnsafe(html, { sanitizer: s })).toBe('<p>a<b>b</b></p>')
    expect(s.replaceElementWithChildren('i')).toBe(true)
    expect(sanitize(html, { sanitizer: s })).toBe('<p>a<b>b</b>c</p>')
    expect(s.removeElement('b')).toBe(true)
    expect(sanitizeUnsafe(html, { sanitizer: s })).toBe('<p>ac</p>')
    expect(s.setComments(false)).toBe(true)
    expect(sanitize('<p>a<!--x--></p>', { sanitizer: s })).toBe('<p>a</p>')
    // No change: still right.
    expect(s.setComments(false)).toBe(false)
    expect(sanitize('<p>a<!--x--></p>', { sanitizer: s })).toBe('<p>a</p>')
  })

  test('modifying a new Sanitizer() leaves the default (and other default Sanitizers) alone', () => {
    const a = new Sanitizer()
    const other = new Sanitizer()
    const html = '<p>a<custom-el>b</custom-el></p><div>c</div>'
    expect(sanitize(html, { sanitizer: a })).toBe('<p>a</p><div>c</div>')
    a.allowElement('custom-el')
    a.removeElement('div')
    expect(sanitize(html, { sanitizer: a })).toBe('<p>a<custom-el>b</custom-el></p>')
    expect(sanitize(html, { sanitizer: other })).toBe('<p>a</p><div>c</div>')
    expect(sanitize(html)).toBe('<p>a</p><div>c</div>')
    expect(new Sanitizer().get()).toEqual(other.get())
  })

  test('removeUnsafe() on a Sanitizer changes what sanitizeUnsafe() keeps', () => {
    const s = new Sanitizer({ elements: ['p', 'script'] })
    expect(sanitizeUnsafe('<p>a</p><script>x</script>', { sanitizer: s })).toBe('<p>a</p><script>x</script>')
    s.removeUnsafe()
    expect(sanitizeUnsafe('<p>a</p><script>x</script>', { sanitizer: s })).toBe('<p>a</p>')
  })
})

describe('get()', () => {
  test('canonical, sorted, a fresh copy every time', () => {
    const s = new Sanitizer({ elements: ['b', { name: 'a', attributes: ['title', 'href'] }, { name: 'x', namespace: null }], attributes: [] })
    const c = config(s)
    expect(c).toEqual({
      attributes: [],
      comments: true,
      dataAttributes: true,
      elements: [
        { name: 'x', namespace: null, removeAttributes: [] },
        { name: 'a', namespace: HTML_NS, attributes: [{ name: 'href', namespace: null }, { name: 'title', namespace: null }] },
        { name: 'b', namespace: HTML_NS, removeAttributes: [] },
      ],
      javascriptURLs: true,
      removeProcessingInstructions: [],
    })
    expect(Object.keys(c)).toEqual(['attributes', 'comments', 'dataAttributes', 'elements', 'javascriptURLs', 'removeProcessingInstructions'])
    expect(s.get()).not.toBe(s.get())
    ;(c.elements as unknown[]).length = 0
    ;(c.attributes as unknown[]).push({ name: 'onclick', namespace: null })
    c.comments = false
    expect(config(s).elements).toHaveLength(3)
    expect(config(s).attributes).toEqual([])
    expect(config(s).comments).toBe(true)
  })

  test('$ extensions included as stored, and isolated', () => {
    const s = new Sanitizer({
      elements: [{ name: 'a', attributes: [{ name: 'href', $value: { type: 'url', schemes: { HTTPS: ['Example.COM'], mailto: true } } }], $setAttributes: { REL: 'nofollow' } }],
      attributes: [{ name: 'class', $value: { type: 'tokens', allow: ['x'] } }],
      dataAttributes: false,
      $urls: { relative: false },
    })
    const c = config(s)
    expect(c).toEqual({
      attributes: [{ name: 'class', namespace: null, $value: { type: 'tokens', allow: ['x'] } }],
      comments: true,
      dataAttributes: false,
      elements: [{
        name: 'a', namespace: HTML_NS,
        attributes: [{ name: 'href', namespace: null, $value: { type: 'url', schemes: { https: ['example.com'], mailto: true } } }],
        $setAttributes: { rel: 'nofollow' },
      }],
      javascriptURLs: true,
      removeProcessingInstructions: [],
      $urls: { relative: false },
    })
    ;((c.attributes as { $value: { allow: string[] } }[])[0]!.$value.allow).push('y')
    ;(c.$urls as { relative: boolean }).relative = true
    expect(sanitize('<a class="x y">a</a>', { sanitizer: s })).toBe('<a class="x" rel="nofollow">a</a>')
    expect(config(s).$urls).toEqual({ relative: false })
  })

  test('round trip: new Sanitizer(s.get()) has the same configuration and behavior', () => {
    const configs: (SanitizerConfig | undefined)[] = [
      undefined, {}, { removeElements: ['b'], removeAttributes: ['id'], replaceWithChildrenElements: ['i'] },
      { elements: ['p', { name: 'a', attributes: [{ name: 'href', $value: { type: 'url', schemes: { https: true } } }], $setAttributes: { rel: 'x' } }],
        attributes: ['title'], dataAttributes: false, $urls: { schemes: { https: ['*.example.com'], mailto: true }, schemeRelative: ['*.example.com'] } },
    ]
    const html = '<p title=t id=i>a<b>b</b><i>c</i><a href="https://a.example.com/" rel=y>d</a><a href="http://x/">e</a><!--f--></p>'
    for (const c of configs) {
      const s = new Sanitizer(c)
      const t = new Sanitizer(s.get())
      expect(t.get(), JSON.stringify(c)).toEqual(s.get())
      expect(new Sanitizer(JSON.parse(JSON.stringify(s.get())) as SanitizerConfig).get()).toEqual(s.get())
      expect(sanitize(html, { sanitizer: t })).toBe(sanitize(html, { sanitizer: s }))
      expect(sanitizeUnsafe(html, { sanitizer: t })).toBe(sanitizeUnsafe(html, { sanitizer: s }))
    }
  })

  test('the input config is copied: changing it later changes nothing', () => {
    const input = { elements: ['p'], attributes: [{ name: 'class', $value: { type: 'tokens' as const, allow: ['x'] } }] }
    const s = new Sanitizer(input)
    input.elements.push('script')
    input.attributes[0]!.$value.allow.push('y')
    expect(names(config(s).elements)).toEqual(['p'])
    expect(sanitize('<p class="x y">a</p>', { sanitizer: s })).toBe('<p class="x">a</p>')
  })
})

describe('$ extensions and the modifiers', () => {
  const href = (rule: object) => ({ name: 'href', $value: { type: 'url', ...rule } }) as never
  const links = '<a href="https://x.example/">a</a><a href="mailto:m@x.example">b</a><a href="/r">c</a>'

  test('an entry carries its extension data; replacing it replaces the data wholesale', () => {
    const s = new Sanitizer({ elements: ['a'], attributes: [href({ schemes: { https: true } })] })
    expect(sanitize(links, { sanitizer: s })).toBe('<a href="https://x.example/">a</a><a>b</a><a href="/r">c</a>')
    // The same entry: no change. A different $value: replaced (true).
    expect(s.allowAttribute(href({ schemes: { https: true } }))).toBe(false)
    expect(s.allowAttribute(href({ schemes: { mailto: true } }))).toBe(true)
    expect(sanitize(links, { sanitizer: s })).toBe('<a>a</a><a href="mailto:m@x.example">b</a><a href="/r">c</a>')
    // A plain allowAttribute('href') drops the old $value.
    expect(s.allowAttribute('href')).toBe(true)
    expect(config(s).attributes).toEqual([{ name: 'href', namespace: null }])
    expect(sanitize(links, { sanitizer: s })).toBe(links)
    expect(s.allowAttribute('href')).toBe(false)
  })

  test('removing an entry removes its extension data', () => {
    const s = new Sanitizer({ elements: ['a'], attributes: [href({ schemes: { https: true } })] })
    expect(s.removeAttribute('href')).toBe(true)
    expect(s.allowAttribute('href')).toBe(true)
    expect(config(s).attributes).toEqual([{ name: 'href', namespace: null }])
    expect(sanitize(links, { sanitizer: s })).toBe(links)
  })

  test('allowElement replaces the element entry, $setAttributes and per-element $value included', () => {
    const s = new Sanitizer({ elements: [{ name: 'a', attributes: [href({ schemes: { https: true } })], $setAttributes: { rel: 'nofollow' } }] })
    expect(sanitize(links, { sanitizer: s })).toBe('<a href="https://x.example/" rel="nofollow">a</a><a rel="nofollow">b</a><a href="/r" rel="nofollow">c</a>')
    expect(s.allowElement({ name: 'a', attributes: [href({ schemes: { https: true } })], $setAttributes: { rel: 'nofollow' } })).toBe(false)
    expect(s.allowElement({ name: 'a', attributes: ['href'] })).toBe(true)
    expect(config(s).elements).toEqual([{ name: 'a', namespace: HTML_NS, attributes: [{ name: 'href', namespace: null }] }])
    expect(sanitize(links, { sanitizer: s })).toBe(links)
    expect(s.allowElement({ name: 'a', attributes: ['href'], $setAttributes: { target: '_blank' } })).toBe(true)
    expect(sanitize('<a href="/r">c</a>', { sanitizer: s })).toBe('<a href="/r" target="_blank">c</a>')
    // removeElement drops the entry and its data.
    expect(s.removeElement('a')).toBe(true)
    expect(s.allowElement('a')).toBe(true)
    // A bare entry (no global attribute list): any attribute, nothing set.
    expect(sanitize('<a href="/r" title=t>c</a>', { sanitizer: s })).toBe('<a href="/r" title="t">c</a>')
  })

  test('with a global remove list there is nowhere to keep a $value or $setAttributes: false, no change', () => {
    const s = new Sanitizer({ removeAttributes: ['href'], removeElements: ['a'] })
    const before = s.get()
    expect(s.allowAttribute(href({ schemes: { https: true } }))).toBe(false)
    expect(s.allowElement({ name: 'a', $setAttributes: { rel: 'x' } })).toBe(false)
    expect(s.get()).toEqual(before)
  })

  test('$urls is never touched by the modifiers', () => {
    const s = new Sanitizer({ $urls: { schemes: { https: true } } })
    s.removeElement('a')
    s.allowElement('a')
    s.removeAttribute('href')
    s.allowAttribute('href')
    s.setComments(false)
    s.removeUnsafe()
    expect(config(s).$urls).toEqual({ schemes: { https: true } })
    expect(sanitize('<a href="http://x/">a</a>', { sanitizer: s })).toBe('<a>a</a>')
  })

  test('removeUnsafe() also removes the unsafe $ data: javascript schemes and unsafe $setAttributes', () => {
    const s = new Sanitizer({
      elements: [{ name: 'a', attributes: [href({ schemes: { javascript: true, https: true } })], $setAttributes: { onclick: 'x()', rel: 'nofollow' } }],
      $urls: { schemes: { javascript: true } },
    })
    expect(sanitizeUnsafe('<a href="javascript:y()">a</a>', { sanitizer: s })).toBe('<a href="javascript:y()" onclick="x()" rel="nofollow">a</a>')
    expect(sanitize('<a href="javascript:y()">a</a>', { sanitizer: s })).toBe('<a rel="nofollow">a</a>')
    expect(s.removeUnsafe()).toBe(true)
    const after = config(s)
    expect(after).toMatchObject({
      elements: [{ name: 'a', attributes: [{ name: 'href', $value: { type: 'url', schemes: { https: true } } }], $setAttributes: { rel: 'nofollow' } }],
      $urls: { schemes: {} },
      javascriptURLs: false,
    })
    expect(names(after.removeAttributes)).toContain('onclick')
    expect(s.removeUnsafe()).toBe(false)
    // The compiled tables were rebuilt: sanitizeUnsafe() now gives what sanitize() gives.
    expect(sanitizeUnsafe('<a href="javascript:y()">a</a>', { sanitizer: s })).toBe('<a rel="nofollow">a</a>')
    expect(sanitize('<a href="javascript:y()">a</a>', { sanitizer: s })).toBe('<a rel="nofollow">a</a>')
  })

  test('removeUnsafe() returns true when only $ data changes', () => {
    // Each Sanitizer is first made safe for the spec's part, so later calls can only change $ data.
    const plain = new Sanitizer({ elements: ['p'], attributes: [], javascriptURLs: false })
    plain.removeUnsafe()
    expect(plain.removeUnsafe()).toBe(false)
    const urls = new Sanitizer({ elements: ['a'], attributes: ['href'], javascriptURLs: false, $urls: { schemes: { javascript: true, https: true } } })
    urls.removeUnsafe()
    urls.allowAttribute({ name: 'href', $value: { type: 'url', schemes: { JavaScript: true } } })
    expect(urls.removeUnsafe()).toBe(true)
    expect(config(urls).attributes).toEqual([{ name: 'href', namespace: null, $value: { type: 'url', schemes: {} } }])
    expect(urls.removeUnsafe()).toBe(false)
    const style = new Sanitizer({ elements: ['p'], attributes: [{ name: 'style', $value: { type: 'style', properties: ['background'], urls: { schemes: { javascript: true } } } }], javascriptURLs: false })
    style.removeUnsafe()
    expect(config(style).attributes).toEqual([{ name: 'style', namespace: null, $value: { type: 'style', properties: ['background'], urls: { schemes: {} } } }])
    const set = new Sanitizer({ elements: ['p'], attributes: [], javascriptURLs: false })
    set.removeUnsafe()
    expect(set.allowElement({ name: 'a', $setAttributes: { href: 'javascript:x', title: 't' } })).toBe(true)
    expect(set.allowElement({ name: 'animate', namespace: 'http://www.w3.org/2000/svg', $setAttributes: { attributeName: 'xlink:href' } })).toBe(true)
    expect(set.removeUnsafe()).toBe(true)
    const els = config(set).elements as Record<string, unknown>[]
    expect(els.find((e) => e.name === 'a')!.$setAttributes).toEqual({ title: 't' })
    expect(els.find((e) => e.name === 'animate')!.$setAttributes).toBeUndefined()
    expect(set.removeUnsafe()).toBe(false)
  })

  test('setJavascriptURLs(): the spec method; only sanitizeUnsafe() honors it', () => {
    const s = new Sanitizer({ elements: [{ name: 'a', attributes: ['href'] }], attributes: [] })
    const html = '<a href="javascript:x()">a</a>'
    expect(sanitizeUnsafe(html, { sanitizer: s })).toBe(html)
    expect(s.setJavascriptURLs(true)).toBe(false)
    expect(s.setJavascriptURLs(false)).toBe(true)
    expect(config(s).javascriptURLs).toBe(false)
    expect(sanitizeUnsafe(html, { sanitizer: s })).toBe('<a>a</a>')
    expect(s.setJavascriptURLs(false)).toBe(false)
    expect(s.setJavascriptURLs(1 as unknown as boolean)).toBe(true)
    expect(sanitizeUnsafe(html, { sanitizer: s })).toBe(html)
    expect(sanitize(html, { sanitizer: s })).toBe('<a>a</a>')
    // The default Sanitizer is not shared state.
    const d = new Sanitizer()
    expect(d.setJavascriptURLs(true)).toBe(true)
    expect(new Sanitizer().get().javascriptURLs).toBe(false)
  })

})

/** A config with unknown keys: no error, and get() and both methods' output as for `clean` (the keys are ignored). */
function ignored(withUnknown: unknown, clean: SanitizerConfig) {
  const where = JSON.stringify(withUnknown)
  const c = withUnknown as SanitizerConfig
  expect(config(new Sanitizer(c)), where).toEqual(config(new Sanitizer(clean)))
  for (const html of IGNORED_INPUTS) {
    expect(sanitize(html, { sanitizer: new Sanitizer(c) }), where).toBe(sanitize(html, { sanitizer: new Sanitizer(clean) }))
    expect(sanitizeUnsafe(html, { sanitizer: new Sanitizer(c) }), where).toBe(sanitizeUnsafe(html, { sanitizer: new Sanitizer(clean) }))
    expect(sanitize(html, { sanitizer: c }), where).toBe(sanitize(html, { sanitizer: clean }))
    expect(sanitizeUnsafe(html, { sanitizer: c }), where).toBe(sanitizeUnsafe(html, { sanitizer: clean }))
  }
}
const IGNORED_INPUTS = [
  '<p title="ltr" class="a b" style="color:red;background:url(https://x/)" id=i><a href="javascript:x()" rel=r>a</a><a href="//h/" ping="https://a.com/">b</a><b onclick=y()>c</b><?pi x?><!--c--></p>',
  '<div data-x=1 lang=en><img src="https://a.com/i" srcset="data:x 1x"><svg><a href="https://b.com/"><text>t</text></a></svg></div>',
]

describe('unknown keys are ignored, at every level (rule 4)', () => {
  test('spec levels', () => {
    ignored({ elementz: [] }, {})
    ignored({ elements: [{ name: 'a', attribute: [] }] }, { elements: [{ name: 'a' }] })
    ignored({ elements: [{ name: 'a', attributes: [{ name: 'href', ns: null }] }] }, { elements: [{ name: 'a', attributes: ['href'] }] })
    ignored({ elements: [{ name: 'a', removeAttributes: [{ name: 'href', $value: { type: 'url' } }] }] }, { elements: [{ name: 'a', removeAttributes: ['href'] }] })
    ignored({ removeElements: [{ name: 'a', attributes: [] }] }, { removeElements: ['a'] })
    ignored({ removeElements: [{ name: 'a', $setAttributes: { rel: 'x' } }] }, { removeElements: ['a'] })
    ignored({ replaceWithChildrenElements: [{ name: 'a', x: 1 }] }, { replaceWithChildrenElements: ['a'] })
    ignored({ attributes: [{ name: 'a', value: 1 }] }, { attributes: ['a'] })
    ignored({ removeAttributes: [{ name: 'title', $value: { type: 'exact', allow: [] } }] }, { removeAttributes: ['title'] })
    ignored({ processingInstructions: [{ target: 'x', data: 'y' }] }, { processingInstructions: ['x'] })
    ignored({ removeProcessingInstructions: [{ target: 'x', name: 'y' }] }, { removeProcessingInstructions: ['x'] })
    ignored({ testConfig: [1, 2, 3], attr: ['test', 'i', 'am'] }, {})
  })

  test('unknown $ keys, at the top and on entries', () => {
    ignored({ $url: { schemes: { javascript: true } } }, {})
    ignored({ $value: { type: 'exact', allow: [] } }, {})
    ignored({ $setAttributes: { onclick: 'x()' } }, {})
    ignored({ $future: 1, elements: ['a', 'p'] }, { elements: ['a', 'p'] })
    ignored({ elements: [{ name: 'a', $urls: { schemes: {} }, $set: { rel: 'x' } }] }, { elements: ['a'] })
    ignored({ elements: [{ name: 'p', attributes: [{ name: 'title', $values: { type: 'exact', allow: [] } }] }] }, { elements: [{ name: 'p', attributes: ['title'] }] })
  })

  test('extension levels: only known members are read, never echoed by get()', () => {
    ignored({ $urls: { scheme: ['https'] } }, { $urls: {} })
    ignored({ $urls: { schemes: { https: true }, host: ['a.com'], $x: 1 } }, { $urls: { schemes: { https: true } } })
    // The old `hosts` member is an unknown key now.
    ignored({ $urls: { schemes: { https: true }, hosts: ['a.com'] } }, { $urls: { schemes: { https: true } } })
    ignored({ attributes: [{ name: 'href', $value: { type: 'url', host: ['a.com'] } }] }, { attributes: [{ name: 'href', $value: { type: 'url' } }] })
    ignored({ attributes: [{ name: 'class', $value: { type: 'tokens', allow: ['a'], deny: ['a'] } }] }, { attributes: [{ name: 'class', $value: { type: 'tokens', allow: ['a'] } }] })
    ignored({ attributes: [{ name: 'style', $value: { type: 'style', properties: ['color'], url: { schemes: {} } } }] },
      { attributes: [{ name: 'style', $value: { type: 'style', properties: ['color'] } }] })
    ignored({ attributes: [{ name: 'style', $value: { type: 'style', properties: ['background'], urls: { host: ['x.com'] } } }] },
      { attributes: [{ name: 'style', $value: { type: 'style', properties: ['background'], urls: {} } }] })
    // Another type's members don't apply: an exact rule with `schemes`, a url rule with `allow`.
    ignored({ attributes: [{ name: 'title', $value: { type: 'exact', allow: ['ltr'], schemes: { javascript: true }, properties: [] } }] },
      { attributes: [{ name: 'title', $value: { type: 'exact', allow: ['ltr'] } }] })
    ignored({ elements: [{ name: 'a', attributes: [{ name: 'href', $value: { type: 'url', schemes: { https: true }, allow: ['javascript:*'], important: true } }] }] },
      { elements: [{ name: 'a', attributes: [{ name: 'href', $value: { type: 'url', schemes: { https: true } } }] }] })
  })

  test('known keys keep their validation: an unknown key never excuses an invalid known one', () => {
    bad({ $value: 1, $urls: { schemes: 'https', extra: 1 } })
    bad({ attributes: [{ name: 'href', $value: { type: 'regex', allow: [] } }] })
    bad({ attributes: [{ name: 'href', $value: { kind: 'url' } }] })
    bad({ attributes: [{ name: 'title', $value: { type: 'exact', extra: true } }] })
    bad({ elements: [{ name: 'a', $setAttributes: { rel: 1 }, $x: 1 }] })
    bad({ elements: [], removeElements: [], unknown: 1 })
  })

  test('a known key with undefined is absent', () => {
    expect(use({ elements: undefined, $urls: undefined } as unknown as SanitizerConfig).sanitize('<b>x</b>')).toBe('<b>x</b>')
  })
})

describe('extension validation (TypeError)', () => {
  test('$value', () => {
    for (const $value of [null, 'url', [], { type: 'regex', allow: [] }, { allow: [] }, { type: 'exact' }, { type: 'tokens', allow: 'a' },
      { type: 'tokens', allow: [1] }, { type: 'exact', allow: [/x/] }, { type: 'url', schemes: 'https' },
      { type: 'url', schemes: { 'https:': true } }, { type: 'url', relative: 1 }, { type: 'url', schemeRelative: 'no' }]) {
      bad({ attributes: [{ name: 'href', $value }] })
    }
  })

  test("type 'style' only on the style attribute", () => {
    bad({ attributes: [{ name: 'title', $value: { type: 'style', properties: [] } }] })
    bad({ attributes: [{ name: 'style', namespace: XLINK_NS, $value: { type: 'style', properties: [] } }] })
    bad({ elements: [{ name: 'p', attributes: [{ name: 'data-style', $value: { type: 'style', properties: [] } }] }] })
    expect(() => use({ attributes: [{ name: 'style', namespace: '', $value: { type: 'style', properties: [] } }] })).not.toThrow()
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
    expect(() => use(style({ properties: ['color', '--Custom', '-webkit-box'], important: false }) as SanitizerConfig)).not.toThrow()
  })

  test('schemes: a plain object of scheme -> true or a host list', () => {
    for (const schemes of [['https'], new Map([['https', true]]), new (class { https = true })(), 'https', null, true]) bad({ $urls: { schemes } })
    for (const key of ['https:', '', '1http', 'ht tp', 'http/', 'é', '-x']) bad({ $urls: { schemes: { [key]: true } } })
    // Keys equal after ASCII lowercasing.
    bad({ $urls: { schemes: { https: true, HTTPS: true } } })
    bad({ $urls: { schemes: { Https: ['a.example'], hTTPS: true } } })
    // Values: true or a list of hosts (any iterable object, not a string).
    for (const v of [1, 'a.example', null, {}, [1]]) bad({ $urls: { schemes: { https: v } } })
    // false is the same as leaving the key out (still validated as a scheme name); get() drops it.
    const f = use({ $urls: { schemes: { https: true, HTTP: false, mailto: false } } })
    expect(config(f.sanitizer).$urls).toEqual({ schemes: { https: true } })
    expect(f.sanitizeUnsafe('<a href="http://a.example/">x</a><a href="mailto:x@a.example">y</a>')).toBe('<a>x</a><a>y</a>')
    expect(config(use({ $urls: { schemes: { javascript: false } } }).sanitizer).$urls).toEqual({ schemes: {} })
    expect(use({ $urls: { schemes: { javascript: false } } }).sanitizeUnsafe('<a href="https://a.example/">x</a>')).toBe('<a>x</a>')
    bad({ $urls: { schemes: { 'https:': false } } })
    expect(config(use({ $urls: { schemes: { HTTPS: new Set(['A.example']), Foo: true, 'web+x': true } } } as unknown as SanitizerConfig).sanitizer).$urls)
      .toEqual({ schemes: { https: ['a.example'], foo: true, 'web+x': true } })
    // Scheme names that are Object.prototype members stay plain keys.
    expect(config(use({ $urls: { schemes: { constructor: true as const, tostring: ['a.example'] } } }).sanitizer).$urls)
      .toEqual({ schemes: { constructor: true, tostring: ['a.example'] } })
    expect(use({ $urls: { schemes: { constructor: true as const } } }).sanitize('<a href="constructor:x">a</a><a href="tostring:x">b</a>'))
      .toBe('<a href="constructor:x">a</a><a>b</a>')
    // {}: no absolute URLs at all.
    expect(use({ $urls: { schemes: {} } }).sanitize('<a href="https://x/">a</a><a href="/y">b</a>')).toBe('<a>a</a><a href="/y">b</a>')
  })

  test('a host list on a scheme whose URLs have no host throws (mailto is reserved)', () => {
    for (const scheme of ['mailto', 'tel', 'sms', 'data', 'javascript', 'about', 'blob', 'MailTo']) {
      bad({ $urls: { schemes: { [scheme]: ['a.example'] } } })
      bad({ $urls: { schemes: { [scheme]: [] } } })
      expect(() => use({ $urls: { schemes: { [scheme]: true } } })).not.toThrow()
    }
    for (const scheme of ['http', 'https', 'ws', 'wss', 'ftp', 'file', 'foo']) {
      expect(() => use({ $urls: { schemes: { [scheme]: ['a.example'] } } })).not.toThrow()
    }
  })

  test('schemeRelative: a boolean or a host list', () => {
    for (const v of ['a.example', 1, null, {}, [1], ['a.example/']]) bad({ $urls: { schemeRelative: v } })
    expect(config(use({ $urls: { schemeRelative: new Set(['A.example:443']) } } as unknown as SanitizerConfig).sanitizer).$urls)
      .toEqual({ schemeRelative: ['a.example:443'] })
  })

  test('hosts must be hosts, optionally with a port', () => {
    for (const h of ['example.com/', 'a@example.com', '', '*', '*.', 'exa mple.com', '*.*.example.com',
      '//example.com', 'https://example.com', 'example.com?x', 'example.com#x', 'a\\b', 'https://example.com:8080', 'example.com:8080/x']) {
      bad({ $urls: { schemes: { https: [h] } } })
      bad({ $urls: { schemeRelative: [h] } })
    }
    // Invalid ports: empty, out of range, not ASCII digits, twice, or without a host.
    for (const h of ['example.com:', 'example.com:65536', 'example.com:99999999999999999999', 'example.com:-1', 'example.com:+80',
      'example.com: 80', 'example.com:8a', 'example.com:0x50', 'example.com:８０', 'example.com:80:80', ':8080', '*.:8080', '*:8080',
      '*.example.com:', '[::1]:', '::1', '::1:8080', '[::1]8080', 'a@example.com:80']) {
      bad({ $urls: { schemes: { https: [h] } } })
    }
    const ok = ['example.com', 'example.com.', '*.example.com', 'xn--bcher-kva.example', '127.0.0.1', '[::1]',
      'example.com:8080', '*.example.com:8080', '[::1]:8080', '127.0.0.1:1', 'example.com:0', 'example.com:65535', 'example.com:443']
    expect(() => use({ $urls: { schemes: { https: ok, foo: ok }, schemeRelative: ok } })).not.toThrow()
  })

  test('host ports are canonicalized; a default port is kept', () => {
    const hosts = ['Example.COM:08080', 'example.com:443', 'Example.com:80', '[0:0::1]:0080', '*.A.example:00']
    const canonical = ['example.com:8080', 'example.com:443', 'example.com:80', '[::1]:80', '*.a.example:0']
    const s = new Sanitizer({ $urls: { schemes: { https: hosts }, schemeRelative: hosts } })
    expect(config(s).$urls).toEqual({ schemes: { https: canonical }, schemeRelative: canonical })
  })

  test('schemes and hosts are canonicalized, not rejected', () => {
    const s = use({ elements: [{ name: 'a', attributes: [{ name: 'href', $value: { type: 'url',
      schemes: { HTTPS: ['WWW.Example.COM', '*.Bücher.example', '0x7f.1'] } } }] }] })
    for (const url of ['https://www.example.com/', 'https://a.xn--bcher-kva.example/', 'https://127.0.0.1/']) {
      expect(s.sanitize(`<a href="${url}">x</a>`), url).toBe(`<a href="${url}">x</a>`)
    }
    expect(s.sanitize('<a href="https://bücher.example/">x</a>')).toBe('<a>x</a>')
  })

  test('a javascript key in schemes: ignored by sanitize(), like javascriptURLs', () => {
    const html = '<a href="javascript:x()">a</a><a href="https://x/">b</a><img src="javascript:y">'
    const policy = { schemes: { https: true as const, javascript: true as const } }
    expect(use({ elements: ['a', 'img'], attributes: ['href', 'src'], $urls: policy }).sanitize(html))
      .toBe('<a>a</a><a href="https://x/">b</a><img>')
    expect(use({ elements: [{ name: 'a', attributes: [{ name: 'href', $value: { type: 'url', schemes: { javascript: true } } }] }] })
      .sanitize(html)).toBe('<a>a</a><a>b</a>')
    const u = use({ elements: [{ name: 'a', attributes: [{ name: 'href', $value: { type: 'url', schemes: { javascript: true } } }] }] })
    expect(u.sanitizeUnsafe('<a href="javascript:x()">a</a><a href="https://x/">b</a>')).toBe('<a href="javascript:x()">a</a><a>b</a>')
    expect(u.sanitize('<a href="javascript:x()">a</a><a href="https://x/">b</a>')).toBe('<a>a</a><a>b</a>')
  })

  test('null is an empty config, as in WebIDL', () => {
    expect(use(null as unknown as SanitizerConfig).sanitize('<b onclick=x()>a</b><script>y</script>')).toBe(use({}).sanitize('<b onclick=x()>a</b><script>y</script>'))
    expect(use(null as unknown as SanitizerConfig).sanitizeUnsafe('<b onclick=x()>a</b>')).toBe('<b onclick="x()">a</b>')
  })

  test('$setAttributes', () => {
    const set = (v: unknown) => ({ elements: [{ name: 'a', $setAttributes: v }] })
    bad(set(null))
    bad(set(['rel']))
    bad(set('rel=x'))
    bad(set({ rel: 1 }))
    bad(set({ 'a b': 'x' }))
    bad(set({ '': 'x' }))
    bad(set({ 'x"': 'x' }))
    bad(set({ '1x': 'x' }))
    bad(set({ rel: 'a', REL: 'b' }))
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
  const s = use({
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
    const g = use({ attributes: [{ name: 'title', $value: { type: 'exact', allow: ['*a*a*a*a*a*a*a*a*a*a*b'] } }] })
    const t0 = performance.now()
    expect(g.sanitize(`<p title="${'a'.repeat(100_000)}">x</p>`)).toBe('<p>x</p>')
    expect(performance.now() - t0).toBeLessThan(2000)
  })
})

describe('pattern escapes', () => {
  const exact = (...allow: string[]) => use({ attributes: [{ name: 'title', $value: { type: 'exact', allow } }] })
  const keep = (s: ReturnType<typeof use>, v: string) => s.sanitize(`<p title="${v}">x</p>`) !== '<p>x</p>'
  test('\\* matches a literal *, and is exact when no * is unescaped', () => {
    const s = exact('a\\*b')
    expect(keep(s, 'a*b')).toBe(true)
    for (const v of ['ab', 'axb', 'a**b', 'a\\*b']) expect(keep(s, v)).toBe(false)
  })
  test('\\\\ matches a literal backslash', () => {
    const s = exact('C:\\\\x', 'd\\\\*')
    expect(keep(s, 'C:\\x')).toBe(true)
    expect(keep(s, 'C:\\\\x')).toBe(false)
    expect(keep(s, 'C:x')).toBe(false)
    // An escaped backslash then a wildcard *.
    expect(keep(s, 'd\\')).toBe(true)
    expect(keep(s, 'd\\anything')).toBe(true)
    expect(keep(s, 'd')).toBe(false)
  })
  test('escaped and wildcard * mixed', () => {
    const s = exact('\\**\\*', '*-\\*-*')
    for (const v of ['**', '*abc*', '***']) expect(keep(s, v)).toBe(true)
    for (const v of ['*', 'a*', '*a']) expect(keep(s, v)).toBe(false)
    for (const v of ['x-*-y', '-*-']) expect(keep(s, v)).toBe(true)
    expect(keep(s, 'x-y-z')).toBe(false)
    const t = use({ attributes: [{ name: 'class', $value: { type: 'tokens', allow: ['\\*', 'is-\\*-*'] } }] })
    expect(t.sanitize('<p class="* ** is-*-on is-x-on x">a</p>')).toBe('<p class="* is-*-on">a</p>')
  })
  test('invalid escapes throw TypeError at validation', () => {
    for (const p of ['\\a', 'a\\', '\\', 'x\\-*', '\\\\\\']) {
      bad({ attributes: [{ name: 'title', $value: { type: 'exact', allow: [p] } }] })
      bad({ attributes: [{ name: 'class', $value: { type: 'tokens', allow: new Set(['ok', p]) } }] })
      bad({ attributes: [{ name: 'style', $value: { type: 'style', properties: { color: [p] } } }] })
    }
    expect(() => new Sanitizer({ attributes: [{ name: 'title', $value: { type: 'exact', allow: ['a\\b'] } }] })).toThrow(/backslash/)
    expect(() => new Sanitizer({}).allowAttribute({ name: 'title', $value: { type: 'exact', allow: ['a\\'] } })).toThrow(TypeError)
    expect(() => new Sanitizer({}).allowElement({ name: 'p', attributes: [{ name: 'title', $value: { type: 'tokens', allow: ['\\x'] } }] })).toThrow(TypeError)
    // Host lists are not patterns: their own syntax, unchanged.
    expect(() => use({ $urls: { schemes: { https: ['*.example.com'] } } })).not.toThrow()
  })
  test('escaped globs stay linear', () => {
    const g = exact('*a\\**a\\**a\\**a\\**a\\**b')
    const t0 = performance.now()
    expect(g.sanitize(`<p title="${'a*'.repeat(50_000)}">x</p>`)).toBe('<p>x</p>')
    expect(performance.now() - t0).toBeLessThan(2000)
  })
  test('CSS value patterns', () => {
    const s = use({
      elements: [{ name: 'p', attributes: [{ name: 'style', $value: { type: 'style', properties: { '--x': ['a\\*b', 'c\\\\*'], width: ['calc(1px \\* *)'] } } }] }],
    })
    expect(s.sanitize('<p style="--x:a*b">x</p>')).toBe('<p style="--x: a*b;">x</p>')
    expect(s.sanitize('<p style="--x:axb">x</p>')).toBe('<p>x</p>')
    expect(s.sanitize('<p style="width: calc(1px * 2)">x</p>')).toBe('<p style="width: calc(1px * 2);">x</p>')
    expect(s.sanitize('<p style="width: calc(1px + 2px)">x</p>')).toBe('<p>x</p>')
  })
})

describe('$value: tokens', () => {
  const s = use({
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

describe('the spec\'s value checks hold after a value rule rewrites the value', () => {
  // A tokens rule can turn a safe value into an unsafe one; the javascript:
  // and animated-href checks also apply to the emitted value.
  const tokens = (allow: string[]) => ({ type: 'tokens' as const, allow })
  const MATHML_NS = 'http://www.w3.org/1998/Math/MathML'
  const cases: [element: string | { name: string; namespace: string }, attribute: string | { name: string; namespace: string }, html: string, empty: string][] = [
    ['a', 'href', '<a href="safe javascript:alert(1)">x</a>', '<a>x</a>'],
    ['area', 'href', '<area href="safe javascript:alert(1)">', '<area>'],
    ['form', 'action', '<form action="safe javascript:alert(1)">x</form>', '<form>x</form>'],
    ['button', 'formaction', '<button formaction="safe javascript:alert(1)">x</button>', '<button>x</button>'],
    ['input', 'formaction', '<input formaction="safe javascript:alert(1)">', '<input>'],
    [{ name: 'a', namespace: SVG_NS }, 'href', '<svg><a href="safe javascript:alert(1)">x</a></svg>', '<svg><a>x</a></svg>'],
    [{ name: 'a', namespace: SVG_NS }, { name: 'href', namespace: XLINK_NS }, '<svg><a xlink:href="safe javascript:alert(1)">x</a></svg>', '<svg><a>x</a></svg>'],
    [{ name: 'mi', namespace: MATHML_NS }, 'href', '<math><mi href="safe javascript:alert(1)">x</mi></math>', '<math><mi>x</mi></math>'],
  ]
  const wrappers: Record<string, { name: string; namespace: string }> = { '<svg>': { name: 'svg', namespace: SVG_NS }, '<math>': { name: 'math', namespace: MATHML_NS } }
  for (const [element, attribute, html, empty] of cases) {
    const outer = Object.entries(wrappers).filter(([tag]) => html.startsWith(tag)).map(([, e]) => e)
    for (const $urls of [undefined, {}]) {
      for (const where of ['global', 'element']) {
        const rule = { ...(typeof attribute === 'string' ? { name: attribute } : attribute), $value: tokens(['javascript:*']) }
        const c: SanitizerConfig = where === 'global'
          ? { elements: [...outer, element], attributes: [rule], ...($urls ? { $urls } : {}) }
          : { elements: [...outer, { ...(typeof element === 'string' ? { name: element } : element), attributes: [rule] }], attributes: [], ...($urls ? { $urls } : {}) }
        test(`${html} (${where} rule${$urls ? ', $urls' : ''})`, () => {
          for (const m of [use(c), dict(c)]) expect(m.sanitize(html)).toBe(empty)
        })
      }
    }
  }

  test('sanitizeUnsafe() with javascriptURLs keeps the rewritten value', () => {
    const c: SanitizerConfig = { elements: ['a'], attributes: [{ name: 'href', $value: tokens(['javascript:*']) }], javascriptURLs: true }
    expect(use(c).sanitizeUnsafe('<a href="safe javascript:alert(1)">x</a>')).toBe('<a href="javascript:alert(1)">x</a>')
    expect(use(c).sanitize('<a href="safe javascript:alert(1)">x</a>')).toBe('<a>x</a>')
  })

  test('an animation whose attributeName a tokens rule narrows to an href loses attributeName', () => {
    for (const name of ['animate', 'set', 'animateTransform']) {
      const c: SanitizerConfig = { elements: [{ name: 'svg', namespace: SVG_NS }, { name, namespace: SVG_NS }], attributes: [{ name: 'attributeName', $value: tokens(['href', 'xlink:href']) }] }
      for (const value of ['x href', 'x xlink:href']) {
        expect(use(c).sanitize(`<svg><${name} attributeName="${value}"></${name}></svg>`)).toBe(`<svg><${name}></${name}></svg>`)
      }
    }
  })

  test('$urls checks a list after the tokens rule filtered it', () => {
    // The pipeline: the value rule first, then $urls on the rule's output.
    const c: SanitizerConfig = { elements: ['a'], attributes: [{ name: 'ping', $value: tokens(['https://*']) }], $urls: {} }
    expect(use(c).sanitize('<a ping="javascript:x https://ok.example/">x</a>')).toBe('<a ping="https://ok.example/">x</a>')
    const all: SanitizerConfig = { elements: ['a'], attributes: [{ name: 'ping', $value: tokens(['*']) }], $urls: {} }
    expect(use(all).sanitize('<a ping="javascript:x https://ok.example/">x</a>')).toBe('<a>x</a>')
  })
})

describe('$value: url and $urls', () => {
  const s = use({
    elements: ['p', 'a', 'img', 'blockquote', 'q', { name: 'div', attributes: [{ name: 'data-src', $value: { type: 'url', schemes: { https: true }, relative: false } }] }],
    attributes: ['href', 'src', 'srcset', 'cite', 'title', 'ping'],
    dataAttributes: false,
    $urls: { schemes: { https: true, mailto: true }, schemeRelative: false },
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
    // Tabs and newlines inside an allowed scheme are ignored by the URL parser, as by the check (and removed).
    expect(href('ht&#9;tps://a.example/')).toBe('<a href="https://a.example/">x</a>')
  })
  test('single URLs: whitespace normalized as the URL parser reads it, checked and written in that form', () => {
    expect(href('https://a.example/my file.pdf')).toBe('<a href="https://a.example/my%20file.pdf">x</a>')
    // Nothing left for a script to split on.
    expect(href('https://ok/x javascript:alert(1)')).toBe('<a href="https://ok/x%20javascript:alert(1)">x</a>')
    expect(href('java script:x')).toBe('<a href="java%20script:x">x</a>')
    expect(href(' &#9;&#1; https://a.example/x &#10;&#12;&#13; ')).toBe('<a href="https://a.example/x">x</a>')
    expect(href('https://a.ex&#9;ample/a&#10;b&#13;c')).toBe('<a href="https://a.example/abc">x</a>')
    expect(href('https://a.example/a&#12;b')).toBe('<a href="https://a.example/a%0Cb">x</a>')
    // Existing escapes are untouched (no double encoding).
    expect(href('https://a.example/a%20b%2 c%')).toBe('<a href="https://a.example/a%20b%2%20c%">x</a>')
    expect(href('mailto:a@b.example?subject=Hi there&amp;body=a b')).toBe('<a href="mailto:a@b.example?subject=Hi%20there&amp;body=a%20b">x</a>')
    // The same under a url rule.
    expect(s.sanitize('<div data-src=" https://x/a b ">a</div>')).toBe('<div data-src="https://x/a%20b">a</div>')
    // Each normalized URL resolves as the original did.
    for (const v of ['https://a.example/my file.pdf', ' https://a.example/a\tb\nc ', 'https://a.example/a\fb?q=1 2#f g', 'a b/c d', '%20 x']) {
      const out = /href="([^"]*)"/.exec(s.sanitize(`<a href="${v}">x</a>`))![1]!.replace(/&amp;/g, '&')
      expect(/[\t\n\f\r ]/.test(out), v).toBe(false)
      expect(new URL(out, 'https://base.example/d/').href, v).toBe(new URL(v, 'https://base.example/d/').href)
    }
    // (An opaque path such as mailto:'s keeps a space in URL.href; mailto: and data: consumers percent-decode, so %20 means the same.)
    // Under a host list, a space in the host still fails; one in the path is now visibly part of one URL.
    const h = use({ $urls: { schemes: { https: ['ok.example'] } } })
    expect(h.sanitizeUnsafe('<a href="https://ok.example/x https://evil.example/y">x</a>')).toBe('<a href="https://ok.example/x%20https://evil.example/y">x</a>')
    for (const v of ['https://ok .example/', 'https://ok.example x/', 'https://o&#12;k.example/']) expect(h.sanitizeUnsafe(`<a href="${v}">x</a>`), v).toBe('<a>x</a>')
    // Without a URL policy, values stay as they are.
    expect(use({ attributes: ['href'] }).sanitize('<a href=" https://a.example/my file.pdf ">x</a>')).toBe('<a href=" https://a.example/my file.pdf ">x</a>')
    // Lists are split, not normalized.
    expect(s.sanitize('<a ping=" /p  /q " href="/">x</a>')).toBe('<a ping=" /p  /q " href="/">x</a>')
  })
  test('itemtype is a URL list', () => {
    const m = use({ elements: ['div'], attributes: ['itemtype', 'itemscope'], $urls: { schemes: { https: ['schema.org'] } } })
    expect(m.sanitize('<div itemscope itemtype="https://schema.org/Person https://schema.org/Thing">x</div>'))
      .toBe('<div itemscope="" itemtype="https://schema.org/Person https://schema.org/Thing">x</div>')
    expect(m.sanitize('<div itemscope itemtype="https://schema.org/Person https://evil.example/Thing">x</div>')).toBe('<div itemscope="">x</div>')
    expect(m.sanitize('<div itemtype="javascript:x">x</div>')).toBe('<div>x</div>')
  })
  test('relative and scheme-relative', () => {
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
    const h = use({
      elements: [{ name: 'iframe', attributes: [{ name: 'src', $value: { type: 'url', schemes: { https: ['www.youtube.com', '*.vimeo.com'] }, schemeRelative: ['www.youtube.com'] } }] }],
    })
    const src = (v: string) => h.sanitizeUnsafe(`<iframe src="${v}"></iframe>`)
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
    expect(use({ $urls: { schemes: { https: ['a.example'] } } }).sanitizeUnsafe('<img src="/x"><img src="https://b.example/x">'))
      .toBe('<img src="/x"><img>')
    // Each scheme has its own rule: a host list on one, any URL on another, none for unlisted schemes.
    const mixed = use({ $urls: { schemes: { https: ['a.example'], http: true, mailto: true, foo: ['a.example'] } } })
    const a = (v: string) => mixed.sanitizeUnsafe(`<a href="${v}">x</a>`)
    for (const v of ['https://a.example/', 'http://b.example/', 'mailto:x@b.example', 'foo://a.example/x']) expect(a(v), v).toBe(`<a href="${v}">x</a>`)
    for (const v of ['https://b.example/', 'tel:1', 'foo://b.example/', 'foo:a.example', 'foo:/a.example', 'data:,x']) expect(a(v), v).toBe('<a>x</a>')
    // A URL with a host-list scheme that doesn't parse, or has no host, is dropped.
    for (const v of ['https://a.example:99999/', 'https://[::1/', 'file:///a.example/x']) {
      expect(use({ $urls: { schemes: { https: ['a.example'], file: ['a.example'] } } }).sanitizeUnsafe(`<a href="${v}">x</a>`), v).toBe('<a>x</a>')
    }
    expect(use({ $urls: { schemes: { file: ['a.example'] } } }).sanitizeUnsafe('<a href="file://a.example/x">x</a>')).toBe('<a href="file://a.example/x">x</a>')
  })
  test('scheme-relative URLs: true, false, or their own host list (https: base)', () => {
    const pr = (schemeRelative: boolean | string[], v: string) => use({ $urls: { schemeRelative } }).sanitizeUnsafe(`<a href="${v}">x</a>`)
    expect(pr(true, '//any.example/')).toBe('<a href="//any.example/">x</a>')
    expect(pr(false, '//any.example/')).toBe('<a>x</a>')
    expect(pr([], '//any.example/')).toBe('<a>x</a>')
    for (const v of ['//a.example/x', '//a.example:443/', '\\\\a.example/', '//b.a.example/']) expect(pr(['a.example', '*.a.example'], v), v).toBe(`<a href="${v}">x</a>`)
    for (const v of ['//b.example/', '//a.example:80/', '//a.example@b.example/', '//a.example:99999/']) expect(pr(['a.example', '*.a.example'], v), v).toBe('<a>x</a>')
    expect(pr(['a.example:8080'], '//a.example:8080/')).toBe('<a href="//a.example:8080/">x</a>')
    // Independent of schemes: a host list on https doesn't reach scheme-relative URLs, nor the other way around.
    const s = use({ $urls: { schemes: { https: ['a.example'] }, schemeRelative: ['b.example'] } })
    expect(s.sanitizeUnsafe('<a href="//a.example/">1</a><a href="//b.example/">2</a><a href="https://b.example/">3</a>'))
      .toBe('<a>1</a><a href="//b.example/">2</a><a>3</a>')
    expect(use({ $urls: { schemes: {}, schemeRelative: true } }).sanitizeUnsafe('<a href="//b.example/">x</a>')).toBe('<a href="//b.example/">x</a>')
    // Default false: a host list in schemes can't be bypassed with a scheme-relative URL.
    expect(use({ $urls: { schemes: { https: ['a.example'] } } }).sanitizeUnsafe('<a href="//evil.example/">x</a>')).toBe('<a>x</a>')
    expect(use({ $urls: {} }).sanitizeUnsafe('<a href="//b.example/">x</a>')).toBe('<a>x</a>')
  })
  test('hosts and ports', () => {
    const check = (hosts: string[], ok: string[], no: string[]) => {
      const s = use({ $urls: { schemes: { http: hosts, https: hosts, wss: hosts, foo: hosts }, schemeRelative: hosts } })
      for (const v of ok) expect(s.sanitizeUnsafe(`<a href="${v}">x</a>`), `${hosts} ${v}`).toBe(`<a href="${v}">x</a>`)
      for (const v of no) expect(s.sanitizeUnsafe(`<a href="${v}">x</a>`), `${hosts} ${v}`).toBe('<a>x</a>')
    }
    // No port: only an empty port after URL parsing (none, or the scheme's default).
    check(['example.com'],
      ['https://example.com/', 'https://example.com:443/', 'http://example.com:80/', 'https://example.com:0443/', 'wss://example.com:443/', '//example.com/x', '//example.com:443/x', 'foo://example.com/'],
      ['https://example.com:8080/', 'http://example.com:443/', 'https://example.com:80/', '//example.com:8080/', 'foo://example.com:443/', 'https://example.com:0/'])
    // A port: that port only, explicit or the scheme's default.
    check(['example.com:8080'],
      ['https://example.com:8080/', 'http://example.com:8080/', 'https://example.com:08080/', '//example.com:8080/x', 'foo://example.com:8080/'],
      ['https://example.com/', 'https://example.com:443/', 'https://example.com:8081/', 'https://a.example.com:8080/', 'https://example.com.:8080/'])
    // A default port kept in the entry: that port, explicit or default; not other schemes' defaults.
    check(['example.com:443'],
      ['https://example.com/', 'https://example.com:443/', 'http://example.com:443/', 'wss://example.com/', '//example.com/x', 'foo://example.com:443/'],
      ['http://example.com/', 'http://example.com:80/', 'https://example.com:8443/', 'foo://example.com/'])
    check(['example.com', 'example.com:8080'], ['https://example.com/', 'https://example.com:8080/'], ['https://example.com:8443/'])
    // Wildcards: the same rule for subdomains.
    check(['*.example.com:8443'],
      ['https://a.example.com:8443/', 'https://a.b.example.com:8443/'],
      ['https://example.com:8443/', 'https://a.example.com/', 'https://a.example.com:443/', 'https://a.example.com:8080/'])
    check(['*.example.com'], ['https://a.example.com/', 'http://a.example.com:80/'], ['https://a.example.com:8443/'])
    // IPv6 literals.
    check(['[::1]:8080'], ['https://[::1]:8080/', 'http://[0:0::1]:8080/'], ['https://[::1]/', 'https://[::1]:8081/', 'https://[::2]:8080/'])
    check(['[::1]'], ['https://[::1]/', 'https://[::1]:443/'], ['https://[::1]:8080/'])
    // srcset and CSS url() share the check.
    const s = use({ $urls: { schemes: { https: ['img.example:8443'] } } })
    expect(s.sanitizeUnsafe('<img srcset="https://img.example:8443/a.png 1x, https://img.example/b.png 2x">')).toBe('<img>')
    expect(s.sanitizeUnsafe('<img srcset="https://img.example:8443/a.png 1x">')).toBe('<img srcset="https://img.example:8443/a.png 1x">')
    const css = use({ attributes: [{ name: 'style', $value: { type: 'style', properties: ['background'], urls: { schemes: { https: ['img.example:8443'] } } } }] })
    expect(css.sanitizeUnsafe('<p style="background: url(https://img.example:8443/a.png)">x</p>')).toBe('<p style="background: url(https://img.example:8443/a.png);">x</p>')
    expect(css.sanitizeUnsafe('<p style="background: url(https://img.example/a.png)">x</p>')).toBe('<p>x</p>')
    expect(css.sanitizeUnsafe('<p style="background: url(https://img.example:8080/a.png)">x</p>')).toBe('<p>x</p>')
  })
  test('the spec rule still applies without a policy, and under one', () => {
    expect(use({ attributes: ['href'] }).sanitize('<a href="javascript:x">a</a><a href="http://x/">b</a>')).toBe('<a>a</a><a href="http://x/">b</a>')
    // With a policy, javascript: is removed from every URL attribute (not only navigating ones).
    expect(use({ $urls: {} }).sanitizeUnsafe('<img src="javascript:x"><iframe src="javascript:x"></iframe>')).toBe('<img><iframe></iframe>')
    expect(use({}).sanitizeUnsafe('<iframe src="javascript:x"></iframe>')).toBe('<iframe src="javascript:x"></iframe>')
  })
  test('href animations go under any URL policy', () => {
    const svg = '<svg><a href="/x"><set attributeName="href" to="javascript:alert(1)"></set></a></svg>'
    expect(use({}).sanitizeUnsafe(svg)).toContain('attributeName="href"')
    expect(use({ $urls: { schemes: { https: true } } }).sanitizeUnsafe(svg)).not.toContain('attributeName')
    expect(use({ attributes: [{ name: 'data-u', $value: { type: 'url' } }], dataAttributes: false }).sanitizeUnsafe(svg)).not.toContain('attributeName')
  })
  test('xlink:href and SVG presentation attributes', () => {
    const s = use({ $urls: { schemes: { https: ['a.example'] } } })
    const u = { sanitize: (html: string) => s.sanitizeUnsafe(html) }
    expect(u.sanitize('<svg><a xlink:href="https://a.example/">x</a><a xlink:href="https://b.example/">y</a></svg>'))
      .toBe('<svg><a xlink:href="https://a.example/">x</a><a>y</a></svg>')
    expect(u.sanitize('<svg><rect fill="red" mask="url(#m)" filter="url(https://b.example/f.svg#x)" stroke="url(https://a.example/s.svg#g) blue"></rect></svg>'))
      .toBe('<svg><rect fill="red" mask="url(#m)" stroke="url(https://a.example/s.svg#g) blue"></rect></svg>')
    expect(u.sanitize('<svg><rect fill="u\\72l(https://b.example/x)" clip-path="url(a);x:y"></rect></svg>')).toBe('<svg><rect></rect></svg>')
  })
})

describe('$value: style, and $urls in style values', () => {
  const s = use({
    elements: [
      { name: 'span', attributes: ['style'] },
      { name: 'p', attributes: [{ name: 'style', $value: { type: 'style', properties: { color: ['red', 'blue', '#*'], 'background-image': ['*'], 'font-weight': ['bold'] }, important: false } }] },
      { name: 'div', attributes: [{ name: 'style', $value: { type: 'style', properties: ['margin', 'background', '--accent'], urls: { schemes: { https: true }, relative: false } } }] },
    ],
    $urls: { schemes: { https: ['img.example'] } },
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
    // div's own urls: https, no relative, any host (scheme-relative off by default).
    expect(s.sanitize('<div style="background: url(https://evil.example/a.png)">x</div>')).toBe('<div style="background: url(https://evil.example/a.png);">x</div>')
    expect(s.sanitize('<div style="background: url(//evil.example/a.png)">x</div>')).toBe('<div>x</div>')
  })
  test('without a style rule, $urls still checks url() (any property, re-serialized)', () => {
    expect(s.sanitize('<span style="color:red;background:url(https://img.example/a.png)">x</span>'))
      .toBe('<span style="color: red; background: url(https://img.example/a.png);">x</span>')
    expect(s.sanitize('<span style="color:red;background:url(https://evil.example/a.png)">x</span>')).toBe('<span style="color: red;">x</span>')
    expect(s.sanitize('<span style="behavior:url(x)">x</span>')).toBe('<span>x</span>')
    // No $urls and no rule: the spec keeps the value as is.
    expect(use({ attributes: ['style'] }).sanitize('<b style="x:url(javascript:y)">x</b>')).toBe('<b style="x:url(javascript:y)">x</b>')
  })
  test('remove-list mode: a per-element style rule', () => {
    const r = use({ elements: [{ name: 'b', attributes: ['title', { name: 'style', $value: { type: 'style', properties: ['color'] } }] }], replaceWithChildrenElements: ['i'] })
    expect(r.sanitizeUnsafe('<b style="color:red;position:fixed" title=t><i>x</i></b>')).toBe('<b style="color: red;" title="t">x</b>')
  })
})

describe('$setAttributes', () => {
  test('set after filtering, overwriting parsed values', () => {
    const s = use({
      elements: [{ name: 'a', attributes: ['href', 'rel'], $setAttributes: { rel: 'noopener noreferrer', target: '_blank' } }, 'p'],
    })
    expect(s.sanitize('<a href="/x" rel="opener" target="_self" onclick="x()">x</a>')).toBe('<a href="/x" rel="noopener noreferrer" target="_blank">x</a>')
    expect(s.sanitize('<p><a>y</a></p>')).toBe('<p><a rel="noopener noreferrer" target="_blank">y</a></p>')
    // Every clone of a formatting element has them too, once.
    expect(s.sanitize('<a href=1><p>x</a>')).toBe('<a href="1" rel="noopener noreferrer" target="_blank"></a><p><a href="1" rel="noopener noreferrer" target="_blank">x</a></p>')
  })
  test('foreign elements get the parser’s adjusted names', () => {
    const s = use({ elements: [{ name: 'svg', namespace: SVG_NS, attributes: ['viewBox'], $setAttributes: { viewBox: '0 0 10 10', 'xlink:title': 't' } }] })
    expect(s.sanitize('<svg viewBox="1 1 1 1" VIEWBOX="2"></svg>')).toBe('<svg viewBox="0 0 10 10" xlink:title="t"></svg>')
    const reparsed = dumpArena(b.parseFragment(s.sanitize('<svg></svg>'), 'body'))
    expect(reparsed).toContain('viewBox="0 0 10 10"')
    expect(reparsed).toContain('xlink title="t"')
  })
  test('not on removed or replaced elements; sanitizeUnsafe() sets anything', () => {
    const u = use({ elements: [{ name: 'b', $setAttributes: { onclick: 'go()' } }], replaceWithChildrenElements: ['i'] })
    expect(u.sanitizeUnsafe('<b>x</b><i>y</i><u>z</u>')).toBe('<b onclick="go()">x</b>y')
    // sanitize() drops script whatever the config says; $setAttributes on it is moot.
    expect(use({ elements: ['p', { name: 'script', $setAttributes: { src: '/x.js' } }] }).sanitize('<p>a<script>x</script></p>')).toBe('<p>a</p>')
  })
})

describe('$setAttributes outside "remove unsafe"', () => {
  const set = (name: string, attributes: Record<string, string>) => ({ elements: [{ name, $setAttributes: attributes }] })
  const cases: [SanitizerConfig, string, string, string][] = [
    [set('a', { onclick: 'x()', title: 't' }), '<a>x</a>', '<a title="t">x</a>', '<a onclick="x()" title="t">x</a>'],
    [set('a', { ONLOAD: 'x()' }), '<a>x</a>', '<a>x</a>', '<a onload="x()">x</a>'],
    [set('a', { href: 'javascript:x()', rel: 'nofollow' }), '<a>x</a>', '<a rel="nofollow">x</a>', '<a href="javascript:x()" rel="nofollow">x</a>'],
    [set('a', { href: ' \tJava\nScript:x()' }), '<a>x</a>', '<a>x</a>', '<a href=" \tJava\nScript:x()">x</a>'],
    [set('a', { title: 'javascript:x' }), '<a>x</a>', '<a>x</a>', '<a title="javascript:x">x</a>'],
    [{ elements: [{ name: 'svg', namespace: SVG_NS }, { name: 'set', namespace: SVG_NS, attributes: ['to'], $setAttributes: { attributeName: 'href' } }] },
      '<svg><set to="javascript:x()"></set></svg>', '<svg><set to="javascript:x()"></set></svg>', '<svg><set to="javascript:x()" attributeName="href"></set></svg>'],
    [{ elements: [{ name: 'svg', namespace: SVG_NS }, { name: 'set', namespace: SVG_NS, $setAttributes: { attributeName: 'x:href' } }] },
      '<svg><set></set></svg>', '<svg><set></set></svg>', '<svg><set attributeName="x:href"></set></svg>'],
  ]
  test('sanitize() drops them silently; sanitizeUnsafe() sets them; construction does not throw', () => {
    for (const [config, html, safeOut, unsafeOut] of cases) {
      const s = use(config)
      expect(s.sanitize(html), JSON.stringify(config)).toBe(safeOut)
      expect(s.sanitizeUnsafe(html), JSON.stringify(config)).toBe(unsafeOut)
    }
  })
})

describe('event handler attributes', () => {
  test('SVG animation handlers and onmousewheel are handlers: sanitize() drops them even when listed', () => {
    const handlers = ['onbegin', 'onend', 'onrepeat', 'onmousewheel']
    const c: SanitizerConfig = { elements: [{ name: 'svg', namespace: SVG_NS }, { name: 'animate', namespace: SVG_NS }, 'p'], attributes: handlers }
    for (const h of handlers) {
      expect(use(c).sanitize(`<svg><animate ${h}="alert(1)"></animate></svg><p ${h}="alert(1)">x</p>`)).toBe('<svg><animate></animate></svg><p>x</p>')
      expect(use(c).sanitizeUnsafe(`<p ${h}="alert(1)">x</p>`)).toBe(`<p ${h}="alert(1)">x</p>`)
      expect(() => new Sanitizer().allowAttribute(h)).not.toThrow()
    }
    const s = new Sanitizer(c)
    expect(s.removeUnsafe()).toBe(true)
    expect(s.get().attributes).toEqual([])
  })
})

describe('sanitize() removes every on* attribute, listed or not', () => {
  test('listed on* names go, except the non-handler list', () => {
    const c: SanitizerConfig = { elements: [{ name: 'p', attributes: ['onboarding'] }], attributes: ['onfuture', 'one', 'title'] }
    const html = '<p onboarding="a" onfuture="b" one="c" title="d">x</p>'
    for (const m of [use(c), dict(c)]) {
      expect(m.sanitize(html)).toBe('<p one="c" title="d">x</p>')
      expect(m.sanitizeUnsafe(html)).toBe(html)
    }
    const s = new Sanitizer(c)
    expect(s.removeUnsafe()).toBe(true)
    expect(config(s)).toMatchObject({ attributes: [{ name: 'one' }, { name: 'title' }], elements: [{ name: 'p', attributes: [] }] })
    expect(sanitizeUnsafe(html, { sanitizer: s })).toBe('<p one="c" title="d">x</p>')
  })

  test('the on* rule keeps the non-handler names too', () => {
    expect(sanitize('<p one="c" onfoo="d">x</p>', { sanitizer: { removeAttributes: [] } })).toBe('<p one="c">x</p>')
  })
})

describe('$safeOnAttributes', () => {
  const html = '<p onfoo="x()" onnewevent="y()" onclick="z()" title="t">a</p>'

  test('validation: strings starting with "on", none an event handler (TypeError)', () => {
    for (const v of [0, true, 'onfoo', null, {}, [1], [null]]) {
      expect(() => new Sanitizer({ $safeOnAttributes: v as never }), String(v)).toThrow(TypeError)
      expect(() => sanitize('', { sanitizer: { $safeOnAttributes: v as never } }), String(v)).toThrow(TypeError)
    }
    for (const name of ['title', 'xonfoo', '', 'o']) {
      expect(() => new Sanitizer({ $safeOnAttributes: [name] }), name).toThrow(/does not start with "on"/)
    }
    for (const name of ['on foo', 'on=', 'onx"y']) {
      expect(() => new Sanitizer({ $safeOnAttributes: [name] }), name).toThrow(/not a supported attribute name/)
    }
    // Known handlers, other engines' included (and any onwebkit* / onmoz* name).
    for (const name of ['onclick', 'ONCLICK', 'onbegin', 'onmousewheel', 'ongesturestart', 'onwebkitmouseforcedown', 'onwebkitnew', 'onmozfullscreenchange', 'onmoznew']) {
      expect(() => new Sanitizer({ $safeOnAttributes: [name] }), name).toThrow(/is an event handler/)
      expect(() => sanitizeUnsafe('', { sanitizer: { $safeOnAttributes: [name] } }), name).toThrow(TypeError)
    }
    // Both attribute modes, any iterable, and `one` (already kept) are fine.
    expect(() => new Sanitizer({ attributes: ['id'], $safeOnAttributes: ['onboarding'] })).not.toThrow()
    expect(() => new Sanitizer({ removeAttributes: ['id'], $safeOnAttributes: new Set(['onboarding', 'one']) as never })).not.toThrow()
    expect(() => new Sanitizer({ $safeOnAttributes: undefined } as never)).not.toThrow()
  })

  test('the old $onAttributes key is unknown, so ignored (WebIDL)', () => {
    expect(sanitizeUnsafe('<b onfoo=1>x</b>', { sanitizer: { $onAttributes: false } as never })).toBe('<b onfoo="1">x</b>')
    expect('$onAttributes' in config(new Sanitizer({ $onAttributes: false } as never))).toBe(false)
  })

  test('canonical form: ASCII-lowercased, order and duplicates kept, absent stays absent', () => {
    expect(config(new Sanitizer({ $safeOnAttributes: ['OnBoarding', 'onzz', 'onboarding'] })).$safeOnAttributes).toEqual(['onboarding', 'onzz', 'onboarding'])
    expect(config(new Sanitizer({ attributes: ['id'], $safeOnAttributes: [] })).$safeOnAttributes).toEqual([])
    expect('$safeOnAttributes' in config(new Sanitizer({}))).toBe(false)
    expect('$safeOnAttributes' in config(new Sanitizer())).toBe(false)
    // get() returns a copy.
    const s = new Sanitizer({ $safeOnAttributes: ['onboarding'] })
    ;(s.get().$safeOnAttributes as string[]).push('onzz')
    expect(config(s).$safeOnAttributes).toEqual(['onboarding'])
  })

  test('get() round-trips through new Sanitizer(get())', () => {
    const configs: SanitizerConfig[] = [
      { $safeOnAttributes: [] },
      { removeElements: ['b'], $safeOnAttributes: ['onfoo'] },
      { elements: [{ name: 'p', attributes: ['onfoo'] }], $safeOnAttributes: ['onfoo'] },
      { attributes: ['title', 'onfoo'], $safeOnAttributes: ['onfoo'] },
    ]
    for (const c of configs) {
      const s = new Sanitizer(c)
      const t = new Sanitizer(s.get())
      expect(t.get()).toEqual(s.get())
      expect(sanitizeUnsafe(html, { sanitizer: t })).toBe(sanitizeUnsafe(html, { sanitizer: s }))
      expect(sanitize(html, { sanitizer: t })).toBe(sanitize(html, { sanitizer: s }))
    }
  })

  test('removeUnsafe() sets it to [] when absent in remove-list mode, and says so', () => {
    // Make the spec's part safe first; then only $safeOnAttributes is left to change.
    const s = new Sanitizer({ removeAttributes: [], removeElements: [], javascriptURLs: false })
    const spec = new Sanitizer({ removeAttributes: [], removeElements: [], javascriptURLs: false, $safeOnAttributes: [] })
    expect(spec.removeUnsafe()).toBe(true)
    expect(spec.removeUnsafe()).toBe(false)
    expect(s.removeUnsafe()).toBe(true)
    expect(config(s).$safeOnAttributes).toEqual([])
    expect(config(s)).toEqual(config(spec))
    // With a global allow list nothing unlisted gets through: a safe config stays as it is.
    const allow = new Sanitizer({ elements: ['p'], attributes: ['id'], javascriptURLs: false })
    expect(allow.removeUnsafe()).toBe(false)
    expect('$safeOnAttributes' in config(allow)).toBe(false)
    // A list given is kept as is.
    const given = new Sanitizer({ $safeOnAttributes: ['onboarding'] })
    given.removeUnsafe()
    expect(config(given).$safeOnAttributes).toEqual(['onboarding'])
    expect(given.removeUnsafe()).toBe(false)
  })

  test('removeUnsafe() keeps listed entries the list names, with their data', () => {
    const s = new Sanitizer({ attributes: ['title', 'onboarding', 'onfoo', { name: 'onzz', $value: { type: 'exact', allow: ['1'] } }], $safeOnAttributes: ['onboarding', 'onzz'] })
    expect(s.removeUnsafe()).toBe(true)
    expect(config(s).attributes).toEqual([
      { name: 'onboarding', namespace: null },
      { name: 'onzz', namespace: null, $value: { type: 'exact', allow: ['1'] } },
      { name: 'title', namespace: null },
    ])
  })

  test('absent: sanitizeUnsafe() follows the attribute lists, as the spec does', () => {
    expect(sanitizeUnsafe(html, { sanitizer: {} })).toBe(html)
    expect(sanitizeUnsafe(html, { sanitizer: { attributes: ['onfoo', 'title'] } })).toBe('<p onfoo="x()" title="t">a</p>')
    expect(sanitizeUnsafe(html, { sanitizer: { removeAttributes: ['onfoo'] } })).toBe('<p onnewevent="y()" onclick="z()" title="t">a</p>')
  })

  test('present: every on* attribute it does not name goes, listed or not, in both methods', () => {
    expect(sanitizeUnsafe(html, { sanitizer: { $safeOnAttributes: [] } })).toBe('<p title="t">a</p>')
    expect(sanitizeUnsafe('<p ONFOO=x onboarding=y one=z>a</p>', { sanitizer: { $safeOnAttributes: [] } })).toBe('<p one="z">a</p>')
    const listed: SanitizerConfig = { attributes: ['title', 'onfoo', 'onboarding'], $safeOnAttributes: ['onboarding'] }
    const h = '<p onfoo=x onboarding=y onbar=z title=t>a</p>'
    for (const m of [use(listed), dict(listed)]) {
      expect(m.sanitizeUnsafe(h)).toBe('<p onboarding="y" title="t">a</p>')
      expect(m.sanitize(h)).toBe('<p onboarding="y" title="t">a</p>')
    }
    // In remove-list mode a named attribute needs no list entry.
    const remove: SanitizerConfig = { $safeOnAttributes: ['onboarding'] }
    expect(sanitize(h, { sanitizer: remove })).toBe('<p onboarding="y" title="t">a</p>')
    expect(sanitizeUnsafe(h, { sanitizer: remove })).toBe('<p onboarding="y" title="t">a</p>')
    // Per-element lists still decide what they name.
    const perElement: SanitizerConfig = { $safeOnAttributes: ['onboarding'], elements: [{ name: 'p', attributes: ['onfoo', 'title'] }, 'div'] }
    expect(sanitizeUnsafe('<p onboarding=x onfoo=y title=t>a</p><div onboarding=x>b</div>', { sanitizer: perElement })).toBe('<p title="t">a</p><div onboarding="x">b</div>')
    // In foreign content too (null namespace); namespaced attributes are not affected.
    expect(sanitizeUnsafe('<svg><a xlink:href="#x" onfoo="y"></a></svg>', { sanitizer: { $safeOnAttributes: [] } })).toBe('<svg><a xlink:href="#x"></a></svg>')
  })

  test('$setAttributes: sanitize() sets the on* names the list holds; sanitizeUnsafe() sets all', () => {
    const c: SanitizerConfig = { elements: [{ name: 'p', $setAttributes: { onboarding: 'a', onfoo: 'b', one: 'c' } }], $safeOnAttributes: ['onboarding'] }
    expect(sanitize('<p>x</p>', { sanitizer: c })).toBe('<p onboarding="a" one="c">x</p>')
    expect(sanitizeUnsafe('<p>x</p>', { sanitizer: c })).toBe('<p onboarding="a" onfoo="b" one="c">x</p>')
  })

  test('sanitize() drops the on* attributes the list does not name, whatever the config says', () => {
    for (const c of [{}, { $safeOnAttributes: [] }, { attributes: ['onfoo', 'onnewevent', 'onclick', 'title'] }] as SanitizerConfig[]) {
      expect(sanitize(html, { sanitizer: c }), JSON.stringify(c)).toBe('<p title="t">a</p>')
      const s = new Sanitizer(c)
      expect(sanitize(html, { sanitizer: s })).toBe('<p title="t">a</p>')
      s.removeUnsafe()
      expect(sanitizeUnsafe(html, { sanitizer: s })).toBe(sanitize(html, { sanitizer: s }))
    }
  })
})

describe('value rules follow the spec\'s list rules', () => {
  test('an attribute listed globally and per element throws, $value or not (as in setHTML)', () => {
    bad({ elements: [{ name: 'a', attributes: [{ name: 'href', $value: { type: 'url', schemes: { mailto: true } } }] }],
      attributes: [{ name: 'href', $value: { type: 'url', schemes: { https: true } } }] })
    bad({ elements: [{ name: 'pre', attributes: ['class'] }], attributes: [{ name: 'class', $value: { type: 'tokens', allow: ['lead'] } }] })
    bad({ attributes: [{ name: 'data-src', $value: { type: 'url', schemes: { https: true } } }], dataAttributes: true })
  })
  test('per-element rules apply to their element only', () => {
    const s = use({
      elements: [
        { name: 'p', attributes: [{ name: 'class', $value: { type: 'tokens', allow: ['lead'] } }] },
        { name: 'code', attributes: [{ name: 'class', $value: { type: 'tokens', allow: ['language-*'] } }] },
        { name: 'a', attributes: [{ name: 'href', $value: { type: 'url', schemes: { https: true, mailto: true } } }] },
      ],
      attributes: ['title'],
    })
    expect(s.sanitize('<p class="lead language-js">a</p>')).toBe('<p class="lead">a</p>')
    expect(s.sanitize('<code class="lead language-js">a</code>')).toBe('<code class="language-js">a</code>')
    expect(s.sanitize('<a href="mailto:x@y">a</a><a href="http://x/">b</a>')).toBe('<a href="mailto:x@y">a</a><a>b</a>')
  })
})

describe('extension values convert as WebIDL types do', () => {
  const html = '<p dir=ltr class="a b c" title=t style="color:red;margin:0"><a href="https://a.example/">x</a><a href="https://b.example/">y</a></p>'
  const plain: SanitizerConfig = {
    elements: [{ name: 'p', attributes: [{ name: 'dir', $value: { type: 'exact', allow: ['ltr'] } }, { name: 'class', $value: { type: 'tokens', allow: ['a', 'c'] } },
      { name: 'style', $value: { type: 'style', properties: { color: ['red'] } } }] }, { name: 'a', attributes: ['href'], $setAttributes: { rel: 'nofollow' } }],
    $urls: { schemes: { https: ['a.example'] } },
  }
  const expected = use(plain).sanitize(html)
  function* gen<T>(...xs: T[]) {
    yield* xs
  }
  test('lists: any iterable object (Set, generator, custom iterable), as plain arrays in get()', () => {
    const iterable = { *[Symbol.iterator]() {
      yield 'a.example'
    } }
    const s = use({
      elements: [{ name: 'p', attributes: [{ name: 'dir', $value: { type: 'exact', allow: new Set(['ltr']) } }, { name: 'class', $value: { type: 'tokens', allow: gen('a', 'c') } },
        { name: 'style', $value: { type: 'style', properties: { color: new Set(['red']) } } }] }, { name: 'a', attributes: ['href'], $setAttributes: { rel: 'nofollow' } }],
      $urls: { schemes: { https: iterable } },
    } as unknown as SanitizerConfig)
    expect(s.sanitize(html)).toBe(expected)
    expect(s.sanitizer.get()).toEqual(new Sanitizer(plain).get())
    const urls = config(s.sanitizer).$urls as { schemes: { https: unknown } }
    expect(Array.isArray(urls.schemes.https)).toBe(true)
    const pr = config(use({ $urls: { schemeRelative: new Set(['a.example']) } } as unknown as SanitizerConfig).sanitizer).$urls as { schemeRelative: unknown }
    expect(pr.schemeRelative).toEqual(['a.example'])
    // StylePolicy.properties: an iterable is the list form.
    const list = use({ attributes: [{ name: 'style', $value: { type: 'style', properties: new Set(['color']) } }] } as unknown as SanitizerConfig)
    expect(list.sanitize('<p style="color:blue;margin:0">x</p>')).toBe('<p style="color: blue;">x</p>')
    expect((list.sanitizer.get().attributes![0] as { $value: { properties: unknown } }).$value.properties).toEqual(['color'])
  })
  test('lists: strings and other non-objects throw (WebIDL sequences take objects only), as do non-string items', () => {
    // (A reusable iterable: bad() converts the config three times, and a generator runs once.)
    for (const allow of ['ltr', 1, null, true, { 0: 'ltr', length: 1 }, new Set([1]), { [Symbol.iterator]: () => gen<unknown>('a', 2) }]) {
      bad({ attributes: [{ name: 'dir', $value: { type: 'exact', allow } }] })
    }
    bad({ $urls: { schemes: { https: 'a.example' } } })
    bad({ $urls: { schemeRelative: 'a.example' } })
    // A String object is an iterable object: a list of its characters, as WebIDL converts it.
    expect(config(use({ $urls: { schemes: { https: new String('ab') } } } as unknown as SanitizerConfig).sanitizer).$urls).toEqual({ schemes: { https: ['a', 'b'] } })
    bad({ attributes: [{ name: 'style', $value: { type: 'style', properties: { color: 'red' } } }] })
    bad({ attributes: [{ name: 'style', $value: { type: 'style', properties: 'color' } }] })
    // A Map is iterable, so it is a list (of [key, value] pairs, which are not strings).
    bad({ attributes: [{ name: 'style', $value: { type: 'style', properties: new Map([['color', ['red']]]) } }] })
  })
  test('records ($setAttributes, schemes, properties as an object): plain objects only', () => {
    const hidden = Object.defineProperty({ rel: 'nofollow' }, 'title', { value: 'x', enumerable: false })
    for (const set of [hidden, Object.assign(Object.create(null) as object, { rel: 'nofollow' })]) {
      const s = use({ elements: [{ name: 'a', $setAttributes: set }] } as unknown as SanitizerConfig)
      expect(s.sanitizeUnsafe('<a>x</a>')).toBe('<a rel="nofollow">x</a>')
      expect((config(s.sanitizer).elements as { $setAttributes: unknown }[])[0]!.$setAttributes).toEqual({ rel: 'nofollow' })
    }
    class Attrs {
      rel = 'nofollow'
    }
    // A Map, a class instance or an array is not a plain object: TypeError, not a silently empty record.
    for (const set of [new Map([['rel', 'x']]), new Attrs(), [['rel', 'x']]]) bad({ elements: [{ name: 'a', $setAttributes: set }] })
    bad({ elements: [{ name: 'a', $setAttributes: { [Symbol('x')]: 'y' } }] })
    class Props {
      color = ['red']
    }
    bad({ attributes: [{ name: 'style', $value: { type: 'style', properties: new Props() } }] })
    for (const schemes of [new Map([['https', true]]), new (class { https = true })(), [['https', true]]]) bad({ $urls: { schemes } })
    expect(config(use({ $urls: { schemes: Object.assign(Object.create(null) as object, { https: true }) } } as unknown as SanitizerConfig).sanitizer).$urls)
      .toEqual({ schemes: { https: true } })
  })
  test('dictionaries: any object, reading known members only', () => {
    class Policy {
      schemes = { https: ['a.example'] }
      get schemeRelative() {
        return false
      }
    }
    class Rule {
      type = 'tokens'
      allow = new Set(['a', 'c'])
    }
    const s = use({ ...plain, $urls: new Policy(), elements: [{ name: 'p', attributes: [{ name: 'dir', $value: { type: 'exact', allow: ['ltr'] } }, { name: 'class', $value: new Rule() },
      { name: 'style', $value: { type: 'style', properties: { color: ['red'] } } }] }, { name: 'a', attributes: ['href'], $setAttributes: { rel: 'nofollow' } }] } as unknown as SanitizerConfig)
    expect(s.sanitize(html)).toBe(expected)
    expect(config(s.sanitizer).$urls).toEqual({ schemes: { https: ['a.example'] }, schemeRelative: false })
    // null is an empty dictionary.
    expect(config(use({ $urls: null } as unknown as SanitizerConfig).sanitizer).$urls).toEqual({})
    // Unknown members are ignored, enumerable or not, own or inherited.
    expect(config(use({ $urls: Object.assign(new Policy(), { host: ['x'] }) } as unknown as SanitizerConfig).sanitizer).$urls)
      .toEqual({ schemes: { https: ['a.example'] }, schemeRelative: false })
    expect(config(use({ $urls: Object.defineProperty({}, 'host', { value: 1, enumerable: false }) } as unknown as SanitizerConfig).sanitizer).$urls).toEqual({})
    for (const v of ['https', 1, true]) bad({ $urls: v })
  })
  test('scalars stay strict: no ToString or ToBoolean', () => {
    bad({ $urls: { relative: 'false' } })
    bad({ $urls: { schemes: { https: [new String('a.example')] } } })
    bad({ elements: [{ name: 'a', $setAttributes: { rel: 1 } }] })
  })
})

describe('configs are JSON', () => {
  const CONFIGS: SanitizerConfig[] = [
    {},
    { elements: ['p', { name: 'a', attributes: [{ name: 'href', $value: { type: 'url', schemes: { https: true } } }], $setAttributes: { rel: 'nofollow' } }], attributes: ['title'] },
    { removeElements: ['b'], $urls: { schemes: { https: ['*.example.com'] }, schemeRelative: false } },
    { $urls: { schemes: { https: true, mailto: true }, schemeRelative: ['*.example.com'] } },
    { attributes: [{ name: 'style', $value: { type: 'style', properties: { color: ['red'] }, urls: { relative: false }, important: false } }, { name: 'class', $value: { type: 'tokens', allow: ['x-*'] } }] },
  ]
  const INPUTS = ['<p title=t class="x-1 y" style="color:red;color:blue !important">a<a href="https://a.example.com/" rel=x>b</a><b>c</b></p>',
    '<img src="//a.example.com/x"><a href="http://x/">l</a>', '<svg><a href="https://x.example.com/"><text>t</text></a></svg>']
  test('a config survives JSON.parse(JSON.stringify()) with the same behavior, and is not modified', () => {
    for (const config of CONFIGS) {
      const json = JSON.stringify(config)
      const copy = JSON.parse(json) as SanitizerConfig
      const a = use(config)
      const c = use(copy)
      for (const html of INPUTS) {
        expect(c.sanitize(html), `${json} ${html}`).toBe(a.sanitize(html))
        expect(c.sanitizeUnsafe(html), `${json} ${html}`).toBe(a.sanitizeUnsafe(html))
      }
      expect(JSON.stringify(config)).toBe(json)
    }
  })
  test('the recipe in section 7', () => {
    const embeds = use({
      elements: [
        'p', 'em', 'strong',
        { name: 'a', attributes: [{ name: 'href', $value: { type: 'url', schemes: { https: true } } }] },
        { name: 'iframe', attributes: [
          { name: 'src', $value: { type: 'url', schemes: { https: ['www.youtube.com'] }, schemeRelative: false } },
          'allowfullscreen',
        ] },
      ],
      attributes: ['title'],
      javascriptURLs: false,
    })
    expect(embeds.sanitizeUnsafe('<p title=t>Watch: <iframe src="https://www.youtube.com/embed/x" allowfullscreen srcdoc="<script>x</script>" onload="x()"></iframe></p>'))
      .toBe('<p title="t">Watch: <iframe src="https://www.youtube.com/embed/x" allowfullscreen=""></iframe></p>')
    expect(embeds.sanitizeUnsafe('<iframe src="https://evil.example/"></iframe><a href="http://x/">a</a><script>x</script><img src=x onerror=y>'))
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

const API_CONFIGS: [string, SanitizerConfig | undefined][] = [
  ['default', undefined],
  ['extensions', {
    elements: ['p', 'a', 'img', 'b', 'i', 'form', 'button', { name: 'svg', namespace: SVG_NS }, { name: 'a', namespace: SVG_NS }, { name: 'text', namespace: SVG_NS },
      { name: 'math', namespace: 'http://www.w3.org/1998/Math/MathML' }, { name: 'mi', namespace: 'http://www.w3.org/1998/Math/MathML' }],
    attributes: ['href', 'src', 'srcset', 'action', 'formaction', { name: 'xlink:href', namespace: XLINK_NS },
      { name: 'class', $value: { type: 'tokens', allow: ['*'] } }, { name: 'style', $value: { type: 'style', properties: ['color', 'background', '--x'] } }],
    $urls: { schemes: { https: ['ok.example'] }, schemeRelative: ['ok.example'] },
  }],
]

describe('legacy select parsing', () => {
  test('raw text under a select is dropped, so a legacy parser cannot read it as markup', () => {
    for (const m of [use({ removeElements: [] }), dict({ removeElements: [] })]) {
      expect(m.sanitize('<select><xmp><input autofocus onfocus=alert(1)></xmp></select>')).toBe('<select></select>')
      expect(m.sanitizeUnsafe('<select><style><input autofocus onfocus=alert(1)></style></select>')).toBe('<select></select>')
      expect(m.sanitizeUnsafe('<option>a</option><xmp><img src=x onerror=alert(1)></xmp>', { context: 'select' })).toBe('<option>a</option>')
    }
  })
})

describe('mXSS regressions, public API', () => {
  for (const [name, config] of API_CONFIGS) {
    const s = use(config)
    for (const html of [...MXSS, ...MXSS_EXTENSIONS]) {
      test(`${name}: ${JSON.stringify(html.length > 100 ? html.slice(0, 60) + '…' + html.slice(-40) : html)}`, () => {
        for (const context of ['body', 'td'] as const) {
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

describe('documented behavior the spec review pinned down', () => {
  test('CSS canonical values: what value patterns match', () => {
    const only = (property: string, pattern: string) => use({ elements: [{ name: 'p', attributes: [{ name: 'style', $value: { type: 'style', properties: { [property]: [pattern] } } }] }] })
    const keeps = (property: string, pattern: string, value: string) => only(property, pattern).sanitize(`<p style="${property}:${value}">x</p>`) !== '<p>x</p>'
    // Numbers as written.
    expect(keeps('opacity', '1.0', '1.0')).toBe(true)
    expect(keeps('opacity', '1.0', '1.00')).toBe(false)
    expect(keeps('opacity', '1', '1.0')).toBe(false)
    // Identifiers through "serialize an identifier"; case kept.
    expect(keeps('color', 'red', '\\72 ed')).toBe(true)
    expect(keeps('color', 'red', 'RED')).toBe(false)
    // Whitespace: runs collapse, ends trimmed, kept inside functions.
    expect(keeps('margin', '1px 2px', '  1px \t 2px  ')).toBe(true)
    expect(keeps('color', 'rgb( 1 , 2 ,3 )', 'rgb(  1 , 2   ,3 )')).toBe(true)
    expect(keeps('color', 'rgb(1,2,3)', 'rgb( 1 , 2 ,3 )')).toBe(false)
    // !important is not part of the value.
    expect(only('color', 'red').sanitize('<p style="color: red !IMPORTANT">x</p>')).toBe('<p style="color: red !important;">x</p>')
  })

  test('a style rule without urls or $urls checks URLs against the policy {}', () => {
    const s = use({ elements: [{ name: 'p', attributes: [{ name: 'style', $value: { type: 'style', properties: ['background'] } }] }] })
    expect(s.sanitize('<p style="background: url(https://a.example/x.png)">x</p>')).toBe('<p style="background: url(https://a.example/x.png);">x</p>')
    expect(s.sanitize('<p style="background: url(/x.png)">x</p>')).toBe('<p style="background: url(/x.png);">x</p>')
    expect(s.sanitize('<p style="background: url(//a.example/x.png)">x</p>')).toBe('<p>x</p>')
    expect(s.sanitize('<p style="background: url(javascript:x)">x</p>')).toBe('<p>x</p>')
  })

  test('host lists on custom schemes match lowercase ASCII hosts only; file://localhost matches nothing', () => {
    const run = (schemes: Record<string, string[]>, href: string) => use({ elements: ['a'], attributes: ['href'], $urls: { schemes } }).sanitize(`<a href="${href}">x</a>`)
    expect(run({ foo: ['www.example.com'] }, 'foo://www.example.com/')).toBe('<a href="foo://www.example.com/">x</a>')
    expect(run({ foo: ['WWW.Example.COM'] }, 'foo://WWW.Example.COM/')).toBe('<a>x</a>')
    expect(run({ file: ['localhost'] }, 'file://localhost/x')).toBe('<a>x</a>')
    expect(run({ https: ['WWW.Example.COM'] }, 'https://WWW.Example.COM/')).toBe('<a href="https://WWW.Example.COM/">x</a>')
  })

  test('the script context gives the parsed script text', () => {
    expect(sanitizeUnsafe('a\rb\r\nc\u0000d</script><!--', { context: 'script' })).toBe('a\nb\nc�d</script><!--')
  })

  test('maps: null prototype and other realms accepted, non-enumerable keys ignored, symbol keys throw', async () => {
    const vm = await import('node:vm')
    const schemesOf = (schemes: object) => (config(new Sanitizer({ $urls: { schemes } } as unknown as SanitizerConfig)).$urls as { schemes: object }).schemes
    expect(schemesOf(Object.assign(Object.create(null) as object, { https: true }))).toEqual({ https: true })
    expect(schemesOf(vm.runInNewContext('({ https: true })') as object)).toEqual({ https: true })
    expect(schemesOf(Object.defineProperty({ https: true }, 'http', { value: true, enumerable: false }))).toEqual({ https: true })
    expect(() => schemesOf(Object.create({ http: true }) as object)).toThrow(TypeError)
    expect(() => schemesOf({ https: true, [Symbol('x')]: true })).toThrow(TypeError)
    // null in place of a dictionary is an empty one; elsewhere it is a wrong type.
    expect(config(new Sanitizer({ $urls: null } as unknown as SanitizerConfig)).$urls).toEqual({})
    expect(() => new Sanitizer({ $urls: { relative: null } } as unknown as SanitizerConfig)).toThrow(TypeError)
    expect(() => new Sanitizer({ attributes: [{ name: 'class', $value: { type: 'tokens' } }] } as unknown as SanitizerConfig)).toThrow(TypeError)
  })

  test('get() leaves omitted extension members out and keeps pattern order and duplicates', () => {
    const s = new Sanitizer({ attributes: [{ name: 'href', $value: { type: 'url' } }, { name: 'class', $value: { type: 'tokens', allow: ['b', 'a', 'a'] } }], elements: [{ name: 'a', $setAttributes: {} }] })
    expect(config(s).attributes).toEqual([
      { name: 'class', namespace: null, $value: { type: 'tokens', allow: ['b', 'a', 'a'] } },
      { name: 'href', namespace: null, $value: { type: 'url' } },
    ])
    expect(config(s).elements).toEqual([{ name: 'a', namespace: HTML_NS, removeAttributes: [] }])
    // Identical entries: equal canonical data, in order.
    expect(s.allowAttribute({ name: 'class', $value: { type: 'tokens', allow: ['b', 'a', 'a'] } })).toBe(false)
    expect(s.allowAttribute({ name: 'class', $value: { type: 'tokens', allow: ['a', 'b', 'a'] } })).toBe(true)
  })

  test('removing modifiers ignore $ members; adding ones validate them even when they change nothing', () => {
    const s = new Sanitizer({ removeAttributes: [], removeElements: [] })
    expect(s.removeAttribute({ name: 'x', $value: { type: 'nope' } } as never)).toBe(true)
    expect(s.removeElement({ name: 'p', $setAttributes: 5 } as never)).toBe(true)
    expect(() => s.allowAttribute({ name: 'y', $value: { type: 'nope' } } as never)).toThrow(TypeError)
    expect(s.allowAttribute({ name: 'y', $value: { type: 'tokens', allow: ['z'] } })).toBe(false)
    // An empty $setAttributes counts as absent.
    expect(s.allowElement({ name: 'p', $setAttributes: {} })).toBe(true)
  })

  test('fix-ups drop the data of the entries they delete', () => {
    const s = new Sanitizer({ elements: [{ name: 'a', attributes: [{ name: 'href', $value: { type: 'url', schemes: { https: true } } }] }], attributes: [] })
    expect(s.allowAttribute('href')).toBe(true)
    expect(config(s)).toMatchObject({ attributes: [{ name: 'href', namespace: null }], elements: [{ name: 'a', attributes: [] }] })
    const g = new Sanitizer({ elements: ['a'], attributes: [{ name: 'href', $value: { type: 'url' } }] })
    expect(g.allowElement({ name: 'a', attributes: [{ name: 'href', $value: { type: 'tokens', allow: ['x'] } }] })).toBe(true)
    expect(config(g)).toMatchObject({ attributes: [{ name: 'href', $value: { type: 'url' } }], elements: [{ name: 'a', attributes: [] }] })
  })

  test('depth: an unwrapped element is not a level, a template\'s contents are its children', () => {
    const deep = (open: string, close: string, n: number) => open.repeat(n) + 'x' + close.repeat(n)
    const keepsText = (c: SanitizerConfig, html: string) => sanitize(html, { sanitizer: c }).includes('x')
    expect(keepsText({ elements: ['div'] }, deep('<div>', '</div>', 256))).toBe(false)
    expect(keepsText({ elements: ['div'] }, deep('<div>', '</div>', 255))).toBe(true)
    expect(keepsText({ elements: ['div'], replaceWithChildrenElements: ['span'] }, '<span>'.repeat(10) + deep('<div>', '</div>', 255))).toBe(true)
    expect(keepsText({ elements: ['div', 'template'] }, '<template>' + deep('<div>', '</div>', 254) + '</template>')).toBe(true)
    expect(keepsText({ elements: ['div', 'template'] }, '<template>' + deep('<div>', '</div>', 255) + '</template>')).toBe(false)
  })
})
