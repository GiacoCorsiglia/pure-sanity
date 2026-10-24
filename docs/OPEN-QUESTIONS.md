# Open questions

Decisions deferred on purpose, each to be settled by an adversarial
investigation (try to break the current behavior first, then decide). Not
normative: docs/SPEC.md describes what the library does today.

## 1. URL values that hold lists

**Today.** Which attributes hold several URLs is a fixed table by name
(docs/SPEC.md, "`$urls`", "Where `$urls` applies"): `srcset` and
`imagesrcset` use the srcset syntax, `ping` and `archive` are
space-separated, and every other URL-valued attribute, and any attribute
with a `type: 'url'` rule, is checked as **one** URL.

**The concern.** An attribute that actually holds several URLs but isn't
in the table is checked as one URL:

- with a host list, `"https://a.example/x https://evil.example/y"` fails
  URL parsing (a space in the host) and is removed: safe;
- with `schemes: { https: true }` only the scheme of the whole string is
  checked, so `"https://ok.example/x javascript:alert(1)"` passes. If the
  page's own scripts split the attribute on whitespace (a custom
  `data-srcs`, or a future standard list attribute missing from the
  table), the second URL was never checked.

The table may also be incomplete today: microdata's `itemtype` is a
space-separated list of URLs and is not in it.

**Options considered.**

- (a) Keep it and document that a `url` rule treats the value as one URL.
- (b) Let a `url` rule declare the syntax, e.g. `{ type: 'url', list:
  'space' | 'comma' | 'srcset', … }`; the built-in table supplies the
  default for known names.
- (c) Stricter single-URL check: a value checked as one URL must not
  contain ASCII whitespace after trimming (valid URLs never do). Fails safe
  without (b), but removes sloppy real-world links such as
  `href="https://a.example/my file.pdf"`, which browsers accept.

**To investigate.** Audit the HTML, SVG and MathML specs (and common
microdata / RDFa / framework attributes) for list-valued URL attributes;
check how browsers and popular client-side libraries consume custom URL
lists; measure how often real content has unencoded spaces in single
URLs; then pick (a), (b), (c) or a combination.

## 2. CSS `attr()` and `var()` outside URL functions

**Today.** The CSS filter (docs/SPEC.md, "Deviations from the specs" §4)
drops a declaration whose `url()`, `src()`, `image()` or `image-set()`
contains `var()`, `env()`, `attr()`, `inherit()` or a custom function,
because those could assemble a URL the filter never sees. Outside URL
functions they are kept.

**The concern.** Newer CSS lets `attr()` produce typed values directly,
e.g. `background-image: attr(data-img type(<url>))`, which would read a
URL from an attribute at render time — possibly a `data-*` value the
sanitizer only treated as plain text. CSS Values 5 is understood to forbid
`attr()` from producing `<url>` values (attr-tainting) for this reason,
but browser enforcement is unverified. `var(--x)` outside `url()` can pick
up a custom property the page defines; page CSS is trusted, so that is
probably fine, but a custom property set by sanitized content on an
ancestor (`style="--x: url(…)"`) is checked by the URL policy only where
the `<url-token>` appears.

**To investigate.** Read CSS Values 5's `attr()` and arbitrary-substitution
rules; test `attr(… type(<url>))`, `attr(… url)`, and `var()` chains across
Chromium, Firefox and WebKit (the CSS oracle can drive this); decide
whether to drop `attr()` anywhere in a value, or only typed `attr()`.
