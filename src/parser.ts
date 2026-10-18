import { TreeBuilder, type ParseOptions } from './tree/builder.ts'
import type { Tree } from './tree/arena.ts'

export type { ParseOptions } from './tree/builder.ts'

/** Context element for fragment parsing, e.g. "div", "svg path", "math mi". */
export type FragmentContext = string

/** Kept for callers that probe for an unimplemented parser; nothing throws it anymore. */
export class NotImplementedError extends Error {
  override name = 'NotImplementedError'
}

let shared: TreeBuilder | undefined

/**
 * Parse a full document. Returns the shared builder's arena, valid until the
 * next parseDocument/parseFragment call; use a TreeBuilder of your own to keep
 * trees apart.
 */
export function parseDocument(html: string, opts: ParseOptions = {}): Tree {
  return (shared ??= new TreeBuilder()).parseDocument(html, opts)
}

/**
 * Parse `html` as the contents of a context element (default "div"). Returns
 * the shared builder's arena, valid until the next parse call.
 */
export function parseFragment(html: string, context: FragmentContext = 'div', opts: ParseOptions = {}): Tree {
  return (shared ??= new TreeBuilder()).parseFragment(html, context, opts)
}
