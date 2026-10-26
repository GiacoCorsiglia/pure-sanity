# pure-sanity: specification

pure-sanity is a zero-dependency TypeScript library for sanitizing HTML in
environments that don't have the DOM available. It implements the browser's
[HTML Sanitizer
API](https://developer.mozilla.org/en-US/docs/Web/API/HTML_Sanitizer_API) as
faithfully as possible, with one fundamental difference: it takes and
returns **strings** instead of DOM nodes, so it works on servers (Node.js,
Deno, Bun), in workers, and in browsers that don't ship the API yet. On top
of the spec it adds a few restriction features the browser API lacks (URL
policies, attribute value rules, CSS filtering), all under `$`-prefixed
config keys the spec can never collide with.

```ts
import { Sanitizer, sanitize, sanitizeUnsafe } from 'pure-sanity'

// The built-in safe default config:
sanitize(input)         // like element.setHTML(input)

// No sanitizing at all, just parse and re-serialize:
sanitizeUnsafe(input)   // like element.setHTMLUnsafe(input)

// A custom config:
const sanitizer = new Sanitizer({
  elements: ['p', 'b', { name: 'a', attributes: ['href'] }],
  $urls: { schemes: { https: true, mailto: true } },
})
sanitize(input, { sanitizer })        // like element.setHTML(input, { sanitizer })
sanitizeUnsafe(input, { sanitizer })  // like element.setHTMLUnsafe(input, { sanitizer })

// Where the output will go (see "Context"):
sanitize(input, { context: 'tr' })
```

This document is **normative**: together with the specs it references, it
determines everything the library does, so that the library could be
reimplemented from it alone and behave the same. Performance and
implementation details are out of scope (see `docs/ARCHITECTURE.md`), and
so is how conformance is checked (`docs/TESTING.md`). The
section "Ecosystem compatibility" is informative.

Contents: [The specs](#the-specs) · [API](#api) · [Context](#context) ·
[Extensions](#extensions) · [Deviations from the specs](#deviations-from-the-specs)
· [Platform](#platform) · [Ecosystem compatibility](#ecosystem-compatibility-informative) ·
[Appendix: event handler attributes](#appendix-event-handler-attributes)

## The specs

| Spec | Revision followed | Used for |
|---|---|---|
| [WHATWG HTML](https://html.spec.whatwg.org/): HTML Sanitizer API ("HTML sanitization"; `Sanitizer`, `SanitizerConfig`, `setHTML`, `setHTMLUnsafe`) | whatwg/html `de953a7` (the sanitizer text is unchanged on `main` as of 2026-10) | Everything about configs: conversion, canonicalization, validity, the `Sanitizer` methods and the `configure` algorithm the constructor runs, "get a sanitizer config from options", "filter and set HTML", "remove unsafe", the built-in safe default configuration |
| WHATWG HTML: parsing HTML documents | same | Tokenizer, tree construction, the HTML fragment parsing algorithm |
| WHATWG HTML: serializing HTML fragments | same | The output string |
| [WHATWG URL](https://url.spec.whatwg.org/) | not pinned: whatever the runtime's built-in `URL` implements | Every URL check (`javascript:` detection, `$urls`) |
| [WebIDL](https://webidl.spec.whatwg.org/) | living standard (only its long-stable conversions) | Converting arguments: dictionaries, sequences, enums |
| [CSS Syntax 3](https://drafts.csswg.org/css-syntax-3/) | w3c/csswg-drafts `7b4c69e` (Editor's Draft) | Parsing `style` values for the `style` value rule |
| [CSSOM 1](https://drafts.csswg.org/cssom-1/) | w3c/csswg-drafts `5823c7a` | The basis for re-serializing filtered `style` values |

Where this document is silent, the spec governs. Conformance is checked
against the most recent [WPT](https://github.com/web-platform-tests/wpt)
(`sanitizer-api`, the HTML parser's tree-construction tests and
`css/css-syntax`), pinned in `test/suites.json` (see `docs/TESTING.md`). Where the spec text
and WPT disagree, the deviation is listed below.

## API

The package has one entry point, ES modules only, no default export. It
exports exactly five names: the class `Sanitizer`, the functions
`sanitize` (like `setHTML`) and `sanitizeUnsafe` (like `setHTMLUnsafe`),
and the types `SanitizerConfig` and `SanitizeOptions`.

**The public interface is [`src/interfaces/public.ts`](../src/interfaces/public.ts)**
with the two files it re-exports ([`sanitizer.ts`](../src/interfaces/sanitizer.ts):
the `Sanitizer` class and the config types; [`sanitize.ts`](../src/interfaces/sanitize.ts):
the functions and their options), hand-written declaration files that are
part of this specification: every exported signature, every entry shape
(element, attribute and processing instruction entries, with
`$setAttributes` and `$value`), every nested type (`UrlPolicy`,
`ValueRule`, `StylePolicy`, `Pattern`, host lists) and their doc
comments. A rewrite must not change them; change them only on purpose,
together with this document. The implementation takes its public types
from them and is checked against them at compile time (`pnpm
typecheck`), and the published `dist/index.d.ts` is generated from them
alone. Where they and this document disagree, that is a bug in one of
them.

In short:

- `new Sanitizer(config?: SanitizerConfig | 'default')`, with `get()` and
  the spec's eleven modifiers (`allowElement`, `removeElement`,
  `replaceElementWithChildren`, `allowAttribute`, `removeAttribute`,
  `allowProcessingInstruction`, `removeProcessingInstruction`,
  `setComments`, `setDataAttributes`, `setJavascriptURLs`, `removeUnsafe`),
  each returning a `boolean`. Modifier arguments take the config's entry
  shapes.
- `sanitize(html: string, options?: SanitizeOptions): string` and
  `sanitizeUnsafe(html: string, options?: SanitizeOptions): string`.
- `SanitizeOptions`: `sanitizer?: Sanitizer | SanitizerConfig | 'default'`
  and `context?`, one of the 17 strings in "Context" (both also accept an
  explicit `undefined`, meaning absent).
- `SanitizerConfig`: the WHATWG `SanitizerConfig`'s keys unchanged
  (`elements`, `removeElements`, `replaceWithChildrenElements`,
  `attributes`, `removeAttributes`, `comments`, `dataAttributes`,
  `processingInstructions`, `removeProcessingInstructions`,
  `javascriptURLs`), plus the extensions `$urls` and `$safeOnAttributes` at the
  top, `$value` on attribute entries and `$setAttributes` on element
  entries (see "Extensions").
- **Types match TypeScript's DOM types (`lib.dom.d.ts`), except that
  lists widen to `readonly T[]`** (so `as const` lists work); `get()`
  returns mutable arrays, as there. The runtime accepts more than the
  types say, as WebIDL does: any iterable object as a list.
- **Arguments convert as WebIDL converts them.** Where WebIDL accepts a
  `Sanitizer` (the `sanitizer` option), this library's `Sanitizer` and
  the browser's native one are both accepted (see "Recognizing a
  sanitizer"). Where it does not (the constructor, whose argument is
  `(SanitizerConfig or SanitizerPresets)`), a `Sanitizer` is an object
  like any other and is read as a dictionary, as the browser reads it.

### `Sanitizer`

The browser's `Sanitizer` class. Every method runs the spec's algorithm of
the same name and returns what it returns, with these additions:

- **Arguments** are converted as WebIDL converts the spec's types:
  `null` as a config is `{}`; list members accept any iterable object (a
  string is not one: `TypeError`); dictionaries accept any object (plain
  objects, class instances, arrays, functions), at the top level too, and
  read only the members they know, wherever they live (own or inherited). **Unknown keys are ignored at every level**,
  `$`-prefixed ones included. The `$` extensions follow the same rules
  (see "Extensions" for their few stricter points). This is deliberate
  (decided 2026-10-26: WebIDL's behavior, and what `setHTML` does with the
  same config), and it means a misspelled key is silently ignored:
  `$url` for `$urls` sets no URL policy, `element` for `elements` leaves
  every element allowed. TypeScript catches these in object literals.
- **The constructor** runs "set a configuration" with the spec's
  *permissive* defaults, then validates. Anything invalid, including
  invalid extension values, throws `TypeError`. No argument, `undefined`
  (as WebIDL treats an omitted optional argument), or `'default'` gives the
  built-in safe default configuration. Any other
  string, or another primitive (number, boolean, symbol, bigint), throws
  `TypeError` (WebIDL enum conversion: exact match). Any object is read
  as a dictionary, as WebIDL's `(SanitizerConfig or SanitizerPresets)`
  reads it. That includes a `Sanitizer` (ours, another copy's, the
  browser's), which has no config members and so reads as `{}`, allowing
  everything, exactly as `new Sanitizer(s)` does in the browser. Pass
  `s.get()` to copy one.
- **The constructor copies its argument**: changing the object afterwards
  changes nothing. `get()` returns a fresh deep copy of the canonical
  configuration, lists sorted as the spec's `get()` sorts them, with the
  `$` data in its validated form (lowercased names and schemes, canonical
  hosts). `new Sanitizer(s.get())` has the same configuration as `s`.
- **Modifier arguments** take the same entry shapes as the config,
  extensions included. Each argument is converted as WebIDL converts it
  and its extension data is validated (`TypeError`); the constructor's
  whole-config validity checks (an element both allowed and removed, say)
  do not run, because modifiers keep the configuration valid with the
  spec's own fix-ups instead. Extension data belongs to its entry; see
  "Extensions and the modifiers".
- **`removeUnsafe()`** is the spec's algorithm, extended to the extension
  data (see "Extensions and the modifiers").
- A `Sanitizer` is mutable, like the browser's.
- **Sending a policy elsewhere.** `s.get()` is the portable form of a
  policy: plain data that survives JSON and `structuredClone`, so send it
  to a worker or another process and rebuild it with `new Sanitizer(…)`.
  The instance itself is not portable: its state is private and its
  methods live on the prototype, so a clone or `JSON.stringify` of it
  reads as an empty dictionary.

### `sanitize` and `sanitizeUnsafe`

`sanitize(html, options)` is `setHTML(html, options)` and
`sanitizeUnsafe(html, options)` is `setHTMLUnsafe(html, options)`. The
input is parsed with the HTML fragment parsing algorithm, using an element
named `options.context` in the HTML namespace as the context element, and
the result is that element's children, serialized as described under
"Output" below. Both functions run the spec's ["get a sanitizer config
from options"](https://html.spec.whatwg.org/#get-a-sanitizer-config-from-options)
with *safe* = true and false respectively, then the steps of ["filter and
set HTML"](https://html.spec.whatwg.org/#set-and-filter-html). The
result is as if the input were parsed with no sanitizer and the parsed
children then filtered: filtering never changes how the input parses
(WPT's `sanitizer-in-adoption-agency` and Noah's Ark tests: a removed
attribute still counts where the parser compares elements). Whether an
implementation filters during tree construction or afterwards is not
specified:

| `options.sanitizer` | `sanitize` | `sanitizeUnsafe` |
|---|---|---|
| absent | the built-in safe default config, then "remove unsafe" | no sanitizer filtering: parse and serialize only (the serializer rules in §1 and §2 and the limits in §3 still apply) |
| `'default'` | same as absent | the built-in safe default config (without "remove unsafe", which it already satisfies) |
| a dictionary `c` | `c` with the spec's *restrictive* defaults, then "remove unsafe" | `c` with the spec's *permissive* defaults |
| a `Sanitizer` `s` | `s`'s configuration, then "remove unsafe" applied to a copy (`s` never changes) | `s`'s configuration as is |

Because a `Sanitizer` fills in defaults permissively when it's built, the
two ways of passing a config differ where the config leaves a default
open, exactly as in the browser: `sanitize(h, { sanitizer: new
Sanitizer({ elements: ['p'], attributes: ['title'] }) })` keeps comments
and `data-*` attributes; `sanitize(h, { sanitizer: { elements: ['p'],
attributes: ['title'] } })` removes them. (Without a global `attributes`
list, `data-*` attributes are kept either way: only comments differ.) So
replacing a dictionary with a `Sanitizer` built from it, to reuse it,
changes what it keeps unless the config sets `comments`, and with a global
`attributes` list `dataAttributes`, explicitly. `dataAttributes` can only
be set with a global `attributes` list; without one it is invalid. A dictionary is validated on every call, with that call's defaults:
`{ attributes: ['data-x'] }` is valid for `sanitize` and throws `TypeError`
from every `sanitizeUnsafe` call (the permissive default `dataAttributes:
true` conflicts with a listed `data-*` attribute).

"Remove unsafe" here is the extended version (see "Extensions and the
modifiers"), so `sanitize` always applies the extensions' safety rules too.

**Errors.** The library's own rejections are `TypeError`s, and
`sanitize` and `sanitizeUnsafe` reject only:

- `html` that is not a string;
- `options` that is not an object, `null` or `undefined`;
- a `sanitizer` that is a primitive other than `null` (meaning `{}`) and
  `'default'`: another string, a number, boolean, symbol or bigint;
- a `sanitizer` carrying the other-copy marker whose `get()` throws (see
  below);
- a dictionary `sanitizer` that is invalid for the call (see above);
- a `context` outside the list (exact lowercase strings).

Unknown keys in `options` are ignored. Converting the arguments can run
user code (getters, proxies and iterators in `options` or the config, a
native `Sanitizer`'s `get()`); whatever it throws propagates unchanged, as
in WebIDL, except from another copy's `get()`, which is wrapped in a
`TypeError` (see below). The order in which members are read, and how
often, is not specified and differs from WebIDL's (which reads each member
once, in lexicographic order); a config whose getters have side effects
gets no guarantee. All arguments are converted, and the config validated,
before anything else: with the `script` context, `sanitize` still rejects
an invalid `sanitizer` before returning `''`. Error messages are not part
of the contract.

**Recognizing a sanitizer.** The `sanitizer` option is recognized in this
order. The constructor's argument skips steps 1 to 3: as in the browser,
it is `'default'` or a dictionary, and a `Sanitizer` passed there is read
as a dictionary (it has no config members, so it reads as `{}`, and its
`get()` is not called).

1. **This library's `Sanitizer`**, by a private-field brand check (not
   `instanceof`: subclasses pass; an `Object.create(Sanitizer.prototype)`
   lookalike fails it and goes on to step 2).
2. **Another copy of this library's `Sanitizer`** (two package versions
   side by side fail each other's brand check): every `Sanitizer` carries
   the registered symbol `Symbol.for('pure-sanity.Sanitizer')`
   (non-enumerable, on the prototype). An object *carries* it when `key in
   object` is true for that symbol (own or inherited, any value). Its
   configuration is what calling its `get` member with the object as
   `this` returns, converted directly as a configuration dictionary (step
   5's conversion, never recognized again as a sanitizer) with the
   permissive defaults, as `new Sanitizer(other.get())` would build it;
   `sanitize` then applies "remove unsafe". If `get` is not callable or
   throws, `TypeError`.
3. **The browser's native `Sanitizer`**, detected exactly, with no duck
   typing: `globalThis.Sanitizer.prototype.get` is captured once when the
   module loads (if it is a function and not this library's own), and
   called on the object; the platform's own brand check throws for
   anything but a real native `Sanitizer` (then: not native, go on to step
   4). On success its result is converted as in step 2. This assumes the
   captured `get` is the platform's own: a polyfill installed as
   `globalThis.Sanitizer` before this module loads is trusted the same
   way, so its brand check decides. A prototype-chain test is not used: it
   would reject genuine instances from other realms.
4. **The string `'default'`** (a string never reaches step 3).
5. **A dictionary**: any other object (class instances, arrays and
   functions included, as WebIDL converts a dictionary), or `null` for
   `{}`.

To copy a `Sanitizer`, use `new Sanitizer(s.get())`. A browser that builds a native `Sanitizer` from a config with
`$` keys drops them, so a native instance never carries extension data,
and nothing can recover it.

**Output.** The result is the HTML fragment serialization of the
sanitized children, with the additions in "Deviations from the specs" §1
and §2, and it is **verified**: parsing the result in the same context
yields exactly the tree that was serialized (see "The round-trip check").
When that cannot be achieved, or the input is hostile (§3), the result is
`''`. `''` is never an error; nothing is thrown for content.

## Context

In the browser, the element you call `setHTML` on decides how the input is
parsed: the spec runs the HTML fragment parsing algorithm with that element
as the *context element*. A `<td>x</td>` set into a `<tr>` stays a cell;
set into a `<div>`, the parser drops the stray `<td>` tags and only `x`
remains. A `<b>` set into a `<textarea>` is just text.

pure-sanity returns a string, so you say where the string will go:
`options.context` names the element the output will be inserted into. It
is the fragment parsing context, both for sanitizing and for the round-trip
check, so the guarantee "this string parses to the tree we checked" holds
only when the output is inserted into an element of that kind.

**The parsing environment.** Both parses run the HTML fragment parsing
algorithm with a synthetic context element: an HTML element with the
`context` name and no attributes, no parent (so no `form` ancestor), in
a document in **no-quirks mode**, with **scripting enabled** (see §2) and
declarative shadow roots not allowed. The guarantee covers output that
is inserted with fragment parsing (`innerHTML`, `insertAdjacentHTML`,
`setHTMLUnsafe` without `shadowrootmode` templates kept; see below) into
an element of that kind in a document in no-quirks or limited-quirks
mode (the two parse alike). It does not cover:

- **Quirks-mode documents.** The one difference in parsing: a `<table>`
  start tag doesn't close an open `<p>` (`<p>a<table>` nests the table in
  the paragraph). Quirks-mode destinations are not supported.
- **A `form` ancestor.** The fragment algorithm sets the form element
  pointer from the nearest `form` ancestor, so nested `<form>` start tags
  are ignored there. For a body-like destination inside a form, use
  `context: 'form'`, which parses exactly the same. A table destination
  inside a form can't be represented; output for it is checked without
  the form pointer.
- **Splicing into a larger HTML string**, such as a server-rendered
  template. That is a different parse: the surrounding markup decides the
  insertion mode, open elements and formatting elements. The output is
  meant to be the complete content of its element.

**Declarative shadow roots.** `<template shadowrootmode>` is parsed as an
ordinary `template`, as `innerHTML` parses it, both when sanitizing and
in the round-trip check. A config that keeps the `shadowrootmode`
attribute (no built-in config does) produces output that
`setHTMLUnsafe` and `parseHTMLUnsafe`, which allow declarative shadow
roots, would turn into a shadow root instead: the guarantee doesn't cover
that insertion. This flag is independent of the sanitizer config and of
scripting.

The list holds the contexts whose fragment parsing differs from `body`'s
(insertion mode, tokenizer state, form element pointer, or a rule specific
to the context element) and that output can sensibly go into, plus `td`,
`th` and `caption` for convenience: they parse exactly like `body`, but
it's easier to name the element you have. Every other HTML element
except the deliberately absent ones below (`div`, `p`, `li`, `section`,
custom elements, …) also parses exactly like `body`: use `'body'`, the
default.

| `context` | Parses like |
|---|---|
| `body` (default) | "in body": ordinary flow content |
| `td`, `th`, `caption` | exactly like `body` (the spec's "reset the insertion mode" gives "in body" when the context is a cell, and "in caption" differs only while a `<caption>` is open, which as the context it never is) |
| `html` | "before head": content parses into `<head>` and `<body>`; the output is `<head>…</head><body>…</body>` when the sanitizer keeps both (the safe default does not keep `head`) |
| `form` | `body`, but the form element pointer is set, so nested `<form>` start tags are ignored |
| `table` | "in table" |
| `tbody`, `thead`, `tfoot` | "in table body" |
| `tr` | "in row" |
| `colgroup` | "in column group" |
| `select` | `body`, except that `<input>` and `<select>` start tags are ignored (the spec's rules for a `select` context element; there is no "in select" mode since customizable `<select>`) |
| `template` | "in template" |
| `textarea`, `title` | RCDATA: everything is text; markup comes out escaped |
| `script` | script data. `sanitize` returns `''` (`setHTML` does nothing on a `<script>`); `sanitizeUnsafe` returns the parsed script text, as `setHTMLUnsafe` would insert it: the input after [input preprocessing](https://html.spec.whatwg.org/multipage/parsing.html#preprocessing-the-input-stream) (CR and CRLF become LF, U+0000 becomes U+FFFD), with `</script>` and `<!--` kept verbatim |

Deliberately absent: `style`, `xmp`, `iframe`, `noembed`, `noframes`,
`plaintext`, `noscript` (raw text that isn't HTML), and `head`, `frameset`.
Foreign (SVG, MathML) contexts are not supported: output inserted into an
SVG or MathML element (with `innerHTML`, say) is parsed in a context we
never checked, so the round-trip guarantee doesn't cover it.

## Extensions

Extensions are config keys starting with `$`. WebIDL identifiers can't
contain `$`, so the spec can never define one: extensions never collide
with spec keys, and a config with `$` keys can be passed to a browser's
`setHTML`, which ignores them. Ignoring them means not enforcing them: a
browser given such a config keeps what the `$` keys would have removed
(URLs outside `$urls`, values outside `$value`, `on*` attributes
`$safeOnAttributes` would have removed). All extensions only **restrict** what the
spec config would keep, except `$setAttributes`, which adds content the
config's author wrote.

Shared rules:

- **Patterns.** Wherever an extension takes a `Pattern`, it is a string
  matched against the whole value: either exact, or a glob in which every
  unescaped `*` matches any run of characters, possibly empty
  (`'lang-*'`). `\*` matches a literal `*` and `\\` a literal `\` (in JS
  source, `'a\\*b'` matches `a*b`); a `\` followed by anything else, or a
  trailing `\`, is invalid (`TypeError` when the config is validated). A
  pattern whose only `*`s are escaped is an exact string. Matching is
  case-sensitive and works on UTF-16 code units (a `*` can match half of
  a surrogate pair). It takes time linear in the value's length for a
  given pattern (at most proportional to pattern length × value length);
  there is no RegExp. Host lists and scheme
  keys are not patterns and have no escapes.
- **Types.** Lists take any iterable object. Name → value maps
  (`$setAttributes`, `schemes`, the object form of `properties`) take
  plain objects only: an object whose prototype is `Object.prototype` of
  any realm, or `null` (an object made with `Object.create(null)`); a
  `Map`, array, class instance or any other prototype throws `TypeError`.
  Of a map, only its own enumerable string-keyed properties are read, in
  the object's own key order (which sets the `$setAttributes` order);
  non-enumerable properties are ignored, and an own enumerable symbol key
  throws `TypeError`. List items and `$setAttributes` values must be
  strings and flags booleans (no coercion: `relative: 'false'` throws).
  Dictionaries (`$urls`, `$value` and the policies in it) follow WebIDL: a
  member that is `undefined` is absent, and `null` in place of a
  dictionary is an empty one (`$urls: null` is `$urls: {}`). Elsewhere
  `null` is a wrong type: it throws `TypeError` where a list, map, flag or
  string is expected. A missing required member (`type`, a rule's
  `allow`, a style rule's `properties`) throws `TypeError`.
- **URLs.** Wherever a URL is checked, its scheme is found as the WHATWG
  URL parser would find it: leading and trailing C0 controls and spaces
  stripped, ASCII tabs and newlines removed, then `ALPHA *(ALPHA / DIGIT
  / "+" / "-" / ".") ":"`, ASCII-lowercased. A value with no scheme is
  *scheme-relative* (the URL Standard's term; also called protocol-relative)
  if it starts with two slashes, either `/` or `\`
  (`//h`, `\\h`, `/\h`), and otherwise *relative*.

### `$urls`: a URL policy

```ts
$urls?: UrlPolicy

interface UrlPolicy {
  // scheme -> true (any URL with it), a host list, or false (= absent): { https: ['example.com'], mailto: true }
  schemes?: Record<string, boolean | string[]>
  relative?: boolean                   // '/a', 'a', '#x', '?q'. Default true
  schemeRelative?: boolean | string[] // '//host/…': any host, none, or a host list. Default false
}
```

The default policy for every URL-valued attribute and for URLs inside
`style` values. A value is allowed when:

1. **Absolute** (it has a scheme). If `schemes` is unset, any scheme
   except `javascript`. Otherwise the scheme must be a key of `schemes`:
   with `true`, any URL with that scheme passes; with a host list, the
   value must parse with the WHATWG URL parser and have a host matching an
   entry (below); values that don't parse or have no host are rejected.
   `schemes: {}` allows no absolute URLs.
2. **Relative.** It needs `relative` (default true). Relative values
   aren't host-checked: they resolve against the page's own URL. If the
   config allows `<base href>`, the output can change that URL, and every
   relative URL can then point anywhere; the default config doesn't allow
   `<base>`.
3. **Scheme-relative.** `schemeRelative: false` (the default) allows
   none; `true` any; a host list, those whose host, after parsing against
   the base `https://base.invalid/` (so https's host parsing and default
   port apply), matches an entry.
   `schemes` doesn't apply to them, nor its host lists: a scheme-relative
   URL takes the page's scheme, which could be `https:`, `http:`, `file:`
   (`//host/share` is a Windows network share there) or an app's own
   scheme, so only its host can be checked. The default is `false` so that
   a host list in `schemes` can't be bypassed with `//other.host/`.

`schemes` is a name → value map (plain object). Keys are scheme names
without the colon, ASCII-lowercased; a key that isn't a scheme
(`'https:'`, empty, other characters) throws `TypeError`, as do two keys
that are equal after lowercasing. Values are `true`, a host list (any
iterable object of strings, not a string), or `false`, which is the same
as leaving the key out (`get()` drops it); anything else throws
`TypeError`. `schemes` is an allowlist: `{ javascript: false }` allows no
absolute URLs at all, not "everything but `javascript`" (for that, leave
`schemes` unset). A host list on a scheme whose URLs have no host
throws `TypeError` rather than never matching: `mailto`, `tel`, `sms`,
`data`, `javascript`, `about` and `blob`. (`mailto` is reserved:
matching the recipient's domain may be added later.) Other schemes,
custom ones included (`foo://host/`), take host lists.

The `javascript` scheme is only allowed as an explicit key
(`javascript: true`), and only `sanitizeUnsafe` honors it: `sanitize`
ignores the key (as it ignores `javascriptURLs`).

**Host lists.**

- An entry is a host, or `*.` and a host (any subdomain of that host,
  not the host itself), optionally followed by `:port`. Entries are
  canonicalized with the URL parser: `'WWW.Example.COM'` →
  `'www.example.com'`, `'bücher.de'` → `'xn--bcher-kva.de'`, `'0x7f.1'`
  → `'127.0.0.1'`, `':08080'` → `':8080'`. IPv6 hosts are bracketed
  (`'[::1]:8080'`). An entry with a scheme, path, query, fragment,
  credentials, a `*` anywhere but a leading `*.`, or a port that is
  empty, not ASCII digits, or above 65535, throws `TypeError`.
- An entry **without a port** matches only URLs whose port is empty
  after parsing (none written, or the scheme's default): `example.com`
  matches `https://example.com:443/` but not `https://example.com:8080/`.
- An entry **with a port** matches URLs whose port is that port, written
  or as the scheme's default. An entry keeps a default port the URL
  parser would drop: `'example.com:443'` matches `https://example.com/`
  and `http://example.com:443/`, but not `http://example.com/`.
- **Comparison.** A candidate URL is parsed with the runtime's `URL`; its
  `hostname` must equal the canonical entry host exactly (for `*.` entries,
  be longer and end with `.` and it), with no further normalization; an
  empty `hostname` never matches. Entries are always
  canonicalized as a special (http-like) host, so they are lowercase ASCII.
  For the special schemes (`http`, `https`, `ws`, `wss`, `ftp`) the URL
  parser canonicalizes the candidate the same way. For other schemes it
  leaves an opaque host as written (percent-encoding non-ASCII, keeping
  case), so `foo://WWW.Example.COM/` doesn't match `'www.example.com'`
  and an IDN only matches if the URL spells it in Punycode: a host list on
  a custom scheme matches lowercase ASCII hosts only, and fails closed
  otherwise. `file` URLs canonicalize `localhost` to the empty host, which
  no entry matches. The results depend on the runtime's `URL`, so they can
  differ across runtimes where their URL parsers differ.

`get()` returns the policy canonicalized: lowercase scheme keys (in the
order given) and canonical host entries (in the order given).

**Where `$urls` applies.** By attribute name, on any element:

- **One URL:** `href`, `xlink:href`, `src`, `action`, `formaction`, `cite`,
  `poster`, `background`, `longdesc`, `data`, `codebase`, `manifest`,
  `dynsrc`, `lowsrc`, `classid`, `icon`.
- **A list of URLs:** `srcset` and `imagesrcset` (URLs extracted as HTML's
  "parse a srcset attribute" does); `ping`, `archive` and `itemtype`
  (separated by ASCII whitespace). If **any** URL in the list fails, the
  whole attribute is removed. Every other attribute, including any with a
  `url` rule, is checked as one URL (docs/OPEN-QUESTIONS.md, 1).
- **CSS:** `style`, and the SVG presentation attributes that take `url()`:
  `fill`, `stroke`, `clip-path`, `mask`, `filter`, `marker-start`,
  `marker-mid`, `marker-end`, `cursor`. These go through the CSS filter
  (see `$value` `style`) with every property allowed and the URL policy
  applied to every URL. A presentation attribute containing `(` is
  re-serialized; one containing `;`, `{` or `}` is removed.
- With `$urls` set (or any `url` rule in the config, wherever it is),
  SVG animations of `href` lose their `attributeName` attribute (the
  element stays) even when `javascriptURLs` would allow them. This
  applies to SVG `animate`, `animateTransform` and `set`; an
  `attributeName` names an `href` when its value is exactly `href`, or
  `href` after a prefix and a `:` with no other `:` (`xlink:href`,
  `zlink:href`, `:href`), compared case-sensitively and without trimming
  whitespace (SVG attribute names are case-sensitive; Chromium animates
  none of the other spellings). `$setAttributes` values are exempt (they
  are trusted; see `$setAttributes` and "Order of the value checks").

**Whitespace in one URL.** Before a single-URL value (the "One URL"
attributes above, and every attribute with a `url` rule other than the
lists) is checked, its whitespace is normalized as the WHATWG URL parser
treats it, and the attribute is then **written out normalized**:

1. leading and trailing C0 controls and U+0020 SPACE are stripped;
2. every U+0009 TAB, U+000A LF and U+000D CR is removed;
3. every remaining U+0020 becomes `%20`, and every U+000C FF `%0C`.

Existing `%` sequences are left alone (no double encoding). The policy is
checked against the normalized value: `href="https://a.example/my
file.pdf"` is kept as `href="https://a.example/my%20file.pdf"`, and
`"https://ok.example/x javascript:alert(1)"` becomes one URL,
`"https://ok.example/x%20javascript:alert(1)"`. A space in a host still
fails a host list (it doesn't parse). Rationale: browsers resolve the
value exactly this way, so link targets don't change (for hierarchical
URLs, `URL.href` is identical; for opaque ones such as `mailto:`, the
consumer percent-decodes), while nothing is left for a page script to
split the value on and find a URL the policy never checked. Lists are
split first and their items (which hold no whitespace) are checked as
they are; CSS `url()` values are not normalized. Without a URL policy,
values are kept as they are, as the spec does.

A failing attribute is removed. `$urls` still applies to an attribute
whose `$value` rule is `exact` or `tokens`; a `url` rule replaces it, and
a `style` rule's `urls` replaces it inside that style value. Without
`$urls`, only the spec's `javascript:` rule applies.

### `$value`: attribute value rules

```ts
attributes: [{ name: 'class', $value: { type: 'tokens', allow: ['btn', 'btn-*'] } }]
```

Goes on an attribute entry, global or per element. An attribute has one
entry, so it has at most one rule; as in the spec, an attribute can't be
listed both globally and on an element (`TypeError`). A rule on an
element's entry applies to that element only. The attribute must first be
allowed by the spec config; the rule can then only remove it or narrow its
value. A `type` that is missing or unknown throws `TypeError`; members of
other types are ignored.

| `type` | Members | Effect |
|---|---|---|
| `exact` | `allow: Pattern[]` | Keep the attribute only if its whole value matches a pattern. Patterns match the decoded value (after character references), so `'a&b'` matches `title="a&amp;b"` |
| `tokens` | `allow: Pattern[]` | Split the decoded value on ASCII whitespace; keep the tokens matching a pattern, in their original order and with duplicates (a token rule only filters), joined by single spaces; remove the attribute if none remain |
| `url` | the `UrlPolicy` members (`schemes`, `relative`, `schemeRelative`) | The value is one URL under this policy, whitespace-normalized as under `$urls` (on `srcset`, `imagesrcset`, `ping`, `archive` and `itemtype`, every URL in the list, in that attribute's syntax), which replaces `$urls` for this attribute (unset members take their defaults, not `$urls`'s). Valid on any attribute (e.g. a custom `data-src`; listing a `data-*` attribute in a global `attributes` list needs `dataAttributes: false`, which `new Sanitizer` otherwise defaults to `true`) |
| `style` | `properties`, `urls?`, `important?` | Only on `style` (else `TypeError`): filter the value as CSS declarations, below |

**Order of the value checks.** An allowed attribute's value goes
through these stages, each taking the previous stage's output; a stage
that fails removes the attribute:

1. The spec's checks ("remove unsafe" in `sanitize`, the `javascript:`
   rule unless `javascriptURLs`, the SVG animation rule) on the parsed
   value.
2. The attribute's `$value` rule, if any. On `style` and the CSS
   attributes listed under `$urls`, a `url` rule is applied as CSS: the
   value goes through the CSS filter with every property allowed and the
   rule's policy applied to every URL in it, as `$urls` would be; it is
   never checked as one URL.
3. `$urls`, unless the rule is a `url` rule (which replaced it) or a
   `style` rule (whose `urls` replaced it inside the value). It checks the
   rule's output: with `tokens` allowing `https://*` on `ping`,
   `ping="javascript:x https://ok"` keeps `ping="https://ok"`.
4. The checks of stage 1 again, on the value stage 3 emits. A rule that
   only narrows can still create a value the spec removes: with `tokens`
   allowing `javascript:*` on `href`, `href="safe javascript:alert(1)"`
   becomes `javascript:alert(1)`, so the attribute is removed; an
   `attributeName` a rule narrows to `href` is removed too.

`$setAttributes` values are not part of this pipeline (below).

**`style` rule.**

```ts
interface StylePolicy {
  properties: string[] | Record<string, Pattern[]>
  urls?: UrlPolicy      // for url(), image-set(), …: default $urls; with neither, the policy {}
  important?: boolean   // keep `!important`. Default true
}
```

The value is parsed as a list of declarations (CSS Syntax 3, "parse a
list of declarations"). Each declaration is kept only if:

1. Its name (escape-decoded; ASCII-lowercased unless it is a custom
   property) is listed in `properties`. Names in `properties` must be
   lowercase standard property names or custom properties (`--x`);
   anything else, including `--` alone, throws `TypeError`.
2. If `properties` is a map, its canonical value (§4, "Canonical
   value") matches one of the property's patterns (`[]` allows no value).
3. It passes the CSS filter in "Deviations from the specs" §4.
4. Every URL in it passes the URL policy.

Without `urls` and without `$urls`, URLs in the value are checked against
the policy `{}`: its defaults, so any scheme except `javascript`,
relative URLs allowed, scheme-relative ones not.

`important: false` drops `!important` from kept declarations. The default
is `true` because an allowed `style` attribute without a `style` rule keeps
`!important` (as the spec keeps the whole value): a rule that narrows the
properties shouldn't also change their priority. If no
declaration is kept, the attribute is removed. The output is the kept
declarations re-serialized canonically (§4), never the source text.

### `$setAttributes`: attributes to set

```ts
elements: [{ name: 'a', attributes: ['href'], $setAttributes: { rel: 'noopener', target: '_blank' } }]
```

Goes on an element entry. On every kept element of that name, after
filtering, sets each attribute:

- **Whether or not it is allowed.** A set attribute doesn't need to be on
  any allowlist; that's the point (`rel` on `a` without letting users
  write `rel`).
- **Replacing, never merging.** A parsed attribute of the same name is
  removed: with `{ rel: 'noopener' }`, `<a rel="nofollow">` becomes
  `<a rel="noopener">`, not `rel="nofollow noopener"`.
- **At the end.** Set attributes come after the element's other kept
  attributes, in the order given: `<a rel="nofollow" href="/y">` becomes
  `<a href="/y" rel="noopener">`.

 Names must match `[a-z_:][a-z0-9_:.-]*`, ASCII case-insensitive, and
are lowercased, then adjusted as the parser would adjust them for SVG and
MathML elements (`viewbox` → `viewBox`, `xlink:title`). A name set twice
throws `TypeError`; values must be strings.

The author wrote these values, so they are trusted: they are not checked
against `$value` or `$urls`. But `sanitize` silently skips the entries
"remove unsafe" would remove (as it silently drops a listed `onclick`):
a name starting with `on` (unless the `on*` rule keeps it: `one`, or a
name in `$safeOnAttributes`), a value whose URL scheme is `javascript` (on
any attribute), or an `attributeName` value naming an `href` (any prefix:
`href`, `xlink:href`, `zlink:href`). `sanitizeUnsafe` sets them all.

### `$safeOnAttributes`: `on*` names that are not event handlers

```ts
$safeOnAttributes?: string[]  // absent by default
```

The `on*` rule. When this key is **present**, every attribute whose local
name starts with `on`, in the null namespace (parsed HTML names are
lowercase), is removed, **listed or not**, unless this list or the
[non-handler list](#appendix-event-handler-attributes) (`one`) names it.
It applies in both attribute modes (with or without a global `attributes`
list). It only removes: a name it holds is kept only if the attribute
lists allow it, so with a global allowlist it must be listed there too:
`{ attributes: ['onboarding'], $safeOnAttributes: ['onboarding'] }`
keeps `onboarding` with `sanitize`. Without one, nothing else is needed.

When it is **absent**, `sanitizeUnsafe` follows the attribute lists
exactly, as `setHTMLUnsafe` does.

`sanitize` always applies the rule: "remove unsafe" removes the listed
`on*` entries the list doesn't name and, without a global `attributes`
list, sets it to `[]` when absent (with one, nothing unlisted gets through
anyway). So `sanitize` keeps an `on*` attribute only if this list (or
the non-handler list, `one`) names it. Why: see "Deviations from the specs" §2.

Entries are strings, ASCII-lowercased. An entry that isn't an attribute
name starting with `on` (names as in `$setAttributes`), or that names an
event handler some engine is known to have, throws `TypeError`: the
[event handler list](#appendix-event-handler-attributes), the other
engines' handlers listed there, and any name starting with `onwebkit` or
`onmoz`. The list is for names such as `onboarding` that are not handlers,
and it can't let a known handler through. It can't protect
against a handler our list doesn't know yet, though: a name listed here
that a later browser treats as an event handler is kept, and runs. List
only names you know are not handlers, and remove them if a browser
starts treating them as one.

### Extensions and the modifiers

- Extension data belongs to its entry: `$value` to an attribute entry,
  `$setAttributes` to an element entry. `$urls` and `$safeOnAttributes` are
  top-level, and only `removeUnsafe()` touches them; there are no modifier
  methods for them. To change one, build a new Sanitizer:
  `new Sanitizer({ ...s.get(), $urls: … })`.
- A modifier that takes an entry replaces the existing entry wholesale,
  data included: `allowAttribute('href')` when `href` has a `$value`
  drops the rule and returns `true`; passing the identical entry returns
  `false`. Entries are identified by name and namespace; two entries for
  the same name are *identical* when their canonical extension data (as
  `get()` returns it) is deeply equal, list order included
  (`allow: ['a', 'b']` and `['b', 'a']` differ). Removing an entry
  removes its data.
- **The spec's fix-ups** never merge or move data between entries; an
  entry they delete loses its data. `allowAttribute(x)` with a global
  `attributes` list deletes `x` from every element's `attributes` and
  `removeAttributes`, with those entries' `$value` rules, and keeps only
  the new global entry's rule. `allowElement(e)` drops from `e`'s
  `attributes` the entries the global `attributes` list already names,
  `$value` included: the global entry's rule then applies.
  `removeAttribute(x)` deletes per-element entries for `x` and their
  rules.
- Under a global remove list there is no entry to hold the data:
  `allowAttribute` with a `$value` in *attribute remove-list mode* (no
  global `attributes` list), and `allowElement` with `$setAttributes` in
  *element remove-list mode* (no `elements` list), change nothing and
  return `false` (as the spec's `allowElement` does for per-element lists
  there). An empty `$setAttributes` (`{}`) counts as absent. The `$value`
  is still validated first (`TypeError` if invalid). On the removing
  modifiers (`removeElement`, `removeAttribute`,
  `replaceElementWithChildren`) only the name and namespace matter: their
  `$` members are ignored, not validated.
- **`get()` output.** Extension members the config omitted stay omitted
  (no defaults are filled in: `{ type: 'url' }` stays `{ type: 'url' }`),
  and empty `$setAttributes` is left out. Pattern lists keep their order
  and duplicates. Scheme keys and host entries are canonicalized as above,
  in the order given. `$safeOnAttributes` appears only when set, lowercased,
  in the order given and with duplicates kept.
- **`removeUnsafe()`** runs the spec's algorithm, then removes every
  remaining null-namespace entry whose name starts with `on` (ASCII
  case-insensitive), except the non-handler names in the appendix and the
  names in `$safeOnAttributes`, from the global and per-element
  `attributes` lists, with its data (as the spec's algorithm removes the
  handlers it knows); in attribute remove-list mode, sets
  `$safeOnAttributes: []` if it is absent; deletes the `javascript` key from
  every `schemes` map (`$urls`, `url` rules, `style` rules' `urls`; a map
  left empty then allows no absolute URLs); and deletes
  the `$setAttributes` entries `sanitize` would skip. It returns `true` if
  anything changed. This is exactly what `sanitize` applies to its copy,
  so after `s.removeUnsafe()`, `sanitizeUnsafe(h, { sanitizer: s })`
  equals `sanitize(h, { sanitizer: s })` for every `h` and every context
  but `script`.

## Deviations from the specs

Everything below is a place where the output differs from what a browser
following the specs would produce with the same config. Most make the
output stricter or are forced by producing a string; a few follow WPT
and browsers where they disagree with the spec text (such as comparing
config entries by name and namespace, §5).

### 1. Because the output is a string

**The round-trip check.** A browser sanitizes a tree it then inserts
directly. We hand back a string that something else parses later, and
HTML parsing is not a pure function of the serialization: some trees
serialize to strings that parse back differently (the basis of "mutation
XSS"). So every output is verified:

1. Sanitize: parse `html` in the context with the sanitizer configuration,
   then serialize under the rules of this document.
2. Parse the output again in the same context with no sanitizer and
   compare it with the tree that was serialized: structurally equal, as
   DOM's [node equality](https://dom.spec.whatwg.org/#concept-node-equals)
   (`isEqualNode`) defines it but also recursing into each `template`'s
   [contents](https://html.spec.whatwg.org/multipage/scripting.html#template-contents),
   which `isEqualNode` skips, except that adjacent serialized text nodes may become
   one, `<template>` `for` attributes are never compared (they are never
   emitted), and the reparsed children of `<selectedcontent>` are ignored
   (the parser fills it in). Equal: return the output.
3. Otherwise, sanitize the *output* again (step 1 with the output as
   input) and repeat. After 4 sanitize passes without a match, or as soon
   as a pass returns its own input unchanged, return `''`.

In practice only trees that no HTML string can produce reach `''` this
way (for example a table part the config moved out of its table), and
ordinary input matches on the first pass.

**Serializer rules.** In addition to the spec's serialization algorithm:

- U+000D (CR) is written `&#13;` in text and attribute values: a raw CR
  parses back as LF.
- An extra LF is written after the start tag of `<pre>`, `<textarea>` and
  `<listing>` when the element's first child is a text node starting with
  LF and that text is emitted (the depth limit doesn't cut it): the parser
  drops the first LF there. When the first child is dropped and the next
  emitted text starts with LF, the round-trip check sees the lost LF and
  sanitizes again.
- Elements whose content is text only keep only their text children:
  the raw-text elements (`style`, `script`, `xmp`, `iframe`, `noembed`,
  `noframes`, `plaintext`, and `noscript`, raw text with scripting on),
  the escaped-text (RCDATA) elements `textarea` and `title`, and a context
  that is one of them. Raw text is written verbatim, so raw text
  containing `</` or `<!--` is dropped (it could end the element early or
  start a script escape), except directly under a raw-text context, where
  no end tag follows it. Escaped text is written with the usual escapes,
  so nothing in it needs dropping.
- A comment that wouldn't tokenize back as one comment (containing `-->`
  or `--!>`, or starting with `>` or `->`) is dropped.
- An element is dropped, with its descendants, unless the parser, seeing
  its start tag as a child of its serialized parent, would create it in
  the same namespace. This rule is only about namespaces (and the
  breakout tags below, which leave foreign content); whether the parser
  would keep the element there for other reasons (insertion modes,
  implied end tags) is left to the round-trip check. (HTML parent, none, or an
  HTML integration point: `svg` → SVG, `math` → MathML, otherwise HTML.
  MathML text integration point: `mglyph` and `malignmark` → MathML,
  otherwise as HTML. `annotation-xml` without the HTML flag: `svg` → SVG.
  Other foreign parents: the HTML breakout tags, and `font` with `color`,
  `face` or `size`, can't be children, except directly under a foreign
  context; everything else takes the parent's namespace.)
- `<plaintext>`: its text, then the output ends.
- `style`, `xmp`, `iframe`, `noembed`, `noframes` and `plaintext` are
  dropped, with their text, when their nearest emitted `select` or
  `template` ancestor is a `select`, or when they have neither and the
  context is `select`. Parsers from before customizable `select`
  (browsers and parse5 7, whose "in select" insertion mode ignores most
  start tags) skip these start tags and parse the raw text as markup:
  `<select><xmp><img onerror=…></xmp></select>` would create the `img`.
  `script` is not affected (that mode parses it as in `head`), nor is
  escaped text (`textarea`, `title`), and a `template` starts a mode of
  its own in both parsers. This is a deviation for older readers: the
  round trip, a modern parse, cannot detect it.

**Not provided** (DOM-only): `Document.parseHTML` and `parseHTMLUnsafe`,
`appendHTML` and the other insertion methods, declarative shadow roots,
the `is` value, Trusted Types integration. The parser has no script
engine: no script runs, `document.write` does nothing, custom elements are
plain elements.

### 2. Because we must assume the worst about the browser reading the output

The output will be parsed by a browser we don't know — possibly older or
newer than the specs we follow, possibly with scripting on.

- **Every `on*` attribute** that `$safeOnAttributes` doesn't name is
  removed by `sanitize`, listed or not (the `on*` rule): "remove unsafe"
  removes every other null-namespace attribute entry whose name starts
  with `on` and, without a global `attributes` list, sets
  `$safeOnAttributes: []`. The spec
  removes only the event handlers it knows, which is complete for the
  browser running `setHTML`, but a browser reading our output later may
  know handlers our list doesn't. The price is false positives: `sanitize`
  keeps `onboarding` only when `$safeOnAttributes` names it. The
  [non-handler list](#appendix-event-handler-attributes) (today only
  `one`, which WPT expects a listed config to keep) is always exempt.
- **Event handler list.** "Remove unsafe" also removes the attributes in
  the [appendix](#appendix-event-handler-attributes) from the remove
  lists' point of view as the spec does (HTML's index of event handler
  content attributes, plus handlers other specs add or Chromium
  recognizes); the `on*` rule above makes the list a floor, not the
  boundary.
- **Navigating URL attributes.** `javascript:` URLs are removed (unless
  `sanitizeUnsafe` with `javascriptURLs: true`) from `a` and `area`
  `href`, `form` `action`, `button` and `input` `formaction`, SVG `a`
  `href` and `xlink:href`, and MathML `href` and `xlink:href`. These are
  the pinned spec's navigating attributes; what differs from the spec is
  only the unparsable case below.
- **Unparsable `javascript:` URLs.** On those same attributes, a value is
  also removed when the URL parser fails on it but it starts with
  `javascript:` as the parser reads it (see "Extensions", URLs), e.g.
  `javascript://exa mple/%0Aalert(1)`. The spec keeps it (WHATWG browsers
  won't navigate to it); lenient consumers might run it.
- **SVG `href` animations.** An `attributeName` naming `href` with any
  prefix (`zlink:href`, not just `xlink:href`) is treated as an `href`
  animation, as WPT expects: a document can bind any prefix to XLink.
- **Scripting is assumed on**: `<noscript>` content parses as raw text, as
  in a browser with JavaScript enabled. Its text is kept only if it
  contains no `<`, `&` or CR, so it means the same with scripting off.
- **Processing instructions are never output**, and `for` is removed from
  every HTML `<template>`. The current HTML spec parses `<?target data?>`
  into processing instruction nodes for *content patching* (2025), which
  can move content out of inert templates into the live page. No browser
  ships it: today's browsers parse a processing instruction as a comment,
  so keeping one would also break the round trip. The
  `processingInstructions` keys are accepted and validated but have no
  effect on output.
- **`<selectedcontent>` is written empty.** The parser fills it with a
  clone of the selected `<option>`, as the spec says; browsers refill it
  themselves, and Chromium doesn't clone for `innerHTML`.
- **`<command>`** (an unknown element in the spec, void in Chromium) is
  written `<command></command>` without children.

### 3. Hostile input protection

- **Depth.** Depth is measured on the emitted tree: the fragment root's
  emitted children are at depth 1, their children at depth 2, and so on;
  text nodes are counted like elements; an element replaced with its
  children is not a level (its children take its depth); a template's
  contents are its children. Any node deeper than 256 is dropped with its
  descendants, so text inside the 256th nested element (depth 257) is
  dropped, and the rest of the output is kept: depth truncates, it never
  rejects the output. Chromium reparents nodes beyond 512 open elements,
  so deeper output would parse differently there; the guarantee holds
  where the output is inserted at most 256 elements deep in the page.
  Parsing itself handles any depth exactly.
- **Node budget.** If a parse would create more than 16 × *n* + 1,024
  nodes, where *n* is the length of the string being parsed in UTF-16 code
  units (JavaScript's `.length`), the whole result is `''`. Every node
  the parser creates counts: elements (including the clones the spec's
  formatting-element steps make and the option clones that fill
  `<selectedcontent>`), text, comments, the doctype, processing
  instructions and template contents; and the fragment scaffolding, which
  is exactly the fragment root, the context element, the `html` element
  the fragment algorithm creates, and the context's template contents
  when the context is `template`. Each re-parse in the round-trip check has its own budget, from
  the length of the string it parses. Certain inputs make the spec's
  parser re-create formatting elements over and over (44 KB → 4 million
  nodes); ordinary documents create far fewer nodes than characters.
  Since parsing work is proportional to the nodes created, the budget also
  bounds processing time (one known super-linear case remains: see
  `bench/complexity-known.json`).

### 4. CSS

The browser Sanitizer API does not process CSS: an allowed `style`
attribute or `<style>` element keeps its content unchanged, and so does
ours unless a `style` rule or `$urls` applies: an allowed `style` with
neither passes through unchanged, `attr()` included, and none of the
filter below runs. The CSS handling is
therefore entirely part of the extensions; these are its rules where it
goes beyond CSS Syntax 3 and CSSOM.

**Parsing** follows CSS Syntax 3 exactly ("parse a list of declarations";
at-rules are dropped). One reading of an ambiguity: the `unicode-range`
descriptor is re-tokenized from the source of its *final* value, after
`!important` is removed and whitespace trimmed (the draft's literal
wording would put `!important` back into the value).

**Filter.** A declaration is dropped if:

- its name is `behavior`, `-ms-behavior`, `-moz-binding`,
  `-webkit-binding`, `-o-link` or `-o-link-source` (legacy ways to bind
  script);
- its value is not a valid `<declaration-value>` (a bad string or URL, an
  unmatched closing bracket, a top-level `!`), or is empty and the name is
  not a custom property;
- outside custom properties, its value contains a `{}` block or a
  unicode-range;
- it contains a function named `expression` or `attr` (escape-decoded,
  ASCII case-insensitive, any vendor prefix, at any depth, typed or not),
  custom properties included. `attr()` reads an attribute at render time,
  so it could produce a URL the policy never saw: CSS Values 5 forbids
  that (attr()-tainting), but Chromium (141) does not enforce it on
  shorthands, so `border-image: attr(data-img type(*))` with
  `data-img="url(https://evil.example/x.png)"` fetches the URL (also via
  `background`, `list-style`, `mask`, through `var()` or `if()`). Harmless
  uses such as `content: attr(title)` are dropped too;
- it contains a non-ASCII or `\` delimiter token (browsers read these back
  inconsistently, so the round trip can't be guaranteed);
- a `<url-token>`, or a string argument of `url()`, `src()`, `image()` or
  `image-set()` (any vendor prefix, any depth), fails the URL policy;
- one of those URL functions contains `var()`, `env()`, `inherit()`,
  `string()`, `if()`, `ident()`, `random-item()` (any vendor prefix) or a
  custom function (`--f()`), which could assemble a URL we never see
  (`string()` can concatenate pieces that each pass as relative URLs into
  a scheme-relative one).

A custom property may hold a string such as `"javascript:x"`: CSS cannot
use it as a URL except through `url(var(…))`, which is dropped. Custom
properties and `@function`s the page's own stylesheets define are the
page's responsibility: the filter sees only the sanitized value, and a
`var()` or custom function outside a URL function is kept.

**Serialization.** The output is a re-serialization of the kept
declarations, never the source text. CSSOM doesn't define how to
serialize arbitrary component values, so the form is ours. The
*canonical value* below is normative, because value patterns match it.
The output satisfies these invariants:

1. **Round trip.** Parsing the output as a list of declarations gives the
   same declarations: the same names, the same `!important` flags, and
   values that tokenize to the same component values (token types, values,
   numeric types, units and block structure) as the filtered input.
2. **Idempotence.** Filtering the output again, under the same rule, gives
   the output unchanged.
3. **Browsers agree where syntax decides.** For what syntax alone
   decides (the names of custom properties and their values, which
   declarations are `!important`, and which declaration of a property
   wins), browsers read the output as our parser does. Whether a value is
   valid for its property is not checked (no property grammar is
   validated: `color: definitely-not-a-color` is kept, and browsers drop
   it), so CSSOM's `element.style`, which shows only valid values and only
   the winning declaration, is not a lossless view of the output. (The
   browser oracle compares custom properties and single named colors and
   models last-wins and `!important`.) See [CSSOM declaration-block
   parsing](https://drafts.csswg.org/cssom/#parse-a-css-declaration-block).

**Canonical value.** A declaration's canonical value is its value (after
the filter, without `!important`) written as follows, and it is what
value patterns match. Each kept declaration is output as `name: value` or
`name: value !important` with this value, followed by `;`, joined by
single spaces. Values use CSSOM's "serialize an identifier" (for
identifiers, function names and at-keywords) and "serialize a string",
and CSS Syntax 3's `/**/` insertion between token pairs, plus what
invariant 1 needed beyond them:

- code points ≥ U+0080 that aren't ident code points are escaped;
- `<url-token>`s stay unquoted (`url("x")` would re-tokenize as a function);
- a unit that reads as an exponent has its `e` escaped (`1\65 3`);
- numbers keep their source text (which keeps value and integer/number
  type exactly);
- `/**/` is also inserted between a `<` and a `!` delimiter, and the
  identifier `--` is written `-\-`, two pairs the token-pair table misses;
- spaces and backslashes in identifiers are hex-escaped (some browsers read
  other escaped forms back differently);
- runs of whitespace collapse to one space, leading and trailing
  whitespace is dropped, and whitespace inside functions and blocks is
  kept as one space where it was; unclosed blocks are closed;
- case is kept (only the names of standard properties are lowercased).

So `opacity: 1.0` has the canonical value `1.0` (and `1.00` is `1.00`,
not `1`), `color: \72 ed` is `red`, `color: RED` is `RED`, `margin:` followed by `1px`, three spaces and `2px` is `1px 2px`, `color: rgb( 1 , 2 ,3 )` is `rgb( 1 , 2 ,3 )`, and
`background: url( x.png )` is `url(x.png)`.

### 5. Everything else

- **`html` must be a string.** WebIDL would convert any value to a string
  (`sanitize(42)` sanitizes `'42'`); `sanitize` and `sanitizeUnsafe`
  throw `TypeError` instead, so that a non-string (an object, `null`, a
  DOM node from a mistaken call) never turns into `'[object Object]'` or
  `'null'`. The five "Non-string input" tests in WPT's
  `sanitizer-api/sethtml-tree-construction.html` expect the conversion;
  the conformance runner runs that file's `.dat` cases, not its inline
  tests, so they are not in the baselines.

- **Config entries are compared by name and namespace** (duplicates,
  contains, intersection, removal), as WPT and browsers do; the spec's map
  equality would also compare an element entry's attribute lists.
- **Two spec checks can't be reached from a string** and are not
  implemented: "map[belowNode] exists" in the insertion target
  redirection, and the adoption agency's host-including ancestor check
  across template contents.
- **Customizable `<select>`**: cloning the selected option into
  `<selectedcontent>` happens immediately, not in a microtask (the output
  writes `<selectedcontent>` empty anyway).

### Output stability

Where the spec defines the output (the HTML fragment serialization
algorithm), output is stable byte for byte. The rules this document adds
on top (the serializer rules in §1 and §2) may change in a later version,
as long as the output stays safe and passes the round-trip check. The CSS
canonical value (§4) is part of the config's meaning, since patterns
match it.

Changes fall in three kinds, and a release says which it makes:

- **Formatting**: the same content, written differently.
- **Config meaning**: the same config accepts or rejects differently (a
  new validation error, a different default, a different canonical
  value).
- **Accepted content**: the same config and input keep more or less
  content. Keeping more can be as breaking as keeping less: for example,
  dropping only a bad `srcset` candidate instead of the whole attribute
  (docs/OPEN-QUESTIONS.md) would keep content that is removed today, so
  it would come as an option or as a declared change, not silently.

### Known test differences

The conformance suites (see "The specs") pass except where a rule above
makes the output differ (trees no HTML string can produce, processing
instructions, the DOM-only methods, scripted parsing cases), where a suite
predates the spec revision we follow (CSS Syntax), or where the pinned
WPT revision lags whatwg/html (the built-in default config). The exact
cases are listed, each with its reason, in the test baselines
([`TESTING.md`](TESTING.md), "Baselines"); the test suite checks those
lists, so a case leaving or joining one fails the build until the list is
reviewed.

## Platform

ES2022, ES modules only. Requires only the `URL` and `TextDecoder`
globals: no Node.js APIs, no DOM. Node.js ≥ 22.12 (`require()` of the ESM
build works there).

## Ecosystem compatibility (informative)

pure-sanity is not a drop-in replacement for DOMPurify or sanitize-html,
but covers the same ground. Features that require running user code
during sanitizing (hooks, callbacks, transforms) are not offered: they
prevent the single-pass, allocation-light design, and the spec has none.

Checked against DOMPurify 3.4.17 (via isomorphic-dompurify) and
sanitize-html 2.18.1.

| Need | DOMPurify | sanitize-html | pure-sanity |
|---|---|---|---|
| Allowed elements | `ALLOWED_TAGS`, `ADD_TAGS` | `allowedTags` | `elements` (spec) |
| Forbidden elements | `FORBID_TAGS` | (not listing them) | `removeElements` (spec) |
| Keep content of removed element | `KEEP_CONTENT` (default on), except `FORBID_CONTENTS` (`script`, `style`, `svg`, `math`, `iframe`, `template`, …) | the default (`disallowedTagsMode: 'discard'`), except `nonTextTags` (`script`, `style`, `textarea`, `option`, `xmp`) | `replaceWithChildrenElements` (spec); unlisted elements are removed *with* their content |
| Allowed attributes | `ALLOWED_ATTR`, `ADD_ATTR`, `FORBID_ATTR` | `allowedAttributes` (per tag, `'*'` for all) | `attributes`, per-element `attributes` (spec) |
| `data-*` attributes | `ALLOW_DATA_ATTR` (default on) | `'data-*'` in `allowedAttributes` | `dataAttributes` (spec) |
| Comments | removed; `ADD_TAGS: ['#comment']` keeps those without markup | always removed (no option) | `comments` (spec) |
| URL schemes | `ALLOWED_URI_REGEXP`, `ALLOW_UNKNOWN_PROTOCOLS` | `allowedSchemes`, `allowedSchemesByTag`, `allowProtocolRelative` | `$urls.schemes` keys, `$urls.schemeRelative`, `$value: { type: 'url' }` per attribute |
| Allowed hosts | (hook) | `iframe`/`script` `src` only: `allowedIframeHostnames`, `allowedIframeDomains`, `allowedScriptHostnames`, `allowedScriptDomains` | a host list per scheme (`$urls.schemes: { https: ['www.youtube.com'] }`) or for `schemeRelative`, per attribute via `type: 'url'` |
| Class allowlist | (hook) | `allowedClasses` (names, globs, regexes) | `$value: { type: 'tokens' }` on `class` |
| Inline style filtering | (none: an allowed `style` is kept as is) | `allowedStyles` (regexes per property) | `$value: { type: 'style' }` (globs, parsed CSS, URLs checked) |
| Force attributes (`rel="noopener"`) | (hook) | `transformTags` | `$setAttributes` |
| Allow scripts/iframes | `ADD_TAGS` | `allowedTags` (`allowVulnerableTags` only silences the warning) | `sanitizeUnsafe` with an allowlist |
| Callbacks | `addHook` | `transformTags`, `exclusiveFilter`, `textFilter`, `onOpenTag`, `onCloseTag` | not supported |
| DOM output | `RETURN_DOM`, `RETURN_DOM_FRAGMENT` | — | not supported (strings only) |
| Escape or unwrap unlisted tags | — (`KEEP_CONTENT` unwraps) | `disallowedTagsMode`: `'discard'` (default, keeps text), `'completelyDiscard'`, `'escape'`, `'recursiveEscape'` | not supported: unlisted elements are removed with their content, as in the spec; list them in `replaceWithChildrenElements` to keep content |
| Tag renaming | — | `transformTags` | not supported |
| Parser options | `PARSER_MEDIA_TYPE` (`'application/xhtml+xml'`) | `parser` (htmlparser2 options: `lowerCaseTags`, `decodeEntities`, …) | not supported: always the HTML parser |
| `<style>` stylesheet sanitizing | — (`<style>` is allowed by default, content unfiltered) | — (content kept if `style` is allowed) | not supported: an allowed `<style>` is kept unchanged, as in the spec |
| Nesting limit | — | `nestingLimit` | fixed at 256 (§3) |

## Appendix: event handler attributes

The attributes "remove unsafe" removes as event handler content attributes:

HTML: `onabort` `onafterprint` `onauxclick` `onbeforeinput` `onbeforematch`
`onbeforeprint` `onbeforetoggle` `onbeforeunload` `onblur` `oncancel`
`oncanplay` `oncanplaythrough` `onchange` `onclick` `onclose` `oncommand`
`oncontextlost` `oncontextmenu` `oncontextrestored` `oncopy` `oncuechange`
`oncut` `ondblclick` `ondrag` `ondragend` `ondragenter` `ondragleave`
`ondragover` `ondragstart` `ondrop` `ondurationchange` `onemptied` `onended`
`onerror` `onfocus` `onformdata` `onhashchange` `oninput` `oninvalid`
`onkeydown` `onkeypress` `onkeyup` `onlanguagechange` `onload`
`onloadeddata` `onloadedmetadata` `onloadstart` `onmessage`
`onmessageerror` `onmousedown` `onmouseenter` `onmouseleave` `onmousemove`
`onmouseout` `onmouseover` `onmouseup` `onoffline` `ononline` `onpagehide`
`onpagereveal` `onpageshow` `onpageswap` `onpaste` `onpause` `onplay`
`onplaying` `onpopstate` `onprogress` `onratechange` `onrejectionhandled`
`onreset` `onresize` `onscroll` `onscrollend` `onsecuritypolicyviolation`
`onseeked` `onseeking` `onselect` `onslotchange` `onstalled` `onstorage`
`onsubmit` `onsuspend` `ontimeupdate` `ontoggle` `onunhandledrejection`
`onunload` `onvolumechange` `onwaiting` `onwebkitanimationend`
`onwebkitanimationiteration` `onwebkitanimationstart`
`onwebkittransitionend` `onwheel`

Other specs and Chromium: `onanimationcancel` `onanimationend`
`onanimationiteration` `onanimationstart` `onbegin` `onbeforecopy`
`onbeforecut` `onbeforepaste` `onbeforexrselect`
`oncontentvisibilityautostatechange` `onend` `onfocusin` `onfocusout`
`onfullscreenchange` `onfullscreenerror` `ongotpointercapture`
`onlostpointercapture` `onmousewheel` `onpointercancel` `onpointerdown`
`onpointerenter` `onpointerleave` `onpointermove` `onpointerout`
`onpointerover` `onpointerrawupdate` `onpointerup` `onrepeat`
`onscrollsnapchange` `onscrollsnapchanging` `onsearch`
`onselectionchange` `onselectstart` `ontouchcancel` `ontouchend`
`ontouchmove` `ontouchstart` `ontransitioncancel` `ontransitionend`
`ontransitionrun` `ontransitionstart` `onwebkitfullscreenchange`
`onwebkitfullscreenerror`

Other engines' handlers, which `$safeOnAttributes` rejects too (as any
name starting with `onwebkit` or `onmoz`); `sanitize` drops them by the
`on*` rule: WebKit `ongesturechange` `ongestureend` `ongesturestart`
`ontouchforcechange` `onwebkitbeginfullscreen`
`onwebkitcurrentplaybacktargetiswirelesschanged` `onwebkitendfullscreen`
`onwebkitmouseforcechanged` `onwebkitmouseforcedown`
`onwebkitmouseforceup` `onwebkitmouseforcewillbegin`
`onwebkitplaybacktargetavailabilitychanged`
`onwebkitpresentationmodechanged` `onwebkitwillrevealbottom`
`onwebkitwillrevealleft` `onwebkitwillrevealright`
`onwebkitwillrevealtop`; Gecko `onmozfullscreenchange`
`onmozfullscreenerror`.

Not event handlers (kept by the `on*` rule in §2, as if every
`$safeOnAttributes` list named them): `one`.
