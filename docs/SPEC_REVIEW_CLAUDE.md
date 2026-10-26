# Adversarial review of docs/SPEC.md

Reviewed: `docs/SPEC.md`, `src/api.ts` (normative per SPEC.md:72-82) and
`docs/OPEN-QUESTIONS.md`, as of 2026-10-26. `docs/GATES.md` and
`docs/ARCHITECTURE.md` were read for context only. The implementation was not
reviewed: it will be rewritten from the spec.

**Method.** Four independent reviewers worked in parallel, each told to break the
spec, not summarize it:

| Axis | Question | Findings |
|---|---|---|
| Security (S) | If the spec is implemented exactly as written, can the output run script or escape the policy? | 8 + suspicions |
| Fidelity (F) | Does the spec describe whatwg/html `de953a7`, WebIDL, CSS Syntax and CSSOM correctly, and are all the deviations listed? | 19 |
| Reimplementability (R) | Would two teams working only from this spec produce the same behavior? | 42 |
| API design (A) | Footguns, how features compose, forward compatibility, TypeScript types | 24 |

The security reviewer ran Chromium 153 through Playwright, and also parse5 7.1.2 as a stand-in for the legacy parser.
The fidelity reviewer fetched and read the upstream `source` at `de953a7` and on `main`.
The reimplementability reviewer ran small scripts against today's `src/` code, but only to show that two readings really give different results.

I merged the four reports, removed duplicates and re-ranked the findings. I re-checked these claims myself:

- **S-1:** the legacy `<select>` reparse. I re-ran the parse5 check.
- **F-1:** the algorithm names, grepped in `de953a7`.
- **F-2:** the navigating URL attributes: `area`, `form`, `input` and `button` are marked in `de953a7`.
- **F-3:** `dataAttributes` exists only with a global `attributes` list.
- **A-3 / R-15:** upstream `allowAttribute` removes the attribute from every per-element `attributes` list.

Every finding gives the original reviewer IDs (S-n, F-n, R-n, A-n) so the full reasoning can be looked up.

---

## Summary

The core of the spec holds up well: the parser, the serializer, the round-trip loop, the `sanitize`/`sanitizeUnsafe` table and the context list. No reviewer could break that machinery directly. The weak spots are around it:

1. **The output isn't safe for every browser that may read it.** §2 says the output may be read by older browsers. The round-trip check, though, only uses the 2025 parser, which no longer has the "in select" insertion mode. A `<select>` holding raw text turns into live markup with an event handler in any parser that still uses the legacy rules (**B-1**). The event-handler appendix also misses handlers that Chromium runs, and `sanitize` keeps them if a config names them (**M-1**).
2. **The extensions are under-specified and fail open.**
   - Nothing says in what order `$value`, URL normalization, list splitting and the CSS filter run (**B-2**).
   - Style patterns match a serialization the spec itself calls informative (**B-3**).
   - Host lists don't say which host parser applies, and the URL/IDNA version isn't pinned (**B-4**).
   - Unknown `$` keys are ignored, so a typo silently drops a policy (**B-5**).
   - A per-attribute `url` rule *widens* `$urls` (**M-3**).
   - Modifiers silently drop `$` data (**M-4**).
   - `$urls` misses `<style>`, `meta refresh`, SMIL values and `srcdoc` (**M-2**).
3. **The claim "it could be reimplemented from this spec alone" (SPEC.md:35-38) doesn't hold yet.**
   - The spec names algorithms that don't exist at the pinned revision, and never says whether sanitizing happens inside the parser or after it (**M-6**).
   - It never says what document the context element lives in (**M-7**).
   - It leaves `get()` shapes, entry equality, `null` handling, the error model, the depth and node counts, and the protocol for recognizing another copy's `Sanitizer` undefined (**B-6**, **M-12** to **M-16**).
4. **Several normative statements are wrong.** A listed "deviation" is in fact the spec's own behavior. A worked example gives the wrong result. `api.ts` promises things the spec doesn't deliver (**M-9**).

### Highest-leverage changes

| # | Change | Fixes |
|---|---|---|
| 1 | Add a numbered **per-attribute pipeline**: decode, then `$value`, then list split or URL normalization, then the URL check, then the CSS filter, then write. Run every scheme and scheme-relative test on the stripped value. | B-2, M-11, parts of M-3 |
| 2 | **Fail closed on `$` data:** throw on unknown `$` keys and unknown policy members, on `$value` or `$setAttributes` that can't be held, and on modifier calls that would drop `$` data. | B-5, M-4, M-5 |
| 3 | Add a normative **"Assumptions about the reader"** section. It should cover the context's document (no-quirks, scripting on, no ancestors), legacy parsers (the "in select" mode), declarative shadow DOM, and insertion APIs. | B-1, M-7, M-8 |
| 4 | In `sanitize`, **drop every `on*` attribute**, listed or not, instead of relying on a fixed appendix. | M-1 |
| 5 | **Pin the URL Standard and UTS 46**, or ship a host parser, and restrict host lists to special schemes. | B-4 |
| 6 | Make the **canonical CSS value form** normative, at least for pattern matching. | B-3 |
| 7 | Add a **Versioning** section that says which spec-tracking changes are minor and which are major. | M-19 |

---

## Blockers

### B-1. The round trip assumes the 2025 `<select>` parser, but legacy "in select" parsers turn raw text inside `<select>` into live markup
*Sources: S-1 (confirmed), F-suspicion, A-suspicion. Verified by me with parse5 7.1.2.*

- **Where:** SPEC.md:51-52 (parser revision), 247, 549-569 (round trip), 578-583 (raw-text rule), 603-606 (§2 "possibly older").
- **Problem:** §2 says the output may be read by a browser "possibly older … than the specs we follow". The round-trip check reparses only with the `de953a7` parser, which has no "in select" insertion mode. In a parser that still has it, `xmp`, `noembed`, `noframes`, `plaintext` and (outside script/template) `style` start tags inside a `select` are ignored. Their text is then tokenized as markup, and `input`, `keygen` and `textarea` start tags close the `select`.
- **Counterexample:**
  - Config `{ removeElements: [] }` (or a `Sanitizer({})`), `sanitize`, context `body`.
  - Input: `<select><xmp><input autofocus onfocus=alert(1)></xmp></select>`.
  - Under the `de953a7` parser, the `xmp` text is raw text with no `</` or `<!--`, so the serializer keeps it and the round trip passes. Chromium 153's native `setHTML` gives the same string.
  - parse5 7.1.2, which uses the legacy rules, parses that string into `select` followed by `input[autofocus][onfocus=alert(1)]`. The same happens with `<style>` in place of `<xmp>`.
- **Fix:**
  - Add a serializer rule: inside any `select` descendant, drop raw-text and `plaintext` elements, or drop their text when it contains `<`. This mirrors the `noscript` rule at 633-635.
  - Or run a second round-trip check under the legacy "in select" rules.
  - More generally, list every parser change since about 2023 that older browsers lack, and give each one a mitigation in a normative "Assumptions about the reader" section.

### B-2. No defined order of `$value`, URL normalization, list splitting, the URL check and the CSS filter on one attribute
*Sources: R-3, R-5, R-21, R-12.*

- **Where:** SPEC.md:283-289, 374-381, 386-412, 430-432.
- **Problem:** The spec says `$urls` "still applies" under `exact` and `tokens` rules, but not in what order the steps run or what each step sees.
- **Counterexamples:**
  - `ping` with `tokens: ['https://*']` and `$urls: {}` on `ping="javascript:x https://ok"`. If the token filter runs first, the attribute is kept as `https://ok`. If the list check runs first, the whole attribute is removed.
  - `exact: ['https://a/my file']` and `$urls` on `href="https://a/my file"`. If the pattern sees the decoded value, it matches. If it sees the normalized value (`my%20file`), it doesn't.
  - `style` with `exact` and `$urls`: the pattern could be matched against the source text or against the filtered output.
  - A `url` rule on `style` or `fill` (R-5). Under the "one URL" reading, `style="color: red"` becomes `color:%20red`. Under the CSS reading, it is filtered as CSS.
  - **Safety-relevant (R-21):** CSS `url('/\9/evil.example/x')` decodes to `/<TAB>/evil…`. If the scheme-relative test runs before tabs are stripped, the value counts as *relative* and gets past a host list. Browsers strip the tab and fetch `//evil.example`.
  - Presentation attributes (R-12): `fill="red;"` should be removed under the literal text at 380-381. The text also doesn't mention that `!important` is silently stripped there.
- **Fix:** Add a normative numbered pipeline for each attribute:
  1. decode;
  2. apply the `exact`/`tokens` rule to the decoded value;
  3. split lists, or normalize a single URL;
  4. strip C0 controls, spaces, tabs and newlines, then classify the value (scheme, scheme-relative, relative);
  5. run the policy check;
  6. for `style` and presentation attributes, parse as the declaration `NAME: V` and apply the CSS filter;
  7. write the value.

  Say that a `url` rule on a CSS attribute is that attribute's CSS URL policy.

### B-3. `style` value patterns match a serialization the spec calls informative and allows to change
*Source: R-1.*

- **Where:** SPEC.md:452-453 vs 724-755 (the "informative" heading at 740) and 770-776; api.ts:249-251.
- **Problem:** In the map form of `properties`, patterns match "its canonical re-serialized value". That form is only constrained by the round-trip, idempotence and browser-agreement invariants, and "may change". Many different strings satisfy those invariants.
- **Counterexample:** `properties: { width: ['1.00px'], color: ['red'] }`. Today numbers keep their source text, so `1.00px` matches. A conforming rewrite that writes the shortest form keeping the number type (`1.0px`) doesn't match. Whether identifier case is kept (`RED`) isn't fixed either. A config's meaning can therefore change between versions or between implementations.
- **Fix:** Make the value form used for matching normative: tokens in source order, whitespace runs collapsed to one space and trimmed, identifiers and strings serialized per CSSOM, numbers written as in the source, and the exact `/**/` rules. Only bytes that never take part in matching should be allowed to change.

### B-4. Host lists don't say which host parser applies, and the URL parser itself isn't pinned
*Sources: R-2, R-24, F-14, S-suspicion.*

- **Where:** SPEC.md:54, 309-311, 339, 347-361; api.ts:159-176.
- **Problem:**
  - The canonicalization examples (lowercasing, punycode, `0x7f.1` → `127.0.0.1`) are how *special* schemes parse hosts. Yet host lists are allowed on custom schemes (`foo://host/`), whose hosts are *opaque*: they aren't lowercased, IDNA-mapped or IPv4-parsed, and they get percent-encoded.
  - `file: ['localhost']` canonicalizes to the empty host and can never match.
  - The URL Standard is "whatever the runtime implements", so IDNA (UTS 46) mapping depends on the runtime.
- **Counterexamples:**
  - `schemes: { foo: ['WWW.Example.COM', 'bücher.de'] }` with `foo://WWW.Example.COM/` and `foo://bücher.de/`: depending on the reading, both are removed, both are kept, or only the first is kept.
  - `'STRAẞE.de'` and `'faß.de'` canonicalize differently on runtimes with different UTS 46 versions or transitional processing. That changes `get()` and which URLs match. It also contradicts "behave the same" (SPEC.md:35-38) and "Output stability".
- **Fix:**
  - Canonicalize each entry by parsing `https://` + entry + `/`.
  - Allow host lists only on special schemes other than `file`, and throw `TypeError` otherwise. Or define opaque-host matching explicitly.
  - Pin a URL Standard revision and a UTS 46 version, with a startup self-test or a bundled host parser. Otherwise exclude IDNA from the reimplementation and stability claims.

### B-5. Unknown `$` keys and unknown policy members are silently ignored, so a typo drops a security policy
*Source: A-1 (also R-19 and part of R-18).*

- **Where:** SPEC.md:114-116, 425-426; api.ts:36, 59, 266-268, 306-308.
- **Problem:**
  - WebIDL ignores unknown keys so that browsers can add keys over time. The `$` namespace belongs only to this library, so ignoring unknown `$` keys and unknown members of `UrlPolicy`, `StylePolicy` and `ValueRule` brings no forward-compatibility benefit. It only turns typos and version skew into a looser policy.
  - TypeScript's excess-property check runs only on fresh object literals. It doesn't help with configs held in variables, spread together or loaded from JSON.
- **Counterexamples:**
  - `{ elements: ['img'], attributes: ['src'], $url: { schemes: { https: ['cdn.example'] } } }` (typo `$url`) is accepted and has no URL policy.
  - `{ type: 'url', scheme: {...} }` (typo `scheme`) is accepted and allows any scheme but `javascript`.
  - A config written for v1.3 that uses a new `$foo`, run on v1.2 or passed through a v1.2 copy, silently loses `$foo`.
  - Missing required members are also unspecified (R-19): `{ type: 'exact' }` could mean "always remove" or `TypeError`.
- **Fix:** Throw `TypeError` for unknown `$` keys at any level, and for unknown members inside the extension dictionaries. Keep ignoring unknown non-`$` keys, as WebIDL does. List the required members (`allow`, `properties`): missing or `undefined` throws.

### B-6. The protocol for recognizing another copy's `Sanitizer` is unspecified, and the recognition order lets non-native objects in
*Sources: R-4, A-10, R-suspicion, F-8.*

- **Where:** SPEC.md:183-206; api.ts:397-404, 456-459, 473-479.
- **Problem:**
  - The spec says only that every `Sanitizer` "carries" the symbol `Symbol.for('pure-sanity.Sanitizer')`. It doesn't say what the property's value is, whether "carrying" means `in`, an own property, a truthy value or a function, or whether recognition calls `.get` or the symbol's value. Two independently written versions therefore can't reliably recognize each other, which is the reason this step exists.
  - "Used exactly like `new Sanitizer(other.get())`" can't be followed literally:
    - `get()` returning `undefined` would mean the safe default.
    - `get()` returning `'default'` would mean the default config.
    - `get()` returning the object itself would recurse forever. Today's code reads that object as a dictionary, so it becomes `{}` and allows everything.
  - Step 3 calls `globalThis.Sanitizer.prototype.get`, captured at load time, on every plain dictionary. If a polyfill without a brand check is installed first, every dictionary is "recognized", and the result is whatever that polyfill's `get()` returns, used with permissive defaults (A-10).
  - Accepting a `Sanitizer` in the constructor is a deviation from upstream, where the argument is read as a dictionary. It isn't listed as one (F-8).
- **Fix:**
  - Define the protocol exactly: recognition by `in`, the property's value ignored, the config taken from `Call(Get(obj, 'get'), obj)`. The result must be an object that neither carries the marker nor is a native `Sanitizer`; otherwise `TypeError`. It is then converted as a dictionary.
  - Run the native check only for objects whose prototype chain includes the captured constructor's prototype, so plain dictionaries never reach foreign code.
  - List the constructor's copy behavior as a deviation.

---

## Major

### M-1. The event-handler appendix is incomplete, and `sanitize` keeps listed `on*` attributes that aren't in it
*Sources: S-2 (handlers fired in Chromium 153), F-4, R-40.*

- **Where:** SPEC.md:613-619, 828-863; api.ts:570-572 ("The output never contains … event handlers").
- **Problem:**
  - Not in the appendix: `onbegin`, `onend` and `onrepeat` (SVG Animations, compiled by Chromium), and `onmousewheel` (Chromium and WebKit). There are probably also WebKit-only handlers: `ongesture*`, `onwebkitmouseforce*`, `onwebkitbeginfullscreen` and others.
  - A config that lists `onbegin` keeps it under `sanitize`, because `$onAttributes` covers only *unlisted* names. Chromium's native `setHTML` removes it.
  - A fixed list can't fulfill §2's own premise that the reader may be a *newer* browser.
- **Fix:** In `sanitize`, remove every null-namespace attribute whose name starts with `on`, listed or not. `sanitizeUnsafe` remains the way to keep `onboarding`-style names. Regardless, add the four confirmed names to the appendix.

### M-2. `$urls` misses several URL-carrying constructs, and the scope is stated only in an informative table
*Sources: S-3, S-4, S-5 (all three fetched or navigated in Chromium), A-8.*

- **Where:** SPEC.md:304-305, 366-385, 825.
- **Problem:** A user who sets a host list expects "nothing in the output fetches from or navigates to other hosts". None of the following is covered:
  - `<meta http-equiv=refresh content="0;url=https://evil/">`: navigates the whole page.
  - SVG `<set>`, `<animate>` with `to`, `from`, `by` or `values` = `url(https://evil/…)` on `cursor`, `fill`, `mask`, `filter` and similar: fetches the URL.
  - `<style>` elements, HTML or SVG, including `@import`: fetches the URL.
  - `<iframe srcdoc>`.
- **Fix:** Under a URL policy:
  - check the URL in a `meta` refresh `content`, or remove `http-equiv=refresh`;
  - run SMIL value attributes through the presentation-attribute CSS filter when `attributeName` names a CSS-URL attribute;
  - throw at validation when `<style>` is allowed together with `$urls`, or remove `<style>`;
  - state all the exclusions normatively in the `$urls` section.

### M-3. A `url` rule, or a `style` rule's `urls`, *replaces* `$urls` with defaults, so a narrowing rule widens the policy
*Sources: A-2, R-6.*

- **Where:** SPEC.md:263-265 ("only restrict"), 432, 440; api.ts:257-260, 285-291.
- **Counterexample:** `$urls: { schemes: { https: ['cdn.example'] } }` plus a `src` rule `{ type: 'url', relative: false }`. `src` now accepts any host and any scheme but `javascript`. The same happens with a `style` rule whose `urls: { relative: false }`.
- **Second problem (R-6):** The fallback "any scheme but javascript" for style URLs with neither `urls` nor `$urls` set is ambiguous. If it means the policy `{}`, scheme-relative URLs are blocked. If it means only the spec's `javascript:` rule, they are kept.
- **Fix:** Take unset members from `$urls`, or define the rule as the intersection with `$urls`. Define the fallback as the policy `{}`. Otherwise remove the "extensions only restrict" claim.

### M-4. Modifiers silently destroy `$` data. "Fix-ups move entries with their data" is false.
*Sources: A-3, R-15, R-13. Verified by me against upstream `allowAttribute`.*

- **Where:** SPEC.md:521-525, 759-761; api.ts:450-456, 493-522.
- **Problem:** Upstream `allowAttribute` removes the attribute from every element's per-element `attributes` list, and `allowElement` replaces the whole entry. Nothing is moved.
- **Counterexamples:**
  - `s.allowAttribute('style')` deletes `div`'s per-element `style` rule. `style` is then allowed everywhere, unfiltered, and the call returns `true`.
  - `s.allowElement('a')` deletes `$setAttributes: { rel: 'noopener' }`.
  - The same per-element-plus-global layout given to the constructor throws `TypeError`, so the two paths disagree.
  - "Passing the identical entry returns `false`" depends on an equality that is never defined (R-13). Today `{type:'url'}` and `{type:'url', relative:true}` count as different, while host spellings `WWW.a.com` and `www.a.com` count as identical.
- **Fix:** List each spec fix-up and what happens to `$` data in it. Make modifiers throw, or refuse with no change, when they would discard `$` data the caller didn't restate. Define entry identity as deep equality of `get()` forms (see M-12).

### M-5. "Remove-list mode" is undefined, and remove-list configs silently can't hold `$value` or `$setAttributes`
*Sources: R-16, A-4, R-18, R-30, F-13.*

- **Where:** SPEC.md:526-532; api.ts:56-57, 494-497, 515-518, 555.
- **Problem:**
  - api.ts uses "remove-list mode" both for elements (line 495) and for attributes (lines 517 and 555).
  - That decides whether `new Sanitizer({ elements: ['p'] }).removeUnsafe()` sets `$onAttributes: false`, and so whether `sanitize` keeps `<p onfoo>`. **This affects safety.**
  - Separately, `allowElement({…, $setAttributes})` and `allowAttribute({…, $value})` in remove-list mode return `false` and do nothing.
  - `$value` on a `removeAttributes` entry is "ignored" according to api.ts. SPEC.md:118-119 says invalid extension values throw, so the two disagree.
  - The common migration from DOMPurify or sanitize-html is "permissive, plus `noopener`, plus filtered `style`", and it can't be expressed this way.
  - F-13: the api.ts wording also contradicts upstream for an empty `removeAttributes: []`, where upstream returns `true`.
  - R-30: it isn't said whether an empty `$setAttributes: {}` counts as present.
- **Fix:**
  - Define "attribute remove-list mode" as having no `attributes` member, and "element remove-list mode" as having no `elements` member.
  - Throw `TypeError` instead of silently returning `false` or ignoring the data.
  - Consider adding top-level rule maps so remove-list configs can carry rules.

### M-6. The spec names algorithms from the retired WICG draft and never says which sanitization model it follows
*Source: F-1. Verified by me: `de953a7` defines "get a sanitizer config from options", "configure" and "filter and set HTML", and none of the names SPEC uses.*

- **Where:** SPEC.md:117, 145-148, 555-556; the "silent → spec governs" rule at 59.
- **Problem:** "Get a sanitizer instance from options", "set and filter" and "set a configuration" come from the WICG draft, which parses first and filters the tree afterwards. The pinned WHATWG spec filters *inside tree construction*: in "create an element for a token", the insertion-target redirection, the adoption agency, and the comment and PI insertion steps. The two models can produce different output. For example, with `replaceWithChildrenElements: ['table']`, input `<table><tr><td>a</td></tr>b</table>` comes out as `ba` under one model and `ab` under the other, because foster parenting places `b` differently.
- **Fix:** Use the `de953a7` names with anchors. Add one normative sentence saying that sanitization happens during tree construction, through the pinned spec's parser hooks.

### M-7. The context element's document and ancestors are never specified, so "every other element parses like `body`" is false
*Sources: F-5, S-6.*

- **Where:** SPEC.md:59, 141-145, 223-235, 252-256; api.ts:417-427. These assumptions currently live only in ARCHITECTURE.md:262-264, which is not normative.
- **Problem:** The upstream fragment parsing algorithm reads three things from the DOM: quirks mode, the scripting flag, and the form element pointer, which it takes from the *nearest ancestor* `form`.
- **Counterexamples:**
  - Quirks mode: `<p>a<table>…` parses as a `p` *containing* the table on a quirks-mode page, and as sibling `p` and `table` here.
  - Form ancestor: output checked for `body` and inserted into a `div` inside a `<form>` loses any nested `<form>`, including its checked `action`.
  - Lines 233-235 also contradict the "deliberately absent" list at 252-253.
- **Fix:** State normatively that the context element has no attributes and no ancestors, and that its node document is a no-quirks HTML document with scripting enabled. Say the guarantee covers only insertion into such an element. Tell users to pass `'form'` when the target has a form ancestor. Reword 233-235.

### M-8. Declarative shadow DOM: upstream `setHTML` and `setHTMLUnsafe` parse with it *on*, the spec doesn't, and this isn't listed as a deviation
*Source: F-6.*

- **Where:** SPEC.md:597-601 (says only "Not provided … declarative shadow roots").
- **Counterexample:** `sanitizeUnsafe('<div><template shadowrootmode="open"><p>x</p></template></div>')`. Upstream gives a shadow root, which serializes as `<div></div>`. The spec keeps the `template`. Whether that string becomes a shadow root again depends on the consumer's insertion API (`setHTMLUnsafe` vs `innerHTML`), so the round-trip check is only valid for some APIs.
- **Fix:** List "parse as the Legacy mode (DSD off)" as a §1 deviation. Consider having `sanitize` drop the `shadowroot*` attributes so the output means the same under every insertion API.

### M-9. Normative statements that are wrong
*Sources: F-2, S-7, F-3, F-10, R-40, F-11, A-22. F-2 and F-3 verified by me.*

| Where | Statement | Reality |
|---|---|---|
| SPEC.md:620-624 | "The spec lists only `a` `href` among HTML elements; WPT expects the rest" | At `de953a7`, `area` `href`, `form` `action` and `input`/`button` `formaction` are all marked "navigating URL attributes". This is spec behavior, not a deviation. Only the "unparsable `javascript:`" bullet is a real deviation. |
| SPEC.md:159-161 | `sanitize(h, { sanitizer: { elements: ['p'] } })` removes `data-*` | `dataAttributes` exists only alongside a global `attributes` list. Without one, attributes are in remove mode, so `data-x` is **kept**. Use `{ elements: ['p'], attributes: ['title'] }` as the example. |
| api.ts:570-572 | "The output never contains scripts, event handlers or `javascript:` URLs" | `javascript:` is kept on non-navigating attributes in the default config (`<blockquote cite="javascript:…">`) and on `title`, `data-*` and `meta content`. Listed non-appendix `on*` attributes are kept (M-1). |
| SPEC.md:241, api.ts:428 | `html` context: "the output is `<head>…</head><body>…</body>`" | Only when the config keeps `head` and `body`. `{ elements: ['p'] }` in the `html` context gives `''`. |
| api.ts:334-338 | "`true` for `new Sanitizer()`" | `new Sanitizer()` with no argument is the safe default (`comments: false`). The text means `new Sanitizer(config)`. |
| api.ts:313-314 | "either allow lists (`elements`, `attributes`) or remove lists" | Mixing them (`elements` with `removeAttributes`) is valid, and SPEC.md:528 relies on it. |
| api.ts:404 | "A `get()` that throws gives a `TypeError`" (attached to the native case) | For a native `Sanitizer`, SPEC.md:200-201 says a throw means "not native", and the object is read as a dictionary. |
| SPEC.md:543-545 | Every deviation is "stricter or forced by producing a string" | §5's name/namespace equality is a fix for a spec bug that follows WPT. §2's navigating-URL item isn't a deviation at all (F-17). |

### M-10. Permissive-default traps that the spec's own advice leads into
*Sources: A-5, A-6, A-7, A-18.*

- **api.ts:410, "build a `Sanitizer` to reuse a config":** this switches from restrictive to permissive defaults. Comments and `data-*` attributes start being kept, and under `sanitizeUnsafe`, `javascript:` URLs too.
- **SPEC.md:819, "`sanitizeUnsafe` with an allowlist":** a hand-written allow-list `Sanitizer` keeps `<a href="javascript:…">` because `javascriptURLs` defaults to `true`.
- **SPEC.md:432 and api.ts:289, the flagship `data-src` example:** `new Sanitizer({ attributes: [{ name: 'data-src', $value: { type: 'url', … } }] })` throws, because permissive `dataAttributes: true` conflicts with a listed `data-*` attribute. So "keep `data-*`, but `data-src` must point at my CDN" can't be expressed.
- **`null` and `{}` vs `undefined`:** `sanitizer: null` and `{}` mean "every element allowed", while `undefined` means the safe default. A `null` coming from JSON flips the policy.
- **Fix:** Rewrite the advice to name the defaults explicitly (`comments: false, dataAttributes: false, javascriptURLs: false`). Allow a listed `data-*` entry that carries a `$value` alongside `dataAttributes: true`. Add a callout for `null` and `{}` to the options table.

### M-11. Sharing a `Sanitizer` across boundaries silently loses the policy
*Sources: A-9, A-11, A-12.*

- **`structuredClone`, `postMessage` or JSON of a `Sanitizer` gives `{}`.** Private fields don't survive, and step 5 reads `{}` as "allow everything". Workers are an advertised platform (SPEC.md:9).
- **Forgetting to import `Sanitizer` in browser code** builds the browser's own class, which type-checks against lib.dom. `sanitize` then accepts it as native, and every `$` key is lost. Node-only tests can't catch this, because there the same code throws `ReferenceError`.
- **"The same object can be passed to a browser's `setHTML`"** (SPEC.md:262-263, api.ts:303-304) is presented as a feature. In practice the client applies a strictly looser policy than the server.
- **Fix:** Document "send `s.get()`, never `s`". Reword the `setHTML` claim as a warning. Consider no longer accepting native instances, which add little since `get()` already exists.

### M-12. `get()` output shape and entry equality are unspecified
*Sources: R-13, R-14, A-suspicion.*

- **Where:** SPEC.md:127-131, 363-364; api.ts:486-491. The rules live only in ARCHITECTURE §7.
- **Not specified:**
  - whether defaults are filled in (`$urls: {}` vs `{ relative: true, schemeRelative: false }`, `important`);
  - whether `$onAttributes: true` appears when it wasn't given. If it does in allow-list mode, `new Sanitizer(s.get())` **throws**;
  - whether `allow`, `properties` and host lists are sorted or deduplicated;
  - the order of members.
- **Fix:** Say that `get()` echoes exactly the extension members that were given, in validated form and in the given order, with no defaults filled in and no sorting or deduplication of `$` lists. Define entry identity as deep equality of `get()` forms.

### M-13. The type rules for `$` members are incomplete: `null`, `undefined`, "plain object", property names
*Sources: R-7, R-8, F-15, R-19, R-20.*

- **`$urls: null`** becomes `{}` today, which *switches on* a full policy: scheme-relative URLs removed, normalization, CSS filtering of presentation attributes. That rule exists only in ARCHITECTURE. Other `$` members throw on `null`.
- **`$onAttributes: undefined`:** absent, or a `TypeError`? SPEC.md:520's own idiom `{ ...s.get(), $urls: maybe }` runs into this.
- **"Plain object"** is undefined for null-prototype objects, cross-realm objects, symbol keys, non-enumerable keys and getters.
- **"Lowercase standard property names"** (SPEC.md:449-451) is not a defined set. Today only the syntax is checked.
- **Fix:** Add rows to "Types":
  - `null` for a `$` dictionary member is `{}`, and for any other `$` member throws.
  - `undefined` means absent.
  - A plain object's prototype is `Object.prototype` (any realm) or null. Its entries are its own enumerable string keys in `Object.keys` order, each read once. Symbol keys throw.
  - Property names are defined by a grammar, not a registry.

### M-14. Error model: "throws `TypeError` only for …" is contradicted, and the read order is unspecified
*Sources: R-25, F-12, R-38, F-9.*

- **Problem:**
  - A getter or iterator that throws `RangeError` propagates, as WebIDL requires, but SPEC.md:170-179 says only `TypeError` is thrown.
  - An invalid config *returned* by another copy's `get()` isn't in the list.
  - The order in which `$` members are read relative to WebIDL members can be observed and changes which error wins.
  - In the `script` context, upstream returns *before* converting the config. The spec throws for an invalid one.
- **Fix:**
  - Say that user-code exceptions propagate unchanged.
  - Say that every member is read exactly once, in code-unit order of member names, `$` members included, and that validation comes after.
  - Say that the `script` context returns `''` before validating.
  - Say that error messages aren't part of the contract.

### M-15. Depth and node budget: what exactly is counted
*Sources: R-9, R-10, R-34, S-suspicion.*

- **Depth:** it isn't said whether depth is measured on the parsed tree or on the serialized tree. `'<span>'.repeat(300)+'x'` with `replaceWithChildrenElements: ['span']` gives `x` under one reading and `''` under the other. It also isn't said whether template contents add a level.
- **Node budget:** the list omits the parser's **Document** node and the `<selectedcontent>` clones, so where the boundary for `''` falls depends on the reading.
- **"Output" (SPEC.md:212-213):** says hostile input gives `''`, but depth *cuts* content rather than emptying the output.
- **Depth headroom (suspicion):** 256 is shown to be safe for `innerHTML`. Page-source insertion adds the host page's own depth, and nothing shows that Chromium's reparenting past 512 levels is harmless.
- **Fix:** Measure depth on the tree being serialized, with template contents counting as children. Make the counted-node list exhaustive (Document excluded, clones included).

### M-16. SVG `href` animations and `$setAttributes`: behavior is underspecified and conflicts
*Sources: R-11, F-19, R-22, R-23, R-36.*

- **Problem:**
  - Is the *element* removed, or its `attributeName`?
  - Does a `url` rule on a `removeAttributes` entry trigger the removal?
  - What exactly is "any prefix"? Cases: `:href`, `a:b:href`, `HREF`, `" href "`, and WPT's `xlink:href:x`, which is kept.
  - `$setAttributes: { attributeName: 'href' }` under `sanitizeUnsafe` with `$urls`: line 382-384 says remove, line 493 says set.
  - "A parsed attribute of the same name": by qualified name or by (namespace, local name)? Today `xlink:href` and a set `href` both remain.
  - Does `javascriptURLs: false` apply to set attributes?
  - Does "starts with `on`" apply before or after lowercasing?
- **Fix:**
  - Remove the `attributeName` attribute when its value is case-sensitively `href`, or `P:href` with exactly one non-empty prefix `P` that contains no colon.
  - Define "same name" as the same namespace and local name after adjustment.
  - Say that set attributes are added last and that only `sanitize`'s skip rule (applied after lowercasing) applies to them.

### M-17. Serializer rules: wording reaches further than intended
*Sources: R-26, R-31, R-32, R-33, R-35.*

- **"Keep it a child there" (586-594):** read literally, this covers insertion-mode effects, so a `td` under the root would be dropped *with its descendants* (`x` instead of `xy`). The parenthetical suggests only namespace rules are meant. Say so.
- **"Raw text containing `</` … is dropped" (578-583):** this list includes `textarea` and `title`, whose content is escaped RCDATA. Read literally, `<textarea>a</b>c</textarea>` becomes empty.
- **The `script` context "returns the input" (SPEC.md:250):** the input is still preprocessed (CRLF → LF, U+0000 → U+FFFD).
- **"Nothing removed: parse and serialize only" (152):** §1-§3 still drop things: depth, comments, raw text, and `''` from the round trip.
- **The extra LF after `<pre>`:** it isn't said whether "first child" means the first emitted child.

### M-18. `$onAttributes`: does "no list names" mean any list, or a list that applies to this element?
*Source: R-17.*

- **Counterexample:** `{ elements: ['div', { name: 'p', attributes: ['onboarding'] }], $onAttributes: false }` with input `<div onboarding>`. Lines 501-502 suggest it is kept, because a list names it. Line 509 suggests it is removed.
- **Fix:** Write "that neither the global lists nor this element's lists name".

### M-19. No versioning policy for changes that come from tracking the spec
*Sources: A-14, A-16, R-42, A on the Deferred items.*

- **Problem:**
  - "Output stability" covers only the serializer additions. It says nothing about changes to the WHATWG default config, the "remove unsafe" lists, the appendix, the shape of `get()`, or new WHATWG keys. A config written for a newer browser, using a restrictive key this version ignores, is silently looser on the server.
  - The rewrites that extensions perform (URL normalization, `tokens` joining, placement of `$setAttributes`) aren't marked as stable or as changeable.
- **Fix:** Add a "Versioning" section:
  - tightening may come in a minor release;
  - loosening (the default config gains items, a deviation is removed, only bad `srcset` candidates are dropped) is major;
  - every bump of the WHATWG pin lists the diff of the default config.

  Consider an opt-in `$strict` that throws on unknown spec keys.

### M-20. TypeScript types reject valid configs, and the five-name export surface is too narrow
*Sources: A-15, A-17.*

- **Problem:**
  - `T[]` rejects `as const` arrays, `ReadonlyArray` and `Set` host lists, all of which the runtime accepts.
  - The constructor type rejects `new Sanitizer(otherSanitizer)`, which is documented to work.
  - `get()` returns the input type, so callers have to narrow `string | {…}`.
  - Users can't name `UrlPolicy`, `ValueRule` or the context type except through long indexed-access chains, and `SanitizerConfig['$urls']` includes `undefined`.
- **Fix:**
  - Use `Iterable<T>` (or `readonly T[] | Iterable<T>`) in input positions.
  - Add `| Sanitizer` to the constructor parameter.
  - Give `get()` its own canonical output type.
  - Export the extension types and a `SanitizeContext` type. These are type-only exports with no runtime cost.

### M-21. Unlisted elements lose their text, and "unwrap everything unlisted" can't be expressed
*Source: A-13.*

- **Problem:** DOMPurify (`KEEP_CONTENT`) and sanitize-html keep the text of disallowed tags by default. Here, `{ elements: ['p'] }` on `<p>Hello <span>world</span> <x-mention>@bob</x-mention></p>` gives `<p>Hello  </p>`. Custom and future elements can't be listed ahead of time. This loses data rather than creating a hole, but it's the first thing people migrating from those libraries will hit.
- **Fix:** Consider `$unlistedElements: 'remove' | 'replaceWithChildren'`, valid only with an `elements` list. "Remove unsafe" would still remove unsafe elements together with their content.

---

## Minor and nits

| ID | Where | Issue | Suggested fix | Source |
|---|---|---|---|---|
| m-1 | SPEC.md:170-172 | A non-string `html` throws; upstream applies ToString, and WPT tests that. Not listed as a deviation. | Convert, or list it as a deviation and a known WPT difference | F-7 |
| m-2 | SPEC.md:132-133 | "Modifier arguments are validated the same way" could mean the config validity rules, which would make modifiers throw where upstream de-duplicates and fixes up | Apply WebIDL conversion plus `$` validation, and run the spec's fix-ups instead of the validity rules | F-16 |
| m-3 | SPEC.md:55-57 | CSSOM is pinned to an *older* commit than CSS Syntax (at `5823c7a`, CSS Syntax has no "parse a list of declarations"). WebIDL isn't pinned. | Pin both CSS specs to `7b4c69e` and pin a WebIDL commit | F-18 |
| m-4 | SPEC.md:347-361 | Host-entry edge cases: trailing dot, unbracketed `::1`, `*.127.0.0.1`, empty `?` or `#`, duplicates after canonicalization | Add one rule for each | R-27 |
| m-5 | SPEC.md:327-333 | `{ https: true, HTTPS: false }`: is that a duplicate, or is the `false` key just absent? | "Throws whatever the values are" | R-28 |
| m-6 | SPEC.md:371-374 | srcset: are the URLs of *invalid* candidates checked? ("extracted as HTML does" suggests not) | "Every candidate's URL, valid or not" | R-29 |
| m-7 | SPEC.md:269-277 | Patterns: UTF-16 code units or code points? "Linear" is really O(n·m) | Say code units, and drop "linear" or name the algorithm | R-37, S-8 |
| m-8 | SPEC.md:320; api.ts:228 | "Parsing against the base `https:`": `https:` is not a valid base URL | Name the base, e.g. `https://invalid/` | R-39 |
| m-9 | SPEC.md:60-63; api.ts:16 | Behavior defined only in ARCHITECTURE/GATES: `null` → `{}`, list vs record told apart by iterability, `" href "`. Conformance is checked against the "most recent WPT", but the WPT copy is vendored and pinned, which makes the WPT revision normative in effect. ARCHITECTURE's planned fast path "no `<&\r\0` → return the input" would break the spec's output (`a>b` → `a&gt;b`). | Move each rule into SPEC. Pin the WPT revision. Delete or fix the fast path. | R-41 |
| m-10 | OPEN-QUESTIONS, "Modifier methods" | Deferring them is "non-breaking" only if the method naming rule is decided now. Unprefixed names can collide with future WHATWG methods and with user subclasses. | Reserve `$`-prefixed method names (`s.$setUrls`) | A-19 |
| m-11 | api.ts:448; SPEC.md:137 | `Object.freeze(sanitizer)` doesn't stop modifiers, because the state is in private fields | Document it, and optionally make modifiers throw when the object is frozen | A-20 |
| m-12 | SPEC.md:420-424 | "Global rule, plus a different rule on one element" can't be expressed: duplicates throw | Allow a per-element entry that only overrides the `$value` | A-21 |
| m-13 | api.ts:417-439 | `context: 'div'` throws although it's well-defined. Users' `?? 'body'` workarounds also map `style` and `svg` to `body`. | Accept any HTML element name except the deliberately absent ones | A-23 |
| m-14 | SPEC.md:488-493 | `$setAttributes: { onboarding: … }` or `href: 'javascript:void(0)'` is silently skipped by `sanitize` | Document it with a non-handler example | A-24 |
| m-15 | SPEC.md:593 | The serializer rule mentions "a foreign context", but foreign contexts are unsupported | Remove it, or explain it | F-suspicion |
| m-16 | SPEC.md:120 | Constructor with an explicit `undefined`: WebIDL gives `"default"`, but an implementer could map it to `null`, which is `{}` and allows everything | Add one explicit sentence, as the options section already has | F-suspicion |
| m-17 | SPEC.md:778-788 | The known-differences list omits the `sethtml-noscript.html` divergence and the non-string `html` tests | Add them | F-suspicion |
| m-18 | SPEC.md:247 | The `select` row summary may be incomplete: `textarea` and `keygen` under the customizable-select rules | Check against `de953a7` and complete it | R-suspicion |
| m-19 | SPEC.md:366-368 | `$urls` matches attribute names on any element, so `<x-chart data="[1,2]">` gets URL-checked. This fails closed, but it's surprising. | Scope `data`, `icon`, `background`, `classid` and `codebase` to the elements that define them | A-suspicion |
| m-20 | — | `attributionsrc` (Chromium) carries URLs and isn't in the One-URL table | List it, as a precaution | S-suspicion |
| m-21 | — | `SetHTMLUnsafeOptions.runScripts` is silently ignored | Say that it doesn't affect the output | F-suspicion |

---

## Cross-reference: docs/OPEN-QUESTIONS.md

| Item | Verdict |
|---|---|
| **Resolved 1: URL values that hold lists** | Holds, given the whitespace normalization. Two caveats. OPEN-QUESTIONS says "every `url` rule" is normalized, while SPEC.md:387-388 excludes the list attributes. And the order relative to `$value` is undefined (B-2). |
| **Deferred: case-insensitive patterns** | Safe to defer: it can only widen matching, so older versions fail closed. Once B-5 is fixed (throwing on unknown members), it remains an additive change. |
| **Deferred: `mailto` recipient domains** | Safe to defer: it throws today, so adding meaning later is additive. |
| **Deferred: dropping only bad `srcset` candidates** | **Not** non-breaking. Existing configs would start keeping attributes they remove today, which loosens the output. Make it opt-in, or ship it as a major under M-19. |
| **Deferred: modifier methods for top-level extensions** | Non-breaking only if a `$`-prefix naming rule is reserved now (m-10). |
| **Deferred: the super-linear case** | Not a spec issue. |
| **Missing from OPEN-QUESTIONS** | These are open design decisions, not just wording fixes: B-1 (assumptions about legacy parsers), M-1 (an appendix vs dropping every `on*`), M-3 (replace vs inherit `$urls`), B-5 (strictness of the `$` namespace) and M-21 (unwrapping unlisted elements). |

---

## What held up

These were attacked and survived:

- **Parser and serializer core.** Attribute values escape `<` and `>`, which blocks attribute-to-markup mXSS in legacy parsers, and legacy parsers drop ignored tags whole. The `noscript` rule (no `<`, `&` or CR) makes scripting-on and scripting-off parses equally safe, in `head` too.
- **Round-trip loop.** Clean input never turns into `''`. The exit when a pass returns its own input runs only after a mismatch.
- **Contexts.** The 17 contexts match api.ts exactly, and their insertion modes match `de953a7`: `td`, `th` and `caption` really do parse as `body`, and `select` follows the fragment-case rules.
- **The `sanitize`/`sanitizeUnsafe` × `sanitizer` table** (SPEC.md:150-155) matches upstream's "get a sanitizer config from options", including `'default'` under `sanitizeUnsafe` and per-call validation (`{ attributes: ['data-x'] }`).
- **`removeUnsafe()` equivalence.** After it, `sanitizeUnsafe` equals `sanitize`. No counterexample was found.
- **`javascript:` detection** is textual (the scheme grammar plus the "unparsable `javascript:`" rule), so it doesn't depend on the runtime's URL parser. Whitespace normalization and the tab and newline tricks with scheme-relative URLs didn't get past it in Chromium.
- **SVG `href` animation.** Chromium animates only the exact `attributeName="href"`, and the spec's "any prefix" rule is stricter than that.
- **`$setAttributes` skip rules** under `sanitize`: no bypass found.
- **`$` namespace.** It can't collide with WHATWG *config keys*: the WebIDL identifier grammar has no `$`. Methods are a separate matter (m-10).
- **`schemeRelative: false` by default**, with its own host list, correctly closes the `//other.host` bypass. Port semantics in host lists are precise.
- **Brand check by private field.** Subclasses pass and `Object.create(Sanitizer.prototype)` lookalikes fail, as specified.
- **Upstream claims:**
  - "Unchanged on `main`": the sanitizer section is byte-identical.
  - The 11 modifiers and `get()`'s sort order match upstream.
  - The HTML part of the appendix covers all 89 entries in HTML's event-handler index.
  - The `unicode-range` ambiguity is described correctly.
  - "Parse a list of declarations" exists at `7b4c69e`.
  - The vendored WPT really does lag on the default config (MathML `a`).
- **Pattern escaping** leaves no ambiguous patterns. Rejecting `Map`, arrays and class instances for name → value maps avoids surprises.

---

## Unconfirmed suspicions

These were raised but not proven with a concrete counterexample:

- **Other engines' handlers.** WebKit- and Firefox-only `on*` handlers beyond those in M-1 weren't enumerated, because only Chromium was available. M-1's "drop every `on*`" fix makes the question moot.
- **IDNA differences between Node and browsers.** A host could map differently in Node's URL parser (ada) and in browsers (ICU). No concrete bypass was found. Pinning the URL version (B-4) addresses it.
- **`meta http-equiv` beyond `refresh`** (CSP, referrer policy, `set-cookie` in old engines) wasn't probed.
- **Recompiling another copy's `Sanitizer` on every call** in a monorepo with duplicated installs is a silent performance cliff (api.ts:404).
- **Upstream modifier return values.** Whether upstream modifiers return `true` in some cases where nothing changes, such as re-appending an equal entry, against api.ts's "true if the configuration changed", wasn't checked line by line.

---

## Reviewer finding index

The full per-reviewer reports, with every counterexample, were working files and aren't committed. Every reviewer ID is mapped above:

- **S (security):** S-1 → B-1; S-2 → M-1; S-3, S-4, S-5 → M-2; S-6 → M-7; S-7 → M-9; S-8 → m-7.
- **F (fidelity):** F-1 → M-6; F-2, F-3, F-10, F-11, F-17 → M-9; F-4 → M-1; F-5 → M-7; F-6 → M-8; F-7 → m-1; F-8 → B-6; F-9, F-12 → M-14; F-13 → M-5; F-14 → B-4; F-15 → M-13; F-16 → m-2; F-18 → m-3; F-19 → M-16.
- **R (reimplementability):** R-1 → B-3; R-2, R-24 → B-4; R-3, R-5, R-12, R-21 → B-2; R-4 → B-6; R-6 → M-3; R-7, R-8, R-19, R-20 → M-13; R-9, R-10, R-34 → M-15; R-11, R-22, R-23, R-36 → M-16; R-13, R-14 → M-12 (R-13 also M-4); R-15 → M-4; R-16, R-18, R-30 → M-5; R-17 → M-18; R-25, R-38 → M-14; R-26, R-31, R-32, R-33, R-35 → M-17; R-27 → m-4; R-28 → m-5; R-29 → m-6; R-37 → m-7; R-39 → m-8; R-40 → M-9; R-41 → m-9; R-42 → M-19.
- **A (API design):** A-1 → B-5; A-2 → M-3; A-3 → M-4; A-4 → M-5; A-5, A-6, A-7, A-18 → M-10; A-8 → M-2; A-9, A-11, A-12 → M-11; A-10 → B-6; A-13 → M-21; A-14, A-16 → M-19; A-15, A-17 → M-20; A-19 → m-10; A-20 → m-11; A-21 → m-12; A-22 → M-9; A-23 → m-13; A-24 → m-14.
