// WPT sanitizer-api/*.dat through the public API, read as WPT's own harness
// reads them (docs/TESTING.md, "How each suite runs"): the case's #method
// (default by file), its #config as JSON (absent or unparsable: no
// sanitizer option), #error must throw, the context is #document-fragment
// mapped to SPEC's contexts. The output, reparsed through
// parseHtmlFragment, must equal the normalized #document.
import { describe, test } from 'node:test'
import { sanitize, sanitizeUnsafe } from '../../src/index.ts'
import { Baseline } from '../support/baseline.ts'
import { mapContext } from '../support/contexts.ts'
import { claimFiles } from '../support/suite-files.ts'
import { parseWptTestcases, SuiteFiles } from '../support/suites.ts'
import { expectedTree, outputTree } from '../support/wpt-dump.ts'

/** `{{host}}` as WPT's server substitutes it in .sub files. */
const HOST = 'web-platform.test'

/** The method a case without #method uses: what the file's .html runner defaults to. */
const DEFAULT_METHOD: Record<string, 'setHTML' | 'setHTMLUnsafe'> = {
  'sethtml-unsafety.sub.dat': 'setHTMLUnsafe',
  'sethtmlunsafe-toplevel-template-script.sub.dat': 'setHTMLUnsafe',
}

const suite = new SuiteFiles('wpt')
const baseline = new Baseline('sanitizer-api-dat')

for (const file of claimFiles(suite, 'sanitizer-dat')) {
  const short = file.slice(file.lastIndexOf('/') + 1)
  const text = suite.readCounted(file, (t) => parseWptTestcases(t).length)
  const cases = parseWptTestcases(file.includes('.sub.') ? text.replaceAll('{{host}}', HOST) : text)
  describe(short, () => {
    cases.forEach((c, i) => {
      const method = (c.method ?? DEFAULT_METHOD[short] ?? 'setHTML') as 'setHTML' | 'setHTMLUnsafe'
      const mapped = mapContext(c['document-fragment'] ?? 'div')
      const name = `${i} ${method}: ${JSON.stringify(c.data ?? '').slice(0, 60)}`
      if ('skip' in mapped) {
        test(name, { skip: mapped.skip }, () => {})
        return
      }
      const context = mapped.context
      let config: unknown
      let hasConfig = false
      try {
        config = JSON.parse(c.config ?? '')
        hasConfig = true
      } catch {}
      const options = hasConfig ? { context, sanitizer: config } : { context }
      test(name, () => {
        const id = `${short}#${i}`
        const fn = method === 'setHTML' ? sanitize : sanitizeUnsafe
        let actual: string
        try {
          const output = fn(c.data ?? '', options as Parameters<typeof sanitize>[1])
          actual = c.error ? `no error, output ${JSON.stringify(output)}` : outputTree(output, context)
        } catch (e) {
          actual = `threw ${(e as Error).name}: ${(e as Error).message}`
          if (c.error && (e as Error).name === c.error) actual = `threw ${c.error}`
        }
        const expected = c.error ? `threw ${c.error}` : expectedTree(c.document ?? '', context)
        baseline.check(id, actual, expected)
      })
    })
  })
}
