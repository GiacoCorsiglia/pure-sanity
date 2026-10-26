# Open questions

Decisions deferred on purpose, each to be settled by an adversarial
investigation (try to break the current behavior first, then decide). Not
normative: docs/SPEC.md describes what the library does today.

None open at the moment.

## Deferred

Decided "not now", each revisitable without breaking anything.

- **Case-insensitive patterns.** Patterns are case-sensitive (right for
  class names; HTML treats some enumerated values case-insensitively). An
  `ignoreCase` flag on `exact` and `tokens` rules could be added later.
- **`mailto` recipient-domain matching.** A host list on `mailto` throws
  today, reserved so it can later mean "every recipient's domain matches"
  (all of `to`, `cc`, `bcc` per RFC 6068).
- **Dropping only bad `srcset` candidates.** One failing URL drops the
  whole attribute; sanitize-html drops just the bad candidates.
- **Modifier methods for top-level extensions** (`$urls`,
  `$safeOnAttributes`). Today: `new Sanitizer({ ...s.get(), $urls: … })`.
- **The remaining super-linear complexity case** (`bench/complexity-known.json`):
  the formatting-list scan, fixed by the hostile-input design in
  docs/ARCHITECTURE.md §8, which the rewrite builds.

## Resolved

### 1. URL values that hold lists (resolved 2026-10-25)

**The question.** Which attributes hold several URLs is a fixed table by
name (docs/SPEC.md, "`$urls`", "Where `$urls` applies"); every other
URL-valued attribute, and any attribute with a `url` rule, is checked as
**one** URL. An attribute that actually holds several URLs, checked as
one, could carry a second URL the policy never saw, if the page's own
scripts split the value on whitespace (a custom `data-srcs`, or a list
attribute missing from the table).

**Correcting the record.** The earlier text said host lists fail safe
here, because a space in the host makes URL parsing fail. They don't: in
`"https://ok.example/x https://evil.example/y"` the space is in the
*path*, which the URL parser percent-encodes, so the value parsed with
host `ok.example` and **passed** a host list. Only `schemes`-only
policies were listed as affected; both were.

**Prior art.** DOMPurify, sanitize-html and the browser's `setHTML()`
neither reject nor normalize whitespace inside a single URL value; only
sanitize-html splits `srcset` (into candidates); `setHTML()` splits
nothing (it only checks for `javascript:` URLs on navigating attributes).

**Decision.** Under a URL policy, a single-URL value (`$urls` on the
one-URL attributes, and every `url` rule) is whitespace-normalized exactly
as the WHATWG URL parser treats it (leading/trailing C0 controls and
spaces stripped, tab/LF/CR removed, space → `%20`, FF → `%0C`; existing
`%` untouched), checked in that form and **written out** in that form.
Browsers resolve the value the same way, so link targets don't change
(`href="https://a.example/my file.pdf"` → `"https://a.example/my%20file.pdf"`,
still accepted as before), and nothing is left for a page script to split
on. A space in a host still fails a host list. Lists are split first, as
before; `itemtype` (microdata, a space-separated URL list) joined
`ping`/`archive` in the table. Without a URL policy, values are kept as
they are, as the spec does. This combines option (c)'s guarantee (no
whitespace in a checked single URL) without its cost (removing sloppy but
valid links); option (b) (a declared list syntax on `url` rules) stays
possible later.

### 2. CSS `attr()` and `var()` outside URL functions (resolved 2026-10-25)

**The question.** The CSS filter kept `attr()` and `var()` outside URL
functions, relying on CSS Values 5's attr()-tainting (an `attr()` value
may not become a `<url>`) to stop `attr()` from reading a URL out of an
attribute at render time.

**Finding.** Chromium 141 does not apply attr()-tainting to shorthands:
`<div data-img="url(https://evil.test/x.png)" style="border-image:
attr(data-img type(*))">` fetched evil.test although the URL policy never
saw that URL; likewise via `background`, `list-style`, `mask`,
`-webkit-mask`, `-webkit-mask-box-image`, `type(<image>)`, an
`image-set("…")` string, a scheme-relative `url(//…)`, a custom property
(`--x: attr(…)` + `border-image: var(--x)`) and `if(else: attr(…))`.
Firefox 142 and WebKit 26 fetched nothing through `attr()`
(docs/ARCHITECTURE.md, "attr() and URL policies").

**Decision.** Wherever the CSS filter runs (a `style` rule, or `$urls` on
style values and SVG presentation attributes), a declaration containing a
function named `attr` anywhere (escape-decoded, any case, any vendor
prefix, any depth, typed or not; custom properties included) is dropped;
`content: attr(title)` is dropped too. `string()`, `if()`, `ident()` and
`random-item()` joined `var()`, `env()`, `inherit()` and custom functions
as forbidden inside `url()`, `src()`, `image()` and `image-set()`.
`var()` outside URL functions stays: a custom property set by sanitized
content is itself filtered (its URLs checked, `attr()` dropped), and
custom properties or `@function`s defined by the page's own stylesheets
are the page's responsibility. A plain allowed `style` with no rule and no
`$urls` still passes unchanged, as in the spec.
