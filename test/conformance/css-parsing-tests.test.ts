// css-parsing-tests (component values and declarations) through the CSS
// parser functions (docs/TESTING.md, "How each suite runs"), compared
// exactly, the suite's own error entries included.
import { describe, test } from 'node:test'
import { parseCssComponentValue, parseCssComponentValueList, parseCssDeclaration, parseCssDeclarationList, type CssJson } from '../../src/parser.ts'
import { Baseline } from '../support/baseline.ts'
import { claimFiles } from '../support/suite-files.ts'
import { SuiteFiles } from '../support/suites.ts'

const RUNNERS: Record<string, (input: string) => CssJson> = {
  'component_value_list.json': parseCssComponentValueList,
  'one_component_value.json': parseCssComponentValue,
  'declaration_list.json': parseCssDeclarationList,
  'one_declaration.json': parseCssDeclaration,
}

const suite = new SuiteFiles('css-parsing-tests')
const baseline = new Baseline('css-parsing-tests')

for (const file of claimFiles(suite, 'css-parsing-tests')) {
  const run = RUNNERS[file]
  if (!run) throw new Error(`no runner for ${file}`)
  const data = JSON.parse(suite.readCounted(file, (t) => (JSON.parse(t) as unknown[]).length / 2)) as CssJson[]
  describe(file, () => {
    for (let n = 0; n < data.length; n += 2) {
      const i = n / 2
      const input = data[n] as string
      test(`${i}: ${JSON.stringify(input).slice(0, 60)}`, () => {
        baseline.checkThrows(`${file}#${i}`, () => JSON.stringify(run(input)), JSON.stringify(data[n + 1]))
      })
    }
  })
}
