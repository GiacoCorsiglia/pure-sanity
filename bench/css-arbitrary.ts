// Moved from test/support/ when the old tests were removed (docs/TESTING.md);
// the memory gate still samples it until the benchmarking rewrite.
// Structure-aware generator of style attribute values (CSS declaration
// lists), shared by the Node property tests, the browser oracle and the
// memory benchmark. Weighted toward where CSS sanitizers have failed:
// escapes (in names, URLs and strings), unterminated strings, URLs and
// comments, stray "}" / ";" / brackets, `!important` variants, URL-taking
// functions with dangerous schemes, legacy `expression()`, and input
// preprocessing (NUL, CR, FF, CRLF, lone surrogates).

import fc from 'fast-check'

const PROPS = ['color', 'Color', 'width', 'background', 'background-image', 'content', 'font-family', '--x', '--X', '--a-b', 'behavior', '-moz-binding', 'c\\olor', 'col\\6fr', 'unicode-range']

const ATOMS = [
  // idents, numbers, dimensions
  'red', 'RED', 'blue', 'inherit', '0', '1', '-1', '+.5', '1e3', '1e', '1.', '10px', '1e3px', '50%', '-x', '--y', '-', '\\-', '\\31 a',
  // escapes and preprocessing
  '\\', '\\\n', '\\\r\n', '\\6a ', '\\6A\r\n', '\\0', '\\110000', '\\d800', '\\;', '\\}', '\\"', '\0', '\r', '\f', '\r\n', '\t', '\ud800', '\udc00', '\ud83d\ude00', 'é', '\u00a0', '\u0080', '\ufeff',
  // strings
  '"a"', "'b'", '"a\\"b"', '"unterminated', "'x\n", '"\\\n"', '"javascript:alert(1)"', '"\\6a avascript:x"', '""',
  // URLs
  'url(x.png)', 'url(  http://ok.example/a  )', 'url(javascript:alert(1))', 'url(JAVASCRIPT:x)', 'url(\\6a avascript:x)', 'url(java\\\nscript:x)',
  'url("javascript:x")', "url('//evil.example/x')", 'url(data:image/png;base64,AA)', 'url(a"b)', 'url(a b)', 'url(', 'url(x', 'url(\\)', 'u\\72l(javascript:x)',
  'src("javascript:x")', 'src(var(--u))', 'image-set("a.png" 1x, url(javascript:x) 2x)', '-webkit-image-set(url(x) 1x)', 'image("javascript:x")',
  // functions and blocks
  'rgb(1, 2, 3)', 'var(--x)', 'attr(data-x)', 'expression(alert(1))', 'e\\xpression(1)', 'calc(1px + 2%)', '(', ')', '[', ']', '{', '}', '{}', '( ; )', '[}]',
  // punctuation
  ':', ';', ',', '!', '!important', '! IMPORTANT', '!imp\\ortant', '@x', '@media screen { a { color: red } }', '@import "x";', '<!--', '-->', '#a', '#1', '/', '*', '<', '.',
  // comments
  '/* c */', '/*', '*/', '/**/',
]

const atom = fc.oneof({ weight: 12, arbitrary: fc.constantFrom(...ATOMS) }, { weight: 1, arbitrary: fc.string({ maxLength: 3 }) })
const ws = fc.constantFrom('', '', ' ', '  ', '\n')

const value = fc.array(fc.tuple(ws, atom).map(([w, a]) => w + a), { maxLength: 6 }).map((xs) => xs.join(''))

/** Random declaration lists over the given property names. */
export function cssListArbitrary(props: readonly string[]): fc.Arbitrary<string> {
  const declaration = fc
    .tuple(fc.constantFrom(...props), ws, fc.constantFrom(':', ':', ':', '', '::'), value, fc.constantFrom('', '', ' !important', '!important', ' ! important'))
    .map(([p, w, c, v, imp]) => `${p}${w}${c}${v}${imp}`)
  return fc
    .array(fc.oneof({ weight: 5, arbitrary: declaration }, { weight: 1, arbitrary: atom }), { maxLength: 6 })
    .chain((ds) =>
      fc.array(fc.constantFrom(';', '; ', ';;', ' ; ', '}', ''), { minLength: ds.length, maxLength: ds.length }).map((seps) => ds.map((d, i) => d + seps[i]).join('')),
    )
}

/** Random declaration lists. */
export const cssArbitrary: fc.Arbitrary<string> = cssListArbitrary(PROPS)

/** Property names the generator uses that a test policy may allow. */
export const CSS_TEST_PROPERTIES = ['color', 'width', 'background', 'background-image', 'content', 'font-family', '--x', '--a-b', 'behavior', '-moz-binding']
