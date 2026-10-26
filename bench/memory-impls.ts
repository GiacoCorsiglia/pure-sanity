// Implementations measured by `pnpm bench:memory`. Each is loaded lazily, so
// a measurement process imports only the library it measures (its import
// cost and retained state never pollute another's numbers).

export type ImplKind = 'tokenize' | 'parse' | 'sanitize' | 'css-tokenize' | 'css-parse' | 'css-filter'

/** CSS implementations take style attribute values (CSS_CORPUS), not HTML. */
export const isCss = (kind: ImplKind) => kind.startsWith('css-')

export interface Impl {
  name: string
  ours: boolean
  kind: ImplKind
  /**
   * Imports the implementation and returns the function to measure, or null
   * when it is not implemented yet. `from` overrides the module (the footprint
   * measurement passes a built bundle instead of the TypeScript source).
   */
  load(from?: string): Promise<((s: string) => unknown) | null>
}

const SRC_INDEX = new URL('../src/index.ts', import.meta.url).href
const SRC_PARSER = new URL('../src/implementation/parser-entry.ts', import.meta.url).href
const SRC_TOKENIZER = new URL('../src/implementation/tokenizer/index.ts', import.meta.url).href
// The CSS module is internal (not exported from src/index.ts yet).
const SRC_CSS = new URL('../src/implementation/css/index.ts', import.meta.url).href

// Ours is "ready" once a call no longer throws NotImplementedError, so
// parseFragment and sanitize join every measurement as they land.
async function ours(from: string, exportName: string): Promise<((s: string) => unknown) | null> {
  const mod = (await import(from)) as Record<string, unknown>
  const fn = mod[exportName]
  if (typeof fn !== 'function') return null
  try {
    fn('')
  } catch (e) {
    if (e instanceof Error && e.name === 'NotImplementedError') return null
    throw e
  }
  return fn as (s: string) => unknown
}

export const IMPLS: Impl[] = [
  {
    name: 'ours: tokenize',
    ours: true,
    kind: 'tokenize',
    async load(from = SRC_TOKENIZER) {
      const { Tokenizer } = (await import(from)) as typeof import('../src/implementation/tokenizer/index.ts')
      const tok = new Tokenizer()
      return (s) => {
        tok.reset(s)
        let n = 0
        while (tok.next() !== 0) n++
        return n
      }
    },
  },
  { name: 'ours: parseFragment', ours: true, kind: 'parse', load: (from = SRC_PARSER) => ours(from, 'parseFragment') },
  {
    // The public API: sanitize() (the safe default, compiled once).
    name: 'ours: sanitize',
    ours: true,
    kind: 'sanitize',
    async load(from = SRC_INDEX) {
      const { sanitize } = (await import(from)) as typeof import('../src/index.ts')
      return (html) => sanitize(html)
    },
  },
  {
    name: 'ours: css tokenize',
    ours: true,
    kind: 'css-tokenize',
    async load(from = SRC_CSS) {
      const { CssTokenizer } = (await import(from)) as typeof import('../src/implementation/css/index.ts')
      const tok = new CssTokenizer()
      return (s) => {
        tok.reset(s)
        let n = 0
        while (tok.next() !== 0) n++
        return n
      }
    },
  },
  {
    name: 'ours: css filter',
    ours: true,
    kind: 'css-filter',
    async load(from = SRC_CSS) {
      const { CssFilter, CompiledCssPolicy } = (await import(from)) as typeof import('../src/implementation/css/index.ts')
      const { CSS_BENCH_PROPERTIES } = await import('./corpus.ts')
      const filter = new CssFilter()
      const policy = new CompiledCssPolicy({ properties: CSS_BENCH_PROPERTIES })
      return (s) => filter.filter(s, policy)
    },
  },
  {
    // sanitize-html's CSS parser, through sanitize-html's own dependency.
    name: 'postcss parse + stringify',
    ours: false,
    kind: 'css-parse',
    async load() {
      const { createRequire } = await import('node:module')
      const postcss = createRequire(createRequire(import.meta.url).resolve('sanitize-html'))('postcss') as { parse(s: string): { toString(): string } }
      return (s) => {
        try {
          return postcss.parse(s).toString()
        } catch {
          return '' // rejects some invalid CSS a browser recovers from
        }
      }
    },
  },
  {
    name: 'htmlparser2 tokenize',
    ours: false,
    kind: 'tokenize',
    async load() {
      const { Parser } = await import('htmlparser2')
      return (s) => new Parser({}).end(s)
    },
  },
  {
    name: 'parse5 parseFragment',
    ours: false,
    kind: 'parse',
    async load() {
      const parse5 = await import('parse5')
      return (s) => parse5.parseFragment(s)
    },
  },
  {
    name: 'sanitize-html',
    ours: false,
    kind: 'sanitize',
    async load() {
      const { default: sanitizeHtml } = await import('sanitize-html')
      return (s) => sanitizeHtml(s)
    },
  },
  {
    name: 'isomorphic-dompurify',
    ours: false,
    kind: 'sanitize',
    async load() {
      const { default: DOMPurify } = await import('isomorphic-dompurify')
      return (s) => DOMPurify.sanitize(s)
    },
  },
]

// Known leak, to check that the leak measurement detects one: each call
// keeps a 3-field object (header + 3 fields = 6 tagged words) alive.
const tagged = (process.config.variables as Record<string, unknown>).v8_enable_pointer_compression ? 4 : 8
export const LEAK_CONTROL_BYTES_PER_CALL = 6 * tagged
let leaked: { next: unknown; a: number; b: number } | null = null
export const LEAK_CONTROL: Impl = {
  name: `control: retains ${LEAK_CONTROL_BYTES_PER_CALL} B/call`,
  ours: false,
  kind: 'tokenize',
  async load() {
    return (s) => (leaked = { next: leaked, a: s.length, b: 0 })
  },
}

export function implByName(name: string): Impl {
  const impl = [...IMPLS, LEAK_CONTROL].find((i) => i.name === name)
  if (!impl) throw new Error(`unknown implementation: ${name}`)
  return impl
}
