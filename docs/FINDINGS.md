# Findings

What the proof of concept learned: facts about the specs, the browsers and
the other libraries that a rewrite would otherwise have to rediscover, the
measurements the gates were set from, and design ideas that worked. It is
not normative. What the library does is [`SPEC.md`](SPEC.md); how
conformance is checked is [`TESTING.md`](TESTING.md); what performance it
must reach is [`BENCHMARKING.md`](BENCHMARKING.md). Where this file
restates one of them, they win.

The rewrite is not bound to the proof of concept's design. It builds what
SPEC.md says, behind `src/interfaces/` unchanged, with every gate green,
and is free to find its own structure within those limits. Section 7 is a
list of suggestions, not requirements.

The proof of concept's full design document, with its phase logs, test
descriptions and per-component API contracts, was `docs/ARCHITECTURE.md`.
It is in git history: `git show 5fac142:docs/ARCHITECTURE.md`.

Versions in this file: whatwg/html at `de953a7` (October 2026), WPT at
`831ff48`, css-syntax-3 at w3c/csswg-drafts `7b4c69e`, Node 22.22 on
Linux x64, Chromium 141.0.7390.37, Firefox 142.0.1, WebKit 26.0
(Playwright 1.56.1), parse5 8.0.1.

## 1. Sanitizing has to happen inside the parser

The HTML spec sanitizes during tree construction, not after it ("parser
sanitizer configuration", the insertion target redirection map, and extra
adoption agency steps), and the WPT sanitizer-api expectations depend on
it (`sanitizer-in-adoption-agency.sub.dat`,
`sethtml-tree-construction.sub.dat`).

- Removed and replaced-with-children elements are still created and pushed
  onto the stack of open elements, so the rest of the input parses
  exactly as it would unsanitized. They are never inserted. Insertions
  into a replaced element are redirected to where it would have been.
- **Parse-then-filter gives different trees.** For example,
  `<b><div><section>Text</b>after` with
  `replaceWithChildrenElements: ["div","section"]` builds a different tree
  when you parse first and unwrap afterwards, because the adoption agency
  then runs over elements that the sanitized parse never inserted.
- Attributes are filtered when the element is created, but Noah's Ark
  still compares the *parsed* attributes, including removed ones.
- Skipping a disallowed element while parsing is worse still: a dropped
  `<table>` or `<svg>` still changes how everything after it parses, which
  is how mXSS bugs are made.
- The differential that held: replacing a non-special element (`span`,
  `b`, `a`, `nobr`, an unknown one) with its children gives exactly the
  tree of unwrapping it after an unsanitized parse, modulo text merging.
  Removing void elements, `span` or `b` matches deleting them. Special
  elements are where the two differ.

Bugs the proof of concept hit at this seam, worth a test each:

- `<html>`/`<body>` attribute merging in "in body" must filter the
  attributes it adds and ignore removed ones in its duplicate check
  (`sanitizer-duplicate-html-body.html`).
- The parser sanitizer's "is the element an inclusive ancestor of the
  parent" guard walked the parent chain on every insertion: 100k nested
  `<div>`s took 9.75 s. Only an element that already has children (the
  adoption agency's) needs the walk.
- Two spec checks could only be approximated and seem unreachable: "map
  [belowNode] exists" (a replaced template has no entry, but templates
  push a marker, so none can be below newElement), and the adoption
  agency's host-including ancestor check, which doesn't cross from
  template contents to their template.

## 2. Browsers and the HTML parsing spec

Found by fuzzing generated markup through each engine's `innerHTML` and
comparing trees; each was confirmed with a probe and none is a bug of
ours. TESTING.md's tree oracle will need these as its known deviations.

### Chromium 141

| Deviation | Example (Chromium; spec) |
|---|---|
| No HTML processing instructions (pre-2025 tokenizer) | `<?x y?>` → comment `?x y?`; `<?` at EOF → comment `?` (spec: nothing) |
| `<` followed by U+0000 in body | `a<\0b` → `"a<�b"` (spec: `"a<b"`) |
| A legacy reference + alphanumeric in an attribute is decoded when any `;` follows later in the input, even after the tag | `<div r="&gtY;">` and `<div r="&gtY">;` → `>Y` (spec: `&gtY`); `&notit;` → `¬it;` |
| U+0000 after a character reference in a quoted attribute value is kept | `r="a&lt;b\0"` → `a<b\0` (spec: `a<b�`) |
| `<!` + a partial `DOCTYPE` keyword is dropped, with pending text before it | `x<!D` → nothing (spec: `"x"`, comment `D`) |
| `<command>` is void | `<command>A` → `<command>`, `"A"` (spec: `A` inside) |
| `<search>` is not special | `<x><search></x>y` closes `x` (spec: ignored); `<li><search><li>` |
| `<![CDATA[` at an integration point (`mi`, `mtext`, SVG `title`/`desc`/`foreignObject`) is a bogus comment (parse5 agrees) | `<svg><desc><![CDATA[x]]>` → comment (spec: text `x`) |
| "in template" sends only `link meta script style template` to "in head"; `base basefont bgsound noframes title` become "any other start tag" | `<template><base><tr>` drops `tr` (spec: kept) |
| Adoption agency inner loop stops after 3 iterations (old spec); the spec removes later nodes from the formatting list instead | `<b><em><o><f><o><aside></b></em>` → `aside > em > b` (spec: `aside > b`) |
| Fragment parsing never clones the selected option into `<selectedcontent>` | `<select><button><selectedcontent></button><option>X` → empty (spec: `"X"`) |
| No content patching (`<template for>`) | contents stay in the template |

The legacy-reference row is why the serializer escapes `&` in every
attribute value, even one that is a verbatim slice of the input.

### Firefox 142 and WebKit 26

Both share Chromium's processing-instruction deviation. WebKit also
shares `<` + U+0000, `<search>` and `<![CDATA[` at integration points.

| Deviation | Engine | Example (engine; spec, and the other engines) |
|---|---|---|
| No customizable `<select>` (the old "in select" mode) | Firefox, WebKit | `<select><p>` → `<select>` alone (spec, Chromium: `p` inside) |
| A breakout start tag in foreign content in fragment parsing is inserted as foreign (pre-2023 "fragment case" rule) | Firefox | `<svg><p>` → `svg p` inside `svg` (spec: HTML `p` after `svg`) |
| `innerHTML` in a document without a browsing context parses with scripting on | Firefox | scripting off: `<noscript><p>x` → text `<p>x` (spec: a `p` element) |
| `<form>` in table modes is ignored whenever a template is open (older rule; parse5 too) | Firefox | `<template><table><form>` → no `form` (spec, WPT `template.dat`: kept) |
| "tr in table scope" in "in row" isn't stopped by an inner `template` | Firefox | `<template><tr><template><td><tr>` → a second `tr` in the outer template (spec: ignored) |
| `<nobr>` with a `nobr` in scope but before a marker: the "any other end tag" fallback isn't run | Firefox | `<nobr><table><object></table><nobr>x` → nested `nobr` (spec: siblings) |
| `&#` at the end of the input after a numeric reference repeats that reference's character | Firefox | `&#65&#` → `AA` (spec: `A&#`) |
| A DOCTYPE in "in table text" is dropped without flushing the pending whitespace | Firefox | `<table> <!DOCTYPE>x` → `" x"` before the table (spec: `"x"` before, `" "` in it) |
| A valueless attribute named `on…` ending a `<br>` start tag is dropped | WebKit | `<br onx>` → `<br>` (spec: `onx=""`; `<br onx class=a>` keeps it) |

### Deep nesting, and why `maxDepth` is 256

Chromium caps the stack of open elements, not the DOM. When the stack
already holds more than 512 elements, a new node is attached to the
current node's *parent* instead of the current node (and is still pushed).

- Fragment parsing (`innerHTML`; the stack is the html root plus
  elements): nesting stops at 512 levels under the container. 513 nested
  `<div>`s give 511 levels of one `div`, then 2 siblings at level 512;
  10,000 give 9,489 siblings at level 512. The same for `<b>`, SVG `<g>`,
  MathML `<mrow>` and text.
- Document parsing (`DOMParser`; the stack is html, body, …): elements
  reach depth 513 counting `html` as 1, so 511 levels under `body`.
- It is not a DOM depth limit: table structures escape it, because rows
  and cells are inserted relative to elements popped back to. 10,000
  levels of `<table><tr><td>` give DOM depth 2,884 in a fragment; 1,000
  give 634–635.
- Below the cap Chromium's tree is identical to the spec's for every
  construct tried.

So output nested at most 512 minus the stack depth at the insertion point
parses the same in Chromium as per spec. A `maxDepth` of 256 leaves 256
levels for the embedding page. Nesting-based mXSS against DOMPurify has
exploited exactly this gap.

### Other HTML facts

- Processing instructions are in the current spec (added with content
  patching in 2025) but no browser ships them, so a browser reparses a
  PI as a bogus comment, and patching moves content out of inert
  templates into the live page. Hence SPEC's dropped PIs and `for` on
  `<template>`.
- Chromium doesn't clone the selected option into `<selectedcontent>` for
  `innerHTML` (table above), hence SPEC's empty `<selectedcontent>`.
- WPT expects more navigating URL attributes than the spec text marks
  (`area href`, `form action`, `button`/`input formaction`, not only
  `a href`), and expects `attributeName` values with any prefix before
  `:href` removed from SVG animations (`sanitizer-svg-animate.html`).
- Ten of WPT's sanitizer-api table cases expect trees that no markup
  reparses to (`tbody` at the fragment root, `td` directly in `tbody`, …),
  so the round-trip check can never reproduce them.

## 3. Browsers and CSS

### Chromium 141

Found by setting generated style attribute values on an element and
comparing `element.style` with our parse.

| Deviation | Example (Chromium; spec) | What the filter does |
|---|---|---|
| Non-ASCII code points outside the ident ranges are still ident code points (pre-2024 definition) | `--y:\u00a0url((` → `--y` = ` url((`; spec: delim, bad URL, invalid | drops declarations with a non-ASCII delim |
| A custom property's value is its source text with whitespace trimmed, then re-tokenized | `--x:\ ` → `\uFFFD`, `--x:" ` → `""`; spec: ident `" "`, string `" "` | hex-escapes spaces; drops `\` delims; strings always closed |
| A value ending in an escaped backslash reads as ending in an escaped EOF | `--x:\\` → `\\\uFFFD`; spec: ident `\` | hex-escapes backslashes in identifiers |
| Lone surrogates are kept, not replaced with U+FFFD | name `--\uD800` | output never has one |
| With `var()`, a `{}`-block not separated from the rest by whitespace is accepted | `color:var(--x){}` kept; spec: invalid | drops `{}` outside custom properties |

A `}` in a style attribute is dropped with the declaration it starts, as
the draft's non-nested parse says, and Chromium agrees.

### Firefox 142 and WebKit 26

Both share the non-ASCII ident deviation above.

| Deviation | Engine | Example (engine; spec, and Chromium) |
|---|---|---|
| Blocks or a string left open at the end of the input are closed wrongly when a closer or backslash comes before | Firefox | `--y:[(()` → `[(()]`; `--y:({"}` → `({"}")`; `--y:{(\)` → `{(\)}`; `--y:"\` → `"\""` |
| A `}` closing nothing at the start of a declaration is dropped alone, not with the declaration | Firefox | `--y:1;}--x:1` keeps `--x` (spec, Chromium: dropped) |
| `!important` inside a block left open at the end of the input counts | WebKit | `--x:{!important` → `{` important (spec, Chromium: value `{!important}`) |
| `element.style` re-serializes a value with an escape from its tokens, lossily | WebKit | `--x:1e3\20 ` → `1000\ `; `-\->` → `-->`; `1\65 3` → `1e3` |

The last one is a serialization deviation: in WebKit, filter outputs that
contain `\` can't be compared through `getPropertyValue`.

Serializing component values back to text needs more than CSSOM's rules
and css-syntax-3's `/**/` table. Each of these was found by the round-trip
property or the oracle: escape non-ident code points ≥ U+0080; keep
`<url-token>`s unquoted; escape an `e` in a unit that would read as an
exponent (`1\65 3`); write numbers as their source text; put `/**/`
between `<` and `!` (`<!--x`) and write the identifier `--` as `-\-`
(`-->`); hex-escape spaces and backslashes in identifiers.

### `attr()` defeats URL policies in Chromium

CSS Values 5's attr()-tainting forbids an `attr()` value from becoming a
`<url>`. **Chromium 141 doesn't apply it to shorthands.** With
`<div data-img="url(https://evil.test/x.png)" style="border-image:
attr(data-img type(*))">`, Chromium fetched evil.test although the URL
policy never saw that URL. The same worked through `background`,
`list-style`, `mask`, `-webkit-mask`, `-webkit-mask-box-image`,
`type(<image>)`, `data-img='image-set("https://evil.test/a.png")'`,
scheme-relative `url(//evil.test/…)`, `--x: attr(data-img type(*))` +
`border-image: var(--x)`, and `if(else: attr(…))`. Firefox 142 and WebKit
26 fetched nothing through `attr()`. `string()` can also join pieces that
each pass as relative URLs into a scheme-relative one. SPEC's CSS rules
(and OPEN-QUESTIONS.md, resolved question 2) are the decision this led to.

## 4. parse5 as an oracle

parse5 8.0.1 deviates from the spec in these places, where Chromium agrees
with the spec, so a differential against it must filter inputs that can
reach them:

- end tags matched by tag ID ignoring namespace ("any other end tag" in
  body);
- `<form>` in table modes inside templates (the older rule);
- table scope not stopping at `template`;
- `</tbody|tfoot|thead>` in "in row" (OR instead of AND);
- runs of U+0000 in foreign content collapsed to one U+FFFD;
- "reset the insertion mode" taking an SVG/MathML `template` for HTML;
- `&#xD;` (CR) counted as non-whitespace in table text.

These filters kept 93% of the generated inputs. parse5's serializer also
doesn't escape `<` or `>` in attribute values. Serializing a parse and
reparsing it gives the same tree for 3,729 of the 3,904 WPT
tree-construction runs; every other one is a class the spec says doesn't
round-trip (doctype ids, `</plaintext>`, script data escapes, the leading
LF of `pre`/`textarea`/`listing`, CR, and nesting only the parser builds,
such as `a` in `a` around a table).

## 5. Where the spec's parser goes super-linear

A straightforward implementation of tree construction has these loops,
each of which a hostile input can make cost O(depth) or worse per token.
BENCHMARKING.md's complexity gate has a case for each, and
`bench/complexity-known.json` lists the ones the proof of concept still
fails. "D" is the depth of the stack of open elements, "A" the length of
the list of active formatting elements.

| # | Loop | Cost per token | Gate cases |
|---|---|---|---|
| R1 | "has an element in scope" (and the heading variant) walks the stack to the target or a scope boundary | O(D) | `</h2>` under N `<div>`; `<p></p>` under `<p><button>` + N `<div>` |
| R2 | "any other end tag" walks down to a same-name element or a special one | O(D) | `</x>` under N `<span>` |
| R3 | the `<li>` / `<dd>` / `<dt>` start tag loop walks past `address div p` to an `li` or another special element | O(D) | `<li></li>` under `<li><ul>` + N `<div>` |
| R4 | "reset the insertion mode" walks the stack to the first mode-defining element | O(D) | `<table></table>` under N `<div>` |
| R5 | foreign content's "any other end tag" walks foreign elements to a name match or an HTML element | O(D) | `</x>` in SVG under N `<g>` |
| R6 | Noah's Ark compares the new element with every list entry after the last marker | O(A · attrs) | N distinct `<b c=i>` |
| R7 | option insertion: finding the nearest select walks ancestors, selectedness and `selectedcontent` updates rescan every option, connectedness walks to the root | O(depth + options) | N `<option>`, N `<option selected>`, `<option>` under `<select>` + N `<div>` (parser only) |
| R8 | `<html>`/`<body>` attribute merging checks every existing attribute and copies the list | O(attrs) | N `<html a_i>` (parser only; sanitizing drops them) |
| R9 | edits in the middle of the stack shift an array | O(D) | not gated |
| R10 | formatting reconstruction re-creates every open formatting element per token | O(A), output-sized | reconstruction amplification |

R9 is real but only shows at N ≥ 5,000, too slow for CI: `<b>` + N
`<div>` + N `</b>` (each `</b>` runs 8 outer adoption agency iterations,
each removing the formatting element and inserting a clone one level
down) and `<a>` + N `<div>` + N `</a>x` measure exponent 1.99 at N =
5,000. N `<div>` + N `<option>` with no `select` measures 1.87 at 5,000.

R10 is inherent to the spec. `<div>` + N distinct `<b c=i>` + `</div>` +
N × `<div>x</div>`: every `x` reconstructs all N formatting elements, so
the spec's tree has N² nodes, and browsers build the same tree. At N =
2,000 that is 44 KB of input, 4 million nodes and 3.4 MB of output in
about 1 s. No data structure helps; the work is the output. SPEC's node
budget (16 × *n* + 1,024 nodes, then `''`) bounds it, and real input
stays far below it (about 0.1 nodes per input character on the bench
corpus). Counting nodes at the single allocation point costs nothing on
normal input. After the rewrite, R10 is the only case
BENCHMARKING.md lets `complexity-known.json` keep.

Other algorithms that need care: glob matching (split on `*`, match
literal segments with leftmost `indexOf`; a 100 KB value against
`*a*a*…*b` stays linear), and anything that iterates nested CSS blocks
(60,000 nested `(` were tested iteratively).

## 6. Numbers

### The other libraries

Node 22.22, the proof of concept's `pnpm bench` (`bench/corpus.ts`), a
700 ms budget per case, median µs per call:

| Input | floor: `indexOf('<')` | htmlparser2 tokenize (not spec) | parse5 (spec parse, no sanitize) | sanitize-html | isomorphic-dompurify |
|---|---|---|---|---|---|
| plain text, 0.1 KB | 0.3 | 3.2 | 11.7 | 6.7 | 19.5 |
| rich text, 5.1 KB | 5.8 | 113 | 295 | 685 (7.6 MB/s) | 6,806 (0.8 MB/s) |
| messy/adversarial, 6.3 KB | 9.5 | 203 | 453 | 1,009 | 10,910 |
| large rich text, 509 KB | 380 | 12,000 | 140,000 | 80,000 | 711,000 |

isomorphic-dompurify exhausted an 8 GB heap in an uncapped loop on the
509 KB input. CSS, µs per call: postcss parse + stringify took 2.7 / 10.6
/ 14,150 on the short (29 B), typical (212 B) and large (209 KB) style
values and threw on the messy one (a stray `}`, which browsers recover
from); sanitize-html on `<p style>` took 36 / 51 / 140 / 16,370.

**Allocated per call** (× input size):

| | plain text, 66 B | rich text, 5.1 KB | messy, 6.3 KB | large rich text, 509 KB |
|---|---|---|---|---|
| htmlparser2 tokenize | 931 B (14×) | 30 KB (5.9×) | 39 KB (6.2×) | 2.9 MB (5.7×) |
| parse5 parseFragment | 5.3 KB (83×) | 302 KB (59×) | 345 KB (55×) | 29.7 MB (60×) |
| sanitize-html | 5.3 KB (82×) | 355 KB (70×) | 325 KB (52×) | 34.1 MB (69×) |
| isomorphic-dompurify | 4.7 KB (73×) | 2.1 MB (423×) | 2.8 MB (460×) | ≈ 206 MB (415×) |

**Heap growth** over 100,000 varied calls, per 1,000 calls: htmlparser2
0.76 KB, sanitize-html 1.2 KB, parse5 5.1 KB, isomorphic-dompurify 9.9 KB.
**Retained** after a call and a GC: 0 for each, except
isomorphic-dompurify (46.6 MB after the 509 KB input: jsdom holds on to
the last document).

**Peak heap during one call** (× input; time). Bold marks super-linear
blowups:

| | htmlparser2 | parse5 | sanitize-html | isomorphic-dompurify |
|---|---|---|---|---|
| large rich text, 509 KB | 2.0 MB (4×) · 31 ms | 15.8 MB (32×) · 176 ms | 16.2 MB (33×) · 111 ms | 63 MB (126×) · 615 ms |
| deep nesting, 100k `<div>`, 488 KB | 5.1 MB (11×) · **4.1 s** | **> 30 s** | 51 MB (108×) · **2.5 s** | **> 30 s** |
| attribute flood, 100k attrs, 868 KB | 4.6 MB (5×) · 22 ms | **> 30 s** | 19 MB (22×) · 112 ms | **> 30 s** |
| char refs, text + 1 attribute, 2.1 MB | 8.0 MB (4×) · 90 ms | 25 MB (12×) · 129 ms | 28 MB (13×) · 256 ms | skipped |
| unclosed formatting (adoption agency), 527 KB | 2.8 MB (5×) · **2.4 s** | 29 MB (56×) · 115 ms | 35 MB (68×) · **3.2 s** | **> 30 s** |
| huge table (foster parenting), 1.1 MB | 3.9 MB (4×) · 67 ms | 42 MB (40×) · **4.5 s** | 30 MB (28×) · 302 ms | 232 MB (219×) · 2.0 s |
| rich text, 50 MB | 4.0 MB · 1.2 s | **> 30 s** | 507 MB (10×) · 8.8 s | skipped |

**Fixed footprint** (fresh process): import time / heap after import /
first rich-text call: htmlparser2 21 ms / 1.2 MB / 4.2 ms; parse5 22 ms /
1.2 MB / 10 ms; sanitize-html 48 ms / 2.4 MB / 14 ms; isomorphic-dompurify
736 ms / 34 MB / 39 ms.

### Targets

Parse + sanitize + serialize at **50–100 MB/s on rich text** (about 10×
sanitize-html and 100× DOMPurify on jsdom), and plain text at near
`indexOf` speed. BENCHMARKING.md reports these next to the measured
values; they are goals, not gates.

### The memory budget

BENCHMARKING.md's retained-memory gate (6 MB + 256 KB) is this budget: a
parser may keep up to **4 MB** of buffers for reuse across calls (with a
round-trip reparse, both parses together), and a serializer up to
**2 MB** of output buffer. Anything over that is dropped after the call,
so a single 50 MB input never pins memory. The proof of concept also
dropped a serializer buffer grown past 1 Mi UTF-16 units.

### Where the proof of concept got to

The proof of concept did not meet the targets. Its public `sanitize()` took
1.8 / 191 / 364 / 22,592 µs on the four corpus cases (about 27 MB/s on
rich text, 3.5–4× sanitize-html), allocated about the output string per
call (186 B / 5.2 KB / 8.1 KB / 504 KB), grew 1.49 KB per 1,000 calls, and
retained at most 4.34 MB. Its bundle was 66.1 KB minified and gzipped.
Its parser alone (no sanitizing) took 107–144 µs on rich text against
parse5's 278–300 µs; its tokenizer ran at about 2× htmlparser2's
(≈ 90–100 MB/s on rich text); serializing ran at about 115–140 MB/s.

## 7. Design suggestions

What worked, or was designed and measured, in the proof of concept. None
of it is required; each is a starting point the rewrite can take or beat.

**One pass, no DOM.** Tokenizer → tree builder (with the sanitizer inside
it, section 1) → serializer, producing a string. The spec can reparent
nodes after creation (adoption agency, foster parenting, template
contents), so a real tree is needed, but it need not be objects.

**A struct-of-arrays arena.** A node is an index into parallel typed
arrays (kind, namespace, tag id, flags, five links, four per-kind data
slots): 42 bytes per node, 44–51 with attributes and decoded text, about
2.0–2.4 bytes of arena per input byte. Reparenting is integer writes.
Strings are `(start, end)` ranges into the input, or into a side buffer
when decoded (character references, NUL, CR/LF), so verbatim text stays a
slice of the input. Elements recreated by the adoption agency or
reconstruction share their original's attribute records, so records must
be immutable once written. Walks must be iterative: 100k-deep input is
normal for a fuzzer. Measured costs: allocating wrote 13 typed arrays per
node (packing kind/ns/tag/flags into one Int32 would cut stores), and
growth by doubling peaked at about 9× the input on a 50 MB input (sizing
from the input length up front would cut copies).

**Integers on the hot path.** Known tag and attribute names map to small
integer ids through a generated lookup; allow and drop decisions are
typed-array reads by id; a config compiles once into those tables, so the
per-call config cost is near zero. Unknown names need interning per parse
(below).

**A pull tokenizer with token data in fields.** Character tokens as runs,
input preprocessing folded into scanning, named references from a
generated compact trie, no parse-error reporting on the hot path. Measured:
per-token overhead (about 40–50 ns) dominates tag-heavy input, and
tag-name hashing plus verification was about 30% of the messy case.
`Uint16Array` stores cost about 2 ns per unit for decoded attribute
values, where string slices and concatenation were about 10× cheaper per
unit (but allocate). The tokenizer's duplicate-attribute `Set` and its
attribute array retained 7.3 MB after a 100k-attribute flood until it
shrank them.

**The output buffer.** Four sinks for the same walk, µs per call:

| Input | `+=` | array `join` | `Uint16Array` + `fromCharCode` | `Uint16Array` + `TextDecoder` |
|---|---|---|---|---|
| plain text, 0.1 KB | **0.28** | 0.36 | 0.92 | 0.73 |
| rich text, 5.1 KB | 73 | 113 | 62 | **46** |
| messy, 6.3 KB | **50** | 71 | 69 | 52 |
| large rich text, 509 KB | 11,148 | 27,069 | 7,023 | **5,028** |

Ropes are cheap to build but slow to flatten when made of thousands of
tiny pieces. `TextDecoder('utf-16le')` replaces lone surrogates, so it is
only safe when `input.isWellFormed()`. Cons strings (the bench corpus is
built by concatenation) have a `charCodeAt` about 2× slower than flat
strings.

**Skipping the round-trip reparse when it can't fail.** Reparsing and
comparing every output cost +54% on the messy case and would cost +77% /
+94% on rich and large rich text. The proof of concept's serializer
computed a sound "plain" flag: true only in a `body` or `div` context when
every emitted element is an HTML element whose start tag is a plain
insertion at the current node in "in body" (no implied end tags, no
reconstruction or adoption agency, no mode change), which holds for 3 of
the 4 corpus cases and about 76% of WPT tree-construction inputs under the
default config. The comparison itself was about 20% of the reparse when
done on ranges without materializing strings. More than one round was
needed for 5 of 1,767 WPT inputs (all `a` in `a` or `a` around a table),
and the second round was always stable.

**Bounding the super-linear loops** (section 5). Designed, not built:

- *D1, the stack of open elements* as an indexed list: entries in a pool
  with an order label, each linked into a chain per (name id, namespace)
  and per category (scope boundaries, special, the `li` stop set, the
  reset-insertion-mode set, HTML). "Target above boundary" is then a
  comparison of two chain tops' labels, which makes R1–R5 O(1). The only
  middle insertion (the adoption agency's new element) takes a label from
  an order-maintenance structure (Bender et al. 2002), O(log D) amortized,
  which fixes R9. A simpler first cut, an array stack with the same
  chains, fixes every gated case and leaves only R9.
- *D2, the list of active formatting elements* as a linked list with
  per-tag and per-Noah's-Ark-class tails, the class interned per parse by
  an order-independent hash of the parsed attributes. Noah's Ark is then
  at most 3 steps back along the class chain (R6).
- *D3, name interning* for unknown tags per parse, with a seeded hash, so
  R2 and R5 are O(1) for unknown names too.
- *D4, `<html>`/`<body>` attributes* in a growable range of their own
  with a name set, which is allowed because those two are never cloned
  (R8).
- *D5, select bookkeeping* off when sanitizing (selectedness and
  `selectedcontent` clones never reach sanitized output), and for the
  parser interface a per-select cache updated in O(1) when an option is
  appended last, with a full recompute only after another kind of change
  (R7).

**Fast paths not yet built.** Input with no `<`, `&`, CR or NUL returned
unchanged at `indexOf` speed; "already clean" input (every emitted slice
is the input, contiguous and in order) returned as the original string.

**Rejected.** WASM (not pure TypeScript, and copying UTF-16 strings into
linear memory and back costs more than the work on typical inputs under
10 KB). Sanitizing from tokens without tree construction, as sanitize-html
does: fast, but it cannot match browser parsing, so it is unsafe by
design.
