// WHATWG HTML tree construction (§13.2.6) and the fragment parsing algorithm
// (§13.4), driving the pull tokenizer and building a struct-of-arrays arena
// (./arena.ts). One TreeBuilder is reused across inputs; working memory (the
// arena, the stack of open elements, the list of active formatting elements)
// lives in typed arrays that grow on demand and shrink back on release().
//
// Spec notes:
// - No scripts run, so script execution, document.write and custom elements
//   are absent; the parser sanitizer configuration is null and declarative
//   shadow roots are not allowed (as for innerHTML and DOMParser).
// - Character tokens arrive as runs. Rules that treat whitespace and other
//   characters differently split a run at its whitespace prefix; the rest is
//   reprocessed in whatever mode the first non-whitespace character leads to.
// - The customizable <select> DOM behavior the parser triggers (cloning the
//   selected option into <selectedcontent> when an option is popped or a
//   selectedcontent is connected) is applied synchronously; updates the spec
//   defers to microtasks (when the adoption agency moves an option) are not.
// - With a ParserSanitizer (parseFragment's `sanitizer` option) this is the
//   spec's parser with a non-null "parser sanitizer configuration": elements
//   the configuration removes or replaces with their children are still
//   created and pushed, so the parse goes on exactly as without one, but they
//   are never inserted; insertions into a replaced element are redirected to
//   where it would have been (the insertion target redirection map), and the
//   adoption agency algorithm takes its extra sanitizer steps. Removed
//   attributes keep their records, flagged ATTR_REMOVED. Without a sanitizer
//   none of this code runs.

import { State, Tokenizer, TokenKind, ATTR_STRIDE as TOK_STRIDE } from '../tokenizer/index.ts'
import { TAG_NAMES, TagId, tagIdOf } from '../tokenizer/tag-ids.ts'
import {
  ADJ_FOREIGN_FIRST,
  ADJ_MATHML,
  ADJ_SVG_FIRST,
  ADJ_TOKEN_NAME,
  ATTR_ADJ_SHIFT,
  ATTR_NAME_IN_BUF,
  ATTR_REMOVED,
  ATTR_STRIDE,
  ATTR_VALUE_IN_BUF,
  NamespaceId,
  NodeFlag,
  NodeKind,
  SEG_STRIDE,
  Tree,
  nodeBudget,
} from './arena.ts'
import { parsePseudoAttrs } from './pseudo-attrs.ts'
import * as G from './tags.ts'

const T = TagId

const HTML = NamespaceId.HTML
const SVG = NamespaceId.SVG
const MATHML = NamespaceId.MATHML

const ELEMENT = NodeKind.ELEMENT
const TEXT = NodeKind.TEXT

const EOF = TokenKind.EOF
const CHARACTERS = TokenKind.CHARACTERS
const NULL = TokenKind.NULL
const START_TAG = TokenKind.START_TAG
const END_TAG = TokenKind.END_TAG
const COMMENT = TokenKind.COMMENT
const DOCTYPE = TokenKind.DOCTYPE
const PI = TokenKind.PROCESSING_INSTRUCTION

const F_DATA_IN_BUF = NodeFlag.DATA_IN_BUF
const F_NAME_IN_BUF = NodeFlag.NAME_IN_BUF
const F_HTML_IP = NodeFlag.HTML_INTEGRATION_POINT
const F_SELECTED = NodeFlag.SELECTED
const F_SC_DISABLED = NodeFlag.SELECTEDCONTENT_DISABLED
const F_IN_STACK = NodeFlag.IN_STACK
const F_IN_AFE = NodeFlag.IN_FORMATTING
const F_SAN_REMOVE = NodeFlag.SANITIZE_REMOVE
const F_SAN_REPLACE = NodeFlag.SANITIZE_REPLACE
const F_SAN = F_SAN_REMOVE | F_SAN_REPLACE
/** Flags a clone (adoption agency, reconstruction) keeps from its original. */
const F_CLONED = F_NAME_IN_BUF | F_HTML_IP | F_SELECTED | F_SAN

// Insertion modes.
const INITIAL = 0
const BEFORE_HTML = 1
const BEFORE_HEAD = 2
const IN_HEAD = 3
const IN_HEAD_NOSCRIPT = 4
const AFTER_HEAD = 5
const IN_BODY = 6
const TEXT_MODE = 7
const IN_TABLE = 8
const IN_TABLE_TEXT = 9
const IN_CAPTION = 10
const IN_COLUMN_GROUP = 11
const IN_TABLE_BODY = 12
const IN_ROW = 13
const IN_CELL = 14
const IN_TEMPLATE = 15
const AFTER_BODY = 16
const IN_FRAMESET = 17
const AFTER_FRAMESET = 18
const AFTER_AFTER_BODY = 19
const AFTER_AFTER_FRAMESET = 20

// Where a character run's units live.
const SP_INPUT = 0
const SP_TOK = 1
const SP_ARENA = 2

// Scopes.
const SCOPE_DEFAULT = 0
const SCOPE_LIST_ITEM = 1
const SCOPE_BUTTON = 2
const SCOPE_TABLE = 3

// Results of the foreign content rules.
const DONE = 0
const REPROCESS = 1
const AS_HTML = 2

const TAG_FLAGS = G.TAG_FLAGS

// Adjusted attribute name ids by token name length.
const ADJ_BY_LEN: number[][] = []
for (let id = 1; id < ADJ_TOKEN_NAME.length; id++) {
  const n = ADJ_TOKEN_NAME[id]!.length
  ;(ADJ_BY_LEN[n] ??= []).push(id)
}

function isWs(c: number): boolean {
  return c === 0x20 || c === 0x0a || c === 0x09 || c === 0x0c || c === 0x0d
}

// Quirks mode doctype public identifier prefixes (lowercase).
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

export interface ParseOptions {
  /** Scripting flag (affects <noscript>). Defaults to true, as in browsers. */
  scripting?: boolean
  /** Parser sanitizer configuration (fragment parsing only; null = none). */
  sanitizer?: ParserSanitizer | null
  /** Turns the node budget off (the parser interface, src/interfaces/parser.ts, has none). */
  unbounded?: boolean
}

/** Sanitizer actions for an element name (spec: "get the sanitizer action for an element name"). */
export const SanitizerAction = { KEEP: 0, REMOVE: 1, REPLACE_WITH_CHILDREN: 2 } as const
export type SanitizerAction = (typeof SanitizerAction)[keyof typeof SanitizerAction]

/**
 * A parser sanitizer configuration, as the hooks the tree builder needs.
 * src/implementation/sanitize compiles a SanitizerConfig into one (CompiledSanitizer).
 */
export interface ParserSanitizer {
  /** The action for a new element `n` (namespace, tag and name set; attributes not yet). */
  elementAction(t: Tree, n: number): SanitizerAction
  /**
   * Flag the attribute records [first, end) of element `n` that the
   * configuration doesn't allow with ATTR_REMOVED.
   */
  filterAttributes(t: Tree, n: number, first: number, end: number): void
  /**
   * Add or overwrite attributes of a new element `n` the configuration keeps
   * (after filterAttributes); may replace its attribute range. Optional.
   */
  addAttributes?(t: Tree, n: number): void
  /** Insert comments? */
  readonly comments: boolean
  /** Insert processing instruction `n` (target and data set)? */
  allowsProcessingInstruction(t: Tree, n: number): boolean
}

export interface TreeBuilderOptions {
  /**
   * Buffers above this many bytes in total are shrunk back to their initial
   * sizes on release() (and before the next parse). Default 4 MiB.
   */
  retainBytes?: number
}

export class TreeBuilder {
  /**
   * The arena parses build into, reused across calls. A parse returns it, so
   * a result is valid until the next parse or release(), except that a
   * result too big to retain is handed over: the builder starts the next
   * parse with a fresh arena and never touches that one again.
   */
  tree = new Tree()
  private readonly tok = new Tokenizer()
  private readonly retainBytes: number

  private open = new Int32Array(64)
  private openLen = 0
  /** Active formatting elements; 0 is a marker. */
  private afe = new Int32Array(32)
  private afeLen = 0
  private tmodes = new Uint8Array(16)
  private tmodesLen = 0
  /** Pending table character runs: start, end, space (SP_INPUT or SP_ARENA). */
  private pend = new Int32Array(48)
  private pendLen = 0
  private pendNonWs = false
  /** HTML elements on the stack of open elements, by TagId. */
  private readonly tagCount = new Int32Array(G.TAG_COUNT)

  private mode = INITIAL
  private origMode = INITIAL
  private headEl = 0
  private formEl = 0
  private context = 0
  private htmlEl = 0
  /** Fragment parsing: insertions into the root html element go to the fragment instead. */
  private redirectFrom = 0
  private framesetOk = true
  private foster = false
  private scripting = true
  private skipLF = false
  private stopped = false
  private isFragment = false

  // The last fragment context string, parsed (so a repeated context allocates nothing).
  private ctxString = ''
  private ctxLocal = ''
  private ctxNs = 0
  private ctxId = 0

  private san: ParserSanitizer | null = null
  /** Insertion target redirection map, by node: where a replaced element's children go (parent, reference child). */
  private redirParent = new Int32Array(0)
  private redirRef = new Int32Array(0)
  /** The adoption agency's pendingRedirects (reused). */
  private readonly pendRedir: number[] = []

  /** Content patching: template -> [insertion target, start marker, end marker (0: none)]. */
  private readonly patches = new Map<number, number[]>()

  // Output of place(): the appropriate place for inserting a node.
  private insParent = 0
  private insRef = 0

  // The character run being processed.
  private cs = 0
  private ce = 0
  private csp = SP_INPUT

  constructor(opts: TreeBuilderOptions = {}) {
    this.retainBytes = opts.retainBytes ?? 4 * 1024 * 1024
  }

  // ---- Entry points ----

  parseDocument(html: string, opts: ParseOptions = {}): Tree {
    if (opts.sanitizer) throw new TypeError('parseDocument does not take a sanitizer')
    this.begin(html, opts)
    const t = this.tree
    t.root = t.alloc(NodeKind.DOCUMENT)
    this.mode = INITIAL
    this.runOrAbort()
    return this.finish()
  }

  /**
   * Parse `html` as the children of a context element, e.g. "div",
   * "svg path", "math mi", "template" (html5lib #document-fragment format).
   */
  parseFragment(html: string, context = 'div', opts: ParseOptions = {}): Tree {
    this.begin(html, opts)
    const t = this.tree
    this.isFragment = true
    t.root = t.alloc(NodeKind.FRAGMENT)

    if (context !== this.ctxString) {
      const sp = context.indexOf(' ')
      const prefix = sp < 0 ? '' : context.slice(0, sp)
      this.ctxLocal = sp < 0 ? context : context.slice(sp + 1)
      this.ctxNs = prefix === 'svg' ? SVG : prefix === 'math' ? MATHML : HTML
      this.ctxId = tagIdOf(this.ctxLocal.toLowerCase())
      this.ctxString = context
    }
    const local = this.ctxLocal
    const ns = this.ctxNs
    const id = this.ctxId
    const ctx = t.alloc(ELEMENT)
    t.ns[ctx] = ns
    t.tag[ctx] = id
    if (id === 0) {
      t.c[ctx] = t.pushString(local)
      t.d[ctx] = t.charsLen
      t.flags[ctx] = F_NAME_IN_BUF
    } else if (ns === HTML && id === T.TEMPLATE) {
      t.c[ctx] = t.alloc(NodeKind.FRAGMENT)
    }
    this.context = ctx

    if (ns === HTML) {
      switch (id) {
        case T.TITLE:
        case T.TEXTAREA:
          this.tok.setState(State.RCDATA)
          break
        case T.STYLE:
        case T.XMP:
        case T.IFRAME:
        case T.NOEMBED:
        case T.NOFRAMES:
          this.tok.setState(State.RAWTEXT)
          break
        case T.SCRIPT:
          this.tok.setState(State.SCRIPT_DATA)
          break
        case T.NOSCRIPT:
          if (this.scripting) this.tok.setState(State.RAWTEXT)
          break
        case T.PLAINTEXT:
          this.tok.setState(State.PLAINTEXT)
          break
      }
    }

    const root = t.alloc(ELEMENT)
    t.ns[root] = HTML
    t.tag[root] = T.HTML
    this.htmlEl = root
    this.redirectFrom = root
    this.push(root)
    if (ns === HTML && id === T.TEMPLATE) this.pushTemplateMode(IN_TEMPLATE)
    this.resetInsertionMode()
    if (ns === HTML && id === T.FORM) this.formEl = ctx
    this.runOrAbort()
    return this.finish()
  }

  /**
   * Drop the builder's references to the last input and tree, shrinking
   * buffers that grew beyond the retain limit. The last tree is invalid
   * afterwards (unless it was handed over).
   */
  release(): void {
    this.san = null
    this.tree.release(this.byteSize() > this.retainBytes)
    this.tok.releaseIfLarger(0)
    this.shrinkStacks()
  }

  /** Bytes held by this builder's reusable buffers (arena, stacks, tokenizer). */
  byteSize(): number {
    return this.tree.byteSize() + this.stackBytes() + this.tok.byteSize()
  }

  private stackBytes(): number {
    return (
      this.open.byteLength + this.afe.byteLength + this.tmodes.byteLength + this.pend.byteLength +
      this.redirParent.byteLength + this.redirRef.byteLength
    )
  }

  private shrinkStacks(): void {
    if (this.open.length > 64) this.open = new Int32Array(64)
    if (this.afe.length > 32) this.afe = new Int32Array(32)
    if (this.tmodes.length > 16) this.tmodes = new Uint8Array(16)
    if (this.pend.length > 48) this.pend = new Int32Array(48)
    if (this.redirParent.length > 1024) {
      this.redirParent = new Int32Array(0)
      this.redirRef = new Int32Array(0)
    }
  }

  /**
   * After a parse: the tokenizer drops its input, and if the buffers exceed
   * the retain limit, the stacks and tokenizer shrink back and an oversized
   * arena is handed to the caller instead of being kept for reuse. So a huge
   * input never pins memory once the caller lets go of its tree.
   */
  private finish(): Tree {
    const t = this.tree
    this.san = null
    this.tok.releaseIfLarger(Math.max(0, this.retainBytes - t.byteSize() - this.stackBytes()))
    if (this.byteSize() > this.retainBytes) {
      this.shrinkStacks()
      this.tok.releaseIfLarger(0)
      if (this.byteSize() > this.retainBytes) this.tree = new Tree()
    }
    return t
  }

  private begin(html: string, opts: ParseOptions): void {
    this.tree.reset(html)
    this.tree.limitNodes(nodeBudget(opts.unbounded ? Infinity : html.length))
    this.tok.reset(html)
    this.scripting = opts.scripting ?? true
    this.san = opts.sanitizer ?? null
    this.openLen = 0
    this.afeLen = 0
    this.tmodesLen = 0
    this.pendLen = 0
    this.tagCount.fill(0)
    this.mode = INITIAL
    this.origMode = INITIAL
    this.headEl = 0
    this.formEl = 0
    this.context = 0
    this.htmlEl = 0
    this.redirectFrom = 0
    this.framesetOk = true
    this.foster = false
    this.skipLF = false
    this.stopped = false
    this.isFragment = false
    if (this.patches.size > 0) this.patches.clear()
  }

  /**
   * run(), and if it throws (the node budget: a NodeBudgetError from
   * Tree.alloc), drop the half-built tree and the input as release() does,
   * so the builder is ready for the next parse, then rethrow.
   */
  private runOrAbort(): void {
    try {
      this.run()
    } catch (e) {
      this.release()
      throw e
    }
  }

  private run(): void {
    const tok = this.tok
    const t = this.tree
    while (!this.stopped) {
      // cdataAllowed must be current before the next() that could reach "<![CDATA[".
      const n = this.openLen
      const html = n === 0 || t.ns[n === 1 && this.context !== 0 ? this.context : this.open[n - 1]!] === HTML
      tok.cdataAllowed = !html
      const k = tok.next()
      this.processToken(k, html)
      if (k === EOF) break
    }
    if (!this.stopped) this.stop()
  }

  /** Stop parsing: pop all the nodes off the stack of open elements. */
  private stop(): void {
    while (this.openLen > 0) this.pop()
    this.stopped = true
  }

  // ---- Token dispatch ----

  /** `html`: the adjusted current node is in the HTML namespace (or there is none). */
  private processToken(k: TokenKind, html: boolean): void {
    if (k === CHARACTERS || k === NULL) {
      const tok = this.tok
      this.cs = tok.textStart
      this.ce = tok.textEnd
      this.csp = tok.textInBuf ? SP_TOK : SP_INPUT
      if (this.skipLF) {
        this.skipLF = false
        if (k === CHARACTERS && this.charAt(this.cs, this.csp) === 0x0a) {
          this.cs++
          if (this.cs === this.ce) return
        }
      }
    } else {
      this.skipLF = false
    }
    // Common case: HTML content; the dispatcher only runs again on reprocessing.
    if (html && !this.html(k)) return
    for (;;) {
      if (this.useHtmlRules(k)) {
        if (!this.html(k)) return
      } else {
        const r = this.foreign(k)
        if (r === DONE) return
        if (r === AS_HTML && !this.html(k)) return
      }
    }
  }

  /** The tree construction dispatcher: true for the HTML content rules, false for foreign content. */
  private useHtmlRules(k: TokenKind): boolean {
    const n = this.openLen
    if (n === 0) return true
    const acn = n === 1 && this.context !== 0 ? this.context : this.open[n - 1]!
    const t = this.tree
    const ns = t.ns[acn]!
    if (ns === HTML || k === EOF) return true
    const tag = t.tag[acn]!
    if (ns === MATHML) {
      if (tag === T.MI || tag === T.MO || tag === T.MN || tag === T.MS || tag === T.MTEXT) {
        if (k === CHARACTERS || k === NULL) return true
        if (k === START_TAG) {
          const id = this.tok.tagId
          if (id !== T.MGLYPH && id !== T.MALIGNMARK) return true
        }
      }
      if (tag === T.ANNOTATION_XML && k === START_TAG && this.tok.tagId === T.SVG) return true
    }
    if (this.isHtmlIntegrationPoint(acn) && (k === START_TAG || k === CHARACTERS || k === NULL)) return true
    return false
  }

  /** Process a token by the current insertion mode's rules. Returns true to reprocess. */
  private html(k: TokenKind): boolean {
    if (k === CHARACTERS || k === NULL) return this.htmlChars(k)
    switch (this.mode) {
      case INITIAL:
        return this.initial(k)
      case BEFORE_HTML:
        return this.beforeHtml(k)
      case BEFORE_HEAD:
        return this.beforeHead(k)
      case IN_HEAD:
        return this.inHead(k)
      case IN_HEAD_NOSCRIPT:
        return this.inHeadNoscript(k)
      case AFTER_HEAD:
        return this.afterHead(k)
      case IN_BODY:
        return this.inBody(k)
      case TEXT_MODE:
        return this.textMode(k)
      case IN_TABLE:
        return this.inTable(k)
      case IN_TABLE_TEXT:
        return this.inTableText()
      case IN_CAPTION:
        return this.inCaption(k)
      case IN_COLUMN_GROUP:
        return this.inColumnGroup(k)
      case IN_TABLE_BODY:
        return this.inTableBody(k)
      case IN_ROW:
        return this.inRow(k)
      case IN_CELL:
        return this.inCell(k)
      case IN_TEMPLATE:
        return this.inTemplate(k)
      case AFTER_BODY:
        return this.afterBody(k)
      case IN_FRAMESET:
        return this.inFrameset(k)
      case AFTER_FRAMESET:
        return this.afterFrameset(k)
      case AFTER_AFTER_BODY:
        return this.afterAfterBody(k)
      default:
        return this.afterAfterFrameset(k)
    }
  }

  // ---- Character runs ----

  private charAt(i: number, sp: number): number {
    return sp === SP_INPUT ? this.tok.input.charCodeAt(i) : sp === SP_TOK ? this.tok.buf[i]! : this.tree.chars[i]!
  }

  /** Length of the current run's leading whitespace. */
  private wsPrefix(): number {
    const s = this.cs
    const e = this.ce
    const sp = this.csp
    let i = s
    if (sp === SP_INPUT) {
      const str = this.tok.input
      while (i < e && isWs(str.charCodeAt(i))) i++
    } else {
      const b = sp === SP_TOK ? this.tok.buf : this.tree.chars
      while (i < e && isWs(b[i]!)) i++
    }
    return i - s
  }

  /**
   * Character runs in the HTML content rules. Consumes the run, switching
   * modes as needed; returns false (the run never needs the dispatcher again:
   * nothing here makes a foreign element the adjusted current node).
   */
  private htmlChars(k: TokenKind): boolean {
    const isNull = k === NULL
    while (this.cs < this.ce) {
      switch (this.mode) {
        case INITIAL:
        case BEFORE_HTML:
        case BEFORE_HEAD: {
          if (!isNull) this.cs += this.wsPrefix()
          if (this.cs === this.ce) return false
          if (this.mode === INITIAL) {
            this.tree.quirksMode = 1
            this.mode = BEFORE_HTML
          } else if (this.mode === BEFORE_HTML) {
            this.beforeHtmlAnythingElse()
          } else {
            this.insertHtmlElementNamed(T.HEAD)
            this.headEl = this.current()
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
              this.insertChars(this.cs, this.cs + ws, this.csp)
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
            this.insertHtmlElementNamed(T.BODY)
            this.framesetOk = true
            this.mode = IN_BODY
          } else {
            if (!this.currentIs(T.COLGROUP)) {
              this.insertWhitespaceOnly()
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
          this.insertChars(this.cs, this.ce, this.csp)
          return false
        case IN_TABLE:
        case IN_TABLE_BODY:
        case IN_ROW: {
          const cur = this.current()
          const t = this.tree
          const tag = t.tag[cur]!
          if (
            t.ns[cur] === HTML &&
            (tag === T.TABLE || tag === T.TBODY || tag === T.TEMPLATE || tag === T.TFOOT || tag === T.THEAD || tag === T.TR)
          ) {
            this.pendLen = 0
            this.pendNonWs = false
            this.origMode = this.mode
            this.mode = IN_TABLE_TEXT
            break
          }
          this.foster = true
          this.bodyChars(isNull)
          this.foster = false
          return false
        }
        case IN_TABLE_TEXT:
          if (!isNull) this.pendChars()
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
          // Whitespace by the "in body" rules; anything else is ignored.
          if (!isNull && this.hasWs()) {
            this.reconstructFormatting()
            this.insertWhitespaceOnly()
          }
          return false
        default:
          // in frameset, after frameset: whitespace is inserted, the rest ignored.
          if (!isNull) this.insertWhitespaceOnly()
          return false
      }
    }
    return false
  }

  /** "in body" rules for a character run. */
  private bodyChars(isNull: boolean): void {
    if (isNull) return
    this.reconstructFormatting()
    if (this.framesetOk && this.wsPrefix() < this.ce - this.cs) this.framesetOk = false
    this.insertChars(this.cs, this.ce, this.csp)
  }

  private hasWs(): boolean {
    for (let i = this.cs; i < this.ce; i++) if (isWs(this.charAt(i, this.csp))) return true
    return false
  }

  private insertWhitespaceOnly(): void {
    const s = this.cs
    const e = this.ce
    const sp = this.csp
    let i = s
    while (i < e) {
      while (i < e && !isWs(this.charAt(i, sp))) i++
      let j = i
      while (j < e && isWs(this.charAt(j, sp))) j++
      if (j > i) this.insertChars(i, j, sp)
      i = j
    }
  }

  /** Append the current run to the pending table character tokens. */
  private pendChars(): void {
    let s = this.cs
    let e = this.ce
    let sp = this.csp
    if (!this.pendNonWs && this.wsPrefix() < e - s) this.pendNonWs = true
    if (sp === SP_TOK) {
      const t = this.tree
      s = t.copyChars(this.tok.buf, s, e)
      e = t.charsLen
      sp = SP_ARENA
    }
    const n = this.pendLen
    if (n + 3 > this.pend.length) {
      const g = new Int32Array(this.pend.length * 2)
      g.set(this.pend)
      this.pend = g
    }
    this.pend[n] = s
    this.pend[n + 1] = e
    this.pend[n + 2] = sp
    this.pendLen = n + 3
  }

  // ---- Nodes ----

  private current(): number {
    return this.open[this.openLen - 1]!
  }

  private adjustedCurrent(): number {
    return this.openLen === 1 && this.context !== 0 ? this.context : this.open[this.openLen - 1]!
  }

  private currentIs(tag: number): boolean {
    const n = this.open[this.openLen - 1]!
    return this.tree.tag[n] === tag && this.tree.ns[n] === HTML
  }

  private isHtml(n: number, tag: number): boolean {
    return this.tree.tag[n] === tag && this.tree.ns[n] === HTML
  }

  private isSpecial(n: number): boolean {
    const t = this.tree
    const ns = t.ns[n]
    const tag = t.tag[n]!
    if (ns === HTML) return (TAG_FLAGS[tag]! & G.SPECIAL) !== 0
    if (ns === MATHML) {
      return tag === T.MI || tag === T.MO || tag === T.MN || tag === T.MS || tag === T.MTEXT || tag === T.ANNOTATION_XML
    }
    return tag === T.FOREIGNOBJECT || tag === T.DESC || tag === T.TITLE
  }

  private isMathTextIntegrationPoint(n: number): boolean {
    const t = this.tree
    if (t.ns[n] !== MATHML) return false
    const tag = t.tag[n]
    return tag === T.MI || tag === T.MO || tag === T.MN || tag === T.MS || tag === T.MTEXT
  }

  private isHtmlIntegrationPoint(n: number): boolean {
    const t = this.tree
    const ns = t.ns[n]
    if (ns === SVG) {
      const tag = t.tag[n]
      return tag === T.FOREIGNOBJECT || tag === T.DESC || tag === T.TITLE
    }
    return ns === MATHML && (t.flags[n]! & F_HTML_IP) !== 0
  }

  /** Does element `n`'s name equal the current tag token's name? */
  private sameNameAsToken(n: number): boolean {
    const t = this.tree
    const id = this.tok.tagId
    if (id !== 0 || t.tag[n] !== 0) return t.tag[n] === id
    const tok = this.tok
    const ns = tok.nameStart
    const len = tok.nameEnd - ns
    const s = t.c[n]!
    if (t.d[n]! - s !== len) return false
    const inBuf = (t.flags[n]! & F_NAME_IN_BUF) !== 0
    const tsp = tok.nameInBuf ? SP_TOK : SP_INPUT
    for (let i = 0; i < len; i++) {
      const a = inBuf ? t.chars[s + i]! : t.input.charCodeAt(s + i)
      if (a !== this.charAt(ns + i, tsp)) return false
    }
    return true
  }

  // ---- The stack of open elements ----

  private push(n: number): void {
    if (this.openLen === this.open.length) {
      const g = new Int32Array(this.open.length * 2)
      g.set(this.open)
      this.open = g
    }
    this.open[this.openLen++] = n
    const t = this.tree
    t.flags[n]! |= F_IN_STACK
    if (t.ns[n] === HTML) this.tagCount[t.tag[n]!]!++
  }

  private pop(): void {
    const n = this.open[--this.openLen]!
    this.popped(n)
  }

  private popped(n: number): void {
    const t = this.tree
    t.flags[n]! &= ~F_IN_STACK
    if (t.ns[n] === HTML) {
      const tag = t.tag[n]!
      this.tagCount[tag]!--
      if (tag === T.OPTION) this.optionPopped(n)
    }
  }

  private removeFromStackAt(i: number): void {
    const n = this.open[i]!
    this.open.copyWithin(i, i + 1, this.openLen)
    this.openLen--
    this.popped(n)
  }

  private removeFromStack(n: number): void {
    for (let i = this.openLen - 1; i >= 0; i--) {
      if (this.open[i] === n) {
        this.removeFromStackAt(i)
        return
      }
    }
  }

  private stackIndexOf(n: number): number {
    for (let i = this.openLen - 1; i >= 0; i--) if (this.open[i] === n) return i
    return -1
  }

  /** Pop until an HTML element with `tag` has been popped. */
  private popUntil(tag: number): void {
    const t = this.tree
    while (this.openLen > 0) {
      const n = this.open[this.openLen - 1]!
      this.pop()
      if (t.tag[n] === tag && t.ns[n] === HTML) return
    }
  }

  private popUntilNode(node: number): void {
    while (this.openLen > 0) {
      const n = this.open[this.openLen - 1]!
      this.pop()
      if (n === node) return
    }
  }

  private popUntilHeading(): void {
    const t = this.tree
    while (this.openLen > 0) {
      const n = this.open[this.openLen - 1]!
      this.pop()
      const tag = t.tag[n]!
      if (t.ns[n] === HTML && tag >= T.H1 && tag <= T.H6) return
    }
  }

  private isScopeBoundary(n: number, scope: number): boolean {
    const t = this.tree
    const ns = t.ns[n]
    const tag = t.tag[n]!
    if (ns === HTML) {
      if (scope === SCOPE_TABLE) return (TAG_FLAGS[tag]! & G.TABLE_SCOPE) !== 0
      if ((TAG_FLAGS[tag]! & G.SCOPE) !== 0) return true
      if (scope === SCOPE_LIST_ITEM) return tag === T.OL || tag === T.UL
      return scope === SCOPE_BUTTON && tag === T.BUTTON
    }
    if (scope === SCOPE_TABLE) return false
    if (ns === MATHML) {
      return tag === T.MI || tag === T.MO || tag === T.MN || tag === T.MS || tag === T.MTEXT || tag === T.ANNOTATION_XML
    }
    return tag === T.FOREIGNOBJECT || tag === T.DESC || tag === T.TITLE
  }

  /** Has an HTML element with `tag` in the given scope. */
  private inScope(tag: number, scope: number): boolean {
    if (this.tagCount[tag] === 0) return false
    const t = this.tree
    for (let i = this.openLen - 1; i >= 0; i--) {
      const n = this.open[i]!
      if (t.tag[n] === tag && t.ns[n] === HTML) return true
      if (this.isScopeBoundary(n, scope)) return false
    }
    return false
  }

  private nodeInScope(node: number): boolean {
    for (let i = this.openLen - 1; i >= 0; i--) {
      const n = this.open[i]!
      if (n === node) return true
      if (this.isScopeBoundary(n, SCOPE_DEFAULT)) return false
    }
    return false
  }

  private headingInScope(): boolean {
    const t = this.tree
    for (let i = this.openLen - 1; i >= 0; i--) {
      const n = this.open[i]!
      const tag = t.tag[n]!
      if (t.ns[n] === HTML && tag >= T.H1 && tag <= T.H6) return true
      if (this.isScopeBoundary(n, SCOPE_DEFAULT)) return false
    }
    return false
  }

  private generateImpliedEndTags(except: number): void {
    const t = this.tree
    for (;;) {
      const n = this.open[this.openLen - 1]!
      const tag = t.tag[n]!
      if (t.ns[n] !== HTML || tag === except || (TAG_FLAGS[tag]! & G.IMPLIED_END) === 0) return
      this.pop()
    }
  }

  private generateImpliedEndTagsThoroughly(): void {
    const t = this.tree
    for (;;) {
      const n = this.open[this.openLen - 1]!
      if (t.ns[n] !== HTML || (TAG_FLAGS[t.tag[n]!]! & G.IMPLIED_END_THOROUGH) === 0) return
      this.pop()
    }
  }

  private closeP(): void {
    this.generateImpliedEndTags(T.P)
    this.popUntil(T.P)
  }

  private closePInButtonScope(): void {
    if (this.inScope(T.P, SCOPE_BUTTON)) this.closeP()
  }

  private hasTemplateOnStack(): boolean {
    return this.tagCount[T.TEMPLATE]! > 0
  }

  private parsingTemplateContents(): boolean {
    return this.tagCount[T.TEMPLATE]! > 0 || (this.context !== 0 && this.isHtml(this.context, T.TEMPLATE))
  }

  // ---- Template insertion modes ----

  private pushTemplateMode(m: number): void {
    if (this.tmodesLen === this.tmodes.length) {
      const g = new Uint8Array(this.tmodes.length * 2)
      g.set(this.tmodes)
      this.tmodes = g
    }
    this.tmodes[this.tmodesLen++] = m
  }

  private resetInsertionMode(): void {
    const t = this.tree
    for (let i = this.openLen - 1; i >= 0; i--) {
      let node = this.open[i]!
      const last = i === 0
      if (last && this.context !== 0) node = this.context
      if (t.ns[node] === HTML) {
        switch (t.tag[node]) {
          case T.TD:
          case T.TH:
            if (!last) {
              this.mode = IN_CELL
              return
            }
            break
          case T.TR:
            this.mode = IN_ROW
            return
          case T.TBODY:
          case T.THEAD:
          case T.TFOOT:
            this.mode = IN_TABLE_BODY
            return
          case T.CAPTION:
            this.mode = IN_CAPTION
            return
          case T.COLGROUP:
            this.mode = IN_COLUMN_GROUP
            return
          case T.TABLE:
            this.mode = IN_TABLE
            return
          case T.TEMPLATE:
            this.mode = this.tmodes[this.tmodesLen - 1]!
            return
          case T.HEAD:
            if (!last) {
              this.mode = IN_HEAD
              return
            }
            break
          case T.BODY:
            this.mode = IN_BODY
            return
          case T.FRAMESET:
            this.mode = IN_FRAMESET
            return
          case T.HTML:
            this.mode = this.headEl === 0 ? BEFORE_HEAD : AFTER_HEAD
            return
        }
      }
      if (last) {
        this.mode = IN_BODY
        return
      }
    }
  }

  // ---- Active formatting elements ----

  private afeAppend(n: number): void {
    if (this.afeLen === this.afe.length) {
      const g = new Int32Array(this.afe.length * 2)
      g.set(this.afe)
      this.afe = g
    }
    this.afe[this.afeLen++] = n
    if (n !== 0) this.tree.flags[n]! |= F_IN_AFE
  }

  private afeRemoveAt(i: number): void {
    const n = this.afe[i]!
    this.afe.copyWithin(i, i + 1, this.afeLen)
    this.afeLen--
    if (n !== 0) this.tree.flags[n]! &= ~F_IN_AFE
  }

  private afeInsertAt(i: number, n: number): void {
    if (this.afeLen === this.afe.length) {
      const g = new Int32Array(this.afe.length * 2)
      g.set(this.afe)
      this.afe = g
    }
    this.afe.copyWithin(i + 1, i, this.afeLen)
    this.afe[i] = n
    this.afeLen++
    this.tree.flags[n]! |= F_IN_AFE
  }

  private afeIndexOf(n: number): number {
    for (let i = this.afeLen - 1; i >= 0; i--) if (this.afe[i] === n) return i
    return -1
  }

  /** Push onto the list of active formatting elements, with the Noah's Ark clause. */
  private pushFormatting(n: number): void {
    const t = this.tree
    let same = 0
    let earliest = -1
    for (let i = this.afeLen - 1; i >= 0; i--) {
      const e = this.afe[i]!
      if (e === 0) break
      if (t.tag[e] === t.tag[n] && t.ns[e] === t.ns[n] && this.sameAttrs(e, n)) {
        same++
        earliest = i
      }
    }
    if (same >= 3) this.afeRemoveAt(earliest)
    this.afeAppend(n)
  }

  private sameAttrs(x: number, y: number): boolean {
    const t = this.tree
    const xs = t.a[x]!
    const xe = t.b[x]!
    const ys = t.a[y]!
    const ye = t.b[y]!
    if (xe - xs !== ye - ys) return false
    if (xs === ys) return true
    const at = t.attrs
    outer: for (let i = xs; i < xe; i++) {
      const ri = i * ATTR_STRIDE
      for (let j = ys; j < ye; j++) {
        const rj = j * ATTR_STRIDE
        if (at[ri + 4]! >>> ATTR_ADJ_SHIFT !== at[rj + 4]! >>> ATTR_ADJ_SHIFT) continue
        if (!this.rangeEq(at[ri]!, at[ri + 1]!, (at[ri + 4]! & ATTR_NAME_IN_BUF) !== 0, at[rj]!, at[rj + 1]!, (at[rj + 4]! & ATTR_NAME_IN_BUF) !== 0)) continue
        if (!this.rangeEq(at[ri + 2]!, at[ri + 3]!, (at[ri + 4]! & ATTR_VALUE_IN_BUF) !== 0, at[rj + 2]!, at[rj + 3]!, (at[rj + 4]! & ATTR_VALUE_IN_BUF) !== 0)) return false
        continue outer
      }
      return false
    }
    return true
  }

  private rangeEq(s1: number, e1: number, b1: boolean, s2: number, e2: number, b2: boolean): boolean {
    const n = e1 - s1
    if (e2 - s2 !== n) return false
    const t = this.tree
    const input = t.input
    const ch = t.chars
    for (let i = 0; i < n; i++) {
      const c1 = b1 ? ch[s1 + i]! : input.charCodeAt(s1 + i)
      const c2 = b2 ? ch[s2 + i]! : input.charCodeAt(s2 + i)
      if (c1 !== c2) return false
    }
    return true
  }

  private clearFormattingToMarker(): void {
    const t = this.tree
    while (this.afeLen > 0) {
      const e = this.afe[--this.afeLen]!
      if (e === 0) return
      t.flags[e]! &= ~F_IN_AFE
    }
  }

  private reconstructFormatting(): void {
    const len = this.afeLen
    if (len === 0) return
    const t = this.tree
    const last = this.afe[len - 1]!
    if (last === 0 || (t.flags[last]! & F_IN_STACK) !== 0) return
    let i = len - 1
    while (i > 0) {
      const e = this.afe[i - 1]!
      if (e === 0 || (t.flags[e]! & F_IN_STACK) !== 0) break
      i--
    }
    for (; i < this.afeLen; i++) {
      const old = this.afe[i]!
      const n = this.cloneElement(old)
      this.insertElement(n)
      t.flags[old]! &= ~F_IN_AFE
      t.flags[n]! |= F_IN_AFE
      this.afe[i] = n
    }
  }

  /** The adoption agency algorithm. Returns false if "any other end tag" should run instead. */
  private adoptionAgency(subject: number): boolean {
    const t = this.tree
    const cur = this.current()
    if (t.tag[cur] === subject && t.ns[cur] === HTML) {
      if ((t.flags[cur]! & F_IN_AFE) === 0) {
        this.pop()
        return true
      }
      // Fast path, same result as the loop below: the formatting element is
      // the current node, so it is in scope and has no furthest block.
      for (let i = this.afeLen - 1; i >= 0; i--) {
        const e = this.afe[i]!
        if (e === 0) break
        if (t.tag[e] === subject) {
          if (e !== cur) break
          this.pop()
          this.afeRemoveAt(i)
          return true
        }
      }
    }
    if (this.san !== null) return this.adoptionAgencySanitized(subject)
    for (let outer = 0; outer < 8; outer++) {
      let fi = -1
      for (let i = this.afeLen - 1; i >= 0; i--) {
        const e = this.afe[i]!
        if (e === 0) break
        if (t.tag[e] === subject) {
          fi = i
          break
        }
      }
      if (fi < 0) return false
      const fe = this.afe[fi]!
      if ((t.flags[fe]! & F_IN_STACK) === 0) {
        this.afeRemoveAt(fi)
        return true
      }
      if (!this.nodeInScope(fe)) return true
      const feIdx = this.stackIndexOf(fe)
      let fbIdx = -1
      for (let j = feIdx + 1; j < this.openLen; j++) {
        if (this.isSpecial(this.open[j]!)) {
          fbIdx = j
          break
        }
      }
      if (fbIdx < 0) {
        this.popUntilNode(fe)
        this.afeRemoveAt(this.afeIndexOf(fe))
        return true
      }
      const fb = this.open[fbIdx]!
      const common = this.open[feIdx - 1]!
      let bookmark = fi
      let nodeIdx = fbIdx
      let lastNode = fb
      for (let inner = 1; ; inner++) {
        nodeIdx--
        let node = this.open[nodeIdx]!
        if (node === fe) break
        let ai = (t.flags[node]! & F_IN_AFE) !== 0 ? this.afeIndexOf(node) : -1
        if (inner > 3 && ai >= 0) {
          this.afeRemoveAt(ai)
          if (ai < bookmark) bookmark--
          ai = -1
        }
        if (ai < 0) {
          this.removeFromStackAt(nodeIdx)
          continue
        }
        const clone = this.cloneElement(node)
        t.flags[node]! &= ~(F_IN_AFE | F_IN_STACK)
        t.flags[clone]! |= F_IN_AFE | F_IN_STACK
        this.afe[ai] = clone
        this.open[nodeIdx] = clone
        node = clone
        if (lastNode === fb) bookmark = ai + 1
        t.detach(lastNode)
        t.appendChild(node, lastNode)
        lastNode = node
      }
      this.place(common)
      t.detach(lastNode)
      t.insertBefore(this.insParent, lastNode, this.insRef)
      const ne = this.cloneElement(fe)
      t.moveChildren(fb, ne)
      t.appendChild(fb, ne)
      const fi2 = this.afeIndexOf(fe)
      this.afeRemoveAt(fi2)
      if (fi2 < bookmark) bookmark--
      this.afeInsertAt(bookmark, ne)
      this.removeFromStack(fe)
      const fbAt = this.stackIndexOf(fb)
      if (this.openLen === this.open.length) {
        const g = new Int32Array(this.open.length * 2)
        g.set(this.open)
        this.open = g
      }
      this.open.copyWithin(fbAt + 2, fbAt + 1, this.openLen)
      this.open[fbAt + 1] = ne
      this.openLen++
      t.flags[ne]! |= F_IN_STACK
      this.tagCount[subject]!++
    }
    return true
  }

  /**
   * The adoption agency algorithm's outer loop with the parser sanitizer
   * steps (after the current-node fast path). Replaced elements are never in
   * the tree, so their redirection entries follow the elements that take
   * their place.
   */
  private adoptionAgencySanitized(subject: number): boolean {
    const t = this.tree
    for (let outer = 0; outer < 8; outer++) {
      let fi = -1
      for (let i = this.afeLen - 1; i >= 0; i--) {
        const e = this.afe[i]!
        if (e === 0) break
        if (t.tag[e] === subject) {
          fi = i
          break
        }
      }
      if (fi < 0) return false
      const fe = this.afe[fi]!
      if ((t.flags[fe]! & F_IN_STACK) === 0) {
        this.afeRemoveAt(fi)
        return true
      }
      if (!this.nodeInScope(fe)) return true
      const feIdx = this.stackIndexOf(fe)
      let fbIdx = -1
      for (let j = feIdx + 1; j < this.openLen; j++) {
        if (this.isSpecial(this.open[j]!)) {
          fbIdx = j
          break
        }
      }
      if (fbIdx < 0) {
        this.popUntilNode(fe)
        this.afeRemoveAt(this.afeIndexOf(fe))
        return true
      }
      const fb = this.open[fbIdx]!
      const common = this.open[feIdx - 1]!
      let bookmark = fi
      let bookmarkMoved = false
      let nodeIdx = fbIdx
      let lastNode = fb
      // pendingRedirects: replaced elements whose new location isn't known yet.
      let pendStart = this.pendRedir.length = 0
      const fbFlags = t.flags[fb]!
      if ((fbFlags & F_SAN) !== 0) {
        lastNode = 0
        if ((fbFlags & F_SAN_REPLACE) !== 0) this.pendRedir.push(fb)
      }
      for (let inner = 1; ; inner++) {
        nodeIdx--
        let node = this.open[nodeIdx]!
        if (node === fe) break
        let ai = (t.flags[node]! & F_IN_AFE) !== 0 ? this.afeIndexOf(node) : -1
        if (inner > 3 && ai >= 0) {
          this.afeRemoveAt(ai)
          if (ai < bookmark) bookmark--
          ai = -1
        }
        if (ai < 0) {
          this.removeFromStackAt(nodeIdx)
          continue
        }
        const clone = this.cloneElement(node)
        t.flags[node]! &= ~(F_IN_AFE | F_IN_STACK)
        t.flags[clone]! |= F_IN_AFE | F_IN_STACK
        this.afe[ai] = clone
        this.open[nodeIdx] = clone
        node = clone
        if (!bookmarkMoved) {
          bookmark = ai + 1
          bookmarkMoved = true
        }
        const f = t.flags[node]!
        if ((f & F_SAN_REPLACE) === 0) {
          for (let i = pendStart; i < this.pendRedir.length; i++) this.setRedirect(this.pendRedir[i]!, node, 0)
          this.pendRedir.length = pendStart = 0
        }
        if ((f & F_SAN) === 0) {
          if (lastNode !== 0) {
            t.detach(lastNode)
            t.appendChild(node, lastNode)
          }
          lastNode = node
        } else if ((f & F_SAN_REMOVE) !== 0) {
          if (lastNode !== 0) t.detach(lastNode)
          lastNode = 0
        } else {
          this.pendRedir.push(node)
        }
      }
      this.place(common)
      const target = this.insParent
      const ref = this.insRef
      for (let i = pendStart; i < this.pendRedir.length; i++) this.setRedirect(this.pendRedir[i]!, target, ref)
      this.pendRedir.length = 0
      if (lastNode !== 0) {
        t.detach(lastNode)
        let ok = t.kind[target] !== NodeKind.DOCUMENT && (ref === 0 || t.parent[ref] === target)
        for (let p = target; ok && p !== 0; p = t.parent[p]!) if (p === lastNode) ok = false
        if (ok) t.insertBefore(target, lastNode, ref)
      }
      const ne = this.cloneElement(fe)
      const neFlags = t.flags[ne]!
      if ((neFlags & F_SAN_REPLACE) !== 0) {
        this.adjustedAt(fb)
        this.setRedirect(ne, this.insParent, this.insRef)
      } else {
        t.moveChildren(fb, ne)
        if ((neFlags & F_SAN_REMOVE) === 0) {
          this.adjustedAt(fb)
          t.insertBefore(this.insParent, ne, this.insRef)
        }
      }
      const fi2 = this.afeIndexOf(fe)
      this.afeRemoveAt(fi2)
      if (fi2 < bookmark) bookmark--
      this.afeInsertAt(bookmark, ne)
      this.removeFromStack(fe)
      const fbAt = this.stackIndexOf(fb)
      if (this.openLen === this.open.length) {
        const g = new Int32Array(this.open.length * 2)
        g.set(this.open)
        this.open = g
      }
      this.open.copyWithin(fbAt + 2, fbAt + 1, this.openLen)
      this.open[fbAt + 1] = ne
      this.openLen++
      t.flags[ne]! |= F_IN_STACK
      this.tagCount[subject]!++
      // Replaced elements below newElement now have it between them and furthestBlock.
      for (let j = fbAt + 2; j < this.openLen; j++) {
        const below = this.open[j]!
        if ((t.flags[below]! & F_SAN_REPLACE) === 0) break
        this.adjustedAt(ne)
        this.setRedirect(below, this.insParent, this.insRef)
      }
    }
    return true
  }

  // ---- Creating and inserting nodes ----

  /** Set insParent/insRef to the appropriate place for inserting a node (adjusted). */
  private place(override: number): void {
    const t = this.tree
    let target = override !== 0 ? override : this.open[this.openLen - 1]!
    let ref = 0
    if (this.foster && t.ns[target] === HTML && (TAG_FLAGS[t.tag[target]!]! & G.FOSTER_TARGET) !== 0) {
      let i = this.openLen - 1
      for (; i >= 0; i--) {
        const n = this.open[i]!
        if (t.ns[n] === HTML && (t.tag[n] === T.TABLE || t.tag[n] === T.TEMPLATE)) break
      }
      if (i < 0) {
        target = this.open[0]!
      } else {
        const lt = this.open[i]!
        if (t.tag[lt] === T.TEMPLATE) {
          target = lt
        } else if (t.parent[lt] !== 0) {
          target = t.parent[lt]!
          ref = lt
        } else {
          target = this.open[i - 1]!
        }
      }
    }
    if (t.tag[target] === T.TEMPLATE && t.ns[target] === HTML && t.kind[target] === ELEMENT) {
      const patch = this.patches.size > 0 ? this.patches.get(target) : undefined
      if (patch === undefined) {
        target = t.c[target]!
        ref = 0
      } else {
        target = patch[0]!
        const end = patch[2]!
        ref = end !== 0 && t.parent[end] === target ? end : 0
      }
    }
    if (target === this.redirectFrom) target = t.root
    else if ((t.flags[target]! & F_SAN_REPLACE) !== 0 && this.san !== null) {
      // The insertion target redirection map (a replaced element is never inserted).
      ref = this.redirRef[target]!
      target = this.redirParent[target]!
    }
    this.insParent = target
    this.insRef = ref
  }

  /** "The adjusted insertion location" given (parent, null), as the adoption agency algorithm uses it. */
  private adjustedAt(parent: number): void {
    const t = this.tree
    let ref = 0
    if (parent === this.redirectFrom) parent = t.root
    else if ((t.flags[parent]! & F_SAN_REPLACE) !== 0) {
      ref = this.redirRef[parent]!
      parent = this.redirParent[parent]!
    }
    this.insParent = parent
    this.insRef = ref
  }

  private setRedirect(n: number, parent: number, ref: number): void {
    if (n >= this.redirParent.length) {
      const len = Math.max(256, this.tree.kind.length)
      const p = new Int32Array(len)
      const r = new Int32Array(len)
      p.set(this.redirParent)
      r.set(this.redirRef)
      this.redirParent = p
      this.redirRef = r
    }
    this.redirParent[n] = parent
    this.redirRef[n] = ref
  }

  /** Apply the sanitizer to a new element: its action, and its attributes. */
  private sanitizeNew(n: number): void {
    const san = this.san!
    const t = this.tree
    const action = san.elementAction(t, n)
    if (action === 1) t.flags[n]! |= F_SAN_REMOVE
    else if (action === 2) t.flags[n]! |= F_SAN_REPLACE
    if (t.b[n]! > t.a[n]!) san.filterAttributes(t, n, t.a[n]!, t.b[n]!)
    if (action === 0 && san.addAttributes !== undefined) san.addAttributes(t, n)
  }

  /**
   * The sanitizer's part of "insert an element at the adjusted insertion
   * location", for the location in insParent/insRef: false if the element
   * must not be inserted (removed, replaced with its children, or one of the
   * spec's guards).
   */
  private sanitizedInsert(n: number): boolean {
    const t = this.tree
    const parent = this.insParent
    if (t.parent[n] !== 0) return false
    // Only a node with children can be an ancestor (the walk is O(depth)).
    if (t.firstChild[n] !== 0) for (let p = parent; p !== 0; p = t.parent[p]!) if (p === n) return false
    const f = t.flags[n]!
    if ((f & F_SAN_REPLACE) !== 0) {
      this.setRedirect(n, parent, this.insRef)
      return false
    }
    return (f & F_SAN_REMOVE) === 0
  }

  /** Create an element for the current tag token in `ns`, with namespace-specific attribute adjustments. */
  private createElement(ns: number): number {
    const t = this.tree
    const tok = this.tok
    const n = t.alloc(ELEMENT)
    const id = tok.tagId
    t.ns[n] = ns
    t.tag[n] = id
    if (id === 0) {
      if (tok.nameInBuf) {
        t.c[n] = t.copyChars(tok.buf, tok.nameStart, tok.nameEnd)
        t.d[n] = t.charsLen
        t.flags[n] = F_NAME_IN_BUF
      } else {
        t.c[n] = tok.nameStart
        t.d[n] = tok.nameEnd
      }
    }
    const count = tok.attrCount
    if (count > 0) this.copyAttrs(n, ns)
    if (this.san !== null) this.sanitizeNew(n)
    if (ns === HTML) {
      if (id === T.TEMPLATE) t.c[n] = t.alloc(NodeKind.FRAGMENT)
      else if (id === T.OPTION && this.hasAttr(n, 'selected')) t.flags[n]! |= F_SELECTED
    } else if (ns === MATHML && id === T.ANNOTATION_XML && count > 0) {
      if (this.tokenAttr('encoding', 'text/html') || this.tokenAttr('encoding', 'application/xhtml+xml')) {
        t.flags[n]! |= F_HTML_IP
      }
    }
    return n
  }

  /** Create an HTML element with no attributes (a "fake" start tag token). */
  private createHtmlElementNamed(tag: number): number {
    const t = this.tree
    const n = t.alloc(ELEMENT)
    t.ns[n] = HTML
    t.tag[n] = tag
    if (this.san !== null) this.sanitizeNew(n)
    return n
  }

  private copyAttrs(n: number, ns: number): void {
    const t = this.tree
    const tok = this.tok
    const count = tok.attrCount
    const first = t.allocAttrs(count)
    const src = tok.attrs
    for (let i = 0; i < count; i++) {
      const s = i * TOK_STRIDE
      const r = (first + i) * ATTR_STRIDE
      const tf = src[s + 4]!
      let f = 0
      let ns0 = src[s]!
      let ne0 = src[s + 1]!
      let vs = src[s + 2]!
      let ve = src[s + 3]!
      if ((tf & 1) !== 0) {
        ns0 = t.copyChars(tok.buf, ns0, ne0)
        ne0 = t.charsLen
        f |= ATTR_NAME_IN_BUF
      }
      if ((tf & 2) !== 0) {
        vs = t.copyChars(tok.buf, vs, ve)
        ve = t.charsLen
        f |= ATTR_VALUE_IN_BUF
      }
      if (ns !== HTML) f |= this.adjustAttr(ns0, ne0, (f & ATTR_NAME_IN_BUF) !== 0, ns) << ATTR_ADJ_SHIFT
      const a = t.attrs
      a[r] = ns0
      a[r + 1] = ne0
      a[r + 2] = vs
      a[r + 3] = ve
      a[r + 4] = f
    }
    t.a[n] = first
    t.b[n] = first + count
  }

  /** Adjusted attribute name id for a foreign element's attribute name, or 0. */
  private adjustAttr(s: number, e: number, inBuf: boolean, ns: number): number {
    const cands = ADJ_BY_LEN[e - s]
    if (cands === undefined) return 0
    const t = this.tree
    for (const id of cands) {
      if (id === ADJ_MATHML ? ns !== MATHML : id < ADJ_FOREIGN_FIRST ? ns !== SVG || id < ADJ_SVG_FIRST : false) continue
      const name = ADJ_TOKEN_NAME[id]!
      let i = 0
      for (; i < name.length; i++) {
        const c = inBuf ? t.chars[s + i]! : t.input.charCodeAt(s + i)
        if (c !== name.charCodeAt(i)) break
      }
      if (i === name.length) return id
    }
    return 0
  }

  private attrIndexOf(n: number, name: string): number {
    const t = this.tree
    const at = t.attrs
    for (let i = t.a[n]!, e = t.b[n]!; i < e; i++) {
      const r = i * ATTR_STRIDE
      if (at[r + 4]! >>> ATTR_ADJ_SHIFT !== 0 || (at[r + 4]! & ATTR_REMOVED) !== 0) continue
      const s = at[r]!
      if (at[r + 1]! - s !== name.length) continue
      const inBuf = (at[r + 4]! & ATTR_NAME_IN_BUF) !== 0
      let j = 0
      for (; j < name.length; j++) {
        const c = inBuf ? t.chars[s + j]! : t.input.charCodeAt(s + j)
        if (c !== name.charCodeAt(j)) break
      }
      if (j === name.length) return i
    }
    return -1
  }

  private hasAttr(n: number, name: string): boolean {
    return this.attrIndexOf(n, name) >= 0
  }

  private attrValueOf(n: number, name: string): string | null {
    const i = this.attrIndexOf(n, name)
    return i < 0 ? null : this.tree.attrValue(i)
  }

  /** The current token has attribute `name` (whose value, if given, is an ASCII case-insensitive match for lowercase `value`). */
  private tokenAttr(name: string, value?: string): boolean {
    const tok = this.tok
    const a = tok.attrs
    for (let i = 0; i < tok.attrCount; i++) {
      const r = i * TOK_STRIDE
      if (!this.tokRangeIs(a[r]!, a[r + 1]!, (a[r + 4]! & 1) !== 0, name, false)) continue
      return value === undefined || this.tokRangeIs(a[r + 2]!, a[r + 3]!, (a[r + 4]! & 2) !== 0, value, true)
    }
    return false
  }

  private tokRangeIs(s: number, e: number, inBuf: boolean, str: string, caseless: boolean): boolean {
    if (e - s !== str.length) return false
    const sp = inBuf ? SP_TOK : SP_INPUT
    for (let i = 0; i < str.length; i++) {
      let c = this.charAt(s + i, sp)
      if (caseless && (c - 0x41) >>> 0 < 26) c += 0x20
      if (c !== str.charCodeAt(i)) return false
    }
    return true
  }

  private cloneElement(n: number): number {
    const t = this.tree
    const c = t.alloc(ELEMENT)
    t.ns[c] = t.ns[n]!
    t.tag[c] = t.tag[n]!
    t.flags[c] = t.flags[n]! & F_CLONED
    t.a[c] = t.a[n]!
    t.b[c] = t.b[n]!
    t.c[c] = t.c[n]!
    t.d[c] = t.d[n]!
    return c
  }

  /** Insert an element at the adjusted insertion location and push it. */
  private insertElement(n: number): void {
    this.place(0)
    if (this.san === null || this.sanitizedInsert(n)) {
      this.tree.insertBefore(this.insParent, n, this.insRef)
      this.inserted(n)
    }
    this.push(n)
  }

  /** Insert an HTML element for the current start tag token. */
  private insertHtmlElement(): number {
    const n = this.createElement(HTML)
    this.insertElement(n)
    return n
  }

  private insertHtmlElementNamed(tag: number): number {
    const n = this.createHtmlElementNamed(tag)
    this.insertElement(n)
    return n
  }

  private insertForeignElement(ns: number): number {
    const n = this.createElement(ns)
    this.insertElement(n)
    return n
  }

  /** Insert the characters [s, e) of space `sp` at the appropriate place, merging with a preceding text node. */
  private insertChars(s: number, e: number, sp: number): void {
    if (s >= e) return
    this.place(0)
    const t = this.tree
    const parent = this.insParent
    if (t.kind[parent] === NodeKind.DOCUMENT) return
    if (sp === SP_TOK) {
      s = t.copyChars(this.tok.buf, s, e)
      e = t.charsLen
      sp = SP_ARENA
    }
    const inBuf = sp === SP_ARENA
    const ref = this.insRef
    const prev = ref !== 0 ? t.prevSibling[ref]! : t.lastChild[parent]!
    if (prev !== 0 && t.kind[prev] === TEXT) {
      this.appendText(prev, s, e, inBuf)
      return
    }
    const n = t.alloc(TEXT)
    t.a[n] = s
    t.b[n] = e
    if (inBuf) t.flags[n] = F_DATA_IN_BUF
    t.insertBefore(parent, n, ref)
  }

  /** Append data to a text node: extend its last segment if contiguous, else add one. */
  private appendText(n: number, s: number, e: number, inBuf: boolean): void {
    const t = this.tree
    const last = t.d[n]!
    if (last === 0) {
      if (((t.flags[n]! & F_DATA_IN_BUF) !== 0) === inBuf && t.b[n] === s) {
        t.b[n] = e
        return
      }
    } else {
      const g = t.segs
      if ((g[last + 2] === 1) === inBuf && g[last + 1] === s) {
        g[last + 1] = e
        return
      }
    }
    const seg = t.allocSeg()
    const g = t.segs
    g[seg] = s
    g[seg + 1] = e
    g[seg + 2] = inBuf ? 1 : 0
    g[seg + 3] = 0
    if (last === 0) t.c[n] = seg
    else g[last + 3] = seg
    t.d[n] = seg
  }

  /** Insert a comment (data from the token) at `parent` (0: the appropriate place). */
  private insertComment(parent: number): void {
    if (this.san !== null && !this.san.comments) return
    const t = this.tree
    const n = t.alloc(NodeKind.COMMENT)
    this.setData(n)
    if (parent === 0) {
      this.place(0)
      t.insertBefore(this.insParent, n, this.insRef)
    } else {
      t.appendChild(parent === this.redirectFrom ? t.root : parent, n)
    }
  }

  private insertPI(parent: number): void {
    const t = this.tree
    const tok = this.tok
    const n = t.alloc(NodeKind.PROCESSING_INSTRUCTION)
    this.setData(n)
    if (tok.nameInBuf) {
      t.c[n] = t.copyChars(tok.buf, tok.nameStart, tok.nameEnd)
      t.d[n] = t.charsLen
      t.flags[n]! |= F_NAME_IN_BUF
    } else {
      t.c[n] = tok.nameStart
      t.d[n] = tok.nameEnd
    }
    if (this.san !== null && !this.san.allowsProcessingInstruction(t, n)) return
    if (parent === 0) {
      this.place(0)
      t.insertBefore(this.insParent, n, this.insRef)
    } else {
      t.appendChild(parent === this.redirectFrom ? t.root : parent, n)
    }
  }

  private setData(n: number): void {
    const t = this.tree
    const tok = this.tok
    if (tok.textInBuf) {
      t.a[n] = t.copyChars(tok.buf, tok.textStart, tok.textEnd)
      t.b[n] = t.charsLen
      t.flags[n] = F_DATA_IN_BUF
    } else {
      t.a[n] = tok.textStart
      t.b[n] = tok.textEnd
    }
  }

  private insertDoctype(): void {
    const t = this.tree
    const tok = this.tok
    const n = t.alloc(NodeKind.DOCTYPE)
    const r = t.allocAttrs(2)
    const set = (rec: number, slot: number, s: number, e: number, inBuf: boolean, flag: number) => {
      if (s < 0) {
        s = e = 0
        inBuf = false
      } else if (inBuf) {
        s = t.copyChars(tok.buf, s, e)
        e = t.charsLen
      }
      const a = t.attrs
      a[rec * ATTR_STRIDE + slot] = s
      a[rec * ATTR_STRIDE + slot + 1] = e
      if (inBuf) a[rec * ATTR_STRIDE + 4]! |= flag
    }
    t.attrs.fill(0, r * ATTR_STRIDE, (r + 2) * ATTR_STRIDE)
    set(r, 0, tok.nameStart, tok.nameEnd, tok.nameInBuf, ATTR_NAME_IN_BUF)
    set(r, 2, tok.publicStart, tok.publicEnd, tok.publicInBuf, ATTR_VALUE_IN_BUF)
    set(r + 1, 2, tok.systemStart, tok.systemEnd, tok.systemInBuf, ATTR_VALUE_IN_BUF)
    t.a[n] = r
    t.b[n] = r + 2
    t.appendChild(t.root, n)
  }

  // ---- Customizable <select> DOM behavior triggered by parsing ----

  /** HTML element insertion (and post-connection) steps the parser can trigger. */
  private inserted(n: number): void {
    const t = this.tree
    if (t.ns[n] !== HTML) return
    const tag = t.tag[n]
    if (tag === T.OPTION) {
      const sel = this.nearestSelect(n)
      const old = t.d[n]!
      t.d[n] = sel
      if (old !== sel) {
        if (old !== 0) this.selectednessSetting(old)
        if (sel !== 0) this.selectednessSetting(sel)
      }
      if (sel !== 0 && (t.flags[n]! & F_SELECTED) !== 0 && this.isConnected(n)) this.updateSelectedcontents(sel)
    } else if (tag === T.SELECTEDCONTENT) {
      const sel = this.recalcSelectedcontentDisabled(n)
      if ((t.flags[n]! & F_SC_DISABLED) === 0 && sel !== 0 && !this.hasAttr(sel, 'multiple') && this.isConnected(n)) {
        this.updateSelectedcontent(sel, n)
      }
    }
  }

  private optionPopped(n: number): void {
    const t = this.tree
    const sel = t.d[n]!
    if (sel !== 0 && (t.flags[n]! & F_SELECTED) !== 0) this.updateSelectedcontents(sel)
  }

  private isConnected(n: number): boolean {
    const t = this.tree
    while (t.parent[n] !== 0) n = t.parent[n]!
    return t.kind[n] === NodeKind.DOCUMENT
  }

  private nearestSelect(n: number): number {
    const t = this.tree
    let optgroup = 0
    for (let p = t.parent[n]!; p !== 0; p = t.parent[p]!) {
      if (t.kind[p] !== ELEMENT || t.ns[p] !== HTML) continue
      const tag = t.tag[p]
      if (tag === T.DATALIST || tag === T.HR || tag === T.OPTION) return 0
      if (tag === T.OPTGROUP) {
        if (optgroup !== 0) return 0
        optgroup = p
      }
      if (tag === T.SELECT) return p
    }
    return 0
  }

  /** Next node in tree order within `root`, skipping n's descendants if `skip`. */
  private nextInTree(n: number, root: number, skip: boolean): number {
    const t = this.tree
    if (!skip && t.firstChild[n] !== 0) return t.firstChild[n]!
    while (n !== root) {
      if (t.nextSibling[n] !== 0) return t.nextSibling[n]!
      n = t.parent[n]!
    }
    return 0
  }

  /** Calls `fn` for each option in select's list of options; stops when it returns true. */
  private firstOption(sel: number, fn: (opt: number) => boolean): number {
    const t = this.tree
    let n = t.firstChild[sel]!
    while (n !== 0) {
      let skip = false
      if (t.kind[n] === ELEMENT && t.ns[n] === HTML) {
        const tag = t.tag[n]
        if (tag === T.OPTION && fn(n)) return n
        if (tag === T.SELECT || tag === T.HR || tag === T.OPTION || tag === T.DATALIST) {
          skip = true
        } else if (tag === T.OPTGROUP) {
          for (let p = t.parent[n]!; p !== sel && p !== 0; p = t.parent[p]!) {
            if (this.isHtml(p, T.OPTGROUP)) {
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
    if (this.hasAttr(opt, 'disabled')) return true
    const p = this.tree.parent[opt]!
    return p !== 0 && this.isHtml(p, T.OPTGROUP) && this.hasAttr(p, 'disabled')
  }

  private selectednessSetting(sel: number): boolean {
    if (this.hasAttr(sel, 'multiple')) return false
    const t = this.tree
    let changed = false
    let firstEnabled = 0
    let lastSelected = 0
    this.firstOption(sel, (opt) => {
      if ((t.flags[opt]! & F_SELECTED) !== 0) {
        if (lastSelected !== 0) {
          t.flags[lastSelected]! &= ~F_SELECTED
          changed = true
        }
        lastSelected = opt
      }
      if (firstEnabled === 0 && !this.optionDisabled(opt)) firstEnabled = opt
      return false
    })
    if (lastSelected === 0 && firstEnabled !== 0 && this.displaySize(sel) === 1) {
      t.flags[firstEnabled]! |= F_SELECTED
      changed = true
    }
    return changed
  }

  private displaySize(sel: number): number {
    const v = this.attrValueOf(sel, 'size')
    if (v !== null) {
      // Rules for parsing non-negative integers.
      let i = 0
      while (i < v.length && isWs(v.charCodeAt(i)) && v.charCodeAt(i) !== 0x0d) i++
      let neg = false
      if (v[i] === '-') {
        neg = true
        i++
      } else if (v[i] === '+') {
        i++
      }
      const start = i
      let value = 0
      while (i < v.length && v.charCodeAt(i) >= 0x30 && v.charCodeAt(i) <= 0x39) value = value * 10 + (v.charCodeAt(i++) - 0x30)
      if (i > start && !(neg && value !== 0)) return value
    }
    return this.hasAttr(sel, 'multiple') ? 4 : 1
  }

  private updateSelectedcontents(sel: number): void {
    if (this.hasAttr(sel, 'multiple')) return
    const t = this.tree
    for (let n = t.firstChild[sel]!; n !== 0; n = this.nextInTree(n, sel, false)) {
      if (this.isHtml(n, T.SELECTEDCONTENT) && t.kind[n] === ELEMENT && (t.flags[n]! & F_SC_DISABLED) === 0) {
        this.updateSelectedcontent(sel, n)
      }
    }
  }

  private updateSelectedcontent(sel: number, sc: number): void {
    const t = this.tree
    if ((t.flags[sc]! & F_SC_DISABLED) !== 0) return
    const opt = this.firstOption(sel, (o) => (t.flags[o]! & F_SELECTED) !== 0)
    while (t.firstChild[sc] !== 0) t.detach(t.firstChild[sc]!)
    if (opt === 0) return
    for (let c = t.firstChild[opt]!; c !== 0; c = t.nextSibling[c]!) t.appendChild(sc, this.cloneSubtree(c))
  }

  private cloneSubtree(n: number): number {
    const t = this.tree
    const c = t.alloc(t.kind[n]!)
    t.ns[c] = t.ns[n]!
    t.tag[c] = t.tag[n]!
    t.flags[c] = t.flags[n]! & ~(F_IN_STACK | F_IN_AFE)
    t.a[c] = t.a[n]!
    t.b[c] = t.b[n]!
    t.c[c] = t.c[n]!
    t.d[c] = t.d[n]!
    if (t.kind[n] === TEXT && t.c[n] !== 0) {
      // Copy the segment chain: the original may still grow.
      t.c[c] = t.d[c] = 0
      for (let s = t.c[n]!; s !== 0; s = t.segs[s + 3]!) {
        const g = t.segs
        this.appendText(c, g[s]!, g[s + 1]!, g[s + 2] === 1)
      }
    } else if (t.kind[n] === ELEMENT) {
      if (t.ns[n] === HTML && t.tag[n] === T.TEMPLATE) {
        const frag = t.alloc(NodeKind.FRAGMENT)
        t.c[c] = frag
        for (let k = t.firstChild[t.c[n]!]!; k !== 0; k = t.nextSibling[k]!) t.appendChild(frag, this.cloneSubtree(k))
      } else if (t.ns[n] === HTML && t.tag[n] === T.OPTION) {
        t.d[c] = 0
      }
      for (let k = t.firstChild[n]!; k !== 0; k = t.nextSibling[k]!) t.appendChild(c, this.cloneSubtree(k))
    }
    return c
  }

  private recalcSelectedcontentDisabled(sc: number): number {
    const t = this.tree
    let nearest = 0
    t.flags[sc]! &= ~F_SC_DISABLED
    for (let p = t.parent[sc]!; p !== 0; p = t.parent[p]!) {
      if (t.kind[p] !== ELEMENT || t.ns[p] !== HTML) continue
      const tag = t.tag[p]
      if (tag === T.SELECT) {
        if (nearest === 0) {
          nearest = p
          continue
        }
        t.flags[sc]! |= F_SC_DISABLED
        break
      }
      if (tag === T.OPTION || tag === T.SELECTEDCONTENT) {
        t.flags[sc]! |= F_SC_DISABLED
        break
      }
    }
    return nearest
  }

  // ---- Insertion modes ----

  private initial(k: TokenKind): boolean {
    const t = this.tree
    if (k === COMMENT) {
      this.insertComment(t.root)
      return false
    }
    if (k === PI) {
      this.insertPI(t.root)
      return false
    }
    if (k === DOCTYPE) {
      this.insertDoctype()
      if (this.doctypeIsQuirks()) t.quirksMode = 1
      else if (this.doctypeIsLimitedQuirks()) t.quirksMode = 2
      this.mode = BEFORE_HTML
      return false
    }
    t.quirksMode = 1
    this.mode = BEFORE_HTML
    return true
  }

  private doctypeIsQuirks(): boolean {
    const tok = this.tok
    if (tok.forceQuirks || tok.name() !== 'html') return true
    const pub = tok.publicId()?.toLowerCase()
    const sys = tok.systemId()?.toLowerCase()
    if (pub === '-//w3o//dtd w3 html strict 3.0//en//' || pub === '-/w3c/dtd html 4.0 transitional/en' || pub === 'html') {
      return true
    }
    if (sys === 'http://www.ibm.com/data/dtd/v11/ibmxhtml1-transitional.dtd') return true
    if (pub === undefined) return false
    for (const p of QUIRKS_PUBLIC_PREFIXES) if (pub.startsWith(p)) return true
    if (sys === undefined && (pub.startsWith('-//w3c//dtd html 4.01 frameset//') || pub.startsWith('-//w3c//dtd html 4.01 transitional//'))) {
      return true
    }
    return false
  }

  private doctypeIsLimitedQuirks(): boolean {
    const tok = this.tok
    const pub = tok.publicId()?.toLowerCase()
    if (pub === undefined) return false
    if (pub.startsWith('-//w3c//dtd xhtml 1.0 frameset//') || pub.startsWith('-//w3c//dtd xhtml 1.0 transitional//')) return true
    const sys = tok.systemId()
    return sys !== null && (pub.startsWith('-//w3c//dtd html 4.01 frameset//') || pub.startsWith('-//w3c//dtd html 4.01 transitional//'))
  }

  private beforeHtml(k: TokenKind): boolean {
    const t = this.tree
    if (k === DOCTYPE) return false
    if (k === COMMENT) {
      this.insertComment(t.root)
      return false
    }
    if (k === PI) {
      this.insertPI(t.root)
      return false
    }
    const id = this.tok.tagId
    if (k === START_TAG && id === T.HTML) {
      const n = this.createElement(HTML)
      t.appendChild(t.root, n)
      this.htmlEl = n
      this.push(n)
      this.mode = BEFORE_HEAD
      return false
    }
    if (k === END_TAG && id !== T.HEAD && id !== T.BODY && id !== T.HTML && id !== T.BR) return false
    this.beforeHtmlAnythingElse()
    return true
  }

  private beforeHtmlAnythingElse(): void {
    const t = this.tree
    const n = this.createHtmlElementNamed(T.HTML)
    t.appendChild(t.root, n)
    this.htmlEl = n
    this.push(n)
    this.mode = BEFORE_HEAD
  }

  private beforeHead(k: TokenKind): boolean {
    if (k === COMMENT) {
      this.insertComment(0)
      return false
    }
    if (k === PI) {
      this.insertPI(0)
      return false
    }
    if (k === DOCTYPE) return false
    const id = this.tok.tagId
    if (k === START_TAG) {
      if (id === T.HTML) return this.inBody(k)
      if (id === T.HEAD) {
        this.headEl = this.insertHtmlElement()
        this.mode = IN_HEAD
        return false
      }
    } else if (k === END_TAG && id !== T.HEAD && id !== T.BODY && id !== T.HTML && id !== T.BR) {
      return false
    }
    this.headEl = this.insertHtmlElementNamed(T.HEAD)
    this.mode = IN_HEAD
    return true
  }

  private inHead(k: TokenKind): boolean {
    if (k === COMMENT) {
      this.insertComment(0)
      return false
    }
    if (k === PI) {
      this.insertPI(0)
      return false
    }
    if (k === DOCTYPE) return false
    const tok = this.tok
    const id = tok.tagId
    if (k === START_TAG) {
      switch (id) {
        case T.HTML:
          return this.inBody(k)
        case T.BASE:
        case T.BASEFONT:
        case T.BGSOUND:
        case T.LINK:
        case T.META:
          this.insertHtmlElement()
          this.pop()
          return false
        case T.TITLE:
          this.genericText(State.RCDATA)
          return false
        case T.NOSCRIPT:
          if (!this.scripting) {
            this.insertHtmlElement()
            this.mode = IN_HEAD_NOSCRIPT
            return false
          }
          this.genericText(State.RAWTEXT)
          return false
        case T.NOFRAMES:
        case T.STYLE:
          this.genericText(State.RAWTEXT)
          return false
        case T.SCRIPT:
          this.insertHtmlElement()
          tok.setState(State.SCRIPT_DATA)
          this.origMode = this.mode
          this.mode = TEXT_MODE
          return false
        case T.TEMPLATE:
          this.startTemplate()
          return false
        case T.HEAD:
          return false
      }
    } else if (k === END_TAG) {
      switch (id) {
        case T.HEAD:
          this.pop()
          this.mode = AFTER_HEAD
          return false
        case T.BODY:
        case T.HTML:
        case T.BR:
          break
        case T.TEMPLATE:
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
    this.afeAppend(0)
    this.framesetOk = false
    this.mode = IN_TEMPLATE
    this.pushTemplateMode(IN_TEMPLATE)
    const t = this.tree
    const n = this.createElement(HTML)
    // The insertion location is computed before the template is pushed (after
    // that, the appropriate place would be inside its contents).
    this.place(0)
    const parent = this.insParent
    let ref = this.insRef
    this.push(n)
    // A removed or replaced template is never inserted (it has no children, only contents).
    if (this.san !== null && ((t.flags[n]! & F_SAN) !== 0 || !this.sanitizedInsert(n))) return
    if (this.tok.attrCount > 0) {
      const i = this.attrIndexOf(n, 'for')
      if (i >= 0) this.preparePatching(parent, n, t.attrValue(i))
    }
    if (ref !== 0 && t.parent[ref] !== parent) ref = 0
    t.insertBefore(parent, n, ref)
  }

  /**
   * Prepare content patching (<template for>): find the marker processing
   * instructions named `name` under `scope`; the template's contents then go
   * there instead of into its template contents.
   */
  private preparePatching(scope: number, template: number, name: string): void {
    if (name === '') return
    const t = this.tree
    if (!this.isFragment && this.isHtml(scope, T.BODY) && t.parent[scope] === this.htmlEl && t.kind[scope] === ELEMENT) {
      scope = this.htmlEl
    }
    let start = 0
    let end = 0
    for (let n = t.firstChild[scope]!; n !== 0; n = this.nextInTree(n, scope, false)) {
      if (t.kind[n] !== NodeKind.PROCESSING_INSTRUCTION) continue
      if (this.piAttr(n, 'name') !== name) continue
      const target = t.localName(n)
      if (target === 'marker') {
        start = end = n
        break
      }
      if (target === 'start') {
        start = n
        let nesting = 0
        for (let sib = t.nextSibling[n]!; sib !== 0; sib = t.nextSibling[sib]!) {
          if (t.kind[sib] !== NodeKind.PROCESSING_INSTRUCTION) continue
          const st = t.localName(sib)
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
    if (start === 0) return
    this.patches.set(template, [t.parent[start]!, start, end])
    if (start === end) return
    for (let n = t.nextSibling[start]!; n !== 0 && n !== end; ) {
      const next = t.nextSibling[n]!
      t.detach(n)
      n = next
    }
  }

  /** A processing instruction's pseudo-attribute (DOM "get a processing instruction attribute"). */
  private piAttr(pi: number, name: string): string | null {
    return parsePseudoAttrs(this.tree.data(pi))?.get(name) ?? null
  }

  private endTemplate(): void {
    if (!this.hasTemplateOnStack()) return
    this.generateImpliedEndTagsThoroughly()
    if (this.patches.size > 0) {
      const t = this.tree
      for (let i = this.openLen - 1; i >= 0; i--) {
        const n = this.open[i]!
        if (!this.isHtml(n, T.TEMPLATE)) continue
        const patch = this.patches.get(n)
        if (patch !== undefined) {
          t.detach(patch[1]!)
          if (patch[2] !== 0) t.detach(patch[2]!)
          this.patches.delete(n)
        }
        break
      }
    }
    this.popUntil(T.TEMPLATE)
    this.clearFormattingToMarker()
    this.tmodesLen--
    this.resetInsertionMode()
  }

  private genericText(state: State): void {
    this.insertHtmlElement()
    this.tok.setState(state)
    this.origMode = this.mode
    this.mode = TEXT_MODE
  }

  private inHeadNoscript(k: TokenKind): boolean {
    if (k === DOCTYPE) return false
    const id = this.tok.tagId
    if (k === COMMENT || k === PI) return this.inHead(k)
    if (k === START_TAG) {
      switch (id) {
        case T.HTML:
          return this.inBody(k)
        case T.BASEFONT:
        case T.BGSOUND:
        case T.LINK:
        case T.META:
        case T.NOFRAMES:
        case T.STYLE:
          return this.inHead(k)
        case T.HEAD:
        case T.NOSCRIPT:
          return false
      }
    } else if (k === END_TAG) {
      if (id === T.NOSCRIPT) {
        this.pop()
        this.mode = IN_HEAD
        return false
      }
      if (id !== T.BR) return false
    }
    this.pop()
    this.mode = IN_HEAD
    return true
  }

  private afterHead(k: TokenKind): boolean {
    if (k === COMMENT) {
      this.insertComment(0)
      return false
    }
    if (k === PI) {
      this.insertPI(0)
      return false
    }
    if (k === DOCTYPE) return false
    const id = this.tok.tagId
    if (k === START_TAG) {
      switch (id) {
        case T.HTML:
          return this.inBody(k)
        case T.BODY:
          this.insertHtmlElement()
          this.framesetOk = false
          this.mode = IN_BODY
          return false
        case T.FRAMESET:
          this.insertHtmlElement()
          this.mode = IN_FRAMESET
          return false
        case T.BASE:
        case T.BASEFONT:
        case T.BGSOUND:
        case T.LINK:
        case T.META:
        case T.NOFRAMES:
        case T.SCRIPT:
        case T.STYLE:
        case T.TEMPLATE:
        case T.TITLE: {
          const head = this.headEl
          this.push(head)
          const r = this.inHead(k)
          this.removeFromStack(head)
          return r
        }
        case T.HEAD:
          return false
      }
    } else if (k === END_TAG) {
      if (id === T.TEMPLATE) return this.inHead(k)
      if (id !== T.BODY && id !== T.HTML && id !== T.BR) return false
    }
    this.insertHtmlElementNamed(T.BODY)
    this.framesetOk = true
    this.mode = IN_BODY
    return true
  }

  private inBody(k: TokenKind): boolean {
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
      case DOCTYPE:
        return false
      case EOF:
        if (this.tmodesLen > 0) return this.inTemplate(k)
        this.stop()
        return false
    }
    return false
  }

  private bodyStartTag(): boolean {
    const tok = this.tok
    const t = this.tree
    const id = tok.tagId
    switch (G.BODY_START[id]) {
      case G.B_HTML:
        if (!this.hasTemplateOnStack()) this.mergeAttrs(this.open[0]!)
        return false
      case G.B_HEAD_RULES:
        return this.inHead(START_TAG)
      case G.B_BODY: {
        if (this.openLen < 2 || !this.isHtml(this.open[1]!, T.BODY) || this.hasTemplateOnStack()) return false
        this.framesetOk = false
        this.mergeAttrs(this.open[1]!)
        return false
      }
      case G.B_FRAMESET: {
        if (this.openLen < 2 || !this.isHtml(this.open[1]!, T.BODY)) return false
        if (!this.framesetOk) return false
        t.detach(this.open[1]!)
        while (this.openLen > 1) this.pop()
        this.insertHtmlElement()
        this.mode = IN_FRAMESET
        return false
      }
      case G.B_BLOCK:
        this.closePInButtonScope()
        this.insertHtmlElement()
        return false
      case G.B_HEADING: {
        this.closePInButtonScope()
        const cur = this.current()
        const tag = t.tag[cur]!
        if (t.ns[cur] === HTML && tag >= T.H1 && tag <= T.H6) this.pop()
        this.insertHtmlElement()
        return false
      }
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
        this.framesetOk = false
        if (this.tagCount[T.LI]! > 0) {
          for (let i = this.openLen - 1; i >= 0; i--) {
            const n = this.open[i]!
            if (this.isHtml(n, T.LI)) {
              this.generateImpliedEndTags(T.LI)
              this.popUntil(T.LI)
              break
            }
            if (this.isSpecial(n) && !(t.ns[n] === HTML && (t.tag[n] === T.ADDRESS || t.tag[n] === T.DIV || t.tag[n] === T.P))) break
          }
        }
        this.closePInButtonScope()
        this.insertHtmlElement()
        return false
      case G.B_DD_DT:
        this.framesetOk = false
        if (this.tagCount[T.DD]! > 0 || this.tagCount[T.DT]! > 0) {
          for (let i = this.openLen - 1; i >= 0; i--) {
            const n = this.open[i]!
            if (this.isHtml(n, T.DD) || this.isHtml(n, T.DT)) {
              const tag = t.tag[n]!
              this.generateImpliedEndTags(tag)
              this.popUntil(tag)
              break
            }
            if (this.isSpecial(n) && !(t.ns[n] === HTML && (t.tag[n] === T.ADDRESS || t.tag[n] === T.DIV || t.tag[n] === T.P))) break
          }
        }
        this.closePInButtonScope()
        this.insertHtmlElement()
        return false
      case G.B_PLAINTEXT:
        this.closePInButtonScope()
        this.insertHtmlElement()
        tok.setState(State.PLAINTEXT)
        return false
      case G.B_BUTTON:
        if (this.inScope(T.BUTTON, SCOPE_DEFAULT)) {
          this.generateImpliedEndTags(0)
          this.popUntil(T.BUTTON)
        }
        this.reconstructFormatting()
        this.insertHtmlElement()
        this.framesetOk = false
        return false
      case G.B_A: {
        for (let i = this.afeLen - 1; i >= 0; i--) {
          const e = this.afe[i]!
          if (e === 0) break
          if (t.tag[e] === T.A) {
            if (!this.adoptionAgency(T.A)) this.anyOtherEndTag()
            const j = this.afeIndexOf(e)
            if (j >= 0) this.afeRemoveAt(j)
            if ((t.flags[e]! & F_IN_STACK) !== 0) this.removeFromStack(e)
            break
          }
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
        if (this.inScope(T.NOBR, SCOPE_DEFAULT)) {
          if (!this.adoptionAgency(T.NOBR)) this.anyOtherEndTag()
          this.reconstructFormatting()
        }
        this.pushFormatting(this.insertHtmlElement())
        return false
      case G.B_APPLET:
        this.reconstructFormatting()
        this.insertHtmlElement()
        this.afeAppend(0)
        this.framesetOk = false
        return false
      case G.B_TABLE:
        if (this.tree.quirksMode !== 1) this.closePInButtonScope()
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
      case G.B_INPUT:
        if (this.context !== 0 && this.isHtml(this.context, T.SELECT)) return false
        if (this.inScope(T.SELECT, SCOPE_DEFAULT)) this.popUntil(T.SELECT)
        this.reconstructFormatting()
        this.insertHtmlElement()
        this.pop()
        if (!this.tokenAttr('type', 'hidden')) this.framesetOk = false
        return false
      case G.B_PARAM:
        this.insertHtmlElement()
        this.pop()
        return false
      case G.B_HR:
        this.closePInButtonScope()
        if (this.inScope(T.SELECT, SCOPE_DEFAULT)) this.generateImpliedEndTags(0)
        this.insertHtmlElement()
        this.pop()
        this.framesetOk = false
        return false
      case G.B_IMAGE:
        tok.tagId = T.IMG
        return this.bodyStartTag()
      case G.B_TEXTAREA:
        this.insertHtmlElement()
        this.skipLF = true
        tok.setState(State.RCDATA)
        this.origMode = this.mode
        this.framesetOk = false
        this.mode = TEXT_MODE
        return false
      case G.B_XMP:
        this.closePInButtonScope()
        this.reconstructFormatting()
        this.framesetOk = false
        this.genericText(State.RAWTEXT)
        return false
      case G.B_IFRAME:
        this.framesetOk = false
        this.genericText(State.RAWTEXT)
        return false
      case G.B_NOEMBED:
        this.genericText(State.RAWTEXT)
        return false
      case G.B_NOSCRIPT:
        if (this.scripting) {
          this.genericText(State.RAWTEXT)
          return false
        }
        break
      case G.B_SELECT:
        if (this.context !== 0 && this.isHtml(this.context, T.SELECT)) return false
        if (this.inScope(T.SELECT, SCOPE_DEFAULT)) {
          this.popUntil(T.SELECT)
          return false
        }
        this.reconstructFormatting()
        this.insertHtmlElement()
        this.framesetOk = false
        return false
      case G.B_OPTION:
        if (this.inScope(T.SELECT, SCOPE_DEFAULT)) this.generateImpliedEndTags(T.OPTGROUP)
        else if (this.currentIs(T.OPTION)) this.pop()
        this.reconstructFormatting()
        this.insertHtmlElement()
        return false
      case G.B_OPTGROUP:
        if (this.inScope(T.SELECT, SCOPE_DEFAULT)) this.generateImpliedEndTags(0)
        else if (this.currentIs(T.OPTION)) this.pop()
        this.reconstructFormatting()
        this.insertHtmlElement()
        return false
      case G.B_RB_RTC:
        if (this.inScope(T.RUBY, SCOPE_DEFAULT)) this.generateImpliedEndTags(0)
        this.insertHtmlElement()
        return false
      case G.B_RP_RT:
        if (this.inScope(T.RUBY, SCOPE_DEFAULT)) this.generateImpliedEndTags(T.RTC)
        this.insertHtmlElement()
        return false
      case G.B_MATH:
        this.reconstructFormatting()
        this.insertForeignElement(MATHML)
        if (tok.selfClosing) this.pop()
        return false
      case G.B_SVG:
        this.reconstructFormatting()
        this.insertForeignElement(SVG)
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
   * Add the token's attributes that `n` doesn't have yet (html/body start
   * tags in body). With a sanitizer, attributes it doesn't allow are skipped,
   * and removed ones don't count as present.
   */
  private mergeAttrs(n: number): void {
    const tok = this.tok
    const count = tok.attrCount
    if (count === 0) return
    const t = this.tree
    // Copy the token's attributes after the element's, then keep the new ones.
    const oldStart = t.a[n]!
    const oldEnd = t.b[n]!
    const oldCount = oldEnd - oldStart
    const tmp = t.alloc(ELEMENT)
    this.copyAttrs(tmp, HTML)
    const newStart = t.a[tmp]!
    if (this.san !== null) this.san.filterAttributes(t, n, newStart, newStart + count)
    let keep = 0
    const start = t.allocAttrs(oldCount + count)
    const a = t.attrs
    a.copyWithin(start * ATTR_STRIDE, oldStart * ATTR_STRIDE, oldEnd * ATTR_STRIDE)
    for (let i = 0; i < count; i++) {
      const r = (newStart + i) * ATTR_STRIDE
      if ((a[r + 4]! & ATTR_REMOVED) !== 0) continue
      let dup = false
      for (let j = oldStart; j < oldEnd; j++) {
        const q = j * ATTR_STRIDE
        if ((a[q + 4]! & ATTR_REMOVED) !== 0) continue
        if (this.rangeEq(a[r]!, a[r + 1]!, (a[r + 4]! & ATTR_NAME_IN_BUF) !== 0, a[q]!, a[q + 1]!, (a[q + 4]! & ATTR_NAME_IN_BUF) !== 0)) {
          dup = true
          break
        }
      }
      if (dup) continue
      a.copyWithin((start + oldCount + keep) * ATTR_STRIDE, r, r + ATTR_STRIDE)
      keep++
    }
    t.a[n] = start
    t.b[n] = start + oldCount + keep
  }

  private bodyEndTag(): boolean {
    const t = this.tree
    const id = this.tok.tagId
    switch (G.BODY_END[id]) {
      case G.E_TEMPLATE:
        return this.inHead(END_TAG)
      case G.E_BODY:
        if (!this.inScope(T.BODY, SCOPE_DEFAULT)) return false
        this.mode = AFTER_BODY
        return false
      case G.E_HTML:
        if (!this.inScope(T.BODY, SCOPE_DEFAULT)) return false
        this.mode = AFTER_BODY
        return true
      case G.E_BLOCK:
        if (!this.inScope(id, SCOPE_DEFAULT)) return false
        this.generateImpliedEndTags(0)
        this.popUntil(id)
        return false
      case G.E_FORM:
        if (!this.parsingTemplateContents()) {
          const node = this.formEl
          this.formEl = 0
          if (node === 0 || !this.nodeInScope(node)) return false
          this.generateImpliedEndTags(0)
          this.removeFromStack(node)
        } else {
          if (!this.inScope(T.FORM, SCOPE_DEFAULT)) return false
          this.generateImpliedEndTags(0)
          this.popUntil(T.FORM)
        }
        return false
      case G.E_P:
        if (!this.inScope(T.P, SCOPE_BUTTON)) this.insertHtmlElementNamed(T.P)
        this.closeP()
        return false
      case G.E_LI:
        if (!this.inScope(T.LI, SCOPE_LIST_ITEM)) return false
        this.generateImpliedEndTags(T.LI)
        this.popUntil(T.LI)
        return false
      case G.E_DD_DT:
        if (!this.inScope(id, SCOPE_DEFAULT)) return false
        this.generateImpliedEndTags(id)
        this.popUntil(id)
        return false
      case G.E_HEADING:
        if (!this.headingInScope()) return false
        this.generateImpliedEndTags(0)
        this.popUntilHeading()
        return false
      case G.E_FORMATTING:
        if (!this.adoptionAgency(id)) this.anyOtherEndTag()
        return false
      case G.E_APPLET:
        if (!this.inScope(id, SCOPE_DEFAULT)) return false
        this.generateImpliedEndTags(0)
        this.popUntil(id)
        this.clearFormattingToMarker()
        return false
      case G.E_BR: {
        // As a "br" start tag with no attributes.
        this.reconstructFormatting()
        this.insertHtmlElementNamed(T.BR)
        this.pop()
        this.framesetOk = false
        return false
      }
    }
    void t
    this.anyOtherEndTag()
    return false
  }

  private anyOtherEndTag(): void {
    const t = this.tree
    for (let i = this.openLen - 1; i >= 0; i--) {
      const n = this.open[i]!
      if (t.ns[n] === HTML && this.sameNameAsToken(n)) {
        const tag = t.tag[n]!
        // Generate implied end tags, except for elements with the token's name.
        for (;;) {
          const c = this.current()
          if (c === n || t.ns[c] !== HTML || (TAG_FLAGS[t.tag[c]!]! & G.IMPLIED_END) === 0) break
          if (tag !== 0 && t.tag[c] === tag) break
          this.pop()
        }
        this.popUntilNode(n)
        return
      }
      if (this.isSpecial(n)) return
    }
  }

  private textMode(k: TokenKind): boolean {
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

  private inTable(k: TokenKind): boolean {
    const tok = this.tok
    const id = tok.tagId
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
          case T.CAPTION:
            this.clearStackToTableContext()
            this.afeAppend(0)
            this.insertHtmlElement()
            this.mode = IN_CAPTION
            return false
          case T.COLGROUP:
            this.clearStackToTableContext()
            this.insertHtmlElement()
            this.mode = IN_COLUMN_GROUP
            return false
          case T.COL:
            this.clearStackToTableContext()
            this.insertHtmlElementNamed(T.COLGROUP)
            this.mode = IN_COLUMN_GROUP
            return true
          case T.TBODY:
          case T.TFOOT:
          case T.THEAD:
            this.clearStackToTableContext()
            this.insertHtmlElement()
            this.mode = IN_TABLE_BODY
            return false
          case T.TD:
          case T.TH:
          case T.TR:
            this.clearStackToTableContext()
            this.insertHtmlElementNamed(T.TBODY)
            this.mode = IN_TABLE_BODY
            return true
          case T.TABLE:
            if (!this.inScope(T.TABLE, SCOPE_TABLE)) return false
            this.popUntil(T.TABLE)
            this.resetInsertionMode()
            return true
          case T.STYLE:
          case T.SCRIPT:
          case T.TEMPLATE:
            return this.inHead(k)
          case T.INPUT:
            if (!this.tokenAttr('type', 'hidden')) break
            this.insertHtmlElement()
            this.pop()
            return false
          case T.FORM: {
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
          case T.TABLE:
            if (!this.inScope(T.TABLE, SCOPE_TABLE)) return false
            this.popUntil(T.TABLE)
            this.resetInsertionMode()
            return false
          case T.BODY:
          case T.CAPTION:
          case T.COL:
          case T.COLGROUP:
          case T.HTML:
          case T.TBODY:
          case T.TD:
          case T.TFOOT:
          case T.TH:
          case T.THEAD:
          case T.TR:
            return false
          case T.TEMPLATE:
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
    const t = this.tree
    for (;;) {
      const n = this.current()
      if (t.ns[n] === HTML && (TAG_FLAGS[t.tag[n]!]! & G.TABLE_SCOPE) !== 0) return
      this.pop()
    }
  }

  private clearStackToTableBodyContext(): void {
    const t = this.tree
    for (;;) {
      const n = this.current()
      const tag = t.tag[n]!
      if (t.ns[n] === HTML && ((TAG_FLAGS[tag]! & G.TABLE_SECTION) !== 0 || tag === T.TEMPLATE || tag === T.HTML)) return
      this.pop()
    }
  }

  private clearStackToTableRowContext(): void {
    const t = this.tree
    for (;;) {
      const n = this.current()
      const tag = t.tag[n]!
      if (t.ns[n] === HTML && (tag === T.TR || tag === T.TEMPLATE || tag === T.HTML)) return
      this.pop()
    }
  }

  /** "in table text", anything else: flush the pending character runs, then reprocess. */
  private inTableText(): boolean {
    const p = this.pend
    const n = this.pendLen
    const s0 = this.cs
    const e0 = this.ce
    const sp0 = this.csp
    if (this.pendNonWs) {
      for (let i = 0; i < n; i += 3) {
        this.cs = p[i]!
        this.ce = p[i + 1]!
        this.csp = p[i + 2]!
        this.foster = true
        this.bodyChars(false)
        this.foster = false
      }
    } else {
      for (let i = 0; i < n; i += 3) this.insertChars(p[i]!, p[i + 1]!, p[i + 2]!)
    }
    this.cs = s0
    this.ce = e0
    this.csp = sp0
    this.pendLen = 0
    this.mode = this.origMode
    return true
  }

  private inCaption(k: TokenKind): boolean {
    const id = this.tok.tagId
    if (k === END_TAG && id === T.CAPTION) {
      this.closeCaption()
      return false
    }
    if (
      (k === START_TAG &&
        (id === T.CAPTION || id === T.COL || id === T.COLGROUP || id === T.TBODY || id === T.TD || id === T.TFOOT ||
          id === T.TH || id === T.THEAD || id === T.TR)) ||
      (k === END_TAG && id === T.TABLE)
    ) {
      return this.closeCaption()
    }
    if (
      k === END_TAG &&
      (id === T.BODY || id === T.COL || id === T.COLGROUP || id === T.HTML || id === T.TBODY || id === T.TD ||
        id === T.TFOOT || id === T.TH || id === T.THEAD || id === T.TR)
    ) {
      return false
    }
    return this.inBody(k)
  }

  /** Close the caption; true if it was in table scope (the token is then reprocessed). */
  private closeCaption(): boolean {
    if (!this.inScope(T.CAPTION, SCOPE_TABLE)) return false
    this.generateImpliedEndTags(0)
    this.popUntil(T.CAPTION)
    this.clearFormattingToMarker()
    this.mode = IN_TABLE
    return true
  }

  private inColumnGroup(k: TokenKind): boolean {
    const id = this.tok.tagId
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
        if (id === T.HTML) return this.inBody(k)
        if (id === T.COL) {
          this.insertHtmlElement()
          this.pop()
          return false
        }
        if (id === T.TEMPLATE) return this.inHead(k)
        break
      case END_TAG:
        if (id === T.COLGROUP) {
          if (this.currentIs(T.COLGROUP)) {
            this.pop()
            this.mode = IN_TABLE
          }
          return false
        }
        if (id === T.COL) return false
        if (id === T.TEMPLATE) return this.inHead(k)
        break
      case EOF:
        return this.inBody(k)
    }
    if (!this.currentIs(T.COLGROUP)) return false
    this.pop()
    this.mode = IN_TABLE
    return true
  }

  private inTableBody(k: TokenKind): boolean {
    const id = this.tok.tagId
    if (k === START_TAG) {
      switch (id) {
        case T.TR:
          this.clearStackToTableBodyContext()
          this.insertHtmlElement()
          this.mode = IN_ROW
          return false
        case T.TH:
        case T.TD:
          this.clearStackToTableBodyContext()
          this.insertHtmlElementNamed(T.TR)
          this.mode = IN_ROW
          return true
        case T.CAPTION:
        case T.COL:
        case T.COLGROUP:
        case T.TBODY:
        case T.TFOOT:
        case T.THEAD:
          return this.leaveTableBody()
      }
    } else if (k === END_TAG) {
      switch (id) {
        case T.TBODY:
        case T.TFOOT:
        case T.THEAD:
          if (!this.inScope(id, SCOPE_TABLE)) return false
          this.clearStackToTableBodyContext()
          this.pop()
          this.mode = IN_TABLE
          return false
        case T.TABLE:
          return this.leaveTableBody()
        case T.BODY:
        case T.CAPTION:
        case T.COL:
        case T.COLGROUP:
        case T.HTML:
        case T.TD:
        case T.TH:
        case T.TR:
          return false
      }
    }
    return this.inTable(k)
  }

  private leaveTableBody(): boolean {
    if (!this.inScope(T.TBODY, SCOPE_TABLE) && !this.inScope(T.THEAD, SCOPE_TABLE) && !this.inScope(T.TFOOT, SCOPE_TABLE)) {
      return false
    }
    this.clearStackToTableBodyContext()
    this.pop()
    this.mode = IN_TABLE
    return true
  }

  private inRow(k: TokenKind): boolean {
    const id = this.tok.tagId
    if (k === START_TAG) {
      switch (id) {
        case T.TH:
        case T.TD:
          this.clearStackToTableRowContext()
          this.insertHtmlElement()
          this.mode = IN_CELL
          this.afeAppend(0)
          return false
        case T.CAPTION:
        case T.COL:
        case T.COLGROUP:
        case T.TBODY:
        case T.TFOOT:
        case T.THEAD:
        case T.TR:
          return this.leaveRow()
      }
    } else if (k === END_TAG) {
      switch (id) {
        case T.TR:
          if (!this.inScope(T.TR, SCOPE_TABLE)) return false
          this.clearStackToTableRowContext()
          this.pop()
          this.mode = IN_TABLE_BODY
          return false
        case T.TABLE:
          return this.leaveRow()
        case T.TBODY:
        case T.TFOOT:
        case T.THEAD:
          if (!this.inScope(id, SCOPE_TABLE)) return false
          return this.leaveRow()
        case T.BODY:
        case T.CAPTION:
        case T.COL:
        case T.COLGROUP:
        case T.HTML:
        case T.TD:
        case T.TH:
          return false
      }
    }
    return this.inTable(k)
  }

  private leaveRow(): boolean {
    if (!this.inScope(T.TR, SCOPE_TABLE)) return false
    this.clearStackToTableRowContext()
    this.pop()
    this.mode = IN_TABLE_BODY
    return true
  }

  private inCell(k: TokenKind): boolean {
    const id = this.tok.tagId
    if (k === END_TAG) {
      switch (id) {
        case T.TD:
        case T.TH:
          if (!this.inScope(id, SCOPE_TABLE)) return false
          this.generateImpliedEndTags(0)
          this.popUntil(id)
          this.clearFormattingToMarker()
          this.mode = IN_ROW
          return false
        case T.BODY:
        case T.CAPTION:
        case T.COL:
        case T.COLGROUP:
        case T.HTML:
          return false
        case T.TABLE:
        case T.TBODY:
        case T.TFOOT:
        case T.THEAD:
        case T.TR:
          if (!this.inScope(id, SCOPE_TABLE)) return false
          this.closeCell()
          return true
      }
    } else if (
      k === START_TAG &&
      (id === T.CAPTION || id === T.COL || id === T.COLGROUP || id === T.TBODY || id === T.TD || id === T.TFOOT ||
        id === T.TH || id === T.THEAD || id === T.TR)
    ) {
      if (!this.inScope(T.TD, SCOPE_TABLE) && !this.inScope(T.TH, SCOPE_TABLE)) return false
      this.closeCell()
      return true
    }
    return this.inBody(k)
  }

  private closeCell(): void {
    this.generateImpliedEndTags(0)
    const t = this.tree
    while (this.openLen > 0) {
      const n = this.current()
      this.pop()
      if (t.ns[n] === HTML && (t.tag[n] === T.TD || t.tag[n] === T.TH)) break
    }
    this.clearFormattingToMarker()
    this.mode = IN_ROW
  }

  private inTemplate(k: TokenKind): boolean {
    const id = this.tok.tagId
    switch (k) {
      case COMMENT:
      case PI:
      case DOCTYPE:
        return this.inBody(k)
      case START_TAG:
        switch (id) {
          case T.BASE:
          case T.BASEFONT:
          case T.BGSOUND:
          case T.LINK:
          case T.META:
          case T.NOFRAMES:
          case T.SCRIPT:
          case T.STYLE:
          case T.TEMPLATE:
          case T.TITLE:
            return this.inHead(k)
          case T.CAPTION:
          case T.COLGROUP:
          case T.TBODY:
          case T.TFOOT:
          case T.THEAD:
            return this.switchTemplateMode(IN_TABLE)
          case T.COL:
            return this.switchTemplateMode(IN_COLUMN_GROUP)
          case T.TR:
            return this.switchTemplateMode(IN_TABLE_BODY)
          case T.TD:
          case T.TH:
            return this.switchTemplateMode(IN_ROW)
          default:
            return this.switchTemplateMode(IN_BODY)
        }
      case END_TAG:
        if (id === T.TEMPLATE) return this.inHead(k)
        return false
      case EOF:
        if (!this.hasTemplateOnStack()) {
          this.stop()
          return false
        }
        this.popUntil(T.TEMPLATE)
        this.clearFormattingToMarker()
        this.tmodesLen--
        this.resetInsertionMode()
        return true
    }
    return false
  }

  private switchTemplateMode(m: number): boolean {
    this.tmodes[this.tmodesLen - 1] = m
    this.mode = m
    return true
  }

  private afterBody(k: TokenKind): boolean {
    switch (k) {
      case COMMENT:
        this.insertComment(this.open[0]!)
        return false
      case PI:
        this.insertPI(this.open[0]!)
        return false
      case DOCTYPE:
        return false
      case START_TAG:
        if (this.tok.tagId === T.HTML) return this.inBody(k)
        break
      case END_TAG:
        if (this.tok.tagId === T.HTML) {
          if (!this.isFragment) this.mode = AFTER_AFTER_BODY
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

  private inFrameset(k: TokenKind): boolean {
    const id = this.tok.tagId
    switch (k) {
      case COMMENT:
        this.insertComment(0)
        return false
      case PI:
        this.insertPI(0)
        return false
      case START_TAG:
        switch (id) {
          case T.HTML:
            return this.inBody(k)
          case T.FRAMESET:
            this.insertHtmlElement()
            return false
          case T.FRAME:
            this.insertHtmlElement()
            this.pop()
            return false
          case T.NOFRAMES:
            return this.inHead(k)
        }
        return false
      case END_TAG:
        if (id === T.FRAMESET) {
          if (this.current() === this.open[0] && this.openLen === 1) return false
          this.pop()
          if (!this.isFragment && !this.currentIs(T.FRAMESET)) this.mode = AFTER_FRAMESET
        }
        return false
      case EOF:
        this.stop()
        return false
    }
    return false
  }

  private afterFrameset(k: TokenKind): boolean {
    const id = this.tok.tagId
    switch (k) {
      case COMMENT:
        this.insertComment(0)
        return false
      case PI:
        this.insertPI(0)
        return false
      case START_TAG:
        if (id === T.HTML) return this.inBody(k)
        if (id === T.NOFRAMES) return this.inHead(k)
        return false
      case END_TAG:
        if (id === T.HTML) this.mode = AFTER_AFTER_FRAMESET
        return false
      case EOF:
        this.stop()
        return false
    }
    return false
  }

  private afterAfterBody(k: TokenKind): boolean {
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
        if (this.tok.tagId === T.HTML) return this.inBody(k)
        break
      case EOF:
        this.stop()
        return false
    }
    this.mode = IN_BODY
    return true
  }

  private afterAfterFrameset(k: TokenKind): boolean {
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
        if (this.tok.tagId === T.HTML) return this.inBody(k)
        if (this.tok.tagId === T.NOFRAMES) return this.inHead(k)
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
      if (t.ns[n] === HTML || this.isMathTextIntegrationPoint(n) || this.isHtmlIntegrationPoint(n)) return
      this.pop()
    }
  }

  private foreign(k: TokenKind): number {
    const t = this.tree
    const tok = this.tok
    switch (k) {
      case CHARACTERS:
        if (this.framesetOk && this.wsPrefix() < this.ce - this.cs) this.framesetOk = false
        this.insertChars(this.cs, this.ce, this.csp)
        return DONE
      case NULL: {
        const n = this.ce - this.cs
        t.reserveChars(n)
        const s = t.charsLen
        t.chars.fill(0xfffd, s, s + n)
        t.charsLen = s + n
        this.insertChars(s, s + n, SP_ARENA)
        return DONE
      }
      case COMMENT:
        this.insertComment(0)
        return DONE
      case PI:
        this.insertPI(0)
        return DONE
      case DOCTYPE:
        return DONE
      case START_TAG: {
        const id = tok.tagId
        if (
          (TAG_FLAGS[id]! & G.BREAKOUT) !== 0 ||
          (id === T.FONT && (this.tokenAttr('color') || this.tokenAttr('face') || this.tokenAttr('size')))
        ) {
          this.popToHtmlOrIntegrationPoint()
          return AS_HTML
        }
        const ns = t.ns[this.adjustedCurrent()]!
        this.insertForeignElement(ns)
        if (tok.selfClosing) this.pop()
        return DONE
      }
      case END_TAG: {
        const id = tok.tagId
        if (id === T.BR || id === T.P) {
          this.popToHtmlOrIntegrationPoint()
          return AS_HTML
        }
        let n = this.current()
        if (id === T.SCRIPT && t.tag[n] === T.SCRIPT && t.ns[n] === SVG) {
          this.pop()
          return DONE
        }
        for (let i = this.openLen - 1; ; ) {
          if (i === 0) return DONE
          if (this.sameNameAsToken(n)) {
            this.popUntilNode(n)
            return DONE
          }
          n = this.open[--i]!
          if (t.ns[n] === HTML) return AS_HTML
        }
      }
    }
    return REPROCESS
  }
}

void SEG_STRIDE
void TAG_NAMES
