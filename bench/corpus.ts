// The benchmarks' fixed inputs (docs/BENCHMARKING.md, "Inputs"). Existing
// cases never change, so numbers stay comparable over time; new ones are
// added. Contract code: reaches src/ only through its entries.
//
// The real documents are pinned in bench/documents.json and fetched by
// scripts/fetch-documents.ts; the hostile inputs for the complexity gate are
// in bench/complexity.ts.
import fc from 'fast-check'
import { htmlArbitrary } from '../test/support/arbitraries.ts'

export interface HtmlCase {
  name: string
  html: string
}
export interface CssCase {
  name: string
  css: string
}
/** A large input, built on demand (some are tens of MB once flattened). */
export interface LargeCase {
  name: string
  /** `style`: a style value, run inside `<p style>` under the style config. */
  kind: 'html' | 'style'
  make: () => string
}

const para = '<p>Hello <b>world</b>, see <a href="https://example.com/x?a=1&amp;b=2" title="t">this link</a> &amp; <i>more</i> text here.</p>\n'

const richText = para.repeat(40) + '<ul><li>one</li><li>two <img src="x.png" onerror="alert(1)"></li></ul><script>alert(1)</script>'

const messy =
  '<div><b><i>misnested</b></i><table><tr>foster<td>cell<p>unclosed</table>' +
  '<svg><foreignObject><p>html in svg</p></foreignObject><style>a{}</style></svg>' +
  '<math><mi><mglyph><style><img src=x onerror=alert(1)></style></mglyph></mi></math>' +
  '<form><form>nested</form></form><template><td>t</td></template>&notin; &amp &#x41;\r\n</div>'

/** The synthetic corpus: plain text (66 B), rich text (5 KB), messy (6 KB), large rich text (509 KB). */
export const CORPUS: HtmlCase[] = [
  { name: 'plain text', html: 'Thanks, this was really helpful! Looking forward to the next post.' },
  { name: 'rich text', html: richText },
  { name: 'messy / adversarial', html: messy.repeat(20) },
  { name: 'large rich text', html: richText.repeat(100) },
]

/**
 * The size sweep: rich text at about 100 B, 1 KB, 10 KB, 100 KB and 1 MB.
 * Whole paragraphs of `para`, so every size is the same kind of markup.
 */
export const SIZE_SWEEP: HtmlCase[] = [
  ['100 B', 100],
  ['1 KB', 1_000],
  ['10 KB', 10_000],
  ['100 KB', 100_000],
  ['1 MB', 1_000_000],
].map(([label, bytes]) => ({
  name: `rich text, ${label}`,
  html: para.repeat(Math.max(1, Math.round((bytes as number) / para.length))),
}))

/** Style attribute values (CSS declaration lists), short to large. */
const typicalStyle =
  'margin: 0 auto; padding: 4px 8px; color: #333; background: url(https://example.com/bg.png) no-repeat; ' +
  'font-family: "Helvetica Neue", Arial, sans-serif; border: 1px solid rgba(0, 0, 0, .1); width: calc(100% - 2em)'

const messyStyle =
  'COLOR : Red !important;;; c\\olor: re\\64; background:url( javascript:alert(1) ); width: expression(alert(1)); ' +
  '/* comment ; width: 1px */ font-family: "a\\"b", \'c\' ; } junk { ; --x: {a:b} [c] (d; behavior: url(x.htc); ' +
  'background-image: image-set("a.png" 1x, url(\\6a avascript:x) 2x); margin: 1px 2px\r\n 3px\f4px; @media x { y: z } '

export const CSS_CORPUS: CssCase[] = [
  { name: 'short style', css: 'color: red; font-weight: bold' },
  { name: 'typical style', css: typicalStyle },
  { name: 'messy style', css: messyStyle.repeat(4) },
  { name: 'large style', css: (typicalStyle + '; ').repeat(1000) },
]

/** The properties the style config allows. */
export const CSS_BENCH_PROPERTIES = ['margin', 'padding', 'color', 'background', 'background-image', 'font-family', 'font-weight', 'border', 'width', '--x']

/** A style value as the attribute of a `<p>`, escaped for a double-quoted value. */
export const inStyleAttribute = (css: string): string => `<p style="${css.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}">x</p>`

/** The inputs of the context cases, which take other parser paths. */
export const CONTEXT_CASES: { context: 'table' | 'select'; name: string; html: string }[] = [
  {
    context: 'table',
    name: 'table rows',
    html:
      '<caption>Prices</caption><thead><tr><th>Item<th>Price</thead><tbody>' +
      '<tr><td><a href="https://example.com/i">item</a></td><td><b>1.00</b> &euro;</td></tr>'.repeat(60) +
      '</tbody>',
  },
  {
    context: 'select',
    name: 'options',
    html: '<optgroup label="Group">' + Array.from({ length: 80 }, (_, i) => `<option value="v${i}">Option ${i} &amp; more</option>`).join('') + '</optgroup>',
  },
]

/** Large and adversarial inputs for the retained-memory gate and the peak report. */
export const LARGE: LargeCase[] = [
  { name: 'large rich text', kind: 'html', make: () => richText.repeat(100) },
  { name: 'deep nesting (100k <div>)', kind: 'html', make: () => '<div>'.repeat(100_000) },
  { name: 'attribute flood (100k attrs)', kind: 'html', make: () => `<div ${Array.from({ length: 100_000 }, (_, i) => `a${i}=x`).join(' ')}>x</div>` },
  {
    // A long decoded text run, and one attribute value that must be decoded whole.
    name: 'char refs (text + 1 attr)',
    kind: 'html',
    make: () => {
      const refs = '&amp;&notin;&notit;&#x41;&lt'.repeat(40_000)
      return `<p>${refs}</p><a title="${refs}">x</a>`
    },
  },
  {
    // Unclosed formatting elements, then misnested end tags with a special
    // element as furthest block: the adoption agency's outer and inner loops.
    name: 'unclosed formatting (adoption agency)',
    kind: 'html',
    make: () => '<b><i><u><s><em><strong><font><code>'.repeat(5_000) + '<p>x</b>y</i>z</u>'.repeat(20_000),
  },
  { name: 'huge table (foster parenting)', kind: 'html', make: () => '<table>' + '<tr><td>c</td>foster <b>text</b></tr>'.repeat(30_000) + '</table>' },
  { name: 'rich text, 50 MB', kind: 'html', make: () => richText.repeat(10_000) },
  { name: 'large style', kind: 'style', make: () => (typicalStyle + '; ').repeat(1000) },
  { name: 'CSS deep nesting (100k "(")', kind: 'style', make: () => 'color: ' + '('.repeat(100_000) },
  { name: 'CSS declaration flood (100k)', kind: 'style', make: () => 'color: red; '.repeat(100_000) },
  { name: 'CSS escapes (1 MB string of \\6a)', kind: 'style', make: () => `font-family: "${'\\6a '.repeat(250_000)}"` },
]

// ---- Generated documents ----

/**
 * `count` documents from TESTING.md's HTML generator (test/support/
 * arbitraries.ts), sampled with `seed`, so they are the same on every run
 * (docs/BENCHMARKING.md: the leak run's generated documents).
 */
export function generatedDocuments(count: number, seed: number): string[] {
  return fc.sample(htmlArbitrary, { numRuns: count, seed })
}
