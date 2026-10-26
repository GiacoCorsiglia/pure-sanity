// Recognizing the browser's native Sanitizer (src/sanitizer.ts, docs/SPEC.md
// "Errors"): the module captures `globalThis.Sanitizer.prototype.get` at
// load and uses it as the platform's brand check, no duck typing. Node has
// no native Sanitizer, so a stand-in is installed before a fresh import.

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'
import type * as Api from '../src/index.ts'

/** A stand-in for the native class: get() checks a private brand and throws otherwise, as WebIDL does. */
class FakeNative {
  #config: Api.SanitizerConfig
  constructor(config: Api.SanitizerConfig) {
    this.#config = config
  }
  get(): Api.SanitizerConfig {
    if (!(#config in this)) throw new TypeError('Illegal invocation')
    return this.#config
  }
}

const g = globalThis as { Sanitizer?: unknown }
const had = Object.prototype.hasOwnProperty.call(g, 'Sanitizer')
const saved = g.Sanitizer
let m: typeof Api

beforeAll(async () => {
  g.Sanitizer = FakeNative
  vi.resetModules()
  m = await import('../src/index.ts')
})

afterAll(() => {
  if (had) g.Sanitizer = saved
  else delete g.Sanitizer
  vi.resetModules()
})

describe('the native Sanitizer', () => {
  test('a real instance is used via its get() by the sanitizer option; the constructor reads it as a dictionary', () => {
    const native = new FakeNative({ elements: [{ name: 'b', namespace: 'http://www.w3.org/1999/xhtml' }], comments: true })
    const sanitizer = native as unknown as Api.Sanitizer
    expect(m.sanitize('<b>x</b><i>y</i><!--c-->', { sanitizer })).toBe('<b>x</b><!--c-->')
    expect(m.sanitizeUnsafe('<b>x</b><i>y</i><!--c-->', { sanitizer })).toBe('<b>x</b><!--c-->')
    expect(new m.Sanitizer(native as unknown as Api.SanitizerConfig).get()).toEqual(new m.Sanitizer({}).get())
  })

  test('a lookalike (the native prototype, no brand) is not native: read as a dictionary', () => {
    const lookalike = Object.create(FakeNative.prototype) as object
    expect(() => (lookalike as FakeNative).get()).toThrow(TypeError)
    const sanitizer = lookalike as Api.SanitizerConfig
    // `{}`: sanitize() applies the restrictive defaults (comments removed), sanitizeUnsafe() removes nothing.
    expect(m.sanitize('<b>x</b><!--c-->', { sanitizer })).toBe('<b>x</b>')
    expect(m.sanitizeUnsafe('<b>x</b><!--c-->', { sanitizer })).toBe('<b>x</b><!--c-->')
    // A lookalike with members is read as a dictionary, not via get().
    const withMembers = Object.assign(Object.create(FakeNative.prototype) as object, { elements: ['i'] })
    expect(m.sanitizeUnsafe('<b>x</b><i>y</i>', { sanitizer: withMembers as Api.SanitizerConfig })).toBe('<i>y</i>')
  })

  test('our Sanitizer is never taken for the native one', () => {
    const s = new m.Sanitizer({ elements: ['b'] })
    expect(m.sanitize('<b>x</b><i>y</i>', { sanitizer: s })).toBe('<b>x</b>')
    // A plain dictionary still goes the dictionary way.
    expect(m.sanitize('<b>x</b><i>y</i>', { sanitizer: { elements: ['i'] } })).toBe('<i>y</i>')
  })
})

describe('our class as the global', () => {
  test('a global that is our own Sanitizer is not captured as native', async () => {
    const before = g.Sanitizer
    g.Sanitizer = m.Sanitizer
    try {
      // Re-importing the same module instance can't re-capture; a fresh import sees our (old) class as the global.
      vi.resetModules()
      const fresh = await import('../src/index.ts')
      // The old copy's instance is another copy: recognized by the shared marker, via get().
      const old = new m.Sanitizer({ elements: ['b'] })
      expect(fresh.sanitize('<b>x</b><i>y</i>', { sanitizer: old })).toBe('<b>x</b>')
      // A lookalike of the old class's prototype carries the marker: its get() throws, so TypeError, never "native".
      const fake = Object.create(m.Sanitizer.prototype) as Api.Sanitizer
      expect(() => fresh.sanitize('x', { sanitizer: fake })).toThrow(TypeError)
      // Dictionaries are unaffected.
      expect(fresh.sanitize('<b>x</b><i>y</i>', { sanitizer: { elements: ['i'] } })).toBe('<i>y</i>')
    } finally {
      g.Sanitizer = before
    }
  })
})
