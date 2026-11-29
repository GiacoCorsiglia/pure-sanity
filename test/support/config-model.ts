// An independent model of what a config allows (docs/TESTING.md,
// "Properties", "Within the config"), written from the spec's "sanitize
// core" and SPEC's `$urls`, for the configs ./arbitraries.ts generates:
// element entries in the HTML namespace, attribute entries in the null
// namespace, no `$value` or `$setAttributes`. It reads the config as given,
// not the implementation's canonical form. It errs toward allowing: it may
// miss a violation, never invent one. With `safe` (the config passed to
// `sanitize` as a dictionary) it also applies the restrictive defaults and
// the safety baseline "remove unsafe" guarantees (SPEC "sanitize and
// sanitizeUnsafe", "Deviations" §2): no on* attribute but `one` and
// `$safeOnAttributes` names, no script element, no javascript: URL on a
// navigating attribute.
import type { SanitizerConfig } from '../../src/index.ts'
import type { DumpNode, ElementNode } from './dump.ts'

type Entry = { name: string; attributes?: readonly string[]; removeAttributes?: readonly string[] }

const nameOf = (e: unknown): string => (typeof e === 'string' ? e : (e as { name: string }).name)
const names = (l: readonly unknown[] | undefined): Set<string> | undefined => (l ? new Set(l.map(nameOf)) : undefined)

/** The attributes `$urls` checks as one URL, by local name (SPEC "Where `$urls` applies"). */
const ONE_URL = new Set([
  'href',
  'src',
  'action',
  'formaction',
  'cite',
  'poster',
  'background',
  'longdesc',
  'data',
  'codebase',
  'manifest',
  'dynsrc',
  'lowsrc',
  'classid',
  'icon',
])

/** Navigating URL attributes, as `ns element` → attribute dump names (a MathML element's href on any). */
const NAVIGATING: Record<string, string[]> = {
  'html a': ['href'],
  'html area': ['href'],
  'html form': ['action'],
  'html button': ['formaction'],
  'html input': ['formaction'],
  'svg a': ['href', 'xlink href'],
}

export class ConfigModel {
  readonly #c: SanitizerConfig
  readonly #safe: boolean
  readonly #elements: Map<string, Entry> | undefined
  readonly #removeElements: Set<string>
  readonly #replace: Set<string>
  readonly #attributes: Set<string> | undefined
  readonly #removeAttributes: Set<string>

  constructor(config: SanitizerConfig, options: { safe?: boolean } = {}) {
    this.#c = config
    this.#safe = options.safe ?? false
    this.#elements = config.elements ? new Map(config.elements.map((e) => [nameOf(e), (typeof e === 'string' ? { name: e } : e) as Entry])) : undefined
    this.#removeElements = names(config.removeElements) ?? new Set()
    this.#replace = names(config.replaceWithChildrenElements) ?? new Set()
    this.#attributes = names(config.attributes)
    this.#removeAttributes = names(config.removeAttributes) ?? new Set()
  }

  /** Whether an element can be in the output. */
  allowsElement(el: ElementNode): boolean {
    if (this.#safe && el.name === 'script' && (el.ns === 'html' || el.ns === 'svg')) return false
    if (el.ns === 'html' && this.#replace.has(el.name)) return false
    if (this.#elements) return el.ns === 'html' && this.#elements.has(el.name)
    return !(el.ns === 'html' && this.#removeElements.has(el.name))
  }

  /** Whether an attribute (as a dump names it: `xlink href` for a namespaced one) can be on `el` in the output. */
  allowsAttribute(el: ElementNode, dumpName: string): boolean {
    const namespaced = dumpName.includes(' ')
    const local = namespaced ? '' : dumpName // config entries are in the null namespace: a namespaced attribute matches none
    const entry = el.ns === 'html' ? this.#elements?.get(el.name) : undefined
    if (this.#safe && !namespaced && local.startsWith('on') && local !== 'one' && !(this.#c.$safeOnAttributes ?? []).some((n) => n.toLowerCase() === local))
      return false
    if (!namespaced && entry?.removeAttributes?.includes(local)) return false
    if (this.#attributes) {
      if (namespaced) return false
      if (this.#attributes.has(local) || entry?.attributes?.includes(local)) return true
      return (this.#safe ? this.#c.dataAttributes === true : this.#c.dataAttributes !== false) && /^data-[^A-Z]*$/.test(local) && local.length > 5
    }
    if (entry?.attributes && !(!namespaced && entry.attributes.includes(local))) return false
    return namespaced || !this.#removeAttributes.has(local)
  }

  allowsComments(): boolean {
    return this.#safe ? this.#c.comments === true : this.#c.comments !== false
  }

  /** Under `safe`: whether a navigating attribute's value is not a javascript: URL. */
  allowsNavigation(el: ElementNode, dumpName: string, value: string): boolean {
    if (!this.#safe) return true
    const navigating = el.ns === 'math' ? dumpName === 'href' : (NAVIGATING[`${el.ns} ${el.name}`] ?? []).includes(dumpName)
    if (!navigating) return true
    try {
      return new URL(value.replace(/^[\0- ]+|[\0- ]+$/g, '').replace(/[\t\n\r]/g, '')).protocol !== 'javascript:'
    } catch {
      return true
    }
  }

  /**
   * Whether a one-URL attribute's value passes `$urls` (SPEC "`$urls`").
   * True when there's no policy, or when the model can't be sure.
   */
  allowsUrl(dumpName: string, value: string): boolean {
    const policy = this.#c.$urls
    if (!policy || !ONE_URL.has(dumpName)) return true
    const v = value.replace(/^[\0- ]+|[\0- ]+$/g, '').replace(/[\t\n\r]/g, '')
    if (v === '') return true
    let absolute: URL | undefined
    try {
      absolute = new URL(v)
    } catch {}
    if (absolute) {
      const scheme = absolute.protocol.slice(0, -1)
      if (!policy.schemes) return scheme !== 'javascript'
      return policy.schemes[scheme] !== undefined && policy.schemes[scheme] !== false // true or a host list (not generated)
    }
    if (/^[/\\]{2}/.test(v)) return policy.schemeRelative !== false && policy.schemeRelative !== undefined
    if (/^[a-z][a-z0-9+.-]*:/i.test(v)) return true // unparsable with a scheme: not sure how it's classed
    return policy.relative !== false
  }

  /** What in `nodes` (an output's reparse) the config doesn't allow, as messages; empty when all is allowed. */
  violations(nodes: DumpNode[]): string[] {
    const out: string[] = []
    const walk = (list: DumpNode[]): void => {
      for (const n of list) {
        if (n.type === 'comment' && !this.allowsComments()) out.push(`comment ${JSON.stringify(n.data)}`)
        if (n.type === 'pi') out.push(`processing instruction ${n.target}`)
        if (n.type !== 'element') continue
        if (!this.allowsElement(n)) out.push(`element ${n.ns} ${n.name}`)
        for (const [k, v] of n.attrs) {
          if (!this.allowsAttribute(n, k)) out.push(`attribute ${k} on ${n.ns} ${n.name}`)
          else if (!this.allowsUrl(k, v)) out.push(`URL ${k}=${JSON.stringify(v)} on ${n.name}`)
          else if (!this.allowsNavigation(n, k, v)) out.push(`javascript: URL ${k}=${JSON.stringify(v)} on ${n.ns} ${n.name}`)
        }
        walk(n.children)
        if (n.content) walk(n.content)
      }
    }
    walk(nodes)
    return out
  }
}
