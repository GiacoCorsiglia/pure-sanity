// fast-check generators for the property tests (docs/TESTING.md,
// "Properties"): markup weighted toward where mXSS lives, contexts, configs
// with their model (./config-model.ts), and CSS declaration lists.
import fc from 'fast-check'
import { Sanitizer, type SanitizerConfig } from '../../src/index.ts'
import { CONTEXTS, type Context } from './contexts.ts'

/**
 * `fc.assert` parameters from `FC_SEED` (an integer, or `random`, printed)
 * and `FC_RUNS` (docs/TESTING.md). Without them: a fixed seed and `runs`.
 */
export function fcParams(runs = 100): fc.Parameters<unknown> {
  const env = process.env.FC_SEED
  let seed = 0x5a17
  if (env === 'random') {
    seed = (Date.now() ^ (Math.random() * 2 ** 31)) | 0
    console.log(`FC_SEED=${seed}`)
  } else if (env !== undefined) {
    seed = Number(env)
    if (!Number.isInteger(seed)) throw new Error(`FC_SEED must be an integer or 'random', not ${JSON.stringify(env)}`)
  }
  const n = process.env.FC_RUNS
  // FC_SHRINK=0: report the first counterexample unshrunk. scripts/test.ts sets it while the gating list is
  // active (docs/TESTING.md, "During the rewrite"), where shrinking a property that fails on a stub costs minutes.
  return { seed, numRuns: n ? Number(n) : runs, ...(process.env.FC_SHRINK === '0' ? { endOnFailure: true } : {}) }
}

// ---- Markup ----

export const TAGS = [
  // foreign content and integration points
  'svg',
  'math',
  'foreignObject',
  'desc',
  'title',
  'annotation-xml',
  'mi',
  'mo',
  'mn',
  'ms',
  'mtext',
  'mglyph',
  'malignmark',
  'path',
  'animate',
  'set',
  'use',
  'image',
  // raw text / RCDATA / special parsing
  'style',
  'script',
  'textarea',
  'xmp',
  'iframe',
  'noembed',
  'noframes',
  'noscript',
  'plaintext',
  // tables and foster parenting
  'table',
  'tbody',
  'thead',
  'tr',
  'td',
  'th',
  'caption',
  'colgroup',
  'col',
  // forms, select, template
  'form',
  'select',
  'option',
  'optgroup',
  'button',
  'input',
  'keygen',
  'template',
  'selectedcontent',
  // structure and formatting (adoption agency)
  'html',
  'head',
  'body',
  'frameset',
  'p',
  'div',
  'a',
  'b',
  'i',
  'nobr',
  'span',
  'li',
  'ul',
  'dd',
  'h1',
  'br',
  'img',
  'hr',
  'object',
  'embed',
  'base',
  'meta',
  'link',
  'menuitem',
  'search',
  'main',
  'pre',
  'listing',
]

export const ATTR_NAMES = [
  'href',
  'src',
  'xlink:href',
  'onerror',
  'onload',
  'one',
  'style',
  'id',
  'title',
  'class',
  'name',
  'encoding',
  'type',
  'definitionURL',
  'xmlns',
  'xmlns:xlink',
  'action',
  'formaction',
  'srcset',
  'ping',
  'srcdoc',
  'is',
  'data-x',
  'data-Y',
  'for',
  'shadowrootmode',
  'attributeName',
  'fill',
  'onfoo',
  'ONCLICK',
]

const ATTR_VALUES = [
  '',
  'x',
  'javascript:alert(1)',
  ' JaVaScRiPt:x',
  'java\tscript://exa mple/',
  'text/html',
  'application/xhtml+xml',
  'hidden',
  'http://www.w3.org/1999/xhtml',
  '&quot;',
  '"><img src=x onerror=alert(1)>',
  '</style><img>',
  'https://a.example/x',
  'http://a.example/',
  '//evil.example/',
  '/rel',
  '#f',
  'mailto:a@b.example',
  'data:text/html,x',
  'a.png 1x, javascript:x 2x',
  'href',
  'url(javascript:x)',
  'red',
  '\r\n',
  '&#13;',
  '&#0;',
]

const TEXT = [
  'a',
  ' ',
  '\n',
  '\r\n',
  '\r',
  '\t',
  '\0',
  '\f',
  '<',
  '>',
  '&',
  '"',
  "'",
  '=',
  '/',
  '`',
  '&amp;',
  '&lt;',
  '&lt',
  '&gt;',
  '&#0;',
  '&#x0;',
  '&#128;',
  '&notin;',
  '&notit;',
  '&#xD800;',
  '&#13;',
  '<!--',
  '-->',
  '--!>',
  '<!-->',
  '<![CDATA[',
  ']]>',
  '<!DOCTYPE html>',
  '<?pi x?>',
  '</',
  '<!',
  '<?',
]

const tagName = fc.oneof({ weight: 20, arbitrary: fc.constantFrom(...TAGS) }, { weight: 1, arbitrary: fc.constantFrom(...TAGS).map((t) => t.toUpperCase()) })

const quoted = fc.tuple(fc.constantFrom('"', "'", ''), fc.constantFrom(...ATTR_VALUES)).map(([q, v]) => `${q}${v}${q}`)

const attr = fc.tuple(fc.constantFrom(...ATTR_NAMES), fc.option(quoted, { nil: undefined })).map(([n, v]) => (v === undefined ? n : `${n}=${v}`))

const startTag = fc
  .tuple(tagName, fc.array(attr, { maxLength: 3 }), fc.boolean())
  .map(([t, attrs, selfClose]) => `<${[t, ...attrs].join(' ')}${selfClose ? '/' : ''}>`)

const endTag = tagName.map((t) => `</${t}>`)

const token = fc.oneof(
  { weight: 6, arbitrary: startTag },
  { weight: 4, arbitrary: endTag },
  { weight: 4, arbitrary: fc.constantFrom(...TEXT) },
  { weight: 1, arbitrary: fc.string({ maxLength: 4 }) },
)

/** Token soup biased toward dangerous structure. */
export const htmlArbitrary: fc.Arbitrary<string> = fc.array(token, { maxLength: 30 }).map((ts) => ts.join(''))

/** Nesting near the depth limit (SPEC "Deviations" §3), with token soup inside and after. */
export const deepHtmlArbitrary: fc.Arbitrary<string> = fc
  .tuple(fc.integer({ min: 240, max: 270 }), fc.constantFrom('div', 'b', 'span', 'svg', 'table', 'template', 'select'), htmlArbitrary, htmlArbitrary)
  .map(([n, tag, inner, after]) => `<${tag}>`.repeat(n) + inner + `</${tag}>`.repeat(n >> 1) + after)

export const contextArbitrary: fc.Arbitrary<Context> = fc.oneof(
  { weight: 6, arbitrary: fc.constant('body' as Context) },
  { weight: 4, arbitrary: fc.constantFrom(...CONTEXTS) },
)

// ---- Configs ----

/** Element names a generated config lists: HTML names the markup generator uses. */
const CONFIG_ELEMENTS = [
  'p',
  'div',
  'a',
  'b',
  'i',
  'span',
  'table',
  'tbody',
  'tr',
  'td',
  'form',
  'select',
  'option',
  'template',
  'textarea',
  'style',
  'script',
  'img',
  'pre',
  'title',
  'svg',
  'math',
  'noscript',
  'iframe',
  'html',
  'head',
  'body',
  'button',
  'selectedcontent',
]
const CONFIG_ATTRS = ['href', 'src', 'title', 'class', 'id', 'style', 'onerror', 'one', 'data-x', 'action', 'srcset', 'for', 'type']

const subset = <T>(xs: readonly T[], maxLength = 8): fc.Arbitrary<T[]> => fc.uniqueArray(fc.constantFrom(...xs), { maxLength })

const urlPolicy = fc.record(
  {
    schemes: fc.dictionary(fc.constantFrom('https', 'http', 'mailto', 'data', 'javascript'), fc.boolean(), { maxKeys: 3 }),
    relative: fc.boolean(),
    schemeRelative: fc.boolean(),
  },
  { requiredKeys: [] },
)

const elementEntry = fc.oneof(
  { weight: 3, arbitrary: fc.constantFrom(...CONFIG_ELEMENTS) },
  {
    weight: 1,
    arbitrary: fc.record(
      { name: fc.constantFrom(...CONFIG_ELEMENTS), attributes: subset(CONFIG_ATTRS, 3), removeAttributes: subset(CONFIG_ATTRS, 3) },
      { requiredKeys: ['name'] },
    ),
  },
)

/**
 * Configs built from the WHATWG members plus `$urls`, in the shapes
 * ./config-model.ts models: element names in the HTML namespace and
 * attributes in the null namespace, before the validity filter: some are
 * invalid (test/meta/arbitraries.test.ts pins what share the constructor
 * rejects, so an implementation that rejects valid configs can't quietly
 * shrink what the properties see).
 */
export const configCandidates: fc.Arbitrary<SanitizerConfig> = fc
  .record(
    {
      elements: fc.uniqueArray(elementEntry, { maxLength: 14, selector: (e) => (typeof e === 'string' ? e : e.name) }),
      removeElements: subset(CONFIG_ELEMENTS),
      replaceWithChildrenElements: subset(CONFIG_ELEMENTS, 4),
      attributes: subset(CONFIG_ATTRS),
      removeAttributes: subset(CONFIG_ATTRS),
      comments: fc.boolean(),
      dataAttributes: fc.boolean(),
      $urls: urlPolicy,
    },
    { requiredKeys: [] },
  )
  .map((c) => {
    // One mode per list kind, as the spec requires; disjoint lists.
    const out: Record<string, unknown> = { ...c }
    if (c.elements && c.removeElements) delete out.removeElements
    if (c.attributes && c.removeAttributes) delete out.removeAttributes
    if (!c.attributes) delete out.dataAttributes
    const names = (l: unknown): string[] => ((l as (string | { name: string })[] | undefined) ?? []).map((e) => (typeof e === 'string' ? e : e.name))
    const taken = new Set([...names(out.elements), ...names(out.removeElements)])
    if (out.replaceWithChildrenElements) out.replaceWithChildrenElements = (out.replaceWithChildrenElements as string[]).filter((e) => !taken.has(e))
    if (out.elements) {
      const global = new Set(names(out.attributes))
      out.elements = (out.elements as (string | { name: string; attributes?: string[]; removeAttributes?: string[] })[]).map((e) => {
        if (typeof e === 'string') return e
        const attributes = (e.attributes ?? []).filter((a) => !global.has(a))
        const removeAttributes = (e.removeAttributes ?? []).filter((a) => !attributes.includes(a) && (out.attributes ? global.has(a) : true))
        return { name: e.name, ...(e.attributes ? { attributes } : {}), ...(e.removeAttributes ? { removeAttributes } : {}) }
      })
    }
    return out as SanitizerConfig
  })

/**
 * {@link configCandidates} that the constructor accepts. Only a TypeError
 * (SPEC: an invalid config) rejects a candidate; any other error keeps it,
 * so a constructor that always throws (a stub) fails the properties at once
 * instead of filtering forever.
 */
export const configArbitrary: fc.Arbitrary<SanitizerConfig> = configCandidates.filter((c) => {
  try {
    new Sanitizer(c)
    return true
  } catch (e) {
    return !(e instanceof TypeError)
  }
})

// ---- CSS ----

const CSS_PROPS = [
  'color',
  'Color',
  'width',
  'background',
  'background-image',
  'content',
  'font-family',
  '--x',
  '--X',
  '--a-b',
  'behavior',
  '-moz-binding',
  'c\\olor',
  'col\\6fr',
  'unicode-range',
]

const CSS_ATOMS = [
  // idents, numbers, dimensions
  'red',
  'RED',
  'blue',
  'inherit',
  '0',
  '1',
  '-1',
  '+.5',
  '1e3',
  '1e',
  '1.',
  '10px',
  '1e3px',
  '50%',
  '-x',
  '--y',
  '-',
  '\\-',
  '\\31 a',
  '1\\65 3',
  '--',
  // escapes and preprocessing
  '\\',
  '\\\n',
  '\\\r\n',
  '\\6a ',
  '\\6A\r\n',
  '\\0',
  '\\110000',
  '\\d800',
  '\\;',
  '\\}',
  '\\"',
  '\0',
  '\r',
  '\f',
  '\r\n',
  '\t',
  '\ud800',
  '\udc00',
  '\ud83d\ude00',
  'é',
  '\u00a0',
  '\u0080',
  '\ufeff',
  '\u00d7',
  // strings
  '"a"',
  "'b'",
  '"a\\"b"',
  '"unterminated',
  "'x\n",
  '"\\\n"',
  '"javascript:alert(1)"',
  '"\\6a avascript:x"',
  '""',
  // URLs
  'url(x.png)',
  'url(  http://ok.example/a  )',
  'url(javascript:alert(1))',
  'url(JAVASCRIPT:x)',
  'url(\\6a avascript:x)',
  'url(java\\\nscript:x)',
  'url("javascript:x")',
  "url('//evil.example/x')",
  'url(data:image/png;base64,AA)',
  'url(a"b)',
  'url(a b)',
  'url(',
  'url(x',
  'url(\\)',
  'u\\72l(javascript:x)',
  'src("javascript:x")',
  'src(var(--u))',
  'image-set("a.png" 1x, url(javascript:x) 2x)',
  '-webkit-image-set(url(x) 1x)',
  'image("javascript:x")',
  // functions and blocks
  'rgb(1, 2, 3)',
  'var(--x)',
  'attr(data-x)',
  'expression(alert(1))',
  'e\\xpression(1)',
  'calc(1px + 2%)',
  '--f(1)',
  '(',
  ')',
  '[',
  ']',
  '{',
  '}',
  '{}',
  '( ; )',
  '[}]',
  // punctuation
  ':',
  ';',
  ',',
  '!',
  '!important',
  '! IMPORTANT',
  '!imp\\ortant',
  '@x',
  '@media screen { a { color: red } }',
  '@import "x";',
  '<!--',
  '-->',
  '#a',
  '#1',
  '/',
  '*',
  '<',
  '.',
  '<!',
  // comments
  '/* c */',
  '/*',
  '*/',
  '/**/',
]

const cssAtom = fc.oneof({ weight: 12, arbitrary: fc.constantFrom(...CSS_ATOMS) }, { weight: 1, arbitrary: fc.string({ maxLength: 3 }) })
const cssWs = fc.constantFrom('', '', ' ', '  ', '\n')
const cssValue = fc
  .array(
    fc.tuple(cssWs, cssAtom).map(([w, a]) => w + a),
    { maxLength: 6 },
  )
  .map((xs) => xs.join(''))

/** Random `style` values over the given property names: declaration lists with stray tokens between. */
export function cssListArbitrary(props: readonly string[]): fc.Arbitrary<string> {
  const declaration = fc
    .tuple(
      fc.constantFrom(...props),
      cssWs,
      fc.constantFrom(':', ':', ':', '', '::'),
      cssValue,
      fc.constantFrom('', '', ' !important', '!important', ' ! important'),
    )
    .map(([p, w, c, v, imp]) => `${p}${w}${c}${v}${imp}`)
  return fc
    .array(fc.oneof({ weight: 5, arbitrary: declaration }, { weight: 1, arbitrary: cssAtom }), { maxLength: 6 })
    .chain((ds) =>
      fc
        .array(fc.constantFrom(';', '; ', ';;', ' ; ', '}', ''), { minLength: ds.length, maxLength: ds.length })
        .map((seps) => ds.map((d, i) => d + seps[i]).join('')),
    )
}

/** Random `style` values. */
export const cssArbitrary: fc.Arbitrary<string> = cssListArbitrary(CSS_PROPS)

/** Property names a test `style` rule allows (valid rule entries). */
export const CSS_RULE_PROPERTIES = ['color', 'width', 'background', 'background-image', 'content', 'font-family', '--x', '--X', '--a-b', 'unicode-range']
