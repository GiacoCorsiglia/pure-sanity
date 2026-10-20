// The public API (docs/ARCHITECTURE.md, section 7): two factories mirroring
// the spec's two method families. createSanitizer ≙ setHTML (the config,
// then "remove unsafe"; restrictive defaults) and createUnsafeSanitizer ≙
// setHTMLUnsafe (the config only; permissive defaults). A config is the
// WHATWG SanitizerConfig plus `$` extensions (./sanitize/extensions.ts); it
// is validated and compiled once, here, and each sanitize() call runs the
// shared engine (src/sanitize/sanitize.ts) with the compiled tables.

import type { ParserSanitizer } from './tree/builder.ts'
import { CompiledSanitizer } from './sanitize/compile.ts'
import { getSanitizerConfig } from './sanitize/config.ts'
import { prepareConfig } from './sanitize/extensions.ts'
import { SanitizeEngine, type SanitizeOptions as EngineOptions } from './sanitize/sanitize.ts'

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
  /** Honored by createUnsafeSanitizer only, as in the spec. */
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
       * Set after filtering, overwriting parsed values. In createSanitizer,
       * throws on event handlers and javascript: URL values.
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
  /** Fragment parsing context element (HTML namespace). Default 'body'; 'script' → ''. */
  context?: string
}

export interface Sanitizer {
  sanitize(html: string, options?: SanitizeOptions): string
  /** True for createSanitizer, false for createUnsafeSanitizer. */
  readonly isSafe: boolean
}

// ---- Implementation ----

/** One engine for every sanitizer: its buffers are reused, and calls never nest (no callbacks). */
let engine: SanitizeEngine | undefined

/** The parser sanitizer configuration for a factory's argument (null: none). Throws TypeError. */
function compile(config: unknown, safe: boolean): ParserSanitizer | null {
  if (config === undefined) {
    if (!safe) return null
    config = 'default'
  }
  if (typeof config === 'string') {
    if (config !== 'default') throw new TypeError(`'${config}' is not a valid SanitizerPresets value`)
    return new CompiledSanitizer(getSanitizerConfig('default', safe)!, { dropUnlistedEventHandlers: safe })
  }
  const { config: spec, ext } = prepareConfig(config, safe)
  return new CompiledSanitizer(getSanitizerConfig(spec, safe)!, { dropUnlistedEventHandlers: safe, extensions: ext })
}

/** An HTML element name as a context: ASCII-lowercased; no whitespace, "/", ">" or NUL (TypeError). */
function contextName(context: unknown): string {
  if (typeof context !== 'string' || !/^[A-Za-z][^\t\n\f\r />\0]*$/.test(context)) {
    throw new TypeError(`SanitizeOptions.context: ${JSON.stringify(String(context))} is not an element name`)
  }
  return /[A-Z]/.test(context) ? context.replace(/[A-Z]+/g, (u) => u.toLowerCase()) : context
}

class PureSanitizer implements Sanitizer {
  readonly isSafe: boolean
  readonly #opts: EngineOptions

  constructor(sanitizer: ParserSanitizer | null, safe: boolean) {
    this.isSafe = safe
    this.#opts = { sanitizer, context: 'body' }
    Object.freeze(this)
  }

  sanitize(html: string, options?: SanitizeOptions): string {
    if (typeof html !== 'string') throw new TypeError('sanitize: html must be a string')
    const context = options?.context
    this.#opts.context = context === undefined ? 'body' : contextName(context)
    return (engine ??= new SanitizeEngine()).sanitize(html, this.#opts)
  }
}

/**
 * A sanitizer with setHTML() semantics: the config (default: the spec's safe
 * default), then "remove unsafe", so the output never contains script,
 * event handlers or javascript: URLs whatever the config says. Compiles once;
 * throws a TypeError on an invalid config.
 */
export function createSanitizer(config?: PureSanitizerConfig | 'default'): Sanitizer {
  return new PureSanitizer(compile(config, true), true)
}

/**
 * A sanitizer with setHTMLUnsafe() semantics: the config only, with the
 * spec's permissive defaults (createUnsafeSanitizer({}) removes nothing; no
 * config at all: only parsing and re-serializing). Its output can execute
 * when rendered, scripts included. Compiles once; throws a TypeError on an
 * invalid config.
 */
export function createUnsafeSanitizer(config?: PureSanitizerConfig | 'default'): Sanitizer {
  return new PureSanitizer(compile(config, false), false)
}
