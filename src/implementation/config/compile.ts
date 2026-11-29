// A canonical config compiled into the parser sanitizer tree construction
// asks (docs/DESIGN.md, "The compiled-config interface"): whatwg/html's
// "get the sanitizer action for an element name" and "sanitizer config
// allows an attribute", the on* rule (docs/SPEC.md, "$safeOnAttributes"
// and "Deviations" §2), and the extensions' value checks, in SPEC's "Order
// of the value checks", and attributes to set. What depends only on names
// is cached per element name and per (element, attribute) name pair for
// the life of the compiled config.

import { KEEP, type ParserSanitizer, REMOVE, REPLACE } from '../html/builder.ts'
import { A_REMOVED, ANS_NONE, ATTR_STRIDE, ANS_XLINK, attrAdjustment, NS_HTML as T_HTML, NS_MATH as T_MATH, NS_SVG as T_SVG, type Tree } from '../html/tree.ts'
import type { Attr, Config, Elem } from './config.ts'
import { namesHref } from './config.ts'
import { onRuleRemoves } from './extensions.ts'
import { NS_HTML, NS_MATHML, NS_SVG, NS_XLINK } from './tables.ts'
import { refsInert } from '../html/canon.ts'
import { K_ONE, K_OTHER, schemeIs, underPolicy, urlKind, urlPolicy, urlScheme, type UrlCheck, valueCheck, type ValueCheck } from './values.ts'

export { urlScheme }

const NS_XML = 'http://www.w3.org/XML/1998/namespace'
const NS_XMLNS = 'http://www.w3.org/2000/xmlns/'
const ELEMENT_NS = [null, NS_HTML, NS_SVG, NS_MATHML]
const ATTR_NS = [null, NS_XLINK, NS_XML, NS_XMLNS]

/**
 * Whether `value` contains a javascript: URL. The spec asks the URL parser
 * and keeps a value it fails on; SPEC ("Deviations" §2) also removes one
 * that starts with javascript: as the parser reads it. A URL the parser
 * accepts has the scheme it finds, so the scheme alone decides.
 */
export const isJavascript = (value: string): boolean => schemeIs(value, 0, value.length, 'javascript')

// The spec's value checks an attribute is subject to, by names.
const V_NONE = 0
/** A navigating URL attribute (or a MathML href): no javascript: URL. */
const V_NAVIGATING = 1
/** An SVG animation's attributeName: not naming an href. */
const V_ANIMATION = 2

/** What the names decide for an (element, attribute) pair. */
interface Pair {
  readonly allowed: boolean
  readonly spec: number
  /** The `$value` rule, compiled; null: none. */
  readonly rule: ValueCheck | null
  /** How `$urls` reads the value (K_OTHER: it doesn't apply, or a url or style rule replaced it). */
  readonly urls: number
  /** How the rule reads it. */
  readonly kind: number
}

/** What the names decide for an element, and the cache of its attributes' pairs (as the element cache's are keyed). */
interface ElementCache {
  readonly name: string
  readonly ens: number
  readonly action: number
  readonly known: (Pair | undefined)[]
  readonly unknown: Map<string, Pair>[]
  /** `$setAttributes`, ready to write (null: none); undefined until first needed. */
  set: readonly SetAttr[] | null | undefined
}

/** One of an element's `$setAttributes`, ready to write: the lowercase name, the parser's adjustment flags for it, the value. */
interface SetAttr {
  readonly name: string
  readonly adj: number
  readonly value: string
}

/** The most unknown names a cache keeps what it decided for (docs/DESIGN.md, "Memory"): then it starts again, so a flood of distinct names keeps nothing. */
const KEEP_UNKNOWN = 1024

export class CompiledConfig implements ParserSanitizer {
  readonly comments: boolean
  private readonly c: Config
  /** The on* rule's exceptions, or null when the rule doesn't apply. */
  private readonly safeOn: readonly string[] | null
  private readonly urls: UrlCheck | null
  /** SVG href animations go even when javascriptURLs allows them: with $urls set or any url rule. */
  private readonly strictAnimation: boolean
  /** Per element: by namespace and tag id for known names; by namespace, then name, for the rest. */
  private readonly known: (ElementCache | undefined)[] = []
  private readonly unknown: Map<string, ElementCache>[] = [new Map(), new Map(), new Map(), new Map()]
  private readonly rules = new Map<Attr, ValueCheck>()

  constructor(c: Config, safe: boolean) {
    this.c = c
    this.comments = c.comments
    this.safeOn = c.$safeOnAttributes ?? (safe ? [] : null)
    this.urls = c.$urls !== undefined ? urlPolicy(c.$urls) : null
    this.strictAnimation = c.$urls !== undefined || hasUrlRule(c)
  }

  element(t: Tree, n: number): number {
    return this.elementCache(t, n).action
  }

  /** What the names decide for element `n`, cached by tag id when it is a known name, else by name. */
  private elementCache(t: Tree, n: number): ElementCache {
    const ens = t.ns(n)
    const id = t.id(n)
    if (id < t.tagNames.known) {
      // element(), then attribute() per attribute, then finish(), all ask for the same element.
      const k = ens * t.tagNames.known + id
      if (k === this.lastKey) return this.lastCache!
      const c = (this.known[k] ??= this.newElementCache(t.localName(n), ens))
      this.lastKey = k
      this.lastCache = c
      return c
    }
    return this.lookupElement(t, n)
  }

  // The last known element name asked about (namespace × known + id), and its cache.
  private lastKey = -1
  private lastCache: ElementCache | null = null

  /** An element with an interned (unknown) name: by namespace, then name. */
  private lookupElement(t: Tree, n: number): ElementCache {
    const ens = t.ns(n)
    const m = this.unknown[ens]!
    const name = t.localName(n)
    let c = m.get(name)
    if (c === undefined) {
      c = this.newElementCache(name, ens)
      if (m.size >= KEEP_UNKNOWN) m.clear()
      m.set(name, c)
    }
    return c
  }

  private newElementCache(name: string, ens: number): ElementCache {
    return {
      name,
      ens,
      action: this.action({ name, namespace: ELEMENT_NS[ens]! }),
      known: [],
      unknown: [new Map(), new Map(), new Map(), new Map()],
      set: undefined,
    }
  }

  /** "Get the sanitizer action for an element name". */
  private action(e: { name: string; namespace: string | null }): number {
    const c = this.c
    if (c.replaceWithChildrenElements?.has(e)) return REPLACE
    if (c.elements !== undefined) return c.elements.has(e) ? KEEP : REMOVE
    return c.removeElements?.has(e) ? REMOVE : KEEP
  }

  attribute(t: Tree, n: number, i: number): boolean {
    const e = this.elementCache(t, n)
    const ans = t.attrNs(i)
    const id = t.attrId(i)
    let p: Pair | undefined
    // A known name's id, with the namespace, decides its local name (the adjustment depends on the element's namespace, which is the cache's).
    if (id < t.attrNames.known) {
      const k = ans * t.attrNames.known + id
      p = e.known[k]
      if (p === undefined) p = e.known[k] = this.pair(t.attrLocalName(i), ans, e.name, e.ens)
    } else {
      const m = e.unknown[ans]!
      const name = t.attrLocalName(i)
      p = m.get(name)
      if (p === undefined) {
        p = this.pair(name, ans, e.name, e.ens)
        if (m.size >= KEEP_UNKNOWN) m.clear()
        m.set(name, p)
      }
    }
    if (!p.allowed) return false
    if (p.rule === null && p.urls === K_OTHER && p.spec === V_NONE) return true
    if (p.rule === null && p.spec !== V_ANIMATION && (p.urls === K_OTHER || p.urls === K_ONE)) {
      // The navigating check and one URL's policy read the value in place,
      // when its references (if any) can't matter and normalizing leaves it
      // as it is (a raw range's do neither, ../html/canon.ts).
      const refs = t.attrRefs(i)
      const s = refs ? t.input : t.attrSrc(i)
      const from = refs ? t.refsFrom(i) : t.attrFrom(i)
      const to = refs ? t.refsTo(i) : t.attrTo(i)
      if (!refs || refsInert(s, from, to)) {
        if (p.urls === K_OTHER) return !schemeIs(s, from, to, 'javascript')
        if (!hasCtlOrSpace(s, from, to)) {
          const r = this.urls!.inPlace(s, from, to)
          if (r >= 0) return r === 1 && (p.spec === V_NONE || !schemeIs(s, from, to, 'javascript'))
        }
      }
    }
    if (p.rule !== null && p.rule.inPlace !== undefined && p.urls === K_OTHER && p.spec === V_NONE && !t.attrRaw(i) && !t.attrRefs(i)) {
      // A rule that can read the value in place, when it keeps it as it is or removes it.
      const r = p.rule.inPlace(t.attrSrc(i), t.attrFrom(i), t.attrTo(i))
      if (r >= 0) return r === 1
    }
    // A CSS rule's input, decoded and preprocessed in one pass: the attribute then takes the rule's output.
    const css = p.rule !== null && p.rule.css === true && t.attrRefs(i)
    const value = css ? t.cssValue(i) : t.attrValue(i)
    if (p.spec !== V_NONE && !this.specAllows(p.spec, value)) return false
    if (p.rule === null && p.urls === K_OTHER) return true
    // The extensions: the rule, then $urls on its output, then the spec's checks again.
    let out: string | null = value
    if (p.rule !== null) out = p.rule(p.kind, out)
    if (out !== null && p.urls !== K_OTHER) out = underPolicy(p.urls, out, this.urls!)
    if (out === null) return false
    if (out !== value || css) {
      if (p.spec !== V_NONE && !this.specAllows(p.spec, out)) return false
      t.setAttrValue(i, out)
    }
    return true
  }

  private specAllows(spec: number, value: string): boolean {
    if (spec === V_NAVIGATING) return !isJavascript(value)
    return !namesHref(value)
  }

  /** What the names decide for an attribute `name` (namespace `ans`) on element `elementName` (namespace `ens`). */
  private pair(name: string, ans: number, elementName: string, ens: number): Pair {
    const c = this.c
    const ns = ATTR_NS[ans]!
    const elementNs = ELEMENT_NS[ens]!
    const attr = { name, namespace: ns }
    const local: Elem | undefined = c.elements?.get({ name: elementName, namespace: elementNs })
    const allowed = this.byName(attr, local)
    if (!allowed) return { allowed, spec: V_NONE, rule: null, urls: K_OTHER, kind: K_OTHER }
    // The spec's value checks.
    let spec = V_NONE
    if (
      ens === T_SVG &&
      ans === ANS_NONE &&
      name === 'attributeName' &&
      (elementName === 'animate' || elementName === 'animateTransform' || elementName === 'set')
    ) {
      if (!c.javascriptURLs || this.strictAnimation) spec = V_ANIMATION
    } else if (!c.javascriptURLs && isNavigating(name, ans, elementName, ens)) spec = V_NAVIGATING
    // The extensions.
    const kind = ans === ANS_NONE || ans === ANS_XLINK ? urlKind(name, ans === ANS_XLINK) : K_OTHER
    const entry = local?.attributes?.get(attr) ?? c.attributes?.get(attr)
    const r = entry?.$value
    let rule: ValueCheck | null = null
    if (r !== undefined && entry !== undefined) {
      rule = this.rules.get(entry) ?? valueCheck(r, this.urls)
      this.rules.set(entry, rule)
    }
    const replaced = r !== undefined && (r.type === 'url' || r.type === 'style')
    return { allowed, spec, rule, urls: this.urls !== null && !replaced ? kind : K_OTHER, kind }
  }

  /** The name steps of "sanitizer config allows an attribute", and the on* rule. */
  private byName(attr: { name: string; namespace: string | null }, local: Elem | undefined): boolean {
    const { name, namespace: ns } = attr
    if (this.safeOn !== null && ns === null && onRuleRemoves(name, this.safeOn)) return false
    const c = this.c
    if (local?.removeAttributes?.has(attr)) return false
    if (c.attributes !== undefined) {
      if (!c.attributes.has(attr) && !local?.attributes?.has(attr) && (!name.startsWith('data-') || ns !== null || c.dataAttributes !== true)) return false
    } else {
      if (local?.attributes !== undefined && !local.attributes.has(attr)) return false
      if (c.removeAttributes?.has(attr)) return false
    }
    return true
  }

  processingInstruction(target: string, _data: string): boolean {
    const c = this.c
    if (c.processingInstructions !== undefined) return c.processingInstructions.has(target)
    return !c.removeProcessingInstructions?.has(target)
  }

  /** `$setAttributes`: replaces same-named parsed attributes and appends the set ones, in order. */
  finish(t: Tree, n: number): void {
    if (this.c.elements === undefined) return
    const ec = this.elementCache(t, n)
    let set = ec.set
    if (set === undefined) {
      const ens = ec.ens
      const e = this.c.elements.get({ name: ec.name, namespace: ELEMENT_NS[ens]! })
      set = ec.set = e?.$setAttributes?.map(([name, value]) => ({ name: name.toLowerCase(), adj: attrAdjustment(name.toLowerCase(), ens), value })) ?? null
    }
    if (set === null) return
    // Same names: compare as the parser would name them (namespace and local name).
    const first = t.appendAttrs(n, set.length)
    for (let j = 0; j < set.length; j++) t.setAttr(first + j, t.attrNames.idOfString(set[j]!.name), set[j]!.adj, set[j]!.value)
    for (let i = t.attrStart(n); i < first; i++) {
      if ((t.attrFlags(i) & A_REMOVED) !== 0) continue
      for (let j = first; j < first + set.length; j++) {
        if (t.attrNs(i) === t.attrNs(j) && t.attrLocalName(i) === t.attrLocalName(j)) {
          t.attrs[i * ATTR_STRIDE + 3]! |= A_REMOVED
          break
        }
      }
    }
  }
}

/** The pinned spec's navigating URL attributes, and MathML href (SPEC "Deviations" §2). */
function isNavigating(name: string, ans: number, elementName: string, ens: number): boolean {
  if (ens === T_HTML) {
    if (ans !== ANS_NONE) return false
    return (
      (name === 'href' && (elementName === 'a' || elementName === 'area')) ||
      (name === 'action' && elementName === 'form') ||
      (name === 'formaction' && (elementName === 'button' || elementName === 'input'))
    )
  }
  if (ens === T_MATH) return name === 'href' && (ans === ANS_NONE || ans === ANS_XLINK)
  if (ens === T_SVG) return elementName === 'a' && name === 'href' && (ans === ANS_NONE || ans === ANS_XLINK)
  return false
}

function hasUrlRule(c: Config): boolean {
  const any = (items: Iterable<Attr> | undefined): boolean => {
    for (const a of items ?? []) if (a.$value?.type === 'url') return true
    return false
  }
  if (any(c.attributes?.values())) return true
  for (const e of c.elements?.values() ?? []) if (any(e.attributes?.values())) return true
  return false
}

/** Whether `s[from, to)` has a unit <= U+0020 (which URL normalizing strips or changes). */
function hasCtlOrSpace(s: string, from: number, to: number): boolean {
  for (let i = from; i < to; i++) if (s.charCodeAt(i) <= 0x20) return true
  return false
}
