// The Sanitizer API oracle (docs/TESTING.md, "Oracles"): in engines that
// ship the API, sanitize(x, c) matches setHTML(x, { sanitizer: c }) read
// back as a tree, over generated inputs and configs without `$` keys, where
// SPEC's deviations allow. It also checks that the built package, in the
// page, recognizes the real native Sanitizer (SPEC "sanitize and
// sanitizeUnsafe").
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fc from 'fast-check'
import { sanitize, type SanitizerConfig } from '../src/index.ts'
import { parseHtmlFragment } from '../src/parser.ts'
import { configArbitrary, htmlArbitrary } from '../test/support/arbitraries.ts'
import { SANITIZER_API_DEVIATIONS, type ApiInput } from './deviations.ts'
import { check, Deviations, useBrowsers } from './support/harness.ts'

const pages = useBrowsers({ pkg: true })
// One bookkeeping per comparison, so each counts every input once.
const treeDeviations = new Deviations<ApiInput>(
  'sanitizer-api tree',
  SANITIZER_API_DEVIATIONS.filter((d) => d.probe.check !== 'native'),
)
const nativeDeviations = new Deviations<ApiInput>(
  'sanitizer-api native',
  SANITIZER_API_DEVIATIONS.filter((d) => d.probe.check === 'native'),
)

/** A generated config without the `$` extensions. */
const plain: fc.Arbitrary<SanitizerConfig | undefined> = fc.oneof(
  fc.constant(undefined),
  configArbitrary.map((c) => Object.fromEntries(Object.entries(c).filter(([k]) => !k.startsWith('$'))) as SanitizerConfig),
)

/** Not in TypeScript's DOM types yet. */
type SetHtml = { setHTML(html: string, options: object): void }

type W = Window & {
  __dump(nodes: NodeList): string
  __ps: { sanitize(h: string, o?: object): string; Sanitizer: new (c?: object) => object }
}

test('setHTML and sanitize agree; the package recognizes the native Sanitizer', async (t) => {
  let engines = 0
  for (const { engine, page } of pages()) {
    await t.test(engine, async () => {
      if (!(await page.evaluate(() => typeof (Element.prototype as Partial<SetHtml>).setHTML === 'function' && typeof Sanitizer === 'function'))) return
      engines++
      const theirs = (html: string, config: SanitizerConfig | undefined): Promise<string> =>
        page.evaluate(
          ([h, c]) => {
            const div = document.createElement('div') as HTMLDivElement & SetHtml
            div.setHTML(h, c === null ? {} : { sanitizer: c as never })
            // Adjacent text nodes (left where setHTML removed an element) are one text node in a serialization.
            div.normalize()
            for (const t of div.querySelectorAll('template')) t.content.normalize()
            return (window as unknown as W).__dump(div.childNodes)
          },
          [html, config ?? null] as [string, SanitizerConfig | null],
        )
      const ours = (html: string, config: SanitizerConfig | undefined): string =>
        parseHtmlFragment(sanitize(html, { sanitizer: config }), 'body', { scripting: true })

      // The package in the page: a native Sanitizer reads as the package's own Sanitizer built from the same
      // config (not as the dictionary, which takes the restrictive defaults: SPEC "sanitize and sanitizeUnsafe").
      const viaNativeAndOwn = (html: string, config: SanitizerConfig | undefined): Promise<string[]> =>
        page.evaluate(
          ([h, c]) => {
            const ps = (window as unknown as W).__ps
            const build = <S>(S: new (c?: never) => S): S => (c === null ? new S() : new S(c as never))
            return [ps.sanitize(h, { sanitizer: build(Sanitizer) }), ps.sanitize(h, { sanitizer: build(ps.Sanitizer) })]
          },
          [html, config ?? null] as [string, SanitizerConfig | null],
        )

      await treeDeviations.confirmProbes(engine, async ({ html, config }) => (await theirs(html, config)) !== ours(html, config))
      await nativeDeviations.confirmProbes(engine, async ({ html, config }) => new Set(await viaNativeAndOwn(html, config)).size > 1)
      await check(
        'sanitizer-api',
        engine,
        fc.record({ html: htmlArbitrary, config: plain }),
        async ({ html, config }) => {
          const [viaNative, viaOwn] = await viaNativeAndOwn(html, config)
          if (!nativeDeviations.covers(engine, { html, config, check: 'native' }))
            assert.equal(viaNative, viaOwn, "a native Sanitizer reads as the package's Sanitizer built from the same config")
          if (treeDeviations.covers(engine, { html, config, check: 'tree' })) return
          assert.equal(await theirs(html, config), ours(html, config))
        },
        300,
      )
    })
  }
  assert.ok(engines > 0, 'no browser ships the Sanitizer API: the oracle checked nothing')
})
