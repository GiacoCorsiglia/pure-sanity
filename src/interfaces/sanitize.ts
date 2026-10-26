// pure-sanity: the public interface, part 2: sanitize(), sanitizeUnsafe()
// and their options.
//
// NORMATIVE: part of the public interface declared by ./public.ts; see the
// notes there. Declarations only.

import type { Sanitizer, SanitizerConfig } from './sanitizer.ts'

// ---- Options ----

/**
 * Options for `sanitize()` and `sanitizeUnsafe()`, like the browser's
 * `SetHTMLOptions` (docs/SPEC.md, "`sanitize` and `sanitizeUnsafe`").
 * `null` or `undefined` means the defaults; another non-object throws a
 * `TypeError`. Unknown keys are ignored (TypeScript still flags them in
 * object literals).
 */
export interface SanitizeOptions {
  /**
   * The configuration to apply, like `SetHTMLOptions.sanitizer`:
   *
   * - absent: `sanitize()` uses the built-in safe default config;
   *   `sanitizeUnsafe()` removes nothing (parse and serialize only).
   * - `'default'`: the built-in safe default config, in both functions.
   * - a `Sanitizer`: its configuration, compiled once per `Sanitizer` and
   *   function (until a modifier changes it).
   * - another copy of this library's `Sanitizer` (recognized by the
   *   registered symbol `Symbol.for('pure-sanity.Sanitizer')`), or the
   *   browser's native `Sanitizer` (recognized by the platform's own
   *   `Sanitizer.prototype.get`, captured at module load): what its `get()`
   *   returns, used like `new Sanitizer(other.get())` (permissive defaults),
   *   compiled on every call. For another copy, a `get()` that throws gives
   *   a `TypeError`; an object the native `get()` rejects (its brand check
   *   fails) is not a native `Sanitizer` and is read as a dictionary.
   * - any other object, as WebIDL converts a dictionary (a plain object,
   *   class instance, array or function; its known members are read, the
   *   rest ignored), or `null` for `{}`: a `SanitizerConfig`, validated and
   *   compiled on every call, with the spec's defaults for the function
   *   (restrictive for `sanitize()`, permissive for `sanitizeUnsafe()`).
   *   To reuse a config, build a `Sanitizer` from it, but note that the
   *   constructor fills in the permissive defaults: set `comments` (and,
   *   with a global `attributes` list, `dataAttributes`) explicitly to keep
   *   what `sanitize()` would do with the dictionary.
   *
   * `sanitize()` then applies "remove unsafe" to (a copy of) it. Another
   * string, any other primitive, or an invalid dictionary throws a
   * `TypeError`.
   */
  sanitizer?: Sanitizer | SanitizerConfig | 'default' | undefined
  /**
   * The element the output will be inserted into (HTML namespace): the
   * input is parsed as its children, and the output is guaranteed to parse
   * back to the checked tree there (docs/SPEC.md, "Context"). Default
   * `'body'`; every element not listed (`div`, `p`, `li`, custom elements,
   * …) parses exactly like `body`, so use `'body'` for it. `'td'`, `'th'`
   * and `'caption'` also parse exactly like `body`; they're listed so you
   * can name the element you have. `'select'`: `<input>` and `<select>`
   * start tags are ignored. SVG and MathML containers aren't supported
   * contexts: the round-trip guarantee doesn't cover output inserted there.
   *
   * `'html'`: the output is `<head>…</head><body>…</body>` when the
   * sanitizer keeps both. `'form'`: nested `<form>` start tags are ignored
   * (use it for a destination inside a form). `'textarea'`, `'title'`:
   * everything is text. `'script'`: `sanitize()` returns `''` (`setHTML`
   * does nothing on a script element), `sanitizeUnsafe()` returns the
   * parsed script text (CR and CRLF as LF, U+0000 as U+FFFD). Any other
   * value (exact lowercase strings only) throws a `TypeError`. The
   * guarantee assumes a no-quirks (or limited-quirks) document and
   * insertion as the element's whole content, e.g. with `innerHTML`.
   *
   * @example
   * sanitize('<td>x</td>', { context: 'tr' }) // '<td>x</td>'
   */
  context?: 'body' | 'html' | 'form' | 'table' | 'caption' | 'colgroup' | 'tbody' | 'thead' | 'tfoot'
    | 'tr' | 'td' | 'th' | 'select' | 'template' | 'textarea' | 'title' | 'script' | undefined
}

// ---- Functions ----

/**
 * Sanitizes an HTML fragment, like `element.setHTML(html, options)`
 * (docs/SPEC.md, "`sanitize` and `sanitizeUnsafe`"): parses `html` as the
 * children of `options.context`, applies the configuration (default: the
 * built-in safe default config) and then "remove unsafe", whatever the
 * configuration says, and returns the serialized result. The output never
 * contains scripts, event handlers or `javascript:` URLs in navigating
 * attributes (other attributes, such as `title` or `blockquote` `cite`,
 * may hold `javascript:` text, which nothing runs), and parses back to the
 * checked tree in that context.
 *
 * Returns `''` when the output can't be verified to round-trip, or for
 * hostile input (more than 256 levels deep is cut; more than 16 × the
 * input's length + 1,024 nodes gives `''`). `''` is never an error.
 *
 * @throws {TypeError} The library throws only if `html` is not a string or
 *   `options` is invalid (an invalid config dictionary included); never for
 *   content. Exceptions thrown by user code while `options` is read
 *   (getters, proxies, iterators) propagate unchanged.
 *
 * @example
 * sanitize('<p onclick="x()">Hi<script>y()</script></p>') // '<p>Hi</p>'
 * sanitize(html, { sanitizer: new Sanitizer({ elements: ['p', 'b'] }) })
 */
export declare function sanitize(html: string, options?: SanitizeOptions): string

/**
 * Like `element.setHTMLUnsafe(html, options)` (docs/SPEC.md, "`sanitize`
 * and `sanitizeUnsafe`"): parses `html` as the children of
 * `options.context`, applies the configuration as written (a dictionary
 * gets the spec's permissive defaults: `{}` removes nothing) and returns
 * the serialized result. Without a `sanitizer`, it only parses and
 * re-serializes. The output can execute when rendered, scripts included:
 * use it only with a configuration that is safe for where the output goes.
 * Failures as for `sanitize()`.
 *
 * @throws {TypeError} As for `sanitize()`: only if `html` is not a string or
 *   `options` is invalid.
 *
 * @example
 * sanitizeUnsafe('<p>a<p>b') // '<p>a</p><p>b</p>'
 */
export declare function sanitizeUnsafe(html: string, options?: SanitizeOptions): string

