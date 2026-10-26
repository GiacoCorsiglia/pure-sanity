# Adversarial specification review

Reviewed 2026-10-25. Scope: [SPEC.md](SPEC.md) and the normative declarations
and comments in [src/api.ts](../src/api.ts). No implementation or existing
tests were reviewed or executed. Three independent reviewers covered the
contract, HTML security, and extensions/resources; findings were
cross-examined and consolidated.

**Resolve the security-ordering, context, and comparison contracts before
the rewrite.** The remaining findings affect deterministic behavior or
make stated guarantees impossible to satisfy.

These are specification findings, not demonstrated vulnerabilities in the
current implementation. References use the reviewed files' line numbers.
Proposed resolutions below are recommendations, not approved spec changes.

## Findings

| ID | Priority | Finding | Evidence |
|---|---|---|---|
| R1 | P1 | Value transformations can invalidate earlier safety checks | Missing operation order; concrete transformation |
| R2 | P1 | A context tag does not determine the destination parse | Standard and browser counterexamples |
| R3 | P1 | `isEqualNode` omits template contents | Standard and browser counterexample |
| R4 | P2 | CSS token preservation conflicts with CSSOM equality | Browser counterexample |
| R5 | P2 | CSS policy decisions depend on unspecified serialization | Competing conforming representations |
| R6 | P2 | Native recognition skips `'default'` | Contradictory algorithm branches |
| R7 | P2 | Script passthrough conflicts with mandatory parsing | Browser counterexample |
| R8 | P2 | Extension map conversion is incomplete | Competing interpretations |

P1 means a security boundary or its verification contract needs resolution;
it does not imply a reproduced exploit. P2 means observable behavior cannot
be implemented consistently as written.

### R1. Check safety after value transformations

**Clauses:** SPEC 409–432 (`$value` composition), 620–628 (JavaScript URL
removal); api.ts `sanitize` promises no JavaScript URLs.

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
```

The original value is relative. The token rule produces
`javascript:alert(1)`. The spec imports the standard safety checks and adds
value rules without ordering them or requiring a final recheck. Checking
the original value and then applying the extension violates the final
safety promise. Tree round-trip equality cannot detect this: the dangerous
attribute can serialize and reparse unchanged.

This establishes a missing composition rule, not an observed library
bypass. An implementer can infer the required outcome from the global
promise, but the algorithm should state it.

**Resolution:** define the value-processing pipeline. After every value
transformation, apply the applicable final-value safety and URL checks.
Keep the documented trusted `$setAttributes` exceptions explicit.

**Acceptance:** the example removes `href`. Cover token rules on other
navigating attributes, with and without `$urls`, and ensure URL policy
checks inspect the value actually emitted.

### R2. Specify the complete parsing environment

**Clauses:** SPEC 143–145, 223–250; api.ts `SanitizeOptions.context`.

The contract says matching the destination element's kind suffices for
tree equality. Fragment parsing also depends on ancestors and document
mode. In Chromium 156:

| Destination | Input | Parsed children |
|---|---|---|
| Detached `div` | `<form><input></form>` | `<form><input></form>` |
| `div` beneath a `form` | Same | `<input>` |
| Standards-mode `div` | `<p>a<table><tbody><tr><td>b</td></tr></tbody></table>` | `p` and `table` are siblings |
| Quirks-mode `div` | Same | `table` remains inside `p` |

The [HTML fragment algorithm](https://html.spec.whatwg.org/multipage/parsing.html#html-fragment-parsing-algorithm)
inherits document mode and initializes the form pointer from the context's
ancestors. Neither is represented by `context: 'body'`. The synthetic
document's mode is also unspecified.

**Resolution:** define a detached, standards-mode synthetic context and
state the destination preconditions under which equality holds. If form
ancestry or quirks documents must be supported, represent that state in the
API. Limit the guarantee to a specified fragment-insertion operation;
embedding output into a larger HTML source string is a different parse.

**Acceptance:** specify outcomes for both tables above, including whether
each destination is supported. Test destination parsing independently of
the library's parser.

### R3. Compare template contents explicitly

**Clauses:** SPEC 208–211, 555–562.

The round-trip comparator is `isEqualNode`, with listed exceptions. DOM
equality compares child nodes; a template's contents live in a separate
document fragment. Chromium 156 confirms:

```js
const first = document.createElement('template');
const second = document.createElement('template');
first.innerHTML = '<b>one</b>';
second.innerHTML = '<i>two</i>';

first.isEqualNode(second);                 // true
first.content.isEqualNode(second.content); // false
```

The same omission occurs when comparing ancestors containing these
templates. Thus the stated comparator can approve unequal serialized
content. No exploit or sanitizer failure is claimed.

**Resolution:** define structural equality that recursively compares
template contents, including nested templates, in addition to ordinary
children. Apply only the explicitly listed normalization exceptions.

**Acceptance:** different template contents fail comparison; equal
contents pass; differences inside nested templates fail.

Sources: [DOM equality](https://dom.spec.whatwg.org/#concept-node-equals),
[template contents](https://html.spec.whatwg.org/multipage/scripting.html#template-contents).

### R4. Separate CSS syntax equality from CSSOM behavior

**Clauses:** SPEC 445–455, 689–716, 730–738.

A style policy allowing `color` accepts the generic declaration
`color: definitely-not-a-color`. None of the specified filters rejects it:
property-value grammar validation is absent. Token round-trip preservation
requires keeping its value. Yet Chromium 156 returns an empty `cssText`
when that string is assigned to a style attribute.

Likewise, `color: red; color: blue;` contains two syntax declarations, but
CSSOM readback returns only `color: blue;`. CSSOM is not a lossless view of
the token-level declaration list.

**Resolution:** retain syntax round-trip equality as a separate invariant.
Define browser comparison in terms of each browser's supported, parsed
CSSOM result before versus after serialization. Do not require CSSOM to
equal the original token list. Alternatively, specify property grammar
validation and its supported property/version set.

**Acceptance:** cover invalid values, duplicate declarations, shorthands,
unknown properties, and browser-specific properties with separate syntax
and browser expectations.

Source: [CSSOM declaration-block parsing](https://drafts.csswg.org/cssom/#parse-a-css-declaration-block).

### R5. Pin the representation used for CSS pattern matching

**Clauses:** SPEC 452–453, 724–750, 769–775; api.ts `StylePolicy.properties`.

```js
{ type: 'style', properties: { opacity: ['1.0'] } }
```

For `opacity:1.0`, a serializer emitting `1.0` retains the declaration;
one emitting `1.00` rejects it. Both spellings preserve numeric value and
number-token type. The source-preserving numeric rule is informative,
while exact serialization is expressly allowed to vary.

This changes policy acceptance, not just output formatting. The same
problem applies to equivalent identifier escapes.

**Resolution:** specify a stable canonical representation for matching.
Presentation serialization may vary only if matching decisions remain
unchanged. Alternatively, make the entire canonical serializer normative.

**Acceptance:** publish exact match strings for numeric spellings,
identifier escapes, whitespace, and functions; require stable retention
decisions across serializer changes.

### R6. Continue native-brand failures at step 4

**Clauses:** SPEC 119–120, 150–155, 197–205.

In a runtime exposing native `Sanitizer`, the recognition algorithm tries
the captured native getter. Its brand failure explicitly jumps to step 5,
skipping step 4's `'default'` recognition. Step 5 accepts objects or
`null`, contradicting the constructor and options table.

**Resolution:** continue at step 4 after native-brand failure.

**Acceptance:** `new Sanitizer('default')` and both functions with
`sanitizer: 'default'` behave identically with and without a native
`Sanitizer`. Real native instances still copy their configuration.

### R7. Promise parsed script text, not unchanged input

**Clauses:** SPEC 143–148, 250; api.ts `SanitizeOptions.context`.

The script row says `sanitizeUnsafe` returns its input as raw script text,
but the general contract requires HTML fragment parsing. That parsing
normalizes CR/CRLF and replaces NUL in script data. Chromium 156:

```js
const script = document.createElement('script');
script.innerHTML = 'a\rb\r\nc\u0000d';
script.innerHTML === 'a\nb\nc\uFFFDd'; // true
```

**Resolution:** say that the result contains parsed script text, subject
to input preprocessing and applicable serialization rules. If verbatim
passthrough is intended, define it as an explicit parsing exception.

**Acceptance:** give exact outputs for CR, CRLF, NUL, `</script>`, and
`<!--`, alongside the safe function's empty result.

Source: [HTML input preprocessing](https://html.spec.whatwg.org/multipage/parsing.html#preprocessing-the-input-stream).

### R8. Define extension map conversion

**Clauses:** SPEC 110–116, 278–282, 327–332, 479–486.

```js
const schemes = Object.defineProperty({}, 'https', { value: true });
// With $urls: { schemes }, are HTTPS URLs allowed?
```

This is a plain object with a nonenumerable key. The spec does not say
whether map enumeration includes that key. Its general dictionary rule
reads inherited members, while record conversion normally reads enumerable
own properties. Null-prototype and cross-realm plain objects are also
undefined, as is symbol-key handling.

**Resolution:** define the plain-object predicate and map conversion,
including property selection and iteration order. Reference
[WebIDL record conversion](https://webidl.spec.whatwg.org/#es-record)
with explicit deviations where needed.

**Acceptance:** cover ordinary, null-prototype, and cross-realm maps;
inherited, nonenumerable, and symbol keys; normalized duplicate keys;
and observable ordering of forced attributes.

## Remaining decisions and verification limits

- **Resource guarantees:** SPEC 659–671 specifies a node cap but claims a
  processing-time bound. Text length, attribute length, config processing,
  and output expansion are not bounded by node count. For example, a short
  `<p>` input can receive an arbitrarily long configured `title` through
  `$setAttributes`. Narrow the guarantee to the specified node/depth caps,
  or define additional work/output limits. The acknowledged superlinear
  parser case was not investigated.
- **Exception propagation:** getters, proxies, and iterators can throw
  arbitrary values during conversion. State whether those propagate or
  become `TypeError`; distinguish them from content rejection. See
  [WebIDL dictionary conversion](https://webidl.spec.whatwg.org/#es-dictionary).
- **Browser envelope:** name supported versions and insertion mechanisms.
  Same-parser round-trip equality does not establish agreement with every
  older or newer browser. In particular, the `select` context's stated
  suppression of `input` did not match the Chromium 156 probe. Resolve
  against the pinned HTML revision before classifying this as a spec bug
  or browser divergence.
- **Safety scope:** explicitly distinguish script-execution protection
  from network confinement, CSS effects, DOM clobbering, and behavior of
  application-defined custom elements. Trusted config values and ambient
  page code/styles need stated assumptions. No new vulnerability is
  asserted in these areas.

Browser experiments used detached elements in HeadlessChrome
156.0.0.0 on macOS. No payload was executed or attached to a live document.
Firefox and WebKit were not tested. Primary living standards were checked,
but the pinned HTML/CSS commit snapshots were not retrieved; findings
requiring revision-specific verification remain qualified above. Existing
conformance claims, WPT coverage, and performance claims were not audited.

## Recommended resolution order

1. Define the trust boundary and supported destination environment (R2).
2. Define final-value safety checks and structural equality (R1, R3).
3. Separate CSS syntax, matching, and browser guarantees (R4, R5).
4. Resolve recognition, script text, and map conversion (R6–R8).
5. Turn each acceptance case into rewrite requirements before coding.

No spec, public declarations, or implementation files were changed by this
review.
