// Tag ids and the per-id categories tree construction asks about. Ids are
// indexes into ../names/tags.ts; a name interned during a parse has an id
// past the known ones and no category.

import { TAG_NAMES } from '../names/tags.ts'

export const KNOWN_TAGS = TAG_NAMES.length

function id(name: string): number {
  const i = TAG_NAMES.indexOf(name)
  if (i < 0) throw new Error(`unknown tag ${name}`)
  return i
}

/** Ids of the names tree construction mentions, by upper-case name ("-" as "_"). */
export const T = Object.fromEntries(TAG_NAMES.map((n, i) => [n.toUpperCase().replace(/-/g, '_'), i])) as Record<string, number>

export const A = T.A!,
  ADDRESS = T.ADDRESS!,
  ANNOTATION_XML = T.ANNOTATION_XML!,
  APPLET = T.APPLET!,
  AREA = T.AREA!
export const B = T.B!,
  BASE = T.BASE!,
  BODY = T.BODY!,
  BR = T.BR!,
  BUTTON = T.BUTTON!,
  CAPTION = T.CAPTION!,
  COL = T.COL!
export const COLGROUP = T.COLGROUP!,
  DATALIST = T.DATALIST!,
  DD = T.DD!,
  DESC = T.DESC!,
  DIV = T.DIV!,
  DT = T.DT!
export const FONT = T.FONT!,
  FOREIGNOBJECT = T.FOREIGNOBJECT!,
  FORM = T.FORM!,
  FRAMESET = T.FRAMESET!,
  H1 = T.H1!,
  H6 = T.H6!
export const HEAD = T.HEAD!,
  HR = T.HR!,
  HTML = T.HTML!,
  IFRAME = T.IFRAME!,
  IMAGE = T.IMAGE!,
  IMG = T.IMG!,
  INPUT = T.INPUT!
export const LI = T.LI!,
  MALIGNMARK = T.MALIGNMARK!,
  MATH = T.MATH!,
  MGLYPH = T.MGLYPH!,
  MI = T.MI!,
  MN = T.MN!,
  MO = T.MO!
export const MS = T.MS!,
  MTEXT = T.MTEXT!,
  NOBR = T.NOBR!,
  NOEMBED = T.NOEMBED!,
  NOFRAMES = T.NOFRAMES!,
  NOSCRIPT = T.NOSCRIPT!
export const OBJECT = T.OBJECT!,
  OPTGROUP = T.OPTGROUP!,
  OPTION = T.OPTION!,
  P = T.P!,
  PLAINTEXT = T.PLAINTEXT!,
  PRE = T.PRE!
export const RB = T.RB!,
  RP = T.RP!,
  RT = T.RT!,
  RTC = T.RTC!,
  RUBY = T.RUBY!,
  SCRIPT = T.SCRIPT!,
  SELECT = T.SELECT!
export const SELECTEDCONTENT = T.SELECTEDCONTENT!,
  STYLE = T.STYLE!,
  SVG = T.SVG!,
  TABLE = T.TABLE!,
  TBODY = T.TBODY!
export const TD = T.TD!,
  TEMPLATE = T.TEMPLATE!,
  TEXTAREA = T.TEXTAREA!,
  TFOOT = T.TFOOT!,
  TH = T.TH!,
  THEAD = T.THEAD!
export const TITLE = T.TITLE!,
  TR = T.TR!,
  XMP = T.XMP!,
  LISTING = T.LISTING!,
  MENU = T.MENU!,
  KEYGEN = T.KEYGEN!
export const FRAME = T.FRAME!,
  HGROUP = T.HGROUP!,
  MARQUEE = T.MARQUEE!,
  META = T.META!,
  LINK = T.LINK!,
  BASEFONT = T.BASEFONT!
export const BGSOUND = T.BGSOUND!,
  PARAM = T.PARAM!,
  SOURCE = T.SOURCE!,
  TRACK = T.TRACK!,
  EMBED = T.EMBED!,
  WBR = T.WBR!
export const SPAN = T.SPAN!,
  I = T.I!,
  OL = T.OL!,
  UL = T.UL!

for (let h = H1; h <= H6; h++) if (!/^h[1-6]$/.test(TAG_NAMES[h]!)) throw new Error('h1–h6 must be contiguous')

const ids = (names: string): number[] => names.trim().split(/\s+/).map(id)

function mark(table: Uint16Array | Uint8Array, value: number, names: string, or = true): void {
  for (const i of ids(names)) table[i] = or ? table[i]! | value : value
}

// ---- HTML element categories (bits) ----

export const SPECIAL = 1
export const FORMATTING = 2
export const IMPLIED_END = 4
export const IMPLIED_END_THOROUGH = 8
/** A default scope boundary (HTML ones; foreign ones are by namespace). */
export const SCOPE = 16
export const TABLE_SCOPE = 32
/** Start tags that break out of foreign content (font only with color, face or size). */
export const BREAKOUT = 64
/** table, tbody, tfoot, thead, tr: where text and elements are foster parented. */
export const FOSTER_TARGET = 128
/** The elements "reset the insertion mode appropriately" stops at. */
export const RESET = 256
/** Special elements other than address, div and p: the li and dd/dt loops' stop set. */
export const LI_STOP = 512
export const HEADING = 1024

export const CATEGORY = new Uint16Array(KNOWN_TAGS)
mark(
  CATEGORY,
  SPECIAL,
  `address applet area article aside base basefont bgsound blockquote body br button caption center col
   colgroup dd details dir div dl dt embed fieldset figcaption figure footer form frame frameset h1 h2 h3
   h4 h5 h6 head header hgroup hr html iframe img input keygen li link listing main marquee menu meta nav
   noembed noframes noscript object ol p param plaintext pre script search section select source style
   summary table tbody td template textarea tfoot th thead title tr track ul wbr xmp`,
)
mark(CATEGORY, FORMATTING, 'a b big code em font i nobr s small strike strong tt u')
mark(CATEGORY, IMPLIED_END, 'dd dt li optgroup option p rb rp rt rtc')
mark(CATEGORY, IMPLIED_END_THOROUGH, 'caption colgroup dd dt li optgroup option p rb rp rt rtc tbody td tfoot th thead tr')
mark(CATEGORY, SCOPE, 'applet caption html table td th marquee object select template')
mark(CATEGORY, TABLE_SCOPE, 'html table template')
mark(
  CATEGORY,
  BREAKOUT,
  `b big blockquote body br center code dd div dl dt em embed h1 h2 h3 h4 h5 h6 head hr i img li listing
   menu meta nobr ol p pre ruby s small span strong strike sub sup table tt u ul var`,
)
mark(CATEGORY, FOSTER_TARGET, 'table tbody tfoot thead tr')
mark(CATEGORY, RESET, 'td th tr tbody thead tfoot caption colgroup table template head body frameset html')
mark(CATEGORY, HEADING, 'h1 h2 h3 h4 h5 h6')
for (let i = 0; i < KNOWN_TAGS; i++) if (CATEGORY[i]! & SPECIAL) CATEGORY[i]! |= LI_STOP
for (const i of ids('address div p')) CATEGORY[i]! &= ~LI_STOP

/** The category bits of an HTML element's id (0 for an interned one). */
export const category = (i: number): number => (i < KNOWN_TAGS ? CATEGORY[i]! : 0)

// ---- "in body" start tag groups ----

export const B_OTHER = 0,
  B_HTML = 1,
  B_HEAD_RULES = 2,
  B_BODY = 3,
  B_FRAMESET = 4,
  B_BLOCK = 5,
  B_HEADING = 6
export const B_PRE = 7,
  B_FORM = 8,
  B_LI = 9,
  B_DD_DT = 10,
  B_PLAINTEXT = 11,
  B_BUTTON = 12,
  B_A = 13
export const B_FORMATTING = 14,
  B_NOBR = 15,
  B_APPLET = 16,
  B_TABLE = 17,
  B_VOID = 18,
  B_INPUT = 19,
  B_PARAM = 20
export const B_HR = 21,
  B_IMAGE = 22,
  B_TEXTAREA = 23,
  B_XMP = 24,
  B_IFRAME = 25,
  B_NOEMBED = 26,
  B_NOSCRIPT = 27
export const B_SELECT = 28,
  B_OPTION = 29,
  B_OPTGROUP = 30,
  B_RB_RTC = 31,
  B_RP_RT = 32,
  B_MATH = 33,
  B_SVG = 34
export const B_IGNORE = 35

export const BODY_START = new Uint8Array(KNOWN_TAGS)
mark(BODY_START, B_HTML, 'html', false)
mark(BODY_START, B_HEAD_RULES, 'base basefont bgsound link meta noframes script style template title', false)
mark(BODY_START, B_BODY, 'body', false)
mark(BODY_START, B_FRAMESET, 'frameset', false)
mark(
  BODY_START,
  B_BLOCK,
  `address article aside blockquote center details dialog dir div dl fieldset figcaption figure footer
   header hgroup main menu nav ol p search section summary ul`,
  false,
)
mark(BODY_START, B_HEADING, 'h1 h2 h3 h4 h5 h6', false)
mark(BODY_START, B_PRE, 'pre listing', false)
mark(BODY_START, B_FORM, 'form', false)
mark(BODY_START, B_LI, 'li', false)
mark(BODY_START, B_DD_DT, 'dd dt', false)
mark(BODY_START, B_PLAINTEXT, 'plaintext', false)
mark(BODY_START, B_BUTTON, 'button', false)
mark(BODY_START, B_A, 'a', false)
mark(BODY_START, B_FORMATTING, 'b big code em font i s small strike strong tt u', false)
mark(BODY_START, B_NOBR, 'nobr', false)
mark(BODY_START, B_APPLET, 'applet marquee object', false)
mark(BODY_START, B_TABLE, 'table', false)
mark(BODY_START, B_VOID, 'area br embed img keygen wbr', false)
mark(BODY_START, B_INPUT, 'input', false)
mark(BODY_START, B_PARAM, 'param source track', false)
mark(BODY_START, B_HR, 'hr', false)
mark(BODY_START, B_IMAGE, 'image', false)
mark(BODY_START, B_TEXTAREA, 'textarea', false)
mark(BODY_START, B_XMP, 'xmp', false)
mark(BODY_START, B_IFRAME, 'iframe', false)
mark(BODY_START, B_NOEMBED, 'noembed', false)
mark(BODY_START, B_NOSCRIPT, 'noscript', false)
mark(BODY_START, B_SELECT, 'select', false)
mark(BODY_START, B_OPTION, 'option', false)
mark(BODY_START, B_OPTGROUP, 'optgroup', false)
mark(BODY_START, B_RB_RTC, 'rb rtc', false)
mark(BODY_START, B_RP_RT, 'rp rt', false)
mark(BODY_START, B_MATH, 'math', false)
mark(BODY_START, B_SVG, 'svg', false)
mark(BODY_START, B_IGNORE, 'caption col colgroup frame head tbody td tfoot th thead tr', false)

// ---- "in body" end tag groups ----

export const E_OTHER = 0,
  E_TEMPLATE = 1,
  E_BODY = 2,
  E_HTML = 3,
  E_BLOCK = 4,
  E_FORM = 5,
  E_P = 6,
  E_LI = 7
export const E_DD_DT = 8,
  E_HEADING = 9,
  E_FORMATTING = 10,
  E_APPLET = 11,
  E_BR = 12

export const BODY_END = new Uint8Array(KNOWN_TAGS)
mark(BODY_END, E_TEMPLATE, 'template', false)
mark(BODY_END, E_BODY, 'body', false)
mark(BODY_END, E_HTML, 'html', false)
mark(
  BODY_END,
  E_BLOCK,
  `address article aside blockquote button center details dialog dir div dl fieldset figcaption figure
   footer header hgroup listing main menu nav ol pre search section select summary ul`,
  false,
)
mark(BODY_END, E_FORM, 'form', false)
mark(BODY_END, E_P, 'p', false)
mark(BODY_END, E_LI, 'li', false)
mark(BODY_END, E_DD_DT, 'dd dt', false)
mark(BODY_END, E_HEADING, 'h1 h2 h3 h4 h5 h6', false)
mark(BODY_END, E_FORMATTING, 'a b big code em font i nobr s small strike strong tt u', false)
mark(BODY_END, E_APPLET, 'applet marquee object', false)
mark(BODY_END, E_BR, 'br', false)
