// WPT css/css-syntax/*.html (docs/TESTING.md, "How each suite runs", CSS
// WPT): their testharness scripts run as written against the shim of
// test/support/wpt-shim.ts, whose elements have a minimal CSSOM `style`.
// A test the shim can't run (stylesheets, selectors, computed style,
// property grammars) fails and is baselined with its reason.
//
// The crash tests have no testharness tests. Each passes when its page
// loads and every piece of CSS it holds or sets parses, and sanitizes as a
// style attribute, without throwing.
import { describe, test } from 'node:test'
import { sanitize } from '../../src/index.ts'
import { parseCssDeclarationList } from '../../src/parser.ts'
import { Baseline } from '../support/baseline.ts'
import { claimFiles } from '../support/suite-files.ts'
import { SuiteFiles } from '../support/suites.ts'
import { loadWptPage, runWptTest, type WptPage } from '../support/wpt-shim.ts'

const suite = new SuiteFiles('wpt')
const baseline = new Baseline('css-wpt')

const outcome = (f: () => void): string => {
  try {
    f()
    return 'pass'
  } catch (e) {
    return `${(e as Error)?.name ?? 'Error'}: ${(e as Error)?.message ?? String(e)}`.slice(0, 2000)
  }
}

for (const file of claimFiles(suite, 'css-wpt')) {
  const short = file.slice('css/css-syntax/'.length)
  let page: WptPage | undefined
  let loadError: string | undefined
  try {
    page = loadWptPage(suite.path(file))
  } catch (e) {
    loadError = `${(e as Error)?.name}: ${(e as Error)?.message}`
  }
  describe(short, () => {
    if (short.startsWith('crashtests/')) {
      test('(crash test)', () => {
        const css = page?.css() ?? []
        const result =
          loadError ??
          outcome(() => {
            const sanitizer = {
              elements: [{ name: 'div', attributes: [{ name: 'style', $value: { type: 'style' as const, properties: ['content', 'color'] } }] }],
            }
            for (const source of css) {
              parseCssDeclarationList(source)
              sanitize(`<div style="${source.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"></div>`, { sanitizer, context: 'body' })
            }
          })
        baseline.check(short, css.length === 0 && result === 'pass' ? 'no CSS' : result, 'pass')
      })
      return
    }
    if (loadError !== undefined || !page?.tests.length) {
      test('(file)', () => baseline.check(short, loadError ?? 'no tests', 'pass'))
      return
    }
    const names = new Map<string, number>()
    for (const t of page.tests) {
      const n = (names.get(t.name) ?? 0) + 1
      names.set(t.name, n)
      const id = `${short}: ${t.name}${n > 1 ? ` (${n})` : ''}`
      test(t.name, async () => baseline.check(id, await runWptTest(t), 'pass'))
    }
  })
}
