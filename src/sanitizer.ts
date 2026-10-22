// The public API's implementation (declared in ./api.ts; docs/ARCHITECTURE.md,
// section 7), a clone of the browser's HTML Sanitizer API without a DOM: the
// `Sanitizer` class (a configuration and the spec's methods on it),
// sanitize() ≙ Element.setHTML and sanitizeUnsafe() ≙ Element.setHTMLUnsafe,
// both taking the spec's `sanitizer` option ("get a sanitizer instance from
// options": a Sanitizer, a config dictionary or the 'default' preset). A
// config is the WHATWG SanitizerConfig plus `$` extensions
// (./sanitize/extensions.ts), kept with the extensions on their entries
// (./sanitize/stored.ts). A Sanitizer compiles its tables lazily, once for
// each method, and drops them when a modifier changes it; a plain dictionary
// is validated and compiled on every call, as the spec processes it. Every
// call runs the shared engine (src/sanitize/sanitize.ts).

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

// The public types, and the documentation of everything exported here, are
// in ./api.ts (normative); ./index.ts checks that this module matches it.
import type {
  PureAttribute, PureElementWithAttributes, SanitizeOptions, SanitizerAttribute, SanitizerConfig, SanitizerElement, SanitizerPI,
} from './api.ts'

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

// ≙ the browser's `Sanitizer`; documented in ./api.ts. Each modifier
// validates and canonicalizes its argument (./sanitize/stored.ts), then runs
// the spec's algorithm (./sanitize/config.ts) through #modify.
export class Sanitizer {
  /** null: the built-in default config, unmodified (shared until the first change). */
  #config: StoredConfig | null
  #safe: EngineOptions | null = null
  #unsafe: EngineOptions | null = null

  // "Set a configuration" with the permissive defaults; `null` is `{}`.
  constructor(config?: SanitizerConfig | 'default') {
    if (config === undefined || config === 'default') {
      this.#config = null
      return
    }
    if (typeof config === 'string') throw new TypeError(`Sanitizer: ${JSON.stringify(config)} is not a valid SanitizerPresets value`)
    if (config !== null && !isPlainObject(config)) throw new TypeError("Sanitizer: expected a SanitizerConfig dictionary (a plain object) or 'default'")
    this.#config = storeConfig(config, true)
  }

  get(): SanitizerConfig {
    return exportConfig(this.#config ?? builtinDefault()) as SanitizerConfig
  }

  // In remove-list mode, $setAttributes has no entry to live on: false, as the spec's "not supported".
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

  // In remove-list mode, a $value has no entry to live on: false.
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

  setJavascriptURLs(allow: boolean): boolean {
    return this.#modify((c) => setJavascriptURLs(c, !!allow))
  }

  // The same function sanitize() applies to its copy (./sanitize/stored.ts).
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

// ≙ Element.setHTML and Element.setHTMLUnsafe; documented in ./api.ts.
export function sanitize(html: string, options?: SanitizeOptions): string {
  return run(html, options, true)
}

export function sanitizeUnsafe(html: string, options?: SanitizeOptions): string {
  return run(html, options, false)
}
