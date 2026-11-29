// SPEC "Context": the contexts sanitize() takes, and how a suite's fragment
// context maps onto them.

/** SPEC's 17 contexts. */
export const CONTEXTS = [
  'body',
  'td',
  'th',
  'caption',
  'html',
  'form',
  'table',
  'tbody',
  'thead',
  'tfoot',
  'tr',
  'colgroup',
  'select',
  'template',
  'textarea',
  'title',
  'script',
] as const
export type Context = (typeof CONTEXTS)[number]

/** HTML elements SPEC leaves out on purpose: raw text that isn't HTML, and `head`, `frameset`. */
export const ABSENT_CONTEXTS = new Set(['style', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext', 'noscript', 'head', 'frameset'])

/**
 * The SPEC context a `.dat` `#document-fragment` maps to, or the reason it
 * has none. Every other HTML element parses exactly like `body` (SPEC
 * "Context").
 */
export function mapContext(datContext: string): { context: Context } | { skip: string } {
  if (datContext.startsWith('svg ') || datContext.startsWith('math ')) return { skip: 'foreign contexts are not supported (SPEC "Context")' }
  if ((CONTEXTS as readonly string[]).includes(datContext)) return { context: datContext as Context }
  if (ABSENT_CONTEXTS.has(datContext)) return { skip: `${datContext} is deliberately absent from the contexts (SPEC "Context")` }
  return { context: 'body' }
}
