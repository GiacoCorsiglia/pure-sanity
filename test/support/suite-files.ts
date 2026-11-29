// Which runner runs each file of the pinned suites, and why the others are
// skipped (docs/TESTING.md, "Pinning and fetching"). Rules are tried in
// order; the first match decides. test/meta/suite-files.test.ts fails when a
// file under a used path matches no rule, or a rule matches no file.
import type { SuiteFiles, SuiteName } from './suites.ts'

export type Runner = 'tokenizer' | 'tree-construction' | 'sanitizer-dat' | 'sanitizer-html' | 'css-parsing-tests' | 'css-wpt'

export interface Rule {
  suite: SuiteName
  pattern: RegExp
  /** The runner that runs matching files, or … */
  runner?: Runner
  /** … the reason they are skipped. */
  skip?: string
}

const METADATA = 'WPT metadata, not a test'
const HARNESS = 'browser harness support for the tests, not a test'

export const RULES: Rule[] = [
  // html5lib-tests
  { suite: 'html5lib-tests', pattern: /^tokenizer\/xmlViolation\.test$/, skip: 'tests XML infoset coercion, not HTML tokenization' },
  { suite: 'html5lib-tests', pattern: /^tokenizer\/.*\.test$/, runner: 'tokenizer' },
  { suite: 'html5lib-tests', pattern: /^tokenizer\/README\.md$/, skip: 'the format description' },

  // WPT tree construction
  { suite: 'wpt', pattern: /^html\/syntax\/parsing\/resources\/.*\.dat$/, runner: 'tree-construction' },
  { suite: 'wpt', pattern: /^html\/syntax\/parsing\/resources\/.*\.(js|py|md)$/, skip: HARNESS },

  // WPT Sanitizer API
  { suite: 'wpt', pattern: /^sanitizer-api\/.*\.dat$/, runner: 'sanitizer-dat' },
  {
    suite: 'wpt',
    pattern:
      /^sanitizer-api\/(sanitizer-in-adoption-agency|sanitizer-script-tokenizer|sethtml-safety|sethtml-tree-construction|sethtmlunsafe-toplevel-template-script)\.html$/,
    skip: 'run through its .dat file',
  },
  { suite: 'wpt', pattern: /^sanitizer-api\/.*\.html$/, runner: 'sanitizer-html' },
  { suite: 'wpt', pattern: /^sanitizer-api\/support\//, skip: HARNESS },
  { suite: 'wpt', pattern: /^mathml\/support\//, skip: HARNESS },
  { suite: 'wpt', pattern: /^sanitizer-api\/.*\.headers$/, skip: 'HTTP headers for a test page' },
  { suite: 'wpt', pattern: /^(sanitizer-api|css\/css-syntax)\/(META|WEB_FEATURES)\.yml$/, skip: METADATA },

  // WPT css-syntax
  { suite: 'wpt', pattern: /^css\/css-syntax\/charset\//, skip: 'byte decoding: a style value is already a string (SPEC "Deviations" §4)' },
  { suite: 'wpt', pattern: /^css\/css-syntax\/.*-ref\.html$/, skip: 'a reftest reference, not a test' },
  { suite: 'wpt', pattern: /^css\/css-syntax\/support\//, skip: 'a stylesheet a reftest loads' },
  { suite: 'wpt', pattern: /^css\/css-syntax\/missing-semicolon\.html$/, skip: 'a reftest: it compares rendering' },
  {
    suite: 'wpt',
    pattern: /^css\/css-syntax\/(anb-parsing|anb-serialization|unclosed-constructs|whitespace)\.html$/,
    skip: 'tests selector parsing: only style values are parsed (SPEC "Deviations" §4)',
  },
  { suite: 'wpt', pattern: /^css\/css-syntax\/(crashtests\/)?[^/]*\.html$/, runner: 'css-wpt' },

  // css-parsing-tests
  { suite: 'css-parsing-tests', pattern: /^(component_value_list|one_component_value|declaration_list|one_declaration)\.json$/, runner: 'css-parsing-tests' },
  {
    suite: 'css-parsing-tests',
    pattern: /^(blocks_contents|one_rule|rule_list|stylesheet|stylesheet_bytes)\.json$/,
    skip: 'rules and stylesheets: only style values are parsed (SPEC "Deviations" §4)',
  },
  { suite: 'css-parsing-tests', pattern: /^An\+B\.json$/, skip: 'An+B is selector syntax: only style values are parsed (SPEC "Deviations" §4)' },
  { suite: 'css-parsing-tests', pattern: /^color_.*\.json$/, skip: 'color parsing is a property grammar, not CSS Syntax' },
  { suite: 'css-parsing-tests', pattern: /^(README\.rst|LICENSE|generate_color_json\.py)$/, skip: 'not a test' },
]

export function ruleFor(suite: SuiteName, file: string): Rule | undefined {
  return RULES.find((r) => r.suite === suite && r.pattern.test(file))
}

/** The files of `suite` that `runner` runs. Fails on a file no rule covers. */
export function claimFiles(suite: SuiteFiles, runner: Runner): string[] {
  const out: string[] = []
  for (const file of suite.files()) {
    const rule = ruleFor(suite.name, file)
    if (!rule) throw new Error(`${suite.name}: ${file} is neither run nor skipped (test/support/suite-files.ts)`)
    if (rule.runner === runner) out.push(file)
  }
  if (out.length === 0) throw new Error(`${suite.name}: runner ${runner} has no files`)
  return out
}
