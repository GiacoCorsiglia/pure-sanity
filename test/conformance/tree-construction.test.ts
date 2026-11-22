// WPT tree construction (html/syntax/parsing/resources/*.dat) through
// parseHtmlDocument and parseHtmlFragment (docs/TESTING.md, "How each suite
// runs"): every case, with scripting on and off unless it says #script-on or
// #script-off, compared to #document exactly. The #document-fragment cases
// also run through sanitizeUnsafe(), scripting on, in their SPEC context:
// the output, reparsed, must equal the normalized #document, or be '' or a
// fixed point when no string can produce that tree.
import { describe, test } from 'node:test'
import { parseHtmlDocument, parseHtmlFragment } from '../../src/parser.ts'
import { Baseline } from '../support/baseline.ts'
import { checkOutput } from '../support/content-check.ts'
import { mapContext } from '../support/contexts.ts'
import { claimFiles } from '../support/suite-files.ts'
import { parseDat, SuiteFiles } from '../support/suites.ts'

const suite = new SuiteFiles('wpt')
const baseline = new Baseline('tree-construction')
const outputs = new Baseline('tree-construction-sanitize-unsafe')

const files = claimFiles(suite, 'tree-construction').map((file) => ({
  short: file.slice(file.lastIndexOf('/') + 1),
  cases: parseDat(suite.readCounted(file, (t) => parseDat(t).length)),
}))

// Two groups, so that the parser cases can gate on their own (test/milestones.json).
describe('parseHtmlDocument and parseHtmlFragment', () => {
  for (const { short, cases } of files) {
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
})

describe('sanitizeUnsafe', () => {
  for (const { short, cases } of files) {
    describe(short, () => {
      cases.forEach((c, i) => {
        const context = c['document-fragment']
        if (context === undefined || 'script-off' in c) return
        const html = c.data ?? ''
        const expected = c.document ?? ''
        const mapped = mapContext(context)
        const id = `${short}#${i} sanitizeUnsafe`
        if ('skip' in mapped) test(`${i} sanitizeUnsafe`, { skip: mapped.skip }, () => {})
        else test(`${i} sanitizeUnsafe in ${mapped.context}`, () => outputs.checkThrows(id, () => checkOutput(html, mapped.context, expected), ''))
      })
    })
  }
})
