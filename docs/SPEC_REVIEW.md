# Specification review

Scope: [SPEC.md](SPEC.md) and the normative declarations and comments in
[src/api.ts](../src/api.ts), checked against
[OPEN-QUESTIONS.md](OPEN-QUESTIONS.md), vendored WPT, and
[WHATWG HTML at de953a7](https://github.com/whatwg/html/blob/de953a7/source).

This file merges two independent adversarial reviews done 2026-10-25 and
triaged 2026-10-26. Findings that both reviews raised appear once. Claims
that triage found inaccurate were corrected in place; findings not worth
acting on were dropped. Implementation probes (running `src/` under Node)
and browser probes illustrate the problems; they are examples, not the
contract for the rewrite. Proposed resolutions are recommendations, not
approved spec changes.

**Fix the three P1 findings first.** Each is a reproduced violation of a
security guarantee in the current code, not only a spec gap. All three were
re-run on 2026-10-26 against current `main`.

## Status

Updated 2026-10-26.

| Findings | Status |
|---|---|
| S1, S2 | Fixed in the code, with tests, and specified (SPEC "Order of the value checks", "Serializer rules") |
| S3 | Fixed: the four handlers are in the list, and `sanitize` removes every `on*` attribute except a short non-handler list (`one`) |
| S5, S8–S23, S25, S27 | Resolved in SPEC and `src/api.ts` doc comments by specifying the current behavior; tests pin it |
| S4 | Decided: quirks-mode destinations stay unsupported; SPEC says so and names the one parsing difference |
| S6 | Decided: host lists on custom schemes and `file` keep their behavior (exact comparison, failing closed); SPEC documents it |
| S7 | Decided: arguments convert as WebIDL converts them. The `sanitizer` option recognizes ours, other copies and native Sanitizers; the constructor reads any Sanitizer as a dictionary, as the browser does |
| S26 | Decided: lists typed as `T[]` or `readonly T[]` |
| S24 | Superseded: `$onAttributes` was replaced by `$safeOnAttributes`, a top-level list of `on*` names that are not handlers, so there are no list-based exceptions left to scope |
| S28 | Decided: keep ignoring unknown keys everywhere (WebIDL); SPEC warns that typos are silent |

## Priorities

| Priority | Meaning |
|---|---|
| P1 | A security guarantee is violated by the current code. |
| P2 | Observable behavior is undefined or ambiguous: conforming implementations could differ in what they accept, emit or reject. |
| P3 | The spec text is wrong, silent or unclear, but the intended behavior is evident from upstream specs or the existing code. Fix the text. |
| Optional | Hardening that changes documented behavior and needs a deliberate decision. |

## Index

| ID | Priority | Finding |
|---|---|---|
| [S1](#s1-recheck-safety-after-value-transformations) | P1 | Value transformations can invalidate earlier safety checks |
| [S2](#s2-mitigate-legacy-select-parsing) | P1 | Legacy `select` parsing exposes raw text as markup |
| [S3](#s3-remove-every-executable-handler-attribute) | P1 | The handler appendix misses executable attributes |
| [S4](#s4-specify-the-complete-parsing-environment) | P2 | A context tag does not determine the destination parse |
| [S5](#s5-make-css-matching-serialization-normative) | P2 | CSS policy decisions depend on informative serialization |
| [S6](#s6-give-host-lists-a-scheme-model) | P2 | Host canonicalization needs a scheme model |
| [S7](#s7-specify-sanitizer-recognition) | P2 | Cross-copy and native recognition are under-specified |
| [S8](#s8-name-the-style-rules-default-url-policy) | P2 | The style rule's default URL policy is ambiguous |
| [S9](#s9-define-modifier-fix-ups-for-extension-data) | P2 | Modifier fix-ups cannot promise to move extension data |
| [S10](#s10-specify-extension-validation-in-remove-list-mode) | P2 | Extension validation in remove-list mode is undefined |
| [S11](#s11-specify-declarative-shadow-dom-handling) | P2 | Declarative-shadow-DOM templates are not addressed |
| [S12](#s12-define-extension-output-and-equality) | P2 | `get()` output and modifier equality for extensions are undefined |
| [S13](#s13-define-resource-limit-accounting) | P2 | Resource-limit accounting is ambiguous |
| [S14](#s14-specify-svg-animation-matching-and-set-attribute-identity) | P2 | SVG animation matching and set-attribute identity are loose |
| [S15](#s15-name-the-structural-equality-the-round-trip-uses) | P3 | Spec names `isEqualNode`, which omits template contents |
| [S16](#s16-scope-the-css-browsers-agree-invariant) | P3 | CSS "browsers agree" invariant is stated against CSSOM |
| [S17](#s17-define-extension-conversion) | P3 | Extension map and dictionary conversion is unwritten |
| [S18](#s18-separate-library-errors-from-user-code-exceptions) | P3 | "Throws `TypeError` only for" ignores user-code exceptions |
| [S19](#s19-tighten-serializer-and-script-context-wording) | P3 | Serializer and script-context wording overpromises |
| [S20](#s20-correct-upstream-algorithm-references) | P3 | Upstream algorithm names are obsolete |
| [S21](#s21-correct-examples-and-api-claims) | P3 | Several examples and API claims are wrong |
| [S22](#s22-make-config-reuse-advice-preserve-defaults) | P3 | Config-reuse advice silently changes defaults |
| [S23](#s23-document-policy-transport) | P3 | Policy transport across boundaries is undocumented |
| [S24](#s24-scope-onattributes-exceptions-to-the-current-element) | P3 | `$onAttributes` exceptions are not scoped per element |
| [S25](#s25-define-compatibility-expectations) | P3 | Compatibility expectations are undefined |
| [S26](#s26-align-input-types-with-documented-inputs) | P3 | Input types exclude documented inputs |
| [S27](#s27-smaller-corrections) | P3 | Smaller corrections |
| [S28](#s28-reject-unknown-extension-keys) | Optional | Reject unknown extension keys to catch typos |

## P1: security guarantee violated

### S1. Recheck safety after value transformations

**Where:** SPEC `$value` composition, shared URL rules, `$urls`, JavaScript
URL removal; api.ts `sanitize` promises no JavaScript URLs.

```js
sanitize('<a href="safe javascript:alert(1)">x</a>', {
  sanitizer: {
    elements: ['a'],
    attributes: [{
      name: 'href',
      $value: { type: 'tokens', allow: ['javascript:*'] },
    }],
  },
});
// current output: '<a href="javascript:alert(1)">x</a>'
```

The original value is relative. The token rule produces
`javascript:alert(1)`. The spec imports the standard safety checks and adds
value rules without ordering them or requiring a final recheck, and the
implementation does exactly that: `specValueAllowed` in
`src/sanitize/compile.ts` checks the original value, then `extensionsAllow`
rewrites it. The same happens on `form action` and on SVG href animations:
an `animate` with a tokens rule allowing `href` turns
`attributeName="x href"` into `attributeName="href"`, which "remove unsafe"
would have removed. With `$urls` set, the URL policy happens to catch the
`href` case. Tree round-trip equality cannot detect this: the dangerous
attribute serializes and reparses unchanged. The config has to allow a
pattern that matches the dangerous token, but `sanitize` promises safety
for every config.

The same missing pipeline leaves other orderings undefined. `exact` and
`tokens` already operate on decoded input, and single URLs are explicitly
normalized before policy checking, but:

- For `ping="javascript:x https://ok"`, filtering tokens first can retain
  `https://ok`; checking the original list first removes the attribute.
- A `url` rule is valid on any attribute, but `style` and presentation
  attributes also have CSS-specific treatment. The spec does not say which
  interpretation wins when both apply.
- How a presentation value is parsed, including `!important`, and whether
  property patterns see values before or after URL filtering, are unstated.

**Resolution:** define the value-processing pipeline and the value each
stage receives. After every value transformation, apply the applicable
final-value safety and URL checks to the value actually emitted. Preserve
CSS parsing for CSS URL carriers; do not normalize a whole declaration as
one URL. Keep the documented trusted `$setAttributes` exceptions explicit.

**Acceptance:** the example removes `href`; the `animate` example removes
`attributeName`. Cover token rules on every navigating attribute, with and
without `$urls`, and the `ping` ordering case.

**Dropped claim:** a tab-based scheme-relative bypass is not a spec defect.
Shared URL rules already strip tabs and newlines before classification, and
the implementation rejected the probe.

### S2. Mitigate legacy `select` parsing

**Where:** SPEC "The round-trip check", "Serializer rules", §2.

With `{ removeElements: [] }`, `sanitize` preserves:

```html
<select><xmp><input autofocus onfocus=alert(1)></xmp></select>
```

The current parser treats the `input` text as inert raw text. Re-parsing
that output with parse5 7.1.2 (legacy `select` parsing) produces:

```html
<select></select><input autofocus="" onfocus="alert(1)">
```

Both stages were reproduced; `style` instead of `xmp` behaves likewise.
This is a structural exposure of an event handler, not a browser execution
probe, and it violates the stated protection for older readers. The
built-in safe default is not the configuration used here.

**Resolution:** add a legacy-select mitigation, including when `select` is
itself the fragment context. Removing affected raw-text elements under
`select`, or rejecting output that differs under legacy parsing, are
possible approaches. Validate nested and template cases before choosing the
rule; a modern-parser round trip alone cannot establish legacy safety.

### S3. Remove every executable handler attribute

**Where:** SPEC §2 and event-handler appendix; api.ts `sanitize` comment.

`onbegin`, `onend`, `onrepeat` and `onmousewheel` are absent from the
appendix. An explicit attribute allowlist bypasses `$onAttributes: false`;
the current library keeps `onbegin` on SVG `animate`. Chromium 156
compiled and executed all four attribute handlers in detached-element
event-dispatch probes (`beginEvent`, `endEvent`, `repeatEvent`,
`mousewheel`).

**Resolution:** add these handlers. To make the guarantee hold for unknown
future handlers, remove all null-namespace `on*` attributes in safe mode,
including explicitly listed ones. This deliberately changes the current
`onboarding` exception; update that contract and `removeUnsafe()`
together. A finite appendix cannot guarantee safety in future browsers.

## P2: observable behavior undefined

### S4. Specify the complete parsing environment

**Where:** SPEC "Context" and the round-trip contract; api.ts
`SanitizeOptions.context`; ARCHITECTURE "API contract".

The contract says matching the destination element's kind suffices for
tree equality. Fragment parsing also depends on ancestors and document
mode. Confirmed in Chromium 153:

| Destination | Input | Parsed children |
|---|---|---|
| Detached `div` | `<form><input></form>` | `<form><input></form>` |
| `div` beneath a `form` | Same | `<input>` |
| Standards-mode `div` | `<p>a<table><tbody><tr><td>b</td></tr></tbody></table>` | `p` and `table` are siblings |
| Quirks-mode `div` | Same | `table` remains inside `p` |

The [HTML fragment algorithm](https://html.spec.whatwg.org/multipage/parsing.html#html-fragment-parsing-algorithm)
initializes the form pointer from the nearest `form` ancestor and inherits
the document's mode. The form case is already representable: `context:
'form'` sets the pointer, and its parse matches a `div` beneath a `form`.
It cannot, however, model a table context that also has a form ancestor.
Document mode is not representable: the implementation always parses in
no-quirks mode, and only ARCHITECTURE says so. The blanket "every other
element parses exactly like body" also conflicts with the explicitly
excluded contexts.

**Resolution:** state the synthetic context's document mode, scripting
mode, attributes and ancestry normatively in SPEC. Bound the guarantee to a
standards-mode (or limited-quirks) document and fragment insertion such as
`innerHTML` or `setHTMLUnsafe`; embedding output into a larger HTML source
string is a different parse. Say that a body-like destination with a
`form` ancestor needs `context: 'form'`. Either declare quirks-mode
documents unsupported or add a way to request quirks parsing.

**Acceptance:** the spec gives the outcome, or the unsupported status, for
each row above.

### S5. Make CSS matching serialization normative

**Where:** SPEC `$value` style rules and §4 "Serialization"; api.ts
`StylePolicy.properties`.

```js
{ type: 'style', properties: { opacity: ['1.0'] } }
```

Patterns match the declaration's "canonical re-serialized value", but that
serialization is only informative and "may change". Today numbers keep
their source text, so `opacity:1.0` is kept and `opacity:1.00` is removed
(confirmed in the implementation). A later serializer that normalized
numbers would flip that decision. This changes policy acceptance, not just
output formatting.

Identifier escapes are not affected today: names are decoded and written
with CSSOM's "serialize an identifier", so `color:\72 ed` matches `red`.
But that, like whitespace collapsing, is also only stated informatively.

**Resolution:** make the representation used for matching normative
(numbers as written, identifiers via "serialize an identifier", single
spaces, token separators, function syntax). Presentation serialization may
then vary only where matching decisions stay the same.

**Acceptance:** the spec gives exact match strings for numeric spellings,
identifier escapes, whitespace and functions, and tests pin them.

### S6. Give host lists a scheme model

**Where:** SPEC "$urls", "Host lists".

Entries are described using special-host canonicalization (lowercase,
IDNA, IPv4), while custom schemes with opaque hosts are explicitly allowed.
`foo://WWW.Example.COM/` does not canonicalize its host like an HTTPS URL.
`file://localhost/` has an empty host after parsing.

**Resolution:** define how entries and candidate hosts are compared for
custom schemes and `file`, or explicitly restrict supported host-list
schemes. Preserve the separate explicit-port semantics when defining entry
parsing.

Runtime `URL` dependence is already an explicit design choice; qualify
cross-runtime reproducibility accordingly. No concrete IDNA bypass was
established, so a bundled parser or startup self-test is not justified.

### S7. Specify sanitizer recognition

**Where:** SPEC "Recognizing a sanitizer"; api.ts foreign `get()` errors.

"Carries" a registered symbol does not define the lookup test or marker
value. Calling public `get()` is specified, but recursively treating its
result as `new Sanitizer(result)` leaves self-returning objects and unusual
return values unclear.

Separately, recognition step 3 sends a native brand-check failure to step
5, which skips step 4's `'default'` string and leaves it matching nothing.
The implementation never sends `'default'` to the native getter, so
behavior is correct; only the text is wrong.

**Resolution:** define marker lookup, accepted return values, and whether
the returned value is converted directly as a config dictionary. Reject
malformed marked objects predictably. Document constructor copying as an
addition to the browser API. Continue at step 4 after a native brand
failure, or check for `'default'` before step 3.

The native check assumes the captured global method performs a native
brand check. State that assumption or define behavior for polyfilled
globals. A prototype-chain test is not a native brand check and can reject
genuine cross-realm instances, so it is not a replacement.

### S8. Name the style rule's default URL policy

**Where:** SPEC `StylePolicy.urls`.

"Neither: any scheme but javascript" does not say whether the fallback
includes `{}`'s default `schemeRelative: false`.

**Resolution:** name the fallback policy exactly.

### S9. Define modifier fix-ups for extension data

**Where:** SPEC "Extensions and the modifiers".

Upstream `allowAttribute` removes matching per-element allowed entries when
adding the global entry. Their differing `$value` rules cannot all become
one global rule, so "fix-ups … move entries with their data" is
insufficient.

**Resolution:** define each fix-up's effect on extension data. Wholesale
entry replacement and dropping a rule through `allowAttribute('href')` are
already explicit design choices. Constructor rejection of duplicates and
modifier repair of duplicates are intentionally different; neither
requires making modifiers throw.

### S10. Specify extension validation in remove-list mode

**Where:** SPEC modifiers; api.ts `SanitizerAttribute` and `removeUnsafe`.

Use "attribute remove-list mode" for absence of global `attributes`, and
"element remove-list mode" for absence of `elements`, especially in
`removeUnsafe()`. Say whether ignored `$value` data on removed entries is
still validated, and whether empty extension dictionaries count as
present. The documented no-op returns need no redesign.

**Correction:** upstream `allowAttribute` on an empty `removeAttributes`
list returns **false**, not true as one review originally claimed.

### S11. Specify declarative-shadow-DOM handling

**Where:** SPEC §1 "Not provided" and "Context".

The omission is listed, but the handling of
`<template shadowrootmode="open">` is not explicit. Upstream safe and
unsafe insertion enable declarative shadow roots; legacy insertion does
not.

**Resolution:** specify that these templates remain ordinary templates, if
that is intended, and which consumer insertion APIs the round-trip
guarantee covers. Define this flag separately from sanitization and
scripting modes; adopting the whole upstream Legacy mode is not an
adequate fix.

### S12. Define extension output and equality

**Where:** SPEC `get()` and modifiers.

Define whether omitted extension defaults remain omitted, and the ordering
and deduplication rules not already specified for schemes and host entries.
Preserve `new Sanitizer(s.get())` equivalence; in particular, do not emit
`$onAttributes` with a global attribute allowlist. Define the equality used
for modifier return values, distinguishing entry identity (name and
namespace) from equality of extension payloads.

### S13. Define resource-limit accounting

**Where:** SPEC §3 and "Output".

Clarify whether depth is measured on the emitted tree after unwrapping and
how template contents contribute. The node budget already says **every**
created node, including clones; clarify document and context scaffolding
rather than claiming selected-content clones are excluded. Distinguish
depth truncation from whole-output rejection. The insertion-depth headroom
claim needs an explicit bound on surrounding page depth.

### S14. Specify SVG animation matching and set-attribute identity

**Where:** SPEC `$urls`, `$setAttributes`, §2.

Say whether the animation rule removes `attributeName` or the element, and
define "any prefix" precisely, including malformed and case variants.
Clarify whether only effective allowed `url` rules activate it. Define
replacement identity for set attributes after namespace adjustment.

Trusted set attributes already run last, bypass `$urls` and `$value`, and
are all applied by `sanitizeUnsafe`; this is an explicit exception, not an
unresolved conflict. Cross-reference it in the animation rule and in S1's
pipeline.

## P3: fix the spec text

### S15. Name the structural equality the round trip uses

**Where:** SPEC "The round-trip check".

The spec names `isEqualNode` as the round-trip comparator. DOM equality
does not compare a template's contents, which live in a separate document
fragment (Chromium 153: two templates with different contents are
`isEqualNode`-equal). The implementation does not have this hole:
`src/serialize/match.ts` descends into template contents.

**Resolution:** describe the comparison as structural equality that
recurses into template contents, with the listed exceptions. See
[DOM equality](https://dom.spec.whatwg.org/#concept-node-equals) and
[template contents](https://html.spec.whatwg.org/multipage/scripting.html#template-contents).

### S16. Scope the CSS "browsers agree" invariant

**Where:** SPEC CSS invariants and verification.

Invariant 3 says browsers parse the output to "the same declarations",
checked through `element.style`. But a `color` policy keeps
`color: definitely-not-a-color` (no property grammar is validated), and
Chromium's `element.style` drops it. `color: red; color: blue;` keeps both
declarations, and CSSOM shows only the last. CSSOM is not a lossless view
of the declaration list, so read literally the invariant cannot hold.

The verification already accounts for this: `fuzz/css-oracle.ts` compares
only custom properties and single named colors, and models last-wins and
`!important`.

**Resolution:** keep invariant 1 (syntax round trip). Restate invariant 3
as: for what syntax alone decides (custom properties, importance, which
declaration wins), browsers read the output as our parser does.
Property-grammar validity is out of scope unless the spec adds grammar
validation. See
[CSSOM declaration-block parsing](https://drafts.csswg.org/cssom/#parse-a-css-declaration-block).

### S17. Define extension conversion

**Where:** SPEC extensions "Types"; api.ts extension types.

Name-to-value maps take "plain objects only", but the spec defines neither
"plain" nor which keys are read. The implementation defines both
(`plainRecord` in `src/sanitize/extensions.ts`): a nonenumerable key is
ignored, a null-prototype object is accepted, and an object with another
prototype throws `TypeError`. The spec is also silent on missing required
`allow` or `properties`, `null` and `undefined` members, and whether
property names must be syntactically valid or members of a registry.

**Resolution:** write the implementation's rule into the spec: the plain
object predicate (including cross-realm objects), own enumerable string
keys only, and iteration order (which decides `$setAttributes` order).
Use the incorporated WebIDL rules where they apply. Do not invent a
universal null-to-empty-object rule or symbol-key rejection without an
explicit design decision.

### S18. Separate library errors from user-code exceptions

**Where:** SPEC "Errors" and recognition; api.ts function comments.

The spec says `sanitize` and `sanitizeUnsafe` throw `TypeError` "only for"
a listed set of cases. Getters, proxies and iterators in the options or
config run user code, and the implementation propagates whatever they
throw unchanged (a getter throwing `RangeError` or `42` surfaces as is).
That is the WebIDL behavior and probably right, but it contradicts "only".

The read order of extension members relative to standard members, and
validation of returned foreign configs, are also undocumented. Upstream
safe insertion into `script` returns before configuring the sanitizer, but
WebIDL argument conversion happens before those steps, so "return before
all validation" is too broad.

**Resolution:** state that exceptions thrown by user code during argument
conversion propagate unchanged, and that the `TypeError` list covers only
the library's own rejections. Document member read order and the `script`
early-return boundary, or list the library's different order.
Error-message text need not be contractual. See
[WebIDL dictionary conversion](https://webidl.spec.whatwg.org/#es-dictionary).

### S19. Tighten serializer and script-context wording

**Where:** SPEC output table, contexts and §1 serializer rules; api.ts
`SanitizeOptions.context`.

The `script` row says `sanitizeUnsafe` returns its input as raw script
text. Fragment parsing preprocesses it first: CR and CRLF become LF and
NUL becomes U+FFFD (Chromium 153 does the same). The implementation
returns the parsed text: `'a\rb\r\nc\u0000d'` comes back as `'a\nb\nc�d'`,
while `</script>` and `<!--` are kept verbatim. Say the result is the
parsed script text, after
[input preprocessing](https://html.spec.whatwg.org/multipage/parsing.html#preprocessing-the-input-stream).

Also:

- Limit the namespace-preservation rule to namespace effects if that is
  its intent; "keep it a child there" also suggests insertion-mode checks.
- Distinguish raw text from escaped RCDATA (`textarea`, `title`).
- Replace "nothing removed" with "no sanitizer filtering"; serializer
  restrictions and resource limits still apply.
- Define the leading-LF rule in terms of emitted children.

### S20. Correct upstream algorithm references

**Where:** SPEC specs table, constructor and sanitizing functions.

The pinned HTML source names `configure`, "get a sanitizer config from
options" and "filter and set HTML". Replace the obsolete algorithm names
and link their definitions. State explicitly that sanitization uses the
pinned parser's tree-construction hooks. This is a reference correction,
not permission to choose a post-parse filter.

### S21. Correct examples and API claims

| Location | Correction |
|---|---|
| SPEC §2, navigating URLs | The pinned spec already marks `area.href`, `form.action`, and `input`/`button.formaction` as navigating. Remove the claim that these are WPT-only deviations. |
| SPEC, restrictive-default example | `{ elements: ['p'] }` keeps `data-*` in both call forms: there is no global attribute allowlist. Include `attributes: ['title']` to demonstrate the `dataAttributes` default difference. |
| api.ts, `sanitize` guarantee | Qualify the `javascript:` claim: non-navigating values such as `blockquote.cite` and `title` can retain that text. Executable handlers are covered by S3. |
| SPEC and api.ts, `html` context | `head` and `body` appear only if the sanitizer keeps them. |
| api.ts, `comments` defaults | `new Sanitizer()` uses safe defaults; permissive defaults apply to an explicit config. |
| api.ts, config allow/remove wording | Element and attribute modes are independent; `elements` with `removeAttributes` is valid. |
| api.ts, foreign `get()` errors | Distinguish marked-copy errors from failed native brand checks, which fall through to dictionary conversion. |
| SPEC, deviations introduction | Name/namespace equality follows WPT rather than necessarily making output stricter. Qualify the blanket rationale. |

### S22. Make config-reuse advice preserve defaults

**Where:** api.ts "build a Sanitizer to reuse a config"; SPEC `$value`.

Replacing a per-call dictionary with `new Sanitizer(config)` changes
defaults. Explain this next to the reuse advice. Specify
`dataAttributes: false` only when a global `attributes` list exists;
otherwise the flag is invalid. A constructor example listing `data-src`
needs `dataAttributes: false`. The current restriction is upstream validity
behavior, not justification for allowing `data-*` overrides or changing
`null` semantics.

### S23. Document policy transport

**Where:** SPEC constructor copying and browser-config compatibility.

Send `s.get()` across JSON or worker boundaries, not the class instance;
private state and prototype methods are not a portable config format. Also
state that a browser ignoring `$` keys does **not** enforce those
restrictions, and that native instances cannot recover extension data lost
when a browser constructed them. This warrants documentation, not removal
of native-instance support.

### S24. Scope `$onAttributes` exceptions to the current element

**Where:** SPEC `$onAttributes`.

Replace "no list names" with "neither a global list nor this element's
lists names". A rule on `p` must not exempt `div`'s `onboarding`
attribute. Keep this precise even if safe mode adopts S3's unconditional
removal.

### S25. Define compatibility expectations

**Where:** SPEC "Output stability"; OPEN-QUESTIONS "Deferred".

Distinguish changes to formatting, config meaning and accepted content.
Dropping only bad `srcset` candidates can retain content previously
removed, so it is not automatically non-breaking; make it opt-in or
classify it under an explicit release policy. The review does not
establish that all tightening must be minor or all loosening major.

### S26. Align input types with documented inputs

**Where:** api.ts list types and constructor.

Mutable arrays exclude documented iterable inputs and readonly arrays. The
constructor signature excludes the documented sanitizer-copy argument.
Correct those mismatches. A new canonical return type or extra public type
exports are conveniences, not fixes.

### S27. Smaller corrections

| Location | Action |
|---|---|
| SPEC, string input | List rejection of non-string HTML as a WebIDL deviation and identify affected conformance cases. |
| SPEC, modifier validation | Distinguish argument conversion and extension validation from constructor whole-config validity checks. Modifiers perform upstream fix-ups. |
| SPEC, patterns | Define whether wildcard matching consumes UTF-16 code units or code points. Qualify the complexity claim in terms of both pattern and input length. |
| SPEC and api.ts, scheme-relative URLs | Replace the invalid base `https:` with a concrete HTTPS base such as `https://invalid/`. |
| SPEC, constructor | State that `undefined`, like an omitted argument, selects the safe default. |

## Optional hardening

### S28. Reject unknown extension keys

Unknown keys are explicitly ignored today; this is not unspecified
behavior. Nevertheless, `$url` instead of `$urls`, or `scheme` instead of
`schemes`, silently omits a restriction, and TypeScript cannot catch every
variable, spread or JSON case.

Consider rejecting unknown `$` keys and unknown extension-policy members,
while preserving upstream handling of standard dictionaries. This changes
documented compatibility behavior and needs a deliberate decision,
including treatment of members belonging to other `ValueRule` variants. It
is not a prerequisite for conforming to today's spec.

## Verification notes

Browser experiments ran on detached elements in HeadlessChrome 156 on
macOS and were re-run in Chromium 153 on Linux with the same results.
Firefox and WebKit were not tested. The legacy-select reparse (S2) used
parse5 7.1.2. S1, S2 and S3 were reproduced against `src/` on current
`main` on 2026-10-26.

## Recommended resolution order

1. Fix and specify final-value safety checks (S1), the legacy-select
   mitigation (S2) and unconditional handler removal (S3).
2. Define the supported destination environment (S4) and normative CSS
   matching (S5).
3. Resolve the remaining P2 findings (S6–S14).
4. Bring the spec text in line with the code (S15–S27).
5. Decide on S28.
6. Turn each acceptance case into tests before coding.
