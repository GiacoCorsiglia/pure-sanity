// The public API's implementation (declared in ../interfaces/public.ts;
// docs/SPEC.md, "API"). M0 stubs (docs/REWRITE.md): every entry matches the
// declarations exactly and throws until its milestone implements it.

import type {
  SanitizerAttribute, SanitizerElementWithAttributes, SanitizeOptions, SanitizerConfig, SanitizerElement, SanitizerPI, WithArrays,
} from '../interfaces/public.ts'
import { notImplemented } from './stub.ts'

export class Sanitizer {
  constructor(config?: SanitizerConfig | 'default') {
    notImplemented('new Sanitizer()', config)
  }
  get(): WithArrays<SanitizerConfig> {
    return notImplemented('Sanitizer.get()')
  }
  allowElement(element: SanitizerElementWithAttributes): boolean {
    return notImplemented('Sanitizer.allowElement()', element)
  }
  removeElement(element: SanitizerElement): boolean {
    return notImplemented('Sanitizer.removeElement()', element)
  }
  replaceElementWithChildren(element: SanitizerElement): boolean {
    return notImplemented('Sanitizer.replaceElementWithChildren()', element)
  }
  allowAttribute(attribute: SanitizerAttribute): boolean {
    return notImplemented('Sanitizer.allowAttribute()', attribute)
  }
  removeAttribute(attribute: SanitizerAttribute): boolean {
    return notImplemented('Sanitizer.removeAttribute()', attribute)
  }
  allowProcessingInstruction(pi: SanitizerPI): boolean {
    return notImplemented('Sanitizer.allowProcessingInstruction()', pi)
  }
  removeProcessingInstruction(pi: SanitizerPI): boolean {
    return notImplemented('Sanitizer.removeProcessingInstruction()', pi)
  }
  setComments(allow: boolean): boolean {
    return notImplemented('Sanitizer.setComments()', allow)
  }
  setDataAttributes(allow: boolean): boolean {
    return notImplemented('Sanitizer.setDataAttributes()', allow)
  }
  setJavascriptURLs(allow: boolean): boolean {
    return notImplemented('Sanitizer.setJavascriptURLs()', allow)
  }
  removeUnsafe(): boolean {
    return notImplemented('Sanitizer.removeUnsafe()')
  }
}

export function sanitize(html: string, options?: SanitizeOptions): string {
  return notImplemented('sanitize()', html, options)
}

export function sanitizeUnsafe(html: string, options?: SanitizeOptions): string {
  return notImplemented('sanitizeUnsafe()', html, options)
}
