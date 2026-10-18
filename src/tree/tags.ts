// Per-TagId lookup tables for tree construction. Tag IDs ignore namespace,
// so every table here is about HTML elements unless its name says otherwise.

import { TAG_NAMES, TagId } from '../tokenizer/tag-ids.ts'

export const TAG_COUNT = TAG_NAMES.length

const ids = (names: string): number[] =>
  names
    .trim()
    .split(/\s+/)
    .map((n) => {
      const id = TAG_NAMES.indexOf(n)
      if (id <= 0) throw new Error(`unknown tag ${n}`)
      return id
    })

function bits(flag: number, names: string, into: Uint16Array): void {
  for (const id of ids(names)) into[id]! |= flag
}

/** HTML element categories (bit set by TagId). */
export const SPECIAL = 1
export const FORMATTING = 2
export const IMPLIED_END = 4
export const IMPLIED_END_THOROUGH = 8
export const SCOPE = 16
export const TABLE_SCOPE = 32
/** Start tags that break out of foreign content (plus font with color/face/size). */
export const BREAKOUT = 64
/** tbody, tfoot, thead */
export const TABLE_SECTION = 128
/** table, tbody, tfoot, thead, tr: foster parenting targets. */
export const FOSTER_TARGET = 256

export const TAG_FLAGS = new Uint16Array(TAG_COUNT)
bits(
  SPECIAL,
  `address applet area article aside base basefont bgsound blockquote body br button caption center col
   colgroup dd details dir div dl dt embed fieldset figcaption figure footer form frame frameset h1 h2 h3
   h4 h5 h6 head header hgroup hr html iframe img input keygen li link listing main marquee menu meta nav
   noembed noframes noscript object ol p param plaintext pre script search section select source style
   summary table tbody td template textarea tfoot th thead title tr track ul wbr xmp`,
  TAG_FLAGS,
)
bits(FORMATTING, 'a b big code em font i nobr s small strike strong tt u', TAG_FLAGS)
bits(IMPLIED_END, 'dd dt li optgroup option p rb rp rt rtc', TAG_FLAGS)
bits(
  IMPLIED_END_THOROUGH,
  'caption colgroup dd dt li optgroup option p rb rp rt rtc tbody td tfoot th thead tr',
  TAG_FLAGS,
)
bits(SCOPE, 'applet caption html table td th marquee object select template', TAG_FLAGS)
bits(TABLE_SCOPE, 'html table template', TAG_FLAGS)
bits(
  BREAKOUT,
  `b big blockquote body br center code dd div dl dt em embed h1 h2 h3 h4 h5 h6 head hr i img li listing
   menu meta nobr ol p pre ruby s small span strong strike sub sup table tt u ul var`,
  TAG_FLAGS,
)
bits(TABLE_SECTION, 'tbody tfoot thead', TAG_FLAGS)
bits(FOSTER_TARGET, 'table tbody tfoot thead tr', TAG_FLAGS)

// "in body" start tag groups.
export const B_OTHER = 0
export const B_HTML = 1
export const B_HEAD_RULES = 2
export const B_BODY = 3
export const B_FRAMESET = 4
export const B_BLOCK = 5
export const B_HEADING = 6
export const B_PRE = 7
export const B_FORM = 8
export const B_LI = 9
export const B_DD_DT = 10
export const B_PLAINTEXT = 11
export const B_BUTTON = 12
export const B_A = 13
export const B_FORMATTING = 14
export const B_NOBR = 15
export const B_APPLET = 16
export const B_TABLE = 17
export const B_VOID = 18
export const B_INPUT = 19
export const B_PARAM = 20
export const B_HR = 21
export const B_IMAGE = 22
export const B_TEXTAREA = 23
export const B_XMP = 24
export const B_IFRAME = 25
export const B_NOEMBED = 26
export const B_NOSCRIPT = 27
export const B_SELECT = 28
export const B_OPTION = 29
export const B_OPTGROUP = 30
export const B_RB_RTC = 31
export const B_RP_RT = 32
export const B_MATH = 33
export const B_SVG = 34
export const B_IGNORE = 35

export const BODY_START = new Uint8Array(TAG_COUNT)
function group(table: Uint8Array, g: number, names: string): void {
  for (const id of ids(names)) table[id] = g
}
group(BODY_START, B_HTML, 'html')
group(BODY_START, B_HEAD_RULES, 'base basefont bgsound link meta noframes script style template title')
group(BODY_START, B_BODY, 'body')
group(BODY_START, B_FRAMESET, 'frameset')
group(
  BODY_START,
  B_BLOCK,
  `address article aside blockquote center details dialog dir div dl fieldset figcaption figure footer
   header hgroup main menu nav ol p search section summary ul`,
)
group(BODY_START, B_HEADING, 'h1 h2 h3 h4 h5 h6')
group(BODY_START, B_PRE, 'pre listing')
group(BODY_START, B_FORM, 'form')
group(BODY_START, B_LI, 'li')
group(BODY_START, B_DD_DT, 'dd dt')
group(BODY_START, B_PLAINTEXT, 'plaintext')
group(BODY_START, B_BUTTON, 'button')
group(BODY_START, B_A, 'a')
group(BODY_START, B_FORMATTING, 'b big code em font i s small strike strong tt u')
group(BODY_START, B_NOBR, 'nobr')
group(BODY_START, B_APPLET, 'applet marquee object')
group(BODY_START, B_TABLE, 'table')
group(BODY_START, B_VOID, 'area br embed img keygen wbr')
group(BODY_START, B_INPUT, 'input')
group(BODY_START, B_PARAM, 'param source track')
group(BODY_START, B_HR, 'hr')
group(BODY_START, B_IMAGE, 'image')
group(BODY_START, B_TEXTAREA, 'textarea')
group(BODY_START, B_XMP, 'xmp')
group(BODY_START, B_IFRAME, 'iframe')
group(BODY_START, B_NOEMBED, 'noembed')
group(BODY_START, B_NOSCRIPT, 'noscript')
group(BODY_START, B_SELECT, 'select')
group(BODY_START, B_OPTION, 'option')
group(BODY_START, B_OPTGROUP, 'optgroup')
group(BODY_START, B_RB_RTC, 'rb rtc')
group(BODY_START, B_RP_RT, 'rp rt')
group(BODY_START, B_MATH, 'math')
group(BODY_START, B_SVG, 'svg')
group(BODY_START, B_IGNORE, 'caption col colgroup frame head tbody td tfoot th thead tr')

// "in body" end tag groups.
export const E_OTHER = 0
export const E_TEMPLATE = 1
export const E_BODY = 2
export const E_HTML = 3
export const E_BLOCK = 4
export const E_FORM = 5
export const E_P = 6
export const E_LI = 7
export const E_DD_DT = 8
export const E_HEADING = 9
export const E_FORMATTING = 10
export const E_APPLET = 11
export const E_BR = 12

export const BODY_END = new Uint8Array(TAG_COUNT)
group(BODY_END, E_TEMPLATE, 'template')
group(BODY_END, E_BODY, 'body')
group(BODY_END, E_HTML, 'html')
group(
  BODY_END,
  E_BLOCK,
  `address article aside blockquote button center details dialog dir div dl fieldset figcaption figure
   footer header hgroup listing main menu nav ol pre search section select summary ul`,
)
group(BODY_END, E_FORM, 'form')
group(BODY_END, E_P, 'p')
group(BODY_END, E_LI, 'li')
group(BODY_END, E_DD_DT, 'dd dt')
group(BODY_END, E_HEADING, 'h1 h2 h3 h4 h5 h6')
group(BODY_END, E_FORMATTING, 'a b big code em font i nobr s small strike strong tt u')
group(BODY_END, E_APPLET, 'applet marquee object')
group(BODY_END, E_BR, 'br')

export { TagId }
