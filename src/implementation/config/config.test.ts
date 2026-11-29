// Implementation tests for the configuration (docs/REWRITE.md, M4): what the
// WPT and spec tests don't reach (validity after any modifier sequence,
// round trips, copy-on-write extension data, hostile sizes).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fc from 'fast-check'
import { ATTR_NAMES, configArbitrary, fcParams, TAGS } from '../../../test/support/arbitraries.ts'
import type { SanitizerConfig } from '../../index.ts'
import { configOf, Sanitizer } from '../sanitizer.ts'
import { isValid } from './config.ts'

const json = (x: unknown): string => JSON.stringify(x)

const NAMESPACES = [null, 'http://www.w3.org/1999/xhtml', 'http://www.w3.org/2000/svg', 'http://www.w3.org/1998/Math/MathML']
const name = fc.oneof(
  fc.constantFrom(...TAGS, ...ATTR_NAMES),
  fc.record({ name: fc.constantFrom(...TAGS, ...ATTR_NAMES), namespace: fc.constantFrom(...NAMESPACES) }),
)
const op = fc.oneof(
  fc.tuple(
    fc.constantFrom(
      'allowElement',
      'removeElement',
      'replaceElementWithChildren',
      'allowAttribute',
      'removeAttribute',
      'allowProcessingInstruction',
      'removeProcessingInstruction',
    ),
    name,
  ),
  fc.tuple(fc.constantFrom('setComments', 'setDataAttributes', 'setJavascriptURLs'), fc.boolean()),
  fc.tuple(fc.constant('removeUnsafe'), fc.constant(undefined)),
)

type Any = Record<string, (a: unknown) => unknown>

/**
 * The one invalid config the spec's modifiers can make: setDataAttributes(true)
 * leaves a local removeAttributes data-* entry that "valid" requires to be in
 * the global attributes list, which the same step just emptied of data-*.
 * We follow the algorithms as written (so do WPT and the proof of concept).
 */
function dataAttributesGap(s: Sanitizer): boolean {
  const g = s.get() as {
    attributes?: { name: string; namespace: string | null }[]
    dataAttributes?: boolean
    elements?: { removeAttributes?: { name: string; namespace: string | null }[] }[]
  }
  if (g.dataAttributes !== true || g.attributes === undefined) return false
  const global = new Set(g.attributes.map((a) => `${a.namespace}:${a.name}`))
  return (g.elements ?? []).some((e) =>
    (e.removeAttributes ?? []).some((a) => a.namespace === null && a.name.startsWith('data-') && !global.has(`null:${a.name}`)),
  )
}

test('every modifier sequence leaves a valid config that get() round-trips', () => {
  fc.assert(
    fc.property(configArbitrary, fc.array(op, { maxLength: 12 }), (c, ops) => {
      const s = new Sanitizer(c)
      for (const [m, a] of ops) {
        const before = json(s.get())
        const changed = (s as unknown as Any)[m]!(m.endsWith('ProcessingInstruction') ? (typeof a === 'string' ? a : (a as { name: string }).name) : a)
        assert.equal(typeof changed, 'boolean')
        const after = json(s.get())
        // A modifier that reports no change changed nothing.
        if (!changed) assert.equal(after, before, `${m} returned false but changed the config`)
        if (dataAttributesGap(s)) return
        assert.ok(isValid(configOf(s)!), `${m} left an invalid config`)
      }
      const out = s.get()
      assert.equal(json(new Sanitizer(out).get()), json(out))
    }),
    fcParams(300),
  )
})

test('the data attributes gap: setDataAttributes(true) can leave a config the constructor rejects', () => {
  const s = new Sanitizer({ elements: [{ name: 'p', removeAttributes: ['data-x'] }], attributes: ['data-x'], dataAttributes: false })
  assert.equal(s.setDataAttributes(true), true)
  assert.ok(dataAttributesGap(s))
  assert.throws(() => new Sanitizer(s.get()), TypeError)
})

test('removeUnsafe() is idempotent: the second call returns false', () => {
  fc.assert(
    fc.property(configArbitrary, (c) => {
      const s = new Sanitizer(c)
      s.removeUnsafe()
      const once = json(s.get())
      assert.equal(s.removeUnsafe(), false)
      assert.equal(json(s.get()), once)
    }),
    fcParams(300),
  )
})

test('extension data is copied: mutating the input or a get() result changes nothing', () => {
  const urls = { schemes: { https: ['*.example.com'] }, relative: true }
  const config = {
    elements: [{ name: 'a', attributes: [{ name: 'href', $value: { type: 'url', ...urls } }], $setAttributes: { rel: 'noopener' } }],
    $urls: urls,
  }
  const s = new Sanitizer(config as SanitizerConfig)
  const t = new Sanitizer(s.get())
  const first = json(s.get())
  urls.schemes.https.push('evil.example')
  config.elements[0]!.$setAttributes.rel = 'x'
  const got = s.get() as { elements: { $setAttributes: Record<string, string> }[]; $urls: { schemes: Record<string, string[]> } }
  got.elements[0]!.$setAttributes.rel = 'y'
  got.$urls.schemes.https!.push('z')
  assert.equal(json(s.get()), first)
  assert.equal(json(t.get()), first)
  // A modifier on one Sanitizer leaves the other's shared data alone.
  t.removeUnsafe()
  t.allowElement({ name: 'a', attributes: [] })
  assert.equal(json(s.get()), first)
})

test('hostile sizes: 20000 elements and attributes construct, modify and get() in linear time', () => {
  const time = (n: number): number => {
    const elements = Array.from({ length: n }, (_, i) => ({ name: `x-${i}`, attributes: [`l-${i}`], removeAttributes: [`b-${i}`] }))
    const attributes = Array.from({ length: n }, (_, i) => `b-${i}`)
    const t0 = performance.now()
    const s = new Sanitizer({ elements, attributes })
    for (let i = 0; i < n; i += 10) s.removeElement(`x-${i}`)
    for (let i = 0; i < n; i += 10) s.allowAttribute(`c-${i}`)
    s.removeUnsafe()
    s.get()
    return performance.now() - t0
  }
  // Best of three on each side, so a busy machine (tests run in parallel) doesn't decide it.
  const best = (n: number): number => Math.min(time(n), time(n), time(n))
  best(2000)
  const small = Math.max(best(2000), 1)
  const large = best(20000)
  assert.ok(large < small * 40, `2000: ${small.toFixed(1)}ms, 20000: ${large.toFixed(1)}ms`)
})

test('the default config is shared lazily but never aliased: modifying one Sanitizer leaves new ones default', () => {
  const a = new Sanitizer()
  const fresh = json(new Sanitizer().get())
  a.allowElement('script')
  a.setComments(true)
  assert.equal(json(new Sanitizer().get()), fresh)
  assert.equal(json(new Sanitizer('default').get()), fresh)
})
