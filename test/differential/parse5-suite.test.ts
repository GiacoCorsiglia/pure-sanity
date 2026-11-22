// parse5 through the tree-construction suite (docs/TESTING.md,
// "Differential"), with its own baseline, so its gaps are known rather
// than guessed. A case it fails is listed in
// test/baselines/parse5-tree-construction.json.
import { describe, test } from 'node:test'
import { Baseline } from '../support/baseline.ts'
import { parse5Document, parse5Fragment } from '../support/parse5.ts'
import { claimFiles } from '../support/suite-files.ts'
import { parseDat, SuiteFiles } from '../support/suites.ts'

const suite = new SuiteFiles('wpt')
const baseline = new Baseline('parse5-tree-construction')

for (const file of claimFiles(suite, 'tree-construction')) {
  const cases = parseDat(suite.read(file))
  const short = file.slice(file.lastIndexOf('/') + 1)
  describe(short, () => {
    cases.forEach((c, i) => {
      const html = c.data ?? ''
      const context = c['document-fragment']
      const modes = 'script-on' in c ? [true] : 'script-off' in c ? [false] : [true, false]
      for (const scripting of modes) {
        test(`${i} scripting ${scripting ? 'on' : 'off'}`, () => {
          baseline.checkThrows(
            `${short}#${i} scripting ${scripting ? 'on' : 'off'}`,
            () => (context !== undefined ? parse5Fragment(html, context, { scripting }) : parse5Document(html, { scripting })),
            c.document ?? '',
          )
        })
      }
    })
  })
}
