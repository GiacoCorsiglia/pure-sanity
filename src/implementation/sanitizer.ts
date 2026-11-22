// The public API's implementation (declared in ../interfaces/public.ts;
// docs/SPEC.md, "API"). M0 stubs (docs/REWRITE.md): every entry matches the
// declarations exactly and throws until its milestone implements it. The
// Sanitizer class is M4's.

import type {
  SanitizerAttribute, SanitizerElementWithAttributes, SanitizeOptions, SanitizerConfig, SanitizerElement, SanitizerPI, WithArrays,
} from '../interfaces/public.ts'
import {
  allowAttribute, allowElement, allowProcessingInstruction, attribute, attributeName, cloneConfig, type Config, configOut, configure,
  defaultConfig, elementName, elementWithAttributes, piTarget, removeAttribute, removeElement, removeProcessingInstruction,
  removeUnsafe, replaceElementWithChildren, setComments, setDataAttributes, setJavascriptURLs,
} from './config/config.ts'
import { fail, isObject, toStr } from './config/webidl.ts'
import { notImplemented } from './stub.ts'

const MARKER = Symbol.for('pure-sanity.Sanitizer')

/** A Sanitizer's configuration (not a copy), or undefined if `s` isn't one of this copy's. */
export let configOf: (s: unknown) => Config | undefined

export class Sanitizer {
  #config: Config
  /** A Sanitizer's configuration, by the private-field brand check (subclasses pass); undefined for anything else. */
  static #configOf(s: unknown): Config | undefined {
    return isObject(s) && #config in s ? (s as Sanitizer).#config : undefined
  }
  static {
    configOf = (s) => Sanitizer.#configOf(s)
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
    return allowElement(this.#config, elementWithAttributes(element))
  }
  removeElement(element: SanitizerElement): boolean {
    return removeElement(this.#config, elementName(element))
  }
  replaceElementWithChildren(element: SanitizerElement): boolean {
    return replaceElementWithChildren(this.#config, elementName(element))
  }
  allowAttribute(attr: SanitizerAttribute): boolean {
    return allowAttribute(this.#config, attribute(attr))
  }
  removeAttribute(attr: SanitizerAttribute): boolean {
    return removeAttribute(this.#config, attributeName(attr))
  }
  allowProcessingInstruction(pi: SanitizerPI): boolean {
    return allowProcessingInstruction(this.#config, piTarget(pi))
  }
  removeProcessingInstruction(pi: SanitizerPI): boolean {
    return removeProcessingInstruction(this.#config, piTarget(pi))
  }
  setComments(allow: boolean): boolean {
    return setComments(this.#config, !!allow)
  }
  setDataAttributes(allow: boolean): boolean {
    return setDataAttributes(this.#config, !!allow)
  }
  setJavascriptURLs(allow: boolean): boolean {
    return setJavascriptURLs(this.#config, !!allow)
  }
  removeUnsafe(): boolean {
    return removeUnsafe(this.#config)
  }
}
Object.defineProperty(Sanitizer.prototype, MARKER, { value: true, enumerable: false, writable: false, configurable: false })

export function sanitize(html: string, options?: SanitizeOptions): string {
  return notImplemented('sanitize()', html, options)
}

export function sanitizeUnsafe(html: string, options?: SanitizeOptions): string {
  return notImplemented('sanitizeUnsafe()', html, options)
}
