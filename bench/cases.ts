// The configs and the gated speed and memory cases (docs/BENCHMARKING.md,
// "Speed" and "Memory"), built from a public API module, so that
// bench/diff.ts can run the same cases on two checkouts. Contract code: the
// API comes from src/index.ts (or another checkout's), nothing else.

import type * as Api from '../src/index.ts'
import { CONTEXT_CASES, CORPUS, CSS_BENCH_PROPERTIES, CSS_CORPUS, inStyleAttribute, SIZE_SWEEP, type HtmlCase } from './corpus.ts'

export type PublicApi = Pick<typeof Api, 'Sanitizer' | 'sanitize' | 'sanitizeUnsafe'>
type Config = Api.SanitizerConfig

/**
 * The "extensions" config: rich text with `$setAttributes`, a `tokens` rule
 * and a URL policy. A function, so every caller gets a fresh dictionary, as
 * a caller writing it inline would.
 */
export function extensionsConfig(): Config {
  return {
    elements: [
      'p',
      'b',
      'i',
      'em',
      'strong',
      'ul',
      'ol',
      'li',
      'br',
      'img',
      'div',
      'span',
      'table',
      'tr',
      'td',
      'tbody',
      { name: 'a', attributes: ['href', 'title'], $setAttributes: { rel: 'noopener nofollow' } },
    ],
    attributes: ['src', { name: 'class', $value: { type: 'tokens', allow: ['lead', 'lang-*'] } }],
    $urls: { schemes: { https: true, mailto: true } },
    comments: false,
    dataAttributes: false,
  }
}

/** The "style" config: `<p style>` under a style rule. */
export function styleConfig(): Config {
  return { elements: [{ name: 'p', attributes: [{ name: 'style', $value: { type: 'style', properties: CSS_BENCH_PROPERTIES } }] }] }
}

/**
 * A target: one way of calling the API. A `style` target runs on the CSS
 * corpus, each value inside `<p style>` (built once, before measuring).
 */
export interface Target {
  name: string
  input: 'html' | 'style'
  fn: (html: string) => string
}

/** `f()`, computed on first use: a constructor that throws (a stub) fails the cases using it, not the module that builds them. */
export function lazy<T>(f: () => T): () => T {
  let v: T | undefined
  return () => (v ??= f())
}

/** The gated targets of the speed gate (and, those through `sanitize()`, of the memory gates). */
export function targets(api: PublicApi): Record<'default' | 'extensions' | 'dictionary' | 'style' | 'unsafe', Target> {
  const extensions = lazy(() => ({ sanitizer: new api.Sanitizer(extensionsConfig()) }))
  const style = lazy(() => ({ sanitizer: new api.Sanitizer(styleConfig()) }))
  return {
    default: { name: 'sanitize default', input: 'html', fn: (s) => api.sanitize(s) },
    extensions: { name: 'sanitize extensions', input: 'html', fn: (s) => api.sanitize(s, extensions()) },
    // Validated and compiled on every call, as SPEC says a dictionary is.
    dictionary: { name: 'sanitize dictionary', input: 'html', fn: (s) => api.sanitize(s, { sanitizer: extensionsConfig() }) },
    style: { name: 'sanitize style', input: 'style', fn: (s) => api.sanitize(s, style()) },
    unsafe: { name: 'sanitizeUnsafe', input: 'html', fn: (s) => api.sanitizeUnsafe(s) },
  }
}

export interface Case {
  /** `<target> / <input>`: the key in the reference files. */
  key: string
  input: string
  fn: (input: string) => string
}

/** The HTML corpus the gates run on: synthetic, size sweep, real documents. */
export const htmlCorpus = (documents: HtmlCase[]): HtmlCase[] => [...CORPUS, ...SIZE_SWEEP, ...documents]

/** The CSS corpus, each value inside `<p style>`. */
export const styleCorpus = (): HtmlCase[] => CSS_CORPUS.map((c) => ({ name: c.name, html: inStyleAttribute(c.css) }))

/** The speed gate's cases. */
export function speedCases(api: PublicApi, documents: HtmlCase[]): Case[] {
  const t = targets(api)
  const out: Case[] = []
  for (const target of [t.default, t.extensions, t.dictionary, t.unsafe])
    for (const c of htmlCorpus(documents)) out.push({ key: `${target.name} / ${c.name}`, input: c.html, fn: target.fn })
  for (const c of styleCorpus()) out.push({ key: `${t.style.name} / ${c.name}`, input: c.html, fn: t.style.fn })
  for (const c of CONTEXT_CASES) {
    const options = { context: c.context }
    out.push({ key: `sanitize default, ${c.context} context / ${c.name}`, input: c.html, fn: (s) => api.sanitize(s, options) })
  }
  return out
}
