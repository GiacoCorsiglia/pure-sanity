// Fixed benchmark inputs. Keep these stable so numbers stay comparable over
// time; add new cases rather than changing existing ones.

const para =
  '<p>Hello <b>world</b>, see <a href="https://example.com/x?a=1&amp;b=2" title="t">this link</a> &amp; <i>more</i> text here.</p>\n'

const richText =
  para.repeat(40) + '<ul><li>one</li><li>two <img src="x.png" onerror="alert(1)"></li></ul><script>alert(1)</script>'

const messy =
  '<div><b><i>misnested</b></i><table><tr>foster<td>cell<p>unclosed</table>' +
  '<svg><foreignObject><p>html in svg</p></foreignObject><style>a{}</style></svg>' +
  '<math><mi><mglyph><style><img src=x onerror=alert(1)></style></mglyph></mi></math>' +
  '<form><form>nested</form></form><template><td>t</td></template>&notin; &amp &#x41;\r\n</div>'

export const CORPUS: { name: string; html: string }[] = [
  { name: 'plain text', html: 'Thanks, this was really helpful! Looking forward to the next post.' },
  { name: 'rich text', html: richText },
  { name: 'messy / adversarial', html: messy.repeat(20) },
  { name: 'large rich text', html: richText.repeat(100) },
]

// Large and adversarial inputs for `pnpm bench:memory` (peak and retained
// memory). Built on demand: some are tens of MB once flattened.
export const ADVERSARIAL: { name: string; make: () => string }[] = [
  { name: 'deep nesting (100k <div>)', make: () => '<div>'.repeat(100_000) },
  {
    name: 'attribute flood (100k attrs)',
    make: () => `<div ${Array.from({ length: 100_000 }, (_, i) => `a${i}=x`).join(' ')}>x</div>`,
  },
  {
    // A long decoded text run, and one attribute value that must be decoded whole.
    name: 'char refs (text + 1 attr)',
    make: () => {
      const refs = '&amp;&notin;&notit;&#x41;&lt'.repeat(40_000)
      return `<p>${refs}</p><a title="${refs}">x</a>`
    },
  },
  {
    // Unclosed formatting elements, then misnested end tags with a special
    // element as furthest block: the adoption agency's outer and inner loops.
    name: 'unclosed formatting (adoption agency)',
    make: () => '<b><i><u><s><em><strong><font><code>'.repeat(5_000) + '<p>x</b>y</i>z</u>'.repeat(20_000),
  },
  {
    name: 'huge table (foster parenting)',
    make: () => '<table>' + '<tr><td>c</td>foster <b>text</b></tr>'.repeat(30_000) + '</table>',
  },
  { name: 'rich text, 50 MB', make: () => richText.repeat(10_000) },
]

// Style attribute values (CSS declaration lists) for the CSS benchmarks.
const typicalStyle =
  'margin: 0 auto; padding: 4px 8px; color: #333; background: url(https://example.com/bg.png) no-repeat; ' +
  'font-family: "Helvetica Neue", Arial, sans-serif; border: 1px solid rgba(0, 0, 0, .1); width: calc(100% - 2em)'

const messyStyle =
  'COLOR : Red !important;;; c\\olor: re\\64; background:url( javascript:alert(1) ); width: expression(alert(1)); ' +
  '/* comment ; width: 1px */ font-family: "a\\"b", \'c\' ; } junk { ; --x: {a:b} [c] (d; behavior: url(x.htc); ' +
  'background-image: image-set("a.png" 1x, url(\\6a avascript:x) 2x); margin: 1px 2px\r\n 3px\f4px; @media x { y: z } '

export const CSS_CORPUS: { name: string; css: string }[] = [
  { name: 'short style', css: 'color: red; font-weight: bold' },
  { name: 'typical style', css: typicalStyle },
  { name: 'messy style', css: messyStyle.repeat(4) },
  { name: 'large style', css: (typicalStyle + '; ').repeat(1000) },
]

/** The properties the CSS benchmarks' filter policy allows. */
export const CSS_BENCH_PROPERTIES = ['margin', 'padding', 'color', 'background', 'background-image', 'font-family', 'font-weight', 'border', 'width', '--x']

// Large and adversarial style values for `pnpm bench:memory` (peak and retained).
export const CSS_ADVERSARIAL: { name: string; make: () => string }[] = [
  { name: 'deep nesting (100k "(")', make: () => 'color: ' + '('.repeat(100_000) },
  { name: 'declaration flood (100k)', make: () => 'color: red; '.repeat(100_000) },
  { name: 'escapes (1 MB string of \\6a)', make: () => `font-family: "${'\\6a '.repeat(250_000)}"` },
]
