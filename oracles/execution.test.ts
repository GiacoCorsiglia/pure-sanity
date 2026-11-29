// The execution oracle (docs/TESTING.md, "Oracles"): sanitize()'s output,
// under generated and fixed configs and in each context, inserted with
// innerHTML into an element of that context, and as page source. Events are
// dispatched and javascript: links and forms activated, and no script may
// run. A control run first feeds the raw vectors through the same harness
// and must see at least the recorded number run in each vector category
// and insertion mode (oracles/execution-controls.json).
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import fc from 'fast-check'
import { sanitize, type SanitizeOptions, type SanitizerConfig } from '../src/index.ts'
import { configArbitrary, htmlArbitrary } from '../test/support/arbitraries.ts'
import { check, root, useBrowsers, type Engine } from './support/harness.ts'
import { CONTEXTS, prepare, run, type Mode } from './support/execution.ts'
import { ALL_VECTORS, CATEGORIES, VECTORS, type Category } from './vectors.ts'

const pages = useBrowsers()

// ---- Control ----

const CONTROLS = join(root, 'oracles', 'execution-controls.json')
type Controls = Partial<Record<Engine, Record<string, number>>>
const recorded: Controls = existsSync(CONTROLS) ? (JSON.parse(readFileSync(CONTROLS, 'utf8')) as Controls) : {}

const dangerous: SanitizerConfig = {
  elements: [
    'a',
    'img',
    'svg',
    'math',
    'mi',
    'circle',
    'text',
    'div',
    'details',
    'input',
    'video',
    'source',
    'form',
    'button',
    'iframe',
    'embed',
    'object',
    'animate',
    'set',
    'script',
  ],
  attributes: [
    'href',
    'xlink:href',
    'src',
    'srcdoc',
    'action',
    'formaction',
    'data',
    'onerror',
    'onload',
    'onclick',
    'onmouseover',
    'ontoggle',
    'onfocus',
    'onbegin',
    'attributeName',
    'values',
    'to',
    'open',
    'dur',
  ],
}

test('execution: no sanitized output runs script', async (t) => {
  for (const { engine, page } of pages()) {
    await t.test(engine, async () => {
      await prepare(page)

      // The control: the raw vectors run.
      const counts: Record<string, number> = {}
      for (const mode of ['innerHTML', 'source'] as Mode[]) {
        for (const c of CATEGORIES) {
          let n = 0
          for (const v of VECTORS[c]) if ((await run(page, v, 'body', mode)).includes(c)) n++
          counts[`${c} / ${mode}`] = n
        }
      }
      // Printed on every run, so an engine's counts can be copied from a CI log into the recorded file.
      console.log(`# ${engine} control: ${JSON.stringify(counts)}`)
      if (process.env.ORACLE_RECORD) {
        writeFileSync(CONTROLS, `${JSON.stringify({ ...recorded, [engine]: counts }, null, 2)}\n`)
      } else if (recorded[engine]) {
        for (const [k, n] of Object.entries(recorded[engine]!))
          assert.ok((counts[k] ?? 0) >= n, `${engine} control: ${k} ran ${counts[k] ?? 0} vectors, recorded ${n}: the harness went blind`)
      } else {
        for (const c of CATEGORIES)
          assert.ok(
            (counts[`${c} / innerHTML`] ?? 0) + (counts[`${c} / source`] ?? 0) > 0,
            `${engine} control: no ${c} vector ran (record with ORACLE_RECORD=1): ${JSON.stringify(counts)}`,
          )
      }

      // The fixed vectors, sanitized under the fixed configs, in every context and mode.
      for (const sanitizer of [undefined, {}, dangerous] as (SanitizerConfig | undefined)[]) {
        for (const v of ALL_VECTORS) {
          for (const context of CONTEXTS) {
            const out = sanitize(v, { sanitizer, context } as SanitizeOptions)
            assert.deepEqual(await run(page, out, context, 'innerHTML'), [], `${engine}: ${JSON.stringify(out)} (from ${JSON.stringify(v)} in ${context}) ran`)
          }
          const out = sanitize(v, { sanitizer })
          assert.deepEqual(await run(page, out, 'body', 'source'), [], `${engine}: ${JSON.stringify(out)} (from ${JSON.stringify(v)}) ran as page source`)
        }
      }

      // Generated markup around the vectors, under generated configs.
      const vector = fc.constantFrom(...ALL_VECTORS)
      const markup = fc.oneof(
        htmlArbitrary,
        vector,
        fc.tuple(htmlArbitrary, vector, htmlArbitrary).map((xs) => xs.join('')),
      )
      const configs = fc.oneof(fc.constant(undefined), fc.constant({}), fc.constant(dangerous), configArbitrary)
      const input = fc.record({ html: markup, sanitizer: configs, context: fc.constantFrom(...CONTEXTS), mode: fc.constantFrom<Mode>('innerHTML', 'source') })
      await check(
        'execution',
        engine,
        input,
        async ({ html, sanitizer, context, mode }) => {
          const out = sanitize(html, { sanitizer, context: mode === 'source' ? 'body' : context } as SanitizeOptions)
          assert.deepEqual(await run(page, out, mode === 'source' ? 'body' : context, mode), [], `${JSON.stringify(out)} ran (${mode})`)
        },
        150,
      )
    })
  }
})
