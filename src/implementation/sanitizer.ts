// The public API's implementation (declared in ../interfaces/public.ts;
// docs/SPEC.md, "API"): the Sanitizer class, and sanitize() and
// sanitizeUnsafe()'s arguments (options, context, recognizing a sanitizer)
// in front of ./run.ts.

import type {
  SanitizerAttribute,
  SanitizerElementWithAttributes,
  SanitizeOptions,
  SanitizerConfig,
  SanitizerElement,
  SanitizerPI,
  WithArrays,
} from '../interfaces/public.ts'
import {
  allowAttribute,
  allowElement,
  allowProcessingInstruction,
  attribute,
  attributeName,
  cloneConfig,
  type Config,
  configOut,
  configure,
  defaultConfig,
  elementName,
  elementWithAttributes,
  piTarget,
  removeAttribute,
  removeElement,
  removeProcessingInstruction,
  removeUnsafe,
  replaceElementWithChildren,
  setComments,
  setDataAttributes,
  setJavascriptURLs,
} from './config/config.ts'
import { CompiledConfig } from './config/compile.ts'
import { fail, isObject, toStr } from './config/webidl.ts'
import { CONTEXT_NAMES, run } from './run.ts'

const MARKER = Symbol.for('pure-sanity.Sanitizer')

/** A Sanitizer's configuration (not a copy), or undefined if `s` isn't one of this copy's. */
export let configOf: (s: unknown) => Config | undefined
/** A Sanitizer's compiled configuration for sanitizeUnsafe() or (safe) sanitize(), compiled once until a modifier changes it. */
let compiledOf: (s: Sanitizer, safe: boolean) => CompiledConfig

export class Sanitizer {
  #config: Config
  /** A Sanitizer's configuration, by the private-field brand check (subclasses pass); undefined for anything else. */
  static #configOf(s: unknown): Config | undefined {
    return isObject(s) && #config in s ? (s as Sanitizer).#config : undefined
  }
  #unsafe: CompiledConfig | undefined
  #safe: CompiledConfig | undefined
  static {
    configOf = (s) => Sanitizer.#configOf(s)
    compiledOf = (s, safe) => {
      if (safe) {
        if (s.#safe === undefined) {
          const c = cloneConfig(s.#config)
          removeUnsafe(c)
          s.#safe = new CompiledConfig(c, true)
        }
        return s.#safe
      }
      return (s.#unsafe ??= new CompiledConfig(s.#config, false))
    }
  }
  /** A modifier's result; a change drops the compiled configurations. */
  #changed(r: boolean): boolean {
    if (r) this.#unsafe = this.#safe = undefined
    return r
  }

  constructor(config?: SanitizerConfig | 'default') {
    // (SanitizerConfig or SanitizerPresets), default "default": undefined is the preset, null and
    // objects are dictionaries, any other value converts to the enum (exact match).
    if (config === undefined || (!isObject(config) && config !== null && toStr(config) === 'default')) {
      this.#config = cloneConfig(defaultConfig())
    } else if (config === null || isObject(config)) {
      this.#config = configure(config, true)
    } else fail('new Sanitizer()', 'expected a SanitizerConfig or "default"')
  }
  get(): WithArrays<SanitizerConfig> {
    return configOut(this.#config) as WithArrays<SanitizerConfig>
  }
  allowElement(element: SanitizerElementWithAttributes): boolean {
    return this.#changed(allowElement(this.#config, elementWithAttributes(element)))
  }
  removeElement(element: SanitizerElement): boolean {
    return this.#changed(removeElement(this.#config, elementName(element)))
  }
  replaceElementWithChildren(element: SanitizerElement): boolean {
    return this.#changed(replaceElementWithChildren(this.#config, elementName(element)))
  }
  allowAttribute(attr: SanitizerAttribute): boolean {
    return this.#changed(allowAttribute(this.#config, attribute(attr)))
  }
  removeAttribute(attr: SanitizerAttribute): boolean {
    return this.#changed(removeAttribute(this.#config, attributeName(attr)))
  }
  allowProcessingInstruction(pi: SanitizerPI): boolean {
    return this.#changed(allowProcessingInstruction(this.#config, piTarget(pi)))
  }
  removeProcessingInstruction(pi: SanitizerPI): boolean {
    return this.#changed(removeProcessingInstruction(this.#config, piTarget(pi)))
  }
  setComments(allow: boolean): boolean {
    return this.#changed(setComments(this.#config, !!allow))
  }
  setDataAttributes(allow: boolean): boolean {
    return this.#changed(setDataAttributes(this.#config, !!allow))
  }
  setJavascriptURLs(allow: boolean): boolean {
    return this.#changed(setJavascriptURLs(this.#config, !!allow))
  }
  removeUnsafe(): boolean {
    return this.#changed(removeUnsafe(this.#config))
  }
}
Object.defineProperty(Sanitizer.prototype, MARKER, { value: true, enumerable: false, writable: false, configurable: false })

// ---- sanitize() and sanitizeUnsafe() ----

/** The platform's Sanitizer.prototype.get, captured once (docs/SPEC.md, "Recognizing a sanitizer", step 3). */
const nativeGet: ((this: unknown) => unknown) | undefined = (() => {
  const g = (globalThis as { Sanitizer?: unknown }).Sanitizer
  if (typeof g !== 'function') return undefined
  const get = (g as { prototype?: { get?: unknown } }).prototype?.get
  return typeof get === 'function' && get !== Sanitizer.prototype.get ? (get as (this: unknown) => unknown) : undefined
})()

const CONTEXTS = new Set(CONTEXT_NAMES)
let defaultUnsafe: CompiledConfig | undefined
let defaultSafe: CompiledConfig | undefined

interface Args {
  html: string
  context: string
  /** The parser sanitizer; null: none (sanitizeUnsafe() without one). */
  san: CompiledConfig | null
}

/** Converts the arguments and finds the configuration, before anything else (docs/SPEC.md, "Errors"). */
function args(fn: string, html: unknown, options: unknown, safe: boolean): Args {
  if (typeof html !== 'string') fail(fn, 'html must be a string')
  if (options !== undefined && options !== null && !isObject(options)) fail(fn, 'options must be an object')
  const o = (options ?? {}) as { sanitizer?: unknown; context?: unknown }
  const sanitizer = o.sanitizer
  const context = o.context
  if (context !== undefined && (typeof context !== 'string' || !CONTEXTS.has(context))) fail(`${fn}: options.context`, 'not a supported context')
  return { html, context: (context as string | undefined) ?? 'body', san: configFor(fn, sanitizer, safe) }
}

function configFor(fn: string, v: unknown, safe: boolean): CompiledConfig | null {
  const where = `${fn}: options.sanitizer`
  if (v === undefined) return safe ? (defaultSafe ??= compileSafe(cloneConfig(defaultConfig()))) : null
  if (isObject(v)) {
    // 1. This copy's Sanitizer.
    if (configOf(v) !== undefined) return compiledOf(v as Sanitizer, safe)
    // 2. Another copy's: what its get() returns, with the permissive defaults.
    if (MARKER in v) {
      const get = (v as { get?: unknown }).get
      if (typeof get !== 'function') fail(where, 'a Sanitizer from another copy without a callable get()')
      let out: unknown
      try {
        out = (get as (this: unknown) => unknown).call(v)
      } catch (e) {
        throw new TypeError(`${where}: get() of a Sanitizer from another copy threw`, { cause: e })
      }
      return compile(configure(out, true), safe)
    }
    // 3. The browser's native Sanitizer: its own brand check decides.
    if (nativeGet !== undefined) {
      let out: unknown
      let native = true
      try {
        out = nativeGet.call(v)
      } catch {
        native = false
      }
      if (native) return compile(configure(out, true), safe)
    }
  } else if (v !== null) {
    // 4. 'default'; any other primitive is a TypeError.
    if (v === 'default')
      return safe ? (defaultSafe ??= compileSafe(cloneConfig(defaultConfig()))) : (defaultUnsafe ??= new CompiledConfig(defaultConfig(), false))
    fail(where, 'expected a Sanitizer, a SanitizerConfig or "default"')
  }
  // 5. A dictionary, with the function's defaults.
  return compile(configure(v, !safe), safe)
}

function compileSafe(c: Config): CompiledConfig {
  removeUnsafe(c)
  return new CompiledConfig(c, true)
}

const compile = (c: Config, safe: boolean): CompiledConfig => (safe ? compileSafe(c) : new CompiledConfig(c, false))

export function sanitize(html: string, options?: SanitizeOptions): string {
  const a = args('sanitize()', html, options, true)
  // setHTML does nothing on a script element.
  if (a.context === 'script') return ''
  return run(a.html, a.context, a.san)
}

export function sanitizeUnsafe(html: string, options?: SanitizeOptions): string {
  const a = args('sanitizeUnsafe()', html, options, false)
  return run(a.html, a.context, a.san)
}
