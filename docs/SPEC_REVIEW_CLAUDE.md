# Review of docs/SPEC.md

Reassessed against `docs/SPEC.md`, normative `src/api.ts`,
`docs/OPEN-QUESTIONS.md`, vendored WPT, and
[WHATWG HTML at de953a7](https://github.com/whatwg/html/blob/de953a7/source).
Implementation probes establish examples, not the contract for the rewrite.
Original finding IDs are retained; gaps reflect removed findings. Prior
reviewer reports were not committed and are not used as evidence here.

## Security fixes

### B-1. Legacy `select` parsing exposes raw text as markup

**Where:** SPEC, "The round-trip check", "Serializer rules", §2.

With `{ removeElements: [] }`, `sanitize` preserves:

```html
<select><xmp><input autofocus onfocus=alert(1)></xmp></select>
```

The current parser checks the `input` text as inert raw text. Re-parsing
that output with parse5 7.1.2 produces:

```html
<select></select><input autofocus="" onfocus="alert(1)">
```

Both stages were reproduced; `style` instead of `xmp` behaves likewise.
This is a structural exposure of an event handler, not a browser execution
probe. It violates the stated protection for older readers. The built-in
safe default is not the configuration used in this example.

**Action:** Add a legacy-select mitigation, including when `select` is
itself the fragment context. Removing affected raw-text elements under
`select`, or rejecting output that differs under legacy parsing, are
possible approaches. Validate nested and template cases before choosing the
rule; a modern-parser round trip alone cannot establish legacy safety.

### M-1. The handler appendix misses executable attributes

**Where:** SPEC §2 and event-handler appendix; api.ts `sanitize` comment.

`onbegin`, `onend`, `onrepeat` and `onmousewheel` are absent. An explicit
attribute allowlist bypasses `$onAttributes: false`; the current library
retains `onbegin` on SVG `animate`. Chromium 156 compiled and executed all
four attribute handlers in detached-element event-dispatch probes
(`beginEvent`, `endEvent`, `repeatEvent`, `mousewheel`).

**Action:** Add these handlers. To support the stronger guarantee for
unknown future handlers, remove all null-namespace `on*` attributes in safe
mode, including explicitly listed ones. This deliberately changes the
current `onboarding` exception; update that contract and `removeUnsafe()`
together. A finite appendix cannot guarantee safety in future browsers.

## Contract gaps and contradictions

### B-2. Define composition of attribute filters

**Where:** SPEC, shared URL rules, `$urls`, `$value`.

`exact` and `tokens` already operate on decoded input, and single URLs are
explicitly normalized before policy checking. What remains unclear is the
order between token filtering, list URL checks and CSS filtering:

- For `ping="javascript:x https://ok"`, filtering tokens first can retain
  `https://ok`; checking the original list first removes the attribute.
- A `url` rule is valid on any attribute, but `style` and presentation
  attributes also have CSS-specific treatment. Specify which interpretation
  wins when both apply.
- Specify how a presentation value is parsed, including `!important`, and
  whether property patterns see values before or after URL filtering.

**Action:** Define the pipeline and the value each stage receives. Preserve
CSS parsing for CSS URL carriers; do not normalize a whole declaration as
one URL. The earlier claimed tab-based scheme-relative bypass is not an
established spec defect: shared URL rules already strip tabs/newlines
before classification, and the current implementation rejected the probe.

### B-3. CSS pattern matching needs a normative serialization

**Where:** SPEC, `$value` style rules and §4 "Serialization".

Patterns match the canonical serialized value, but its spelling is declared
informative and changeable. `width: 1.00px` can match `['1.00px']` in one
conforming serialization and fail in another that emits `1.0px`.

**Action:** Specify the value serialization used for matching, including
numbers, escaping, whitespace and token separators. Distinguish that
contract from output formatting that may change.

### B-4. Host canonicalization needs a scheme model

**Where:** SPEC, "$urls", "Host lists".

Entries are described using special-host canonicalization (lowercase,
IDNA, IPv4), while custom schemes with opaque hosts are explicitly allowed.
`foo://WWW.Example.COM/` does not canonicalize its host like an HTTPS URL.
`file://localhost/` also has an empty host after parsing.

**Action:** Define how entries and candidate hosts are compared for custom
schemes and `file`, or explicitly restrict supported host-list schemes.
Preserve the separate explicit-port semantics when defining entry parsing.

Runtime `URL` dependence is already an explicit design choice, not a
missing pin. Qualify cross-runtime reproducibility accordingly. No concrete
IDNA bypass was established; a bundled parser or startup self-test is not
justified by the evidence in this review.

### B-6. Specify the cross-copy recognition protocol

**Where:** SPEC, "Recognizing a sanitizer".

"Carries" a registered symbol does not define the lookup test or marker
value. Calling public `get()` is specified, but recursively treating its
result as `new Sanitizer(result)` leaves self-returning objects and unusual
return values unclear.

**Action:** Define marker lookup, accepted return values, and whether the
returned value is converted directly as a config dictionary. Reject
malformed marked objects predictably. Document constructor copying as an
addition to the browser API.

The native check also assumes the captured global method performs a native
brand check. State that assumption or define behavior for polyfilled globals.
A prototype-chain test is not a native brand check and can reject genuine
cross-realm instances; it is not a sufficient replacement.

### M-3. Clarify the style rule's default URL policy

**Where:** SPEC, `StylePolicy.urls`.

"Neither: any scheme but javascript" does not explicitly say whether the
fallback includes `{}`'s default `schemeRelative: false`.

**Action:** Name the fallback policy exactly.

### M-4. Modifier fix-ups cannot promise to move extension data

**Where:** SPEC, "Extensions and the modifiers".

Upstream `allowAttribute` removes matching per-element allowed entries when
adding the global entry. Their differing `$value` rules cannot all become
one global rule. "Fix-ups … move entries with their data" is therefore
insufficient.

**Action:** Define each fix-up's effect on extension data. Wholesale entry
replacement and dropping a rule through `allowAttribute('href')` are
already explicit design choices. Constructor rejection of duplicates and
modifier repair of duplicates are intentionally different operations;
neither requires making modifiers throw.

### M-5. Specify extension validation in remove-list mode

**Where:** SPEC, modifiers; api.ts `SanitizerAttribute` and `removeUnsafe`.

Use "attribute remove-list mode" for absence of global `attributes`, and
"element remove-list mode" for absence of `elements`, especially in
`removeUnsafe()`. Say whether ignored `$value` data on removed entries is
still validated, and whether empty extension dictionaries count as present.

The documented no-op returns need no redesign. Upstream `allowAttribute`
on an empty `removeAttributes` list returns **false**, not true as the
original review claimed.

### M-6. Correct upstream algorithm references

**Where:** SPEC, specs table, constructor and sanitizing functions.

The pinned HTML source names `configure`, "get a sanitizer config from
options" and "filter and set HTML". Replace the obsolete algorithm names
and link their definitions. Explicitly state that sanitization uses the
pinned parser's tree-construction hooks. The general incorporation of the
pinned spec already selects that model; this is a reference correction,
not permission to choose a post-parse filter.

### M-7. State fragment-context assumptions

**Where:** SPEC, "Context"; ARCHITECTURE, "API contract".

The context's no-quirks document, attributes and ancestors are only specified
in ARCHITECTURE. Quirks mode and a form ancestor affect fragment parsing.
The blanket "every other element parses exactly like body" also conflicts
with the explicitly excluded contexts.

**Action:** State the synthetic context's document mode, scripting mode,
attributes and ancestry normatively. Bound the insertion guarantee to those
conditions. A `form` context can model the form pointer for an ordinary
body-like target inside a form; it cannot replace a table context that also
has a form ancestor.

### M-8. Specify declarative-shadow-DOM parsing and insertion limits

**Where:** SPEC §1 "Not provided" and "Context".

The omission is already listed, but the handling of
`<template shadowrootmode="open">` is not explicit. Upstream safe/unsafe
insertion enables declarative shadow roots; legacy insertion does not.

**Action:** Specify that these templates remain ordinary templates, if
that is intended, and which consumer insertion APIs the round-trip guarantee
covers. Define this flag separately from sanitization and scripting modes;
selecting the entire upstream Legacy mode is not an adequate fix.

### M-9. Correct examples and API claims

| Location | Correction |
|---|---|
| SPEC §2, navigating URLs | The pinned spec already marks `area.href`, `form.action`, and `input`/`button.formaction` as navigating. Remove the claim that these are WPT-only deviations. |
| SPEC, restrictive-default example | `{ elements: ['p'] }` keeps `data-*` in both call forms: there is no global attribute allowlist. Include `attributes: ['title']` to demonstrate the `dataAttributes` default difference. |
| api.ts, `sanitize` guarantee | Qualify the `javascript:` claim: non-navigating values such as `blockquote.cite` and `title` can retain that text. Address executable handlers through M-1. |
| SPEC and api.ts, `html` context | `head` and `body` appear only if the sanitizer keeps them. |
| api.ts, `comments` defaults | `new Sanitizer()` uses safe defaults; permissive defaults apply to an explicit config. |
| api.ts, config allow/remove wording | Element and attribute modes are independent; `elements` with `removeAttributes` is valid. |
| api.ts, foreign `get()` errors | Distinguish marked-copy errors from failed native brand checks, which fall through to dictionary conversion. |
| SPEC, deviations introduction | Name/namespace equality follows WPT rather than necessarily making output stricter. Qualify the blanket rationale. |

### M-10. Make config-reuse advice preserve defaults

**Where:** api.ts, "build a Sanitizer to reuse a config"; SPEC `$value`.

Replacing a per-call dictionary with `new Sanitizer(config)` changes defaults.
Explain this next to the reuse advice. Only specify `dataAttributes: false`
when a global `attributes` list exists; otherwise that flag is invalid.

A constructor example listing `data-src` needs `dataAttributes: false`.
The current restriction is upstream validity behavior, not justification
for allowing `data-*` overrides or changing `null` semantics.

### M-11. Document policy transport

**Where:** SPEC, constructor copying and browser-config compatibility.

Send `s.get()` across JSON/worker boundaries, not the class instance.
Private state and prototype methods are not a portable config format.
Also state that a browser ignoring `$` keys does **not** enforce those
restrictions. Native instances cannot recover extension data already lost
when a browser constructed them. This warrants documentation, not removal
of native-instance support.

### M-12. Define extension output and equality

**Where:** SPEC, `get()` and modifiers.

Define whether omitted extension defaults remain omitted, and the ordering
and deduplication rules not already specified for schemes and host entries.
Preserve `new Sanitizer(s.get())` equivalence; in particular, do not emit
`$onAttributes` with a global attribute allowlist. Define equality used for
modifier return values, distinguishing entry identity (name/namespace)
from equality of extension payloads.

### M-13. Complete extension conversion rules

**Where:** SPEC, extensions "Types"; api.ts extension types.

Specify missing required `allow`/`properties`, `null`, `undefined`,
plain-object recognition across realms, and map property enumeration.
Define whether property names are syntactically valid names or members of
a registry. Use the incorporated WebIDL rules where they already apply;
do not invent a universal null-to-empty-object rule or symbol-key rejection
without an explicit design decision.

### M-14. Clarify errors and conversion order

**Where:** SPEC, "Errors" and recognition; api.ts function comments.

Distinguish library validation errors from exceptions thrown by caller
getters and iterators. Document the read order of extension members relative
to standard members, and validation of returned foreign configs.

Upstream safe insertion into `script` returns before configuring the
sanitizer, but WebIDL argument conversion happens before those algorithm
steps. Specify that distinction or list the library's different order;
"return before all validation" is too broad. Error-message text need not
be contractual.

### M-15. Define resource-limit accounting

**Where:** SPEC §3 and "Output".

Clarify whether depth is measured on the emitted tree after unwrapping and
how template contents contribute. The node budget already says **every**
created node, including clones; clarify document/context scaffolding rather
than claiming selected-content clones are excluded. Distinguish depth
truncation from whole-output rejection. The insertion-depth headroom claim
needs an explicit bound on surrounding page depth.

### M-16. Specify SVG animation matching and set-attribute identity

**Where:** SPEC, `$urls`, `$setAttributes`, §2.

Say whether the animation rule removes `attributeName` or the element,
and define "any prefix" precisely, including malformed and case variants.
Clarify whether only effective allowed `url` rules activate it. Define
replacement identity for set attributes after namespace adjustment.

Trusted set attributes already run last, bypass `$urls`/`$value`, and are
all applied by `sanitizeUnsafe`; this is an explicit exception, not an
unresolved policy conflict. Cross-reference it in the animation rule.

### M-17. Tighten serializer wording

**Where:** SPEC, output table, contexts and §1 serializer rules.

- Limit the namespace-preservation rule to namespace effects if that is its
  intent; "keep it a child there" also suggests insertion-mode checks.
- Explicitly distinguish raw text from escaped RCDATA (`textarea`, `title`).
- Say that script-context input still undergoes HTML preprocessing.
- Replace "nothing removed" with "no sanitizer filtering"; serializer
  restrictions and resource limits still apply.
- Define the leading-LF rule in terms of emitted children.

### M-18. Scope `$onAttributes` exceptions to the current element

**Where:** SPEC, `$onAttributes`.

Replace "no list names" with "neither a global list nor this element's
lists names". A rule on `p` must not exempt `div`'s `onboarding` attribute.
Keep this precise even if safe mode adopts M-1's unconditional removal.

### M-19. Define compatibility expectations

**Where:** SPEC, "Output stability"; OPEN-QUESTIONS, "Deferred".

Distinguish changes to formatting, config meaning and accepted content.
Dropping only bad `srcset` candidates can retain content previously removed;
it is not automatically non-breaking. Make that change opt-in or classify
it under an explicit release policy. The review does not establish that
all tightening must be minor or that all loosening must be major.

### M-20. Align input types with documented inputs

**Where:** api.ts list types and constructor.

Mutable arrays exclude documented iterable inputs and readonly arrays.
The constructor signature excludes the documented sanitizer-copy argument.
Correct those mismatches. A new canonical return type or additional public
type exports are conveniences, not necessary fixes to these defects.

## Smaller corrections

| ID | Location | Action |
|---|---|---|
| m-1 | SPEC, string input | List rejection of non-string HTML as a WebIDL deviation and identify affected conformance cases. |
| m-2 | SPEC, modifier validation | Distinguish argument conversion/extension validation from constructor whole-config validity checks. Modifiers perform upstream fix-ups. |
| m-7 | SPEC, patterns | Define whether wildcard matching consumes UTF-16 code units or code points. Qualify the complexity claim in terms of both pattern and input length. |
| m-8 | SPEC and api.ts, scheme-relative URLs | Replace the invalid base `https:` with a concrete HTTPS base such as `https://invalid/`. |
| m-16 | SPEC, constructor | State explicitly that `undefined`, like an omitted argument, selects the safe default. |

## Optional hardening

### B-5. Reject unknown extension keys to catch policy typos

Unknown keys are explicitly ignored today; this is not unspecified behavior.
Nevertheless, `$url` instead of `$urls`, or `scheme` instead of `schemes`,
can silently omit a restriction. TypeScript cannot catch all variable,
spread or JSON cases.

Consider rejecting unknown `$` keys and unknown extension-policy members,
while preserving upstream handling of standard dictionaries. This changes
the documented compatibility behavior and needs a deliberate decision,
including treatment of members belonging to other `ValueRule` variants.
It is not a prerequisite for an implementation to conform to today's spec.
