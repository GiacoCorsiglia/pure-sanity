// The public API (docs/ARCHITECTURE.md, section 7), a clone of the browser's
// HTML Sanitizer API without a DOM: the `Sanitizer` class (a configuration
// and the spec's methods on it), sanitize() ≙ Element.setHTML and
// sanitizeUnsafe() ≙ Element.setHTMLUnsafe, both taking the spec's
// `sanitizer` option ("get a sanitizer instance from options": a Sanitizer,
// a config dictionary or the 'default' preset). A config is
// the WHATWG SanitizerConfig plus `$` extensions (./sanitize/extensions.ts),
// kept with the extensions on their entries (./sanitize/stored.ts). A
// Sanitizer compiles its tables lazily, once for each method, and drops them
// when a modifier changes it; a plain dictionary is validated and compiled
// on every call, as the spec processes it. Every call runs the shared engine
// (src/sanitize/sanitize.ts).

import { CompiledSanitizer } from './sanitize/compile.ts'
import {
  allowAttribute, allowElement, allowProcessingInstruction, configure, convertSanitizerConfig, removeAttribute, removeElement,
  removeProcessingInstruction, replaceElementWithChildren, setComments, setDataAttributes, setJavascriptURLs,
} from './sanitize/config.ts'
import { builtinSafeDefaultConfig } from './sanitize/constants.ts'
import { SanitizeEngine, type SanitizeOptions as EngineOptions } from './sanitize/sanitize.ts'
import {
  type StoredConfig, cloneConfig, exportConfig, extensionsOf, removeUnsafeWithExtensions, sameEntry, storeConfig, storedAttribute,
  storedAttributeName, storedElement, storedElementName, storedPI,
} from './sanitize/stored.ts'

// Reachable through SanitizerConfig; the package entry exports only
// Sanitizer, sanitize, sanitizeUnsafe, SanitizerConfig and SanitizeOptions.
export type { Pattern, StylePolicy, UrlPolicy, ValueRule } from './sanitize/extensions.ts'
import type { UrlPolicy, ValueRule } from './sanitize/extensions.ts'

// ---- Types ----

/** An element: a name in the HTML namespace, or a name and namespace. */
export type SanitizerElement = string | { name: string; namespace?: string | null }
/** An attribute: a name with no namespace, or a name and namespace. */
export type SanitizerAttribute = string | { name: string; namespace?: string | null }
/** A processing instruction target. */
export type SanitizerPI = string | { target: string }

/**
 * WHATWG SanitizerConfig, spec keys unchanged, plus `$` extensions. As a
 * WebIDL dictionary, unknown keys are ignored at every level (entries and
 * `$` extension objects included, unknown `$` keys too) and never appear in
 * get(); known keys with invalid values throw a TypeError. TypeScript's
 * excess-property check still flags unknown keys in object literals.
 */
export interface SanitizerConfig {
  // ---- WHATWG SanitizerConfig ----
  elements?: PureElementWithAttributes[]
  removeElements?: SanitizerElement[]
  replaceWithChildrenElements?: SanitizerElement[]
  attributes?: PureAttribute[]
  removeAttributes?: SanitizerAttribute[]
  comments?: boolean
  dataAttributes?: boolean
  /** Accepted; processing instructions are still never output. */
  processingInstructions?: SanitizerPI[]
  removeProcessingInstructions?: SanitizerPI[]
  /** Honored by sanitizeUnsafe() only, as in the spec. */
  javascriptURLs?: boolean

  // ---- Extensions ----
  /**
   * Whether attributes starting with "on" that no list names are allowed.
   * Default true (the spec's behaviour). false: drop them, unless a list
   * names them. Only matters without a global `attributes` allowlist, and
   * only allowed there (TypeError with one, as the spec rejects
   * `dataAttributes` without one). removeUnsafe() sets it to false, so
   * sanitize() always drops them; non-standard attributes like `onboarding`
   * are dropped too unless a list names them.
   */
  $onAttributes?: boolean
  /**
   * Default URL policy for every URL-valued attribute (href, src, action,
   * formaction, cite, poster, xlink:href, srcset candidates, …) and for
   * url() in style values. Unset: the spec's rule only (javascript: removed).
   */
  $urls?: UrlPolicy
}

export type PureElementWithAttributes =
  | string
  | {
      name: string
      /** Default: HTML. */
      namespace?: string | null
      attributes?: PureAttribute[]
      removeAttributes?: SanitizerAttribute[]
      /**
       * Set after filtering, overwriting parsed values. sanitize() silently
       * skips the ones "remove unsafe" would remove (event handlers,
       * javascript: URL values, href animations) and removeUnsafe() deletes
       * them; sanitizeUnsafe() sets them.
       */
      $setAttributes?: Record<string, string>
    }

export type PureAttribute =
  | string
  | {
      name: string
      /** Default: none. */
      namespace?: string | null
      /** How to read and filter the value. One rule per attribute, by construction. */
      $value?: ValueRule
    }

/**
 * ≙ SetHTMLOptions: a dictionary, so unknown keys are ignored (TypeScript's
 * excess-property check still flags them in object literals).
 */
export interface SanitizeOptions {
  /**
   * ≙ SetHTMLOptions.sanitizer. A Sanitizer: its configuration (compiled
   * once per Sanitizer and method). 'default', the spec's only preset: the
   * built-in safe default config (compiled once per method, shared), so
   * sanitize() with it is sanitize() without a sanitizer, and
   * sanitizeUnsafe() with it gives what `new Sanitizer()` does (the
   * default config, without "remove unsafe", which it never needs). A plain
   * config dictionary: validated and compiled on every call, with the
   * spec's defaults for the method (restrictive for sanitize(), permissive
   * for sanitizeUnsafe()), so build a Sanitizer to reuse one. Absent:
   * sanitize() uses the built-in safe default config, sanitizeUnsafe()
   * sanitizes nothing (parse and serialize only). Anything else (other
   * strings included, as WebIDL's enum conversion rejects them) throws a
   * TypeError.
   */
  sanitizer?: Sanitizer | SanitizerConfig | 'default' | undefined
  /**
   * The element the output will be inserted into (HTML namespace): the
   * fragment is parsed as its children (the HTML fragment parsing
   * algorithm). Default 'body'. Any other element (div, p, li, custom
   * elements, …) parses exactly like 'body', so use 'body'. 'html': the
   * content parses into head and body. 'form': nested form start tags are
   * ignored (the form element pointer is the context). 'script':
   * sanitize() returns '' (setHTML does nothing on a script element);
   * sanitizeUnsafe() parses the input as script data and returns it as
   * raw text, as setHTMLUnsafe would insert it. Other values (exact
   * lowercase only) throw a TypeError.
   */
  context?: 'body' | 'html' | 'form' | 'table' | 'caption' | 'colgroup' | 'tbody' | 'thead' | 'tfoot'
    | 'tr' | 'td' | 'th' | 'select' | 'template' | 'textarea' | 'title' | 'script'
}

// ---- Shared state ----

/** One engine for every call: its buffers are reused, and calls never nest (no callbacks). */
let engine: SanitizeEngine | undefined

/** sanitizeUnsafe() without a sanitizer: parse and serialize only. */
const NO_SANITIZER: EngineOptions = { sanitizer: null, context: 'body', safe: false }

/** `new Sanitizer()`'s configuration: the built-in safe default config, canonicalized once (never modified). */
let defaultConfig: StoredConfig | undefined
const builtinDefault = (): StoredConfig => (defaultConfig ??= configure(convertSanitizerConfig(builtinSafeDefaultConfig()), true))

/**
 * The default config's compiled tables, built once: `safe` for sanitize()
 * without a sanitizer and with an unmodified `new Sanitizer()` (the same
 * tables: the built-in config sets every member the two canonicalizations
 * would default differently), `unsafe` for sanitizeUnsafe() with one.
 */
let defaultSafe: EngineOptions | undefined
let defaultUnsafe: EngineOptions | undefined

/** The default config's tables for a method: `new Sanitizer()`, the 'default' preset, and sanitize() without a sanitizer. */
const defaultOptions = (safe: boolean): EngineOptions =>
  safe ? (defaultSafe ??= compile(builtinDefault(), true)) : (defaultUnsafe ??= compile(builtinDefault(), false))

/** Compile a configuration for one method; for sanitize(), "remove unsafe" first (on a copy unless `owned`). */
function compile(c: StoredConfig, safe: boolean, owned = false): EngineOptions {
  if (safe) {
    if (!owned) c = cloneConfig(c)
    removeUnsafeWithExtensions(c)
  }
  const sanitizer = new CompiledSanitizer(c, { extensions: extensionsOf(c) })
  return { sanitizer, context: 'body', safe }
}

/** A plain dictionary: a null or Object.prototype (any realm) prototype; not a class instance, array or function. */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null) return false
  const proto = Object.getPrototypeOf(v) as object | null
  return proto === null || Object.getPrototypeOf(proto) === null
}

// Set in Sanitizer's static block: the brand check and a Sanitizer's tables.
let isSanitizer: (v: unknown) => v is Sanitizer
let optionsOf: (s: Sanitizer, safe: boolean) => EngineOptions

// ---- The Sanitizer class ----

/**
 * ≙ the browser's `Sanitizer`: a configuration, and the spec's methods to
 * read and modify it. Use it with sanitize() / sanitizeUnsafe() as the
 * `sanitizer` option; its compiled tables are kept until a modifier changes
 * it. Arguments take the same entry shapes as the config (with `$`
 * members) and are validated the same way (TypeError).
 */
export class Sanitizer {
  /** null: the built-in default config, unmodified (shared until the first change). */
  #config: StoredConfig | null
  #safe: EngineOptions | null = null
  #unsafe: EngineOptions | null = null

  /**
   * "Set a configuration" with the permissive defaults (TypeError if
   * invalid): `{}` allows everything (comments, data attributes,
   * javascript: URLs), as `new Sanitizer({})` does. No argument: the
   * built-in safe default config, as is the spec's only preset, 'default'
   * (any other string throws a TypeError). `null` is `{}`, as WebIDL
   * converts it.
   */
  constructor(config?: SanitizerConfig | 'default') {
    if (config === undefined || config === 'default') {
      this.#config = null
      return
    }
    if (typeof config === 'string') throw new TypeError(`Sanitizer: ${JSON.stringify(config)} is not a valid SanitizerPresets value`)
    if (config !== null && !isPlainObject(config)) throw new TypeError("Sanitizer: expected a SanitizerConfig dictionary (a plain object) or 'default'")
    this.#config = storeConfig(config, true)
  }

  /** The configuration: canonical, lists sorted, `$` members included; a fresh copy. */
  get(): SanitizerConfig {
    return exportConfig(this.#config ?? builtinDefault()) as SanitizerConfig
  }

  /**
   * Allow an element, replacing its entry (per-element lists and
   * `$setAttributes` included). With a global removeElements list, an
   * entry with per-element attribute lists or `$setAttributes` changes
   * nothing and returns false (the spec's "not supported").
   */
  allowElement(element: PureElementWithAttributes): boolean {
    const e = storedElement(element, 'Sanitizer.allowElement')
    return this.#modify((c) => (c.elements === undefined && e.$setAttributes !== undefined ? false : allowElement(c, e, sameEntry)))
  }

  removeElement(element: SanitizerElement): boolean {
    const e = storedElementName(element)
    return this.#modify((c) => removeElement(c, e))
  }

  replaceElementWithChildren(element: SanitizerElement): boolean {
    const e = storedElementName(element)
    return this.#modify((c) => replaceElementWithChildren(c, e))
  }

  /**
   * Allow an attribute globally. With a global allow list, an entry with a
   * different `$value` replaces the existing one. With a global
   * removeAttributes list there is no entry to hold a `$value`: one with a
   * `$value` changes nothing and returns false.
   */
  allowAttribute(attribute: PureAttribute): boolean {
    const a = storedAttribute(attribute, 'Sanitizer.allowAttribute')
    return this.#modify((c) => (c.attributes === undefined && a.$value !== undefined ? false : allowAttribute(c, a, sameEntry)))
  }

  removeAttribute(attribute: SanitizerAttribute): boolean {
    const a = storedAttributeName(attribute)
    return this.#modify((c) => removeAttribute(c, a))
  }

  allowProcessingInstruction(pi: SanitizerPI): boolean {
    const p = storedPI(pi)
    return this.#modify((c) => allowProcessingInstruction(c, p))
  }

  removeProcessingInstruction(pi: SanitizerPI): boolean {
    const p = storedPI(pi)
    return this.#modify((c) => removeProcessingInstruction(c, p))
  }

  setComments(allow: boolean): boolean {
    return this.#modify((c) => setComments(c, !!allow))
  }

  setDataAttributes(allow: boolean): boolean {
    return this.#modify((c) => setDataAttributes(c, !!allow))
  }

  /**
   * The spec's setJavascriptURLs(): sets javascriptURLs, which only
   * sanitizeUnsafe() honors (sanitize() always removes javascript: URLs).
   */
  setJavascriptURLs(allow: boolean): boolean {
    return this.#modify((c) => setJavascriptURLs(c, !!allow))
  }

  /**
   * The spec's "remove unsafe", in place, extended to the `$` data: the
   * safe baseline's elements and the event handler attributes are removed
   * (their entries' `$` data with them), javascriptURLs set to false,
   * `$onAttributes` set to false without a global attributes list,
   * the `javascript` key deleted from every URL policy's `schemes`, and the
   * `$setAttributes` entries sanitize() would skip (event handlers,
   * javascript: URL values, href animations) removed. Afterwards
   * sanitizeUnsafe() with this Sanitizer gives what sanitize() gives.
   * True if anything changed.
   */
  removeUnsafe(): boolean {
    return this.#modify(removeUnsafeWithExtensions)
  }

  /** Run a modifier on the configuration (a copy of the default first); a change drops the compiled tables. */
  #modify(f: (c: StoredConfig) => boolean): boolean {
    const c = this.#config ?? cloneConfig(builtinDefault())
    if (!f(c)) return false
    this.#config = c
    this.#safe = null
    this.#unsafe = null
    return true
  }

  /** The compiled tables for a method, built on first use. */
  #options(safe: boolean): EngineOptions {
    const c = this.#config
    if (c === null) return defaultOptions(safe)
    return safe ? (this.#safe ??= compile(c, true)) : (this.#unsafe ??= compile(c, false))
  }

  static {
    isSanitizer = (v: unknown): v is Sanitizer => typeof v === 'object' && v !== null && #config in v
    optionsOf = (s, safe) => s.#options(safe)
  }
}

// ---- sanitize() and sanitizeUnsafe() ----

const CONTEXTS: ReadonlySet<string> = new Set<NonNullable<SanitizeOptions['context']>>([
  'body', 'html', 'form', 'table', 'caption', 'colgroup', 'tbody', 'thead', 'tfoot', 'tr', 'td', 'th', 'select', 'template',
  'textarea', 'title', 'script',
])

function run(html: string, options: SanitizeOptions | undefined, safe: boolean): string {
  const method = safe ? 'sanitize' : 'sanitizeUnsafe'
  if (typeof html !== 'string') throw new TypeError(`${method}: html must be a string`)
  let context = 'body'
  let sanitizer: unknown
  if (options !== undefined && options !== null) {
    if (typeof options !== 'object') throw new TypeError('SanitizeOptions: expected an object')
    // A dictionary: only `context` and `sanitizer` are read; other keys are ignored.
    const c: unknown = options.context
    if (c !== undefined) {
      if (typeof c !== 'string' || !CONTEXTS.has(c)) {
        throw new TypeError(`SanitizeOptions.context: ${JSON.stringify(String(c))} is not one of ${[...CONTEXTS].join(', ')}`)
      }
      context = c
    }
    sanitizer = options.sanitizer
  }
  // "Get a sanitizer instance from options".
  let opts: EngineOptions
  if (sanitizer === undefined) opts = safe ? defaultOptions(true) : NO_SANITIZER
  else if (isSanitizer(sanitizer)) opts = optionsOf(sanitizer, safe)
  else if (sanitizer === 'default') opts = defaultOptions(safe)
  else if (sanitizer === null || isPlainObject(sanitizer)) opts = compile(storeConfig(sanitizer, !safe), safe, true)
  else if (typeof sanitizer === 'string') throw new TypeError(`SanitizeOptions.sanitizer: ${JSON.stringify(sanitizer)} is not a valid SanitizerPresets value`)
  else throw new TypeError("SanitizeOptions.sanitizer: expected a Sanitizer, a SanitizerConfig dictionary (a plain object) or 'default'")
  opts.context = context
  return (engine ??= new SanitizeEngine()).sanitize(html, opts)
}

/**
 * ≙ Element.setHTML(html, options): the sanitizer's configuration (default:
 * the built-in safe default config), then "remove unsafe", so the output
 * never contains script, event handlers or javascript: URLs whatever the
 * config says. Returns '' when the output does not converge or when a parse
 * would create more than 16 × its input's length + 1,024 nodes (the node
 * budget); throws a
 * TypeError only for a non-string html or invalid options (an invalid config
 * dictionary included).
 */
export function sanitize(html: string, options?: SanitizeOptions): string {
  return run(html, options, true)
}

/**
 * ≙ Element.setHTMLUnsafe(html, options): the sanitizer's configuration as
 * written (a dictionary with the spec's permissive defaults: `{}` removes
 * nothing); without one, only parsing and re-serializing. Its output can
 * execute when rendered, scripts included. Failures as for sanitize().
 */
export function sanitizeUnsafe(html: string, options?: SanitizeOptions): string {
  return run(html, options, false)
}
