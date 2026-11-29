# pure-sanity

A zero-dependency HTML sanitizer in TypeScript, built on its own
WHATWG-compliant parser. It implements the
[HTML Sanitizer API](https://html.spec.whatwg.org/multipage/dynamic-markup-insertion.html#html-sanitization)'s
semantics (`setHTML` / `setHTMLUnsafe`, and the `Sanitizer` class) for
strings, on a server or anywhere without a DOM, and returns markup that is
guaranteed to parse back to the tree it vetted.

**Status:** the specification ([docs/SPEC.md](docs/SPEC.md), with the
public interface in [src/interfaces/public.ts](src/interfaces/public.ts))
is settled. The test suite and the benchmarks are being rewritten from
it ([docs/TESTING.md](docs/TESTING.md),
[docs/BENCHMARKING.md](docs/BENCHMARKING.md)), and everything under
`src/implementation/` is a proof of concept that will be rewritten after
that. Not yet published to npm.

## Usage

```ts
import { Sanitizer, sanitize, sanitizeUnsafe } from 'pure-sanity'

sanitize('<p onclick="x()">Hi <script>alert(1)</script><b>there</b></p>')
// '<p>Hi <b>there</b></p>'  (the spec's safe default config)

const basic = new Sanitizer({ elements: ['p', 'b', 'i', { name: 'a', attributes: ['href'] }] })
sanitize('<p>Hi <a href="/x" onclick="x()">there</a><img src=x></p>', { sanitizer: basic })
// '<p>Hi <a href="/x">there</a></p>'
```

The API is the browser's: `sanitize(html, options?)` is
`element.setHTML(html, options)` and `sanitizeUnsafe(html, options?)` is
`element.setHTMLUnsafe(html, options)`, returning the markup instead of
inserting it; `Sanitizer` is the browser's `Sanitizer`, with the same
methods (`get()`, `allowElement`, `removeElement`,
`replaceElementWithChildren`, `allowAttribute`, `removeAttribute`,
`allowProcessingInstruction`, `removeProcessingInstruction`,
`setComments`, `setDataAttributes`, `setJavascriptURLs`, `removeUnsafe`).
`removeUnsafe()` also removes unsafe `$` data (`javascript` scheme keys,
unsafe `$setAttributes`), removes listed `on*` attributes that
`$safeOnAttributes` doesn't name and sets `$safeOnAttributes: []` without a
global `attributes` list, so `sanitizeUnsafe` with that Sanitizer then
gives what `sanitize` gives. Options:

- `sanitizer`: a `Sanitizer`, a config dictionary, or `'default'`. A dictionary is
  validated and compiled on every call (as the spec processes it), so build
  a `Sanitizer` for a config you reuse: it is validated once (a
  `TypeError` if invalid), compiles its tables on first use, and keeps
  them until a method changes it. Without it, `sanitize` uses the spec's
  safe default config and `sanitizeUnsafe` only parses and re-serializes.
  `'default'` (the spec's only preset) is the built-in safe default
  config in both methods: the same as leaving it out for `sanitize`, and
  what `new Sanitizer()` (or `new Sanitizer('default')`) gives for
  `sanitizeUnsafe`. Any other object is read as a config dictionary, as
  WebIDL reads one; a `Sanitizer` from another copy of pure-sanity, or the
  browser's native `Sanitizer`, is recognized and its `get()` used. Other strings and other
  primitives throw a `TypeError`.
- `context`: the element the output will be inserted into, parsed as its
  children: `'body'` (the default), `'html'`, `'form'`, `'table'`,
  `'caption'`, `'colgroup'`, `'tbody'`, `'thead'`, `'tfoot'`, `'tr'`,
  `'td'`, `'th'`, `'select'`, `'template'`, `'textarea'`, `'title'` or
  `'script'`; any other element (`div`, `p`, `li`, custom elements, …)
  parses exactly like `'body'`, so use `'body'`. With `'script'`,
  `sanitize` returns `''` (like `setHTML`) and `sanitizeUnsafe` returns
  the input as script text (like `setHTMLUnsafe`). Anything else (exact
  lowercase names only) throws a `TypeError`; unknown option keys are
  ignored.

If the output can't be made to round-trip (4 passes), the result is `''`;
so it is when parsing would create more than 16 × the input's length +
1,024 nodes (a node budget against inputs that make the spec's parser
re-create formatting elements over and over).

The package is ESM only (no default export, ES2022) and needs Node ≥ 22.12,
which can also `require()` it.

### Two functions, as in the spec

The function you call picks the safety:

| | Like | Config | Defaults |
|---|---|---|---|
| `sanitize(html, options?)` | `element.setHTML(html, options)` | the config, then "remove unsafe": never script, event handlers, `javascript:` URLs, `iframe`, `object`, `embed`, … whatever the config says | no sanitizer: the spec's default config; a dictionary: restrictive (no comments, no data attributes unless set) |
| `sanitizeUnsafe(html, options?)` | `element.setHTMLUnsafe(html, options)` | the config only | no sanitizer: only parses and re-serializes; a dictionary: permissive (`{}` removes nothing) |

A `Sanitizer` holds its configuration as `new Sanitizer(config)` does in a
browser: canonicalized with the permissive defaults, so `new Sanitizer({
elements: ['p'] })` allows comments and data attributes even under
`sanitize`, where the plain dictionary `{ elements: ['p'] }` removes them.
Safety is never a config key, so a config means the same here as in a
browser, and one `Sanitizer` can serve both functions. Output of
`sanitizeUnsafe` is executable when rendered (scripts included, if your
config allows them).

### The config

The config **is** the WHATWG `SanitizerConfig`: `elements` /
`removeElements`, `replaceWithChildrenElements`, `attributes` /
`removeAttributes` (globally and per element), `comments`,
`dataAttributes`, `javascriptURLs` and processing instruction lists. Unlisted elements are removed with their contents, as
the spec says; list them in `replaceWithChildrenElements` to keep their
contents instead.

```ts
const s = new Sanitizer({
  elements: ['p', 'b', 'i', 'ul', 'li', { name: 'a', attributes: ['href'] }],
  attributes: ['title'],
  replaceWithChildrenElements: ['span'],
})
s.allowElement('em')         // true: the spec's modifier algorithms
s.removeAttribute('title')   // true
s.get()                      // the canonical config, sorted (a copy)
```

Unknown keys are ignored at every level, as the browser ignores unknown
dictionary members: in configs, `$` extension objects (unknown `$` keys
too), method arguments and options alike. They never change behavior and
`get()` doesn't return them; known keys with invalid values still throw a
`TypeError`. A misspelled key is therefore silently ignored, so lean on
TypeScript, whose excess-property check flags unknown keys in object
literals.

### Extensions

Extensions are `$`-prefixed keys, which the spec can never define, so the
same object still works with a browser's `setHTML` (which ignores them).
They only remove more, except `$setAttributes`:

- **`$safeOnAttributes`** (top level, list of names): when present,
  every attribute starting with `on` (in no namespace) is dropped, listed
  or not, unless this list or the built-in non-handler list (`one`) names it, so event handlers the built-in list doesn't know yet can't
  get through. `sanitize` always applies it (as `[]` when absent); when
  absent, `sanitizeUnsafe` follows the attribute lists as the spec does.
  It is the escape hatch for non-standard attributes like `onboarding`:
  `{ attributes: ['onboarding'], $safeOnAttributes: ['onboarding'] }`.
  Names must be attribute names starting with `on` and must not be event
  handlers any engine is known to have (`TypeError`). If a browser later makes a listed name a handler, it
  runs: list only names you know are not handlers.
- **`$urls`** (top level): a URL policy for every URL-valued attribute
  (`href`, `src`, `action`, `formaction`, `cite`, `poster`, `xlink:href`,
  each `srcset` candidate, …) and every `url()` in style values.
- **`$value`** on an attribute entry: one value rule per attribute.
  - `{ type: 'exact', allow: patterns }`: keep the attribute only if its
    whole value matches.
  - `{ type: 'tokens', allow: patterns }`: a space-separated list (`class`,
    `rel`): drop tokens that don't match, and the attribute if none are left.
  - `{ type: 'url', ...UrlPolicy }`: the value is a URL under this policy
    (instead of `$urls`); works on any attribute, e.g. `data-src`.
  - `{ type: 'style', properties, urls?, important? }` (`style` only): the
    value is parsed as CSS declarations and re-serialized from the parsed
    form; only listed properties (optionally with allowed values) survive,
    and every `url()` / `image-set()` passes the URL policy.
- **`$setAttributes`** on an element entry: attributes set after filtering
  (e.g. `rel="noopener"` on every link). `sanitize` silently skips event
  handlers and `javascript:` values here (as it drops a listed `onclick`);
  `sanitizeUnsafe` sets them.

Patterns are exact strings or globs where `*` matches any run of
characters (`'lang-*'`; `\*` and `\\` match a literal `*` and `\`, any
other backslash throws); no RegExp, so configs stay data (JSON works;
lists may be any iterable, as for the spec's members). A URL
policy is `{ schemes?, relative?, schemeRelative? }`. `schemes` maps
each allowed scheme (no colon) to `true` (any URL with it) or a host list
(`{ https: ['example.com'], mailto: true }`; `false` is the same as
leaving the scheme out); unset, anything but
`javascript:` is allowed, and `{}` allows no absolute URLs. A host list
on a scheme without hosts (`mailto`, `tel`, `data`, …) throws. Relative
URLs are allowed unless `relative: false`; `//host` URLs only with
`schemeRelative: true`, or those matching a host list given as
`schemeRelative` (off by default: their scheme is the page's, so a host
list in `schemes` doesn't cover them). Host entries are exact or `'*.example.com'` for
subdomains, optionally with a port (`'example.com:8080'`), compared after
WHATWG URL parsing: an entry without a port matches only URLs with no
port or the scheme's default, one with a port only that port.
An attribute's rule under an element entry beats the global one.
Extension data belongs to its entry: `allowAttribute('href')` replaces an
`href` entry that had a `$value` (dropping it), `allowElement(entry)`
replaces the element's entry with its `$setAttributes`, removing an entry
removes its data, and no method touches `$urls` or `$safeOnAttributes`
(except `removeUnsafe()`, which sets the latter to `[]` without a global
`attributes` list).

```ts
const blog = new Sanitizer({
  elements: [
    'em', 'strong', 'pre', 'img',
    { name: 'code', attributes: [{ name: 'class', $value: { type: 'tokens', allow: ['language-*'] } }] },
    { name: 'a', attributes: ['href'], $setAttributes: { rel: 'noopener nofollow' } },
    { name: 'p', attributes: [{ name: 'style', $value: { type: 'style', properties: { 'text-align': ['left', 'center', 'right'] } } }] },
  ],
  attributes: ['title', 'src', 'srcset'],
  $urls: { schemes: { https: true, mailto: true }, schemeRelative: false },
})
```

#### Recipe: embeds from one host

There are no "allow iframes from these hosts" keys: use `sanitizeUnsafe`
with an allowlist, which is then the only protection (no `on*` or `srcdoc`
listed, unlisted elements removed):

```ts
import { Sanitizer, sanitizeUnsafe } from 'pure-sanity'

const embeds = new Sanitizer({
  elements: [
    'p', 'em', 'strong',
    { name: 'a', attributes: [{ name: 'href', $value: { type: 'url', schemes: { https: true } } }] },
    { name: 'iframe', attributes: [
      { name: 'src', $value: { type: 'url', schemes: { https: ['www.youtube.com'] }, schemeRelative: false } },
      'allowfullscreen',
    ] },
  ],
  attributes: ['title'],
  javascriptURLs: false,
})
sanitizeUnsafe('<p>Watch: <iframe src="https://www.youtube.com/embed/x" onload="x()"></iframe></p>', { sanitizer: embeds })
// '<p>Watch: <iframe src="https://www.youtube.com/embed/x"></iframe></p>'
```

### Browser parity

Without `$` keys, output parses to what the browser's `setHTML` /
`setHTMLUnsafe` would build with the same config, modulo a few decided
defaults that only remove more: processing instructions are never output,
`<template for>` loses `for`, nodes nested deeper than 256 levels are
dropped (Chromium reparents below 512), and output that wouldn't reparse to
the vetted tree is sanitized again (or dropped). See
[docs/SPEC.md](docs/SPEC.md), "Deviations from the specs", for the full
list.

## Development

Requires Node ≥ 22.18 (Vite+'s minimum) and pnpm (version pinned in
`packageManager`; pnpm ≥ 9.7 or Corepack switches to it automatically).
TypeScript 7 (the native compiler) type-checks; Vite+ (`vp pack`, configured in `vite.config.ts`) builds ESM into
`dist/index.js` and `dist/index.d.ts` from `src/interfaces/public.ts`, the hand-written
public interface. The parser is internal; `pure-sanity` exports only the
sanitizer.

```sh
pnpm install          # install from the lockfile
pnpm check            # vp check: format, lint, type-aware checks
pnpm fix              # the same, fixing what it can
pnpm typecheck        # tsc 7, no emit
pnpm test             # fetch the pinned suites, then node --test
pnpm baseline         # rewrite test/baselines/ from the current results
pnpm build            # vp pack
pnpm bench            # every benchmark gate, with a report (docs/BENCHMARKING.md)
pnpm bench --check    # the gates: speed, complexity, memory, bundle size (CI)
pnpm bench:compare    # vs. sanitize-html, DOMPurify, parse5, htmlparser2
pnpm bench:diff       # head vs. main speed, interleaved
pnpm bench:impl       # the implementation's per-stage benchmarks
```

## Documents

- [docs/SPEC.md](docs/SPEC.md) (normative): what the library does, with
  the declarations in [src/interfaces/](src/interfaces/).
- [docs/TESTING.md](docs/TESTING.md) (normative for `test/`): how
  conformance is checked. Parser conformance comes first, and real
  browsers are the final judge: the external suites, pinned rather than
  vendored; spec, type and property tests; parse5 differentials; browser
  oracles in Chromium, Firefox and WebKit; baselines; CI.
- [docs/BENCHMARKING.md](docs/BENCHMARKING.md) (normative for `bench/`):
  the speed, complexity, memory and bundle-size gates, and how they are
  measured.
- [docs/REWRITE.md](docs/REWRITE.md): the plan for rewriting the
  implementation, deleted when it lands.
- [docs/OPEN-QUESTIONS.md](docs/OPEN-QUESTIONS.md): decisions deferred on
  purpose, and the reasoning behind ones since resolved.
- [docs/FINDINGS.md](docs/FINDINGS.md) (not normative): what the proof
  of concept learned about the specs, the browsers and the other
  libraries, the numbers the gates were set from, and design suggestions
  for the rewrite.

## Not yet built

- Fast paths beyond the plain-output one (input with no `<` or `&`
  returned as is, "already clean" input returned without copying)
- Stylesheet sanitizing (style attributes are supported; a config that
  allows `<style>` keeps its content unchanged, as the spec does)
