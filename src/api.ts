// pure-sanity: the public interface.
//
// NORMATIVE. This file, together with docs/SPEC.md, is the specification of
// the package's public interface: every exported name, signature, entry
// shape and doc comment below is part of the contract. It is hand-written
// and is the source of truth for the implementation's public types:
//
// - The implementation imports its public types from here (src/sanitizer.ts,
//   src/sanitize/extensions.ts, …) and declares none of its own.
// - src/index.ts checks at compile time that the exported class and
//   functions match these declarations exactly (`pnpm typecheck` fails on
//   any difference), and test/api-types.test.ts checks the checks.
// - The published dist/index.d.ts is generated from this file alone
//   (tsdown.config.ts), doc comments included.
//
// It is the one thing a rewrite must not change (docs/ARCHITECTURE.md,
// "Rewriting"). Change it only on purpose, together with docs/SPEC.md.
//
// Declarations only: this module has no runtime code. Import it with
// `import type`. The package exports exactly five names: `Sanitizer`,
// `sanitize`, `sanitizeUnsafe` and the types `SanitizerConfig` and
// `SanitizeOptions`. The other types are declared here for the
// implementation and appear in dist/index.d.ts unexported (users reach them
// as `SanitizerConfig['$urls']` and so on); the export marked internal at
// the end keeps them out of the package's exports. (The build strips every
// declaration whose doc comment holds the internal tag, so write that tag
// nowhere else in this file; test/api-types.test.ts checks.)

// ---- Lists ----

/**
 * A list in a config or modifier argument: an array, as in TypeScript's DOM
 * types, or a readonly array (so `as const` lists work). At runtime any
 * iterable object is accepted, as WebIDL converts a sequence.
 */
type List<T> = readonly T[]

/**
 * A config type with every list a mutable array, as `get()` returns it (a
 * fresh copy, as WebIDL converts a returned sequence).
 */
type WithArrays<T> = T extends string | number | boolean | null | undefined ? T
  : T extends readonly (infer U)[] ? WithArrays<U>[]
  : { -readonly [K in keyof T]: WithArrays<T[K]> }

// ---- Entries ----

/**
 * An element name: a string (in the HTML namespace), or a name and a
 * namespace. `namespace` defaults to the HTML namespace; `null` means no
 * namespace.
 *
 * As in the WHATWG `SanitizerConfig`. Unknown members are ignored.
 *
 * @example
 * 'p'
 * { name: 'circle', namespace: 'http://www.w3.org/2000/svg' }
 */
type SanitizerElement = string | SanitizerElementNamespace

/** An element named by name and namespace (TypeScript's DOM type of the same name). */
interface SanitizerElementNamespace {
  name: string
  /** Default: the HTML namespace. `null`: no namespace. */
  namespace?: string | null
}

/**
 * An attribute entry: a string (no namespace), or a name and a namespace,
 * optionally with a `$value` rule. Used by `SanitizerConfig.attributes`,
 * `removeAttributes`, an element entry's lists, `Sanitizer.allowAttribute()`
 * and `removeAttribute()`, as TypeScript's DOM type of the same name is.
 * `$value` only means something on an allowed entry; on a removed one it is
 * ignored.
 *
 * As in the WHATWG `SanitizerConfig`. Unknown members are ignored.
 *
 * @example
 * 'href'
 * { name: 'href', namespace: 'http://www.w3.org/1999/xlink' }
 * { name: 'class', $value: { type: 'tokens', allow: ['btn', 'btn-*'] } }
 */
type SanitizerAttribute = string | SanitizerAttributeNamespace

/** An attribute named by name and namespace (TypeScript's DOM type of the same name), plus `$value`. */
interface SanitizerAttributeNamespace {
  name: string
  /** Default: no namespace (`null`). */
  namespace?: string | null
  /**
   * Extension: how to read and filter the value (docs/SPEC.md,
   * "`$value`: attribute value rules"). The attribute must first be
   * allowed by the config; the rule can only remove it or narrow its
   * value. One entry per attribute, so at most one rule per attribute.
   */
  $value?: ValueRule
}

/**
 * A processing instruction, by target: a string, or `{ target }`.
 *
 * Accepted and validated as in the WHATWG `SanitizerConfig`, but processing
 * instructions are never output (docs/SPEC.md, "Deviations from the specs"
 * §2).
 */
type SanitizerPI = string | { target: string }

/**
 * An element entry for `SanitizerConfig.elements` and
 * `Sanitizer.allowElement()`: the WHATWG entry (a name, or a name, a
 * namespace and per-element attribute lists) plus `$setAttributes`.
 *
 * @example
 * 'p'
 * { name: 'a', attributes: ['href'], $setAttributes: { rel: 'noopener' } }
 */
type SanitizerElementWithAttributes = string | SanitizerElementNamespaceWithAttributes

/** An element entry with its own attribute lists (TypeScript's DOM type of the same name), plus `$setAttributes`. */
interface SanitizerElementNamespaceWithAttributes extends SanitizerElementNamespace {
  /**
   * Attributes allowed on this element, in addition to the global ones.
   * Entries may carry a `$value` rule for this element only.
   */
  attributes?: List<SanitizerAttribute>
  /** Attributes removed from this element. */
  removeAttributes?: List<SanitizerAttribute>
  /**
   * Extension: attributes to set on every kept element of this name,
   * after filtering (docs/SPEC.md, "`$setAttributes`: attributes to set").
   * They are set whether or not they are allowed; a parsed attribute of the
   * same name is replaced, never merged with; and they come after the
   * element's other attributes, in the order given: with
   * `{ rel: 'noopener' }`, `<a rel="nofollow" href="/y">` becomes
   * `<a href="/y" rel="noopener">`.
   *
   * A plain object (a `Map`, array or class instance throws a
   * `TypeError`). Names must match `[a-z_:][a-z0-9_:.-]*` (ASCII
   * case-insensitive); they are lowercased, then adjusted for SVG and
   * MathML as the parser adjusts them (`viewbox` → `viewBox`). A name
   * given twice, or a value that is not a string, throws a `TypeError`.
   *
   * The values are trusted: `$value` and `$urls` don't apply to them.
   * `sanitize()` silently skips the entries "remove unsafe" would remove
   * (a name starting with `on`, a value whose URL scheme is
   * `javascript`, an `attributeName` value naming an `href`);
   * `sanitizeUnsafe()` sets them all.
   *
   * @example
   * { name: 'a', attributes: ['href'], $setAttributes: { rel: 'noopener', target: '_blank' } }
   */
  $setAttributes?: Record<string, string>
}

// ---- Extension types ----

/**
 * A string matched against a whole value: exact, or a glob in which every
 * unescaped `*` matches any run of characters, possibly empty. `\*` matches
 * a literal `*` and `\\` a literal `\`; a `\` before anything else, or at
 * the end, throws a `TypeError` (so a pattern's meaning is never ambiguous).
 * A pattern whose only `*`s are escaped is exact. Case-sensitive; there is
 * no RegExp, so configs stay data and matching stays linear (docs/SPEC.md,
 * "Extensions", Patterns).
 *
 * @example
 * 'btn'      // exactly "btn"
 * 'lang-*'   // "lang-", "lang-en", …
 * 'a\\*b'    // (JS source) exactly "a*b"
 * 'a\\**'    // (JS source) "a*", "a*b", …
 * 'C:\\\\*'  // (JS source) "C:\", "C:\x", …
 */
type Pattern = string

/**
 * Allowed hosts, each `host`, or `*.host` (any subdomain of the host, not
 * the host itself), optionally followed by `:port`. Any iterable object of
 * strings (a string itself throws a `TypeError`).
 *
 * Entries are canonicalized with the WHATWG URL parser (`'WWW.Example.COM'`
 * → `'www.example.com'`, `'bücher.de'` → `'xn--bcher-kva.de'`); IPv6 hosts
 * are bracketed (`'[::1]:8080'`). An entry without a port matches only URLs
 * whose port is empty after parsing (none written, or the scheme's default);
 * an entry with a port matches URLs whose port, written or the scheme's
 * default, is that port (`'example.com:443'` matches
 * `https://example.com/`). An entry with a scheme, path, query, fragment,
 * credentials, a `*` other than a leading `*.`, or a bad port throws a
 * `TypeError` (docs/SPEC.md, "`$urls`: a URL policy", Host lists).
 *
 * @example
 * ['example.com', '*.example.com', 'localhost:8080']
 */
type HostList = List<string>

/**
 * A URL policy: which URL values to keep (docs/SPEC.md, "`$urls`: a URL
 * policy"). Used as `SanitizerConfig.$urls`, as a `url` value rule and as a
 * `style` rule's `urls`. Members left unset take their defaults. A failing
 * attribute is removed.
 *
 * A single-URL attribute value is first whitespace-normalized as the URL
 * parser reads it (ends trimmed, tabs and newlines removed, spaces and form
 * feeds percent-encoded), checked in that form and written out in it:
 * `href="https://a.example/my file.pdf"` → `"https://a.example/my%20file.pdf"`.
 *
 * @example
 * { schemes: { https: true, mailto: true } }
 * { schemes: { https: ['example.com', '*.example.com'] } }
 * { schemes: { https: ['cdn.example'] }, schemeRelative: ['cdn.example'] }
 */
interface UrlPolicy {
  /**
   * Absolute URLs (with a scheme). An allowlist: a plain object mapping each
   * allowed scheme, without the colon, to `true` (any URL with that scheme)
   * or a host list (only URLs that parse and have a host matching an entry;
   * unparsable and host-less ones are removed). `false` is the same as
   * leaving the key out, so `{ https: true, http: allowInsecure }` works,
   * but `{ javascript: false }` is not "everything but javascript": it
   * allows no absolute URLs (to allow everything but `javascript`, leave
   * `schemes` unset).
   *
   * Default (unset): any scheme but `javascript`. `{}`: no absolute URLs.
   *
   * Keys are ASCII-lowercased; a key that is not a scheme (`'https:'`, empty)
   * or equals another after lowercasing throws a `TypeError`, as does a value
   * other than a boolean or a host list. `get()` leaves out `false` keys. A host list on a
   * scheme whose URLs have no host (`mailto`, `tel`, `sms`, `data`,
   * `javascript`, `about`, `blob`) throws a `TypeError`.
   *
   * `javascript` is allowed only as an explicit key, and only
   * `sanitizeUnsafe()` honors it; `sanitize()` ignores it.
   */
  schemes?: Record<string, boolean | HostList>
  /**
   * Scheme-less relative URLs (`'/a'`, `'a'`, `'#x'`, `'?q'`), not
   * host-checked: they resolve against the page's own URL. (If the config
   * allows `<base href>`, the output can change that URL, and relative
   * URLs can then point anywhere.) Default `true`.
   */
  relative?: boolean
  /**
   * Scheme-relative URLs, also called protocol-relative (`'//host/…'`, also
   * `\\host`, `/\host`):
   * `true` any host, `false` none, or a host list matched against the URL
   * resolved against `https://base.invalid/`. `schemes` doesn't apply to them: their
   * scheme is the page's, which could be `https:`, `http:`, `file:` or an
   * app's own, so only the host can be checked. Default `false`, so a host
   * list in `schemes` can't be bypassed with `//other.host/`.
   */
  schemeRelative?: boolean | HostList
}

/**
 * A `style` value rule's policy: which CSS declarations to keep
 * (docs/SPEC.md, "`$value`: attribute value rules", `style` rule). The value
 * is parsed as a list of declarations; the output is the kept declarations
 * re-serialized canonically, never the source text. If none is kept, the
 * attribute is removed.
 *
 * @example
 * { properties: ['color', 'font-weight'] }
 * { properties: { color: ['red', 'blue'], 'text-align': ['*'] }, important: false }
 */
interface StylePolicy {
  /**
   * Allowed properties: a list of names, or a plain object mapping each name
   * to the patterns its value must match (its canonical re-serialized value;
   * `[]` allows no value). Names must be lowercase standard property names
   * or custom properties (`--x`); anything else throws a `TypeError`.
   * Required.
   */
  properties: List<string> | Record<string, List<Pattern>>
  /**
   * URL policy for `url()`, `image-set()`, … in values. Default: `$urls`;
   * with neither, the policy `{}` (any scheme but `javascript`, relative
   * URLs, no scheme-relative ones).
   */
  urls?: UrlPolicy
  /** Keep `!important` on kept declarations. Default `true`. */
  important?: boolean
}

/**
 * An attribute value rule, a union tagged by `type` (docs/SPEC.md,
 * "`$value`: attribute value rules"). A missing or unknown `type` throws a
 * `TypeError`; members of other types are ignored.
 *
 * @example
 * { type: 'exact', allow: ['ltr', 'rtl'] }
 * { type: 'tokens', allow: ['btn', 'btn-*'] }
 * { type: 'url', schemes: { https: true } }
 * { type: 'style', properties: ['color'] }
 */
type ValueRule =
  /** Keep the attribute only if its whole value matches one of `allow`. */
  | { type: 'exact'; allow: List<Pattern> }
  /**
   * A space-separated token list (`class`, `rel`, …): keep the tokens
   * matching one of `allow`, joined by single spaces; remove the attribute
   * if none is left.
   */
  | { type: 'tokens'; allow: List<Pattern> }
  /**
   * The value is one URL under this policy (whitespace-normalized as under
   * `$urls`; on the list attributes, each URL), which replaces `$urls` for this
   * attribute (unset members take their defaults, not `$urls`'s). Valid on
   * any attribute, e.g. a custom `data-src` (in a global `attributes` list,
   * a `data-*` entry needs `dataAttributes: false`, which `new Sanitizer()`
   * otherwise defaults to `true`).
   */
  | ({ type: 'url' } & UrlPolicy)
  /**
   * Only on `style` (else a `TypeError`): filter the value as CSS
   * declarations.
   */
  | ({ type: 'style' } & StylePolicy)

// ---- Config and options ----

/**
 * The WHATWG `SanitizerConfig`, spec keys unchanged, plus extensions under
 * `$` keys, which the spec can never define (docs/SPEC.md, "API" and
 * "Extensions"). The same object can be passed to a browser's `setHTML`,
 * which ignores the `$` keys.
 *
 * Converted as WebIDL converts a dictionary: lists take any iterable object
 * (a string throws), and unknown keys are ignored at every level, `$` keys
 * included (TypeScript still flags them in object literals). Invalid values
 * of known keys, and configs the spec deems invalid (e.g. an element both
 * allowed and removed), throw a `TypeError` from `new Sanitizer()`, or from
 * `sanitize()` / `sanitizeUnsafe()` when passed as their `sanitizer`.
 *
 * Elements and attributes each use either an allow list (`elements`,
 * `attributes`) or a remove list (`removeElements`, `removeAttributes`), as
 * in the spec; the two choices are independent (`elements` with
 * `removeAttributes` is valid).
 *
 * @example
 * const config: SanitizerConfig = {
 *   elements: ['p', 'b', { name: 'a', attributes: ['href'] }],
 *   $urls: { schemes: { https: true, mailto: true } },
 * }
 */
export interface SanitizerConfig {
  // ---- WHATWG SanitizerConfig ----
  /** Elements to keep; all others are removed with their content (unless replaced with their children). */
  elements?: List<SanitizerElementWithAttributes>
  /** Elements to remove with their content; all others are kept. */
  removeElements?: List<SanitizerElement>
  /** Elements to replace with their children (the element goes, its content stays). */
  replaceWithChildrenElements?: List<SanitizerElement>
  /** Attributes to keep on every element (in addition to per-element ones); all others are removed. */
  attributes?: List<SanitizerAttribute>
  /** Attributes to remove from every element; all others are kept. */
  removeAttributes?: List<SanitizerAttribute>
  /**
   * Keep comments. Unset: the spec's defaults, `false` for a dictionary
   * passed to `sanitize()`, `true` (permissive) for `new Sanitizer(config)`
   * and for a dictionary passed to `sanitizeUnsafe()`. (`new Sanitizer()`
   * without a config is the built-in safe default, which removes them.)
   */
  comments?: boolean
  /**
   * Keep custom data attributes (`data-*`) the `attributes` list doesn't
   * name. Only with a global `attributes` list (else a `TypeError`, as in
   * the spec). Unset: defaults as for `comments`.
   */
  dataAttributes?: boolean
  /** Accepted and validated; processing instructions are still never output. */
  processingInstructions?: List<SanitizerPI>
  /** Accepted and validated; processing instructions are never output anyway. */
  removeProcessingInstructions?: List<SanitizerPI>
  /**
   * Keep `javascript:` URLs in navigating attributes. Honored by
   * `sanitizeUnsafe()` only, as in the spec: `sanitize()` always removes them.
   * Unset: defaults as for `comments`.
   */
  javascriptURLs?: boolean

  // ---- Extensions ----
  /**
   * Attributes whose names start with `on` that are not event handlers and
   * may be kept (docs/SPEC.md, "`$safeOnAttributes`: on* names that are not
   * event handlers"). Absent: `sanitizeUnsafe()` follows the attribute
   * lists, as the spec does. Present: every null-namespace attribute whose
   * name starts with `on` and that the list doesn't name is removed, listed
   * or not, in both methods. `sanitize()` always behaves as if it were
   * present (`[]` when absent; "remove unsafe" sets that without a global
   * `attributes` list, where nothing unlisted is kept anyway), so it keeps
   * an `on*` attribute (other than `one`) only when it is both allowed by
   * the attribute lists and named here.
   *
   * Entries are ASCII-lowercased. An entry that isn't an attribute name
   * starting with `on`, or that names an event handler some engine is known
   * to have (including any `onwebkit*` or `onmoz*` name), is a `TypeError`. The built-in
   * handler list can go stale: an entry that a future browser treats as a
   * handler is kept, so name only attributes you know are not handlers.
   *
   * @example
   * { attributes: ['onboarding'], $safeOnAttributes: ['onboarding'] }
   */
  $safeOnAttributes?: List<string>
  /**
   * The default URL policy for every URL-valued attribute (`href`, `src`,
   * `action`, `formaction`, `cite`, `poster`, `xlink:href`, `srcset`
   * candidates, …) on any element, and for URLs in `style` values
   * (docs/SPEC.md, "`$urls`: a URL policy", which lists the attributes).
   * A `url` value rule replaces it for its attribute. Unset: only the spec's
   * rule (`javascript:` URLs removed).
   *
   * @example
   * $urls: { schemes: { https: true, mailto: true }, schemeRelative: false }
   */
  $urls?: UrlPolicy
}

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

// ---- The Sanitizer class ----

/**
 * A sanitizer configuration and the spec's methods to read and modify it,
 * like the browser's `Sanitizer` (docs/SPEC.md, "`Sanitizer`"). Pass it to
 * `sanitize()` / `sanitizeUnsafe()` as the `sanitizer` option; its compiled
 * tables are kept until a modifier changes it. A `Sanitizer` is mutable.
 *
 * Each method runs the spec's algorithm of the same name and returns what
 * it returns: modifiers return `true` if the configuration changed. Their
 * arguments take the config's entry shapes, `$` members included, are
 * validated the same way (a `TypeError` if invalid) and are copied. A
 * modifier that takes an entry replaces the existing entry of that name
 * wholesale, its `$` data included; removing an entry removes its data
 * (docs/SPEC.md, "Extensions and the modifiers"). Every `Sanitizer`
 * carries the non-enumerable registered symbol
 * `Symbol.for('pure-sanity.Sanitizer')`, so another copy of this library
 * recognizes it.
 *
 * @example
 * const s = new Sanitizer({ elements: ['p', 'a'], attributes: ['href'] })
 * s.allowElement('b')        // true
 * sanitize('<p onclick="x()">Hi <b>there</b></p>', { sanitizer: s }) // '<p>Hi <b>there</b></p>'
 */
export declare class Sanitizer {
  #private
  /**
   * Builds a configuration with "set a configuration" and the spec's
   * *permissive* defaults: `{}` allows everything (comments, data
   * attributes, `javascript:` URLs), as `new Sanitizer({})` does in the
   * browser. No argument, `undefined` or `'default'`: the built-in safe
   * default config.
   * `null` is `{}`, as WebIDL converts it. Any object is read as a
   * dictionary (class instances, arrays and functions included: their known
   * members are read, the rest ignored), a `Sanitizer` included, as in the
   * browser: it has no config members, so it reads as `{}`. To copy one,
   * pass `s.get()`. The argument is copied.
   *
   * @throws {TypeError} If the config is invalid (extension values
   *   included), or a string other than `'default'` or another primitive.
   *   Exceptions thrown by user code while
   *   the argument is read (getters, proxies) propagate unchanged.
   */
  constructor(config?: SanitizerConfig | 'default')
  /**
   * The configuration: canonical, lists sorted as the spec's `get()` sorts
   * them, `$` data in its validated form (lowercase names and scheme keys,
   * canonical hosts). A fresh deep copy: `new Sanitizer(s.get())` has the
   * same configuration as `s`.
   */
  get(): WithArrays<SanitizerConfig>
  /**
   * Allows an element, replacing its existing entry (per-element lists and
   * `$setAttributes` included). In remove-list mode (no `elements` list), an
   * entry with per-element attribute lists or `$setAttributes` changes
   * nothing and returns `false`.
   *
   * @throws {TypeError} If the entry is invalid.
   */
  allowElement(element: SanitizerElementWithAttributes): boolean
  /**
   * Removes an element (with its content), and its entry with its data.
   *
   * @throws {TypeError} If the entry is invalid.
   */
  removeElement(element: SanitizerElement): boolean
  /**
   * Replaces an element with its children.
   *
   * @throws {TypeError} If the entry is invalid.
   */
  replaceElementWithChildren(element: SanitizerElement): boolean
  /**
   * Allows an attribute globally. With an `attributes` list, an entry with
   * a different `$value` replaces the existing one (`allowAttribute('href')`
   * drops a rule `href` had). In remove-list mode there is no entry to hold
   * a `$value`: an entry with one changes nothing and returns `false`.
   *
   * @throws {TypeError} If the entry is invalid.
   */
  allowAttribute(attribute: SanitizerAttribute): boolean
  /**
   * Removes an attribute globally, and its entry with its data.
   *
   * @throws {TypeError} If the entry is invalid.
   */
  removeAttribute(attribute: SanitizerAttribute): boolean
  /**
   * Allows a processing instruction target (no effect on output:
   * processing instructions are never output).
   *
   * @throws {TypeError} If the entry is invalid.
   */
  allowProcessingInstruction(pi: SanitizerPI): boolean
  /**
   * Removes a processing instruction target.
   *
   * @throws {TypeError} If the entry is invalid.
   */
  removeProcessingInstruction(pi: SanitizerPI): boolean
  /** Sets `comments`. */
  setComments(allow: boolean): boolean
  /** Sets `dataAttributes`. */
  setDataAttributes(allow: boolean): boolean
  /**
   * Sets `javascriptURLs`, which only `sanitizeUnsafe()` honors
   * (`sanitize()` always removes `javascript:` URLs).
   */
  setJavascriptURLs(allow: boolean): boolean
  /**
   * The spec's "remove unsafe", in place, extended to the `$` data: removes
   * the unsafe elements, the event handler attributes and every other
   * listed attribute whose name starts with `on` and that
   * `$safeOnAttributes` doesn't name (with their entries' data), sets
   * `javascriptURLs` to `false`, sets `$safeOnAttributes` to `[]` if it is
   * absent and there is no global `attributes` list, deletes the
   * `javascript` key from every
   * `schemes` map, and deletes the `$setAttributes` entries `sanitize()`
   * would skip. Afterwards `sanitizeUnsafe()` with this `Sanitizer` gives
   * what `sanitize()` gives (except in the `script` context).
   */
  removeUnsafe(): boolean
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

// ---- Types for the implementation ----

/**
 * @internal For the implementation only: the published dist/index.d.ts
 * strips this export (tsdown.config.ts, `stripInternal`), so the package
 * exports only the five names above.
 */
export type {
  HostList, List, Pattern, SanitizerAttribute, SanitizerAttributeNamespace, SanitizerElementWithAttributes, SanitizerElementNamespace, SanitizerElementNamespaceWithAttributes, SanitizerElement, SanitizerPI, StylePolicy,
  UrlPolicy, ValueRule, WithArrays,
}
