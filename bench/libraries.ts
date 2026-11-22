// The rows of the library comparison (docs/BENCHMARKING.md, "Comparisons"),
// each loaded lazily so a process imports only the row it measures. Two
// configs: each library's default, and a shared rich-text policy written
// once for each library.

import { createRequire } from 'node:module'

export type ComparisonConfig = 'default' | 'shared'

export interface Row {
  name: string
  /** What the row is, printed with the results. */
  label: string
  /** How the shared policy differs for this row, if it does. */
  sharedNote?: string
  /** Inputs above this length are skipped (jsdom exhausts an 8 GB heap on 509 KB in a loop). */
  maxInput?: number
  load(config: ComparisonConfig): Promise<(html: string) => unknown>
}

/** The shared rich-text policy. */
export const SHARED = {
  elements: ['p', 'br', 'b', 'i', 'em', 'strong', 'u', 's', 'a', 'ul', 'ol', 'li', 'blockquote', 'code', 'pre', 'h1', 'h2', 'h3', 'img', 'span'],
  attributes: { a: ['href', 'title'], img: ['src', 'alt'], p: ['style'], span: ['style'] } as Record<string, string[]>,
  schemes: ['https', 'mailto'],
  styleProperties: ['color', 'font-weight', 'text-align', 'margin'],
}

export const ROWS: Row[] = [
  {
    name: "indexOf('<') scan",
    label: 'the floor: touching every byte once',
    async load() {
      return (s) => {
        let n = 0
        let i = -1
        while ((i = s.indexOf('<', i + 1)) !== -1) n++
        return n
      }
    },
  },
  {
    name: 'htmlparser2',
    label: 'tokenizing only, not spec-exact (no config)',
    async load() {
      const { Parser } = await import('htmlparser2')
      return (s) => new Parser({}).end(s)
    },
  },
  {
    name: 'parse5',
    label: 'spec parsing only, no sanitizing (no config)',
    async load() {
      const parse5 = await import('parse5')
      return (s) => parse5.parseFragment(s)
    },
  },
  {
    name: 'sanitize-html',
    label: 'sanitizing, not spec-exact',
    async load(config) {
      const { default: sanitizeHtml } = await import('sanitize-html')
      if (config === 'default') return (s) => sanitizeHtml(s)
      const any = [/^[\s\S]*$/]
      const options = {
        allowedTags: SHARED.elements,
        allowedAttributes: SHARED.attributes,
        allowedSchemes: SHARED.schemes,
        allowedStyles: { '*': Object.fromEntries(SHARED.styleProperties.map((p) => [p, any])) },
      }
      return (s) => sanitizeHtml(s, options)
    },
  },
  {
    name: 'DOMPurify (isomorphic-dompurify)',
    label: "sanitizing on jsdom: not DOMPurify's speed in a browser",
    sharedNote: 'no per-property style filter: style is kept or dropped whole',
    maxInput: 2 * 1024 * 1024,
    async load(config) {
      const { default: DOMPurify } = await import('isomorphic-dompurify')
      if (config === 'default') return (s) => DOMPurify.sanitize(s)
      const options = {
        ALLOWED_TAGS: SHARED.elements,
        ALLOWED_ATTR: [...new Set(Object.values(SHARED.attributes).flat())],
        ALLOWED_URI_REGEXP: /^(?:https|mailto):/i,
      }
      return (s) => DOMPurify.sanitize(s, options)
    },
  },
  {
    name: 'pure-sanity',
    label: 'sanitize(), spec parsing and sanitizing',
    async load(config) {
      const { Sanitizer, sanitize } = await import('../src/index.ts')
      if (config === 'default') return (s) => sanitize(s)
      const style = { name: 'style', $value: { type: 'style' as const, properties: SHARED.styleProperties } }
      const sanitizer = new Sanitizer({
        elements: SHARED.elements.map((name) => ({ name, attributes: (SHARED.attributes[name] ?? []).map((a) => (a === 'style' ? style : a)) })),
        attributes: [],
        $urls: { schemes: Object.fromEntries(SHARED.schemes.map((s) => [s, true])) },
        comments: false,
        dataAttributes: false,
      })
      return (s) => sanitize(s, { sanitizer })
    },
  },
]

export function libraryRow(name: string, config: ComparisonConfig): Promise<(html: string) => unknown> {
  const row = ROWS.find((r) => r.name === name)
  if (!row) throw new Error(`unknown comparison row: ${name}`)
  return row.load(config)
}

/** The measured libraries' versions, from the lockfile's installs. */
export function libraryVersions(): Record<string, string> {
  const require = createRequire(import.meta.url)
  const out: Record<string, string> = {}
  for (const p of ['htmlparser2', 'parse5', 'sanitize-html', 'isomorphic-dompurify']) {
    try {
      out[p] = (require(`${p}/package.json`) as { version: string }).version
    } catch {
      out[p] = 'unknown'
    }
  }
  return out
}
