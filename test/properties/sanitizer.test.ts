// Properties of configs and contexts (docs/TESTING.md, "Properties"): safe
// is unsafe after "remove unsafe", copies, equivalent contexts and WebIDL
// conversion.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fc from 'fast-check'
import { Sanitizer, sanitize, sanitizeUnsafe, type SanitizeOptions, type SanitizerConfig } from '../../src/index.ts'
import { configArbitrary, contextArbitrary, fcParams, htmlArbitrary } from '../support/arbitraries.ts'

const fns = { sanitize, sanitizeUnsafe }
const fnArbitrary = fc.constantFrom('sanitize', 'sanitizeUnsafe') as fc.Arbitrary<keyof typeof fns>
/** The result, or the error's constructor name: two equivalent calls agree on both. */
const outcome = (f: () => string): string => {
  try {
    return `ok ${f()}`
  } catch (e) {
    return `throws ${(e as Error).constructor.name}`
  }
}

test('safe is unsafe after "remove unsafe" (SPEC "sanitize and sanitizeUnsafe"), in every context but script', () => {
  fc.assert(
    fc.property(
      htmlArbitrary,
      fc.option(configArbitrary, { nil: undefined }),
      contextArbitrary.filter((c) => c !== 'script'),
      (html, config, context) => {
        const s = new Sanitizer(config)
        const copy = new Sanitizer(s.get())
        copy.removeUnsafe()
        assert.equal(sanitize(html, { sanitizer: s, context } as SanitizeOptions), sanitizeUnsafe(html, { sanitizer: copy, context } as SanitizeOptions))
      },
    ),
    fcParams(),
  )
})

test('copies: new Sanitizer(s.get()) behaves like s, also through JSON and structuredClone (SPEC "Sanitizer")', () => {
  fc.assert(
    fc.property(htmlArbitrary, fc.option(configArbitrary, { nil: undefined }), contextArbitrary, fnArbitrary, (html, config, context, fn) => {
      const s = new Sanitizer(config)
      const want = fns[fn](html, { sanitizer: s, context } as SanitizeOptions)
      for (const copy of [s.get(), JSON.parse(JSON.stringify(s.get())) as SanitizerConfig, structuredClone(s.get())]) {
        assert.equal(fns[fn](html, { sanitizer: new Sanitizer(copy), context } as SanitizeOptions), want)
        assert.equal(fns[fn](html, { sanitizer: copy, context } as SanitizeOptions), want)
      }
      assert.deepEqual(new Sanitizer(s.get()).get(), s.get())
    }),
    fcParams(),
  )
})

test('equivalent contexts: td, th and caption give the output body gives (SPEC "Context")', () => {
  fc.assert(
    fc.property(htmlArbitrary, fc.option(configArbitrary, { nil: undefined }), fnArbitrary, (html, config, fn) => {
      const body = fns[fn](html, { sanitizer: config, context: 'body' })
      for (const context of ['td', 'th', 'caption'] as const) assert.equal(fns[fn](html, { sanitizer: config, context }), body, context)
    }),
    fcParams(),
  )
})

// ---- WebIDL conversion ----

/** The `$` maps: plain objects read by own enumerable keys, kept as they are. */
const MAPS = new Set(['$setAttributes', 'schemes'])

type Shape = { lists: 'array' | 'set' | 'generator'; dicts: 'plain' | 'class' | 'inherited' }

/** `value` with every list and dictionary rewritten into an equivalent form (SPEC "API", "Types"). */
function reshape(value: unknown, shape: Shape, key = ''): unknown {
  if (Array.isArray(value)) {
    const items = value.map((v) => reshape(v, shape))
    if (shape.lists === 'set' && new Set(items).size === items.length) return new Set(items)
    if (shape.lists === 'generator')
      return {
        *[Symbol.iterator]() {
          yield* items
        },
      }
    return items
  }
  if (value === null || typeof value !== 'object') return value
  const entries = Object.entries(value).map(([k, v]) => [k, reshape(v, shape, k)] as const)
  // A map form of `properties` is a `$` map too; its list form is a list (handled above).
  if (MAPS.has(key) || key === 'properties') return Object.fromEntries(entries)
  if (shape.dicts === 'class') {
    class Dict {}
    return Object.assign(new Dict(), Object.fromEntries(entries))
  }
  if (shape.dicts === 'inherited') return Object.create(Object.fromEntries(entries)) as object
  return Object.fromEntries(entries)
}

const shapeArbitrary: fc.Arbitrary<Shape> = fc.record({
  lists: fc.constantFrom('array', 'set', 'generator'),
  dicts: fc.constantFrom('plain', 'class', 'inherited'),
})

test('WebIDL: lists as any iterable, dictionaries as class instances or with inherited members, give the same result', () => {
  fc.assert(
    fc.property(htmlArbitrary, configArbitrary, shapeArbitrary, fnArbitrary, (html, config, shape, fn) => {
      const want = outcome(() => fns[fn](html, { sanitizer: config }))
      assert.equal(
        outcome(() => fns[fn](html, { sanitizer: reshape(config, shape) as SanitizerConfig })),
        want,
      )
      assert.deepEqual(new Sanitizer(reshape(config, shape) as SanitizerConfig).get(), new Sanitizer(config).get())
    }),
    fcParams(),
  )
})

test('WebIDL: null counts as {} for the config and $urls', () => {
  fc.assert(
    fc.property(htmlArbitrary, fnArbitrary, (html, fn) => {
      assert.equal(fns[fn](html, { sanitizer: null as unknown as SanitizerConfig }), fns[fn](html, { sanitizer: {} }))
      assert.equal(fns[fn](html, { sanitizer: { $urls: null as unknown as {} } }), fns[fn](html, { sanitizer: { $urls: {} } }))
    }),
    fcParams(50),
  )
})
