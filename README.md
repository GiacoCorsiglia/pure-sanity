# pure-sanity

A zero-dependency HTML sanitizer in TypeScript, built on its own
WHATWG-compliant parser. It implements the
[HTML Sanitizer API](https://html.spec.whatwg.org/multipage/dynamic-markup-insertion.html#html-sanitization)'s
semantics (`setHTML` / `setHTMLUnsafe`) for strings, on a server or anywhere
without a DOM, and returns markup that is guaranteed to parse back to the
tree it vetted.

**Status:** tokenizer, tree builder, serializer, in-parser sanitizing, the
round-trip guarantee, CSS for style attributes and the public API are done.
WPT tree construction passes all but the 6 cases that execute scripts; the
WPT Sanitizer API suite passes through the public API except 21 runs listed
with their reasons (trees no markup can produce, processing instructions,
one config with an unknown key). Not
yet published to npm.

## Usage

```ts
import { createSanitizer } from 'pure-sanity'

const sanitizer = createSanitizer()   // the spec's safe default config
sanitizer.sanitize('<p onclick="x()">Hi <script>alert(1)</script><b>there</b></p>')
// '<p>Hi <b>there</b></p>'
```

`createSanitizer(config?)` validates its config once (a `TypeError` if it
is invalid) and returns a frozen object with two methods.
`sanitize(html, { context })` parses `html` as the children of `context`
and returns the sanitized markup. `context` is the element the output will
be inserted into: `'body'` (the default), `'html'`, `'form'`, `'table'`,
`'caption'`, `'colgroup'`, `'tbody'`, `'thead'`, `'tfoot'`, `'tr'`, `'td'`,
`'th'`, `'select'`, `'template'`, `'textarea'`, `'title'` or `'script'`;
any other element (`div`, `p`, `li`, custom elements, …) parses exactly
like `'body'`, so use `'body'`. With `'script'`, `sanitize` returns `''`
(like `setHTML`) and `sanitizeUnsafe` returns the input as script text
(like `setHTMLUnsafe`). Anything else (exact lowercase names only), and
unknown option keys, throw a `TypeError`. If
the output can't be made to round-trip (4 passes) or the input exceeds the
node budget, the result is `''`. Keep the sanitizer and reuse it: there is
no one-shot `sanitize()` function.

The package is ESM only (no default export, ES2022) and needs Node ≥ 22.12,
which can also `require()` it.

### Two methods, as in the spec

A sanitizer is just a config, like the spec's `new Sanitizer(config)`; the
method you call picks the safety:

| | Like | Config | Defaults |
|---|---|---|---|
| `sanitizer.sanitize(html, options?)` | `element.setHTML(html, { sanitizer: config })` | the config, then "remove unsafe": never script, event handlers, `javascript:` URLs, `iframe`, `object`, `embed`, … whatever the config says | restrictive: no comments, no data attributes; no config means the spec's default |
| `sanitizer.sanitizeUnsafe(html, options?)` | `element.setHTMLUnsafe(html, { sanitizer: config })` | the config only | permissive: `createSanitizer({}).sanitizeUnsafe` removes nothing; no config at all only parses and re-serializes |

Safety is never a config key, so a config means the same here as in a
browser, and one sanitizer can serve both methods (each compiles its tables
on first use). Output of `sanitizeUnsafe` is executable when rendered
(scripts included, if your config allows them).

### The config

The config **is** the WHATWG `SanitizerConfig`: `elements` /
`removeElements`, `replaceWithChildrenElements`, `attributes` /
`removeAttributes` (globally and per element), `comments`,
`dataAttributes`, `javascriptURLs`, processing instruction lists, or the
preset `'default'`. Unlisted elements are removed with their contents, as
the spec says; list them in `replaceWithChildrenElements` to keep their
contents instead.

```ts
createSanitizer({
  elements: ['p', 'b', 'i', 'ul', 'li', { name: 'a', attributes: ['href'] }],
  attributes: ['title'],
  replaceWithChildrenElements: ['span'],
})
```

Unknown keys throw a `TypeError` at every level (stricter than the browser,
which ignores them), so a typo can't silently weaken a config.

### Extensions

Extensions are `$`-prefixed keys, which the spec can never define, so the
same object still works with a browser's `setHTML` (which ignores them).
They only remove more, except `$setAttributes`:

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
characters (`'lang-*'`); no RegExp, so configs stay plain JSON. A URL
policy is `{ schemes?, relative?, protocolRelative?, hosts? }`: schemes
lowercase without the colon (default: anything but `javascript:`),
relative and `//host` URLs allowed unless set to `false`, and hosts exact
or `'*.example.com'` for subdomains, compared after WHATWG URL parsing.
An attribute's rule under an element entry beats the global one.

```ts
const blog = createSanitizer({
  elements: [
    'em', 'strong', 'pre', 'img',
    { name: 'code', attributes: [{ name: 'class', $value: { type: 'tokens', allow: ['language-*'] } }] },
    { name: 'a', attributes: ['href'], $setAttributes: { rel: 'noopener nofollow' } },
    { name: 'p', attributes: [{ name: 'style', $value: { type: 'style', properties: { 'text-align': ['left', 'center', 'right'] } } }] },
  ],
  attributes: ['title', 'src', 'srcset'],
  $urls: { schemes: ['https', 'mailto'], protocolRelative: false },
})
```

#### Recipe: embeds from one host

There are no "allow iframes from these hosts" keys: use `sanitizeUnsafe`
with an allowlist, which is then the only protection (no `on*` or `srcdoc`
listed, unlisted elements removed):

```ts
import { createSanitizer } from 'pure-sanity'

const embeds = createSanitizer({
  elements: [
    'p', 'em', 'strong',
    { name: 'a', attributes: [{ name: 'href', $value: { type: 'url', schemes: ['https'] } }] },
    { name: 'iframe', attributes: [
      { name: 'src', $value: { type: 'url', schemes: ['https'], hosts: ['www.youtube.com'] } },
      'allowfullscreen',
    ] },
  ],
  attributes: ['title'],
  javascriptURLs: false,
})
embeds.sanitizeUnsafe('<p>Watch: <iframe src="https://www.youtube.com/embed/x" onload="x()"></iframe></p>')
// '<p>Watch: <iframe src="https://www.youtube.com/embed/x"></iframe></p>'
```

### Browser parity

Without `$` keys, output parses to what the browser's `setHTML` /
`setHTMLUnsafe` would build with the same config, modulo a few decided
defaults that only remove more: processing instructions are never output,
`<template for>` loses `for`, nodes nested deeper than 256 levels are
dropped (Chromium reparents below 512), and output that wouldn't reparse to
the vetted tree is sanitized again (or dropped). See
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), sections 3 and 7, for the full
list.

## Development

Requires Node ≥ 22.18 (tsdown's minimum) and pnpm (version pinned in
`packageManager`; pnpm ≥ 9.7 or Corepack switches to it automatically).
TypeScript 7 (the native compiler) type-checks; tsdown builds ESM + `.d.ts`
into `dist/index.js`. The parser is internal; `pure-sanity` exports only the
sanitizer.

```sh
pnpm install          # install from the lockfile
pnpm typecheck        # tsc 7, no emit
pnpm test             # vitest
pnpm build            # tsdown
pnpm bench            # throughput vs. sanitize-html, DOMPurify, parse5
pnpm bench:memory     # allocation per call, leaks, peak/retained memory, footprint
pnpm bench:memory --check   # ours only: fail on memory threshold violations (CI)
pnpm bench --check          # public API speed vs. bench/speed-baseline.json (CI)
pnpm bench:complexity --check  # hostile inputs must scale linearly (CI)
pnpm fuzz:xss               # execution oracle: sanitized output never runs script (Chromium, Firefox, WebKit)
pnpm fuzz:css --skip-known  # CSS browser oracle (Chromium, Firefox, WebKit)
```

## Testing strategy

Sanitizers fail when their parser disagrees with the browser that later
renders the output (mutation XSS). So parser conformance comes first, and real
browsers are the final judge.

| Tier | What | Command | When |
|---|---|---|---|
| 1 | WPT tree-construction suite (1,870 cases × scripting on/off) with a ratchet baseline | `pnpm test` | Every PR |
| 1 | WPT Sanitizer API suite (`.dat` cases and the `.html` runners' cases) through the public API, ratchet baseline; the DOM-free `.html` tests ported | `pnpm test` | Every PR |
| 2 | Property tests: our tree == parse5's tree on generated inputs; sanitizer output is idempotent and reparses to the vetted tree (generated inputs × configs × contexts); safe output never contains what "remove unsafe" removes; URL and style policies re-checked with the WHATWG `URL` parser; mXSS regressions | `pnpm test` (`FC_RUNS=50000` for more) | Every PR |
| 3 | Browser oracle: our tree == Chromium/Firefox/WebKit tree; divergences minimized to `fuzz/findings/`; `--skip-known` skips each engine's documented deviations | `pnpm fuzz:browser --skip-known --runs 20000` | Short on PRs, long nightly |
| 4 | Execution oracle: safe output inserted into Chromium/Firefox/WebKit (innerHTML and page source), events fired, links clicked; nothing may execute | `pnpm fuzz:xss --runs 10000` | Short on PRs, long nightly |
| 1 (CSS) | css-parsing-tests (91 cases) and WPT css-syntax (326 ported tests), each with a ratchet baseline of reasoned exceptions | `pnpm test` | Every PR |
| 2 (CSS) | CSS properties: serialization re-tokenizes identically, filter idempotent, no disallowed URL scheme (checked with the WHATWG `URL` parser), injection regressions | `pnpm test` | Every PR |
| 3 (CSS) | CSS browser oracle: Chromium/Firefox/WebKit's `element.style` == our parse, and our filter output reads back as vetted | `pnpm fuzz:css --skip-known --runs 20000` | Short on PRs, long nightly |
| — | Memory gate: allocation per call, leaks, retained memory within `THRESHOLDS` | `pnpm bench:memory --check` | Every PR |
| — | Speed gate: the public API on the bench corpus within 2× its reference score, timed relative to an in-process calibration workload | `pnpm bench --check` | Every PR |
| — | Complexity gate: ~50 hostile inputs at N, 2N, 4N scale linearly; known super-linear cases in a ratchet list (`bench/complexity-known.json`) | `pnpm bench:complexity --check` | Every PR |

CI (`.github/workflows/ci.yml`) runs all of these on every PR and push (the
browser oracles in Chromium, Firefox and WebKit, short and with fixed
seeds) and the oracles with long budgets and random seeds nightly. Gate methods:
[ARCHITECTURE.md, "Speed and complexity gates"](docs/ARCHITECTURE.md#speed-and-complexity-gates).

### The ratchet baseline

`test/baseline/<impl>.tree-construction.json` lists the WPT cases each
implementation currently fails. A case outside the list must pass; a case in
the list must still fail. When you fix cases, run `pnpm baseline` and commit
the shrunken list — it can only get shorter.
The CSS and Sanitizer API suites work the same way
(`test/baseline/css-parsing-tests.json`, `test/baseline/css-wpt.json`,
`test/baseline/sanitizer-api.json`), mapping each case to the reason it
fails.

`parse5` runs through the same suite (`test/reference.test.ts`) to validate the
harness. Its baseline shows where parse5 8.0.1 lags the spec (processing
instructions, customizable `<select>`), which is where it is excluded as a
differential oracle.

### Debugging a case

```sh
node --experimental-strip-types scripts/show-case.ts 'tests1.dat#12'
node --experimental-strip-types scripts/show-case.ts --impl parse5 'template.dat#3 script-off'
node --experimental-strip-types scripts/show-case.ts --html '<table><b>x' --context div
pnpm fuzz:browser --browsers chromium --probe '<table><b>x'   # Chromium vs ours
pnpm fuzz:xss --probe '<img src=x onerror=alert(1)>'          # does the sanitized output execute?
```

### Test data

`vendor/wpt/` holds `.dat` files from
[web-platform-tests](https://github.com/web-platform-tests/wpt) (3-Clause BSD,
see `vendor/wpt/LICENSE.md`), pinned to the commit in `vendor/wpt/REVISION`.
Refresh with `pnpm update-wpt [sha]`; it also vendors `css/css-syntax`
(`vendor/wpt/css-syntax/`) and `sanitizer-api/`. `vendor/css-parsing-tests/`
holds the CSS Syntax JSON suites of
[SimonSapin/css-parsing-tests](https://github.com/SimonSapin/css-parsing-tests)
(CC0, see its `LICENSE`), pinned in `vendor/css-parsing-tests/REVISION`;
refresh with `pnpm update-css-parsing-tests [sha]`.

## Not yet built

- Fast paths beyond the plain-output one (input with no `<` or `&`
  returned as is, "already clean" input returned without copying)
- `<style>` stylesheets (style attributes are supported)
