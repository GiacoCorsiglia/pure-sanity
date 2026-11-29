// The tree oracle (docs/TESTING.md, "Oracles"): the browser's fragment
// parse (innerHTML on an element of each SPEC context) gives the tree
// parseHtmlFragment gives, on generated markup, on the outputs of sanitize
// and sanitizeUnsafe under generated configs, and on nesting near the
// depth limit.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fc from 'fast-check'
import { sanitize, sanitizeUnsafe, type SanitizeOptions } from '../src/index.ts'
import { parseHtmlFragment } from '../src/parser.ts'
import { configArbitrary, contextArbitrary, deepHtmlArbitrary, htmlArbitrary } from '../test/support/arbitraries.ts'
import type { Context } from '../test/support/contexts.ts'
import { check, Deviations, useBrowsers } from './support/harness.ts'
import { TREE_DEVIATIONS, type TreeInput } from './deviations.ts'

const pages = useBrowsers()
const deviations = new Deviations<TreeInput>('tree', TREE_DEVIATIONS)

const sanitized = fc
  .tuple(htmlArbitrary, fc.option(configArbitrary, { nil: undefined }), contextArbitrary, fc.boolean())
  .map(([html, config, context, safe]) => ({ html: (safe ? sanitize : sanitizeUnsafe)(html, { sanitizer: config, context } as SanitizeOptions), context }))
const generated: fc.Arbitrary<TreeInput> = fc.oneof(
  { weight: 5, arbitrary: fc.record({ html: htmlArbitrary, context: contextArbitrary }) },
  { weight: 1, arbitrary: fc.record({ html: deepHtmlArbitrary, context: contextArbitrary }) },
)

// Two tests, so that generated markup can gate before sanitize() exists (docs/REWRITE.md, M2 and M5b).
const cases: [string, fc.Arbitrary<TreeInput>, number, boolean][] = [
  ['the browser parses generated markup as parseHtmlFragment does', generated, 200, true],
  ['the browser parses sanitized output as parseHtmlFragment does', sanitized, 100, false],
]

for (const [name, inputs, runs, probes] of cases) {
  test(name, async (t) => {
    for (const { engine, page } of pages()) {
      await t.test(engine, async () => {
        const theirs = (html: string, context: Context): Promise<string> =>
          page.evaluate(([h, c]) => (window as unknown as { __parse(h: string, c: string): string }).__parse(h, c), [html, context] as [string, Context])
        const ours = (html: string, context: Context): string => parseHtmlFragment(html, context, { scripting: true })
        if (probes) await deviations.confirmProbes(engine, async ({ html, context }) => (await theirs(html, context)) !== ours(html, context))
        await check(
          'tree',
          engine,
          inputs,
          async ({ html, context }) => {
            if (deviations.covers(engine, { html, context })) return
            assert.equal(await theirs(html, context), ours(html, context))
          },
          runs,
        )
      })
    }
  })
}
