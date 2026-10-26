// Moved from test/support/ when the old tests were removed (docs/TESTING.md);
// the memory gate still samples it until the benchmarking rewrite.
// Structure-aware HTML input generator, shared by the Node property tests and
// the browser oracle. Weighted toward the parts of the tree-construction
// algorithm where sanitizer bypasses historically live: foreign content and
// its integration points, raw-text elements, tables, forms, templates,
// comments/CDATA and character references.

import fc from 'fast-check'

const TAGS = [
  // foreign content and integration points
  'svg', 'math', 'foreignObject', 'desc', 'title', 'annotation-xml', 'mi', 'mo', 'mn', 'ms', 'mtext',
  'mglyph', 'malignmark', 'path', 'animate', 'set', 'use', 'image',
  // raw text / RCDATA / special parsing
  'style', 'script', 'textarea', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'plaintext',
  // tables and foster parenting
  'table', 'tbody', 'thead', 'tr', 'td', 'th', 'caption', 'colgroup', 'col',
  // forms, select, template
  'form', 'select', 'option', 'optgroup', 'button', 'input', 'keygen', 'template', 'selectedcontent',
  // structure and formatting (adoption agency)
  'html', 'head', 'body', 'frameset', 'p', 'div', 'a', 'b', 'i', 'nobr', 'span', 'li', 'ul', 'dd', 'h1',
  'br', 'img', 'image', 'hr', 'object', 'embed', 'base', 'meta', 'link', 'menuitem', 'search', 'main',
]

const ATTR_NAMES = [
  'href', 'src', 'xlink:href', 'onerror', 'onload', 'style', 'id', 'name', 'encoding', 'type',
  'definitionURL', 'xmlns', 'xmlns:xlink', 'action', 'formaction', 'srcdoc', 'is', 'data-x',
]

const ATTR_VALUES = [
  '', 'x', 'javascript:alert(1)', ' JaVaScRiPt:x', 'java\tscript://exa mple/', 'text/html', 'application/xhtml+xml', 'hidden',
  'http://www.w3.org/1999/xhtml', '&quot;', '"><img src=x onerror=alert(1)>', '</style><img>',
]

const TEXT = [
  'a', ' ', '\n', '\r\n', '\t', '\0', '\f', '<', '>', '&', '"', "'", '=', '/', '`',
  '&amp;', '&lt;', '&lt', '&gt;', '&#0;', '&#x0;', '&#128;', '&notin;', '&notit;', '&#xD800;',
  '<!--', '-->', '--!>', '<!-->', '<![CDATA[', ']]>', '<!DOCTYPE html>', '<?pi x?>', '</', '<!', '<?',
]

const tagName = fc.oneof(
  { weight: 20, arbitrary: fc.constantFrom(...TAGS) },
  { weight: 1, arbitrary: fc.constantFrom(...TAGS).map((t) => t.toUpperCase()) },
)

const quoted = fc.tuple(fc.constantFrom('"', "'", ''), fc.constantFrom(...ATTR_VALUES)).map(([q, v]) => `${q}${v}${q}`)

const attr = fc
  .tuple(fc.constantFrom(...ATTR_NAMES), fc.option(quoted, { nil: undefined }))
  .map(([n, v]) => (v === undefined ? n : `${n}=${v}`))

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

/** Random token soup, biased toward dangerous structure. */
export const htmlArbitrary: fc.Arbitrary<string> = fc.array(token, { maxLength: 30 }).map((ts) => ts.join(''))

/** Splices random tokens into seed inputs (e.g. WPT cases, known bypasses). */
export function seededHtmlArbitrary(seeds: string[]): fc.Arbitrary<string> {
  const mutated = fc
    .tuple(fc.constantFrom(...seeds), fc.array(fc.tuple(fc.nat(), token), { maxLength: 4 }))
    .map(([seed, edits]) => {
      let s = seed
      for (const [pos, tok] of edits) {
        const at = pos % (s.length + 1)
        s = s.slice(0, at) + tok + s.slice(at)
      }
      return s
    })
  return fc.oneof(htmlArbitrary, mutated)
}
