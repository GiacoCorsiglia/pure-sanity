// Runs the WPT tree-construction suite against a parser implementation,
// with a "ratchet" baseline of known failures:
//   - a case not in the baseline must pass (regressions fail CI);
//   - a case in the baseline must still fail (progress forces a baseline
//     update, so the baseline only ever shrinks).
// `npm run baseline` (UPDATE_BASELINE=1) rewrites the baseline from results.

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { afterAll, describe, expect, test } from 'vitest'
import { loadSuite } from './dat.ts'
import { runTree, type ParserImpl } from './run-tree.ts'

const UPDATE = process.env.UPDATE_BASELINE === '1'

export function defineTreeConstructionSuite(name: string, impl: ParserImpl): void {
  const baselinePath = new URL(`../baseline/${name}.tree-construction.json`, import.meta.url).pathname
  const known = new Set<string>(existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, 'utf8')) : [])
  const failing: string[] = []

  describe(`WPT tree construction: ${name}`, () => {
    for (const c of loadSuite('tree-construction')) {
      const modes = 'script-off' in c.fields ? [false] : 'script-on' in c.fields ? [true] : [true, false]
      for (const scripting of modes) {
        const id = `${c.id} script-${scripting ? 'on' : 'off'}`
        test(id, () => {
          let actual: string
          try {
            actual = runTree(impl, c.fields, scripting)
          } catch (e) {
            actual = `<threw ${(e as Error).name}: ${(e as Error).message}>`
          }
          const expected = c.fields.document ?? ''
          const passed = actual === expected
          if (!passed) failing.push(id)
          if (UPDATE) return
          if (known.has(id)) {
            expect(passed, `${id} now passes: run \`npm run baseline\` to ratchet`).toBe(false)
          } else {
            expect(actual, `input: ${JSON.stringify(c.fields.data)}`).toBe(expected)
          }
        })
      }
    }

    afterAll(() => {
      if (UPDATE) writeFileSync(baselinePath, JSON.stringify(failing.sort(), null, 1) + '\n')
    })
  })
}
