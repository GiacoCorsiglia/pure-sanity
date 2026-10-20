// Generated SanitizerConfig dictionaries (before WebIDL conversion), shared
// by the config and end-to-end sanitizer property tests: one list of each
// exclusive pair (or neither), so most are valid, with names in odd cases
// and namespaces to reach the conversion's corners.

import fc from 'fast-check'

const HTML_NS = 'http://www.w3.org/1999/xhtml'
const SVG_NS = 'http://www.w3.org/2000/svg'
const MATHML_NS = 'http://www.w3.org/1998/Math/MathML'
const XLINK_NS = 'http://www.w3.org/1999/xlink'

const ELEMENT_NAMES = ['div', 'DIV', 'a', 'b', 'p', 'span', 'svg', 'math', 'path', 'foreignObject', 'foreignobject', 'animate', 'set',
  'mi', 'annotation-xml', 'table', 'td', 'template', 'select', 'option', 'x-custom', 'image', 'img', 'form', 'input']
const NAMESPACES = [HTML_NS, HTML_NS, SVG_NS, MATHML_NS, null, '', 'urn:x']
const ATTR_NAMES = ['href', 'id', 'onclick', 'onerror', 'onfoo', 'data-x', 'data-', 'style', 'xlink:href', 'definitionURL', 'definitionurl',
  'attributeName', 'action', 'formaction', 'encoding', 'xmlns', 'src', 'type', 'title', 'Id']
const ATTR_NS = [null, null, null, XLINK_NS, 'http://www.w3.org/2000/xmlns/', '']

const elementName = fc.oneof(
  fc.constantFrom(...ELEMENT_NAMES),
  fc.record({ name: fc.constantFrom(...ELEMENT_NAMES), namespace: fc.constantFrom(...NAMESPACES) }),
)
const attrName = fc.oneof(
  fc.constantFrom(...ATTR_NAMES),
  fc.record({ name: fc.constantFrom(...ATTR_NAMES), namespace: fc.constantFrom(...ATTR_NS) }),
)
const elementWithAttributes = fc.oneof(
  elementName,
  fc.record(
    { name: fc.constantFrom(...ELEMENT_NAMES), namespace: fc.constantFrom(...NAMESPACES), attributes: fc.array(attrName, { maxLength: 4 }), removeAttributes: fc.array(attrName, { maxLength: 4 }) },
    { requiredKeys: ['name'] },
  ),
)
const list = <T>(item: fc.Arbitrary<T>, maxLength: number) => fc.array(item, { maxLength })
/** Generated configs: one list of each exclusive pair (or neither), so most are valid. */
export const configArbitrary: fc.Arbitrary<Record<string, unknown>> = fc
  .tuple(
    fc.oneof(fc.record({ elements: list(elementWithAttributes, 8) }), fc.record({ removeElements: list(elementName, 6) }), fc.constant({})),
    fc.oneof(fc.record({ attributes: list(attrName, 6), dataAttributes: fc.boolean() }), fc.record({ removeAttributes: list(attrName, 6) }), fc.constant({})),
    fc.record({ replaceWithChildrenElements: list(elementName, 4) }, { requiredKeys: [] }),
    fc.record({ comments: fc.boolean(), javascriptURLs: fc.boolean() }, { requiredKeys: [] }),
  )
  .map((parts) => Object.assign({}, ...parts) as Record<string, unknown>)

