import type { Document, DocumentFragment } from './dom.ts'

export interface ParseOptions {
  /** Scripting flag (affects <noscript>). Defaults to true, as in browsers. */
  scripting?: boolean
}

/** Context element for fragment parsing, e.g. "div", "svg path", "math mi". */
export type FragmentContext = string

export class NotImplementedError extends Error {
  override name = 'NotImplementedError'
}

export function parseDocument(_html: string, _opts: ParseOptions = {}): Document {
  throw new NotImplementedError('parseDocument')
}

export function parseFragment(
  _html: string,
  _context: FragmentContext = 'div',
  _opts: ParseOptions = {},
): DocumentFragment {
  throw new NotImplementedError('parseFragment')
}
