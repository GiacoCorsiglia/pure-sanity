// The spec's built-in tables (whatwg/html de953a7, "Sanitization
// constants", and each element's "Sanitization" entry), and SPEC's
// appendix of event handler attributes. Data only.

export const NS_HTML = 'http://www.w3.org/1999/xhtml'
export const NS_SVG = 'http://www.w3.org/2000/svg'
export const NS_MATHML = 'http://www.w3.org/1998/Math/MathML'
export const NS_XLINK = 'http://www.w3.org/1999/xlink'

const words = (s: string): string[] => s.split(/\s+/).filter(Boolean)
/** Lines of "element attribute…". */
const entries = (s: string): [string, string[]][] =>
  s
    .split('\n')
    .map((l) => words(l))
    .filter((w) => w.length > 0)
    .map((w) => [w[0]!, w.slice(1)])

/**
 * The built-in safe default configuration's elements, by namespace: each
 * line an element and the attributes its entry allows (the HTML ones are
 * the elements categorized Default, with the attributes their definitions
 * list).
 */
export const DEFAULT_ELEMENTS: [namespace: string, entries: [string, string[]][]][] = [
  [
    NS_HTML,
    entries(`
  a href hreflang type
  abbr
  address
  article
  aside
  b
  bdi
  bdo
  blockquote cite
  body
  br
  caption
  cite
  code
  col span
  colgroup span
  data value
  dd
  del cite datetime
  dfn
  div
  dl
  dt
  em
  figcaption
  figure
  footer
  h1
  h2
  h3
  h4
  h5
  h6
  head
  header
  hgroup
  hr
  html
  i
  ins cite datetime
  kbd
  li value
  main
  mark
  menu
  nav
  ol reversed start type
  p
  pre
  q
  rp
  rt
  ruby
  s
  samp
  search
  section
  small
  span
  strong
  sub
  sup
  table
  tbody
  td colspan headers rowspan
  tfoot
  th abbr colspan headers rowspan scope
  thead
  time datetime
  title
  tr
  u
  ul
  var
  wbr
`),
  ],
  [
    NS_MATHML,
    entries(`
  a href hreflang type
  math
  merror
  mfrac
  mi
  mmultiscripts
  mn
  mo fence form largeop lspace maxsize minsize movablelimits rspace separator stretchy symmetric
  mover accent
  mpadded depth height lspace voffset width
  mphantom
  mprescripts
  mroot
  mrow
  ms
  mspace depth height width
  msqrt
  mstyle
  msub
  msubsup
  msup
  mtable
  mtd columnspan rowspan
  mtext
  mtr
  munder accentunder
  munderover accent accentunder
  semantics
`),
  ],
  [
    NS_SVG,
    entries(`
  a href hreflang type
  circle cx cy pathLength r
  defs
  desc
  ellipse cx cy pathLength rx ry
  foreignObject height width x y
  g
  line pathLength x1 x2 y1 y2
  marker markerHeight markerUnits markerWidth orient preserveAspectRatio refX refY viewBox
  metadata
  path d pathLength
  polygon pathLength points
  polyline pathLength points
  rect height pathLength rx ry width x y
  svg height preserveAspectRatio viewBox width x y
  text dx dy lengthAdjust rotate textLength x y
  textPath lengthAdjust method path side spacing startOffset textLength
  title
  tspan dx dy lengthAdjust rotate textLength x y
`),
  ],
]

/** The built-in safe default configuration's global attributes (null namespace). */
export const DEFAULT_ATTRIBUTES = words(`
  alignment-baseline baseline-shift clip-path clip-rule color color-interpolation cursor dir direction
  display displaystyle dominant-baseline fill fill-opacity fill-rule font-family font-size font-size-adjust
  font-stretch font-style font-variant font-weight lang letter-spacing marker-end marker-mid marker-start
  mathbackground mathcolor mathsize opacity paint-order pointer-events scriptlevel shape-rendering stop-color
  stop-opacity stroke stroke-dasharray stroke-dashoffset stroke-linecap stroke-linejoin stroke-miterlimit
  stroke-opacity stroke-width text-anchor text-decoration text-overflow text-rendering title transform
  transform-origin unicode-bidi vector-effect visibility white-space word-spacing writing-mode
`)

/**
 * The built-in safe baseline configuration's removeElements: the HTML
 * elements categorized Unsafe, the obsolete frame, and SVG script and use
 * (its removeAttributes list is empty).
 */
export const BASELINE_REMOVE_ELEMENTS: [string, string][] = [
  ...words('base embed frame iframe object script').map((n): [string, string] => [n, NS_HTML]),
  ['script', NS_SVG],
  ['use', NS_SVG],
]

/** The built-in non-replaceable elements list. */
export const NON_REPLACEABLE: [string, string][] = [
  ['html', NS_HTML],
  ['svg', NS_SVG],
  ['math', NS_MATHML],
]

/** Event handler content attributes, which "remove unsafe" removes (SPEC appendix: HTML, other specs and Chromium). */
export const EVENT_HANDLERS = words(`
  onabort onafterprint onauxclick onbeforeinput onbeforematch onbeforeprint onbeforetoggle onbeforeunload
  onblur oncancel oncanplay oncanplaythrough onchange onclick onclose oncommand oncontextlost oncontextmenu
  oncontextrestored oncopy oncuechange oncut ondblclick ondrag ondragend ondragenter ondragleave ondragover
  ondragstart ondrop ondurationchange onemptied onended onerror onfocus onformdata onhashchange oninput
  oninvalid onkeydown onkeypress onkeyup onlanguagechange onload onloadeddata onloadedmetadata onloadstart
  onmessage onmessageerror onmousedown onmouseenter onmouseleave onmousemove onmouseout onmouseover onmouseup
  onoffline ononline onpagehide onpagereveal onpageshow onpageswap onpaste onpause onplay onplaying
  onpopstate onprogress onratechange onrejectionhandled onreset onresize onscroll onscrollend
  onsecuritypolicyviolation onseeked onseeking onselect onslotchange onstalled onstorage onsubmit onsuspend
  ontimeupdate ontoggle onunhandledrejection onunload onvolumechange onwaiting onwebkitanimationend
  onwebkitanimationiteration onwebkitanimationstart onwebkittransitionend onwheel onanimationcancel
  onanimationend onanimationiteration onanimationstart onbegin onbeforecopy onbeforecut onbeforepaste
  onbeforexrselect oncontentvisibilityautostatechange onend onfocusin onfocusout onfullscreenchange
  onfullscreenerror ongotpointercapture onlostpointercapture onmousewheel onpointercancel onpointerdown
  onpointerenter onpointerleave onpointermove onpointerout onpointerover onpointerrawupdate onpointerup
  onrepeat onscrollsnapchange onscrollsnapchanging onsearch onselectionchange onselectstart ontouchcancel
  ontouchend ontouchmove ontouchstart ontransitioncancel ontransitionend ontransitionrun ontransitionstart
  onwebkitfullscreenchange onwebkitfullscreenerror
`)

/** Other engines' handlers, which $safeOnAttributes rejects too (with any onwebkit* or onmoz* name). */
export const OTHER_ENGINE_HANDLERS = words(`
  onwebkit onmoz ongesturechange ongestureend ongesturestart ontouchforcechange onwebkitbeginfullscreen
  onwebkitcurrentplaybacktargetiswirelesschanged onwebkitendfullscreen onwebkitmouseforcechanged
  onwebkitmouseforcedown onwebkitmouseforceup onwebkitmouseforcewillbegin
  onwebkitplaybacktargetavailabilitychanged onwebkitpresentationmodechanged onwebkitwillrevealbottom
  onwebkitwillrevealleft onwebkitwillrevealright onwebkitwillrevealtop onmozfullscreenchange
  onmozfullscreenerror
`)

/** Names starting with "on" that are not event handlers. */
export const NON_HANDLERS = ['one']
