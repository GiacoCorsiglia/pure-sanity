// WPT tree construction (html/syntax/parsing/resources/*.dat) through
// parseHtmlDocument and parseHtmlFragment (docs/TESTING.md, "How each suite
// runs"): every case, with scripting on and off unless it says #script-on or
// #script-off, compared to #document exactly.
import { describe, test } from 'node:test'
import { parseHtmlDocument, parseHtmlFragment } from '../../src/parser.ts'
import { Baseline } from '../support/baseline.ts'
import { claimFiles } from '../support/suite-files.ts'
import { parseDat, SuiteFiles } from '../support/suites.ts'

const suite = new SuiteFiles('wpt')
const baseline = new Baseline('tree-construction')

for (const file of claimFiles(suite, 'tree-construction')) {
  const cases = parseDat(suite.readCounted(file, (t) => parseDat(t).length))
  const short = file.slice(file.lastIndexOf('/') + 1)
  describe(short, () => {
    cases.forEach((c, i) => {
      const html = c.data ?? ''
      const context = c['document-fragment']
      const expected = c.document ?? ''
      const modes = 'script-on' in c ? [true] : 'script-off' in c ? [false] : [true, false]
      for (const scripting of modes) {
        const id = `${short}#${i} scripting ${scripting ? 'on' : 'off'}`
        test(`${i} scripting ${scripting ? 'on' : 'off'}: ${JSON.stringify(html).slice(0, 60)}`, () => {
          baseline.checkThrows(
            id,
            () => (context !== undefined ? parseHtmlFragment(html, context, { scripting }) : parseHtmlDocument(html, { scripting })),
            expected,
          )
        })
      }
    })
  })
}
