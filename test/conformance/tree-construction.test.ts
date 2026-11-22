// WPT tree construction (html/syntax/parsing/resources/*.dat) through
// parseHtmlDocument and parseHtmlFragment (docs/TESTING.md, "How each suite
// runs"): every case, with scripting on and off unless it says #script-on or
// #script-off, compared to #document exactly. The #document-fragment cases
// also run through sanitizeUnsafe(), scripting on, in their SPEC context:
// the output, reparsed, must equal the normalized #document, or be '' or a
// fixed point when no string can produce that tree.
import { describe, test } from 'node:test'
import { sanitizeUnsafe } from '../../src/index.ts'
import { parseHtmlDocument, parseHtmlFragment } from '../../src/parser.ts'
import { Baseline } from '../support/baseline.ts'
import { mapContext } from '../support/contexts.ts'
import { parseDump, writeDump } from '../support/dump.ts'
import { serializeDump } from '../support/serialize-dump.ts'
import { emptySelectedContent, specNormalize } from '../support/spec-normalize.ts'
import { claimFiles } from '../support/suite-files.ts'
import { parseDat, SuiteFiles } from '../support/suites.ts'

const suite = new SuiteFiles('wpt')
const baseline = new Baseline('tree-construction')
const outputs = new Baseline('tree-construction-sanitize-unsafe')

/** The sanitizeUnsafe() check for one fragment case: '' when it holds, else what's wrong. */
function checkOutput(html: string, context: string, expected: string): string {
  const output = sanitizeUnsafe(html, { context: context as 'body' })
  const normalized = specNormalize(parseDump(expected), context)
  const want = writeDump(emptySelectedContent(normalized))
  const reparse = (s: string): string => writeDump(emptySelectedContent(parseDump(parseHtmlFragment(s, context, { scripting: true }))))
  const representable = reparse(serializeDump(normalized, context, { scripting: true })) === want
  if (representable) {
    const got = reparse(output)
    return got === want ? '' : `output ${JSON.stringify(output)} reparses to\n${got}\nexpected\n${want}`
  }
  if (output === '' || sanitizeUnsafe(output, { context: context as 'body' }) === output) return ''
  return `unrepresentable tree, and the output ${JSON.stringify(output)} is neither '' nor a fixed point`
}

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
      if (context !== undefined && !('script-off' in c)) {
        const mapped = mapContext(context)
        const id = `${short}#${i} sanitizeUnsafe`
        if ('skip' in mapped) test(`${i} sanitizeUnsafe`, { skip: mapped.skip }, () => {})
        else test(`${i} sanitizeUnsafe in ${mapped.context}`, () => outputs.checkThrows(id, () => checkOutput(html, mapped.context, expected), ''))
      }
    })
  })
}
