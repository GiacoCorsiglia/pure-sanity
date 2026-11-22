// A canonical config compiled into the parser sanitizer tree construction
// asks (docs/DESIGN.md, "The compiled-config interface"): whatwg/html's
// "get the sanitizer action for an element name" and "sanitizer config
// allows an attribute", plus the on* rule (docs/SPEC.md, "$safeOnAttributes"
// and "Deviations" §2). The answers are cached per element name and per
// (element, attribute) name pair for the life of the compiled config.

import { KEEP, type ParserSanitizer, REMOVE, REPLACE } from '../html/builder.ts'
import { ANS_NONE, ANS_XLINK, ANS_XML, ANS_XMLNS, NS_HTML as T_HTML, NS_MATH as T_MATH, NS_SVG as T_SVG, type Tree } from '../html/tree.ts'
import type { Config, Elem } from './config.ts'
import { namesHref } from './config.ts'
import { onRuleRemoves } from './extensions.ts'
import { NS_HTML, NS_MATHML, NS_SVG, NS_XLINK } from './tables.ts'

const NS_XML = 'http://www.w3.org/XML/1998/namespace'
const NS_XMLNS = 'http://www.w3.org/2000/xmlns/'
const ELEMENT_NS = [null, NS_HTML, NS_SVG, NS_MATHML]
const ATTR_NS = [null, NS_XLINK, NS_XML, NS_XMLNS]
void ANS_NONE, ANS_XLINK, ANS_XML, ANS_XMLNS

/**
 * The scheme of a URL as the WHATWG URL parser finds it (docs/SPEC.md,
 * "Extensions", URLs): C0 controls and spaces stripped from both ends, tabs
 * and newlines removed, ASCII-lowercased; null when it has none.
 */
export function urlScheme(value: string): string | null {
  let s = 0
  let e = value.length
  while (s < e && value.charCodeAt(s) <= 0x20) s++
  while (e > s && value.charCodeAt(e - 1) <= 0x20) e--
  let scheme = ''
  for (let i = s; i < e; i++) {
    const c = value.charCodeAt(i)
    if (c === 0x09 || c === 0x0a || c === 0x0d) continue
    const lower = c | 0x20
    if (lower >= 0x61 && lower <= 0x7a) scheme += String.fromCharCode(lower)
    else if (scheme !== '' && ((c >= 0x30 && c <= 0x39) || c === 0x2b || c === 0x2d || c === 0x2e)) scheme += String.fromCharCode(c)
    else return c === 0x3a && scheme !== '' ? scheme : null
  }
  return null
}

/**
 * Whether `value` contains a javascript: URL. The spec asks the URL parser
 * and keeps a value it fails on; SPEC ("Deviations" §2) also removes one
 * that starts with javascript: as the parser reads it. A URL the parser
 * accepts has the scheme it finds, so the scheme alone decides.
 */
export const isJavascript = (value: string): boolean => urlScheme(value) === 'javascript'

const key = (name: string, ns: string | null): string => (ns === null ? `!${name}` : `${ns.length}:${ns}${name}`)

export class CompiledConfig implements ParserSanitizer {
  readonly comments: boolean
  private readonly c: Config
  /** The on* rule's exceptions, or null when the rule doesn't apply. */
  private readonly safeOn: readonly string[] | null
  private readonly actions = new Map<string, number>()
  private readonly allowed = new Map<string, boolean>()

  constructor(c: Config, safe: boolean) {
    this.c = c
    this.comments = c.comments
    // The on* rule: whenever $safeOnAttributes is present, and always in sanitize() (SPEC "$safeOnAttributes").
    this.safeOn = c.$safeOnAttributes ?? (safe ? [] : null)
  }

  element(t: Tree, n: number): number {
    const name = t.localName(n)
    const ns = ELEMENT_NS[t.ns(n)]!
    const k = key(name, ns)
    let a = this.actions.get(k)
    if (a === undefined) {
      a = this.action({ name, namespace: ns })
      this.actions.set(k, a)
    }
    return a
  }

  /** "Get the sanitizer action for an element name". */
  private action(e: { name: string; namespace: string | null }): number {
    const c = this.c
    if (c.replaceWithChildrenElements?.has(e)) return REPLACE
    if (c.elements !== undefined) return c.elements.has(e) ? KEEP : REMOVE
    return c.removeElements?.has(e) ? REMOVE : KEEP
  }

  attribute(t: Tree, n: number, i: number): boolean {
    const name = t.attrLocalName(i)
    const ans = t.attrNs(i)
    const ens = t.ns(n)
    const elementName = t.localName(n)
    // Whether the names allow it (value aside): cached per pair.
    const k = `${ens}${key(elementName, null)}\u0000${ans}${name}`
    let ok = this.allowed.get(k)
    if (ok === undefined) {
      ok = this.byName(name, ATTR_NS[ans]!, elementName, ELEMENT_NS[ens]!)
      this.allowed.set(k, ok)
    }
    if (!ok) return false
    if (this.c.javascriptURLs) return true
    return !this.valueUnsafe(t, n, i, name, ans, ens, elementName)
  }

  /** The name steps of "sanitizer config allows an attribute", and the on* rule for sanitize(). */
  private byName(name: string, ns: string | null, elementName: string, elementNs: string | null): boolean {
    if (this.safeOn !== null && ns === null && onRuleRemoves(name, this.safeOn)) return false
    const c = this.c
    const attr = { name, namespace: ns }
    const local: Elem | undefined = c.elements?.get({ name: elementName, namespace: elementNs })
    if (local?.removeAttributes?.has(attr)) return false
    if (c.attributes !== undefined) {
      if (!c.attributes.has(attr) && !local?.attributes?.has(attr) && (!name.startsWith('data-') || ns !== null || c.dataAttributes !== true)) return false
    } else {
      if (local?.attributes !== undefined && !local.attributes.has(attr)) return false
      if (c.removeAttributes?.has(attr)) return false
    }
    return true
  }

  /** The javascript: URL steps of "sanitizer config allows an attribute" (javascriptURLs false). */
  private valueUnsafe(t: Tree, n: number, i: number, name: string, ans: number, ens: number, elementName: string): boolean {
    if (ens === T_HTML) {
      if (ans !== ANS_NONE) return false
      const nav =
        (name === 'href' && (elementName === 'a' || elementName === 'area')) ||
        (name === 'action' && elementName === 'form') ||
        (name === 'formaction' && (elementName === 'button' || elementName === 'input'))
      return nav && isJavascript(t.attrValue(i))
    }
    if (ens === T_MATH) return name === 'href' && (ans === ANS_NONE || ans === ANS_XLINK) && isJavascript(t.attrValue(i))
    if (ens === T_SVG) {
      if (elementName === 'a' && name === 'href' && (ans === ANS_NONE || ans === ANS_XLINK)) return isJavascript(t.attrValue(i))
      if (ans === ANS_NONE && name === 'attributeName' && (elementName === 'animate' || elementName === 'animateTransform' || elementName === 'set')) {
        return namesHref(t.attrValue(i))
      }
    }
    return false
  }

  processingInstruction(target: string, _data: string): boolean {
    const c = this.c
    if (c.processingInstructions !== undefined) return c.processingInstructions.has(target)
    return !c.removeProcessingInstructions?.has(target)
  }
}
