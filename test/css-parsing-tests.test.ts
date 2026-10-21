// SimonSapin/css-parsing-tests (vendor/css-parsing-tests, CC0) against the
// CSS parser, for the suites in scope (component values and declaration
// lists), with a ratchet baseline like the WPT tree-construction one:
// test/baseline/css-parsing-tests.json maps each case we fail to the
// reason. The suite follows the 2021 CR of css-syntax-3; where the current
// draft (which we follow) differs, the case is in the baseline. A listed
// case must still fail; an unlisted one must pass. `pnpm baseline`
// (UPDATE_BASELINE=1) rewrites the list, keeping known reasons.

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { afterAll, describe, expect, test } from 'vitest'
import { CssParser } from '../src/css/index.ts'
import { componentJson, componentsJson, itemJson, itemsJson, type Json } from './support/css-json.ts'

const DIR = new URL('../vendor/css-parsing-tests/', import.meta.url).pathname
const BASELINE = new URL('./baseline/css-parsing-tests.json', import.meta.url).pathname
const UPDATE = process.env.UPDATE_BASELINE === '1'

/** Suites not run, with the reason. */
const OUT_OF_SCOPE: Record<string, string> = {
  'blocks_contents.json': '"parse a block\'s contents" is gone from the current draft (rules in declaration blocks: stylesheets)',
  'one_rule.json': 'rules: stylesheets are out of scope',
  'rule_list.json': 'rules: stylesheets are out of scope',
  'stylesheet.json': 'stylesheets are out of scope',
  'stylesheet_bytes.json': 'stylesheets and byte decoding are out of scope (input is already a string)',
  'An+B.json': 'An+B is selector microsyntax: out of scope',
}

const parser = new CssParser()

// Entry points, each returning the suite's JSON form ('syntax error' for one).
const RUNNERS: Record<string, (input: string) => Json> = {
  'component_value_list.json': (input) => componentsJson(parser, 0, parser.tokenize(input)),
  'one_component_value.json': (input) => {
    const i = parser.parseComponentValue(input)
    return i < 0 ? 'syntax error' : componentJson(parser, i)
  },
  'declaration_list.json': (input) => {
    parser.parseDeclarationList(input)
    return itemsJson(parser)
  },
  'one_declaration.json': (input) => (parser.parseDeclaration(input) < 0 ? 'syntax error' : itemJson(parser, 0)),
}

/** The suite's expectation in our terms: parse-error notes dropped, errors as 'syntax error'. */
function normalize(file: string, expected: Json): Json {
  if (isError(expected) && (file.startsWith('one_') || file === 'declaration_list.json')) return 'syntax error'
  return strip(expected)
}

function isError(v: Json): boolean {
  return Array.isArray(v) && v[0] === 'error' && typeof v[1] === 'string' && ['invalid', 'empty', 'extra-input'].includes(v[1])
}

/** Drops ["error", "eof-in-…"] notes (not tokens) and ["error", "invalid"] (dropped constructs). */
function strip(v: Json): Json {
  if (!Array.isArray(v)) return v
  return v
    .filter((x) => !(Array.isArray(x) && x[0] === 'error' && (String(x[1]).startsWith('eof-in-') || x[1] === 'invalid')))
    .map(strip)
}

const known: Record<string, string> = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, 'utf8')) : {}
const failing: Record<string, string> = {}

for (const file of Object.keys(OUT_OF_SCOPE)) describe.skip(`${file} (${OUT_OF_SCOPE[file]})`, () => {})

for (const [file, run] of Object.entries(RUNNERS)) {
  const data = JSON.parse(readFileSync(DIR + file, 'utf8')) as Json[]
  describe(`css-parsing-tests ${file}`, () => {
    for (let n = 0; n < data.length; n += 2) {
      const id = `${file}#${n / 2}`
      const input = data[n] as string
      test(`${id} ${JSON.stringify(input).slice(0, 80)}`, () => {
        const actual = run(input)
        const expected = normalize(file, data[n + 1]!)
        const passed = JSON.stringify(actual) === JSON.stringify(expected)
        if (!passed) failing[id] = known[id] ?? 'unclassified'
        if (UPDATE) return
        if (id in known) expect(passed, `${id} now passes: run \`pnpm baseline\` to ratchet`).toBe(false)
        else expect(actual).toEqual(expected)
      })
    }
  })
}

afterAll(() => {
  if (UPDATE) writeFileSync(BASELINE, JSON.stringify(failing, Object.keys(failing).sort(), 1) + '\n')
})
