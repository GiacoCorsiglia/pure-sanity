// Properties of the output string (docs/TESTING.md, "Properties"): content,
// round trip, within the config, idempotence and depth.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fc from 'fast-check'
import { sanitize, sanitizeUnsafe, type SanitizeOptions } from '../../src/index.ts'
import { parseHtmlFragment } from '../../src/parser.ts'
import { configArbitrary, contextArbitrary, deepHtmlArbitrary, fcParams, htmlArbitrary } from '../support/arbitraries.ts'
import { ConfigModel } from '../support/config-model.ts'
import { checkOutput, dumpIsAmbiguous } from '../support/content-check.ts'
import { CONTEXTS, type Context } from '../support/contexts.ts'
import { parseDump, type DumpNode } from '../support/dump.ts'
import { MAX_DEPTH } from '../support/spec-normalize.ts'

const markup = fc.oneof({ weight: 9, arbitrary: htmlArbitrary }, { weight: 1, arbitrary: deepHtmlArbitrary })
const reparse = (html: string, context: Context): DumpNode[] => parseDump(parseHtmlFragment(html, context, { scripting: true }))
const fns = { sanitize, sanitizeUnsafe }

test('content: with no sanitizer, sanitizeUnsafe keeps the fragment parse (SPEC "sanitize and sanitizeUnsafe", "Deviations" §1–§3)', () => {
  fc.assert(
    fc.property(markup, fc.constantFrom(...CONTEXTS.filter((c) => c !== 'script')), (html, context) => {
      fc.pre(!dumpIsAmbiguous(html))
      const problem = checkOutput(html, context, parseHtmlFragment(html, context, { scripting: true }))
      assert.equal(problem, '')
    }),
    fcParams(),
  )
})

test('round trip: sanitizeUnsafe(o) === o for any output o, in its context (SPEC "Deviations" §1)', () => {
  fc.assert(
    fc.property(
      markup,
      configArbitrary,
      contextArbitrary,
      fc.constantFrom('sanitize', 'sanitizeUnsafe') as fc.Arbitrary<keyof typeof fns>,
      (html, config, context, fn) => {
        const o = fns[fn](html, { sanitizer: config, context } as SanitizeOptions)
        // '' is what a failed round trip gives; in the html context it reparses with an implied head and body.
        if (o === '' && context === 'html') return
        assert.equal(sanitizeUnsafe(o, { context } as SanitizeOptions), o)
      },
    ),
    fcParams(),
  )
})

test('within the config: every element, attribute, comment and URL in the output is one the config allows', () => {
  fc.assert(
    fc.property(
      markup,
      configArbitrary,
      contextArbitrary.filter((c) => c !== 'script'),
      fc.constantFrom('sanitize', 'sanitizeUnsafe') as fc.Arbitrary<keyof typeof fns>,
      (html, config, context, fn) => {
        const o = fns[fn](html, { sanitizer: config, context } as SanitizeOptions)
        if (o === '') return
        // Text-only contexts parse markup as text.
        if (context === 'textarea' || context === 'title' || dumpIsAmbiguous(o)) return
        assert.deepEqual(new ConfigModel(config, { safe: fn === 'sanitize' }).violations(reparse(o, context)), [], o)
      },
    ),
    fcParams(),
  )
})

test('idempotence: sanitize(sanitize(x)) === sanitize(x) with the same config and context', () => {
  fc.assert(
    fc.property(markup, fc.option(configArbitrary, { nil: undefined }), contextArbitrary, (html, config, context) => {
      const options = { sanitizer: config, context } as SanitizeOptions
      const once = sanitize(html, options)
      assert.equal(sanitize(once, options), once)
    }),
    fcParams(),
  )
})

test(`depth: no node in the output is deeper than ${MAX_DEPTH} (SPEC "Deviations" §3)`, () => {
  const depth = (nodes: DumpNode[]): number =>
    Math.max(0, ...nodes.map((n) => (n.type === 'element' ? 1 + Math.max(depth(n.children), n.content ? depth(n.content) : 0) : 1)))
  fc.assert(
    fc.property(
      deepHtmlArbitrary,
      contextArbitrary.filter((c) => c !== 'script' && c !== 'textarea' && c !== 'title'),
      fc.constantFrom('sanitize', 'sanitizeUnsafe') as fc.Arbitrary<keyof typeof fns>,
      (html, context, fn) => {
        const o = fns[fn](html, { context } as SanitizeOptions)
        if (dumpIsAmbiguous(o)) return
        assert.ok(depth(reparse(o, context)) <= MAX_DEPTH)
      },
    ),
    fcParams(50),
  )
})
