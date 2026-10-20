// HTML fragment serialization (WHATWG HTML "Serializing HTML fragments",
// whatwg/html de953a7), straight from the arena: no node objects, no
// recursion (an explicit stack of open elements, so any depth works), and
// string ranges copied straight from the input (or the arena's side buffer)
// into one reused output buffer.
//
// Two modes:
//
// - spec (default): exactly the spec's algorithm. Escapes & U+00A0 < > in
//   text, plus " in attribute values (the current spec escapes < > in
//   attributes too); text under style, script, xmp, iframe, noembed,
//   noframes, plaintext (and noscript when scripting is on) is literal;
//   void elements have no end tag; a template serializes its contents.
//   Removed attributes (ATTR_REMOVED) and sanitizer-flagged elements
//   (SANITIZE_REMOVE: skipped with descendants; SANITIZE_REPLACE: children
//   only) are honored in both modes, though a sanitized parse never inserts
//   flagged elements.
//
// - sanitize: the spec's output with extra rules so that what we emit
//   parses back, in a browser, to (a subset of) the tree we vetted. See
//   docs/ARCHITECTURE.md, "Serializer":
//   - CR is escaped as &#13; in text and attribute values (a raw CR would
//     reparse as LF);
//   - an extra LF after <pre>, <textarea>, <listing> when the first child
//     is text starting with LF (the parser drops one);
//   - processing instructions are dropped, and `for` on <template> (content
//     patching can never trigger);
//   - <selectedcontent> and <command> (void in Chromium) are emitted empty;
//   - raw-text, RCDATA, plaintext and noscript elements keep only their
//     text children; raw text containing "</" or "<!--" is dropped (it
//     could end the element early, or start a script escape that swallows
//     the end tag); noscript text only if it has no < & or CR (it must mean
//     the same with scripting on and off);
//   - <plaintext> ends the output: its text, then nothing (no end tags);
//   - comments that wouldn't reparse as one comment are dropped;
//   - nodes deeper than maxDepth (default 256) below the root are dropped
//     with their descendants;
//   - elements whose namespace the parser would not give them at that
//     position (e.g. an SVG <circle> directly under HTML, an HTML <p>
//     under a non-integration-point SVG element) are dropped with their
//     descendants.
//   Attribute values always have & escaped (the spec's escaping; no
//   verbatim shortcut ever skips it), which matters because Chromium
//   decodes some legacy references in attributes that the spec leaves
//   literal.

import {
  ADJ_LOCAL_NAME,
  ADJ_NAMESPACE,
  ADJ_TOKEN_NAME,
  ATTR_ADJ_SHIFT,
  ATTR_NAME_IN_BUF,
  ATTR_REMOVED,
  ATTR_STRIDE,
  ATTR_VALUE_IN_BUF,
  NamespaceId,
  NodeFlag,
  NodeKind,
  type Tree,
} from '../tree/arena.ts'
import { BREAKOUT, TAG_COUNT, TAG_FLAGS } from '../tree/tags.ts'
import { SVG_TAG_ADJUST, TAG_NAMES, TagId as T, tagIdOf } from '../tokenizer/tag-ids.ts'

const HTML = NamespaceId.HTML
const SVG = NamespaceId.SVG
const MATHML = NamespaceId.MATHML

export interface SerializeOptions {
  /** Sanitizer-mode output (see the file comment). Default false: the spec's algorithm. */
  sanitize?: boolean
  /**
   * The element whose children are being serialized, html5lib format
   * ("div", "svg path", "style"), when serializing a fragment root: it
   * decides literal text (e.g. "style") and, in sanitize mode, namespaces.
   * Default none: the root's children have no element parent, as when
   * serializing a Document or DocumentFragment node.
   */
  context?: string | null
  /** Serialize the children of this node instead of the tree's root. An element is its own context. */
  node?: number
  /** Scripting flag (noscript text is literal when on). Default true. */
  scripting?: boolean
  /** Sanitize mode: drop nodes nested deeper than this below the root. Default 256 (spec mode: unlimited). */
  maxDepth?: number
}

// Per-TagId properties of HTML elements.
const VOID = 1
/** Text children are literal (the spec's list, minus noscript). */
const RAW = 2
/** Sanitize mode: only text children survive (raw text, RCDATA, plaintext, noscript). */
const TEXT_ONLY = 4
/** Sanitize mode: an extra leading LF. */
const LEADING_LF = 8

const PROPS = new Uint8Array(TAG_COUNT)
const mark = (flag: number, names: string) => {
  for (const name of names.split(' ')) PROPS[tagIdOf(name)]! |= flag
}
mark(VOID, 'area base br col embed hr img input link meta source track wbr basefont bgsound frame keygen param')
mark(RAW, 'style script xmp iframe noembed noframes plaintext')
mark(TEXT_ONLY, 'style script xmp iframe noembed noframes plaintext noscript textarea title')
mark(LEADING_LF, 'pre textarea listing')

/** SVG element local names by TagId (case adjustments applied). */
const SVG_NAMES: readonly string[] = TAG_NAMES.map((n, id) => SVG_TAG_ADJUST.get(id) ?? n)

/** Attribute serialized names by adjusted-name id: prefixed when namespaced, else the adjusted local name. */
const ADJ_SERIALIZED: readonly string[] = ADJ_TOKEN_NAME.map((tok, id) => (ADJ_NAMESPACE[id] !== 0 ? tok : ADJ_LOCAL_NAME[id]!))

// Escape tables: char code (<= 0xA0) -> index into ESCAPES, 0 = literal.
const ESCAPES = ['', '&amp;', '&nbsp;', '&lt;', '&gt;', '&quot;', '&#13;']
function escTable(attr: boolean, cr: boolean): Uint8Array {
  const t = new Uint8Array(0xa1)
  t[0x26] = 1
  t[0xa0] = 2
  t[0x3c] = 3
  t[0x3e] = 4
  if (attr) t[0x22] = 5
  if (cr) t[0x0d] = 6
  return t
}
const TEXT_SPEC = escTable(false, false)
const ATTR_SPEC = escTable(true, false)
const TEXT_SAN = escTable(false, true)
const ATTR_SAN = escTable(true, true)

const INITIAL_BUF = 4096
/** Output buffers above this many units (2 MiB) are dropped after the call. */
const RETAIN_BUF = 1 << 20
const decoder = new TextDecoder('utf-16le')

/** The context pseudo-parent in the stack (no arena node); 0 is "no element parent". */
const CTX = -1

const MI_LIKE = new Uint8Array(TAG_COUNT)
for (const id of [T.MI, T.MO, T.MN, T.MS, T.MTEXT]) MI_LIKE[id] = 1

/**
 * A reusable serializer: its stack and output buffer grow on demand and are
 * the only state kept between calls (no reference to the tree or input
 * survives a call). Not reentrant.
 */
export class Serializer {
  /** Open elements, 2 slots each: the node (negated: unwrapped, no end tag), and the parent to restore. */
  private stack: Int32Array = new Int32Array(128)

  private t!: Tree
  private input = ''
  private buf: Uint16Array = new Uint16Array(INITIAL_BUF)
  private len = 0
  private san = false
  private textEsc = TEXT_SPEC
  private attrEsc = ATTR_SPEC
  private scripting = true

  // The context element, parsed from the html5lib string (cached across calls).
  private ctxString: string | null = null
  private ctxNs = 0
  private ctxTag = 0

  serialize(t: Tree, opts: SerializeOptions = {}): string {
    const san = opts.sanitize === true
    this.t = t
    this.input = t.input
    this.len = 0
    this.san = san
    this.textEsc = san ? TEXT_SAN : TEXT_SPEC
    this.attrEsc = san ? ATTR_SAN : ATTR_SPEC
    this.scripting = opts.scripting ?? true
    const maxDepth = san ? (opts.maxDepth ?? 256) : Infinity

    let node = opts.node ?? t.root
    let parent = 0
    if (t.kind[node] === NodeKind.ELEMENT) {
      parent = node
      if (t.ns[node] === HTML && (PROPS[t.tag[node]!]! & VOID) !== 0) return this.finish()
    } else {
      this.setContext(opts.context ?? null)
      if (this.ctxString !== null) {
        parent = CTX
        if (this.ctxNs === HTML && (PROPS[this.ctxTag]! & VOID) !== 0) return this.finish()
      }
    }
    const contents = t.templateContents(node)
    if (contents !== 0) node = contents

    const kind = t.kind
    const flags = t.flags
    const next = t.nextSibling
    let stack: Int32Array = this.stack
    let sp = 0
    let depth = 0
    let n = t.firstChild[node]!
    for (;;) {
      if (n === 0) {
        if (sp === 0) break
        sp -= 2
        const e = stack[sp]!
        parent = stack[sp + 1]!
        if (e > 0) {
          depth--
          if (san && t.tag[e] === T.PLAINTEXT && t.ns[e] === HTML) return this.finish()
          this.endTag(e)
          n = next[e]!
        } else {
          n = next[-e]!
        }
        continue
      }
      const k = kind[n]!
      if (k === NodeKind.TEXT) {
        if (depth < maxDepth) this.text(n, parent)
        n = next[n]!
        continue
      }
      if (k !== NodeKind.ELEMENT) {
        if (depth < maxDepth && !(san && this.textOnly(parent))) this.leaf(n, k)
        n = next[n]!
        continue
      }
      const f = flags[n]!
      if ((f & NodeFlag.SANITIZE_REMOVE) !== 0) {
        n = next[n]!
        continue
      }
      if ((f & NodeFlag.SANITIZE_REPLACE) !== 0) {
        // Unwrap: walk the children with the same parent and depth.
        if (sp + 2 > stack.length) stack = this.growStack()
        stack[sp] = -n
        stack[sp + 1] = parent
        sp += 2
        const c = t.templateContents(n)
        n = t.firstChild[c !== 0 ? c : n]!
        continue
      }
      if (depth >= maxDepth || (san && (this.textOnly(parent) || !this.nsAllowed(parent, n)))) {
        n = next[n]!
        continue
      }
      this.startTag(n)
      const ns = t.ns[n]!
      const props = ns === HTML ? PROPS[t.tag[n]!]! : 0
      if ((props & VOID) !== 0) {
        n = next[n]!
        continue
      }
      const c = t.templateContents(n)
      const first = t.firstChild[c !== 0 ? c : n]!
      if (san) {
        if (ns === HTML && (t.tag[n] === T.SELECTEDCONTENT || this.isCommand(n))) {
          this.endTag(n)
          n = next[n]!
          continue
        }
        if ((props & LEADING_LF) !== 0 && first !== 0 && kind[first] === NodeKind.TEXT && this.firstChar(first) === 0x0a) {
          this.unit(0x0a)
        }
      }
      if (first === 0) {
        if (san && t.tag[n] === T.PLAINTEXT && ns === HTML) return this.finish()
        this.endTag(n)
        n = next[n]!
        continue
      }
      if (sp + 2 > stack.length) stack = this.growStack()
      stack[sp] = n
      stack[sp + 1] = parent
      sp += 2
      depth++
      parent = n
      n = first
    }
    return this.finish()
  }

  private finish(): string {
    const s = this.decode()
    this.input = ''
    this.t = undefined!
    // Policy 2: don't pin a buffer grown by one huge output.
    if (this.buf.length > RETAIN_BUF) this.buf = new Uint16Array(INITIAL_BUF)
    return s
  }

  /**
   * The buffer as a string. TextDecoder is the fastest way out of a
   * Uint16Array, but it replaces lone surrogates with U+FFFD. Every piece
   * of the output is a well-formed string when the input is (ranges never
   * split a surrogate pair, decoded references are well-formed), so it's
   * safe exactly when the input is well-formed; otherwise fromCharCode.
   */
  private decode(): string {
    const len = this.len
    if (len === 0) return ''
    const buf = this.buf
    if ((this.input as unknown as { isWellFormed(): boolean }).isWellFormed()) return decoder.decode(buf.subarray(0, len))
    let s = ''
    for (let i = 0; i < len; i += 8192) {
      s += String.fromCharCode.apply(null, buf.subarray(i, Math.min(len, i + 8192)) as unknown as number[])
    }
    return s
  }

  private growStack(): Int32Array {
    const g = new Int32Array(this.stack.length * 2)
    g.set(this.stack)
    return (this.stack = g)
  }

  private setContext(context: string | null): void {
    if (context === this.ctxString) return
    this.ctxString = context
    if (context === null) {
      this.ctxNs = 0
      this.ctxTag = 0
      return
    }
    const sp = context.indexOf(' ')
    const prefix = sp < 0 ? '' : context.slice(0, sp)
    this.ctxNs = prefix === 'svg' ? SVG : prefix === 'math' ? MATHML : HTML
    this.ctxTag = tagIdOf((sp < 0 ? context : context.slice(sp + 1)).toLowerCase())
  }

  // ---- Parent queries (parent: an element node, CTX for the context, 0 for none) ----

  private parentNs(p: number): number {
    return p > 0 ? this.t.ns[p]! : p === CTX ? this.ctxNs : 0
  }

  private parentTag(p: number): number {
    return p > 0 ? this.t.tag[p]! : p === CTX ? this.ctxTag : 0
  }

  /** Is text under `p` literal (not escaped)? */
  private literal(p: number): boolean {
    if (this.parentNs(p) !== HTML) return false
    const tag = this.parentTag(p)
    return (PROPS[tag]! & RAW) !== 0 || (tag === T.NOSCRIPT && this.scripting)
  }

  /** Sanitize mode: does `p` keep only text children? */
  private textOnly(p: number): boolean {
    return this.parentNs(p) === HTML && (PROPS[this.parentTag(p)]! & TEXT_ONLY) !== 0
  }

  /**
   * Sanitize mode: would the HTML parser, seeing `n`'s start tag as a child
   * of `p`, create it in `n`'s namespace (and keep it a child of `p`)? The
   * tree construction dispatcher's rules, from `p`'s side.
   */
  private nsAllowed(p: number, n: number): boolean {
    const t = this.t
    const pns = this.parentNs(p)
    const ptag = this.parentTag(p)
    const tag = t.tag[n]!
    const ns = t.ns[n]!
    // HTML content: an HTML parent (or none), or an HTML integration point.
    let html = pns === HTML || pns === 0
    if (pns === SVG) html = ptag === T.FOREIGNOBJECT || ptag === T.DESC || ptag === T.TITLE
    else if (pns === MATHML) {
      if (MI_LIKE[ptag] === 1) {
        if (tag === T.MGLYPH || tag === T.MALIGNMARK) return ns === MATHML
        html = true
      } else if (ptag === T.ANNOTATION_XML) {
        if (p > 0 && (t.flags[p]! & NodeFlag.HTML_INTEGRATION_POINT) !== 0) html = true
        else if (tag === T.SVG) return ns === SVG
      }
    }
    if (html) return ns === (tag === T.SVG ? SVG : tag === T.MATH ? MATHML : HTML)
    // Foreign content: breakout tags pop out of a foreign parent; directly
    // under a foreign context they become HTML children of the root.
    if ((TAG_FLAGS[tag]! & BREAKOUT) !== 0 || (tag === T.FONT && this.isFontBreakout(n))) {
      return p === CTX && ns === HTML
    }
    return ns === pns
  }

  private isFontBreakout(n: number): boolean {
    return this.hasAttr(n, 'color') || this.hasAttr(n, 'face') || this.hasAttr(n, 'size')
  }

  /** Has `n` a serialized (not removed, not namespaced) attribute named `name`? */
  private hasAttr(n: number, name: string): boolean {
    const t = this.t
    const at = t.attrs
    for (let i = t.a[n]!, e = t.b[n]!; i < e; i++) {
      const r = i * ATTR_STRIDE
      const f = at[r + 4]!
      if ((f & ATTR_REMOVED) === 0 && f >>> ATTR_ADJ_SHIFT === 0 &&
        this.rangeIs(at[r]!, at[r + 1]!, (f & ATTR_NAME_IN_BUF) !== 0, name)) return true
    }
    return false
  }

  /** HTML `command` (an unknown tag ID; void in Chromium). */
  private isCommand(n: number): boolean {
    const t = this.t
    return t.tag[n] === 0 && this.rangeIs(t.c[n]!, t.d[n]!, (t.flags[n]! & NodeFlag.NAME_IN_BUF) !== 0, 'command')
  }

  private rangeIs(s: number, e: number, inBuf: boolean, str: string): boolean {
    if (e - s !== str.length) return false
    if (!inBuf) return this.input.startsWith(str, s)
    const ch = this.t.chars
    for (let i = 0; i < str.length; i++) if (ch[s + i] !== str.charCodeAt(i)) return false
    return true
  }

  /** First code unit of text node `n` (-1 if empty). */
  private firstChar(n: number): number {
    const t = this.t
    const s = t.a[n]!
    if (s < t.b[n]!) return (t.flags[n]! & NodeFlag.DATA_IN_BUF) !== 0 ? t.chars[s]! : this.input.charCodeAt(s)
    const g = t.segs
    for (let i = t.c[n]!; i !== 0; i = g[i + 3]!) {
      if (g[i]! < g[i + 1]!) return (g[i + 2]! & 1) !== 0 ? t.chars[g[i]!]! : this.input.charCodeAt(g[i]!)
    }
    return -1
  }

  // ---- Output: UTF-16 code units into `buf`, decoded once at the end ----

  /** Make room for `n` more units; returns the (possibly new) buffer. */
  private reserve(n: number): Uint16Array {
    const need = this.len + n
    if (need <= this.buf.length) return this.buf
    let size = this.buf.length * 2
    while (size < need) size *= 2
    const g = new Uint16Array(size)
    g.set(this.buf.subarray(0, this.len))
    return (this.buf = g)
  }

  private unit(c: number): void {
    const buf = this.reserve(1)
    buf[this.len++] = c
  }

  /** Append a JS string. */
  private lit(s: string): void {
    const buf = this.reserve(s.length)
    let len = this.len
    for (let i = 0; i < s.length; i++) buf[len++] = s.charCodeAt(i)
    this.len = len
  }

  /** Append range [s, e) of the input or `chars`, verbatim. */
  private range(s: number, e: number, inBuf: boolean): void {
    const buf = this.reserve(e - s)
    let len = this.len
    if (inBuf) {
      const ch = this.t.chars
      for (let i = s; i < e; i++) buf[len++] = ch[i]!
    } else {
      const input = this.input
      for (let i = s; i < e; i++) buf[len++] = input.charCodeAt(i)
    }
    this.len = len
  }

  /** Append the element name of `n`. */
  private name(n: number): void {
    const t = this.t
    const tag = t.tag[n]!
    if (tag !== 0) this.lit(t.ns[n] === SVG ? SVG_NAMES[tag]! : TAG_NAMES[tag]!)
    else this.range(t.c[n]!, t.d[n]!, (t.flags[n]! & NodeFlag.NAME_IN_BUF) !== 0)
  }

  private startTag(n: number): void {
    const t = this.t
    this.unit(0x3c)
    this.name(n)
    const at = t.attrs
    const dropFor = this.san && t.tag[n] === T.TEMPLATE && t.ns[n] === HTML
    for (let i = t.a[n]!, e = t.b[n]!; i < e; i++) {
      const r = i * ATTR_STRIDE
      const f = at[r + 4]!
      if ((f & ATTR_REMOVED) !== 0) continue
      const adj = f >>> ATTR_ADJ_SHIFT
      this.unit(0x20)
      if (adj !== 0) this.lit(ADJ_SERIALIZED[adj]!)
      else {
        const nameInBuf = (f & ATTR_NAME_IN_BUF) !== 0
        if (dropFor && this.rangeIs(at[r]!, at[r + 1]!, nameInBuf, 'for')) {
          this.len--
          continue
        }
        this.range(at[r]!, at[r + 1]!, nameInBuf)
      }
      this.lit('="')
      this.escape(at[r + 2]!, at[r + 3]!, (f & ATTR_VALUE_IN_BUF) !== 0, this.attrEsc)
      this.unit(0x22)
    }
    this.unit(0x3e)
  }

  private endTag(n: number): void {
    this.lit('</')
    this.name(n)
    this.unit(0x3e)
  }

  private text(n: number, parent: number): void {
    if (this.san && this.textOnly(parent)) {
      this.sanitizedRawText(n, parent)
      return
    }
    this.textData(n, this.literal(parent) ? null : this.textEsc)
  }

  /** Append all of text node `n`'s segments, escaped with `tbl` (null: literal). */
  private textData(n: number, tbl: Uint8Array | null): void {
    const t = this.t
    this.escape(t.a[n]!, t.b[n]!, (t.flags[n]! & NodeFlag.DATA_IN_BUF) !== 0, tbl)
    const g = t.segs
    for (let i = t.c[n]!; i !== 0; i = g[i + 3]!) this.escape(g[i]!, g[i + 1]!, (g[i + 2]! & 1) !== 0, tbl)
  }

  /**
   * Sanitize mode, text under a text-only element: RCDATA (textarea,
   * title) is escaped as usual; raw text is dropped if it contains "</" or
   * "<!--"; noscript text if it has < & or CR; plaintext text is literal.
   */
  private sanitizedRawText(n: number, parent: number): void {
    const tag = this.parentTag(parent)
    if (tag === T.TEXTAREA || tag === T.TITLE) {
      this.textData(n, this.textEsc)
      return
    }
    const data = this.t.data(n)
    if (tag === T.NOSCRIPT) {
      if (/[<&\r]/.test(data)) return
    } else if (tag !== T.PLAINTEXT && (data.includes('</') || data.includes('<!--'))) {
      return
    }
    this.lit(data)
  }

  private leaf(n: number, k: number): void {
    const t = this.t
    const inBuf = (t.flags[n]! & NodeFlag.DATA_IN_BUF) !== 0
    switch (k) {
      case NodeKind.COMMENT:
        if (this.san && !commentRoundTrips(t.data(n))) return
        this.lit('<!--')
        this.range(t.a[n]!, t.b[n]!, inBuf)
        this.lit('-->')
        return
      case NodeKind.PROCESSING_INSTRUCTION:
        if (this.san) return
        this.lit('<?')
        this.range(t.c[n]!, t.d[n]!, (t.flags[n]! & NodeFlag.NAME_IN_BUF) !== 0)
        this.unit(0x20)
        this.range(t.a[n]!, t.b[n]!, inBuf)
        this.lit('?>')
        return
      case NodeKind.DOCTYPE:
        this.lit('<!DOCTYPE ')
        this.lit(t.doctypeName(n))
        this.unit(0x3e)
        return
    }
  }

  /** Append range [s, e) of the input (or of `chars`), escaped with `tbl` (null: literal). */
  private escape(s: number, e: number, inBuf: boolean, tbl: Uint8Array | null): void {
    if (tbl === null) {
      this.range(s, e, inBuf)
      return
    }
    // Reserve for the verbatim case; an escape re-reserves for the rest.
    let buf = this.reserve(e - s)
    let len = this.len
    if (inBuf) {
      const ch = this.t.chars
      for (let i = s; i < e; i++) {
        const c = ch[i]!
        const x = c <= 0xa0 ? tbl[c]! : 0
        if (x === 0) {
          buf[len++] = c
          continue
        }
        const esc = ESCAPES[x]!
        this.len = len
        buf = this.reserve(e - i + esc.length)
        for (let j = 0; j < esc.length; j++) buf[len++] = esc.charCodeAt(j)
      }
    } else {
      const input = this.input
      for (let i = s; i < e; i++) {
        const c = input.charCodeAt(i)
        const x = c <= 0xa0 ? tbl[c]! : 0
        if (x === 0) {
          buf[len++] = c
          continue
        }
        const esc = ESCAPES[x]!
        this.len = len
        buf = this.reserve(e - i + esc.length)
        for (let j = 0; j < esc.length; j++) buf[len++] = esc.charCodeAt(j)
      }
    }
    this.len = len
  }
}

/**
 * Would "<!--" + data + "-->" tokenize back as one comment with this data?
 * Not if the data ends it early: "-->", "--!>", a leading ">" or "->".
 * (Checked against the tokenizer for every string of up to 6 units over
 * "-<!>a" in test/serialize.test.ts.)
 */
export function commentRoundTrips(data: string): boolean {
  return !(data.startsWith('>') || data.startsWith('->') || data.includes('-->') || data.includes('--!>'))
}

let shared: Serializer | undefined

/** Serialize with a shared Serializer (see Serializer.serialize). */
export function serialize(t: Tree, opts: SerializeOptions = {}): string {
  return (shared ??= new Serializer()).serialize(t, opts)
}
