// The public API (docs/ARCHITECTURE.md, section 7): one factory, mirroring
// the spec's `new Sanitizer(config)`: a sanitizer is a config, and which
// method is called picks the safety. sanitize() ≙ setHTML (the config, then
// "remove unsafe"; restrictive defaults); sanitizeUnsafe() ≙ setHTMLUnsafe
// (the config only; permissive defaults). A config is the WHATWG
// SanitizerConfig plus `$` extensions (./sanitize/extensions.ts); it is
// validated once, in createSanitizer, and each method compiles its tables on
// first use. Every call runs the shared engine (src/sanitize/sanitize.ts).

import type { ParserSanitizer } from './tree/builder.ts'
import { CompiledSanitizer } from './sanitize/compile.ts'
import { type CanonicalConfig, type IdlSanitizerConfig, configure, convertSanitizerConfig, removeUnsafe } from './sanitize/config.ts'
import { builtinSafeDefaultConfig } from './sanitize/constants.ts'
import { type PreparedExtensions, prepareConfig, safeExtensions } from './sanitize/extensions.ts'
import { SanitizeEngine, type SanitizeOptions as EngineOptions } from './sanitize/sanitize.ts'

// Reachable through PureSanitizerConfig; the package entry exports only
// createSanitizer, PureSanitizerConfig, Sanitizer and SanitizeOptions.
export type { Pattern, StylePolicy, UrlPolicy, ValueRule } from './sanitize/extensions.ts'
import type { UrlPolicy, ValueRule } from './sanitize/extensions.ts'

// ---- Types ----

/** An element: a name in the HTML namespace, or a name and namespace. */
export type SanitizerElement = string | { name: string; namespace?: string | null }
/** An attribute: a name with no namespace, or a name and namespace. */
export type SanitizerAttribute = string | { name: string; namespace?: string | null }
/** A processing instruction target. */
export type SanitizerPI = string | { target: string }

/** WHATWG SanitizerConfig, spec keys unchanged, plus `$` extensions. */
export interface PureSanitizerConfig {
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
       * javascript: URL values, href animations); sanitizeUnsafe() sets them.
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

export interface SanitizeOptions {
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

export interface Sanitizer {
  /**
   * ≙ Element.setHTML(html, { sanitizer: config }): the config, then "remove
   * unsafe", so the output never contains script, event handlers or
   * javascript: URLs whatever the config says. Without a config: the spec's
   * safe default config. Returns '' when the output does not converge or
   * the input exceeds the node budget; throws a TypeError only for a
   * non-string html or invalid options.
   */
  sanitize(html: string, options?: SanitizeOptions): string
  /**
   * ≙ Element.setHTMLUnsafe(html, { sanitizer: config }): the config as
   * written, with the spec's permissive defaults ({} removes nothing; no
   * config at all: only parsing and re-serializing). Its output can execute
   * when rendered, scripts included. Failures as for sanitize().
   */
  sanitizeUnsafe(html: string, options?: SanitizeOptions): string
}

// ---- Implementation ----

/** One engine for every sanitizer: its buffers are reused, and calls never nest (no callbacks). */
let engine: SanitizeEngine | undefined

const CONTEXTS: ReadonlySet<string> = new Set<NonNullable<SanitizeOptions['context']>>([
  'body', 'html', 'form', 'table', 'caption', 'colgroup', 'tbody', 'thead', 'tfoot', 'tr', 'td', 'th', 'select', 'template',
  'textarea', 'title', 'script',
])

/** The context of a call's options (TypeError on anything but a listed context or unknown keys). */
function contextOf(options: unknown): string {
  if (options === undefined || options === null) return 'body'
  if (typeof options !== 'object') throw new TypeError('SanitizeOptions: expected an object')
  for (const k of Object.keys(options)) if (k !== 'context') throw new TypeError(`SanitizeOptions: unknown key ${JSON.stringify(k)}`)
  const context = (options as SanitizeOptions).context
  if (context === undefined) return 'body'
  if (typeof context !== 'string' || !CONTEXTS.has(context)) {
    throw new TypeError(`SanitizeOptions.context: ${JSON.stringify(String(context))} is not one of ${[...CONTEXTS].join(', ')}`)
  }
  return context
}

/** The validated config, before either method's tables are compiled. */
interface Prepared {
  /** The converted spec config; null: none given. */
  idl: IdlSanitizerConfig | null
  ext: PreparedExtensions | null
  /** sanitize()'s canonical config ("remove unsafe" applied). */
  safe: CanonicalConfig
}

/** Validate a factory argument (TypeError if invalid in both methods). */
function prepare(config: unknown): Prepared {
  let idl: IdlSanitizerConfig | null = null
  let ext: PreparedExtensions | null = null
  if (config === undefined) {
    // sanitize(): the safe default; sanitizeUnsafe(): no sanitizer.
  } else if (typeof config === 'string') {
    if (config !== 'default') throw new TypeError(`'${config}' is not a valid SanitizerPresets value`)
    idl = convertSanitizerConfig(builtinSafeDefaultConfig())
  } else {
    const prepared = prepareConfig(config)
    idl = convertSanitizerConfig(prepared.config)
    ext = prepared.ext
  }
  // A config valid with the restrictive defaults (the subset of errors
  // common to both methods): the permissive ones only add data-attribute
  // conflicts, which sanitizeUnsafe() reports when called.
  const safe = configure(idl ?? convertSanitizerConfig(builtinSafeDefaultConfig()), false)
  removeUnsafe(safe)
  return { idl, ext, safe }
}

class PureSanitizer implements Sanitizer {
  #prepared: Prepared | null
  #safe: EngineOptions | null = null
  #unsafe: EngineOptions | null = null

  constructor(prepared: Prepared) {
    this.#prepared = prepared
    Object.freeze(this)
  }

  sanitize(html: string, options?: SanitizeOptions): string {
    if (typeof html !== 'string') throw new TypeError('sanitize: html must be a string')
    const opts = (this.#safe ??= this.#compile(true))
    opts.context = contextOf(options)
    return (engine ??= new SanitizeEngine()).sanitize(html, opts)
  }

  sanitizeUnsafe(html: string, options?: SanitizeOptions): string {
    if (typeof html !== 'string') throw new TypeError('sanitizeUnsafe: html must be a string')
    const opts = (this.#unsafe ??= this.#compile(false))
    opts.context = contextOf(options)
    return (engine ??= new SanitizeEngine()).sanitize(html, opts)
  }

  /** A method's compiled tables, on its first call (throws if the config is invalid for it). */
  #compile(safe: boolean): EngineOptions {
    const { idl, ext, safe: safeConfig } = this.#prepared!
    let sanitizer: ParserSanitizer | null
    if (safe) {
      sanitizer = new CompiledSanitizer(safeConfig, { dropUnlistedEventHandlers: true, extensions: ext && safeExtensions(ext) })
    } else {
      sanitizer = idl === null ? null : new CompiledSanitizer(configure(idl, true), { dropUnlistedEventHandlers: false, extensions: ext })
    }
    if (this.#safe !== null || this.#unsafe !== null) this.#prepared = null
    return { sanitizer, context: 'body', safe }
  }
}

/**
 * A sanitizer for a config (default: none; 'default': the spec's default
 * config): sanitize() ≙ setHTML, sanitizeUnsafe() ≙ setHTMLUnsafe. Validates
 * the config here (TypeError); each method compiles its tables on its first
 * call.
 */
export function createSanitizer(config?: PureSanitizerConfig | 'default'): Sanitizer {
  return new PureSanitizer(prepare(config))
}
