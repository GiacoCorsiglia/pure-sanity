// The spec's built-in sanitizer constants (whatwg/html de953a7, "Sanitization
// constants"), as plain data. The built-in safe default configuration's HTML
// elements are the ones whose definitions say "Sanitization: Default", with
// the attributes listed there; MathML and SVG elements come from the table
// in that section.

import type { SanitizerAttributeNamespace, SpecSanitizerConfig } from './config.ts'

export const HTML_NS = 'http://www.w3.org/1999/xhtml'
export const SVG_NS = 'http://www.w3.org/2000/svg'
export const MATHML_NS = 'http://www.w3.org/1998/Math/MathML'
export const XLINK_NS = 'http://www.w3.org/1999/xlink'

/** [local name, allowed attributes] */
type ElementRow = readonly [string, readonly string[]]

const DEFAULT_HTML: readonly ElementRow[] = [
  ['html', []], ['head', []], ['title', []], ['body', []],
  ['article', []], ['section', []], ['nav', []], ['aside', []],
  ['h1', []], ['h2', []], ['h3', []], ['h4', []], ['h5', []], ['h6', []],
  ['hgroup', []], ['header', []], ['footer', []], ['address', []],
  ['p', []], ['hr', []], ['pre', []], ['blockquote', ['cite']],
  ['ol', ['reversed', 'start', 'type']], ['ul', []], ['menu', []], ['li', ['value']],
  ['dl', []], ['dt', []], ['dd', []], ['figure', []], ['figcaption', []],
  ['main', []], ['search', []], ['div', []],
  ['a', ['href', 'hreflang', 'type']], ['em', []], ['strong', []], ['small', []], ['s', []],
  ['cite', []], ['q', []], ['dfn', []], ['abbr', []], ['ruby', []], ['rt', []], ['rp', []],
  ['data', ['value']], ['time', ['datetime']], ['code', []], ['var', []], ['samp', []],
  ['kbd', []], ['sub', []], ['sup', []], ['i', []], ['b', []], ['u', []], ['mark', []],
  ['bdi', []], ['bdo', []], ['span', []], ['br', []], ['wbr', []],
  ['ins', ['cite', 'datetime']], ['del', ['cite', 'datetime']],
  ['table', []], ['caption', []], ['colgroup', ['span']], ['col', ['span']],
  ['tbody', []], ['thead', []], ['tfoot', []], ['tr', []],
  ['td', ['colspan', 'headers', 'rowspan']], ['th', ['abbr', 'colspan', 'headers', 'rowspan', 'scope']],
]

const DEFAULT_MATHML: readonly ElementRow[] = [
  ['a', ['href', 'hreflang', 'type']], ['math', []], ['merror', []], ['mfrac', []], ['mi', []],
  ['mmultiscripts', []], ['mn', []],
  ['mo', ['fence', 'form', 'largeop', 'lspace', 'maxsize', 'minsize', 'movablelimits', 'rspace', 'separator', 'stretchy', 'symmetric']],
  ['mover', ['accent']], ['mpadded', ['depth', 'height', 'lspace', 'voffset', 'width']],
  ['mphantom', []], ['mprescripts', []], ['mroot', []], ['mrow', []], ['ms', []],
  ['mspace', ['depth', 'height', 'width']], ['msqrt', []], ['mstyle', []], ['msub', []],
  ['msubsup', []], ['msup', []], ['mtable', []], ['mtd', ['columnspan', 'rowspan']], ['mtext', []],
  ['mtr', []], ['munder', ['accentunder']], ['munderover', ['accent', 'accentunder']], ['semantics', []],
]

const DEFAULT_SVG: readonly ElementRow[] = [
  ['a', ['href', 'hreflang', 'type']], ['circle', ['cx', 'cy', 'pathLength', 'r']], ['defs', []], ['desc', []],
  ['ellipse', ['cx', 'cy', 'pathLength', 'rx', 'ry']], ['foreignObject', ['height', 'width', 'x', 'y']],
  ['g', []], ['line', ['pathLength', 'x1', 'x2', 'y1', 'y2']],
  ['marker', ['markerHeight', 'markerUnits', 'markerWidth', 'orient', 'preserveAspectRatio', 'refX', 'refY', 'viewBox']],
  ['metadata', []], ['path', ['d', 'pathLength']], ['polygon', ['pathLength', 'points']],
  ['polyline', ['pathLength', 'points']], ['rect', ['height', 'pathLength', 'rx', 'ry', 'width', 'x', 'y']],
  ['svg', ['height', 'preserveAspectRatio', 'viewBox', 'width', 'x', 'y']],
  ['text', ['dx', 'dy', 'lengthAdjust', 'rotate', 'textLength', 'x', 'y']],
  ['textPath', ['lengthAdjust', 'method', 'path', 'side', 'spacing', 'startOffset', 'textLength']],
  ['title', []], ['tspan', ['dx', 'dy', 'lengthAdjust', 'rotate', 'textLength', 'x', 'y']],
]

const DEFAULT_ATTRIBUTES: readonly string[] = [
  'dir', 'lang', 'title', 'alignment-baseline', 'baseline-shift', 'clip-path', 'clip-rule', 'color',
  'color-interpolation', 'cursor', 'direction', 'display', 'displaystyle', 'dominant-baseline', 'fill',
  'fill-opacity', 'fill-rule', 'font-family', 'font-size', 'font-size-adjust', 'font-stretch', 'font-style',
  'font-variant', 'font-weight', 'letter-spacing', 'marker-end', 'marker-mid', 'marker-start',
  'mathbackground', 'mathcolor', 'mathsize', 'opacity', 'paint-order', 'pointer-events', 'scriptlevel',
  'shape-rendering', 'stop-color', 'stop-opacity', 'stroke', 'stroke-dasharray', 'stroke-dashoffset',
  'stroke-linecap', 'stroke-linejoin', 'stroke-miterlimit', 'stroke-opacity', 'stroke-width', 'text-anchor',
  'text-decoration', 'text-overflow', 'text-rendering', 'transform', 'transform-origin', 'unicode-bidi',
  'vector-effect', 'visibility', 'white-space', 'word-spacing', 'writing-mode',
]

/**
 * The built-in safe default configuration, as a SanitizerConfig dictionary
 * (a fresh object per call: canonicalization mutates its input's clone, and
 * callers may keep the result).
 */
export function builtinSafeDefaultConfig(): SpecSanitizerConfig {
  const attr = (name: string): SanitizerAttributeNamespace => ({ name, namespace: null })
  const rows = (ns: string, list: readonly ElementRow[]) =>
    list.map(([name, attrs]) => ({ name, namespace: ns, attributes: attrs.map(attr) }))
  return {
    elements: [...rows(HTML_NS, DEFAULT_HTML), ...rows(MATHML_NS, DEFAULT_MATHML), ...rows(SVG_NS, DEFAULT_SVG)],
    attributes: DEFAULT_ATTRIBUTES.map(attr),
    processingInstructions: [],
    comments: false,
    dataAttributes: false,
    javascriptURLs: false,
  }
}

/**
 * The built-in safe baseline configuration's removeElements: HTML elements
 * marked Unsafe (base, embed, iframe, object, script), the obsolete frame,
 * SVG script and SVG use. Its removeAttributes list is empty.
 */
export const SAFE_BASELINE_REMOVE_ELEMENTS: readonly (readonly [name: string, ns: string])[] = [
  ['base', HTML_NS], ['embed', HTML_NS], ['frame', HTML_NS], ['iframe', HTML_NS], ['object', HTML_NS],
  ['script', HTML_NS], ['script', SVG_NS], ['use', SVG_NS],
]

/** The built-in non-replaceable elements list. */
export const NON_REPLACEABLE_ELEMENTS: readonly (readonly [name: string, ns: string])[] = [
  ['html', HTML_NS], ['svg', SVG_NS], ['math', MATHML_NS],
]

/**
 * Event handler content attributes, which "remove unsafe" removes. The spec
 * leaves the list to the event handler definitions: these are HTML's (its
 * index of event handler content attributes, plus GlobalEventHandlers members
 * missing from the index), then handlers other specs add to
 * GlobalEventHandlers or that Chromium recognizes as content attributes.
 */
export const EVENT_HANDLER_ATTRIBUTES: readonly string[] = [
  // HTML
  'onabort', 'onafterprint', 'onauxclick', 'onbeforeinput', 'onbeforematch', 'onbeforeprint', 'onbeforetoggle',
  'onbeforeunload', 'onblur', 'oncancel', 'oncanplay', 'oncanplaythrough', 'onchange', 'onclick', 'onclose',
  'oncommand', 'oncontextlost', 'oncontextmenu', 'oncontextrestored', 'oncopy', 'oncuechange', 'oncut',
  'ondblclick', 'ondrag', 'ondragend', 'ondragenter', 'ondragleave', 'ondragover', 'ondragstart', 'ondrop',
  'ondurationchange', 'onemptied', 'onended', 'onerror', 'onfocus', 'onformdata', 'onhashchange', 'oninput',
  'oninvalid', 'onkeydown', 'onkeypress', 'onkeyup', 'onlanguagechange', 'onload', 'onloadeddata',
  'onloadedmetadata', 'onloadstart', 'onmessage', 'onmessageerror', 'onmousedown', 'onmouseenter',
  'onmouseleave', 'onmousemove', 'onmouseout', 'onmouseover', 'onmouseup', 'onoffline', 'ononline',
  'onpagehide', 'onpagereveal', 'onpageshow', 'onpageswap', 'onpaste', 'onpause', 'onplay', 'onplaying',
  'onpopstate', 'onprogress', 'onratechange', 'onrejectionhandled', 'onreset', 'onresize', 'onscroll',
  'onscrollend', 'onsecuritypolicyviolation', 'onseeked', 'onseeking', 'onselect', 'onslotchange',
  'onstalled', 'onstorage', 'onsubmit', 'onsuspend', 'ontimeupdate', 'ontoggle', 'onunhandledrejection',
  'onunload', 'onvolumechange', 'onwaiting', 'onwebkitanimationend', 'onwebkitanimationiteration',
  'onwebkitanimationstart', 'onwebkittransitionend', 'onwheel',
  // Other specs and Chromium (onbegin, onend and onrepeat are SVG animation events)
  'onanimationcancel', 'onanimationend', 'onanimationiteration', 'onanimationstart', 'onbegin', 'onbeforecopy',
  'onbeforecut', 'onbeforepaste', 'onbeforexrselect', 'oncontentvisibilityautostatechange', 'onend', 'onfocusin',
  'onfocusout', 'onfullscreenchange', 'onfullscreenerror', 'ongotpointercapture', 'onlostpointercapture',
  'onmousewheel', 'onpointercancel', 'onpointerdown', 'onpointerenter', 'onpointerleave', 'onpointermove', 'onpointerout',
  'onpointerover', 'onpointerrawupdate', 'onpointerup', 'onrepeat', 'onscrollsnapchange', 'onscrollsnapchanging',
  'onsearch', 'onselectionchange', 'onselectstart', 'ontouchcancel', 'ontouchend', 'ontouchmove',
  'ontouchstart', 'ontransitioncancel', 'ontransitionend', 'ontransitionrun', 'ontransitionstart',
  'onwebkitfullscreenchange', 'onwebkitfullscreenerror',
]

/**
 * Event handler content attributes of other engines (WebKit, Gecko) that
 * the list above doesn't hold. "Remove unsafe" doesn't need them (`sanitize`
 * drops every on* attribute `$safeOnAttributes` doesn't name), but
 * `$safeOnAttributes` rejects them, as it rejects the list above, as it does
 * any name starting with `onwebkit` or `onmoz`.
 */
export const OTHER_ENGINE_EVENT_HANDLERS: readonly string[] = [
  // WebKit
  'ongesturechange', 'ongestureend', 'ongesturestart', 'ontouchforcechange', 'onwebkitbeginfullscreen',
  'onwebkitcurrentplaybacktargetiswirelesschanged', 'onwebkitendfullscreen', 'onwebkitmouseforcechanged',
  'onwebkitmouseforcedown', 'onwebkitmouseforceup', 'onwebkitmouseforcewillbegin',
  'onwebkitplaybacktargetavailabilitychanged', 'onwebkitpresentationmodechanged', 'onwebkitwillrevealbottom',
  'onwebkitwillrevealleft', 'onwebkitwillrevealright', 'onwebkitwillrevealtop',
  // Gecko
  'onmozfullscreenchange', 'onmozfullscreenerror',
]

/**
 * Names starting with "on" that are not event handlers, always kept by the
 * on* rule ("remove unsafe" and `$safeOnAttributes`), as if every
 * `$safeOnAttributes` list held them. No standard attribute is one; `one`
 * is WPT's example of an attribute the spec keeps.
 */
export const NOT_EVENT_HANDLERS: readonly string[] = ['one']
