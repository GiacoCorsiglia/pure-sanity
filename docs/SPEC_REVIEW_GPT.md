# Adversarial specification review

Reviewed 2026-10-25. Scope: [SPEC.md](SPEC.md) and the normative declarations
and comments in [src/api.ts](../src/api.ts). Three independent reviewers
covered the contract, HTML security, and extensions/resources; findings were
cross-examined and consolidated.

Triaged 2026-10-26: every finding below was checked against the current
implementation (by running `src/` under Node) and its browser claims were
re-run in Chromium 153. Findings that were not worth acting on were removed;
inaccurate claims were corrected in place.

**Fix R1 first: it is a reproduced bypass of `sanitize`'s no-`javascript:`
guarantee, not only a spec gap.** R2 and R5 leave observable behavior
undefined. The rest are places where the code already does something
reasonable and the spec text lags it.

References use SPEC.md's line numbers. Proposed resolutions are
recommendations, not approved spec changes.

## Findings

| ID | Priority | Finding | Evidence |
|---|---|---|---|
| R1 | P1 | Value transformations can invalidate earlier safety checks | Reproduced in the implementation |
| R2 | P2 | A context tag does not determine the destination parse | Standard and browser counterexamples |
| R5 | P2 | CSS policy decisions depend on informative serialization | Reproduced in the implementation |
| R3 | P3 | Spec names `isEqualNode`, which omits template contents | Code already compares them |
| R4 | P3 | CSS "browsers agree" invariant is stated against CSSOM | Oracle already scopes the comparison |
| R6 | P3 | Native recognition text skips `'default'` | Code is correct |
| R7 | P3 | Script context promises unchanged input | Code returns parsed text |
| R8 | P3 | Extension map conversion is undefined | Code defines it; spec doesn't |
| R9 | P3 | "Throws `TypeError` only for" ignores user-code exceptions | Code propagates them |

P1: a security guarantee is violated by the current code. P2: observable
behavior cannot be implemented consistently from the spec as written. P3:
the code is reasonable, but the spec text is wrong or silent; fix the text.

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
attribute serializes and reparses unchanged.

The config has to allow a pattern that matches the dangerous token, but
`sanitize` promises safety for every config.

**Resolution:** define the value-processing pipeline. After every value
transformation, apply the applicable final-value safety and URL checks to
the value actually emitted. Keep the documented trusted `$setAttributes`
exceptions explicit.

**Acceptance:** the example removes `href`; the `animate` example removes
`attributeName`. Cover token rules on every navigating attribute, with and
without `$urls`.

### R2. Specify the complete parsing environment

**Clauses:** SPEC 143–145, 223–250; api.ts `SanitizeOptions.context`.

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
The spec just never tells users to pick it for a destination that merely
has a `form` ancestor. Document mode is not representable: the
implementation always parses in no-quirks mode, and the spec doesn't say so.

**Resolution:** state that the guarantee assumes a standards-mode (or
limited-quirks) document and fragment insertion such as `innerHTML` or
`setHTMLUnsafe`; embedding output into a larger HTML source string is a
different parse. Say that a destination with a `form` ancestor needs
`context: 'form'`. Either declare quirks-mode documents unsupported or add
a way to request quirks parsing.

**Acceptance:** the spec gives the outcome, or the unsupported status, for
each row above.

### R5. Pin the representation used for CSS pattern matching

**Clauses:** SPEC 452–453, 724–756, 770–777; api.ts `StylePolicy.properties`.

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
spaces, function syntax). Presentation serialization may then vary only
where matching decisions stay the same.

**Acceptance:** the spec gives exact match strings for numeric spellings,
identifier escapes, whitespace, and functions, and tests pin them.

### R3. Name the structural equality the round-trip check uses

**Clauses:** SPEC 208–211, 555–562.

The spec names `isEqualNode` as the round-trip comparator. DOM equality
does not compare a template's contents, which live in a separate document
fragment (Chromium 153: two templates with different contents are
`isEqualNode`-equal). The implementation does not have this hole:
`src/serialize/match.ts` descends into template contents. Only the spec's
description is wrong.

**Resolution:** describe the comparison as structural equality that
recurses into template contents, with the listed exceptions.

Sources: [DOM equality](https://dom.spec.whatwg.org/#concept-node-equals),
[template contents](https://html.spec.whatwg.org/multipage/scripting.html#template-contents).

### R4. Scope the CSS "browsers agree" invariant

**Clauses:** SPEC 445–455, 689–716, 730–738.

Invariant 3 says browsers parse the output to "the same declarations",
checked through `element.style`. But a `color` policy keeps
`color: definitely-not-a-color` (no property grammar is validated), and
Chromium's `element.style` drops it. `color: red; color: blue;` keeps both
declarations, and CSSOM shows only the last. CSSOM is not a lossless view
of the declaration list, so read literally the invariant cannot hold.

The verification already accounts for this: `fuzz/css-oracle.ts` compares
only custom properties and single named colors, and models last-wins and
`!important`. The spec should say what the oracle does.

**Resolution:** keep invariant 1 (syntax round trip) as is. Restate
invariant 3 as: for what syntax alone decides (custom properties,
importance, which declaration wins), browsers read the output as our
parser does. Property-grammar validity is out of scope unless the spec
adds grammar validation.

Source: [CSSOM declaration-block parsing](https://drafts.csswg.org/cssom/#parse-a-css-declaration-block).

### R6. Fix the native-brand failure branch

**Clauses:** SPEC 119–120, 150–155, 197–205.

Recognition step 3 says a native brand-check failure goes to step 5, which
skips step 4's `'default'` string and leaves it matching nothing. The
implementation never sends `'default'` to the native getter, so behavior is
correct; only the text is wrong.

**Resolution:** continue at step 4 after a native brand failure, or check
for `'default'` before step 3.

### R7. Promise parsed script text, not unchanged input

**Clauses:** SPEC 143–148, 250; api.ts `SanitizeOptions.context`.

The `script` row says `sanitizeUnsafe` returns its input as raw script
text. Fragment parsing preprocesses it first: CR and CRLF become LF and NUL
becomes U+FFFD (Chromium 153 does the same). The implementation returns
the parsed text: `'a\rb\r\nc\u0000d'` comes back as `'a\nb\nc�d'`,
while `</script>` and `<!--` are kept verbatim.

**Resolution:** say the result is the parsed script text, after input
preprocessing.

Source: [HTML input preprocessing](https://html.spec.whatwg.org/multipage/parsing.html#preprocessing-the-input-stream).

### R8. Define extension map conversion

**Clauses:** SPEC 110–116, 278–282, 327–332, 479–486.

Name → value maps take "plain objects only", but the spec defines neither
"plain" nor which keys are read. The implementation does define both
(`plainRecord` in `src/sanitize/extensions.ts`): a nonenumerable key is
ignored, a null-prototype object is accepted, and an object with another
prototype throws `TypeError`. Cross-realm objects and symbol keys are not
specified either.

**Resolution:** write the implementation's rule into the spec: the plain
object predicate (including cross-realm objects), own enumerable string
keys only, and iteration order (which decides `$setAttributes` order).

### R9. Say what happens when user code throws during conversion

**Clauses:** SPEC 110–116, 170–181.

The spec says `sanitize` and `sanitizeUnsafe` throw `TypeError` "only for"
a listed set of cases. Getters, proxies and iterators in the options or
config run user code, and the implementation propagates whatever they
throw unchanged (a getter throwing `RangeError` or `42` surfaces as is).
That is the WebIDL behavior and probably right, but it contradicts "only".

**Resolution:** state that exceptions thrown by user code during argument
conversion propagate unchanged, and that the `TypeError` list covers only
the library's own rejections.
See [WebIDL dictionary conversion](https://webidl.spec.whatwg.org/#es-dictionary).

## Verification notes

The original review ran its browser experiments on detached elements in
HeadlessChrome 156 on macOS; the triage re-ran them in Chromium 153 on
Linux with the same results. Firefox and WebKit were not tested.

## Recommended resolution order

1. Fix and specify final-value safety checks (R1).
2. Define the supported destination environment (R2).
3. Make CSS matching normative (R5).
4. Bring the spec text in line with the code (R3, R4, R6–R9).
5. Turn each acceptance case into tests before coding.
