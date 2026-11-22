// SPEC "API > sanitize and sanitizeUnsafe", "Recognizing a sanitizer", step
// 3: the browser's native Sanitizer, whose prototype's get is captured when
// the module loads. This file installs a stand-in for the native class
// before its first import of the package, so it must run in its own
// process (node --test runs each file in one). The real thing is checked by
// the Sanitizer API oracle.
import assert from 'node:assert/strict'
import { describe } from 'node:test'
import { specTest } from '../support/spec.ts'
import type * as Pkg from '../../src/index.ts'

/** Stands in for the platform's class: get() has a brand check that throws on anything else. */
class NativeSanitizer {
  #config: Record<string, unknown>
  constructor(config: Record<string, unknown> = {}) {
    this.#config = config
  }
  get(): Record<string, unknown> {
    if (!(#config in this)) throw new TypeError('Illegal invocation')
    return structuredClone(this.#config)
  }
}
const test = specTest(import.meta.url)
const g = globalThis as { Sanitizer?: unknown }
g.Sanitizer = NativeSanitizer
const { Sanitizer, sanitize, sanitizeUnsafe } = (await import('../../src/index.ts')) as typeof Pkg

describe('API > sanitize and sanitizeUnsafe', () => {
  test('step 3: a native Sanitizer is read through the captured get(), with the permissive defaults', () => {
    const native = new NativeSanitizer({ elements: ['p', 'script'], attributes: ['onclick'] })
    const h = '<p onclick="x" title="t">a<!--c--><script>s</script></p><b>b</b>'
    assert.equal(sanitizeUnsafe(h, { sanitizer: native as unknown as Pkg.Sanitizer }), '<p onclick="x">a<!--c--><script>s</script></p>')
    // sanitize applies remove unsafe; comments stay (permissive default).
    assert.equal(sanitize(h, { sanitizer: native as unknown as Pkg.Sanitizer }), '<p>a<!--c--></p>')
  })

  test('step 3: anything the platform brand check rejects is not native, and is read as a dictionary', () => {
    const lookalike = Object.create(NativeSanitizer.prototype) as object
    // Not native (get throws), no marker: a dictionary with no config members, {}.
    assert.equal(sanitizeUnsafe('<blink>x</blink>', { sanitizer: lookalike as Pkg.SanitizerConfig }), '<blink>x</blink>')
    const plain = { elements: ['b'] }
    assert.equal(sanitizeUnsafe('<p>a</p><b>b</b>', { sanitizer: plain }), '<b>b</b>')
  })

  test('step 3: the get is captured once, when the module loads', () => {
    g.Sanitizer = class {
      get(): never {
        throw new Error('the replacement must not be called')
      }
    }
    try {
      const native = new NativeSanitizer({ elements: ['b'] })
      assert.equal(sanitizeUnsafe('<p>a</p><b>b</b>', { sanitizer: native as unknown as Pkg.Sanitizer }), '<b>b</b>')
      assert.equal(sanitizeUnsafe('<b>b</b>', { sanitizer: {} }), '<b>b</b>')
    } finally {
      g.Sanitizer = NativeSanitizer
    }
  })

  test("step 1 comes first: this library's own Sanitizer is never treated as native", () => {
    const s = new Sanitizer({ elements: ['b'] })
    assert.equal(sanitizeUnsafe('<p>a</p><b>b</b>', { sanitizer: s }), '<b>b</b>')
  })

  test("the constructor skips step 3: a native Sanitizer passed to it reads as {}", () => {
    const native = new NativeSanitizer({ elements: ['b'] })
    assert.deepEqual(new Sanitizer(native as unknown as Pkg.SanitizerConfig).get(), new Sanitizer({}).get())
  })
})
