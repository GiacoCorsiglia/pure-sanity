// The known element names (docs/DESIGN.md, "Name ids"): every HTML element
// in the spec's element index, current and obsolete, every name tree
// construction mentions, and the MathML and SVG elements, ASCII-lowercased
// (an SVG element's camelCase name is its adjusted name, chosen by the tree
// builder). A name's id is its index here; related names are contiguous.

export const TAG_NAMES: readonly string[] = `
  a abbr acronym address applet area article aside audio b base basefont bdi
  bdo bgsound big blink blockquote body br button canvas caption center cite
  code col colgroup data datalist dd del details dfn dialog dir div dl dt em
  embed fieldset figcaption figure font footer form frame frameset
  h1 h2 h3 h4 h5 h6 head header hgroup hr html i iframe image img input ins
  isindex kbd keygen label legend li link listing main map mark marquee menu
  menuitem meta meter multicol nav nextid nobr noembed noframes noscript
  object ol optgroup option output p param picture plaintext pre progress q
  rb rp rt rtc ruby s samp script search section select selectedcontent slot
  small source spacer span strike strong style sub summary sup table tbody td
  template textarea tfoot th thead time title tr track tt u ul var video wbr
  xmp
  math maction annotation annotation-xml maligngroup malignmark menclose
  merror mfenced mfrac mglyph mi mlabeledtr mmultiscripts mn mo mover mpadded
  mphantom mprescripts mroot mrow ms mspace msqrt mstyle msub msubsup msup
  mtable mtd mtext mtr munder munderover none semantics
  svg altglyph altglyphdef altglyphitem animate animatecolor animatemotion
  animatetransform circle clippath cursor defs desc ellipse feblend
  fecolormatrix fecomponenttransfer fecomposite feconvolvematrix
  fediffuselighting fedisplacementmap fedistantlight fedropshadow feflood
  fefunca fefuncb fefuncg fefuncr fegaussianblur feimage femerge femergenode
  femorphology feoffset fepointlight fespecularlighting fespotlight fetile
  feturbulence filter font-face font-face-format font-face-name font-face-src
  font-face-uri foreignobject g glyph glyphref hkern line lineargradient
  marker mask metadata missing-glyph mpath path pattern polygon polyline
  radialgradient rect set solidcolor stop switch symbol text textpath tref
  tspan use view vkern
`
  .trim()
  .split(/\s+/)
  .filter((n, i, all) => all.indexOf(n) === i)
