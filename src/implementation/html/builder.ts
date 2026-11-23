// HTML tree construction (§13.2.6) and the fragment parsing algorithm
// (§13.4), over the pull tokenizer, into the arena (./tree.ts). One
// TreeBuilder is reused across parses.
//
// The stack of open elements and the list of active formatting elements are
// arrays with chains (docs/DESIGN.md, "The stack of open elements and the
// formatting list"), so the spec's walks (scope checks, "any other end
// tag", the li and dd/dt loops, resetting the insertion mode, foreign
// content's end tag loop, Noah's Ark) are comparisons of chain tops.
//
// Spec notes:
// - No script runs: no script execution, document.write or custom
//   elements; declarative shadow roots are not allowed.
// - Character tokens arrive as runs. Rules that treat whitespace and other
//   characters differently split a run at its whitespace prefix and
//   reprocess the rest.
// - Customizable <select>: cloning the selected option into
//   <selectedcontent> happens at once, not in a microtask (docs/SPEC.md).
// - With a ParserSanitizer this is the spec's parser with a parser sanitizer
//   configuration (docs/FINDINGS.md §1): removed and replaced elements are
//   created and pushed but never inserted, insertions into a replaced one
//   go where it would have been (the insertion target redirection map), and
//   the adoption agency takes its extra steps. Without one, none of that
//   code runs.

import { decodeText, refLength, refUnit, TextCursor } from './canon.ts'
import { ATTR_STRIDE as TOK_STRIDE, CDATA_SECTION, CHARS, COMMENT, DOCTYPE, END_TAG, EOF, PI, PLAINTEXT, RAW_VALUE, RAWTEXT, RCDATA, REFS_VALUE, SCRIPT_DATA, START_TAG, Tokenizer } from './tokenizer.ts'
import { keyedHash, keyedHashRaw, keyedStart, keyedStep, mix } from '../names/table.ts'
import { PosMap } from './posmap.ts'
import { pseudoAttribute } from './pseudo-attrs.ts'
import * as G from './tags.ts'
import {
  A_ADJ_SHIFT, A_RAW, A_REFS, A_REMOVED, A_STR, ADJ_FOREIGN_FIRST, ADJ_SVG_FIRST, ADJUSTED_ATTRS, ATTR_STRIDE, COMMENT as K_COMMENT, DOCTYPE as K_DOCTYPE,
  DOCUMENT, ELEMENT, F_CLONED, F_GONE, F_HTML_IP, F_RAW, F_SAN_REMOVE, F_SAN_REPLACE, F_SC_DISABLED, F_SELECTED, F_STR, FRAGMENT, NODE_STRIDE, NS_HTML,
  NS_MATH, NS_SVG, PI as K_PI, TEXT, Tree,
} from './tree.ts'

void CDATA_SECTION

/** The list of active formatting elements is indexed by Noah's Ark class from this length, and scanned again at AF_SCAN or below. */
const AF_INDEX = 24
const AF_SCAN = 12

// ---- Insertion modes ----

const INITIAL = 0, BEFORE_HTML = 1, BEFORE_HEAD = 2, IN_HEAD = 3, IN_HEAD_NOSCRIPT = 4, AFTER_HEAD = 5, IN_BODY = 6
const TEXT_MODE = 7, IN_TABLE = 8, IN_TABLE_TEXT = 9, IN_CAPTION = 10, IN_COLUMN_GROUP = 11, IN_TABLE_BODY = 12
const IN_ROW = 13, IN_CELL = 14, IN_TEMPLATE = 15, AFTER_BODY = 16, IN_FRAMESET = 17, AFTER_FRAMESET = 18
const AFTER_AFTER_BODY = 19, AFTER_AFTER_FRAMESET = 20

// ---- Stack chains (bit i: the element is on chain i) ----

const C_SPECIAL = 0
const C_SCOPE = 1
const C_LIST = 2
const C_BUTTON = 3
const C_TABLE = 4
const C_LI_STOP = 5
const C_HEADING = 6
const C_RESET = 7
const C_HTML = 8
const CHAINS = 9

/** The chains an HTML element with known name `id` is on. */
function htmlChainMask(id: number): number {
  const c = G.category(id)
  let m = 1 << C_HTML
  if (c & G.SPECIAL) m |= 1 << C_SPECIAL
  if (c & G.SCOPE) m |= 1 << C_SCOPE
  if (id === G.OL || id === G.UL) m |= 1 << C_LIST
  if (id === G.BUTTON) m |= 1 << C_BUTTON
  if (c & G.TABLE_SCOPE) m |= 1 << C_TABLE
  if (c & G.LI_STOP) m |= 1 << C_LI_STOP
  if (c & G.HEADING) m |= 1 << C_HEADING
  if (c & G.RESET) m |= 1 << C_RESET
  return m
}
const HTML_CHAINS = new Uint16Array(G.KNOWN_TAGS)
for (let id = 0; id < G.KNOWN_TAGS; id++) HTML_CHAINS[id] = htmlChainMask(id)

/** The chains an element with namespace `ns` and name `id` is on. */
function chainMask(ns: number, id: number): number {
  if (ns === NS_HTML) return id < G.KNOWN_TAGS ? HTML_CHAINS[id]! : htmlChainMask(id)
  return foreignChainMask(ns, id)
}

function foreignChainMask(ns: number, id: number): number {
  const boundary =
    ns === NS_MATH
      ? id === G.MI || id === G.MO || id === G.MN || id === G.MS || id === G.MTEXT || id === G.ANNOTATION_XML
      : id === G.FOREIGNOBJECT || id === G.DESC || id === G.TITLE
  return boundary ? (1 << C_SPECIAL) | (1 << C_SCOPE) | (1 << C_LI_STOP) : 0
}
/** A stack deeper than this indexes its positions (PosMap); one back at ST_UNINDEX or shallower is scanned again. */
const ST_INDEX = 32
const ST_UNINDEX = 8

// foreign() results.
const DONE = 0
const AS_HTML = 1

/** What a parser sanitizer does with an element. */
export const KEEP = 0
export const REMOVE = 1
export const REPLACE = 2

/**
 * A parser sanitizer configuration, as tree construction asks it
 * (docs/DESIGN.md, "The compiled-config interface", which implements this).
 */
export interface ParserSanitizer {
  /** KEEP, REMOVE or REPLACE for element `n` (its namespace, name and attributes are set). */
  element(t: Tree, n: number): number
  /** Whether element `n` keeps its attribute record `i`. */
  attribute(t: Tree, n: number, i: number): boolean
  readonly comments: boolean
  processingInstruction(target: string, data: string): boolean
  /** After filtering, for a kept element: changes to its attributes (the extensions' attributes to set). */
  finish?(t: Tree, n: number): void
}

export interface ParseOptions {
  scripting: boolean
  sanitizer?: ParserSanitizer | null
  /** No node budget (the parser interface has none). */
  unbounded?: boolean
}

const isWs = (c: number): boolean => c === 0x20 || c === 0x0a || c === 0x09 || c === 0x0c || c === 0x0d

const QUIRKS_PUBLIC_PREFIXES = [
  '+//silmaril//dtd html pro v0r11 19970101//', '-//as//dtd html 3.0 aswedit + extensions//',
  '-//advasoft ltd//dtd html 3.0 aswedit + extensions//', '-//ietf//dtd html 2.0 level 1//',
  '-//ietf//dtd html 2.0 level 2//', '-//ietf//dtd html 2.0 strict level 1//', '-//ietf//dtd html 2.0 strict level 2//',
  '-//ietf//dtd html 2.0 strict//', '-//ietf//dtd html 2.0//', '-//ietf//dtd html 2.1e//', '-//ietf//dtd html 3.0//',
  '-//ietf//dtd html 3.2 final//', '-//ietf//dtd html 3.2//', '-//ietf//dtd html 3//', '-//ietf//dtd html level 0//',
  '-//ietf//dtd html level 1//', '-//ietf//dtd html level 2//', '-//ietf//dtd html level 3//',
  '-//ietf//dtd html strict level 0//', '-//ietf//dtd html strict level 1//', '-//ietf//dtd html strict level 2//',
  '-//ietf//dtd html strict level 3//', '-//ietf//dtd html strict//', '-//ietf//dtd html//',
  '-//metrius//dtd metrius presentational//', '-//microsoft//dtd internet explorer 2.0 html strict//',
  '-//microsoft//dtd internet explorer 2.0 html//', '-//microsoft//dtd internet explorer 2.0 tables//',
  '-//microsoft//dtd internet explorer 3.0 html strict//', '-//microsoft//dtd internet explorer 3.0 html//',
  '-//microsoft//dtd internet explorer 3.0 tables//', '-//netscape comm. corp.//dtd html//',
  '-//netscape comm. corp.//dtd strict html//', "-//o'reilly and associates//dtd html 2.0//",
  "-//o'reilly and associates//dtd html extended 1.0//", "-//o'reilly and associates//dtd html extended relaxed 1.0//",
  '-//sq//dtd html 2.0 hotmetal + extensions//',
  '-//softquad software//dtd hotmetal pro 6.0::19990601::extensions to html 4.0//',
  '-//softquad//dtd hotmetal pro 4.0::19971010::extensions to html 4.0//', '-//spyglass//dtd html 2.0 extended//',
  '-//sun microsystems corp.//dtd hotjava html//', '-//sun microsystems corp.//dtd hotjava strict html//',
  '-//w3c//dtd html 3 1995-03-24//', '-//w3c//dtd html 3.2 draft//', '-//w3c//dtd html 3.2 final//',
  '-//w3c//dtd html 3.2//', '-//w3c//dtd html 3.2s draft//', '-//w3c//dtd html 4.0 frameset//',
  '-//w3c//dtd html 4.0 transitional//', '-//w3c//dtd html experimental 19960712//',
  '-//w3c//dtd html experimental 970421//', '-//w3c//dtd w3 html//', '-//w3o//dtd w3 html 3.0//',
  '-//webtechs//dtd mozilla html 2.0//', '-//webtechs//dtd mozilla html//',
]

/** Foreign attribute adjustments by token name: ADJUSTED_ATTRS index + 1. */
const ADJ_BY_NAME = new Map(ADJUSTED_ATTRS.map((a, i) => [a[0], i + 1]))

// ancestry() bits.
/** Nothing follows on the path up to the nearest select (exclusive). */
const A_LAST = 1
/** The root is the document. */
const A_CONNECTED = 2
/** An option or selectedcontent on the path. */
const A_OPTION_OR_SC = 4
/** An option or selectedcontent on the path below the nearest select. */
const A_OPTION_OR_SC_NEAR = 8
/** The number of selects on the path (at most 2), shifted. */
const A_SELECTS_SHIFT = 4
/** A memo entry with nothing in it. */
const A_UNKNOWN = 0xff

/** Per-select state for the selectedness setting algorithm (docs/DESIGN.md, D5). */
interface SelectState {
  /** tree.moves when the state was last computed: any later move invalidates it. */
  moves: number
  /** The selected option (the last one in tree order), or 0. */
  selected: number
  multiple: boolean
  displaySize: number
  /** selectedcontent elements inserted under it (0: no update has anything to do). */
  selectedcontents: number
  /** Its enabled selectedcontent descendants in tree order, when computed at scMoves (null: not yet). */
  scList: number[] | null
  scMoves: number
}

export class TreeBuilder {
  readonly tok = new Tokenizer()
  readonly tree: Tree

  /** `keepNodes`: the node slots its tree keeps between parses (Tree). */
  constructor(keepNodes?: number) {
    this.tree = new Tree(this.tok.tagNames, this.tok.attrNames, keepNodes)
  }

  // The stack of open elements.
  private stNode = new Int32Array(64)
  private stMask = new Uint16Array(64)
  private stKey = new Int32Array(64)
  private stKeyBelow = new Int32Array(64)
  private stChainBelow = new Int32Array(64 * CHAINS)
  private stLen = 0
  private chainTop = new Int32Array(CHAINS)
  /** The topmost stack position per element key (-1: none). */
  private keyTop = new Int32Array(1024).fill(-1)
  /**
   * Stack position + 1 per node (0: not on the stack), only while `stIndexed`:
   * a stack of at most ST_INDEX entries is scanned instead (docs/DESIGN.md, "The stack of open elements").
   */
  private readonly stPos = new PosMap()
  private stIndexed = false

  // The list of active formatting elements (node 0: a marker).
  private afNode = new Int32Array(32)
  private afKey = new Int32Array(32)
  private afKeyBelow = new Int32Array(32)
  private afClass = new Int32Array(32)
  private afClassBelow = new Int32Array(32)
  private afMarkerBelow = new Int32Array(32)
  private afLen = 0
  private afKeyTop = new Int32Array(1024).fill(-1)
  /**
   * Noah's Ark classes hashed (seeded) into buckets: the topmost list position per bucket (-1: none).
   * Only while `afIndexed`: a short list is scanned instead, and its classes are not computed.
   */
  private afBucket = new Int32Array(64).fill(-1)
  private afIndexed = false
  private lastMarker = -1
  /** List position + 1 per node (0: not in the list). */
  private readonly afPos = new PosMap()

  private tmodes: number[] = []
  /** Pending table character runs, as strings. */
  /** "In table text": the pending runs, as (string, start, end, from the input, a canonical reference). */
  private pendSrc: string[] = []
  private pendS: number[] = []
  private pendE: number[] = []
  private pendFlags: number[] = []
  private pendCount = 0
  /** The most pending runs since the last release (the entries release() clears). */
  private pendMax = 0
  private pendNonWs = false

  private mode = INITIAL
  private origMode = INITIAL
  private headEl = 0
  private formEl = 0
  private context = 0
  private htmlEl = 0
  private fragment = false
  private framesetOk = true
  private foster = false
  private scripting = true
  private skipLF = false
  private stopped = false
  private quirks = 0

  private san: ParserSanitizer | null = null
  /** The insertion target redirection map: replaced element → [parent, reference child]. */
  private redirect = new Map<number, [number, number]>()
  /** Content patching: template → [insertion target, start marker, end marker (0: none)]. */
  private patches = new Map<number, [number, number, number]>()
  /** Marker and start processing instructions inserted, by name. */
  private markerCount = new Map<string, number>()
  /**
   * Where the last search for a name's markers under a scope stopped: scope →
   * name → [the last node it looked at, the name's markerCount then, tree.moves then].
   */
  private markerScan = new Map<number, Map<string, [number, number, number]>>()
  private selects = new Map<number, SelectState>()
  private optionSelect = new Map<number, number>()
  /**
   * Ancestry facts for the <select> steps, memoized per stack position
   * (ancestry()): entries [0, ancValid) are current. Any change to the stack
   * at a position, a move of an open element, or an append after one, drops
   * the entries from that position up.
   */
  private ancValid = 0
  private ancR0 = new Int32Array(64)
  private ancR1 = new Int32Array(64)
  private ancSel = new Int32Array(64)
  private ancBits = new Uint8Array(64)
  private ancPath: number[] = []
  // ancestry()'s results.
  private qR0 = 0
  private qSel = 0
  private qBits = 0
  /** Selectedcontent → the clone roots its last update appended (in order). */
  private scClones = new Map<number, number[]>()
  private cloneSawOption = false
  /** html and body attribute merging (D4): the element's attribute ids, and its record capacity. */
  private mergeSets = new Map<number, Set<number>>()
  private mergeCap = new Map<number, number>()

  // The appropriate place for inserting a node, from place().
  private insParent = 0
  private insRef = 0

  // The character run being processed: src[cs, ce), where src is the input or a decoded string.
  private src = ''
  private cs = 0
  private ce = 0
  private srcIsInput = true
  /** The run is the decoding of input[rawS, rawE) as raw text (./canon.ts): a character reference, or a run with a CR. */
  private rawRef = false
  private rawS = 0
  private rawE = 0

  // ---- Entry points ----

  parseDocument(html: string, opts: ParseOptions): Tree {
    this.begin(html, opts)
    const t = this.tree
    t.root = t.alloc(DOCUMENT, 0, 0)
    this.run()
    t.setData(t.root, this.quirks, 0)
    return t
  }

  /**
   * Parses `html` as the children of a context element: `ns` and the
   * element's lowercased local name.
   */
  parseFragment(html: string, ns: number, name: string, opts: ParseOptions): Tree {
    this.begin(html, opts)
    const t = this.tree
    const tok = this.tok
    this.fragment = true
    t.root = t.alloc(FRAGMENT, 0, 0)
    const id = tok.tagNames.idOfString(name)
    const ctx = t.alloc(ELEMENT, ns, id)
    if (ns === NS_HTML && id === G.TEMPLATE) t.alloc(FRAGMENT, 0, 0)
    this.context = ctx
    if (ns === NS_HTML) {
      if (id === G.TITLE || id === G.TEXTAREA) tok.state = RCDATA
      else if (id === G.STYLE || id === G.XMP || id === G.IFRAME || id === G.NOEMBED || id === G.NOFRAMES) tok.state = RAWTEXT
      else if (id === G.SCRIPT) tok.state = SCRIPT_DATA
      else if (id === G.NOSCRIPT && this.scripting) tok.state = RAWTEXT
      else if (id === G.PLAINTEXT) tok.state = PLAINTEXT
    }
    const root = t.alloc(ELEMENT, NS_HTML, G.HTML)
    this.htmlEl = root
    this.push(root)
    if (ns === NS_HTML && id === G.TEMPLATE) this.tmodes.push(IN_TEMPLATE)
    this.resetInsertionMode()
    if (ns === NS_HTML && id === G.FORM) this.formEl = ctx
    this.run()
    return t
  }

  /** Drops the last input and tree, shrinking what grew. */
  release(): void {
    this.san = null
    if (this.pendSrc.length > 4096) this.pendSrc.length = 0
    else if (this.pendMax > 0) this.pendSrc.fill('', 0, this.pendMax)
    this.pendMax = 0
    this.tree.release()
    this.tok.reset('')
    if (this.stNode.length > 4096) this.allocStack(64)
    if (this.afNode.length > 4096) this.allocList(32)
    if (this.afBucket.length > 4096) this.afBucket = new Int32Array(64).fill(-1)
    if (this.keyTop.length > 1 << 16) this.keyTop = new Int32Array(1024).fill(-1)
    if (this.afKeyTop.length > 1 << 16) this.afKeyTop = new Int32Array(1024).fill(-1)
    this.stPos.clear()
    this.stIndexed = false
    this.afPos.clear()
    if (this.scratch0.length > 4096) this.scratch0 = new Int32Array(64)
    if (this.scratch1.length > 4096) this.scratch1 = new Int32Array(64)
    this.clearMaps()
  }

  private clearMaps(): void {
    if (this.redirect.size) this.redirect.clear()
    if (this.patches.size) this.patches.clear()
    if (this.markerCount.size) this.markerCount.clear()
    if (this.markerScan.size) this.markerScan.clear()
    if (this.selects.size) this.selects.clear()
    if (this.optionSelect.size) this.optionSelect.clear()
    if (this.scClones.size) this.scClones.clear()
    this.ancValid = 0
    if (this.mergeSets.size) this.mergeSets.clear()
    if (this.mergeCap.size) this.mergeCap.clear()
  }

  private allocStack(n: number): void {
    this.stNode = new Int32Array(n)
    this.stMask = new Uint16Array(n)
    this.stKey = new Int32Array(n)
    this.stKeyBelow = new Int32Array(n)
    this.stChainBelow = new Int32Array(n * CHAINS)
  }

  private allocList(n: number): void {
    this.afNode = new Int32Array(n)
    this.afKey = new Int32Array(n)
    this.afKeyBelow = new Int32Array(n)
    this.afClass = new Int32Array(n)
    this.afClassBelow = new Int32Array(n)
    this.afMarkerBelow = new Int32Array(n)
  }

  private begin(html: string, opts: ParseOptions): void {
    const tok = this.tok
    tok.reset(html)
    this.tree.reset(tok.input, opts.unbounded ? Infinity : html.length)
    this.scripting = opts.scripting
    this.san = opts.sanitizer ?? null
    // Stack and list entries of the last parse: clear their per-key tops.
    for (let i = 0; i < this.stLen; i++) {
      this.keyTop[this.stKey[i]!] = -1
      if (this.stIndexed) this.stPos.delete(this.stNode[i]!)
    }
    this.stIndexed = false
    for (let i = 0; i < this.afLen; i++) {
      const n = this.afNode[i]!
      if (n === 0) continue
      this.afKeyTop[this.afKey[i]!] = -1
      this.afPos.delete(n)
    }
    // The buckets are cleared when an index is next built.
    this.afIndexed = false
    this.stLen = 0
    this.afLen = 0
    this.chainTop.fill(-1)
    this.lastMarker = -1
    if (this.tmodes.length !== 0) this.tmodes.length = 0
    this.pendCount = 0
    this.mode = INITIAL
    this.origMode = INITIAL
    this.headEl = 0
    this.formEl = 0
    this.context = 0
    this.htmlEl = 0
    this.fragment = false
    this.framesetOk = true
    this.foster = false
    this.skipLF = false
    this.stopped = false
    this.quirks = 0
    this.clearMaps()
  }

  private run(): void {
    const tok = this.tok
    while (!this.stopped) {
      // cdataAllowed must be current before the next() that could reach "<![CDATA[".
      const html = this.stLen === 0 || this.tree.ns(this.adjustedCurrent()) === NS_HTML
      tok.cdataAllowed = !html
      const k = tok.next()
      this.processToken(k, html)
      if (k === EOF) break
    }
    if (!this.stopped) this.stop()
  }

  /** Stop parsing: pop everything off the stack of open elements. */
  private stop(): void {
    while (this.stLen > 0) this.pop()
    this.stopped = true
  }

  // ---- Dispatch ----

  private processToken(k: number, html: boolean): void {
    if (k === CHARS) {
      const tok = this.tok
      if (tok.text !== null) {
        this.src = tok.text
        this.cs = 0
        this.ce = tok.text.length
        this.srcIsInput = false
        this.rawRef = tok.canon
        this.rawS = tok.start
        this.rawE = tok.end
      } else {
        this.src = tok.input
        this.cs = tok.start
        this.ce = tok.end
        this.srcIsInput = true
        this.rawRef = false
      }
      if (this.skipLF) {
        this.skipLF = false
        if (!tok.nul && this.src.charCodeAt(this.cs) === 0x0a) {
          this.cs++
          if (this.cs === this.ce) return
        }
      }
    } else this.skipLF = false
    if (html && !this.html(k)) return
    for (;;) {
      if (this.useHtmlRules(k)) {
        if (!this.html(k)) return
      } else if (this.foreign(k) === DONE || !this.html(k)) return
    }
  }

  /** The tree construction dispatcher: whether the token goes to the HTML rules (else foreign content). */
  private useHtmlRules(k: number): boolean {
    if (this.stLen === 0 || k === EOF) return true
    const t = this.tree
    const acn = this.adjustedCurrent()
    const ns = t.ns(acn)
    if (ns === NS_HTML) return true
    const id = t.id(acn)
    if (ns === NS_MATH) {
      if (id === G.MI || id === G.MO || id === G.MN || id === G.MS || id === G.MTEXT) {
        if (k === CHARS) return true
        if (k === START_TAG) {
          const tid = this.tok.nameId
          if (tid !== G.MGLYPH && tid !== G.MALIGNMARK) return true
        }
      }
      if (id === G.ANNOTATION_XML && k === START_TAG && this.tok.nameId === G.SVG) return true
    }
    return (k === START_TAG || k === CHARS) && this.isHtmlIntegrationPoint(acn)
  }

  /** A token by the current insertion mode's rules; true to reprocess it. */
  private html(k: number): boolean {
    if (k === CHARS) return this.htmlChars()
    switch (this.mode) {
      case INITIAL: return this.initial(k)
      case BEFORE_HTML: return this.beforeHtml(k)
      case BEFORE_HEAD: return this.beforeHead(k)
      case IN_HEAD: return this.inHead(k)
      case IN_HEAD_NOSCRIPT: return this.inHeadNoscript(k)
      case AFTER_HEAD: return this.afterHead(k)
      case IN_BODY: return this.inBody(k)
      case TEXT_MODE: return this.textMode(k)
      case IN_TABLE: return this.inTable(k)
      case IN_TABLE_TEXT: return this.inTableText()
      case IN_CAPTION: return this.inCaption(k)
      case IN_COLUMN_GROUP: return this.inColumnGroup(k)
      case IN_TABLE_BODY: return this.inTableBody(k)
      case IN_ROW: return this.inRow(k)
      case IN_CELL: return this.inCell(k)
      case IN_TEMPLATE: return this.inTemplate(k)
      case AFTER_BODY: return this.afterBody(k)
      case IN_FRAMESET: return this.inFrameset(k)
      case AFTER_FRAMESET: return this.afterFrameset(k)
      case AFTER_AFTER_BODY: return this.afterAfterBody(k)
      default: return this.afterAfterFrameset(k)
    }
  }

  // ---- Character runs ----

  /** The length of the current run's leading ASCII whitespace. */
  private wsPrefix(): number {
    const s = this.src
    let i = this.cs
    while (i < this.ce && isWs(s.charCodeAt(i))) i++
    return i - this.cs
  }

  /** Character runs in HTML content: consumes the run (no rule here makes a foreign element current). */
  private htmlChars(): boolean {
    const isNull = this.tok.nul
    while (this.cs < this.ce) {
      switch (this.mode) {
        case INITIAL:
        case BEFORE_HTML:
        case BEFORE_HEAD: {
          if (!isNull) this.cs += this.wsPrefix()
          if (this.cs === this.ce) return false
          if (this.mode === INITIAL) {
            this.quirks = 1
            this.mode = BEFORE_HTML
          } else if (this.mode === BEFORE_HTML) this.beforeHtmlAnythingElse()
          else {
            this.headEl = this.insertHtmlElementNamed(G.HEAD)
            this.mode = IN_HEAD
          }
          break
        }
        case IN_HEAD:
        case IN_HEAD_NOSCRIPT:
        case AFTER_HEAD:
        case IN_COLUMN_GROUP: {
          if (!isNull) {
            const ws = this.wsPrefix()
            if (ws > 0) {
              this.insertChars(this.cs, this.cs + ws)
              this.cs += ws
              if (this.cs === this.ce) return false
            }
          }
          if (this.mode === IN_HEAD) {
            this.pop()
            this.mode = AFTER_HEAD
          } else if (this.mode === IN_HEAD_NOSCRIPT) {
            this.pop()
            this.mode = IN_HEAD
          } else if (this.mode === AFTER_HEAD) {
            this.insertHtmlElementNamed(G.BODY)
            this.framesetOk = true
            this.mode = IN_BODY
          } else {
            if (!this.currentIs(G.COLGROUP)) {
              if (!isNull) this.insertWhitespaceOnly()
              return false
            }
            this.pop()
            this.mode = IN_TABLE
          }
          break
        }
        case IN_BODY:
        case IN_CAPTION:
        case IN_CELL:
        case IN_TEMPLATE:
          this.bodyChars(isNull)
          return false
        case TEXT_MODE:
          this.insertChars(this.cs, this.ce)
          return false
        case IN_TABLE:
        case IN_TABLE_BODY:
        case IN_ROW: {
          const cur = this.current()
          const t = this.tree
          if (t.ns(cur) === NS_HTML) {
            const id = t.id(cur)
            if (id === G.TABLE || id === G.TBODY || id === G.TEMPLATE || id === G.TFOOT || id === G.THEAD || id === G.TR) {
              this.pendCount = 0
              this.pendNonWs = false
              this.origMode = this.mode
              this.mode = IN_TABLE_TEXT
              break
            }
          }
          this.foster = true
          this.bodyChars(isNull)
          this.foster = false
          return false
        }
        case IN_TABLE_TEXT:
          if (!isNull) {
            if (!this.pendNonWs && this.wsPrefix() < this.ce - this.cs) this.pendNonWs = true
            const k = this.pendCount++
            if (k >= this.pendMax) this.pendMax = k + 1
            this.pendSrc[k] = this.src
            // A canonical reference's run is its one decoded unit; its source range is kept instead.
            this.pendS[k] = this.rawRef ? this.rawS : this.cs
            this.pendE[k] = this.rawRef ? this.rawE : this.ce
            this.pendFlags[k] = (this.srcIsInput ? 1 : 0) | (this.rawRef ? 2 : 0)
          }
          return false
        case AFTER_BODY:
        case AFTER_AFTER_BODY: {
          // Whitespace by the "in body" rules; anything else switches to "in body".
          if (!isNull) {
            const ws = this.wsPrefix()
            if (ws > 0) {
              const e = this.ce
              this.ce = this.cs + ws
              this.bodyChars(false)
              this.cs = this.ce
              this.ce = e
              if (this.cs === e) return false
            }
          }
          this.mode = IN_BODY
          break
        }
        case AFTER_AFTER_FRAMESET:
          // Whitespace by the "in body" rules; the rest is ignored.
          if (!isNull && this.hasWs()) {
            this.reconstructFormatting()
            this.insertWhitespaceOnly()
          }
          return false
        default:
          // In frameset, after frameset: whitespace is inserted, the rest ignored.
          if (!isNull) this.insertWhitespaceOnly()
          return false
      }
    }
    return false
  }

  /** The "in body" rules for the current run. */
  private bodyChars(isNull: boolean): void {
    if (isNull) return
    this.reconstructFormatting()
    if (this.framesetOk && this.wsPrefix() < this.ce - this.cs) this.framesetOk = false
    this.insertChars(this.cs, this.ce)
  }

  private hasWs(): boolean {
    for (let i = this.cs; i < this.ce; i++) if (isWs(this.src.charCodeAt(i))) return true
    return false
  }

  /** Inserts only the whitespace of the current run. */
  private insertWhitespaceOnly(): void {
    const s = this.src
    const e = this.ce
    let i = this.cs
    while (i < e) {
      while (i < e && !isWs(s.charCodeAt(i))) i++
      let j = i
      while (j < e && isWs(s.charCodeAt(j))) j++
      if (j > i) this.insertChars(i, j)
      i = j
    }
  }

  // ---- Nodes and names ----

  private current(): number {
    return this.stNode[this.stLen - 1]!
  }

  private adjustedCurrent(): number {
    return this.stLen === 1 && this.context !== 0 ? this.context : this.stNode[this.stLen - 1]!
  }

  private currentIs(id: number): boolean {
    return this.tree.is(this.stNode[this.stLen - 1]!, id)
  }

  private isHtmlIntegrationPoint(n: number): boolean {
    const t = this.tree
    const ns = t.ns(n)
    if (ns === NS_SVG) {
      const id = t.id(n)
      return id === G.FOREIGNOBJECT || id === G.DESC || id === G.TITLE
    }
    return ns === NS_MATH && (t.flags(n) & F_HTML_IP) !== 0
  }

  private isMathTextIntegrationPoint(n: number): boolean {
    const t = this.tree
    if (t.ns(n) !== NS_MATH) return false
    const id = t.id(n)
    return id === G.MI || id === G.MO || id === G.MN || id === G.MS || id === G.MTEXT
  }

  private isSpecial(n: number): boolean {
    const t = this.tree
    return (chainMask(t.ns(n), t.id(n)) & (1 << C_SPECIAL)) !== 0
  }

  // ---- The stack of open elements ----

  private link(pos: number, n: number): void {
    if (pos >= this.stNode.length) this.growStack(pos + 1)
    const t = this.tree
    const key = t.key(n)
    const mask = chainMask(key & 3, key >>> 2)
    if (pos < this.ancValid) this.ancValid = pos
    this.stNode[pos] = n
    this.stKey[pos] = key
    this.stMask[pos] = mask
    if (key >= this.keyTop.length) this.keyTop = grow(this.keyTop, key + 1, -1)
    this.stKeyBelow[pos] = this.keyTop[key]!
    this.keyTop[key] = pos
    const o = pos * CHAINS
    for (let m = mask; m !== 0; m &= m - 1) {
      const c = 31 - Math.clz32(m & -m)
      this.stChainBelow[o + c] = this.chainTop[c]!
      this.chainTop[c] = pos
    }
    if (this.stIndexed) this.stPos.set(n, pos + 1)
    else if (pos >= ST_INDEX) this.indexStack(pos)
  }

  /** Builds the stack position index, for positions 0 to `top`. */
  private indexStack(top: number): void {
    for (let i = 0; i <= top; i++) this.stPos.set(this.stNode[i]!, i + 1)
    this.stIndexed = true
  }

  private unlink(pos: number): void {
    if (pos < this.ancValid) this.ancValid = pos
    const mask = this.stMask[pos]!
    this.keyTop[this.stKey[pos]!] = this.stKeyBelow[pos]!
    const o = pos * CHAINS
    for (let m = mask; m !== 0; m &= m - 1) {
      const c = 31 - Math.clz32(m & -m)
      this.chainTop[c] = this.stChainBelow[o + c]!
    }
    if (this.stIndexed) {
      this.stPos.delete(this.stNode[pos]!)
      if (pos <= ST_UNINDEX) {
        // Short again: scanned (hysteresis, so pushes and pops near one depth don't rebuild the index).
        for (let i = 0; i < pos; i++) this.stPos.delete(this.stNode[i]!)
        this.stIndexed = false
      }
    }
  }

  private growStack(n: number): void {
    let len = this.stNode.length * 2
    while (len < n) len *= 2
    const node = this.stNode, mask = this.stMask, key = this.stKey, below = this.stKeyBelow, chain = this.stChainBelow
    this.allocStack(len)
    this.stNode.set(node)
    this.stMask.set(mask)
    this.stKey.set(key)
    this.stKeyBelow.set(below)
    this.stChainBelow.set(chain)
  }

  private push(n: number): void {
    this.link(this.stLen++, n)
  }

  private pop(): void {
    const pos = --this.stLen
    const n = this.stNode[pos]!
    this.unlink(pos)
    this.popped(n)
  }

  /** An element popped off the stack (removed from it): the steps the spec runs then. */
  private popped(n: number): void {
    if (this.tree.is(n, G.OPTION)) this.optionPopped(n)
  }

  private onStack(n: number): boolean {
    return this.stackPos(n) >= 0
  }

  /** The element's stack position, or -1. */
  private stackPos(n: number): number {
    if (this.stIndexed) return this.stPos.get(n) - 1
    const st = this.stNode
    let i = this.stLen - 1
    while (i >= 0 && st[i] !== n) i--
    return i
  }

  /** Scratch space `which` (0 or 1) for at least `k` entries, reused. */
  private scratch(k: number, which: number): Int32Array {
    let a = which === 0 ? this.scratch0 : this.scratch1
    if (a.length < k) {
      a = new Int32Array(Math.max(k, a.length * 2))
      if (which === 0) this.scratch0 = a
      else this.scratch1 = a
    }
    return a
  }

  private scratch0 = new Int32Array(64)
  private scratch1 = new Int32Array(64)

  /** Removes the entry at `pos`; the ones above it shift down. */
  private removeFromStackAt(pos: number): void {
    const len = this.stLen
    if (pos === len - 1) {
      this.pop()
      return
    }
    const k = len - pos - 1
    const above = this.scratch(k, 0)
    for (let i = 0; i < k; i++) above[i] = this.stNode[pos + 1 + i]!
    for (let i = len - 1; i > pos; i--) this.unlink(i)
    const n = this.stNode[pos]!
    this.unlink(pos)
    this.stLen = pos
    for (let i = 0; i < k; i++) this.link(this.stLen++, above[i]!)
    this.popped(n)
  }

  private removeFromStack(n: number): void {
    const pos = this.stackPos(n)
    if (pos >= 0) this.removeFromStackAt(pos)
  }

  /** Inserts `n` at `pos`; the entries from `pos` up shift up. */
  private insertIntoStackAt(pos: number, n: number): void {
    const len = this.stLen
    const k = len - pos
    const above = this.scratch(k, 0)
    for (let i = 0; i < k; i++) above[i] = this.stNode[pos + i]!
    for (let i = len - 1; i >= pos; i--) this.unlink(i)
    this.stLen = pos
    this.link(this.stLen++, n)
    for (let i = 0; i < k; i++) this.link(this.stLen++, above[i]!)
  }

  /** Pops until an HTML element named `id` has been popped. */
  private popUntil(id: number): void {
    const t = this.tree
    while (this.stLen > 0) {
      const n = this.current()
      this.pop()
      if (t.is(n, id)) return
    }
  }

  private popUntilNode(node: number): void {
    while (this.stLen > 0) {
      const n = this.current()
      this.pop()
      if (n === node) return
    }
  }

  private popUntilHeading(): void {
    while (this.stLen > 0) {
      const top = this.stMask[this.stLen - 1]!
      this.pop()
      if (top & (1 << C_HEADING)) return
    }
  }

  private topOf(key: number): number {
    return key < this.keyTop.length ? this.keyTop[key]! : -1
  }

  /** The topmost stack position of an HTML element named `id`, or -1. */
  private topHtml(id: number): number {
    return this.topOf((id << 2) | NS_HTML)
  }

  /** "Has an element in scope" for an HTML element named `id`; `extra`: the scope's own boundary chain (or -1). */
  private inScope(id: number, extra = -1): boolean {
    const p = this.topHtml(id)
    if (p < 0) return false
    let b = this.chainTop[C_SCOPE]!
    if (extra >= 0 && this.chainTop[extra]! > b) b = this.chainTop[extra]!
    return p >= b
  }

  private inTableScope(id: number): boolean {
    const p = this.topHtml(id)
    return p >= 0 && p >= this.chainTop[C_TABLE]!
  }

  private nodeInScope(node: number): boolean {
    const p = this.stackPos(node)
    return p >= 0 && p >= this.chainTop[C_SCOPE]!
  }

  private headingInScope(): boolean {
    const p = this.chainTop[C_HEADING]!
    return p >= 0 && p >= this.chainTop[C_SCOPE]!
  }

  private hasTemplateOnStack(): boolean {
    return this.topHtml(G.TEMPLATE) >= 0
  }

  private parsingTemplateContents(): boolean {
    return this.hasTemplateOnStack() || (this.context !== 0 && this.tree.is(this.context, G.TEMPLATE))
  }

  private generateImpliedEndTags(except: number): void {
    const t = this.tree
    for (;;) {
      const n = this.current()
      if (t.ns(n) !== NS_HTML) return
      const id = t.id(n)
      if (id === except || (G.category(id) & G.IMPLIED_END) === 0) return
      this.pop()
    }
  }

  private generateImpliedEndTagsThoroughly(): void {
    const t = this.tree
    for (;;) {
      const n = this.current()
      if (t.ns(n) !== NS_HTML || (G.category(t.id(n)) & G.IMPLIED_END_THOROUGH) === 0) return
      this.pop()
    }
  }

  private closeP(): void {
    this.generateImpliedEndTags(G.P)
    this.popUntil(G.P)
  }

  private closePInButtonScope(): void {
    if (this.inScope(G.P, C_BUTTON)) this.closeP()
  }

  private resetInsertionMode(): void {
    const t = this.tree
    const p = this.chainTop[C_RESET]!
    let node = p >= 0 ? this.stNode[p]! : 0
    const last = p <= 0
    if (last && this.context !== 0) node = this.context
    if (node !== 0 && t.ns(node) === NS_HTML) {
      switch (t.id(node)) {
        case G.TD:
        case G.TH:
          if (!last) return void (this.mode = IN_CELL)
          break
        case G.TR: return void (this.mode = IN_ROW)
        case G.TBODY:
        case G.THEAD:
        case G.TFOOT: return void (this.mode = IN_TABLE_BODY)
        case G.CAPTION: return void (this.mode = IN_CAPTION)
        case G.COLGROUP: return void (this.mode = IN_COLUMN_GROUP)
        case G.TABLE: return void (this.mode = IN_TABLE)
        case G.TEMPLATE: return void (this.mode = this.tmodes[this.tmodes.length - 1]!)
        case G.HEAD:
          if (!last) return void (this.mode = IN_HEAD)
          break
        case G.BODY: return void (this.mode = IN_BODY)
        case G.FRAMESET: return void (this.mode = IN_FRAMESET)
        case G.HTML: return void (this.mode = this.headEl === 0 ? BEFORE_HEAD : AFTER_HEAD)
      }
    }
    this.mode = IN_BODY
  }

  // ---- The list of active formatting elements ----

  private afLink(pos: number, n: number, cls: number): void {
    if (pos >= this.afNode.length) this.growList(pos + 1)
    this.afNode[pos] = n
    if (n === 0) {
      this.afMarkerBelow[pos] = this.lastMarker
      this.lastMarker = pos
      return
    }
    const key = this.tree.key(n)
    this.afKey[pos] = key
    if (key >= this.afKeyTop.length) this.afKeyTop = grow(this.afKeyTop, key + 1, -1)
    this.afKeyBelow[pos] = this.afKeyTop[key]!
    this.afKeyTop[key] = pos
    this.afClass[pos] = cls
    if (this.afIndexed) {
      if (pos >= this.afBucket.length) this.rehashClasses(pos)
      const b = mix(cls) & (this.afBucket.length - 1)
      this.afClassBelow[pos] = this.afBucket[b]!
      this.afBucket[b] = pos
    }
    this.afPos.set(n, pos + 1)
  }

  private afUnlink(pos: number): void {
    const n = this.afNode[pos]!
    if (n === 0) {
      this.lastMarker = this.afMarkerBelow[pos]!
      return
    }
    this.afKeyTop[this.afKey[pos]!] = this.afKeyBelow[pos]!
    if (this.afIndexed) this.afBucket[mix(this.afClass[pos]!) & (this.afBucket.length - 1)] = this.afClassBelow[pos]!
    this.afPos.delete(n)
  }

  /** Doubles the class buckets and relinks the list's elements below `end`. */
  private rehashClasses(end: number): void {
    const len = this.afBucket.length * 2
    this.afBucket = new Int32Array(len).fill(-1)
    const mask = len - 1
    for (let pos = 0; pos < end; pos++) {
      if (this.afNode[pos] === 0) continue
      const b = mix(this.afClass[pos]!) & mask
      this.afClassBelow[pos] = this.afBucket[b]!
      this.afBucket[b] = pos
    }
  }

  private growList(n: number): void {
    let len = this.afNode.length * 2
    while (len < n) len *= 2
    const node = this.afNode, key = this.afKey, kb = this.afKeyBelow, cls = this.afClass, cb = this.afClassBelow, mb = this.afMarkerBelow
    this.allocList(len)
    this.afNode.set(node)
    this.afKey.set(key)
    this.afKeyBelow.set(kb)
    this.afClass.set(cls)
    this.afClassBelow.set(cb)
    this.afMarkerBelow.set(mb)
  }

  private pushMarker(): void {
    this.afLink(this.afLen++, 0, 0)
  }

  /** The element's list position, or -1. */
  private listPos(n: number): number {
    return this.afPos.get(n) - 1
  }

  private removeFromListAt(pos: number): void {
    const len = this.afLen
    if (pos === len - 1) {
      this.afUnlink(--this.afLen)
      return
    }
    const k = len - pos - 1
    const nodes = this.scratch(k, 0)
    for (let i = 0; i < k; i++) nodes[i] = this.afNode[pos + 1 + i]!
    const classes = this.scratch(k, 1)
    for (let i = 0; i < k; i++) classes[i] = this.afClass[pos + 1 + i]!
    for (let i = len - 1; i >= pos; i--) this.afUnlink(i)
    this.afLen = pos
    for (let i = 0; i < k; i++) this.afLink(this.afLen++, nodes[i]!, classes[i]!)
  }

  private insertIntoListAt(pos: number, n: number, cls: number): void {
    const len = this.afLen
    const k = len - pos
    const nodes = this.scratch(k, 0)
    for (let i = 0; i < k; i++) nodes[i] = this.afNode[pos + i]!
    const classes = this.scratch(k, 1)
    for (let i = 0; i < k; i++) classes[i] = this.afClass[pos + i]!
    for (let i = len - 1; i >= pos; i--) this.afUnlink(i)
    this.afLen = pos
    this.afLink(this.afLen++, n, cls)
    for (let i = 0; i < k; i++) this.afLink(this.afLen++, nodes[i]!, classes[i]!)
  }

  /** The last formatting element named `id` after the last marker, as a list position, or -1. */
  private lastFormatting(id: number): number {
    const key = (id << 2) | NS_HTML
    const p = key < this.afKeyTop.length ? this.afKeyTop[key]! : -1
    return p > this.lastMarker ? p : -1
  }

  private readonly refs = new TextCursor()

  /** keyedHash of the decoding of an A_REFS value, `s[from, to)` (./canon.ts, decodeAttr), without building it. */
  private hashRefs(s: string, from: number, to: number): number {
    const c = this.refs
    let n = 0
    for (c.set(s, from, to, true, true); !c.done(); c.next()) n++
    let h = keyedStart(n)
    for (c.set(s, from, to, true, true); !c.done(); ) h = keyedStep(h, c.next())
    c.release()
    return h
  }

  /** Noah's Ark class: an order-independent hash of the element's key and parsed attributes. */
  private classOf(n: number): number {
    const t = this.tree
    let h = t.key(n) | 0
    const at = t.attrs
    for (let i = t.attrStart(n), e = i + t.attrLength(n); i < e; i++) {
      const o = i * ATTR_STRIDE
      const f = at[o + 3]!
      const v = (f & A_REFS) !== 0 ? this.hashRefs(t.input, at[o + 1]!, at[o + 2]!) : (f & A_STR) !== 0 ? keyedHash(t.strs[at[o + 1]!]!) : (f & A_RAW) !== 0 ? keyedHashRaw(t.input, at[o + 1]!, at[o + 2]!, refUnit, refLength) : keyedHash(t.input, at[o + 1]!, at[o + 2]!)
      h = (h + Math.imul(Math.imul(at[o]! * 4 + (at[o + 3]! & 3) + 1, 0x9e3779b1), v | 1)) | 0
    }
    return h
  }

  /** Pushes onto the list of active formatting elements, with the Noah's Ark clause. */
  private pushFormatting(n: number): void {
    // A short list is scanned; a long one is indexed by class. The two
    // thresholds apart, an index is built at most once per AF_INDEX - AF_SCAN
    // pushes, so building costs O(1) per push.
    if (this.afIndexed ? this.afLen <= AF_SCAN : this.afLen < AF_INDEX) {
      this.afIndexed = false
      const key = this.tree.key(n)
      let same = 0
      for (let p = this.afLen - 1; p > this.lastMarker; p--) {
        if (this.afKey[p] === key && this.sameElement(this.afNode[p]!, n) && ++same === 3) {
          this.removeFromListAt(p)
          break
        }
      }
      this.afLink(this.afLen++, n, 0)
      return
    }
    if (!this.afIndexed) this.indexClasses()
    const cls = this.classOf(n)
    let p = this.afBucket[mix(cls) & (this.afBucket.length - 1)]!
    let same = 0
    while (p > this.lastMarker) {
      if (this.afClass[p] === cls && this.sameElement(this.afNode[p]!, n) && ++same === 3) {
        this.removeFromListAt(p)
        break
      }
      p = this.afClassBelow[p]!
    }
    this.afLink(this.afLen++, n, cls)
  }

  /** Computes the classes of the list's elements and builds their buckets. */
  private indexClasses(): void {
    let len = this.afBucket.length
    while (len <= this.afLen) len *= 2
    if (len === this.afBucket.length) this.afBucket.fill(-1)
    else this.afBucket = new Int32Array(len).fill(-1)
    const mask = len - 1
    for (let pos = 0; pos < this.afLen; pos++) {
      const n = this.afNode[pos]!
      if (n === 0) continue
      const cls = (this.afClass[pos] = this.classOf(n))
      const b = mix(cls) & mask
      this.afClassBelow[pos] = this.afBucket[b]!
      this.afBucket[b] = pos
    }
    this.afIndexed = true
  }

  /** Same tag name, namespace and (parsed) attributes. */
  private sameElement(x: number, y: number): boolean {
    const t = this.tree
    if (t.key(x) !== t.key(y)) return false
    const xs = t.attrStart(x), n = t.attrLength(x), ys = t.attrStart(y)
    if (t.attrLength(y) !== n) return false
    if (xs === ys || n === 0) return true
    const at = t.attrs
    // An element's attributes have distinct names, so each of x's matches at most one of y's.
    for (let i = xs; i < xs + n; i++) {
      const ri = i * ATTR_STRIDE
      let found = false
      for (let j = 0; j < n; j++) {
        const rj = (ys + j) * ATTR_STRIDE
        if (at[ri] !== at[rj] || (at[ri + 3]! & 3) !== (at[rj + 3]! & 3)) continue
        if (t.parsedValue(i) !== t.parsedValue(ys + j)) return false
        found = true
        break
      }
      if (!found) return false
    }
    return true
  }

  private clearFormattingToMarker(): void {
    while (this.afLen > 0) {
      const n = this.afNode[this.afLen - 1]!
      this.afUnlink(--this.afLen)
      if (n === 0) return
    }
  }

  private reconstructFormatting(): void {
    const len = this.afLen
    if (len === 0) return
    const last = this.afNode[len - 1]!
    if (last === 0 || last === this.stNode[this.stLen - 1] || this.onStack(last)) return
    let i = len - 1
    while (i > 0) {
      const e = this.afNode[i - 1]!
      if (e === 0 || this.onStack(e)) break
      i--
    }
    for (; i < this.afLen; i++) {
      const old = this.afNode[i]!
      const n = this.cloneElement(old)
      this.insertElement(n)
      this.afPos.delete(old)
      this.afNode[i] = n
      this.afPos.set(n, i + 1)
    }
  }

  /** Replaces the list entry at `pos` with `n` (same key and class). */
  private replaceInList(pos: number, n: number): void {
    this.afPos.delete(this.afNode[pos]!)
    this.afNode[pos] = n
    this.afPos.set(n, pos + 1)
  }

  /** Replaces the stack entry at `pos` with `n` (same key). */
  private replaceInStack(pos: number, n: number): void {
    if (pos < this.ancValid) this.ancValid = pos
    if (this.stIndexed) {
      this.stPos.delete(this.stNode[pos]!)
      this.stPos.set(n, pos + 1)
    }
    this.stNode[pos] = n
  }

  /** The adoption agency algorithm for an end tag named `subject`; false: run "any other end tag" instead. */
  private adoptionAgency(subject: number): boolean {
    const t = this.tree
    const cur = this.current()
    if (t.is(cur, subject)) {
      // The formatting element is the current node and the list's last entry: the
      // steps below pop it and remove it from the list (there is no furthest block).
      const last = this.afLen - 1
      if (last >= 0 && this.afNode[last] === cur) {
        this.pop()
        this.removeFromListAt(last)
        return true
      }
      if (this.listPos(cur) < 0) {
        this.pop()
        return true
      }
    }
    for (let outer = 0; outer < 8; outer++) {
      const fi = this.lastFormatting(subject)
      if (fi < 0) return false
      const fe = this.afNode[fi]!
      if (!this.onStack(fe)) {
        this.removeFromListAt(fi)
        return true
      }
      if (!this.nodeInScope(fe)) return true
      const feAt = this.stackPos(fe)
      let fbAt = -1
      for (let j = feAt + 1; j < this.stLen; j++) {
        if (this.stMask[j]! & (1 << C_SPECIAL)) {
          fbAt = j
          break
        }
      }
      if (fbAt < 0) {
        this.popUntilNode(fe)
        this.removeFromListAt(this.listPos(fe))
        return true
      }
      const fb = this.stNode[fbAt]!
      const common = this.stNode[feAt - 1]!
      // Everything that moves is at or above the formatting element.
      if (feAt < this.ancValid) this.ancValid = feAt
      const quiet = this.san === null && this.quietAdoption(fb, common, fbAt - feAt)
      let bookmark = fi
      let bookmarkMoved = false
      let nodeAt = fbAt
      let lastNode = fb
      const san = this.san
      // pendingRedirects: replaced elements whose new location isn't known yet.
      const pending: number[] = []
      if (san !== null) {
        const f = t.flags(fb)
        if (f & (F_SAN_REMOVE | F_SAN_REPLACE)) {
          lastNode = 0
          if (f & F_SAN_REPLACE) pending.push(fb)
        }
      }
      for (let inner = 1; ; inner++) {
        nodeAt--
        let node = this.stNode[nodeAt]!
        if (node === fe) break
        let ai = this.listPos(node)
        if (inner > 3 && ai >= 0) {
          this.removeFromListAt(ai)
          if (ai < bookmark) bookmark--
          ai = -1
        }
        if (ai < 0) {
          this.removeFromStackAt(nodeAt)
          continue
        }
        const clone = this.cloneElement(node)
        this.replaceInList(ai, clone)
        this.replaceInStack(nodeAt, clone)
        node = clone
        if (!bookmarkMoved) {
          bookmark = ai + 1
          bookmarkMoved = true
        }
        const f = san === null ? 0 : t.flags(node)
        if ((f & F_SAN_REPLACE) === 0 && pending.length) {
          for (const r of pending) this.redirect.set(r, [node, 0])
          pending.length = 0
        }
        if ((f & (F_SAN_REMOVE | F_SAN_REPLACE)) === 0) {
          if (lastNode !== 0) {
            t.detach(lastNode, quiet)
            t.appendChild(node, lastNode)
          }
          lastNode = node
        } else if (f & F_SAN_REMOVE) {
          if (lastNode !== 0) t.detach(lastNode)
          lastNode = 0
        } else pending.push(node)
      }
      this.place(common)
      const target = this.insParent
      const ref = this.insRef
      for (const r of pending) this.redirect.set(r, [target, ref])
      if (lastNode !== 0) {
        t.detach(lastNode, quiet)
        let ok = true
        if (san !== null) {
          ok = t.kind(target) !== DOCUMENT && (ref === 0 || t.parent(ref) === target)
          for (let p = target; ok && p !== 0; p = t.parent(p)) if (p === lastNode) ok = false
        }
        if (ok) t.insertBefore(target, lastNode, ref)
      }
      const ne = this.cloneElement(fe)
      const nf = san === null ? 0 : t.flags(ne)
      if (nf & F_SAN_REPLACE) {
        this.adjustedAt(fb)
        this.redirect.set(ne, [this.insParent, this.insRef])
      } else {
        // fb's children keep their order, gaining only a formatting element ancestor.
        t.moveChildren(fb, ne, this.san === null)
        if ((nf & F_SAN_REMOVE) === 0) {
          this.adjustedAt(fb)
          t.insertBefore(this.insParent, ne, this.insRef)
        }
      }
      const fi2 = this.listPos(fe)
      const cls = this.afClass[fi2]!
      this.removeFromListAt(fi2)
      if (fi2 < bookmark) bookmark--
      this.insertIntoListAt(bookmark, ne, cls)
      this.removeFromStack(fe)
      const neAt = this.stackPos(fb) + 1
      this.insertIntoStackAt(neAt, ne)
      if (san !== null) {
        // Replaced elements above the new element now have it between them and the furthest block.
        for (let j = neAt + 1; j < this.stLen; j++) {
          const above = this.stNode[j]!
          if ((t.flags(above) & F_SAN_REPLACE) === 0) break
          this.adjustedAt(ne)
          this.redirect.set(above, [this.insParent, this.insRef])
        }
      }
    }
    return true
  }

  // ---- Inserting ----

  /** Sets insParent and insRef to the appropriate place for inserting a node (`override`: the target, else the current node). */
  private place(override: number): void {
    const t = this.tree
    let target = override !== 0 ? override : this.current()
    let ref = 0
    if (this.foster && t.ns(target) === NS_HTML && (G.category(t.id(target)) & G.FOSTER_TARGET) !== 0) {
      const lastTable = this.topHtml(G.TABLE)
      const lastTemplate = this.topHtml(G.TEMPLATE)
      if (lastTemplate > lastTable) target = this.stNode[lastTemplate]!
      else if (lastTable < 0) target = this.stNode[0]!
      else {
        const table = this.stNode[lastTable]!
        if (t.parent(table) !== 0) {
          target = t.parent(table)
          ref = table
        } else target = this.stNode[lastTable - 1]!
      }
    }
    this.insParent = target
    this.insRef = ref
    this.adjustTarget()
  }

  /** "The adjusted insertion location" given (parent, null), as the adoption agency uses it. */
  private adjustedAt(parent: number): void {
    this.insParent = parent
    this.insRef = 0
    this.adjustTarget()
  }

  /** Template contents, content patching, the fragment's html element and the redirection map. */
  private adjustTarget(): void {
    const t = this.tree
    let target = this.insParent
    if (t.is(target, G.TEMPLATE)) {
      const patch = this.patches.size ? this.patches.get(target) : undefined
      if (patch === undefined) {
        target = t.contents(target)
        this.insRef = 0
      } else {
        target = patch[0]
        const end = patch[2]
        this.insRef = end !== 0 && t.parent(end) === target ? end : 0
      }
    }
    if (target === this.htmlEl && this.fragment) target = t.root
    else if (this.san !== null && (t.flags(target) & F_SAN_REPLACE) !== 0) {
      const r = this.redirect.get(target)
      if (r !== undefined) {
        target = r[0]
        this.insRef = r[1]
      }
    }
    this.insParent = target
  }

  /** Applies the parser sanitizer to a new element: its action and its attributes. */
  private sanitizeNew(n: number): void {
    const san = this.san!
    const t = this.tree
    const action = san.element(t, n)
    if (action === REMOVE) t.setFlag(n, F_SAN_REMOVE)
    else if (action === REPLACE) t.setFlag(n, F_SAN_REPLACE)
    for (let i = t.attrStart(n), e = i + t.attrLength(n); i < e; i++) if (!san.attribute(t, n, i)) t.attrs[i * ATTR_STRIDE + 3]! |= A_REMOVED
    if (action === KEEP && san.finish !== undefined) san.finish(t, n)
  }

  /** With a sanitizer: whether `n` goes at insParent/insRef (not removed, replaced or refused by the spec's guards). */
  private sanitizedInsert(n: number): boolean {
    const t = this.tree
    const parent = this.insParent
    if (t.parent(n) !== 0) return false
    // Only an element with children can be an ancestor of the parent (the walk is O(depth)).
    if (t.firstChild(n) !== 0) for (let p = parent; p !== 0; p = t.parent(p)) if (p === n) return false
    const f = t.flags(n)
    if (f & F_SAN_REPLACE) {
      this.redirect.set(n, [parent, this.insRef])
      return false
    }
    return (f & F_SAN_REMOVE) === 0
  }

  /** Creates an element for the current tag token, in namespace `ns`. */
  private createElement(ns: number): number {
    const t = this.tree
    const tok = this.tok
    const id = tok.nameId
    const n = t.alloc(ELEMENT, ns, id)
    const count = tok.attrCount
    if (count > 0) this.copyAttrs(n, ns)
    if (ns === NS_HTML) {
      if (id === G.TEMPLATE) t.alloc(FRAGMENT, 0, 0)
      else if (id === G.OPTION && count > 0 && this.tokenAttr('selected')) t.setFlag(n, F_SELECTED)
    } else if (ns === NS_MATH && id === G.ANNOTATION_XML && count > 0) this.annotationEncoding(n)
    if (this.san !== null) this.sanitizeNew(n)
    return n
  }

  /** Flags annotation-xml `n` as an HTML integration point when its token's encoding says so. */
  private annotationEncoding(n: number): void {
    const enc = this.tokenAttrValue('encoding')
    if (enc === null) return
    const e = enc.toLowerCase()
    if (e === 'text/html' || e === 'application/xhtml+xml') this.tree.setFlag(n, F_HTML_IP)
  }

  /** An HTML element named `id` with no attributes (as for a start tag the spec makes up). */
  private createHtmlElementNamed(id: number): number {
    const n = this.tree.alloc(ELEMENT, NS_HTML, id)
    if (id === G.TEMPLATE) this.tree.alloc(FRAGMENT, 0, 0)
    if (this.san !== null) this.sanitizeNew(n)
    return n
  }

  /** Copies the token's attributes to element `n`, adjusting names for foreign elements. */
  private copyAttrs(n: number, ns: number): void {
    const t = this.tree
    const tok = this.tok
    const count = tok.attrCount
    const first = t.allocAttrs(count)
    const src = tok.attrs
    const at = t.attrs
    const names = tok.attrNames.names
    for (let i = 0; i < count; i++) {
      const s = i * TOK_STRIDE
      const r = (first + i) * ATTR_STRIDE
      const id = src[s]!
      at[r] = id
      const d = src[s + 3]!
      let f = 0
      if (d > 0) {
        at[r + 1] = t.str(tok.attrValues[d - 1]!)
        at[r + 2] = 0
        f = A_STR
      } else {
        at[r + 1] = src[s + 1]!
        at[r + 2] = src[s + 2]!
        if (d === RAW_VALUE) f = A_RAW
        else if (d === REFS_VALUE) f = A_REFS
      }
      if (ns !== NS_HTML) {
        const adj = ADJ_BY_NAME.get(names[id]!)
        if (adj !== undefined) {
          const i0 = adj - 1
          const applies = i0 >= ADJ_FOREIGN_FIRST || (ns === NS_SVG ? i0 >= ADJ_SVG_FIRST : i0 < ADJ_SVG_FIRST)
          if (applies) f |= (adj << A_ADJ_SHIFT) | ADJUSTED_ATTRS[i0]![2]
        }
      }
      at[r + 3] = f
    }
    t.setData(n, first, count)
  }

  /** The current token's attribute `name` (lowercase), or null. */
  private tokenAttrValue(name: string): string | null {
    const tok = this.tok
    const id = tok.attrNames.lookupString(name)
    if (id < 0) return null
    for (let i = 0; i < tok.attrCount; i++) if (tok.attrs[i * TOK_STRIDE] === id) return tok.attrValue(i)
    return null
  }

  private tokenAttr(name: string): boolean {
    return this.tokenAttrValue(name) !== null
  }

  private cloneElement(n: number): number {
    const t = this.tree
    const c = t.alloc(ELEMENT, t.ns(n), t.id(n))
    t.setFlag(c, t.flags(n) & F_CLONED)
    t.setData(c, t.d0(n), t.d1(n))
    return c
  }

  /**
   * Whether the adoption agency's move of the furthest block `fb` to the end
   * of `common` can't change any select's list of options or their order: the
   * path from fb up to common is the end of common's subtree (so tree order is
   * kept) and has no select, optgroup, datalist, hr or option (so membership
   * is kept). The tree.moves check is then skipped (docs/DESIGN.md, D5).
   */
  private quietAdoption(fb: number, common: number, steps: number): boolean {
    const t = this.tree
    // The insertion location is then common itself, after its last child.
    if (t.kind(common) !== ELEMENT || t.ns(common) !== NS_HTML) return false
    const cid = t.id(common)
    if (cid === G.TABLE || cid === G.TBODY || cid === G.TFOOT || cid === G.THEAD || cid === G.TR || cid === G.TEMPLATE) return false
    let p = fb
    for (let i = 0; i <= steps + 1; i++) {
      if (t.next(p) !== 0) return false
      const up = t.parent(p)
      if (up === common) return true
      if (up === 0) return false
      p = up
      // A marker search under p (preparePatching()) can't resume past fb any more.
      if (this.markerScan.size) this.markerScan.delete(p)
      if (t.kind(p) === ELEMENT && t.ns(p) === NS_HTML) {
        const id = t.id(p)
        if (id === G.SELECT || id === G.OPTGROUP || id === G.DATALIST || id === G.HR || id === G.OPTION) return false
      }
    }
    return false
  }

  /** Inserts a new node `n` into `parent` before `ref` (0: at the end). */
  private attach(parent: number, n: number, ref: number): void {
    if (ref === 0 && this.ancValid > 0) this.lastChildChanges(parent)
    this.tree.insertBefore(parent, n, ref)
  }

  /** An open element that stops being its parent's last child invalidates ancestry(). */
  private lastChildChanges(parent: number): void {
    const last = this.tree.lastChild(parent)
    const pos = last !== 0 ? this.stackPos(last) : -1
    if (pos >= 0 && pos < this.ancValid) this.ancValid = pos
  }

  /** Inserts element `n` at the appropriate place and pushes it. */
  private insertElement(n: number): void {
    this.place(0)
    if (this.san === null || this.sanitizedInsert(n)) {
      this.attach(this.insParent, n, this.insRef)
      this.inserted(n)
    }
    this.push(n)
  }

  private insertHtmlElement(): number {
    const n = this.createElement(NS_HTML)
    this.insertElement(n)
    return n
  }

  private insertHtmlElementNamed(id: number): number {
    const n = this.createHtmlElementNamed(id)
    this.insertElement(n)
    return n
  }

  private insertForeignElement(ns: number): number {
    const n = this.createElement(ns)
    this.insertElement(n)
    return n
  }

  /** Inserts src[s, e) of the current run at the appropriate place, merging with a text node before it. */
  private insertChars(s: number, e: number): void {
    if (s >= e) return
    this.place(0)
    const t = this.tree
    const parent = this.insParent
    if (t.kind(parent) === DOCUMENT) return
    const ref = this.insRef
    const prev = ref !== 0 ? t.prev(ref) : t.lastChild(parent)
    if (prev !== 0 && t.kind(prev) === TEXT && (this.san === null || this.continues(prev, s, e) || !this.splits(parent))) {
      this.appendText(prev, s, e)
      return
    }
    const n = t.alloc(TEXT, 0, 0)
    if (this.srcIsInput) t.setData(n, s, e)
    else if (this.rawRef && s === 0 && e === this.src.length) {
      t.setData(n, this.rawS, this.rawE)
      t.setFlag(n, F_RAW)
    } else {
      t.setData(n, t.str(s === 0 && e === this.src.length ? this.src : this.src.slice(s, e)), 0)
      t.setFlag(n, F_STR)
    }
    this.attach(parent, n, ref)
  }

  /** Whether src[s, e) of the current run continues text node `n`'s range of the input. */
  private continues(n: number, s: number, e: number): boolean {
    const t = this.tree
    if ((t.flags(n) & F_STR) !== 0) return false
    const end = t.nodes[n * NODE_STRIDE + 7]!
    return this.srcIsInput ? end === s : this.rawRef && s === 0 && e === this.src.length && end === this.rawS
  }

  /**
   * Whether text that does not continue the text node before it may be a
   * text node of its own in `parent`, which saves building a string (text
   * runs part when the sanitizer drops what came between them). Only when
   * sanitizing, which reads no tree but the emitted one, and in content
   * the serializer escapes (../serialize/walk.ts, contentOf): its checks
   * of raw text read one node at a time.
   */
  private splits(parent: number): boolean {
    const t = this.tree
    // A fragment's children are in its context element.
    const e = this.fragment && parent === this.htmlEl ? this.context : parent
    if (t.kind(e) !== ELEMENT || t.ns(e) !== NS_HTML) return true
    const id = t.id(e)
    return !(id === G.STYLE || id === G.SCRIPT || id === G.XMP || id === G.IFRAME || id === G.NOEMBED || id === G.NOFRAMES || id === G.PLAINTEXT || id === G.NOSCRIPT || id === G.TEXTAREA || id === G.TITLE)
  }

  /**
   * Appends src[s, e) to text node `n`: by extending its range of the input
   * when the run continues it (raw once a reference is in it, ./canon.ts),
   * else as a string.
   */
  private appendText(n: number, s: number, e: number): void {
    const t = this.tree
    const o = n * NODE_STRIDE
    const a = t.nodes
    const f = t.flags(n)
    if ((f & F_STR) === 0) {
      const start = a[o + 6]!
      const end = a[o + 7]!
      const raw = (f & F_RAW) !== 0
      if (this.srcIsInput) {
        if (end === s) {
          a[o + 7] = e
          return
        }
      } else if (this.rawRef && s === 0 && e === this.src.length && end === this.rawS) {
        a[o + 7] = this.rawE
        if (!raw) t.setFlag(n, F_RAW)
        return
      }
      a[o + 6] = t.str(raw ? decodeText(t.input, start, end) : t.input.slice(start, end))
      a[o + 7] = 0
      if (raw) t.clearFlag(n, F_RAW)
      t.setFlag(n, F_STR)
    }
    const i = a[o + 6]!
    t.strs[i] += this.src.slice(s, e)
  }

  /** Inserts a comment for the token at `parent` (0: the appropriate place). */
  private insertComment(parent: number): void {
    if (this.san !== null && !this.san.comments) return
    const t = this.tree
    const tok = this.tok
    const n = t.alloc(K_COMMENT, 0, 0)
    if (tok.text !== null) {
      t.setData(n, t.str(tok.text), 0)
      t.setFlag(n, F_STR)
    } else t.setData(n, tok.start, tok.end)
    this.insertAt(parent, n)
  }

  private insertAt(parent: number, n: number): void {
    const t = this.tree
    if (parent === 0) {
      this.place(0)
      this.attach(this.insParent, n, this.insRef)
    } else this.attach(parent === this.htmlEl && this.fragment ? t.root : parent, n, 0)
  }

  private insertPI(parent: number): void {
    const t = this.tree
    const tok = this.tok
    const target = tok.piTarget
    const data = tok.data()
    if (this.san !== null && !this.san.processingInstruction(target, data)) return
    const n = t.alloc(K_PI, 0, 0)
    const i = t.str(target)
    t.str(data)
    t.setData(n, i, 0)
    this.insertAt(parent, n)
    if (target === 'marker' || target === 'start') {
      const name = pseudoAttribute(data, 'name')
      if (name !== null) this.markerCount.set(name, (this.markerCount.get(name) ?? 0) + 1)
    }
  }

  private insertDoctype(): void {
    const t = this.tree
    const tok = this.tok
    const n = t.alloc(K_DOCTYPE, 0, 0)
    const i = t.str(tok.doctypeName)
    t.str(tok.publicId)
    t.str(tok.systemId)
    t.setData(n, i, 0)
    this.attach(t.root, n, 0)
  }

  // ---- Customizable <select> behavior the parser triggers ----

  /** HTML element insertion steps the parser can trigger. */
  private inserted(n: number): void {
    const t = this.tree
    if (this.san !== null || t.ns(n) !== NS_HTML) return
    const id = t.id(n)
    if (id === G.OPTION) {
      this.ancestry(t.parent(n))
      const sel = this.qR0
      const old = this.optionSelect.get(n) ?? 0
      if (sel !== 0) this.optionSelect.set(n, sel)
      else if (old !== 0) this.optionSelect.delete(n)
      if (old !== sel) {
        if (old !== 0) this.selectedness(old, 0)
        if (sel !== 0) this.selectedness(sel, n, t.next(n) === 0 && (this.qBits & A_LAST) !== 0)
      }
      if (sel !== 0 && (t.flags(n) & F_SELECTED) !== 0 && (this.qBits & A_CONNECTED) !== 0) this.updateSelectedcontents(sel)
    } else if (id === G.SELECTEDCONTENT) {
      this.ancestry(t.parent(n))
      const b = this.qBits
      const sel = b & A_OPTION_OR_SC_NEAR ? 0 : this.qSel
      if ((b & A_OPTION_OR_SC) !== 0 || b >>> A_SELECTS_SHIFT >= 2) t.setFlag(n, F_SC_DISABLED)
      else t.clearFlag(n, F_SC_DISABLED)
      if (sel !== 0) {
        const s = this.selectState(sel)
        s.selectedcontents++
        s.scList = null
        if ((t.flags(n) & F_SC_DISABLED) === 0 && !s.multiple && (b & A_CONNECTED) !== 0) this.updateSelectedcontent(sel, n)
      }
    }
  }

  private optionPopped(n: number): void {
    if (this.san !== null) return
    const sel = this.optionSelect.get(n) ?? 0
    if (sel !== 0 && (this.tree.flags(n) & F_SELECTED) !== 0) this.updateSelectedcontents(sel)
  }

  /**
   * Ancestry facts about `x` and its ancestors, into qR0 (the select an
   * option child of x belongs to: the nearest ancestor select, through at
   * most one optgroup and no datalist, hr or option), qSel (the nearest
   * select) and qBits (A_*). Open elements' facts are memoized by stack
   * position, so walks stop at the first open ancestor with a current entry.
   */
  private ancestry(x: number): void {
    const t = this.tree
    const path = this.ancPath
    path.length = 0
    let r0 = 0
    let r1 = 0
    let sel = 0
    let bits = A_LAST
    let a = x
    for (; a !== 0; a = t.parent(a)) {
      const pos = this.stackPos(a)
      if (pos >= 0 && pos < this.ancValid && this.ancBits[pos] !== A_UNKNOWN) {
        r0 = this.ancR0[pos]!
        r1 = this.ancR1[pos]!
        sel = this.ancSel[pos]!
        bits = this.ancBits[pos]!
        break
      }
      path.push(a)
    }
    if (a === 0 && path.length > 0 && t.kind(path[path.length - 1]!) === DOCUMENT) bits |= A_CONNECTED
    for (let i = path.length - 1; i >= 0; i--) {
      const p = path[i]!
      if (t.kind(p) === ELEMENT && t.ns(p) === NS_HTML) {
        const id = t.id(p)
        if (id === G.SELECT) {
          r0 = r1 = sel = p
          const n = bits >>> A_SELECTS_SHIFT
          bits = (bits & ~(3 << A_SELECTS_SHIFT | A_OPTION_OR_SC_NEAR)) | (Math.min(n + 1, 2) << A_SELECTS_SHIFT) | A_LAST
        } else {
          if (id === G.DATALIST || id === G.HR || id === G.OPTION) r0 = r1 = 0
          else if (id === G.OPTGROUP) {
            r0 = r1
            r1 = 0
          }
          if (id === G.OPTION || id === G.SELECTEDCONTENT) bits |= A_OPTION_OR_SC | A_OPTION_OR_SC_NEAR
          if (t.next(p) !== 0) bits &= ~A_LAST
        }
      } else if (t.next(p) !== 0) bits &= ~A_LAST
      const pos = this.stackPos(p)
      if (pos >= 0 && (pos >= this.ancValid || this.ancBits[pos] === A_UNKNOWN)) {
        if (pos >= this.ancR0.length) {
          const len = Math.max(pos + 1, this.ancR0.length * 2)
          this.ancR0 = grow(this.ancR0, len, 0)
          this.ancR1 = grow(this.ancR1, len, 0)
          this.ancSel = grow(this.ancSel, len, 0)
          const b = new Uint8Array(len)
          b.set(this.ancBits)
          this.ancBits = b
        }
        this.ancR0[pos] = r0
        this.ancR1[pos] = r1
        this.ancSel[pos] = sel
        // Positions skipped (open elements that aren't ancestors) stay unknown.
        if (pos >= this.ancValid) {
          this.ancBits.fill(A_UNKNOWN, this.ancValid, pos)
          this.ancValid = pos + 1
        }
        this.ancBits[pos] = bits
      }
    }
    this.qR0 = r0
    this.qSel = sel
    this.qBits = bits
  }

  private selectState(sel: number): SelectState {
    let s = this.selects.get(sel)
    if (s === undefined) {
      const multiple = this.tree.findAttr(sel, this.attrId('multiple')) >= 0
      s = { moves: -1, selected: 0, multiple, displaySize: this.displaySize(sel, multiple), selectedcontents: 0, scList: null, scMoves: -1 }
      this.selects.set(sel, s)
    }
    return s
  }

  private attrId(name: string): number {
    return this.tok.attrNames.lookupString(name)
  }

  /** Next node in tree order within `root`, skipping n's descendants if `skip`. */
  private nextInTree(n: number, root: number, skip: boolean): number {
    const t = this.tree
    if (!skip && t.firstChild(n) !== 0) return t.firstChild(n)
    while (n !== root && n !== 0) {
      if (t.next(n) !== 0) return t.next(n)
      n = t.parent(n)
    }
    return 0
  }

  /** The select's list of options, in tree order, to `fn` until it returns true; returns that option or 0. */
  private findOption(sel: number, fn: (opt: number) => boolean): number {
    const t = this.tree
    let n = t.firstChild(sel)
    while (n !== 0) {
      let skip = false
      if (t.kind(n) === ELEMENT && t.ns(n) === NS_HTML) {
        const id = t.id(n)
        if (id === G.OPTION && fn(n)) return n
        if (id === G.SELECT || id === G.HR || id === G.OPTION || id === G.DATALIST) skip = true
        else if (id === G.OPTGROUP) {
          for (let p = t.parent(n); p !== sel && p !== 0; p = t.parent(p)) {
            if (t.is(p, G.OPTGROUP)) {
              skip = true
              break
            }
          }
        }
      }
      n = this.nextInTree(n, sel, skip)
    }
    return 0
  }

  private optionDisabled(opt: number): boolean {
    const t = this.tree
    const disabled = this.attrId('disabled')
    if (t.findAttr(opt, disabled) >= 0) return true
    const p = t.parent(opt)
    return p !== 0 && t.is(p, G.OPTGROUP) && t.findAttr(p, disabled) >= 0
  }

  /**
   * The selectedness setting algorithm for `sel`. `added`: an option just
   * inserted into it (0: anything else). When `added` is the last option in
   * tree order (`last`) and nothing moved since the last run, only it can
   * change the answer (docs/DESIGN.md, D5).
   */
  private selectedness(sel: number, added: number, last = false): void {
    const t = this.tree
    const s = this.selectState(sel)
    if (s.multiple) return
    if (added !== 0 && last && s.moves === t.moves) {
      if (t.flags(added) & F_SELECTED) {
        if (s.selected !== 0 && s.selected !== added) t.clearFlag(s.selected, F_SELECTED)
        s.selected = added
      } else if (s.selected === 0 && s.displaySize === 1 && !this.optionDisabled(added)) {
        t.setFlag(added, F_SELECTED)
        s.selected = added
      }
      return
    }
    let firstEnabled = 0
    let lastSelected = 0
    this.findOption(sel, (opt) => {
      if (t.flags(opt) & F_SELECTED) {
        if (lastSelected !== 0) t.clearFlag(lastSelected, F_SELECTED)
        lastSelected = opt
      }
      if (firstEnabled === 0 && !this.optionDisabled(opt)) firstEnabled = opt
      return false
    })
    if (lastSelected === 0 && firstEnabled !== 0 && s.displaySize === 1) {
      t.setFlag(firstEnabled, F_SELECTED)
      lastSelected = firstEnabled
    }
    s.selected = lastSelected
    s.moves = t.moves
  }

  private displaySize(sel: number, multiple: boolean): number {
    const i = this.tree.findAttr(sel, this.attrId('size'))
    if (i >= 0) {
      const v = this.tree.attrValue(i)
      // Rules for parsing non-negative integers.
      let p = 0
      while (p < v.length && isWs(v.charCodeAt(p)) && v.charCodeAt(p) !== 0x0d) p++
      let neg = false
      if (v[p] === '-') {
        neg = true
        p++
      } else if (v[p] === '+') p++
      const start = p
      let value = 0
      while (p < v.length && v.charCodeAt(p) >= 0x30 && v.charCodeAt(p) <= 0x39) value = Math.min(value * 10 + (v.charCodeAt(p++) - 0x30), 2 ** 31)
      if (p > start && !(neg && value !== 0)) return value
    }
    return multiple ? 4 : 1
  }

  private updateSelectedcontents(sel: number): void {
    const s = this.selectState(sel)
    if (s.multiple || s.selectedcontents === 0) return
    const t = this.tree
    let list = s.scList
    if (list === null || s.scMoves !== t.moves) {
      list = []
      for (let n = t.firstChild(sel); n !== 0; n = this.nextInTree(n, sel, false)) {
        if (t.is(n, G.SELECTEDCONTENT) && (t.flags(n) & F_SC_DISABLED) === 0) list.push(n)
      }
      s.scList = list
      s.scMoves = t.moves
    }
    for (const sc of list) this.updateSelectedcontent(sel, sc)
  }

  private updateSelectedcontent(sel: number, sc: number): void {
    const t = this.tree
    if (t.flags(sc) & F_SC_DISABLED) return
    const s = this.selectState(sel)
    const opt = s.moves === t.moves ? s.selected : this.findOption(sel, (o) => (t.flags(o) & F_SELECTED) !== 0)
    // Clearing only the clones the last update appended, none of them holding
    // an option, moves nothing anything else depends on: it is done quietly.
    const prev = this.scClones.get(sc)
    let quiet = prev === undefined ? t.firstChild(sc) === 0 : prev[0] !== -1
    if (quiet && prev !== undefined) {
      let c = t.firstChild(sc)
      for (let i = 0; i < prev.length && quiet; i++, c = t.next(c)) if (c !== prev[i]) quiet = false
      if (c !== 0) quiet = false
    }
    if (!quiet) {
      const pos = this.stackPos(sc)
      const from = pos >= 0 ? pos + 1 : 0
      if (from < this.ancValid) this.ancValid = from
    }
    while (t.firstChild(sc) !== 0) {
      if (quiet) this.removeQuietly(t.firstChild(sc))
      else t.detach(t.firstChild(sc))
    }
    // The clone roots; a leading -1 marks clones that hold an option.
    const roots: number[] = []
    this.cloneSawOption = false
    if (opt !== 0) for (let c = t.firstChild(opt); c !== 0; c = t.next(c)) {
      const r = this.cloneSubtree(c)
      t.appendChild(sc, r)
      roots.push(r)
    }
    if (this.cloneSawOption) roots.unshift(-1)
    this.scClones.set(sc, roots)
  }

  /** A deep clone of `n` (iterative: option content can be deep). */
  private cloneSubtree(n: number): number {
    const t = this.tree
    const copy = (m: number): number => {
      const k = t.kind(m)
      const c = t.alloc(k, t.ns(m), k === ELEMENT ? t.id(m) : 0)
      if (k === ELEMENT && t.ns(m) === NS_HTML && t.id(m) === G.OPTION) this.cloneSawOption = true
      t.setFlag(c, t.flags(m))
      t.setData(c, t.d0(m), t.d1(m))
      if (k === TEXT && (t.flags(m) & F_STR) !== 0) t.setData(c, t.str(t.strs[t.d0(m)]!), 0)
      if (k === ELEMENT && t.is(m, G.TEMPLATE)) {
        const frag = t.alloc(FRAGMENT, 0, 0)
        work.push([t.contents(m), frag])
      }
      return c
    }
    const work: [number, number][] = []
    const root = copy(n)
    if (t.kind(n) === ELEMENT) work.push([n, root])
    while (work.length) {
      const [from, to] = work.pop()!
      for (let k = t.firstChild(from); k !== 0; k = t.next(k)) {
        const c = copy(k)
        t.appendChild(to, c)
        if (t.kind(k) === ELEMENT) work.push([k, c])
      }
    }
    return root
  }

  // ---- Insertion modes ----

  private initial(k: number): boolean {
    const t = this.tree
    if (k === COMMENT) return this.insertComment(t.root), false
    if (k === PI) return this.insertPI(t.root), false
    if (k === DOCTYPE) {
      this.insertDoctype()
      if (this.doctypeIsQuirks()) this.quirks = 1
      else if (this.doctypeIsLimitedQuirks()) this.quirks = 2
      this.mode = BEFORE_HTML
      return false
    }
    this.quirks = 1
    this.mode = BEFORE_HTML
    return true
  }

  private doctypeIsQuirks(): boolean {
    const tok = this.tok
    if (tok.forceQuirks || tok.doctypeName !== 'html') return true
    const pub = tok.publicId?.toLowerCase()
    const sys = tok.systemId?.toLowerCase()
    if (pub === '-//w3o//dtd w3 html strict 3.0//en//' || pub === '-/w3c/dtd html 4.0 transitional/en' || pub === 'html') return true
    if (sys === 'http://www.ibm.com/data/dtd/v11/ibmxhtml1-transitional.dtd') return true
    if (pub === undefined) return false
    for (const p of QUIRKS_PUBLIC_PREFIXES) if (pub.startsWith(p)) return true
    return sys === undefined && (pub.startsWith('-//w3c//dtd html 4.01 frameset//') || pub.startsWith('-//w3c//dtd html 4.01 transitional//'))
  }

  private doctypeIsLimitedQuirks(): boolean {
    const tok = this.tok
    const pub = tok.publicId?.toLowerCase()
    if (pub === undefined) return false
    if (pub.startsWith('-//w3c//dtd xhtml 1.0 frameset//') || pub.startsWith('-//w3c//dtd xhtml 1.0 transitional//')) return true
    return tok.systemId !== null && (pub.startsWith('-//w3c//dtd html 4.01 frameset//') || pub.startsWith('-//w3c//dtd html 4.01 transitional//'))
  }

  private beforeHtml(k: number): boolean {
    const t = this.tree
    if (k === DOCTYPE) return false
    if (k === COMMENT) return this.insertComment(t.root), false
    if (k === PI) return this.insertPI(t.root), false
    const id = this.tok.nameId
    if (k === START_TAG && id === G.HTML) {
      const n = this.createElement(NS_HTML)
      this.attach(t.root, n, 0)
      this.htmlEl = n
      this.push(n)
      this.mode = BEFORE_HEAD
      return false
    }
    if (k === END_TAG && id !== G.HEAD && id !== G.BODY && id !== G.HTML && id !== G.BR) return false
    this.beforeHtmlAnythingElse()
    return true
  }

  private beforeHtmlAnythingElse(): void {
    const t = this.tree
    const n = this.createHtmlElementNamed(G.HTML)
    this.attach(t.root, n, 0)
    this.htmlEl = n
    this.push(n)
    this.mode = BEFORE_HEAD
  }

  private beforeHead(k: number): boolean {
    if (k === COMMENT) return this.insertComment(0), false
    if (k === PI) return this.insertPI(0), false
    if (k === DOCTYPE) return false
    const id = this.tok.nameId
    if (k === START_TAG) {
      if (id === G.HTML) return this.inBody(k)
      if (id === G.HEAD) {
        this.headEl = this.insertHtmlElement()
        this.mode = IN_HEAD
        return false
      }
    } else if (k === END_TAG && id !== G.HEAD && id !== G.BODY && id !== G.HTML && id !== G.BR) return false
    this.headEl = this.insertHtmlElementNamed(G.HEAD)
    this.mode = IN_HEAD
    return true
  }

  private inHead(k: number): boolean {
    if (k === COMMENT) return this.insertComment(0), false
    if (k === PI) return this.insertPI(0), false
    if (k === DOCTYPE) return false
    const tok = this.tok
    const id = tok.nameId
    if (k === START_TAG) {
      switch (id) {
        case G.HTML:
          return this.inBody(k)
        case G.BASE:
        case G.BASEFONT:
        case G.BGSOUND:
        case G.LINK:
        case G.META:
          this.insertHtmlElement()
          this.pop()
          return false
        case G.TITLE:
          this.genericText(RCDATA)
          return false
        case G.NOSCRIPT:
          if (!this.scripting) {
            this.insertHtmlElement()
            this.mode = IN_HEAD_NOSCRIPT
            return false
          }
          this.genericText(RAWTEXT)
          return false
        case G.NOFRAMES:
        case G.STYLE:
          this.genericText(RAWTEXT)
          return false
        case G.SCRIPT:
          this.genericText(SCRIPT_DATA)
          return false
        case G.TEMPLATE:
          this.startTemplate()
          return false
        case G.HEAD:
          return false
      }
    } else if (k === END_TAG) {
      switch (id) {
        case G.HEAD:
          this.pop()
          this.mode = AFTER_HEAD
          return false
        case G.BODY:
        case G.HTML:
        case G.BR:
          break
        case G.TEMPLATE:
          this.endTemplate()
          return false
        default:
          return false
      }
    }
    this.pop()
    this.mode = AFTER_HEAD
    return true
  }

  private startTemplate(): void {
    this.pushMarker()
    this.framesetOk = false
    this.mode = IN_TEMPLATE
    this.tmodes.push(IN_TEMPLATE)
    const t = this.tree
    const n = this.createElement(NS_HTML)
    // The insertion location is computed before the template is pushed (after
    // that, the appropriate place would be inside its contents).
    this.place(0)
    const parent = this.insParent
    let ref = this.insRef
    this.push(n)
    // A removed or replaced template is never inserted (it has no children, only contents).
    if (this.san !== null && ((t.flags(n) & (F_SAN_REMOVE | F_SAN_REPLACE)) !== 0 || !this.sanitizedInsert(n))) return
    if (this.tok.attrCount > 0) {
      const i = t.findAttr(n, this.attrId('for'))
      if (i >= 0) this.preparePatching(parent, n, t.attrValue(i))
    }
    if (ref !== 0 && t.parent(ref) !== parent) ref = 0
    this.attach(parent, n, ref)
  }

  /**
   * Content patching (<template for>): finds the marker processing
   * instructions named `name` under `scope`; the template's contents then go
   * there instead of into its template contents.
   */
  private preparePatching(scope: number, template: number, name: string): void {
    if (name === '') return
    const t = this.tree
    if (!this.fragment && t.is(scope, G.BODY) && t.parent(scope) === this.htmlEl) scope = this.htmlEl
    const count = this.markerCount.get(name) ?? 0
    if (count === 0) return
    // A search resumes after the last node the previous one looked at, when
    // no marker of that name was inserted and nothing moved since: every node
    // before it was looked at then (docs/DESIGN.md, "Content patching").
    let scans = this.markerScan.get(scope)
    if (scans === undefined) this.markerScan.set(scope, (scans = new Map()))
    const scan = scans.get(name)
    let n = t.firstChild(scope)
    if (scan !== undefined && scan[1] === count && scan[2] === t.moves && (t.flags(scan[0]) & F_GONE) === 0) n = this.nextInTree(scan[0], scope, false)
    let start = 0
    let end = 0
    let last = 0
    for (; n !== 0; last = n, n = this.nextInTree(n, scope, false)) {
      if (t.kind(n) !== K_PI || pseudoAttribute(this.piData(n), 'name') !== name) continue
      const target = this.piTarget(n)
      if (target === 'marker') {
        start = end = n
        break
      }
      if (target === 'start') {
        start = n
        let nesting = 0
        for (let sib = t.next(n); sib !== 0; sib = t.next(sib)) {
          if (t.kind(sib) !== K_PI) continue
          const st = this.piTarget(sib)
          if (st === 'start') nesting++
          else if (st === 'end') {
            if (nesting === 0) {
              end = sib
              break
            }
            nesting--
          }
        }
        break
      }
    }
    if (last !== 0) scans.set(name, [last, count, t.moves])
    if (start === 0) return
    this.patches.set(template, [t.parent(start), start, end])
    if (start === end) return
    this.ancValid = 0
    for (let n = t.next(start); n !== 0 && n !== end; ) {
      const next = t.next(n)
      if (this.inert(n)) this.removeQuietly(n)
      else t.detach(n)
      n = next
    }
  }

  /**
   * Whether removing `n` changes nothing tree.moves guards or the stack
   * relies on: no open element, and no element the select steps look at.
   */
  private inert(n: number): boolean {
    const t = this.tree
    for (let m = n; m !== 0; m = this.nextInTree(m, n, false)) {
      if (t.kind(m) !== ELEMENT) continue
      if (this.onStack(m)) return false
      if (t.ns(m) === NS_HTML) {
        const id = t.id(m)
        if (id === G.SELECT || id === G.OPTION || id === G.OPTGROUP || id === G.DATALIST || id === G.HR || id === G.SELECTEDCONTENT) return false
      }
    }
    return true
  }

  /** Detaches `n` without counting a move (see inert()), marking its subtree F_GONE. */
  private removeQuietly(n: number): void {
    const t = this.tree
    for (let m = n; m !== 0; m = this.nextInTree(m, n, false)) t.setFlag(m, F_GONE)
    t.detach(n, true)
  }

  private piTarget(n: number): string {
    return this.tree.strs[this.tree.d0(n)]!
  }

  private piData(n: number): string {
    return this.tree.strs[this.tree.d0(n) + 1]!
  }

  private endTemplate(): void {
    if (!this.hasTemplateOnStack()) return
    this.generateImpliedEndTagsThoroughly()
    if (this.patches.size > 0) {
      const t = this.tree
      const n = this.stNode[this.topHtml(G.TEMPLATE)]!
      const patch = this.patches.get(n)
      if (patch !== undefined) {
        // Leaf processing instructions: removing them moves nothing tree.moves guards.
        this.removeQuietly(patch[1])
        if (patch[2] !== 0) this.removeQuietly(patch[2])
        this.patches.delete(n)
      }
    }
    this.popUntil(G.TEMPLATE)
    this.clearFormattingToMarker()
    this.tmodes.pop()
    this.resetInsertionMode()
  }

  private genericText(state: number): void {
    this.insertHtmlElement()
    this.tok.state = state
    this.origMode = this.mode
    this.mode = TEXT_MODE
  }

  private inHeadNoscript(k: number): boolean {
    if (k === DOCTYPE) return false
    if (k === COMMENT || k === PI) return this.inHead(k)
    const id = this.tok.nameId
    if (k === START_TAG) {
      switch (id) {
        case G.HTML:
          return this.inBody(k)
        case G.BASEFONT:
        case G.BGSOUND:
        case G.LINK:
        case G.META:
        case G.NOFRAMES:
        case G.STYLE:
          return this.inHead(k)
        case G.HEAD:
        case G.NOSCRIPT:
          return false
      }
    } else if (k === END_TAG) {
      if (id === G.NOSCRIPT) {
        this.pop()
        this.mode = IN_HEAD
        return false
      }
      if (id !== G.BR) return false
    }
    this.pop()
    this.mode = IN_HEAD
    return true
  }

  private afterHead(k: number): boolean {
    if (k === COMMENT) return this.insertComment(0), false
    if (k === PI) return this.insertPI(0), false
    if (k === DOCTYPE) return false
    const id = this.tok.nameId
    if (k === START_TAG) {
      switch (id) {
        case G.HTML:
          return this.inBody(k)
        case G.BODY:
          this.insertHtmlElement()
          this.framesetOk = false
          this.mode = IN_BODY
          return false
        case G.FRAMESET:
          this.insertHtmlElement()
          this.mode = IN_FRAMESET
          return false
        case G.BASE:
        case G.BASEFONT:
        case G.BGSOUND:
        case G.LINK:
        case G.META:
        case G.NOFRAMES:
        case G.SCRIPT:
        case G.STYLE:
        case G.TEMPLATE:
        case G.TITLE: {
          const head = this.headEl
          this.push(head)
          const r = this.inHead(k)
          this.removeFromStack(head)
          return r
        }
        case G.HEAD:
          return false
      }
    } else if (k === END_TAG) {
      if (id === G.TEMPLATE) return this.inHead(k)
      if (id !== G.BODY && id !== G.HTML && id !== G.BR) return false
    }
    this.insertHtmlElementNamed(G.BODY)
    this.framesetOk = true
    this.mode = IN_BODY
    return true
  }

  private inBody(k: number): boolean {
    switch (k) {
      case START_TAG:
        return this.bodyStartTag()
      case END_TAG:
        return this.bodyEndTag()
      case COMMENT:
        this.insertComment(0)
        return false
      case PI:
        this.insertPI(0)
        return false
      case EOF:
        if (this.tmodes.length > 0) return this.inTemplate(k)
        this.stop()
        return false
    }
    return false
  }

  private bodyStartTag(): boolean {
    const tok = this.tok
    const t = this.tree
    let id = tok.nameId
    switch (id < G.KNOWN_TAGS ? G.BODY_START[id] : G.B_OTHER) {
      case G.B_HTML:
        if (!this.hasTemplateOnStack()) this.mergeAttrs(this.stNode[0]!)
        return false
      case G.B_HEAD_RULES:
        return this.inHead(START_TAG)
      case G.B_BODY:
        if (this.stLen < 2 || !t.is(this.stNode[1]!, G.BODY) || this.hasTemplateOnStack()) return false
        this.framesetOk = false
        this.mergeAttrs(this.stNode[1]!)
        return false
      case G.B_FRAMESET:
        if (this.stLen < 2 || !t.is(this.stNode[1]!, G.BODY) || !this.framesetOk) return false
        t.detach(this.stNode[1]!)
        this.ancValid = 0
        while (this.stLen > 1) this.pop()
        this.insertHtmlElement()
        this.mode = IN_FRAMESET
        return false
      case G.B_BLOCK:
        this.closePInButtonScope()
        this.insertHtmlElement()
        return false
      case G.B_HEADING:
        this.closePInButtonScope()
        if (this.stMask[this.stLen - 1]! & (1 << C_HEADING)) this.pop()
        this.insertHtmlElement()
        return false
      case G.B_PRE:
        this.closePInButtonScope()
        this.insertHtmlElement()
        this.skipLF = true
        this.framesetOk = false
        return false
      case G.B_FORM: {
        const tmpl = this.parsingTemplateContents()
        if (this.formEl !== 0 && !tmpl) return false
        this.closePInButtonScope()
        const n = this.insertHtmlElement()
        if (!tmpl) this.formEl = n
        return false
      }
      case G.B_LI:
      case G.B_DD_DT: {
        this.framesetOk = false
        const p = this.chainTop[C_LI_STOP]!
        if (p >= 0) {
          const n = this.stNode[p]!
          const nid = t.ns(n) === NS_HTML ? t.id(n) : -1
          if (id === G.LI ? nid === G.LI : nid === G.DD || nid === G.DT) {
            this.generateImpliedEndTags(nid)
            this.popUntil(nid)
          }
        }
        this.closePInButtonScope()
        this.insertHtmlElement()
        return false
      }
      case G.B_PLAINTEXT:
        this.closePInButtonScope()
        this.insertHtmlElement()
        tok.state = PLAINTEXT
        return false
      case G.B_BUTTON:
        if (this.inScope(G.BUTTON)) {
          this.generateImpliedEndTags(-1)
          this.popUntil(G.BUTTON)
        }
        this.reconstructFormatting()
        this.insertHtmlElement()
        this.framesetOk = false
        return false
      case G.B_A: {
        const p = this.lastFormatting(G.A)
        if (p >= 0) {
          const e = this.afNode[p]!
          if (!this.adoptionAgency(G.A)) this.anyOtherEndTag()
          const j = this.listPos(e)
          if (j >= 0) this.removeFromListAt(j)
          this.removeFromStack(e)
        }
        this.reconstructFormatting()
        this.pushFormatting(this.insertHtmlElement())
        return false
      }
      case G.B_FORMATTING:
        this.reconstructFormatting()
        this.pushFormatting(this.insertHtmlElement())
        return false
      case G.B_NOBR:
        this.reconstructFormatting()
        if (this.inScope(G.NOBR)) {
          if (!this.adoptionAgency(G.NOBR)) this.anyOtherEndTag()
          this.reconstructFormatting()
        }
        this.pushFormatting(this.insertHtmlElement())
        return false
      case G.B_APPLET:
        this.reconstructFormatting()
        this.insertHtmlElement()
        this.pushMarker()
        this.framesetOk = false
        return false
      case G.B_TABLE:
        if (this.quirks !== 1) this.closePInButtonScope()
        this.insertHtmlElement()
        this.framesetOk = false
        this.mode = IN_TABLE
        return false
      case G.B_VOID:
        this.reconstructFormatting()
        this.insertHtmlElement()
        this.pop()
        this.framesetOk = false
        return false
      case G.B_INPUT: {
        if (this.context !== 0 && t.is(this.context, G.SELECT)) return false
        if (this.inScope(G.SELECT)) this.popUntil(G.SELECT)
        this.reconstructFormatting()
        this.insertHtmlElement()
        this.pop()
        const type = this.tokenAttrValue('type')
        if (type === null || type.toLowerCase() !== 'hidden') this.framesetOk = false
        return false
      }
      case G.B_PARAM:
        this.insertHtmlElement()
        this.pop()
        return false
      case G.B_HR:
        this.closePInButtonScope()
        if (this.inScope(G.SELECT)) this.generateImpliedEndTags(-1)
        this.insertHtmlElement()
        this.pop()
        this.framesetOk = false
        return false
      case G.B_IMAGE:
        tok.nameId = id = G.IMG
        return this.bodyStartTag()
      case G.B_TEXTAREA:
        this.insertHtmlElement()
        this.skipLF = true
        tok.state = RCDATA
        this.origMode = this.mode
        this.framesetOk = false
        this.mode = TEXT_MODE
        return false
      case G.B_XMP:
        this.closePInButtonScope()
        this.reconstructFormatting()
        this.framesetOk = false
        this.genericText(RAWTEXT)
        return false
      case G.B_IFRAME:
        this.framesetOk = false
        this.genericText(RAWTEXT)
        return false
      case G.B_NOEMBED:
        this.genericText(RAWTEXT)
        return false
      case G.B_NOSCRIPT:
        if (this.scripting) {
          this.genericText(RAWTEXT)
          return false
        }
        break
      case G.B_SELECT:
        if (this.context !== 0 && t.is(this.context, G.SELECT)) return false
        if (this.inScope(G.SELECT)) {
          this.popUntil(G.SELECT)
          return false
        }
        this.reconstructFormatting()
        this.insertHtmlElement()
        this.framesetOk = false
        return false
      case G.B_OPTION:
        if (this.inScope(G.SELECT)) this.generateImpliedEndTags(G.OPTGROUP)
        else if (this.currentIs(G.OPTION)) this.pop()
        this.reconstructFormatting()
        this.insertHtmlElement()
        return false
      case G.B_OPTGROUP:
        if (this.inScope(G.SELECT)) this.generateImpliedEndTags(-1)
        else if (this.currentIs(G.OPTION)) this.pop()
        this.reconstructFormatting()
        this.insertHtmlElement()
        return false
      case G.B_RB_RTC:
        if (this.inScope(G.RUBY)) this.generateImpliedEndTags(-1)
        this.insertHtmlElement()
        return false
      case G.B_RP_RT:
        if (this.inScope(G.RUBY)) this.generateImpliedEndTags(G.RTC)
        this.insertHtmlElement()
        return false
      case G.B_MATH:
      case G.B_SVG:
        this.reconstructFormatting()
        this.insertForeignElement(id === G.MATH ? NS_MATH : NS_SVG)
        if (tok.selfClosing) this.pop()
        return false
      case G.B_IGNORE:
        return false
    }
    this.reconstructFormatting()
    this.insertHtmlElement()
    return false
  }

  /**
   * Adds the token's attributes that `n` (the html or body element) doesn't
   * have yet. With a sanitizer, attributes it doesn't allow are skipped, and
   * removed ones don't count as present. Records are appended in place, into
   * room reserved by doubling, so each attribute costs O(1) (D4).
   */
  private mergeAttrs(n: number): void {
    const tok = this.tok
    const count = tok.attrCount
    if (count === 0) return
    const t = this.tree
    let set = this.mergeSets.get(n)
    if (set === undefined) {
      set = new Set()
      for (let i = t.attrStart(n), e = i + t.attrLength(n); i < e; i++) if ((t.attrFlags(i) & A_REMOVED) === 0) set.add(t.attrId(i))
      this.mergeSets.set(n, set)
    }
    let start = t.attrStart(n)
    let len = t.attrLength(n)
    let cap = this.mergeCap.get(n) ?? len
    for (let i = 0; i < count; i++) {
      const s = i * TOK_STRIDE
      const id = tok.attrs[s]!
      if (set.has(id)) continue
      if (len === cap) {
        cap = Math.max(4, cap * 2)
        const first = t.allocAttrs(cap)
        t.attrs.copyWithin(first * ATTR_STRIDE, start * ATTR_STRIDE, (start + len) * ATTR_STRIDE)
        start = first
      }
      const r = (start + len) * ATTR_STRIDE
      const at = t.attrs
      at[r] = id
      const d = tok.attrs[s + 3]!
      if (d > 0) {
        at[r + 1] = t.str(tok.attrValues[d - 1]!)
        at[r + 2] = 0
        at[r + 3] = A_STR
      } else {
        at[r + 1] = tok.attrs[s + 1]!
        at[r + 2] = tok.attrs[s + 2]!
        at[r + 3] = d === RAW_VALUE ? A_RAW : d === REFS_VALUE ? A_REFS : 0
      }
      t.setData(n, start, len + 1)
      if (this.san !== null && !this.san.attribute(t, n, start + len)) {
        t.setData(n, start, len)
        continue
      }
      set.add(id)
      len++
    }
    t.setData(n, start, len)
    this.mergeCap.set(n, cap)
  }

  private bodyEndTag(): boolean {
    const id = this.tok.nameId
    switch (id < G.KNOWN_TAGS ? G.BODY_END[id] : G.E_OTHER) {
      case G.E_TEMPLATE:
        return this.inHead(END_TAG)
      case G.E_BODY:
        if (!this.inScope(G.BODY)) return false
        this.mode = AFTER_BODY
        return false
      case G.E_HTML:
        if (!this.inScope(G.BODY)) return false
        this.mode = AFTER_BODY
        return true
      case G.E_BLOCK:
        if (!this.inScope(id)) return false
        this.generateImpliedEndTags(-1)
        this.popUntil(id)
        return false
      case G.E_FORM:
        if (!this.parsingTemplateContents()) {
          const node = this.formEl
          this.formEl = 0
          if (node === 0 || !this.nodeInScope(node)) return false
          this.generateImpliedEndTags(-1)
          this.removeFromStack(node)
        } else {
          if (!this.inScope(G.FORM)) return false
          this.generateImpliedEndTags(-1)
          this.popUntil(G.FORM)
        }
        return false
      case G.E_P:
        if (!this.inScope(G.P, C_BUTTON)) this.insertHtmlElementNamed(G.P)
        this.closeP()
        return false
      case G.E_LI:
        if (!this.inScope(G.LI, C_LIST)) return false
        this.generateImpliedEndTags(G.LI)
        this.popUntil(G.LI)
        return false
      case G.E_DD_DT:
        if (!this.inScope(id)) return false
        this.generateImpliedEndTags(id)
        this.popUntil(id)
        return false
      case G.E_HEADING:
        if (!this.headingInScope()) return false
        this.generateImpliedEndTags(-1)
        this.popUntilHeading()
        return false
      case G.E_FORMATTING:
        if (!this.adoptionAgency(id)) this.anyOtherEndTag()
        return false
      case G.E_APPLET:
        if (!this.inScope(id)) return false
        this.generateImpliedEndTags(-1)
        this.popUntil(id)
        this.clearFormattingToMarker()
        return false
      case G.E_BR:
        // As a "br" start tag with no attributes.
        this.reconstructFormatting()
        this.insertHtmlElementNamed(G.BR)
        this.pop()
        this.framesetOk = false
        return false
    }
    this.anyOtherEndTag()
    return false
  }

  /** "Any other end tag" in body: the topmost same-name HTML element, unless a special element is above it. */
  private anyOtherEndTag(): void {
    const id = this.tok.nameId
    const p = this.topHtml(id)
    if (p < 0 || p < this.chainTop[C_SPECIAL]!) return
    const n = this.stNode[p]!
    const t = this.tree
    // Generate implied end tags, except for elements with the token's name.
    for (;;) {
      const c = this.current()
      if (c === n || t.ns(c) !== NS_HTML) break
      const cid = t.id(c)
      if (cid === id || (G.category(cid) & G.IMPLIED_END) === 0) break
      this.pop()
    }
    this.popUntilNode(n)
  }

  private textMode(k: number): boolean {
    if (k === EOF) {
      this.pop()
      this.mode = this.origMode
      return true
    }
    if (k === END_TAG) {
      this.pop()
      this.mode = this.origMode
    }
    return false
  }

  private inTable(k: number): boolean {
    const tok = this.tok
    const id = tok.nameId
    switch (k) {
      case COMMENT:
        this.insertComment(0)
        return false
      case PI:
        this.insertPI(0)
        return false
      case DOCTYPE:
        return false
      case EOF:
        return this.inBody(k)
      case START_TAG:
        switch (id) {
          case G.CAPTION:
            this.clearStackToTableContext()
            this.pushMarker()
            this.insertHtmlElement()
            this.mode = IN_CAPTION
            return false
          case G.COLGROUP:
            this.clearStackToTableContext()
            this.insertHtmlElement()
            this.mode = IN_COLUMN_GROUP
            return false
          case G.COL:
            this.clearStackToTableContext()
            this.insertHtmlElementNamed(G.COLGROUP)
            this.mode = IN_COLUMN_GROUP
            return true
          case G.TBODY:
          case G.TFOOT:
          case G.THEAD:
            this.clearStackToTableContext()
            this.insertHtmlElement()
            this.mode = IN_TABLE_BODY
            return false
          case G.TD:
          case G.TH:
          case G.TR:
            this.clearStackToTableContext()
            this.insertHtmlElementNamed(G.TBODY)
            this.mode = IN_TABLE_BODY
            return true
          case G.TABLE:
            if (!this.inTableScope(G.TABLE)) return false
            this.popUntil(G.TABLE)
            this.resetInsertionMode()
            return true
          case G.STYLE:
          case G.SCRIPT:
          case G.TEMPLATE:
            return this.inHead(k)
          case G.INPUT: {
            const type = this.tokenAttrValue('type')
            if (type === null || type.toLowerCase() !== 'hidden') break
            this.insertHtmlElement()
            this.pop()
            return false
          }
          case G.FORM: {
            const tmpl = this.parsingTemplateContents()
            if (this.formEl !== 0 && !tmpl) return false
            const n = this.insertHtmlElement()
            if (!tmpl) this.formEl = n
            this.pop()
            return false
          }
        }
        break
      case END_TAG:
        switch (id) {
          case G.TABLE:
            if (!this.inTableScope(G.TABLE)) return false
            this.popUntil(G.TABLE)
            this.resetInsertionMode()
            return false
          case G.BODY:
          case G.CAPTION:
          case G.COL:
          case G.COLGROUP:
          case G.HTML:
          case G.TBODY:
          case G.TD:
          case G.TFOOT:
          case G.TH:
          case G.THEAD:
          case G.TR:
            return false
          case G.TEMPLATE:
            return this.inHead(k)
        }
        break
    }
    this.foster = true
    const r = this.inBody(k)
    this.foster = false
    return r
  }

  private clearStackToTableContext(): void {
    while ((this.stMask[this.stLen - 1]! & (1 << C_TABLE)) === 0) this.pop()
  }

  private clearStackToTableBodyContext(): void {
    const t = this.tree
    for (;;) {
      const n = this.current()
      if (t.ns(n) === NS_HTML) {
        const id = t.id(n)
        if (id === G.TBODY || id === G.TFOOT || id === G.THEAD || id === G.TEMPLATE || id === G.HTML) return
      }
      this.pop()
    }
  }

  private clearStackToTableRowContext(): void {
    const t = this.tree
    for (;;) {
      const n = this.current()
      if (t.ns(n) === NS_HTML) {
        const id = t.id(n)
        if (id === G.TR || id === G.TEMPLATE || id === G.HTML) return
      }
      this.pop()
    }
  }

  /** "In table text", anything else: flush the pending character runs, then reprocess. */
  private inTableText(): boolean {
    const src = this.src, cs = this.cs, ce = this.ce, isInput = this.srcIsInput, rawRef = this.rawRef, rawS = this.rawS, rawE = this.rawE
    for (let k = 0; k < this.pendCount; k++) {
      this.src = this.pendSrc[k]!
      this.srcIsInput = (this.pendFlags[k]! & 1) !== 0
      this.rawRef = (this.pendFlags[k]! & 2) !== 0
      if (this.rawRef) {
        this.cs = 0
        this.ce = this.src.length
        this.rawS = this.pendS[k]!
        this.rawE = this.pendE[k]!
      } else {
        this.cs = this.pendS[k]!
        this.ce = this.pendE[k]!
      }
      if (this.pendNonWs) {
        this.foster = true
        this.bodyChars(false)
        this.foster = false
      } else this.insertChars(this.cs, this.ce)
    }
    this.src = src
    this.cs = cs
    this.ce = ce
    this.srcIsInput = isInput
    this.rawRef = rawRef
    this.rawS = rawS
    this.rawE = rawE
    this.pendCount = 0
    this.mode = this.origMode
    return true
  }

  private inCaption(k: number): boolean {
    const id = this.tok.nameId
    if (k === END_TAG && id === G.CAPTION) {
      this.closeCaption()
      return false
    }
    if (
      (k === START_TAG &&
        (id === G.CAPTION || id === G.COL || id === G.COLGROUP || id === G.TBODY || id === G.TD || id === G.TFOOT ||
          id === G.TH || id === G.THEAD || id === G.TR)) ||
      (k === END_TAG && id === G.TABLE)
    ) return this.closeCaption()
    if (
      k === END_TAG &&
      (id === G.BODY || id === G.COL || id === G.COLGROUP || id === G.HTML || id === G.TBODY || id === G.TD ||
        id === G.TFOOT || id === G.TH || id === G.THEAD || id === G.TR)
    ) return false
    return this.inBody(k)
  }

  /** Closes the caption; true if it was in table scope (the token is then reprocessed). */
  private closeCaption(): boolean {
    if (!this.inTableScope(G.CAPTION)) return false
    this.generateImpliedEndTags(-1)
    this.popUntil(G.CAPTION)
    this.clearFormattingToMarker()
    this.mode = IN_TABLE
    return true
  }

  private inColumnGroup(k: number): boolean {
    const id = this.tok.nameId
    switch (k) {
      case COMMENT:
        this.insertComment(0)
        return false
      case PI:
        this.insertPI(0)
        return false
      case DOCTYPE:
        return false
      case START_TAG:
        if (id === G.HTML) return this.inBody(k)
        if (id === G.COL) {
          this.insertHtmlElement()
          this.pop()
          return false
        }
        if (id === G.TEMPLATE) return this.inHead(k)
        break
      case END_TAG:
        if (id === G.COLGROUP) {
          if (this.currentIs(G.COLGROUP)) {
            this.pop()
            this.mode = IN_TABLE
          }
          return false
        }
        if (id === G.COL) return false
        if (id === G.TEMPLATE) return this.inHead(k)
        break
      case EOF:
        return this.inBody(k)
    }
    if (!this.currentIs(G.COLGROUP)) return false
    this.pop()
    this.mode = IN_TABLE
    return true
  }

  private inTableBody(k: number): boolean {
    const id = this.tok.nameId
    if (k === START_TAG) {
      switch (id) {
        case G.TR:
          this.clearStackToTableBodyContext()
          this.insertHtmlElement()
          this.mode = IN_ROW
          return false
        case G.TH:
        case G.TD:
          this.clearStackToTableBodyContext()
          this.insertHtmlElementNamed(G.TR)
          this.mode = IN_ROW
          return true
        case G.CAPTION:
        case G.COL:
        case G.COLGROUP:
        case G.TBODY:
        case G.TFOOT:
        case G.THEAD:
          return this.leaveTableBody()
      }
    } else if (k === END_TAG) {
      switch (id) {
        case G.TBODY:
        case G.TFOOT:
        case G.THEAD:
          if (!this.inTableScope(id)) return false
          this.clearStackToTableBodyContext()
          this.pop()
          this.mode = IN_TABLE
          return false
        case G.TABLE:
          return this.leaveTableBody()
        case G.BODY:
        case G.CAPTION:
        case G.COL:
        case G.COLGROUP:
        case G.HTML:
        case G.TD:
        case G.TH:
        case G.TR:
          return false
      }
    }
    return this.inTable(k)
  }

  private leaveTableBody(): boolean {
    if (!this.inTableScope(G.TBODY) && !this.inTableScope(G.THEAD) && !this.inTableScope(G.TFOOT)) return false
    this.clearStackToTableBodyContext()
    this.pop()
    this.mode = IN_TABLE
    return true
  }

  private inRow(k: number): boolean {
    const id = this.tok.nameId
    if (k === START_TAG) {
      switch (id) {
        case G.TH:
        case G.TD:
          this.clearStackToTableRowContext()
          this.insertHtmlElement()
          this.mode = IN_CELL
          this.pushMarker()
          return false
        case G.CAPTION:
        case G.COL:
        case G.COLGROUP:
        case G.TBODY:
        case G.TFOOT:
        case G.THEAD:
        case G.TR:
          return this.leaveRow()
      }
    } else if (k === END_TAG) {
      switch (id) {
        case G.TR:
          if (!this.inTableScope(G.TR)) return false
          this.clearStackToTableRowContext()
          this.pop()
          this.mode = IN_TABLE_BODY
          return false
        case G.TABLE:
          return this.leaveRow()
        case G.TBODY:
        case G.TFOOT:
        case G.THEAD:
          if (!this.inTableScope(id)) return false
          return this.leaveRow()
        case G.BODY:
        case G.CAPTION:
        case G.COL:
        case G.COLGROUP:
        case G.HTML:
        case G.TD:
        case G.TH:
          return false
      }
    }
    return this.inTable(k)
  }

  private leaveRow(): boolean {
    if (!this.inTableScope(G.TR)) return false
    this.clearStackToTableRowContext()
    this.pop()
    this.mode = IN_TABLE_BODY
    return true
  }

  private inCell(k: number): boolean {
    const id = this.tok.nameId
    if (k === END_TAG) {
      switch (id) {
        case G.TD:
        case G.TH:
          if (!this.inTableScope(id)) return false
          this.generateImpliedEndTags(-1)
          this.popUntil(id)
          this.clearFormattingToMarker()
          this.mode = IN_ROW
          return false
        case G.BODY:
        case G.CAPTION:
        case G.COL:
        case G.COLGROUP:
        case G.HTML:
          return false
        case G.TABLE:
        case G.TBODY:
        case G.TFOOT:
        case G.THEAD:
        case G.TR:
          if (!this.inTableScope(id)) return false
          this.closeCell()
          return true
      }
    } else if (
      k === START_TAG &&
      (id === G.CAPTION || id === G.COL || id === G.COLGROUP || id === G.TBODY || id === G.TD || id === G.TFOOT ||
        id === G.TH || id === G.THEAD || id === G.TR)
    ) {
      if (!this.inTableScope(G.TD) && !this.inTableScope(G.TH)) return false
      this.closeCell()
      return true
    }
    return this.inBody(k)
  }

  private closeCell(): void {
    this.generateImpliedEndTags(-1)
    const t = this.tree
    while (this.stLen > 0) {
      const n = this.current()
      this.pop()
      if (t.is(n, G.TD) || t.is(n, G.TH)) break
    }
    this.clearFormattingToMarker()
    this.mode = IN_ROW
  }

  private inTemplate(k: number): boolean {
    const id = this.tok.nameId
    switch (k) {
      case COMMENT:
      case PI:
      case DOCTYPE:
        return this.inBody(k)
      case START_TAG:
        switch (id) {
          case G.BASE:
          case G.BASEFONT:
          case G.BGSOUND:
          case G.LINK:
          case G.META:
          case G.NOFRAMES:
          case G.SCRIPT:
          case G.STYLE:
          case G.TEMPLATE:
          case G.TITLE:
            return this.inHead(k)
          case G.CAPTION:
          case G.COLGROUP:
          case G.TBODY:
          case G.TFOOT:
          case G.THEAD:
            return this.switchTemplateMode(IN_TABLE)
          case G.COL:
            return this.switchTemplateMode(IN_COLUMN_GROUP)
          case G.TR:
            return this.switchTemplateMode(IN_TABLE_BODY)
          case G.TD:
          case G.TH:
            return this.switchTemplateMode(IN_ROW)
          default:
            return this.switchTemplateMode(IN_BODY)
        }
      case END_TAG:
        if (id === G.TEMPLATE) return this.inHead(k)
        return false
      case EOF:
        if (!this.hasTemplateOnStack()) {
          this.stop()
          return false
        }
        this.popUntil(G.TEMPLATE)
        this.clearFormattingToMarker()
        this.tmodes.pop()
        this.resetInsertionMode()
        return true
    }
    return false
  }

  private switchTemplateMode(m: number): boolean {
    this.tmodes[this.tmodes.length - 1] = m
    this.mode = m
    return true
  }

  private afterBody(k: number): boolean {
    switch (k) {
      case COMMENT:
        this.insertComment(this.stNode[0]!)
        return false
      case PI:
        this.insertPI(this.stNode[0]!)
        return false
      case DOCTYPE:
        return false
      case START_TAG:
        if (this.tok.nameId === G.HTML) return this.inBody(k)
        break
      case END_TAG:
        if (this.tok.nameId === G.HTML) {
          if (!this.fragment) this.mode = AFTER_AFTER_BODY
          return false
        }
        break
      case EOF:
        this.stop()
        return false
    }
    this.mode = IN_BODY
    return true
  }

  private inFrameset(k: number): boolean {
    const id = this.tok.nameId
    switch (k) {
      case COMMENT:
        this.insertComment(0)
        return false
      case PI:
        this.insertPI(0)
        return false
      case START_TAG:
        switch (id) {
          case G.HTML:
            return this.inBody(k)
          case G.FRAMESET:
            this.insertHtmlElement()
            return false
          case G.FRAME:
            this.insertHtmlElement()
            this.pop()
            return false
          case G.NOFRAMES:
            return this.inHead(k)
        }
        return false
      case END_TAG:
        if (id === G.FRAMESET) {
          if (this.stLen === 1) return false
          this.pop()
          if (!this.fragment && !this.currentIs(G.FRAMESET)) this.mode = AFTER_FRAMESET
        }
        return false
      case EOF:
        this.stop()
        return false
    }
    return false
  }

  private afterFrameset(k: number): boolean {
    const id = this.tok.nameId
    switch (k) {
      case COMMENT:
        this.insertComment(0)
        return false
      case PI:
        this.insertPI(0)
        return false
      case START_TAG:
        if (id === G.HTML) return this.inBody(k)
        if (id === G.NOFRAMES) return this.inHead(k)
        return false
      case END_TAG:
        if (id === G.HTML) this.mode = AFTER_AFTER_FRAMESET
        return false
      case EOF:
        this.stop()
        return false
    }
    return false
  }

  private afterAfterBody(k: number): boolean {
    switch (k) {
      case COMMENT:
        this.insertComment(this.tree.root)
        return false
      case PI:
        this.insertPI(this.tree.root)
        return false
      case DOCTYPE:
        return this.inBody(k)
      case START_TAG:
        if (this.tok.nameId === G.HTML) return this.inBody(k)
        break
      case EOF:
        this.stop()
        return false
    }
    this.mode = IN_BODY
    return true
  }

  private afterAfterFrameset(k: number): boolean {
    switch (k) {
      case COMMENT:
        this.insertComment(this.tree.root)
        return false
      case PI:
        this.insertPI(this.tree.root)
        return false
      case DOCTYPE:
        return this.inBody(k)
      case START_TAG:
        if (this.tok.nameId === G.HTML) return this.inBody(k)
        if (this.tok.nameId === G.NOFRAMES) return this.inHead(k)
        return false
      case EOF:
        this.stop()
        return false
    }
    return false
  }

  // ---- Foreign content ----

  private popToHtmlOrIntegrationPoint(): void {
    const t = this.tree
    for (;;) {
      const n = this.current()
      if (t.ns(n) === NS_HTML || this.isMathTextIntegrationPoint(n) || this.isHtmlIntegrationPoint(n)) return
      this.pop()
    }
  }

  private foreign(k: number): number {
    const t = this.tree
    const tok = this.tok
    switch (k) {
      case CHARS:
        if (tok.nul) {
          // U+0000 in foreign content: U+FFFD.
          const n = this.ce - this.cs
          this.src = '�'.repeat(n)
          this.cs = 0
          this.ce = n
          this.srcIsInput = false
          this.rawRef = false
        } else if (this.framesetOk && this.wsPrefix() < this.ce - this.cs) this.framesetOk = false
        this.insertChars(this.cs, this.ce)
        return DONE
      case COMMENT:
        this.insertComment(0)
        return DONE
      case PI:
        this.insertPI(0)
        return DONE
      case DOCTYPE:
        return DONE
      case START_TAG: {
        const id = tok.nameId
        if (
          (G.category(id) & G.BREAKOUT) !== 0 ||
          (id === G.FONT && (this.tokenAttr('color') || this.tokenAttr('face') || this.tokenAttr('size')))
        ) {
          this.popToHtmlOrIntegrationPoint()
          return AS_HTML
        }
        this.insertForeignElement(t.ns(this.adjustedCurrent()))
        if (tok.selfClosing) this.pop()
        return DONE
      }
      case END_TAG: {
        const id = tok.nameId
        if (id === G.BR || id === G.P) {
          this.popToHtmlOrIntegrationPoint()
          return AS_HTML
        }
        const cur = this.current()
        if (id === G.SCRIPT && t.ns(cur) === NS_SVG && t.id(cur) === G.SCRIPT) {
          this.pop()
          return DONE
        }
        if (this.stLen === 1) return DONE
        // The topmost foreign element with the token's name, above the topmost HTML element.
        const svg = this.topOf((id << 2) | NS_SVG)
        const math = this.topOf((id << 2) | NS_MATH)
        const p = svg > math ? svg : math
        if (p > this.chainTop[C_HTML]! && p > 0) {
          this.popUntilNode(this.stNode[p]!)
          return DONE
        }
        return AS_HTML
      }
    }
    return DONE
  }
}

function grow(a: Int32Array<ArrayBuffer>, n: number, fill: number): Int32Array<ArrayBuffer> {
  let len = a.length * 2
  while (len < n) len *= 2
  const g = new Int32Array(len)
  g.set(a)
  if (fill !== 0) g.fill(fill, a.length)
  return g
}

