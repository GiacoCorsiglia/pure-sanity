// The benchmarks' fixed inputs (docs/BENCHMARKING.md, "Inputs"). Existing
// cases never change, so numbers stay comparable over time; new ones are
// added. Contract code: imports nothing from src/.
//
// The real documents are pinned in bench/documents.json and fetched by
// scripts/fetch-documents.ts; the hostile inputs for the complexity gate are
// in bench/complexity.ts.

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

const para =
  '<p>Hello <b>world</b>, see <a href="https://example.com/x?a=1&amp;b=2" title="t">this link</a> &amp; <i>more</i> text here.</p>\n'

const richText =
  para.repeat(40) + '<ul><li>one</li><li>two <img src="x.png" onerror="alert(1)"></li></ul><script>alert(1)</script>'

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
    html: '<caption>Prices</caption><thead><tr><th>Item<th>Price</thead><tbody>' +
      '<tr><td><a href="https://example.com/i">item</a></td><td><b>1.00</b> &euro;</td></tr>'.repeat(60) + '</tbody>',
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
//
// TODO(generators): docs/BENCHMARKING.md takes the leak run's generated
// documents from TESTING.md's generators in test/support/. Until those
// exist, this is a deterministic token-soup builder of its own (no
// fast-check), weighted the same way. Switch `generatedDocuments` to sample
// the shared HTML generator with the same seed once it lands.

const TAGS = [
  'svg', 'math', 'foreignObject', 'desc', 'title', 'annotation-xml', 'mi', 'mo', 'mtext', 'mglyph', 'path', 'use',
  'style', 'script', 'textarea', 'xmp', 'iframe', 'noembed', 'noscript', 'plaintext',
  'table', 'tbody', 'thead', 'tr', 'td', 'th', 'caption', 'colgroup', 'col',
  'form', 'select', 'option', 'optgroup', 'button', 'input', 'template', 'selectedcontent',
  'html', 'head', 'body', 'p', 'div', 'a', 'b', 'i', 'nobr', 'span', 'li', 'ul', 'dd', 'h1',
  'br', 'img', 'image', 'hr', 'object', 'embed', 'meta', 'link', 'main',
]
const ATTR_NAMES = ['href', 'src', 'xlink:href', 'onerror', 'style', 'id', 'class', 'title', 'encoding', 'type', 'xmlns', 'action', 'srcset', 'data-x']
const ATTR_VALUES = ['', 'x', 'javascript:alert(1)', 'https://example.com/a?b=1&amp;c=2', 'text/html', 'color: red; background: url(x.png)', '"><img src=x onerror=alert(1)>', 'a.png 1x, b.png 2x']
const TEXT = [
  'a', ' ', '\n', '\r\n', '\t', '\0', '<', '>', '&', '"', "'", '=', '/', 'Hello world. ',
  '&amp;', '&lt;', '&lt', '&#0;', '&#128;', '&notin;', '&notit;', '&#xD800;',
  '<!--', '-->', '--!>', '<![CDATA[', ']]>', '<!DOCTYPE html>', '<?pi x?>', '</', '<!',
]

/** mulberry32: a small seeded PRNG, so the documents are the same on every run. */
export function prng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** `count` token-soup documents of up to 30 tokens each, from `seed`. */
export function generatedDocuments(count: number, seed: number): string[] {
  const rand = prng(seed)
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!
  const tag = () => (rand() < 0.05 ? pick(TAGS).toUpperCase() : pick(TAGS))
  const attr = () => {
    const name = pick(ATTR_NAMES)
    if (rand() < 0.2) return name
    const q = pick(['"', "'", ''])
    return `${name}=${q}${pick(ATTR_VALUES)}${q}`
  }
  const out: string[] = []
  for (let d = 0; d < count; d++) {
    let s = ''
    const tokens = Math.floor(rand() * 31)
    for (let t = 0; t < tokens; t++) {
      const r = rand() * 14
      if (r < 6) {
        const attrs = Array.from({ length: Math.floor(rand() * 4) }, attr)
        s += `<${[tag(), ...attrs].join(' ')}${rand() < 0.1 ? '/' : ''}>`
      } else if (r < 10) s += `</${tag()}>`
      else s += pick(TEXT)
    }
    out.push(s)
  }
  return out
}
