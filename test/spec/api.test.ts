// SPEC "API", "API > Sanitizer", "API > sanitize and sanitizeUnsafe".
// Recognizing the browser's native Sanitizer (step 3) is in
// native-sanitizer.test.ts, which needs its own process.
import assert from 'node:assert/strict'
import { describe } from 'node:test'
import * as pkg from '../../src/index.ts'
import { Sanitizer, sanitize, sanitizeUnsafe, type SanitizerConfig } from '../../src/index.ts'
import { assertFormatting, assertStable, assertTypeError, specTest, got } from '../support/spec.ts'

const test = specTest(import.meta.url)

const input = '<p title="t" data-x="1" onclick="x()">Hi <b>there</b><!--c--><script>alert(1)</script><a href="https://a.example/" target="_blank">l</a></p>'

describe('API', () => {
  test('exactly the three runtime names, no default export', () => {
    assert.deepEqual(Object.keys(pkg).sort(), ['Sanitizer', 'sanitize', 'sanitizeUnsafe'])
    assert.equal('default' in pkg, false)
  })

  test("the introduction's example runs as written", () => {
    assertFormatting(sanitize(input), '<p title="t">Hi <b>there</b><a href="https://a.example/">l</a></p>')
    assertFormatting(
      sanitizeUnsafe(input),
      '<p title="t" data-x="1" onclick="x()">Hi <b>there</b><!--c--><script>alert(1)</script><a href="https://a.example/" target="_blank">l</a></p>',
    )
    const sanitizer = new Sanitizer({
      elements: ['p', 'b', { name: 'a', attributes: ['href'] }],
      $urls: { schemes: { https: true, mailto: true } },
    })
    // The Sanitizer's permissive defaults keep other attributes and comments; an element's
    // attributes list limits that element (target goes); sanitize removes the unsafe ones.
    assertFormatting(sanitize(input, { sanitizer }), '<p title="t" data-x="1">Hi <b>there</b><!--c--><a href="https://a.example/">l</a></p>')
    assertFormatting(
      sanitizeUnsafe(input, { sanitizer }),
      '<p title="t" data-x="1" onclick="x()">Hi <b>there</b><!--c--><a href="https://a.example/">l</a></p>',
    )
    assertFormatting(sanitize('<td>x</td>', { context: 'tr' }), '<td>x</td>')
  })

  test('the eleven modifiers each return a boolean', () => {
    const s = new Sanitizer({})
    const results = [
      s.allowElement('p'),
      s.removeElement('script'),
      s.replaceElementWithChildren('span'),
      s.allowAttribute('title'),
      s.removeAttribute('style'),
      s.allowProcessingInstruction('x'),
      s.removeProcessingInstruction('y'),
      s.setComments(false),
      s.setDataAttributes(false),
      s.setJavascriptURLs(false),
      s.removeUnsafe(),
    ]
    for (const r of results) assert.equal(typeof r, 'boolean')
  })

  test('an explicit undefined means absent, for both options', () => {
    assert.equal(sanitize(input, { sanitizer: undefined, context: undefined }), sanitize(input))
    assert.equal(sanitizeUnsafe(input, { sanitizer: undefined, context: undefined }), sanitizeUnsafe(input))
  })

  test('lists accept any iterable object, at runtime', () => {
    const set = new Set(['p'])
    assert.equal(sanitize('<p>a</p><b>b</b>', { sanitizer: { elements: set as unknown as string[] } }), '<p>a</p>')
    function* gen() {
      yield 'b'
    }
    assert.equal(sanitize('<p>a</p><b>b</b>', { sanitizer: { elements: gen() } as unknown as SanitizerConfig }), '<b>b</b>')
  })

  test('the constructor reads a Sanitizer as a dictionary; the sanitizer option recognizes it', () => {
    const s = new Sanitizer({ elements: ['p'] })
    // As a dictionary it has no config members: {} allows everything.
    const copy = new Sanitizer(s as unknown as SanitizerConfig)
    assert.equal(sanitizeUnsafe('<b>x</b>', { sanitizer: copy }), '<b>x</b>')
    assert.equal(sanitizeUnsafe('<b>x</b>', { sanitizer: s }), '')
  })
})

describe('API > Sanitizer', () => {
  test('null as a config is {}', () => {
    assert.deepEqual(new Sanitizer(null as unknown as SanitizerConfig).get(), new Sanitizer({}).get())
  })

  test('a string is not a list: TypeError', () => {
    assertTypeError(() => new Sanitizer({ elements: 'p' as unknown as string[] }))
    assertTypeError(() => new Sanitizer({ attributes: 'title' as unknown as string[] }))
  })

  test('dictionaries accept class instances, arrays and functions, with members own or inherited', () => {
    class Config {
      get elements() {
        return ['p']
      }
    }
    const want = got(new Sanitizer({ elements: ['p'] }))
    assert.deepEqual(new Sanitizer(new Config() as SanitizerConfig).get(), want)
    assert.deepEqual(new Sanitizer(Object.create({ elements: ['p'] }) as SanitizerConfig).get(), want)
    const arr = Object.assign([], { elements: ['p'] })
    assert.deepEqual(new Sanitizer(arr as unknown as SanitizerConfig).get(), want)
    const fn = Object.assign(() => {}, { elements: ['p'] })
    assert.deepEqual(new Sanitizer(fn as unknown as SanitizerConfig).get(), want)
    // An element entry that is a class instance.
    class Entry {
      name = 'a'
      attributes = ['href']
    }
    assert.equal(sanitizeUnsafe('<a href="/x" title="t">l</a>', { sanitizer: { elements: [new Entry()] } }), '<a href="/x">l</a>')
  })

  test('unknown keys are ignored at every level, $-prefixed ones included', () => {
    const want = got(new Sanitizer({ elements: ['p'] }))
    assert.deepEqual(new Sanitizer({ elements: ['p'], bogus: 1, $bogus: 2 } as SanitizerConfig).get(), want)
    assert.deepEqual(new Sanitizer({ elements: [{ name: 'p', bogus: 1, $bogus: 1 }] } as unknown as SanitizerConfig).get(), want)
    // A misspelled key is silently ignored: `$url` sets no URL policy, `element` allows every element.
    const misspelled = { elements: [{ name: 'a', attributes: ['href'] }], $url: { schemes: { https: true } } } as SanitizerConfig
    assert.equal(sanitize('<a href="http://x.example/">l</a>', { sanitizer: misspelled }), '<a href="http://x.example/">l</a>')
    assert.equal(sanitizeUnsafe('<blink>x</blink>', { sanitizer: { element: ['p'] } as SanitizerConfig }), '<blink>x</blink>')
  })

  test("no argument, undefined and 'default' give the built-in safe default", () => {
    const d = got(new Sanitizer('default'))
    assert.deepEqual(new Sanitizer().get(), d)
    assert.deepEqual(new Sanitizer(undefined).get(), d)
    assert.ok(d.elements!.length > 50, 'the default allows a list of elements')
    assert.ok(!d.elements!.some((e) => e.name === 'script'))
  })

  test('any other string or primitive throws TypeError (exact enum match)', () => {
    for (const v of ['Default', 'default ', '', 'none', 0, 1, true, false, Symbol('x'), 1n]) {
      assertTypeError(() => new Sanitizer(v as unknown as SanitizerConfig), String(typeof v === 'symbol' ? 'symbol' : v))
    }
  })

  test('the constructor runs set a configuration with the permissive defaults', () => {
    const g = got(new Sanitizer({ elements: ['p'], attributes: ['title'] }))
    assert.equal(g.comments, true)
    assert.equal(g.dataAttributes, true)
  })

  test('invalid configs throw TypeError', () => {
    assertTypeError(() => new Sanitizer({ elements: ['p'], removeElements: ['p'] }))
    assertTypeError(() => new Sanitizer({ attributes: ['title'], removeAttributes: ['title'] }))
    assertTypeError(() => new Sanitizer({ removeElements: ['b'], replaceWithChildrenElements: ['b'] }))
  })

  test('the constructor copies its argument', () => {
    const config = { elements: ['p'] }
    const s = new Sanitizer(config)
    config.elements.push('b')
    assert.equal(sanitizeUnsafe('<b>x</b>', { sanitizer: s }), '')
  })

  test('get() returns a fresh deep copy, its lists sorted', () => {
    const s = new Sanitizer({ elements: ['p', 'b', 'a'], attributes: ['title', 'dir'] })
    const g = got(s)
    assert.deepEqual(
      g.elements!.map((e) => e.name),
      ['a', 'b', 'p'],
    )
    assert.deepEqual(
      g.attributes!.map((a) => a.name),
      ['dir', 'title'],
    )
    g.elements!.push({ name: 'i', namespace: 'http://www.w3.org/1999/xhtml' })
    assert.notEqual(s.get(), s.get())
    assert.equal(got(s).elements!.length, 3)
  })

  test('new Sanitizer(s.get()) has the same configuration as s', () => {
    for (const s of [new Sanitizer(), new Sanitizer({}), new Sanitizer({ elements: ['p'], replaceWithChildrenElements: ['b'], comments: false })]) {
      assert.deepEqual(new Sanitizer(s.get()).get(), s.get())
    }
  })

  test('modifiers keep the configuration valid with the spec fix-ups, instead of throwing', () => {
    const s = new Sanitizer({ elements: ['p'] })
    assert.equal(s.removeElement('p'), true)
    assert.equal(sanitizeUnsafe('<p>x</p>', { sanitizer: s }), '')
  })

  test('a Sanitizer is mutable', () => {
    const s = new Sanitizer({ elements: ['p'] })
    assert.equal(sanitizeUnsafe('<b>x</b>', { sanitizer: s }), '')
    s.allowElement('b')
    assert.equal(sanitizeUnsafe('<b>x</b>', { sanitizer: s }), '<b>x</b>')
  })

  test('get() survives JSON and structuredClone; the instance reads as an empty dictionary', () => {
    const s = new Sanitizer({ elements: ['p', { name: 'a', attributes: ['href'] }], $urls: { schemes: { https: true } } })
    assert.deepEqual(new Sanitizer(JSON.parse(JSON.stringify(s.get()))).get(), s.get())
    assert.deepEqual(new Sanitizer(structuredClone(s.get())).get(), s.get())
    assert.equal(JSON.stringify(s), '{}')
    assert.deepEqual(new Sanitizer(structuredClone(s) as unknown as SanitizerConfig).get(), new Sanitizer({}).get())
  })
})

describe('API > sanitize and sanitizeUnsafe', () => {
  const html = '<p title="a" data-x="1" onclick="x()">x<!--c--><script>s()</script></p>'

  test('absent sanitizer: sanitize uses the safe default, sanitizeUnsafe only parses and serializes', () => {
    assertFormatting(sanitize(html), '<p title="a">x</p>')
    assertFormatting(sanitizeUnsafe(html), html)
  })

  test("'default': sanitize as if absent; sanitizeUnsafe uses the safe default", () => {
    assert.equal(sanitize(html, { sanitizer: 'default' }), sanitize(html))
    assert.equal(sanitizeUnsafe(html, { sanitizer: 'default' }), sanitize(html))
  })

  test('a dictionary takes the restrictive defaults in sanitize and the permissive ones in sanitizeUnsafe, then remove unsafe in sanitize', () => {
    const c = { elements: ['p', 'script'], attributes: ['title', 'onclick'] }
    assertFormatting(sanitize(html, { sanitizer: c }), '<p title="a">x</p>')
    assertFormatting(sanitizeUnsafe(html, { sanitizer: c }), '<p title="a" data-x="1" onclick="x()">x<!--c--><script>s()</script></p>')
  })

  test('a Sanitizer: its configuration, then remove unsafe on a copy in sanitize; s never changes', () => {
    const s = new Sanitizer({ elements: ['p', 'script'], attributes: ['title', 'onclick'] })
    const before = got(s)
    assertFormatting(sanitize(html, { sanitizer: s }), '<p title="a" data-x="1">x<!--c--></p>')
    assert.deepEqual(s.get(), before)
    assertFormatting(sanitizeUnsafe(html, { sanitizer: s }), '<p title="a" data-x="1" onclick="x()">x<!--c--><script>s()</script></p>')
  })

  test("SPEC's example: a Sanitizer keeps comments and data-*, a dictionary removes them", () => {
    const h = '<p title="t" data-x="1">a<!--c--></p>'
    assertFormatting(sanitize(h, { sanitizer: new Sanitizer({ elements: ['p'], attributes: ['title'] }) }), '<p title="t" data-x="1">a<!--c--></p>')
    assertFormatting(sanitize(h, { sanitizer: { elements: ['p'], attributes: ['title'] } }), '<p title="t">a</p>')
    // Without a global attributes list, data-* is kept either way: only comments differ.
    assertFormatting(sanitize('<p data-x="1">a<!--c--></p>', { sanitizer: new Sanitizer({ elements: ['p'] }) }), '<p data-x="1">a<!--c--></p>')
    assertFormatting(sanitize('<p data-x="1">a<!--c--></p>', { sanitizer: { elements: ['p'] } }), '<p data-x="1">a</p>')
  })

  test('dataAttributes without a global attributes list is invalid', () => {
    assertTypeError(() => new Sanitizer({ dataAttributes: true }))
    assertTypeError(() => sanitize('x', { sanitizer: { dataAttributes: false } }))
  })

  test('a dictionary is validated on every call, with that call’s defaults', () => {
    const c = { attributes: ['data-x'] }
    assert.equal(typeof sanitize('<p data-x="1">', { sanitizer: c }), 'string')
    assertTypeError(() => sanitizeUnsafe('<p data-x="1">', { sanitizer: c }))
    assertTypeError(() => sanitizeUnsafe('<p data-x="1">', { sanitizer: c }))
  })

  test('errors: html that is not a string', () => {
    for (const v of [undefined, null, 1, {}, ['x'], new String('x')]) {
      assertTypeError(() => sanitize(v as string))
      assertTypeError(() => sanitizeUnsafe(v as string))
    }
  })

  test('errors: options that are not an object, null or undefined', () => {
    for (const v of ['x', 1, true, Symbol('s'), 1n]) assertTypeError(() => sanitize('x', v as unknown as object))
    assert.equal(sanitize('<b>x</b>', null as unknown as undefined), '<b>x</b>')
  })

  test("errors: a primitive sanitizer other than null and 'default'", () => {
    for (const v of ['Default', '', 1, true, Symbol('s'), 1n]) {
      assertTypeError(() => sanitize('x', { sanitizer: v as SanitizerConfig }))
      assertTypeError(() => sanitizeUnsafe('x', { sanitizer: v as SanitizerConfig }))
    }
    // null means {}.
    assert.equal(sanitizeUnsafe('<blink>x</blink>', { sanitizer: null as unknown as SanitizerConfig }), '<blink>x</blink>')
  })

  test('errors: a context outside the list (exact lowercase strings)', () => {
    for (const v of ['div', 'BODY', 'Body', ' body', 'svg', 'style', 'head', '', 1]) {
      assertTypeError(() => sanitize('x', { context: v as 'body' }))
      assertTypeError(() => sanitizeUnsafe('x', { context: v as 'body' }))
    }
  })

  test('unknown keys in options are ignored', () => {
    assert.equal(sanitize('<b>x</b>', { bogus: 1 } as object), '<b>x</b>')
  })

  test('what user code throws while converting propagates unchanged', () => {
    const boom = new Error('boom')
    const config = {
      get elements(): string[] {
        throw boom
      },
    }
    assert.throws(
      () => sanitize('x', { sanitizer: config }),
      (e) => e === boom,
    )
    const options = {
      get sanitizer(): SanitizerConfig {
        throw boom
      },
    }
    assert.throws(
      () => sanitizeUnsafe('x', options),
      (e) => e === boom,
    )
    const iter = {
      [Symbol.iterator]() {
        throw boom
      },
    }
    assert.throws(
      () => new Sanitizer({ elements: iter as unknown as string[] }),
      (e) => e === boom,
    )
  })

  test('all arguments are converted and validated first: with the script context, an invalid sanitizer still throws', () => {
    assert.equal(sanitize('<b>x</b>', { context: 'script' }), '')
    assertTypeError(() => sanitize('x', { context: 'script', sanitizer: { elements: ['p'], removeElements: ['p'] } }))
    assertTypeError(() => sanitize('x', { context: 'script', sanitizer: 'nope' as 'default' }))
  })

  test('recognizing a sanitizer, step 1: a subclass passes the brand check', () => {
    class Mine extends Sanitizer {}
    const s = new Mine({ elements: ['p'] })
    assert.equal(sanitizeUnsafe('<b>x</b><p>y</p>', { sanitizer: s }), '<p>y</p>')
  })

  test('step 1: an Object.create(Sanitizer.prototype) lookalike fails it and goes on to step 2', () => {
    const fake = Object.create(Sanitizer.prototype) as Sanitizer
    // It carries the marker (inherited), so it is another copy; its get() fails the real brand check: TypeError.
    assertTypeError(() => sanitize('x', { sanitizer: fake }))
  })

  test('step 2: another copy, by the registered symbol; its get() is converted with the permissive defaults', () => {
    const marker = Symbol.for('pure-sanity.Sanitizer')
    const other = {
      [marker]: true,
      get() {
        assert.equal(this, other)
        return { elements: ['p', 'script'], attributes: ['onclick'] }
      },
    }
    assertFormatting(
      sanitizeUnsafe('<p onclick="x" title="t">a<!--c--><script>s</script></p><b>b</b>', { sanitizer: other as unknown as Sanitizer }),
      '<p onclick="x">a<!--c--><script>s</script></p>',
    )
    // sanitize applies remove unsafe; the comment stays (permissive default).
    assertFormatting(
      sanitize('<p onclick="x" title="t">a<!--c--><script>s</script></p><b>b</b>', { sanitizer: other as unknown as Sanitizer }),
      '<p>a<!--c--></p>',
    )
    // Inherited, any value.
    const inherited = Object.create({ [marker]: 0 }) as { get?: () => SanitizerConfig }
    inherited.get = () => ({ elements: ['b'] })
    assertFormatting(sanitizeUnsafe('<p>a</p><b>b</b>', { sanitizer: inherited as unknown as Sanitizer }), '<b>b</b>')
  })

  test('step 2: its result is never recognized again as a sanitizer', () => {
    const marker = Symbol.for('pure-sanity.Sanitizer')
    const inner = new Sanitizer({ elements: ['p'] })
    const other = { [marker]: true, get: () => inner }
    // The returned Sanitizer is read as a dictionary: {} allows everything.
    assertFormatting(sanitizeUnsafe('<b>x</b>', { sanitizer: other as unknown as Sanitizer }), '<b>x</b>')
  })

  test('step 2: a get that is not callable, or throws, is a TypeError', () => {
    const marker = Symbol.for('pure-sanity.Sanitizer')
    assertTypeError(() => sanitize('x', { sanitizer: { [marker]: true } as unknown as Sanitizer }))
    assertTypeError(() => sanitize('x', { sanitizer: { [marker]: true, get: 1 } as unknown as Sanitizer }))
    const throwing = {
      [marker]: true,
      get() {
        throw new RangeError('x')
      },
    }
    assertTypeError(() => sanitizeUnsafe('x', { sanitizer: throwing as unknown as Sanitizer }))
  })

  test('every Sanitizer carries the marker, non-enumerable, on the prototype', () => {
    const marker = Symbol.for('pure-sanity.Sanitizer')
    const s = new Sanitizer()
    assert.ok(marker in s)
    assert.equal(Object.hasOwn(s, marker), false)
    const desc = Object.getOwnPropertyDescriptor(Sanitizer.prototype, marker)
    assert.ok(desc)
    assert.equal(desc.enumerable, false)
  })

  test("step 4 and 5: the string 'default', then any other object (arrays and functions included) or null", () => {
    const arr = Object.assign([], { elements: ['p'] })
    assert.equal(sanitizeUnsafe('<b>x</b><p>y</p>', { sanitizer: arr as unknown as SanitizerConfig }), '<p>y</p>')
    const fn = Object.assign(() => {}, { elements: ['p'] })
    assert.equal(sanitizeUnsafe('<b>x</b><p>y</p>', { sanitizer: fn as unknown as SanitizerConfig }), '<p>y</p>')
  })

  test('the constructor skips steps 1 to 3: an object with the marker is read as a dictionary, its get() not called', () => {
    const marker = Symbol.for('pure-sanity.Sanitizer')
    let called = false
    const other = {
      [marker]: true,
      elements: ['p'],
      get() {
        called = true
        return {}
      },
    }
    assert.deepEqual(new Sanitizer(other as SanitizerConfig).get(), new Sanitizer({ elements: ['p'] }).get())
    assert.equal(called, false)
  })

  test("output: '' is never an error; nothing is thrown for content", () => {
    for (const h of ['', '\0', '<', '</', '<!--', '<![CDATA[', '\uD800', '<svg><foreignObject><math><mi><table>', '&#x0;&#xD800;&#x110000;']) {
      assert.equal(typeof sanitize(h), 'string')
      assert.equal(typeof sanitizeUnsafe(h), 'string')
    }
    assertStable(sanitize(''), '')
  })
})
