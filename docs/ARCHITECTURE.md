# Architecture and plan

Rewriting the code? Start with [`REWRITE.md`](REWRITE.md): the brief, the
constraints and the gate checklist. This file is the full record.

## Goal

A zero-dependency TypeScript HTML sanitizer that is **exactly** WHATWG
spec-compliant (that's what makes it safe) and **as fast as possible** (that's
what makes it interesting). HTML parsing is a solved problem; doing it with
near-zero allocation in JavaScript is not.

## Baseline (what we're beating)

Node 22.22, this repo's `pnpm bench` (`bench/corpus.ts`), 700 ms budget per case:

| Input | floor: `indexOf('<')` | htmlparser2 tokenize (not spec) | parse5 (spec parse, no sanitize) | sanitize-html | isomorphic-dompurify |
|---|---|---|---|---|---|
| plain text, 0.1 KB | 0.3 µs | 3.2 µs | 11.7 µs | 6.7 µs | 19.5 µs |
| rich text, 5.1 KB | 5.8 µs | 113 µs | 295 µs | 685 µs (7.6 MB/s) | 6,806 µs (0.8 MB/s) |
| messy/adversarial, 6.3 KB | 9.5 µs | 203 µs | 453 µs | 1,009 µs | 10,910 µs |
| large rich text, 509 KB | 0.38 ms | 12 ms | 140 ms | 80 ms | 711 ms |

isomorphic-dompurify exhausted an 8 GB heap in an uncapped loop on the 509 KB
input, hence the iteration cap in `bench/run.ts`.

**Targets:** parse + sanitize + serialize at ≥ 50–100 MB/s on rich text
(~10× sanitize-html, ~100× DOMPurify/jsdom); plain text at near `indexOf`
speed. These are goals to measure against, not promises.

## Design principles

1. **One pass, no DOM.** Tokenizer → tree builder → sanitizer → serializer.
   The output is a string; no node objects ever exist.
2. **Zero allocation in steady state.** All working memory lives in typed
   arrays that are reused across calls and only grow. The only per-call
   allocation should be the output string.
3. **Strings are offsets.** Tag names, attribute names/values and text are
   `(start, end)` ranges into the input. Strings are materialized only when
   unavoidable (decoded character references, NUL/CR replacement, unknown
   tag names), into a side buffer.
4. **Integers, not strings, on the hot path.** Known tag and attribute names
   map to small integer IDs via a build-time generated lookup. Allow/deny
   decisions are typed-array lookups by ID.
5. **Monomorphic, branch-predictable code.** A single `switch`-in-a-loop
   state machine over `charCodeAt`; no closures, no per-token objects, no
   polymorphic call sites. Bulk-scan runs of text with `indexOf` / sticky
   regexes, which run at native speed.
6. **Correctness gates speed.** Every optimization must keep the WPT ratchet
   green and survive the browser oracle. Never trade conformance for speed.

## Components

### 1. Tokenizer (`src/tokenizer/`)

Pull-based, allocation-free, spec-exact (WHATWG §13.2.5).

- `next(): TokenKind` advances and returns an integer token kind. Token data
  lives in reusable fields on the tokenizer: `tagId`, name range, `selfClosing`,
  attribute ranges in an `Int32Array`, text range, etc.
- The tree builder drives it and may switch the tokenizer state between tokens
  (RCDATA, RAWTEXT, script data, PLAINTEXT), set the "last start tag" for
  appropriate-end-tag checks, and toggle CDATA-allowed for foreign content —
  exactly as the spec's tree construction requires.
- Character tokens are emitted as **runs**, not single characters, with a flag
  saying whether the run is a verbatim slice of the input or was decoded
  (char refs, NUL, CR/LF normalization) into the side buffer. Whitespace-only
  runs are distinguishable cheaply (tree construction cares).
- Input preprocessing (CR/CRLF → LF, NUL handling) is folded into scanning,
  never a separate full-string pass.
- Named character references: a build-time generated compact trie in a typed
  array (≈2,200 entries, including legacy no-semicolon forms and the attribute
  "historical reasons" rule).
- Parse error reporting is **off the hot path**: optional and not needed for
  sanitization.
- Conformance: 100% of `vendor/html5lib-tests/tokenizer/*.test` (7,049 runs;
  `xmlViolation.test` excluded, it tests XML infoset coercion), parse errors
  not compared. Plus a fast-check differential test against parse5's
  tokenizer (`test/tokenizer-differential.test.ts`).

#### API contract (for the tree builder)

`src/tokenizer/index.ts`. One `Tokenizer` instance is reused across inputs
(`reset(input, state?, lastStartTag?)`); `next()` returns a `TokenKind`:
`EOF`, `CHARACTERS`, `NULL`, `START_TAG`, `END_TAG`, `COMMENT`, `DOCTYPE`,
`PROCESSING_INSTRUCTION`. Token data lives in fields and is **only valid
until the next `next()`**; copy what you keep.

- **Strings** are `(start, end, inBuf)`: a range of `tok.input`, or of
  `tok.buf` (a `Uint16Array`, reset by every `next()`) when `inBuf`.
  Off the hot path, `text()`, `name()`, `attrName(i)`, `attrValue(i)`,
  `publicId()`, `systemId()` and `str(start, end, inBuf)` materialize them.
  Strings are fully preprocessed: CR/CRLF → LF, NUL → U+FFFD where the spec
  says, character references decoded, tag/attribute/DOCTYPE names
  ASCII-lowercased.
- **Text**: `textStart/textEnd/textInBuf`. `CHARACTERS` runs are maximal
  only within a state and may be split anywhere (at markup, at decoding
  points, at an appropriate end tag), so treat consecutive runs as one
  stream. `textWsLen` = count of leading tab/LF/FF/space; the run is
  whitespace-only iff `textWsLen === textEnd - textStart`. U+0000 in the
  data and CDATA section states is emitted as-is as separate `NULL` runs
  (tree construction ignores them in body, replaces them in foreign
  content); `CHARACTERS` never contains U+0000 in those states. Other
  states already replaced NUL with U+FFFD.
- **Tags**: `tagId` (`TagId.*`, 0 = unknown; then use `name()`),
  `nameStart/nameEnd/nameInBuf`, `selfClosing`, `attrCount`, and
  `attrs: Int32Array` with `ATTR_STRIDE` slots per attribute: name
  start/end, value start/end, flags (`ATTR_NAME_IN_BUF`,
  `ATTR_VALUE_IN_BUF`). Duplicate attributes are already dropped. End tags
  carry attributes too (the spec keeps them; tree construction ignores them).
  `src/tokenizer/tag-ids.ts` also has `TAG_NAMES`, `SVG_TAG_ADJUST` (by ID)
  and `tagIdOf(name)`.
- **Comments**: data in the text fields. **DOCTYPE**: name in the name
  fields (`nameStart < 0` = missing), `publicStart/End/InBuf`,
  `systemStart/End/InBuf` (`start < 0` = missing), `forceQuirks`.
- **Processing instructions** (`<?target data?>`, in the current spec and
  `dom.ts`): target in the name fields, data in the text fields. `<?xml…`
  and `<?xml-stylesheet…` targets become bogus comments, per spec.
- **State control**, between tokens: `setState(State.RCDATA | RAWTEXT |
  SCRIPT_DATA | PLAINTEXT | DATA)` right after processing the start tag that
  requires it (a start tag's own emission already set the state to DATA and
  recorded it as the last start tag); `setLastStartTag(name)` for fragment
  parsing contexts; `cdataAllowed = true` while there is an adjusted
  current node not in the HTML namespace (must be current before the
  `next()` that would reach `<![CDATA[`).
- Every markup construct is tokenized to completion within one `next()`;
  between calls the tokenizer is always in one of the `State` text states.
- Parse errors are not reported. The tree builder must still do its own
  token-level checks (e.g. acknowledging the self-closing flag).

Generated files (commit generator and output together):
`scripts/gen-tag-ids.ts` → `src/tokenizer/tag-ids.ts`;
`scripts/gen-named-refs.ts` (from `scripts/data/entities.json`, the spec's
`entities.json`) → `src/tokenizer/named-refs.ts`.

### 2. Tree builder on an arena (`src/tree/`)

WHATWG tree construction (§13.2.6) and fragment parsing (§13.4) as of the
spec in October 2026 (whatwg/html `de953a7`), including processing
instructions, the customizable `<select>` parser changes, and content
patching (`<template for>`). The spec can reparent nodes after creation
(adoption agency, foster parenting, template contents, patching), so it
builds a real tree, as a **struct-of-arrays arena**: a node is an integer
index into parallel typed arrays, and reparenting is a few integer writes.

Files: `arena.ts` (the `Tree` and its layout), `builder.ts` (`TreeBuilder`:
insertion modes, dispatcher, foreign content, select/selectedcontent
hooks, patching), `tags.ts` (per-`TagId` category tables), `dump.ts`
(html5lib dump and `src/dom.ts` conversion, off the hot path),
`pseudo-attrs.ts` (processing instruction pseudo-attributes, patching only).

The test harness dumps the arena directly (`dumpArena`, same format as
`src/tree-dump.ts`); `toDom` converts to `src/dom.ts` objects for
debugging, and a test checks both agree on every WPT input. Neither is on
the parse path.

#### Arena layout

Node 0 is the null node; `tree.count` nodes are allocated (including 0).

| array | type | meaning |
|---|---|---|
| `kind` | `Uint8Array` | `NodeKind`: ELEMENT 1, TEXT 3, PROCESSING_INSTRUCTION 7, COMMENT 8, DOCUMENT 9, DOCTYPE 10, FRAGMENT 11 (DOM `nodeType` values) |
| `ns` | `Uint8Array` | `NamespaceId` of elements: HTML 1, SVG 2, MATHML 3 |
| `tag` | `Uint16Array` | `TagId` (namespace-independent; 0 = unknown name) |
| `flags` | `Uint16Array` | `NodeFlag` bits, below |
| `parent`, `firstChild`, `lastChild`, `nextSibling`, `prevSibling` | `Int32Array` | links (0 = none) |
| `a`, `b`, `c`, `d` | `Int32Array` | per-kind data, below |

| kind | `a`, `b` | `c`, `d` |
|---|---|---|
| ELEMENT | attribute records `[a, b)` | name range when `tag` is 0; HTML `template`: `c` = its contents (a FRAGMENT node); `option`: `d` = cached nearest select |
| TEXT | first data segment | first and last extra segment (`segs`), 0 if none |
| COMMENT, PI | data range | PI target range |
| DOCTYPE | attribute records: `a` = (name: doctype name, value: public id), `a + 1` = (value: system id) | — |

42 bytes per node; with attributes and decoded text, 44–51 bytes per node
and 2.0–2.4 bytes of arena per input byte (UTF-16) on the bench corpus.

**Strings** are ranges into `tree.input`, or into `tree.chars` (the arena's
own `Uint16Array`) when a flag says so: `DATA_IN_BUF` for `a..b`,
`NAME_IN_BUF` for `c..d`, and per attribute record. Everything is fully
preprocessed and decoded (character references, CR/LF, NUL). Element names
come from `TAG_NAMES[tag]` (SVG names via `SVG_TAG_ADJUST`), or `c..d` for
unknown tags; `tree.localName(n)` does both.

**Text** nodes hold a chain of segments: the first in `a..b`, more in
`segs` (`SEG_STRIDE` = 4: start, end, flags (1 = in `chars`), next). The
builder extends the last segment when the new run is contiguous, so
almost every text node is one segment, and verbatim input stays a slice of
the input. Adjacent text is merged per spec (the parser never creates two
adjacent TEXT siblings; `selectedcontent` clones and patching can leave
them, as in a DOM).

**Attributes**: `attrs` (`ATTR_STRIDE` = 5 Int32 slots: name start/end,
value start/end, flags). Flags: `ATTR_NAME_IN_BUF`, `ATTR_VALUE_IN_BUF`,
and from bit 8 (`ATTR_ADJ_SHIFT`) an adjusted-name id for foreign
attributes (`ADJ_LOCAL_NAME`, `ADJ_PREFIX`, `ADJ_NAMESPACE`: SVG case
fixes, `definitionURL`, `xlink:`/`xml:`/`xmlns` namespaced attributes); 0
means the name is the record's range. Elements recreated by the adoption
agency or formatting reconstruction **share** their original's records, so
records are immutable once written (`<html>`/`<body>` attribute merging
copies to a new range).

**Flags** (`NodeFlag`): `DATA_IN_BUF`, `NAME_IN_BUF`,
`HTML_INTEGRATION_POINT` (MathML `annotation-xml` with an HTML `encoding`),
`SELECTED` (option selectedness), `SELECTEDCONTENT_DISABLED`; `IN_STACK`
and `IN_FORMATTING` are builder-internal and meaningless after a parse.

The stack of open elements and the list of active formatting elements
(marker = 0) are `Int32Array` stacks; per-`TagId` counts of HTML elements
on the stack make "has X in scope" O(1) when X is absent.

#### API contract (for the serializer and sanitizer)

- `new TreeBuilder({ retainBytes })` (default 4 MiB) is the reusable unit;
  `builder.parseFragment(html, context = 'div', { scripting })` and
  `builder.parseDocument(html, { scripting })` return a `Tree`.
  `parseFragment`/`parseDocument` in `src/parser.ts` use one shared builder.
  `context` is the html5lib format: `'div'`, `'svg path'`, `'math mi'`,
  `'template'`, … (an element with no attributes, no ancestors, in a
  no-quirks document). Scripting defaults to on, as in browsers.
- **Walking**: start at `tree.root` (DOCUMENT or FRAGMENT) and follow
  `firstChild`/`nextSibling`; HTML `template` elements keep their contents
  under `c` (`tree.templateContents(n)`), not as children. Walk
  iteratively: depth is unbounded (100k-deep inputs are tested). Nodes
  unreachable from the root (detached by the adoption agency, frameset,
  patching or selectedcontent updates) are garbage; never scan the arrays
  linearly.
- **Strings**: compare and copy ranges without materializing them;
  `tree.str/data/localName/attrLocalName/attrValue/attrNamespace/attrPrefix`
  materialize (allocating) off the hot path.
- **Lifetime**: a returned tree is the builder's arena, valid until that
  builder's next parse or `release()`. A tree whose buffers exceed the
  retain limit is handed over instead: the builder starts the next parse
  with a fresh arena, so the caller owns it and nothing large stays
  reachable once the caller drops it. After every parse the tokenizer
  drops its input and shrinks its own buffers when over the limit
  (`Tokenizer.releaseIfLarger`). `release()` drops everything.
- **Fragment parsing** builds into the FRAGMENT root directly (the spec's
  insertion target redirection for the context's `html` root).
- Not modeled: script execution, `document.write`, custom elements,
  declarative shadow roots (off, as for `innerHTML`/`DOMParser`), a
  parser sanitizer configuration for document parsing (fragment parsing
  takes one: `ParseOptions.sanitizer`). `selectedcontent` updates the
  spec queues as microtasks (when an `option` is moved) are not applied;
  the synchronous ones are (option popped; selectedcontent or option
  inserted while connected).

#### Notes for the serializer and sanitizer

- The spec now integrates a sanitizer into the parser (§13.2.4 "parser
  sanitizer configuration", the insertion target redirection map, extra
  adoption agency steps for "replace with children"). Phase 4 should
  follow it: removed elements are still created and pushed, so the parse
  continues identically, which fits "parse everything, then flag".
- Content patching moves a `<template for>`'s contents out of the inert
  template into the live tree at `<?marker?>`/`<?start?>…<?end?>`
  processing instructions. Browsers implementing it will do the same with
  sanitizer output, so the sanitizer must drop `for` on templates or drop
  PIs (or both) unless it vets the patched content like any other.
- Chromium decodes some legacy character references in attributes that
  the spec leaves literal (see "Browser oracle findings"), so attribute
  values must be re-escaped on output even when they are verbatim input
  slices containing `&`.
- `maxDepth`: see "Browser oracle findings" for how Chromium flattens deep
  trees. Output depth counts from the sanitized fragment's root, but the
  browser's limit counts from wherever the fragment ends up.

### 3. Sanitizer during construction (`src/sanitize/`)

- A config is compiled once (per Sanitizer and method, on first use) into typed-array tables
  (per-tag allow/drop/unwrap, per-attribute allow, URL-attribute set). Per-call
  setup cost ≈ 0.
- **Disallowed nodes are still parsed and inserted**, then flagged. A dropped
  `<table>` or `<svg>` still changes how everything after it parses; skipping
  it during parsing is exactly how mXSS bugs are made.
- URL and other value checks only materialize the strings they must inspect.
- Default policy: follow the WHATWG Sanitizer API's safe default config, tested
  by `vendor/wpt/sanitizer-api/*.dat`. DOMPurify- and sanitize-html-compatible
  presets come later, as configs over the same engine.

#### Decided defaults (accepted by the project owner)

These hold in every preset unless a config explicitly opts out, and the opt-out
is documented as unsafe where it is.

1. **`maxDepth` = 256.** Chromium caps its stack of open elements at 512 (see
   "Browser oracle findings"); deeper nodes are reparented, so deeper output
   would parse differently. Nodes nested deeper than `maxDepth` below the
   fragment root are dropped with their descendants, leaving 256 levels of
   headroom for the page's insertion point. The parser itself still parses
   every depth exactly per spec.
2. **Content patching is neutralized.** The `for` attribute is always removed
   from `<template>`, and processing instructions are always dropped from the
   output. The parser keeps implementing content patching per spec; sanitized
   output just can never trigger it. (The current HTML spec parses PIs, added
   with content patching in 2025; no browser ships it yet, so today's
   browsers would reparse a PI as a bogus comment and the round trip would
   break; and patching moves content out of inert templates into the live
   page.) Dropping PIs is a decided default, the reason for the 11
   processing-instruction runs in the WPT ratchet.
3. **`<selectedcontent>` is emitted empty.** The parser keeps the spec's
   behavior of cloning the selected option into it; the serializer drops its
   children, and browsers repopulate it themselves. Avoids a spec-vs-Chromium
   difference (Chromium doesn't clone for `innerHTML`).
4. **Depth-proportional work under hostile nesting** (e.g. scope checks for
   `<li>` under 100k `<div>`s) is a slow-input DoS risk: every token must cost
   O(1) amortized (O(log n) at worst) while the tree stays spec-exact. Design:
   section 8; verified by `pnpm bench:complexity --check`.

#### Status of phases 3–4 (steps 1–5 done)

Spec text followed: whatwg/html `source` at `de953a7` (same commit as the
tree builder; the Sanitizer API now lives there: "HTML sanitization",
"parser sanitizer configuration", "insertion target redirection map", the
adoption agency's sanitizer steps). WICG/sanitizer-api at `c56c3d7` only
holds the explainer now. WPT pinned at `vendor/wpt/REVISION` (831ff48).

**Key finding: the spec sanitizes *inside* the parser**, and the WPT
expectations depend on it (`sanitizer-in-adoption-agency.sub.dat`,
`sethtml-tree-construction.sub.dat`). Removed / replaced-with-children
elements are created and pushed (the parse continues identically, so it
is still "parse everything, then flag"), but never inserted; insertions
into a replaced element are redirected to where it would have been, and the
adoption agency algorithm has extra steps. Parse-then-unwrap gives
different trees, e.g. `<b><div><section>Text</b>after` with
`replaceWithChildrenElements: ["div","section"]`. Attributes are filtered at
element creation, but Noah's Ark still compares the *parsed* attributes.

**Done (committed):**
- `scripts/update-wpt.sh` now vendors the whole `sanitizer-api/` WPT
  directory (`.dat` + `.html` + `support/`), re-run at the pinned revision.
  Not yet trimmed to what the tests use.
- Tree builder: opt-in parser sanitizer configuration (`ParseOptions.sanitizer`,
  a `ParserSanitizer` hook interface + `SanitizerAction` in
  `src/tree/builder.ts`; fragment parsing only). New `NodeFlag.SANITIZE_REMOVE`
  / `SANITIZE_REPLACE` (copied to clones), `ATTR_REMOVED` record flag
  (dumps and `attrIndexOf` skip removed records; `sameAttrs` doesn't), the
  redirection map as node-indexed `redirParent/redirRef` (shrunk with the
  stacks), redirect applied in `place()`, `sanitizedInsert()` (spec guards +
  remove/replace) in `insertElement` and `startTemplate`, comment/PI
  filtering, and `adoptionAgencySanitized()` (pendingRedirects, lastNode
  nulling, newElement actions, below-node redirect updates). With no
  sanitizer none of it runs: WPT ratchet unchanged (6).
- `mergeAttrs` (html/body start tags in body) filters the attributes it adds
  and ignores removed records in its duplicate check (bug: it did neither;
  `sanitizer-duplicate-html-body.html`'s fragment case caught it).
- `src/sanitize/`: `config.ts` (WebIDL conversion of a `SanitizerConfig`:
  strings vs `{name, namespace}` dictionaries with each list's default
  namespace, `ToString` of non-objects, sequences from any iterable, members
  in lexicographic order; canonicalization; validity → `TypeError`; "remove
  an element / attribute", "remove unsafe", "get a sanitizer config from
  options" for the safe and unsafe methods), `constants.ts` (the built-in
  safe default and baseline configs, non-replaceable elements, event handler
  names), `compile.ts` (`CompiledSanitizer implements ParserSanitizer`:
  element actions by (namespace, TagId) in a `Uint16Array` plus a range-hashed
  `NameTable` for unknown names; attribute ids from the adjusted-name id or
  the hashed raw name; global list flags in a `Uint8Array`, per-element
  lists as an element × attribute flag matrix; the `javascript:` URL check
  scans the value in place for the scheme prefix as the URL parser reads it,
  nothing materialized), `parserSanitizer(sanitizer, safe)`.
- Tests: `test/sanitizer-wpt.test.ts` runs every WPT sanitizer-api `.dat`
  case (222, incl. the `TypeError` ones) and the fragment-parsing inline
  cases of six `.html` runners (basic-filtering, javascript-url, Noah's Ark,
  processing instructions, duplicate html/body, html5lib-basics; 794 runs)
  through the builder hooks, comparing tree dumps (attribute order ignored,
  WPT's comment format). **All pass**; no known failures.
  `test/sanitize-config.test.ts`: conversion/canonicalization/validity unit
  tests (ported from `sanitizer-config.html`, `sanitizer-removeUnsafe.html`),
  the compiled tables vs a string-based transcription of the spec's
  algorithms on generated configs × trees, well-formedness of sanitized
  parses, and differential properties: replacing a non-special element
  (`span`, `b`, `a`, `nobr`, unknown) with its children gives exactly the
  tree of unwrapping it after an unsanitized parse (modulo text-node
  merging), and removing void elements / `span` / `b` matches deleting them.

Findings and deviations (sanitizer):
- No builder hook bugs found besides `mergeAttrs`; the differential runs
  (100k+ generated inputs) agree.
- Navigating URL attributes: the spec at `de953a7` only marks `a href`
  among HTML elements, but WPT (`sanitizer-javascript-url.html`) also
  expects `area href`, `form action`, `button`/`input formaction`; we follow
  WPT (strictly safer).
- List items are identified by name and namespace (duplicates,
  intersections, contains, remove). The spec's map equality would also
  compare an `elements` entry's attribute lists; WPT and browsers don't.
- Event handler content attributes = the spec's index of event handler
  content attributes + `onabort`/`onwebkit*` + other specs' handlers
  Chromium knows. In the safe methods, an attribute that remove-list mode
  allows only because no list names it is also dropped if it starts with
  `on`: "remove unsafe" sets the `$onAttributes: false` extension in
  remove-list mode (section 7, rule 14), and the compiled tables read it
  from the config.
- The default config's HTML elements are the 75 the spec marks Default,
  including `sup` (the hand-extracted list this section had missed it; the
  spec defines `sub` and `sup` together).
- [stricter] `javascript:` URL check: wherever `javascript:` URLs are
  removed (`javascriptURLs` false, so always in `sanitize()`), a URL
  attribute the check covers (the navigating URL attributes above, SVG
  `a` `href`/`xlink:href`, MathML `href`/`xlink:href`) is also removed when
  its value fails the URL parser but starts with `javascript:` as the
  parser reads it (leading C0 controls and spaces stripped, ASCII tabs and
  newlines removed anywhere, ASCII case-insensitive), e.g.
  `javascript://exa mple/%0Aalert(1)`. The spec keeps such a value ("contains
  a javascript: URL" needs a parsed URL; WHATWG browsers don't navigate to
  it), but lenient consumers (old browsers, email clients, webviews) might
  run it. Other unparsable URLs (`https://exa mple/`) are kept;
  `sanitizeUnsafe()` with `javascriptURLs: true` keeps everything.
- Two spec checks are approximated, unreachable as far as we can tell:
  "map[belowNode] exists" is `SANITIZE_REPLACE` (a replaced template has
  the flag but no entry; templates push a formatting marker, so none can be
  below newElement), and the adoption agency's host-including ancestor
  check doesn't cross from template contents to their template (contents
  fragments don't link to their host).
- Not implemented: document parsing with a sanitizer
  (`Document.parseHTML`), declarative shadow roots, the `is` attribute.
  (The `Sanitizer` class's `get()` and modifier methods came with step 5.)

- `src/serialize/` (step 3 of the original list): spec fragment
  serialization plus sanitize mode; see "4. Serializer" for the design,
  rules, deviations and numbers. Tests: `test/serialize.test.ts` (unit
  tests per rule, WPT round trips, parse5 differential, exhaustive comment
  check).
- Round-trip guarantee (step 4): `src/sanitize/sanitize.ts`
  (`SanitizeEngine`, `sanitize()`; internal, not exported from
  `src/index.ts`), `Serializer.plain` / `Serializer.log`,
  `src/serialize/match.ts` (`TreeMatcher`). See "Round-trip guarantee"
  below for the design, numbers and findings.
- ✅ Public API (step 5, since reshaped into the browser's own shape: the
  `Sanitizer` class and `sanitize` / `sanitizeUnsafe`, section 7;
  `src/sanitizer.ts`, the only exports of `src/index.ts` besides two
  types), the `$`
  extensions compiled into the engine (`src/sanitize/extensions.ts`,
  `src/sanitize/compile.ts`), the CSS filter wired in for style values, the
  execution oracle (the parser is internal, `src/parser-entry.ts`). See "Public
  API (step 5): implementation" below for the design, deviations, tests and
  numbers.

#### Round-trip guarantee

`SanitizeEngine.sanitize(html, { sanitizer, context, scripting, maxDepth })`
(defaults: the safe default config, context `body`, scripting on, 256):

1. Parse with the parser sanitizer configuration, serialize in sanitize
   mode. The serializer computes a sound **plain** flag (below); if set,
   return the output.
2. Otherwise reparse the output (same context and scripting flag, no
   sanitizer; a second `TreeBuilder`, since the vetted tree must stay
   valid) and compare it with the **emitted tree**: the serializer's `log`
   records, in document order, every element start (node index), text,
   comment and doctype it emitted and a 0 per element end, so removed
   nodes and attributes, unwrapped elements and every sanitize-mode drop
   are already left out. `TreeMatcher` walks the log and the reparsed
   arena together and compares kinds, namespaces, tag ids (names for
   unknown tags), attribute records in order (adjusted-name ids, else name
   ranges; value ranges), comment data and text, all as ranges into each
   tree's input or side buffer, nothing materialized. Equality is
   `isEqualNode` modulo text merging (a run of emitted text nodes must be
   one reparsed text node with the concatenated data, or none if empty).
   The two rules the log can't express are repeated: `for` on `<template>`
   is never emitted, and a `<selectedcontent>`'s reparsed children (the
   parser's clone of the selected option) are not compared. Equal: return
   the output.
3. On a mismatch, sanitize the *output* again (full parse with the
   configuration, serialize) and go back to 1; at most 4 sanitize passes
   (`MAX_ROUNDS`), else `''`. A round whose output equals its input gives up
   at once (parsing and serializing are deterministic, so every later round
   would repeat it). Context `script` / `svg script` → `''` without parsing
   (setHTML's "parse HTML for insertion"), unless the engine option `safe`
   is `false` (`sanitizeUnsafe`, section 7): then they parse like any other
   context, as script data.

**The plain flag** (`Serializer.plain`, sanitize mode only) is true only for
an HTML `body` or `div` context when every emitted element is an HTML
element whose start tag, with the emitted ancestors as the stack of open
elements, is a plain insertion at the current node in "in body": no implied
end tags, no formatting reconstruction or adoption agency, no insertion
mode change. Since every emitted element's end tag comes when it is the
current node, the list of active formatting elements then only ever holds
open elements, so reconstruction is a no-op and the adoption agency always
finds the current node. Per "in body" start tag group (`tags.ts`):

- never plain: `html head body frameset frame`, head-rules tags (`base
  link meta style script template title noframes basefont bgsound`), `form`,
  `button`, `applet marquee object`, the table family, `select option
  optgroup`, `textarea xmp iframe noembed noscript plaintext`, `image`,
  `math`/`svg` (so no foreign content), `selectedcontent`, `command`, any
  doctype;
- "any other" start tags, void elements, `input`, `param source track`:
  plain;
- p-closers (`address … ul`, `hr`, `p` itself, and also the headings, `pre
  listing`, `li`, `dd dt`): only with no `p` open (conservative: only
  button scope counts);
- headings: also not as a child of a heading; `li` (`dd`/`dt`): only with
  no `li` (`dd`/`dt`) open or under a special element other than `address
  div p li dd dt` (where the start tag's search stops);
- `a` and `nobr`: none open; other formatting elements: fewer than 2 of the
  same tag open (Noah's Ark needs 3 in the list);
- `rb rtc rp rt`: not under an element with implied end tags;
- `pre`/`listing` without the extra LF: not plain if the first unit
  emitted after the start tag is an LF (a dropped first child can expose
  later text that starts with one);
- U+0000 in emitted text or attribute values, U+0000 or CR in comments
  (only DOM edits leave them): not plain.

Soundness is argued above and tested (`sanitizeChecked` always reparses;
properties below); coverage targets rich text. Everything else is still
correct, just verified by the reparse.

**Results.** `test/sanitizer-wpt.test.ts` now runs the sanitizer-api cases
end to end through `sanitizeChecked` (since step 5: through the public API,
`test/sanitizer-api-wpt.test.ts`, with the cases below in the ratchet
baseline `test/baseline/sanitizer-api.json`): every output reparses to the tree it
was serialized from and is idempotent; **206 of 219** `.dat` cases (the 3
`TypeError` cases have no output) reparse to the expected tree, and the
other 13 are cases whose expected tree **no markup reparses to**, now listed
with their pinned output in `UNREPRESENTABLE` (replacing
`KNOWN_REPARSE_FAILURES`; ratchet: a listed case must still differ): the 10
table-structure cases (7 converge in round 2 to the content without the
table parts, e.g. `<table>x<tr><td>y` with `table` replaced → `xy`; 3 give
`''` because every reparse re-creates the implied `tbody` / `tr` /
`colgroup` the config replaces), the `foreignObject`-replaced HTML `div` in
`svg` (dropped by the serializer, `<svg></svg>`), and the two
`setHTMLUnsafe` cases on a `script` context (then `''` by design; they
pass since `sanitizeUnsafe` parses a `script` context as script data,
section 7 rule 10). Inline
runs: 783 of 794 reparse to the expected tree; the 11 others are the
processing-instruction cases (decided default 2), unchanged.
`test/sanitize.test.ts`: properties over `htmlArbitrary` and a rich-text
generator × generated configs (safe, unsafe, none) × 17 contexts (incl. `script`, `template`, `select`, `svg path`, `math mi`) ×
scripting × `maxDepth` (output verified even when plain, idempotent), plain
flag unit tests (set for rich text; unset for redirection-built `li` in
`li`, heading in heading, `p` in `p`, …, each checked to really mismatch),
fixpoint tests, and 72 mXSS patterns (namespace confusion with `style` /
`mglyph` / `malignmark` / `annotation-xml` / integration points, noscript,
raw-text and RCDATA end tags inside attributes, comments and CDATA, table
foster parenting, nested forms, `</p>` / `</br>`, select, templates,
`javascript:` variants, deep nesting), each sanitized under the default
config in `body` and `div` with scripting on and off and reparsed in both
contexts and scripting modes: verified, idempotent, and no dangerous element,
event handler, `srcdoc` or `javascript:` URL in any reparse. 3 × 100k-run
property sessions (~290k sanitize calls each): no failure; ~47% plain,
~30 calls per session needed a second round, none gave up.

Plain-path hit rate (default config, body context): bench corpus plain
text, rich text and large rich text are plain, messy is not (3 of 4); the
adversarial inputs: 4 of 5 (not the huge table); WPT tree-construction
`#data` inputs: 1,340 of 1,767 (75.8%; 42.4% with no config, where tables,
forms and foreign content survive); `htmlArbitrary` (2,000, seed 42):
94.7%. More than one round: 5 of the 1,767 WPT inputs (8 with no config),
all `a`-in-`a` / `a` around a table, the parser-only nesting class noted in
"4. Serializer"; second round always stable. Gave up (`''`): only the 3 WPT
config cases above.

Cost (Node 22.22, flat strings, median µs per call; "base" = sanitized
parse + sanitize-mode serialize, no round trip):

| Input | base | `sanitize` | always verify (`sanitizeChecked`) |
|---|---|---|---|
| plain text, 0.1 KB (plain) | 0.9 | 1.0 | 1.8 |
| rich text, 5.1 KB (plain) | 146 | 140 | 257 |
| messy, 6.3 KB (not plain, 1 round) | 174 | 267 | 254 |
| large rich text, 509 KB (plain) | 14,421 | 14,870 | 27,926 |

So verification costs about +54% on the messy case (reparse of the 4.0 KB
output 74 µs, match 14 µs; the match is ~20% of the reparse on every case)
and would cost +77% / +94% on rich / large rich text if every output were
checked: the plain flag saves that on the common case, where `sanitize`
is within noise of base (+3% on the large case). `pnpm bench` has `ours:
sanitize` and `ours: sanitize, always verify` lines. (With the two builders
splitting a 4 MiB retain limit, the 509 KB case's 3.3 MB arena was handed
over every call: 16.7 ms; hence the retain rule below.) `pnpm bench:memory --check` covers
`sanitize` now (from `src/sanitize/sanitize.ts`): allocation per call 242 B
/ 5.2 KB / 8.1 KB / 504 KB on the corpus (≈ the output string); retained
after the large and adversarial calls ≤ 4.34 MB (the builder's arena plus
the serializer's output buffer, which the check now allows on top of the
builders' 4 MB: `serializerRetainBytes`, 2 MB).

Findings and deviations (round trip):
- Step 4's design as approved, plus the "stuck" early exit (sound: a round
  whose output equals its input is repeated exactly by every later round).
- The 10 table cases can't "pass" as reparsing to the expected tree: the
  expected trees (`tbody` at the fragment root, `td` directly in `tbody`,
  …) aren't producible by any markup. They now pass the guarantee instead,
  with their outputs pinned.
- Serializer fix found by the idempotence property: the extra LF after
  `<pre>` was added even when `maxDepth` then dropped the text it was for
  (`<h3><strong><pre>\n\n` at `maxDepth` 3 gave `<pre>\n</pre>`, which
  sanitizes to `<pre></pre>`).
- Tree builder fix found by `bench:memory` once it ran `sanitize`: the
  parser sanitizer's "is the element an inclusive ancestor of the parent"
  guard walked the parent chain on every insertion, O(depth): 100k nested
  `<div>`s took 9.75 s. It only walks for an element that has children now
  (a new element has none; the adoption agency's can), 30 ms.
- Retain limit: each builder may keep up to `retainBytes` (4 MiB); when the
  two together exceed it after a call, the checker builder is replaced by a
  fresh one, so the parser keeps its warm arena (the 509 KB case needs
  3.3 MB) and plain calls never touch the checker.
- `SanitizeEngine.sanitizeChecked` (tests only) always reparses and reports
  `verified`; `rounds`, `plain` and `gaveUp` describe the last call.

#### Public API (step 5): implementation

Section 7 is the spec; this is how it is built and what it found.

- **Entry points.** `src/index.ts` exports `Sanitizer`, `sanitize`,
  `sanitizeUnsafe` and the types `SanitizerConfig` and `SanitizeOptions`,
  nothing else;
  `src/parser-entry.ts` (`parseFragment`, `parseDocument`, `dumpTree`, the
  arena tree and DOM types, `NotImplementedError`) was the experimental
  `pure-sanity/parser` subpath, a second tsdown entry and package export;
  it has since been removed and is internal (see section 7).
- **Keeping a config** (`src/sanitize/stored.ts`): `prepareConfig`
  (`src/sanitize/extensions.ts`; `prepareElement` and friends for one
  modifier argument) walks the object, reading known keys only (unknown
  keys are ignored at every level, rule 4), validates and takes out the
  `$` members by list index, and hands a plain `SanitizerConfig` to the spec's conversion,
  canonicalization and validity check (`src/sanitize/config.ts`;
  permissive defaults for a Sanitizer and for `sanitizeUnsafe`'s
  dictionary, restrictive for `sanitize`'s). Canonicalization maps lists
  one to one, so each `$` member goes back onto its canonical entry
  (`$value` on attribute entries, `$setAttributes` on element entries,
  `$urls` and `$onAttributes` at the top): the spec's modifier algorithms in `config.ts`
  (`allowElement`, `allowAttribute`, …) are generic over the entry type
  and so carry, replace and drop the data with its entry, taking a
  whole-entry equality (stable JSON) where the spec compares entries.
  `get()` exports a sorted deep copy.
- **Compiling a config** (per Sanitizer and method, on first use; cached
  until a modifier changes the configuration; a dictionary on every call):
  for `sanitize`, a copy goes through `removeUnsafeWithExtensions` (the
  spec's "remove unsafe", then `$onAttributes: false` in remove-list mode,
  no `javascript` scheme key in URL policies and no unsafe
  `$setAttributes`; `Sanitizer.removeUnsafe()` runs the same
  function on the configuration itself); `extensionsOf` collects the `$` data
  into the compiler's maps. `CompiledSanitizer` then compiles the extensions
  next to the spec tables: every attribute name a rule, `$urls` or
  `$setAttributes` mentions gets an attribute id; a per-id flag says
  whether an allowed value needs a look; rules are an index per attribute
  id (global) and per (element entry × attribute id), so the element's
  rule beats the global one by lookup order. Patterns compile to a `Set`
  of exact strings plus globs split on unescaped `*` into unescaped literal
  segments (prefix, suffix, then leftmost
  `indexOf` per segment: linear, no backtracking; a 100 KB value against
  `*a*a*…*b` is tested). URL policies compile to `UrlChecker`; style rules
  to the CSS module's `CompiledCssPolicy` (glob value predicates, a
  `urlCheck` callback, `anyProperty` for `$urls` on unruled style values).
- **Per call**, nothing about the config runs except the table reads.
  Values are materialized only for attributes whose flag is set (rules,
  and URL-valued names when `$urls` is set). `tokens`, `style` and `$urls`
  on style rewrite a value: the new string goes to the tree's side buffer
  and the attribute record points there (`ATTR_VALUE_IN_BUF`), so the
  serializer, the plain flag and the round-trip matcher see it like any
  decoded value. `$setAttributes` uses a new optional `ParserSanitizer`
  hook, `addAttributes`, called for kept elements after
  `filterAttributes`: the element's attribute records are copied to a new
  range with same-named live records flagged removed and the set ones
  appended (names lowercased and adjusted for SVG/MathML as the parser
  would, e.g. `viewBox`, `xlink:title`). Clones made by the adoption
  agency and reconstruction share the range, so they carry them too.
- **URLs.** `UrlChecker.allows` finds the scheme as the WHATWG URL parser
  does (leading C0/space stripped, tabs and newlines ignored), checks it
  against the `schemes` map (unset: anything but `javascript`), and parses
  with the built-in `URL` only for a scheme mapped to a host list, or a
  protocol-relative URL under a `protocolRelative` host list (against a
  fixed `https:` base), comparing the hostname and the port (section 7,
  "Resolved in implementation" 5). Two leading
  slashes of either kind make a URL protocol-relative (`\\evil`, `/\evil`).
  URL syntax is by attribute name: `srcset`/`imagesrcset` follow the HTML
  "parse a srcset attribute" URL extraction, `ping`/`archive` are
  whitespace-separated lists, `style` and the SVG presentation attributes
  that take `url()` (`fill`, `stroke`, `clip-path`, `mask`, `filter`,
  `marker-*`, `cursor`) go through the CSS filter, the rest are one URL.
  URL-valued names, on any element: `href`, `xlink:href`, `src`, `action`,
  `formaction`, `cite`, `poster`, `background`, `longdesc`, `data`,
  `codebase`, `manifest`, `dynsrc`, `lowsrc`, `classid`, `icon`, plus the
  lists above.
- **CSS.** A `style` rule filters the value with `src/css/filter.ts`
  (allowed properties, glob value patterns on the canonical value,
  `!important` kept or dropped, every `url()`/`image-set()`/`src()` string
  through the rule's `urls`, else `$urls`, else the spec's rule: any scheme
  but `javascript:`); output is the canonical re-serialization, never
  source text. `$urls` without a style rule filters any allowed `style`
  value the same way with every property allowed (the filter's dangerous
  properties, `expression()` and URL-taking substitutions are still
  dropped).

Ambiguities in section 7 were resolved the safe way; the list is in
section 7 ("Resolved in implementation").

Deviation found by the ported WPT tests: `attributeName` values with any
prefix before `:href` (`zlink:href`, `ylink:href`) are removed too, as
`sanitizer-svg-animate.html` expects (the spec text only lists `href` and
`xlink:href`; a document can bind any prefix to XLink). `" href "` and
`xlink:href:x` stay (WPT expects them kept).

Tests:
- `test/sanitizer-api-wpt.test.ts`: every WPT sanitizer-api `.dat` case
  (222) and every inline html5lib case of the `.html` runners (794 runs)
  through `sanitize` / `sanitizeUnsafe` (`div` and `p` contexts mapped to
  `body`; `new Sanitizer(c)` to ours; the `'default'` preset passed
  through, rule 7),
  output reparsed and compared, and checked idempotent: **994 of 1,016
  pass**; the ratchet baseline `test/baseline/sanitizer-api.json` holds
  the 11 unrepresentable trees from step 4 and 11 processing-instruction
  runs (decided default 2). Then
  the Sanitizer class files run as written (`test/support/wpt-harness.ts`:
  just enough testharness.js, and a fake `document` whose elements'
  `setHTML` / `setHTMLUnsafe` call ours): `sanitizer-config`, `-get`,
  `-modifiers`, `-removeUnsafe`, `-default-config`, `-base-immutable`
  and `-boolean-defaults.html`, **134 of 142 tests pass**; the other 8
  are in the same baseline: `Document.parseHTML` (2) and `appendHTML()`
  and friends (5) (DOM methods, rule 8), and the default config, where whatwg/html de953a7 (which `constants.ts` follows) lists a
  MathML `a` this WPT copy does not. `test/sanitizer-wpt.test.ts` keeps
  the builder-hook tree checks (all pass).
- `test/sanitizer-api-html.test.ts`: the `.html` tests checkable without a
  live DOM, ported by hand (41: boolean defaults, SVG animate, context,
  noscript, replace-with-children, inert document, config validity). Not
  ported: document parsing, custom elements, shadow roots, form owners,
  Trusted Types.
  `sethtml-noscript.html` shows the serializer's noscript rule: raw text
  with `<` is dropped (`<noscript></noscript>y`).
- `test/api.test.ts` (264): the class, each modifier's spec behavior and
  return value, `get()` (sorting, copies, round trips), the `sanitizer`
  option's kinds and their defaults, brand checks, other-copy Sanitizers
  (the shared marker), any object as a dictionary, cache invalidation, the
  extension-vs-modifier rules, the context option (each
  listed context; `html`, `form` and `script` behavior), unknown
  keys at every level, every extension's validation and behavior,
  per-element rules beating global ones, JSON round trips, the recipe, and
  the 72 mXSS patterns plus 10 aimed at the extensions under the default
  config and an extension-heavy one.
- `test/native-sanitizer.test.ts` (4): recognizing the browser's native
  `Sanitizer` by its captured `prototype.get` (a stand-in global installed
  before a fresh import): a real instance is used via `get()`, a
  prototype lookalike is read as a dictionary, ours is never native.
- `test/api-properties.test.ts`: generated configs with extensions over
  URL/CSS-heavy inputs (entity-encoded schemes, CSS escapes): idempotent;
  the reparse re-serialized is the output; `sanitize` never emits a
  baseline-removed element, an event handler, a `javascript:` navigating
  URL or an `href` animation; every URL and style declaration a policy
  governs passes again under the WHATWG `URL` parser (an oracle
  independent of `UrlChecker`). 3 × 100k-run sessions: clean.
- `fuzz/xss-oracle.ts` (`pnpm fuzz:xss`): see "Verification".

Numbers (Node 22.22, µs per call, `pnpm bench`, default iteration cap;
this run was slower than step 4's table overall: the internal engine line
measured 188 µs on rich text, against 140 there):

| Input | `createSanitizer().sanitize` (now `sanitize()`) | extensions config | sanitize-html | isomorphic-dompurify |
|---|---|---|---|---|
| plain text, 0.1 KB | 1.8 | 1.7 | 6.4 | 12.8 |
| rich text, 5.1 KB | 191 | 247 | 736 | 5,133 |
| messy, 6.3 KB | 364 | 265 | 747 | 8,676 |
| large rich text, 509 KB | 22,592 | 33,071 | 65,258 | 674,487 |

The public call is within noise of the internal engine; the extensions
config (`$urls`, a `tokens` rule, `$setAttributes` on links) keeps more of
the corpus (`title`, `href`); measured one at a time on rich text, each
of its extensions costs a few percent at most. `<p style>` with a style rule, HTML included: 12.7 / 20.4 /
57 / 15,128 µs on the short / typical / messy / large CSS cases
(sanitize-html: 41 / 63 / 205 / 24,336). `pnpm bench:memory --check` on
`createSanitizer().sanitize` (now `sanitize()`): allocation per call 186 B / 5.24 KB /
8.11 KB / 504 KB (≈ the output), leak run 1.49 KB per 1k calls of data
growth, retained after the large and adversarial calls ≤ 4.34 MB: all
thresholds pass. Bundle (rolldown, each entry alone): `pure-sanity` 186 KB
minified, **66.1 KB min + gzip**; `pure-sanity/parser` 120 KB / 44.4 KB.

### 4. Serializer (`src/serialize/`)

`src/serialize/serializer.ts`: `new Serializer().serialize(tree, opts)`
(reusable, not reentrant) or `serialize(tree, opts)` on a shared instance.
Internal for now (not exported from `src/index.ts`). Follows "Serializing
HTML fragments" at whatwg/html `de953a7`.

- **Walk**: iterative, over the arena directly, with an `Int32Array` stack
  of open elements (node + parent to restore; 100k-deep trees are tested).
  Template contents are walked instead of children. `ATTR_REMOVED` records
  are skipped and sanitizer-flagged elements honored (`SANITIZE_REMOVE`:
  skipped with descendants; `SANITIZE_REPLACE`: children only, not counted
  as a level), in both modes, although a sanitized parse never inserts
  flagged elements.
- **Options**: `sanitize` (mode, below), `context` (html5lib format, e.g.
  `'div'`, `'svg path'`, `'style'`: the element whose children are being
  serialized, i.e. `innerHTML` semantics; it decides literal text at the
  root and, in sanitize mode, namespaces; a void HTML context gives `''`;
  default none, as for a Document/DocumentFragment), `node` (serialize this
  node's children; an element is its own context), `scripting` (default
  true; `noscript` text is literal when on), `maxDepth`.
- **Spec mode** (default) is exactly the spec: text escapes `& U+00A0 < >`;
  attribute values `& U+00A0 " < >`; text under HTML `style script xmp
  iframe noembed noframes plaintext` (and `noscript` with scripting) is
  literal; void elements (+ `basefont bgsound frame keygen param`) have no
  end tag; foreign attributes serialize as `xlink:`/`xml:`/`xmlns:`
  prefixed names, `xmlns`, or their adjusted local name (`viewBox`,
  `definitionURL`); SVG element names get their case adjustments;
  comments `<!--d-->`, PIs `<?target data?>`, doctype `<!DOCTYPE name>`.
  Not modeled: the `is` value without an `is` attribute, shadow roots.
- **Sanitize mode** adds (decided defaults and the doc's step list, plus
  the safe choice where the list was ambiguous):
  - `&` is escaped in attribute values always: the output never reuses an
    input slice unescaped (text included), so Chromium's legacy-reference
    decoding in attributes can't bite.
  - CR → `&#13;` in text and attributes (a raw CR reparses as LF). Raw text
    and comments can't contain CR from a parse (no references there).
  - An extra LF after `<pre>`, `<textarea>`, `<listing>` when the first
    child is text starting with LF.
  - Processing instructions dropped; `for` dropped from HTML `<template>`
    (not from other elements, nor SVG `template`).
  - `<selectedcontent>` emitted empty; `<command>` (an unknown element to
    the spec, void in Chromium) emitted as `<command></command>`, children
    dropped.
  - Text-only HTML elements (`style script xmp iframe noembed noframes
    plaintext noscript textarea title`, and a context that is one) keep only
    their text children. Raw text containing `</` or `<!--` is dropped (an
    early end tag, or a script escape state that swallows `</script>`;
    neither occurs in a parse of the original, but this keeps the rule
    local), except directly under a raw-text context: no end tag follows
    it, and a fragment parse has no appropriate end tag, so it is emitted
    literally (`sanitizeUnsafe` with a `script` context). `noscript` text is kept only without `<`, `&` or CR, emitted
    literally (it then means the same with scripting on and off); the rule
    is per text node.
  - `<plaintext>`: its text, then the output ends (no end tags, no later
    siblings; everything after it would be its text anyway).
  - Comments that wouldn't tokenize back as one comment (`-->`, `--!>`, a
    leading `>` or `->`) are dropped; `commentRoundTrips` is checked against
    the tokenizer for every string of up to 6 units over `-<!>a`. (Only DOM
    edits make such comments.)
  - `maxDepth` (default 256): any node deeper than `maxDepth` below the
    root is dropped with its descendants. Text counts as a level: text
    inside the 256th nested element is dropped.
  - Namespace boundaries: an element is dropped (with descendants) unless
    the tree construction dispatcher, seeing its start tag as a child of its
    serialized parent, would create it in its namespace and keep it a child
    there. HTML parent, none, or HTML integration point (SVG
    `foreignObject desc title`, MathML `annotation-xml` with the flag):
    `svg` → SVG, `math` → MathML, else HTML. MathML text integration point
    (`mi mo mn ms mtext`): `mglyph`/`malignmark` → MathML, else as HTML.
    `annotation-xml` without the flag: `svg` → SVG. Other foreign parents:
    breakout tags (and `font` with `color`/`face`/`size`) can't be children
    — except directly under a foreign context, where they are HTML children
    of the root (as our parser builds them) — everything else takes the
    parent's namespace. This catches what parser-sanitizer redirection can
    build (e.g. an HTML `div` or `style` left in `svg` when `foreignObject`
    is replaced with its children) and trees serialized for another context.
- **Plain flag and emission log** (sanitize mode): `plain` and `log`, for
  the round-trip guarantee; see "Round-trip guarantee" in section 3. The
  extra LF after `pre`/`textarea`/`listing` is only added when the text it
  is for is emitted (not when `maxDepth` drops it).
- **Output buffer**: UTF-16 code units copied into a reused `Uint16Array`
  (input ranges via `charCodeAt`, side-buffer ranges directly, escapes
  inline), decoded once with `TextDecoder('utf-16le')`. That decoder
  replaces lone surrogates, so it is used only when `input.isWellFormed()`
  (every output piece is then well-formed: ranges never split a pair and
  decoded references are well-formed); otherwise `String.fromCharCode` in
  8 Ki chunks. A buffer grown past 1 Mi units is dropped after the call
  (policy 2).
- **Sink benchmark** (`bench/serialize-emit.ts`: the same walk and
  escaping with four sinks; Node 22.22, µs per call):

  | Input | `+=` | array `join` | `Uint16Array` + `fromCharCode` | `Uint16Array` + `TextDecoder` |
  |---|---|---|---|---|
  | plain text, 0.1 KB | **0.28** | 0.36 | 0.92 | 0.73 |
  | rich text, 5.1 KB | 73 | 113 | 62 | **46** |
  | messy, 6.3 KB | **50** | 71 | 69 | 52 |
  | large rich text, 509 KB | 11,148 | 27,069 | 7,023 | **5,028** |

  Ropes are cheap to build but slow to flatten when made of thousands of
  tiny pieces (tags, escapes); the buffer pays ~1 ns per unit copied and a
  fixed ~0.5 µs per `TextDecoder` call. The real serializer measured the
  same way went from 75 / 61 / 12,570 µs (rich / messy / large, with
  `+=`) to 44 / 45 / 4,500 µs (≈ 115–140 MB/s); plain text got slower,
  0.26 → 0.65 µs, which the plain-text fast path (section 5) makes moot.
  `pnpm bench` now has `ours: parseFragment + serialize` (and sanitize
  mode): rich text 88 → 129 µs, large 9.0 → 14.6 ms on top of parsing.
  Profile: the per-unit copy/escape loop and `reserve` checks dominate; the
  bench corpus strings are cons strings, whose `charCodeAt` is ~2× slower
  than on a flat string (≈ 10% of serialize time here).
- **Tests** (`test/serialize.test.ts`): unit tests per rule and mode;
  `serialize(parse(x))` reparses to the same tree for 3,729 of the 3,904
  WPT tree-construction runs, and every other one falls in a class the
  spec itself says doesn't round-trip: doctype public/system ids not
  serialized (42), `</plaintext>` read as text (55), script data escape
  states where the appended `</script>` doesn't close (48), the leading LF
  of `pre`/`textarea`/`listing` (10), CR reparsed as LF (2), and nesting
  only the parser builds (`a` in `a` and `nobr` in `nobr` around a table,
  `form` in `form`, `p` in `p` from a `</p>` in a table; 18). Differential vs parse5's
  serializer on parse5's tree over the generated inputs of
  `test/differential.test.ts` (2,000 runs per scripting mode by default;
  100k each clean): identical, except that parse5 8.0.1 doesn't escape
  `<`/`>` in attribute values (compared modulo that). No WPT serialization
  tests are vendored (the `.dat` suites are tree dumps), so none were
  ported.

### 5. Fast paths

- ✅ **Plain output** (step 4): output the serializer can prove reparses to
  what it emitted skips the round-trip reparse; 3 of 4 corpus cases and
  ~76% of WPT tree-construction inputs (default config). See "Round-trip
  guarantee".
- **No `<`, `&`, `\r`, `\0`**: return the input unchanged at `indexOf` speed.
- **Already clean**: if every emitted slice is the input, contiguous and in
  order, return the original string. Re-sanitizing stored content becomes
  nearly free.

### 6. CSS and the sanitize-html compatibility preset (phase 4b)

Runs after the core sanitizer (phases 3–4). Target: sanitize-html's own test
suite, minus the features listed as unsupported below.

**Superseded in part by section 7.** Drop-in compatibility presets for
sanitize-html and DOMPurify are no longer a goal; the goal is the same
functionality, minus what makes them slow (callbacks), through the
`SanitizerConfig` `$` extensions. Option names below (`dangerously…`,
`allowedStyles`, …) are replaced by section 7's.

#### CSS (`src/css/`)

The plan, as approved:

- A spec-exact CSS Syntax Level 3 tokenizer and "parse a list of
  declarations", zero-dependency and allocation-free like the HTML side.
  Conformance: SimonSapin/css-parsing-tests and WPT `css/css-syntax`, plus a
  browser-oracle mode comparing Chromium's parsed `element.style` with ours.
- **One pass over the document.** The sanitizer, on reaching an allowed `style`
  attribute, runs the CSS parser over the attribute's *already-decoded* value
  range (input or side buffer) and writes filtered declarations straight to the
  output. The switch lives in the sanitizer, not the HTML tokenizer: browsers
  decode character references before CSS parsing, and so must we.
- Allowlists match the **parsed** form (escapes decoded, comments stripped), and
  output is a canonical re-serialization, never the raw text: no CSS parser
  differential survives. sanitize-html matches regexes against postcss output.
- `url()`, `image-set()` and friends go through the same URL scheme/host policy
  as `href` (sanitize-html: "URLs in inline styles are NOT filtered by any
  mechanism other than your regular expression").
- `<style>` elements follow the spec: removed unless the config allows them
  (the built-in default config does not); an allowed `<style>` keeps its
  content unchanged in both methods (only the serializer's raw-text rule,
  section 4, applies). Stylesheet sanitizing (selectors, at-rules,
  attribute-selector exfiltration) is not a spec feature and is out of scope
  unless requested.
- Options: sanitize-html-compatible `allowedStyles` (per-tag regex lists, `*`
  inherited; regexes run on the parsed value) and `allowedClasses` (incl. globs
  and regexes).

##### Status

✅ **Done** (owner-approved scope: declaration lists only), and since step 5
wired into the sanitizer: section 7's `type: 'style'` rule and `$urls` on
style values compile into the internal policy below (see "Public API (step
5): implementation"). `src/css/` itself stays internal (not exported, no
public `sanitizeStyle`). Stylesheet sanitizing (`<style>` content, rules,
selectors, at-rules) remains out of scope (an allowed `<style>` passes
unchanged, as in the spec); nothing here precludes them (at-rules
are already parsed to their extent, and the tape is what "consume a block's
contents" would walk).

Spec text followed: css-syntax-3 at w3c/csswg-drafts `7b4c69e`
(2026-10-16, the Editor's Draft after the October 2026 CRD: "parse a
block's contents" is gone again and the style attribute uses "parse a list
of declarations"), cssom-1 at `5823c7a` (2026-10-13) for serialization.

- `tokenizer.ts`: `CssTokenizer`, pull-based like the HTML one
  (`reset(input, start, end, unicodeRanges)`, `next()` → `CssTokenKind`,
  token data in fields). Input is a range of a UTF-16 string, so the HTML
  side can pass an attribute value in place; preprocessing (CR, FF, CRLF →
  LF; U+0000 and surrogates → U+FFFD) is folded into scanning: CR/FF are
  newlines, CRLF is consumed as one wherever one code point is (escape
  terminators, escaped newlines), U+0000 and lone surrogates are ident code
  points written to the side buffer as U+FFFD. Values are input ranges, or
  side-buffer ranges when an escape or replacement makes them differ; the
  side buffer lives until `reset()`. `<unicode-range-token>`s only when
  asked (the unicode-range descriptor). Allocation-free: 0 B per call.
- `parser.ts`: `CssParser` tokenizes the whole input onto a reusable
  struct-of-arrays **tape** (kind, flags, source range, value range, aux;
  ~26 bytes per token). Simple blocks and functions are bracket-matched the
  same way by every parser algorithm (a closer that doesn't match the
  innermost open block is a preserved token; EOF closes all), so each
  opener records its closer and a component value is a tape range: no tree.
  Entry points: `parseDeclarationList` (nested = false: a stray `}` is
  dropped with the bad declaration it starts; at-rules are consumed and
  reported, never kept), `parseDeclaration`, `parseComponentValue`,
  `tokenize` (a list of component values). Declarations: `!important` (the
  last two non-whitespace values, ASCII case-insensitive), trimming, the
  "{}-block is the whole value of a non-custom property" rule, and the
  unicode-range descriptor, retokenized from source with unicode ranges
  allowed, as the current draft specifies (not a shortcut; our one
  interpretation: we retokenize the source of the *final* value, after
  `!important` removal and trimming, because the draft's literal "the
  tokens returned by consume a list of component values" would bring
  `!important` back into the value). Iterative throughout (60,000 nested `(` are tested).
- `serialize.ts`: `CssWriter.values(parser, from, to)` writes component values
  canonically from the parsed form, into a reused `Uint16Array`. CSSOM's
  "serialize an identifier/string" plus the token-pair `/**/` table of
  css-syntax-3 §9, with these additions, each found by the round-trip
  property or the oracle: non-ident code points ≥ U+0080 are escaped (CSSOM
  predates the current ident definition); `<url-token>`s stay unquoted
  (`url("x")` would re-tokenize as a function); a unit that reads as an
  exponent gets its `e` escaped (`1\65 3`); numbers are their validated
  source text (keeps value and integer/number type exactly); `/**/` also
  between a `<` and a `!` delim (`<!--x`) and the identifier `--` is
  written `-\-` (`-->`), two pairs the table misses; spaces and backslashes
  in identifiers are hex-escaped (see the Chromium findings); consecutive
  whitespace tokens collapse; unclosed blocks are closed.
- `filter.ts`: internal `filterDeclarations(input, start, end, policy)` /
  `CssFilter.filter`, with a deliberately minimal internal `CssPolicy`
  (`properties`, per-property `values` regexes on the canonical value,
  `allowImportant`, `urlSchemes` (default http, https),
  `allowRelativeUrls`, `allowProtocolRelativeUrls`) compiled by
  `compileCssPolicy`, plus (step 5) `anyProperty`, predicate value checks
  and a `urlCheck` callback, which is what the public `StylePolicy` /
  `UrlPolicy` compile to. Per declaration: the decoded name (ASCII
  lowercase unless custom; `--` alone is reserved) must be allowed and not
  `behavior`, `-ms-behavior`, `-moz-binding`, `-webkit-binding`, `-o-link`,
  `-o-link-source`; the value must be a valid `<declaration-value>` (no
  bad strings/URLs, unmatched closers or top-level `!`; non-empty unless
  custom), with no `{}`-blocks or unicode-ranges outside custom properties,
  no `expression()` (decoded, any case, vendor prefix ignored), no
  non-ASCII or `\` delims (see the findings), every `<url-token>` and
  every string inside `url()`, `src()`, `image()`, `image-set()` (any
  vendor prefix, any depth) passing the URL policy, and no `var()`,
  `env()`, `attr()`, `inherit()` or custom function (`--f()`) inside those
  (they would bring in a URL we never saw). URL schemes are found the way
  the WHATWG URL parser does (C0 and spaces trimmed, tabs/newlines ignored,
  `alpha (alnum | + - .)* :`), without materializing the URL. Output:
  `name: value[ !important];` joined by spaces, nothing from the source
  text. Known gap, by design: a custom property may hold a plain string
  like `"javascript:x"`; only its use inside a URL-taking function would
  make it a URL, and that use is dropped as above.

##### Conformance

| Suite | Revision, license | Run | Pass | Ratchet baseline |
|---|---|---|---|---|
| SimonSapin/css-parsing-tests (`vendor/css-parsing-tests`) | `203ce36` (2025-09-24), CC0 | 91 cases: `component_value_list`, `one_component_value`, `declaration_list`, `one_declaration` | 71 | 20 (`test/baseline/css-parsing-tests.json`, each with its reason) |
| WPT `css/css-syntax` (`vendor/wpt/css-syntax`) | `831ff48` (the pinned WPT), 3-Clause BSD | 326 tests ported from 22 files + 3 crash tests | 320 | 6 (`test/baseline/css-wpt.json`) |

The css-parsing-tests suite follows the 2021 CR; all 20 baseline cases are
where the current draft changed: `<unicode-range-token>` only in the
unicode-range descriptor (9), the match tokens `~= |= ^= $= *= ||` removed
(2), U+0080/U+0081 no longer ident code points (1), declaration values
trimmed at both ends (6), and "parse a declaration" leaving the `;` (2). Not
run (listed in the test, out of scope): `blocks_contents` (gone from the
draft; rules), `one_rule`, `rule_list`, `stylesheet`, `stylesheet_bytes`,
`An+B`. Parse-error markers (`eof-in-string`, …) are dropped from
expectations; at-rules in declaration lists are compared by extent.

WPT css-syntax is testharness tests against browser APIs; `test/css-wpt.test.ts`
transcribes each syntax-level assertion under its WPT file and test name
(selector validity → tokens, `cssText` → our filter output, `rule.style` →
our declaration list of the rule body; where a property grammar decides, a
stand-in regex plays it). The 6 baseline tests are the urange cases with
comments between the parts (`u/**/+/**/a/**/?`): WPT still expects the old
token-level `<urange>` grammar; the draft retokenizes the source with
unicode ranges allowed, where a comment splits it. Not ported: An+B (2
files), stylesheets/nesting/@charset (4 files), `charset/` (byte decoding),
the reftest's reference, and 7 tests of `serialize-consecutive-tokens.html`
about comments preserved through `var()` substitution. Note that
`non-ascii-codepoints.html` has a missing comma that makes its range list
throw after U+200D, so it only tests 15 valid code points; `test/css.test.ts`
checks every range boundary.

Properties (`test/css.test.ts`, `FC_RUNS` scales them; 3 × 50,000-run
sessions clean): tokenizing a range of a larger string = tokenizing the
slice; serialized component values re-tokenize to the same component
values (generated declaration lists and arbitrary strings of any UTF-16
units); filter output is idempotent and reparses to exactly the
declarations written; no URL in the output has a scheme other than
http/https by the WHATWG `URL` parser (an oracle independent of the
filter's check); no `expression()` or dangerous property survives; no raw
NUL, CR or lone surrogate in the output. Plus 60 hand-written injection
regressions (escape tricks like `\6a avascript:` and `u\72l(`, escaped
newlines, tabs and C0 in URLs, unterminated strings/URLs/comments, `}` and
`;` breakouts, `</style>`, `@import`, `image-set`/`src()`/`var()`,
`expression()` variants, NUL, CR/FF, lone surrogates), each also a fixpoint.

##### Browser oracle (`pnpm fuzz:css`, Chromium 141, Firefox 142, WebKit 26)

`fuzz/css-oracle.ts` sets generated style attribute values
(`test/support/css-arbitrary.ts`) on an element and compares `element.style`
with our parse: custom properties (presence iff our value is a valid
`<declaration-value>?`, the component values of the browser's value text,
importance; not compared when a `var()`-like function is in the value,
since the browser checks `var()` syntax at parse time) and `color` when every
color declaration is a named color, with the in-block cascade
(`!important` beats a later normal declaration). It also sets **our filter's
output** for each input and checks that the browser reads exactly what we
vetted; those comparisons are never skipped. 5 seeds × 20,000 inputs with
`--skip-known`: 0 divergences (~27k comparisons per run, ~20k of them on
filter output). Without `--skip-known`, every minimized divergence is one
of these Chromium deviations from the draft, each confirmed with `--probe`:

| Deviation | Example (Chromium; spec) | Filter |
|---|---|---|
| Non-ASCII code points outside the ident ranges are still ident code points (pre-2024 definition) | `--y:\u00a0url((` → `--y` = ` url((` (ident `\u00a0url` + blocks); spec: delim, bad URL, invalid | drops declarations with a non-ASCII delim |
| A custom property's value is its source text with whitespace trimmed, then re-tokenized | `--x:\ ` → `\uFFFD`, `--x:" ` → `""`; spec: ident `" "`, string `" "` | hex-escapes spaces; drops `\` delims; strings always closed |
| A value ending in an escaped backslash reads as ending in an escaped EOF | `--x:\\` → `\\\uFFFD`; spec: ident `\` | hex-escapes backslashes in identifiers |
| Lone surrogates are kept, not replaced with U+FFFD | name `--\uD800` | output never has one |
| With `var()`, a `{}`-block not separated from the rest by whitespace is accepted | `color:var(--x){}` kept; spec: invalid (with a space, Chromium agrees) | drops `{}` outside custom properties |

A `}` in a style attribute is dropped with the declaration it starts, as
the draft's non-nested parse says (`color: red; } --x: 1` → `color: red`),
and Chromium agrees.

**Firefox 142.0.1 and WebKit 26.0** (`--browsers firefox,webkit
--skip-known`, seeds 1–8, 5,000–20,000 inputs each: 0 divergences). Both
share the non-ASCII ident deviation above (pre-2024 definition); otherwise
every minimized divergence is one of these, each confirmed with `--probe`
(`KNOWN_DEVIATIONS` in `fuzz/css-oracle.ts`):

| Deviation | Engine | Example (engine; spec, and Chromium) |
|---|---|---|
| Blocks or a string left open at the end of the input are closed wrongly when a closer or backslash comes before | Firefox | `--y:[(()` → `[(()]`; `--y:({"}` → `({"}")`; `--y:{(\)` → `{(\)}`; `--y:"\` → `"\""` |
| A `}` closing nothing at the start of a declaration is dropped alone, not with the declaration | Firefox | `--y:1;}--x:1` keeps `--x` (spec, Chromium: dropped) |
| `!important` inside a block left open at the end of the input counts | WebKit | `--x:{!important` → `{` important (spec, Chromium: value `{!important}`) |
| `element.style` re-serializes a value with an escape from its tokens, lossily | WebKit | `--x:1e3\20 ` → `1000\ ` (integer, was a number); `-\->` → `-->` (a `<CDC-token>`); `1\65 3` → `1e3` (a number, was a dimension) |

The last one is a serialization deviation, not a parsing one, and is the
only reason our filter's output isn't compared in an engine: in WebKit,
filter outputs with a `\` (escaped identifiers and units, which
`serialize.ts` writes on purpose) are skipped by `--skip-known`, since
`getPropertyValue` doesn't round-trip them and the oracle can't tell what
WebKit parsed.

##### Numbers

`pnpm bench` (Node 22.22, µs per call; `--max-iters 1000000` so short
inputs are measured after optimization; the default cap of 2,000 iterations
gives 2–7× higher numbers on the two short cases):

| Input | ours: tokenize | ours: parse | ours: filter (parse + check + serialize) | postcss parse | postcss parse + stringify | sanitize-html `<p style>` (incl. HTML, default cap) |
|---|---|---|---|---|---|---|
| short, 29 B | 0.3 | 0.4 | 1.1 | 2.1 | 2.7 | 36 |
| typical, 212 B | 2.7 (79 MB/s) | 3.7 | 7.8 | 7.7 | 10.6 | 51 |
| messy, 1.3 KB | 18 (73 MB/s) | 22 | 24 | throws | throws | 140 |
| large, 209 KB | 2,680 (80 MB/s) | 3,660 | 8,590 | 10,200 | 14,150 | 16,370 |

postcss throws on the messy case (a stray `}`), which browsers recover from;
sanitize-html then drops the whole attribute. Profile of the filter on the
typical case: tokenizer 14%, tape copy 17%, property lookup 8%,
serialization ~25%, value checks 6%, decoding the output 7%.

`pnpm bench:memory` (CSS inputs; `--check` enforces 0 B (≤ 256 B) per call
for the tokenizer and output + 4 KB for the filter):

| | short | typical | messy | large |
|---|---|---|---|---|
| ours: css tokenize, allocated per call | 0 B | 0 B | 0 B | 0 B |
| ours: css filter | 401 B | 425 B | 673 B | 303 KB (1.45×) |
| postcss parse + stringify | 6.2 KB | 19 KB | 18 KB | 16.8 MB (82×) |

Leak run (100k calls over the CSS corpus and 2,000 generated values): 214 B /
257 B per 1k calls for the tokenizer / filter (noise; postcss 907 B). Peak
during a call: 100k declarations (1.1 MB): filter 36 MB (31×; tape growth
by doubling plus the output), postcss 83 MB; 100k nested `(`: 8.7 MB;
1 MB of escapes: 2.3 MB. Retained after a call: ≤ 3.7 MB (the parser keeps
up to 4 MiB of buffers, as the tree builder does; the writer drops an
output buffer over 2 MiB and a large block stack).

Future work: size the tape from the input length (the 31× peak); have the
tokenizer write the tape directly (the copy is 17%); a direct-to-output
mode for the HTML serializer (step 5).

#### Feature mapping

| sanitize-html | Ours |
|---|---|
| `allowedTags`, `allowedAttributes` (`*`, globs like `data-*`, allowed values) | Compiled into lookup tables. |
| `disallowedTagsMode` `discard` / `completelyDiscard`, `nonTextTags` | Unwrap / drop flags. |
| `disallowedTagsMode` `escape` / `recursiveEscape` | Supported; escaped tags are reconstructed from the spec tree, so implied or reparented tags may differ from the source text (documented). |
| `allowedSchemes`, `allowedSchemesByTag`, `allowedSchemesAppliedToAttributes`, `allowProtocolRelative` | URL policy, also applied to CSS URLs. |
| `allowedIframeHostnames`, `allowedIframeDomains`, `allowIframeRelativeUrls` | Host checks via the built-in WHATWG `URL` (no dependency), only on attributes that need them. |
| `nestingLimit` | Unwraps deeper tags (sanitize-html semantics) in the compat preset; `maxDepth` still enforces the browser ceiling. |
| SVG animations targeting URL attributes | Always discarded, in every preset. |
| `selfClosing`, `nonBooleanAttributes`, `enforceHtmlBoundary` | Output formatting options. |
| `transformTags` (static string renames only, e.g. `{ ol: 'ul' }`) | Rename table. |
| `allowedStyles`, `parseStyleAttributes`, `allowedClasses` | CSS section above. |
| `allowVulnerableTags`, `allowedScriptDomains`, `allowedScriptHostnames` | Mapped to `dangerously…` options (below). |
| **Unsupported:** callbacks (`transformTags` functions, `exclusiveFilter`, `textFilter`, `onOpenTag`/`onCloseTag`), `logger`, `parser` (htmlparser2 options) | Rejected: callbacks force per-node objects and strings, and `parser` options are non-spec by definition (the common reason, preserving SVG case, is already spec behavior). Configs using them throw a clear error naming the option. |

#### Unsafe capabilities: `dangerously…` options

**Superseded:** replaced by `sanitizeUnsafe` (section 7, rule 1); no
`dangerously…` keys exist. Kept for history.

The library's guarantee is "safe by default, and unsafe only when spelled out":

1. Every unsafe capability has its own `dangerously…` option (e.g.
   `dangerouslyAllowScripts: { hostnames: [...] }`,
   `dangerouslyAllowStyleElements`). Presets never enable them implicitly; the
   compat preset maps `allowVulnerableTags` / `allowedScript*` onto them.
2. Each one opens exactly what it names and nothing else: allowing scripts by
   host means `<script src>` from those hosts only — no inline script text, no
   event handlers — and parsing, depth limits and every other rule still apply.
3. A config that sets any `dangerously…` option is marked as such (the
   step 5 factory's `isSafe: false`), so applications and lint rules can
   assert it.
4. The execution oracle covers safe configs only; each `dangerously…` option
   instead has tests proving it allows exactly what is listed and no more.

### 7. Public API (step 5; design agreed with the project owner; ✅ implemented)

The API is a clone of the browser's HTML Sanitizer API without a DOM: the
`Sanitizer` class, and two functions standing for `Element.setHTML` and
`Element.setHTMLUnsafe`. The config **is** the WHATWG `SanitizerConfig` (the
dictionary `setHTML` and `new Sanitizer` take), extended only with
`$`-prefixed keys. WebIDL identifiers match
`/[_-]?[A-Za-z][0-9A-Z_a-z-]*/` (WebIDL § "identifier"), so the spec can never
add a `$` member: extensions cannot collide with upstream. The same object can
be passed to a browser's `setHTML`, which ignores the `$` keys. Wherever the
spec already has an answer (e.g. unlisted elements are removed with their
contents), we follow it rather than add an option.

The normative declarations, with their doc comments, are in `src/api.ts`
(docs/SPEC.md, "API"); the block below is a summary of them.

```ts
// The package's exports, all of them:
export class Sanitizer {                          // ≙ the browser's Sanitizer
  constructor(config?: SanitizerConfig | 'default') // "set a configuration" (permissive defaults; TypeError if invalid);
                                                  // no argument or 'default': the built-in safe default config
  get(): SanitizerConfig                          // canonical, lists sorted, `$` data included; a fresh copy
  allowElement(element: SanitizerElementWithAttributes): boolean
  removeElement(element: SanitizerElement): boolean
  replaceElementWithChildren(element: SanitizerElement): boolean
  allowAttribute(attribute: SanitizerAttribute): boolean
  removeAttribute(attribute: SanitizerAttribute): boolean
  allowProcessingInstruction(pi: SanitizerPI): boolean
  removeProcessingInstruction(pi: SanitizerPI): boolean
  setComments(allow: boolean): boolean
  setDataAttributes(allow: boolean): boolean
  setJavascriptURLs(allow: boolean): boolean      // only sanitizeUnsafe() honors javascriptURLs
  removeUnsafe(): boolean                         // the spec's, plus the unsafe `$` data (rule 14)
}
export function sanitize(html: string, options?: SanitizeOptions): string        // ≙ Element.setHTML
export function sanitizeUnsafe(html: string, options?: SanitizeOptions): string  // ≙ Element.setHTMLUnsafe
export type { SanitizerConfig, SanitizeOptions }

export interface SanitizeOptions {
  /** ≙ SetHTMLOptions.sanitizer: a Sanitizer, a config dictionary (validated and
   *  compiled per call), or the 'default' preset (the built-in safe default config).
   *  Absent: sanitize() uses the built-in safe default config, sanitizeUnsafe()
   *  sanitizes nothing. Anything else (other strings too) throws. */
  sanitizer?: Sanitizer | SanitizerConfig | 'default'
  /** The element the output will be inserted into (default 'body'). Any other
   *  element (div, p, li, custom elements, …) parses exactly like 'body', so use 'body'.
   *  'script': sanitize() gives '', sanitizeUnsafe() the input as script text. */
  context?: 'body' | 'html' | 'form' | 'table' | 'caption' | 'colgroup' | 'tbody' | 'thead' | 'tfoot'
          | 'tr' | 'td' | 'th' | 'select' | 'template' | 'textarea' | 'title' | 'script'
}

/** WHATWG SanitizerConfig, spec keys unchanged, plus `$` extensions. */
export interface SanitizerConfig {
  // ---- WHATWG SanitizerConfig ----
  elements?: SanitizerElementWithAttributes[]
  removeElements?: SanitizerElement[]
  replaceWithChildrenElements?: SanitizerElement[]
  attributes?: SanitizerAttribute[]
  removeAttributes?: SanitizerAttribute[]
  comments?: boolean
  dataAttributes?: boolean
  processingInstructions?: SanitizerPI[]       // accepted; PIs are still never output (decided default 2)
  removeProcessingInstructions?: SanitizerPI[]
  javascriptURLs?: boolean                     // honored by sanitizeUnsafe() only, as in the spec

  // ---- Extensions ----
  /** Whether attributes starting with "on" that no list names are allowed.
   *  Default true (the spec's behaviour). false: drop them, unless a list names
   *  them. Only matters without a global `attributes` allowlist (and only allowed
   *  there: TypeError with one). removeUnsafe() sets it to false (rule 14). */
  $onAttributes?: boolean
  /** Default URL policy for every URL-valued attribute (href, src, action, formaction,
   *  cite, poster, xlink:href, srcset candidates, …) and for url() in style values.
   *  Unset: the spec's rule only (javascript: removed). */
  $urls?: UrlPolicy
}

// The types below are declared in src/api.ts (the normative public interface,
// with full doc comments) but not exported from the package: reach them as
// SanitizerConfig[...].

type SanitizerElementWithAttributes =
  | string
  | {
      name: string
      namespace?: string | null                  // default: HTML
      attributes?: SanitizerAttribute[]
      removeAttributes?: SanitizerAttribute[]
      /** Set after filtering, overwriting parsed values. sanitize() silently skips the
       *  ones "remove unsafe" would remove; sanitizeUnsafe() sets them all. */
      $setAttributes?: Record<string, string>
    }

type SanitizerAttribute =
  | string
  | {
      name: string
      namespace?: string | null                  // default: none
      /** How to read and filter the value. One rule per attribute, by construction. */
      $value?: ValueRule
    }

type ValueRule =
  /** Keep the attribute only if its whole value matches one of `allow`. */
  | { type: 'exact'; allow: Pattern[] }
  /** Space-separated token list (class, rel, …): drop tokens not matching `allow`;
   *  drop the attribute if none are left. */
  | { type: 'tokens'; allow: Pattern[] }
  /** The value is a URL under this policy (overrides $urls for this attribute).
   *  Valid on any attribute, e.g. a custom `data-src`. */
  | ({ type: 'url' } & UrlPolicy)
  /** `style` only (else TypeError): filter the value as CSS declarations
   *  (src/css/). Output is re-serialized, never raw. */
  | ({ type: 'style' } & StylePolicy)

/** Exact string, or a glob where `*` matches any run of characters ('lang-*').
 *  `\*` is a literal `*`, `\\` a literal `\`; any other `\` throws TypeError.
 *  No RegExp: configs stay data (JSON works), like the spec's, and matching stays linear. */
type Pattern = string

interface StylePolicy {
  /** Allowed properties (parsed, escape-decoded, lowercase names), optionally with
   *  allowed values: patterns matched against the canonical re-serialized value. */
  properties: string[] | Record<string, Pattern[]>
  /** URL policy for url()/image-set()/… in values. Default: $urls. */
  urls?: UrlPolicy
  /** Keep `!important`. Default true. */
  important?: boolean
}

interface UrlPolicy {
  /** Allowed schemes (no colon; keys ASCII-lowercased): scheme -> true (any URL with that
   *  scheme) or a host list (only URLs whose host matches an entry), e.g.
   *  { https: ['www.youtube.com'], mailto: true }. A host list on a scheme without hosts
   *  (mailto, tel, sms, data, javascript, about, blob) throws. Unset: any scheme but
   *  javascript. {}: no absolute URLs. */
  schemes?: Record<string, true | string[]>
  /** Scheme-less relative URLs ('/a', 'a', '#x', '?q'). Default true. */
  relative?: boolean
  /** '//host/…': true (any host), false, or a host list (matched with an https: base).
   *  Default false: their scheme is the page's (https, http, file, an app's), so only
   *  the host can be checked, and a host list in schemes must not be bypassable. */
  protocolRelative?: boolean | string[]
}
// A host list: exact hosts or '*.example.com' (subdomains only), each optionally with a
// port ('example.com:8080', '[::1]:8080'), compared after WHATWG URL parsing. An entry
// without a port matches only URLs with an empty port (none, or the scheme's default);
// one with a port matches only that port (explicit, or the scheme's default).

// SanitizerElement, SanitizerAttribute, SanitizerPI: as in the spec (string or {name, namespace} / {target}).
```

Rules:

1. **A class and two functions, mirroring the spec.** `new Sanitizer(c)`
   is the browser's `new Sanitizer(c)`: a configuration and the spec's
   methods on it. `sanitize(html, options)` ≙ `setHTML(html, options)` and
   `sanitizeUnsafe(html, options)` ≙ `setHTMLUnsafe(html, options)`: both run
   the spec's "get a sanitizer instance from options" (safe = true / false)
   and then "set and filter". Safety is chosen by which function is called,
   never by a config key, so a config means the same thing here as in the
   browser, and one Sanitizer serves both. What the `sanitizer` option
   gives:

   | `sanitizer` | `sanitize` (≙ `setHTML`) | `sanitizeUnsafe` (≙ `setHTMLUnsafe`) |
   |---|---|---|
   | absent | the built-in safe default config, then "remove unsafe" | nothing sanitized: parse and serialize only |
   | a dictionary `c` | `c` with the restrictive defaults (no comments, no data attributes, no `javascript:` URLs unless set), then "remove unsafe" | `c` with the permissive defaults (`{}` removes nothing) |
   | a `Sanitizer` `s` | `s`'s configuration, then "remove unsafe" (on a copy: `s` never changes) | `s`'s configuration as is |
   | `'default'` | the built-in safe default config, then "remove unsafe" (= absent) | the built-in safe default config (= `new Sanitizer()`) |

   A Sanitizer's configuration was canonicalized with the permissive
   defaults when it was constructed ("set a configuration", as the
   constructor does), so the two ways of passing the same config differ
   where the config leaves a default open: `sanitize(html, { sanitizer: new
   Sanitizer({ elements: ['p'] }) })` keeps comments and data attributes,
   `sanitize(html, { sanitizer: { elements: ['p'] } })` removes them, as
   `setHTML` does. `new Sanitizer()` is the built-in safe default config,
   the same as no sanitizer under `sanitize`. `javascriptURLs: true` and
   a `javascript` key in `schemes` are ignored by `sanitize` and honored by
   `sanitizeUnsafe`. Unsafe output is fully executable when rendered into a
   page server-side (scripts included, unlike `innerHTML`). There are no
   "allow scripts/iframes from these hosts" keys: `sanitizeUnsafe` with an
   allowlist and `type: 'url'` host policies expresses them (recipe below).
   The `sanitizer` value (and the constructor's argument) is recognized in
   order (docs/SPEC.md, "Recognizing a sanitizer"): one of our Sanitizers
   (a private-field brand check, not `instanceof`: subclasses work,
   lookalikes don't); another copy of this library's Sanitizer, carrying
   the shared registered symbol `Symbol.for('pure-sanity.Sanitizer')`,
   used via its `get()` like `new Sanitizer(other.get())` (a throwing
   `get()` is a `TypeError`); the browser's native `Sanitizer`, detected
   by calling the `Sanitizer.prototype.get` captured from `globalThis` at
   module load (the platform's brand check; never our own class); the
   string `'default'`; else a dictionary: any object, as WebIDL converts
   one (class instances, arrays, functions included; `null` is `{}`). Other
   primitives (other strings, numbers, booleans, symbols, bigints) throw a
   `TypeError`.
2. **Spec keys keep their spec meaning.** With no `$` keys, output parses to
   what the corresponding browser method would produce with the same config
   (the WPT runner checks this), modulo the serializer's decided defaults
   and one [stricter] deviation: where `javascript:` URLs are removed, so
   are URL attribute values the URL parser fails on that start with
   `javascript:` as it reads them (e.g. `javascript://exa mple/%0Aalert(1)`;
   section 3, "Findings and deviations (sanitizer)").
3. **Extensions only restrict, except `$setAttributes`.** `$urls` and
   `$value` only remove attributes, tokens or declarations the spec config
   would keep. `$setAttributes` adds content; `sanitize` silently skips the
   entries "remove unsafe" would remove (event handlers, `javascript:` URL
   values on any attribute, `attributeName` values naming an `href`), as it
   silently drops a listed `onclick`; `sanitizeUnsafe` sets them.
4. **Unknown keys are ignored**, `$` or not, at every level, as WebIDL
   ignores unknown dictionary members: the top-level config, element,
   attribute and processing-instruction entries (config lists and modifier
   arguments), every `$` extension object (`$urls`, `$value` rules, style
   policies and their `urls`), and `SanitizeOptions`. Only known members are
   read, so an ignored key never changes behavior and `get()` never echoes
   one; a `$value` rule reads only its own `type`'s members (`schemes` on an
   `exact` rule is ignored). Known keys keep their validation: a wrong type,
   a missing or unknown `type` on `$value`, or any other invalid value still
   throws a `TypeError`. The cost: a misspelled key (`$url`, `scheme`) fails
   silently, and a spec key we don't support yet is dropped; TypeScript's
   excess-property check still flags unknown keys in object literals, and the
   WPT ratchet flags new spec keys when `vendor/wpt` is updated.
5. **One entry per attribute, as in the spec.** The spec's validity rules
   (an attribute not both global and under an element; no custom data
   attribute listed with `dataAttributes: true`) apply with or without
   `$value`, so every config we accept is one `setHTML` accepts. A value rule
   for one element goes on that element's entry (and the attribute is then
   not listed globally).
6. **`$value` rules are a tagged union** on `type`, so an attribute has at
   most one value rule by construction and new kinds (`'srcset'`,
   `'number'`, `'id'`, …) are new `type`s rather than new `$` keys. CSS URLs
   are set by the style rule's `urls`, falling back to `$urls`.
7. **Presets: the spec's `'default'`** (`SanitizerPresets`, its only
   member), the built-in safe default config, wherever the spec takes it:
   `new Sanitizer('default')` is `new Sanitizer()`; `sanitize(html, {
   sanitizer: 'default' })` is `sanitize(html)`; `sanitizeUnsafe(html, {
   sanitizer: 'default' })` is "get a sanitizer instance from options" with
   safe = false, the built-in default config without "remove unsafe"
   (which it already satisfies), so it gives what `new Sanitizer()` gives,
   not the unsanitized output of `sanitizeUnsafe(html)`. All three use the
   module-wide default tables, compiled once per method. Any other string
   is a `TypeError`, as WebIDL's conversion of a string to the
   `SanitizerPresets` enum throws (exact match: no case folding or
   trimming). No string presets of our own, which could collide with
   future spec presets.
8. **Not supported:** DOM output; features of other libraries that the
   spec does not have either (so not spec deviations): callbacks/hooks of
   any kind, parser options, stylesheet sanitizing (an allowed `<style>`
   keeps its content unchanged in both methods, as in the spec; the default
   config does not allow it); and options considered and
   dropped: unwrapping or escaping unlisted elements (use
   `replaceWithChildrenElements`), a lower `maxDepth` (256 is always
   enforced), tag renames, RegExp patterns (globs only for now, CSS values
   included; revisit if globs prove too weak there), `isClean()`
   (`sanitize(x, o) === x` costs the same once the "already clean" fast path
   returns the input string), an `isSafe` flag (there is nothing to flag:
   safety is per call). Of the browser API, the DOM methods (`Document.parseHTML`,
   `appendHTML` and friends) are not mirrored.
9. **Validation, compilation and caching.** `new Sanitizer(c)` validates
   the config and throws a `TypeError` for anything invalid (malformed
   extensions, the spec's validity rules with the permissive
   defaults: a listed custom data attribute with `dataAttributes` unset
   conflicts with `dataAttributes` defaulting to true, so
   `new Sanitizer({ attributes: ['data-x'] })` throws). Modifier arguments
   take the same entry shapes as the config (`$` members included) and are
   validated the same way. A dictionary passed as the `sanitizer` option is
   validated with the method's defaults on every call, as the spec processes
   it: `{ attributes: ['data-x'] }` is valid for `sanitize` and throws from
   every `sanitizeUnsafe` call. Compiled tables are cached per Sanitizer,
   separately for `sanitize` and `sanitizeUnsafe`, built on first use (a
   `sanitize`-only user pays nothing for the other) and dropped by any
   modifier call that changes the configuration (returns true). The default
   config's tables are built once and shared module-wide, by `sanitize`
   without a sanitizer and by every unmodified `new Sanitizer()` (which
   copies the default configuration only when first modified). A dictionary
   is converted and compiled on every call: build a Sanitizer to reuse a
   config. The engine and its buffers are shared by every call.
10. **Calls.** `sanitize` and `sanitizeUnsafe` throw a `TypeError` only for a
    non-string `html` or bad option values (unknown option keys are
    ignored, rule 4): a `sanitizer` that is neither a Sanitizer, a valid
    dictionary nor `'default'` (rule 1, rule 7, rule 9), or a `context`
    outside the list (exact lowercase strings; `'div'`, `'TR'`,
    `'SCRIPT'`, `'style'`, … all throw). `options` `null` or `undefined`
    means the defaults. The list holds the contexts
    whose fragment parsing differs from `body`'s (insertion mode, tokenizer
    state, form element pointer, or a `select`-context rule) and that
    sanitizer output can go into, plus `script`, plus `td`, `th` and
    `caption`, which parse exactly like `body` (a cell context resets to
    "in body"; "in caption" differs only while a `caption` is open) but are
    kept so callers can name the element they have; the other raw-text elements (`style`, `xmp`, `iframe`,
    `noembed`, `noframes`, `plaintext`, `noscript`) and `head`/`frameset`
    are left out on purpose. Per the HTML fragment parsing algorithm:
    `html` parses into `head` and `body` (the output is `<head>…</head>
    <body>…</body>`); `form` sets the form element pointer to the context,
    so nested `<form>` start tags are ignored (after a `</form>` the pointer
    is null and a later `<form>` parses, but its output would not reparse
    under the context, so the round trip drops it); `script`: `sanitize`
    returns `''` without parsing (`setHTML` does nothing on a script
    element), `sanitizeUnsafe` parses the input as script data (all text)
    and returns it as raw text, as `setHTMLUnsafe` would insert it. This
    is the spec's behavior, not a deviation.
11. **Failure is `''`, silently.** When the round trip does not converge
    within 4 sanitize passes (section 3, "Round-trip guarantee") or the node
    budget is exceeded (arena nodes > 16 × input length + 1,024, section 8),
    the result is `''`: never an error, never unchecked output (where the
    budget is enforced: section 8, "Not linear while spec-exact").
12. **Output contract.** Where the spec defines the output (the HTML
    fragment serialization algorithm), it matches byte for byte. Everything
    beyond the spec is a degree of freedom: the sanitize-mode serializer
    extras (section 4: `&` re-escaped in attributes, CR as `&#13;`, empty
    `selectedcontent`, dropped `template for`, the dropped comments and
    text-only element rules, …) and the CSS module's canonical form of
    `style` values may change, as long as the output stays safe and passes
    the round-trip check, the oracles and the other gates. Pin exact strings
    of extras in tests only with that understanding.
13. **Platform.** ESM only, no default export, compiled to ES2022
    (`tsdown.config.ts`); `"engines": { "node": ">=22.12" }` (Node 20 is
    end-of-life; 22.12 has unflagged `require(esm)`, so CommonJS callers can
    `require('pure-sanity')`). Developing the package needs Node ≥ 22.18
    (type stripping for the scripts).
14. **Extensions and the modifiers.** Extension data belongs to its entry:
    `$value` to an attribute entry (global or per element),
    `$setAttributes` to an element entry; `$urls` and `$onAttributes` are
    top-level and no modifier but `removeUnsafe()` touches them.
    `$onAttributes` mirrors the spec's `dataAttributes` the other way
    round: it only means something in remove-list mode (no global
    `attributes` list), so the canonical configuration has it only there,
    as given, and a config with both `attributes` and `$onAttributes`
    throws a `TypeError` (as the spec rejects `dataAttributes` without
    `attributes`); no modifier switches between the two modes, so this
    stays consistent. Its "on" match is the attribute's local name in the
    null namespace starting with `on` (parsed HTML names are lowercase),
    which also catches non-standard attributes like `onboarding` (false
    positives): list them in an element's `attributes` to keep them. The modifiers run the spec's algorithms on entries
    that carry their data: a modifier that takes an entry replaces the
    existing one wholesale (`allowAttribute('href')` when `href` has a
    `$value` drops it and returns true; the identical entry returns false;
    `allowElement({ name: 'a', attributes: […] })` replaces `a`'s lists and
    `$setAttributes`), the spec's fix-ups of per-element lists move entries
    with their `$value`, and removing an entry removes its data. With a
    global remove list there is no entry to hold the data:
    `allowAttribute` with a `$value` under `removeAttributes`, and
    `allowElement` with `$setAttributes` under `removeElements`, change
    nothing and return false (as the spec's `allowElement` does for
    per-element lists there). `removeUnsafe()` is the spec's algorithm
    (entries it removes take their data with them) extended to the `$`
    data: `$onAttributes` is set to false in remove-list mode (so event
    handlers the built-in list does not name yet are dropped too),
    the `javascript` key is deleted from every `schemes` map (`$urls`,
    `url` rules, style rules' `urls`; a map left empty then allows no
    absolute URLs) and the `$setAttributes` entries
    `sanitize` skips ("Resolved in implementation" 6, below) are deleted; it returns true if any of it
    changed the configuration. It is the function `sanitize` applies to
    its copy, so afterwards `sanitizeUnsafe(html, { sanitizer: s })` equals
    `sanitize(html, { sanitizer: s })` (except that `sanitize` gives `''`
    for the `script` context). `sanitize` gets the `on*` rule only through
    that copy; `sanitizeUnsafe` without `$onAttributes: false` keeps
    unlisted `on*` attributes, as the spec does. `setJavascriptURLs(allow)` is the spec's: it
    sets `javascriptURLs` (false if unchanged), which only
    `sanitizeUnsafe` honors. `get()` returns
    the canonical configuration with the `$` members as stored (the
    validated forms: lowercase `$setAttributes` names and scheme keys,
    canonical host entries, both in the order given), lists sorted as the spec's `get()` sorts them, as a
    fresh deep copy; `new Sanitizer(s.get())` has the same configuration.
    The constructor copies its argument: changing the object later changes
    nothing.

Recipe, embeds from one host (the allowlist is the only protection here: no
`on*` or `srcdoc` listed, unlisted elements removed):

```ts
const embeds = new Sanitizer({
  elements: [
    'p', 'em', 'strong',
    { name: 'a', attributes: [{ name: 'href', $value: { type: 'url', schemes: { https: true } } }] },
    { name: 'iframe', attributes: [
      { name: 'src', $value: { type: 'url', schemes: { https: ['www.youtube.com'] }, protocolRelative: false } },
      'allowfullscreen',
    ] },
  ],
  attributes: ['title'],
  javascriptURLs: false,
})
sanitizeUnsafe(html, { sanitizer: embeds })
```

Entry points: `pure-sanity` exports only `Sanitizer`, `sanitize`,
`sanitizeUnsafe` and the types `SanitizerConfig` and `SanitizeOptions`,
and is the package's only entry point. The parser is internal
(`src/parser-entry.ts`, used by tests, benchmarks and fuzzers). An
experimental `pure-sanity/parser` subpath shipped in step 5 and was removed
before the rewrite so it can redesign the parser's internals freely; a public
parser, if wanted, gets designed on purpose later. (Step 5 first shipped two
factories, `createSanitizer` ≙ setHTML and `createUnsafeSanitizer` ≙
setHTMLUnsafe, with an `isSafe` flag; they were merged into one factory,
`createSanitizer(config)` returning `{ sanitize, sanitizeUnsafe }`, which
was then replaced by the browser's own shape above: the `Sanitizer` class
and the two functions taking it, or a dictionary, as their `sanitizer`
option.)

**Resolved in implementation** (step 5; where the above is silent, the safe
reading; see "Public API (step 5): implementation" in section 3):

1. (Withdrawn: an earlier relaxation let an attribute be listed both
   globally and per element when one entry had a `$value`; it made configs
   `setHTML` rejects. Rule 5 now follows the spec.)
2. `$urls` covers URL-valued attributes by name on any element (the list
   is in section 3), and still applies to an attribute whose rule is
   `exact` or `tokens`; only a `url` rule replaces it.
3. A `srcset` or URL list with any failing URL drops the attribute (no
   rewriting of candidates).
4. Under any URL policy (`$urls` or a `url` rule), SVG animations of `href`
   are removed even when `javascriptURLs` allows them, and the SVG
   presentation attributes that take `url()` (`fill`, `stroke`, `clip-path`,
   `mask`, `filter`, `marker-*`, `cursor`) are checked (and re-serialized
   when they contain `(`; a value with `;`, `{` or `}` is dropped).
5. `schemes` maps each allowed scheme to `true` (any URL with it) or a
   host list: a URL with that scheme must then parse and have a host
   matching an entry, so unparsable and host-less ones are dropped. Each
   scheme has its own rule, so `{ https: [...], mailto: true }` keeps
   `mailto:` (the old flat `hosts` list silently rejected it, and borrowed
   itself for protocol-relative URLs through a hidden `https:` base). A
   host list on a scheme whose URLs never have a host (`mailto`, `tel`,
   `sms`, `data`, `javascript`, `about`, `blob`) throws `TypeError` instead
   of never matching; `mailto` is reserved for recipient-domain matching
   later. `protocolRelative` is `true`, `false` (the default) or its own
   host list, matched against the URL resolved with an `https:` base.
   Relative URLs are not host-checked (they stay on the page's host, unless
   the config allows `<base href>`). Ports are compared:
   an entry without a port (`'example.com'`) matches only URLs whose port is
   empty after URL parsing (none, or the scheme's default, so
   `https://example.com:443/` matches and `https://example.com:8080/` does
   not); an entry with a port (`'example.com:8080'`, `'*.example.com:8080'`,
   `'[::1]:8080'`) matches only URLs whose port, or else their scheme's
   default port, is that port. An entry keeps a default port (the URL parser
   would drop `:443` for `https`): `'example.com:443'` means port 443, so it
   matches `https://example.com/` and `http://example.com:443/` but not
   `http://example.com/`. Host patterns are canonicalized with the WHATWG
   `URL` parser (`'WWW.Example.COM'` → `'www.example.com'`, `'bücher.de'` →
   `'xn--bcher-kva.de'`, `'0x7f.1'` → `'127.0.0.1'`, `':08080'` → `':8080'`)
   and scheme keys ASCII-lowercased (two keys equal after that throw); only
   entries that are not a host[:port] at all (a scheme, path, credentials, a
   `*` other than a leading `*.`, an empty port or one that is not ASCII
   digits or above 65535), keys that are not a scheme (e.g. `'https:'`),
   and values other than `true` or a list (`false` included) throw
   `TypeError`.
6. A `javascript` key in `schemes` (the only way to allow the scheme under
   a policy) is treated like `javascriptURLs`: ignored by `sanitize` (the
   scheme stays disallowed), honored by `sanitizeUnsafe`;
   `Sanitizer.removeUnsafe()` deletes the key (rule 14). The `$setAttributes`
   entries `sanitize` skips (rule 3) and `removeUnsafe()` deletes are
   decided by name and value alone: an `on*` name, a value whose URL scheme is
   `javascript` on *any* attribute, or an `attributeName` value naming an
   `href` (any prefix).
7. `$setAttributes` names must match `[a-z_:][a-z0-9_:.-]*` (ASCII case
   ignored), values must be strings; set values are not subject to `$value`
   or `$urls`.
8. A `style` rule (or `$urls` on style) that leaves no declaration drops the
   attribute; `tokens` that leaves no token drops it; kept tokens are joined
   by single spaces. Matching is case-sensitive. In patterns `\*` is a
   literal `*` and `\\` a literal `\`; any other `\` (or a trailing one)
   throws `TypeError` at validation; a pattern whose only `*`s are escaped
   is exact.
9. Style property names must be lowercase standard names or custom
   properties (`TypeError` otherwise); a property mapped to `[]` allows no
   value.
10. Extension values convert as WebIDL would convert their types, like the
    spec members: lists (`allow`, host lists, `properties` and its
    pattern lists) take any iterable object (a string is not an object:
    `TypeError`); name -> value maps (`$setAttributes`, `schemes`,
    `properties` as a map) are our own fields and take plain objects only (a `Map`, array or
    class instance throws `TypeError` rather than reading as empty);
    dictionaries (`$urls`, `$value`, style policies) take any object
    (`null` is empty), reading known members and ignoring the rest (rule
    4). `properties` is the list form if it is iterable, else
    the record form. Scalars stay strict (list items and record values must
    be strings, flags booleans; no `ToString`/`ToBoolean`, so
    `relative: 'false'` throws rather than meaning `true`). `get()` returns
    plain arrays and objects.
11. `null` as a config is an empty config (`{}`), as WebIDL converts it,
    in the constructor and as the `sanitizer` option. Any object is a
    config dictionary there too (WebIDL's dictionary conversion), except a
    Sanitizer (ours by brand, another copy's by the shared marker, the
    browser's by its own `get()`), which gives its configuration: read as
    a dictionary it would be `{}` and allow everything.

### Explicitly rejected

- **WASM**: violates "pure TypeScript", and copying UTF-16 strings into linear
  memory and back costs more than the work itself on typical (≤ 10 KB) inputs.
- **Skipping tree construction** (tokenizer-only sanitizing, as sanitize-html
  does): fast, but cannot match browser parsing, so it's unsafe by design.

### 8. Hostile-input complexity: design for the rewrite

Decided default 4 asks for every token to cost O(1) amortized (O(log n) at
worst) under hostile nesting, with the tree still exactly the spec's. This
section is the design; the rewrite builds it in from the start
([`REWRITE.md`](REWRITE.md)). Nothing here is implemented yet.

#### Root causes (measured by `pnpm bench:complexity`)

Every super-linear case in `bench/complexity-known.json` is one of these
loops in `src/tree/builder.ts`; "D" is the stack depth, "A" the length of
the list of active formatting elements (AFE).

| # | Loop | Cost per token | Gate cases |
|---|---|---|---|
| R1 | `inScope` / `headingInScope` walk the stack to the target or a scope boundary; `tagCount` only short-cuts "target absent" | O(D) | `</h2>` under N `<div>`; `<p></p>` under `<p><button>` + N `<div>` |
| R2 | `anyOtherEndTag` walks down to a same-name element or a special one | O(D) | `</x>` under N `<span>` |
| R3 | `<li>` / `<dd>` / `<dt>` start tag loop: walks past `address div p` to an `li` or another special element | O(D) | `<li></li>` under `<li><ul>` + N `<div>` |
| R4 | `resetInsertionMode` walks the stack to the first mode-defining element | O(D) | `<table></table>` under N `<div>` |
| R5 | foreign content's "any other end tag" walks foreign elements to a name match or an HTML element | O(D) | `</x>` in SVG under N `<g>` |
| R6 | Noah's Ark (`pushFormatting`) compares the new element with every AFE entry after the last marker | O(A · attrs) | N distinct `<b c=i>` |
| R7 | option insertion: `nearestSelect` walks ancestors, `selectednessSetting` and `updateSelectedcontent` rescan all options, `updateSelectedcontents` walks the whole select, `isConnected` walks to the root | O(depth + options) | N `<option>`, N `<option selected>`, `<option>` under `<select>` + N `<div>` (parser only) |
| R8 | `mergeAttrs` (`<html>`/`<body>` start tag in body) checks every existing attribute and copies the list to a new range | O(attrs) | N `<html a_i>` (parser only; sanitize drops them) |
| R9 | stack edits in the middle shift the array (`removeFromStackAt`, adoption agency insert) | O(D) | not gated (see below) |
| R10 | formatting reconstruction re-creates every open formatting element per token | O(A), output-sized | reconstruction amplification (inherent) |

R9 is real but not in the gate (the shift is a fast `copyWithin`, so the
exponent only shows at N ≥ 5,000, too slow for CI): `<b>` + N `<div>` +
N `</b>` (each `</b>` runs 8 outer adoption-agency iterations, each
removing the formatting element and inserting a clone one level down) and
`<a>` + N `<div>` + N `</a>x` measure exponent 1.99 at N = 5,000. Also
measured but not gated: N `<div>` + N `<option>` with no `select`
(`nearestSelect` walks to the root; 1.87 at 5,000), fixed by D5.

#### D1. Stack of open elements: indexed, ordered list

**Structure.** The stack is a doubly linked list of entries (an entry pool
in typed arrays, reused; `ent[node]` gives a node's entry while it is on
the stack). Each entry has an **order label** `pos` (stack order; push
gives top + gap) and membership in these chains, each a doubly linked
list of the stack entries in it, in stack order, with a `top`:

- **key chain**, one per (name id, namespace): name id = `TagId`, or for
  unknown names an id interned per parse (D3). Answers "topmost HTML `p`",
  "topmost element named `x` in any namespace" (max of three keys).
- **category chains** for five fixed sets, from a per-(ns, `TagId`) bitmask
  table compiled at build time: `SCOPE` (default-scope boundaries: `applet
  caption html table td th marquee object template`, MathML `mi mo mn ms
  mtext annotation-xml`, SVG `foreignObject desc title`), `SPECIAL`,
  `LI_STOP` (special minus `address div p`), `RESET` (`html body frameset
  head table caption colgroup tbody thead tfoot tr td th template`), `HTML`
  (every HTML element). The other scopes are keys: list item = `SCOPE` ∪
  `ol` ∪ `ul`; button = `SCOPE` ∪ `button`; table = `html` ∪ `table` ∪
  `template`; headings = 6 keys.

**Invariants.** (1) Every live entry is in its key chain and in exactly the
category chains its (ns, tag) selects; chains are in stack order. (2) `pos`
is strictly increasing from bottom to top. (3) A node is on the stack iff
it has an entry (replaces `IN_STACK`). Removed nodes are unlinked
immediately: no tombstones, no holes.

**Maintenance.** Push: append to the list and to ≤ 6 chain tails, O(1).
Pop: unlink from the tails, O(1). Removal from the middle (`</form>` not at
the top, the adoption agency's formatting element and inner-loop nodes):
unlink, O(1) per chain. Replacement in place (inner-loop clones: same name
and namespace, so the same chains): swap the entry's node, O(1). The only
middle **insertion** is the adoption agency's new element, "immediately
below the furthest block": its `pos` comes from an order-maintenance
structure (Bender et al., "Two simplified algorithms for maintaining order
in a list", 2002: integer labels, relabel the smallest enclosing range
under a density threshold; O(log D) amortized, O(1) for pushes). Its chain
predecessors are found in O(1): the new element is an HTML formatting
element (key chain and `HTML` only), and after the inner loop the only
entries left between the formatting element and the furthest block are
≤ 3 clones, so the predecessor in each chain is the furthest block, one of
those clones, or the formatting element's own predecessor; link after it.

**Queries.** "Target `t` above boundary `b`" is `pos[t] ≥ pos[b]` (equal
means the same element, which the spec checks as the target first).

- R1: has `x` in scope S = `t = top(key(x, HTML))` exists and `pos[t] ≥`
  max `pos` of S's tops; headings take the max over six keys; node in
  scope (`form`, adoption agency) = `pos[node] ≥ pos[top(SCOPE)]`.
- R2: `t = top(key(name, HTML))`; match iff `pos[t] ≥ pos[top(SPECIAL)]`,
  then generate implied end tags and pop to `t` (pops are amortized).
- R3: `t` = topmost of `li` (or of `dd`, `dt`); close it iff
  `pos[t] ≥ pos[top(LI_STOP)]` (`li` is itself in `LI_STOP` and is checked
  first, hence ≥).
- R4: `r = top(RESET)`; the mode follows from `r`'s tag; if `r` is the
  bottom entry, use the fragment context with the spec's "last" rules.
- R5: `m` = topmost of the three `key(name, ns)` tops, `h` = topmost `HTML`
  entry below the current node; pop to `m` iff `m` is the current node or
  `pos[m] > pos[h]`; otherwise, if `h` exists, reprocess as HTML (an HTML
  element is checked before its name, so `m = h` reprocesses). The
  one-element stack (fragment, adjusted current node = context) keeps its
  special case.
- Foster parenting ("last template" vs "last table"), `template` on the
  stack, `a`/`nobr`/`button`/`select`/`ruby` in scope: key tops and `pos`.
- The adoption agency: furthest block = first `SPECIAL` entry above the
  formatting element, found by walking up the list; every node it passes
  is then removed or cloned by the inner loop (≤ 3 clones survive), so the
  walk is paid for by those removals plus O(1). Removing the formatting
  element and inserting the new one touch two entries, not the stack
  above them (fixes R9).

**Complexity.** Every R1–R5 query is O(1); pushes and pops O(1); the
adoption agency O(1) amortized per outer iteration plus O(log D) amortized
for the one labelled insertion. **Memory**: per stack entry, node, label,
list links and 6 chains × 2 links ≈ 70 B, plus `ent[node]` (4 B per arena
node, or a field packed into the node record); key tops: 3 × (`TAG_COUNT`
+ interned names) Int32. Bounded by max depth, kept under the retain rule
like the other stacks. **Fixes**: `</h2>`, `<p></p>` under button, `</x>`
under spans, `<li>` under `<ul>`, `<table>` under divs, `</x>` in SVG, and
the adoption-agency cases above.

A simpler first cut, if wanted: an array stack with `pos` = slot and the
same chains (links by slot), shifting on the adoption agency's middle edits
as today. It fixes every gated case; only R9 stays O(D) per outer
iteration.

#### D2. List of active formatting elements: linked list with tails

**Structure.** AFE entries in a reusable pool, doubly linked; an entry
holds a node or a marker, and `md` = the number of markers in the list when
it was inserted. Per formatting `TagId` (14 tags), a tail and doubly linked
same-tag chain; per **Noah's Ark class** (tag, ns, parsed attribute set,
including attributes the sanitizer removed, as now), a tail and same-class
chain. `afe[node]` gives a node's entry.

**Classes.** At creation, a formatting element's class id is interned per
parse: a seeded, order-independent hash (sum of mixed per-attribute hashes
of adjusted name id or name, and value) into an open-addressing table, with
an exact attribute-set comparison on a hash hit (a class representative
node). Clones (reconstruction, adoption agency) share the attribute range,
so they copy the class id.

**Invariants.** `md` is non-decreasing along the list; the entries after
the last marker are exactly those with `md` = current marker count
(markers are only appended, and "clear to the last marker" removes them
from the end). Each class has ≤ 3 entries after the last marker.

**Maintenance.** Append: O(1) plus the class chain. Clear to marker: pops
from the end, amortized. Reconstruction: walk back from the end over
entries not on the stack, then clone forward, replacing each entry's node
in place: O(1 + clones), chains untouched. Adoption agency: the formatting
element = `tail(tag)` if its `md` is current, O(1); the bookmark is an
entry reference; the new element takes the formatting element's entry if
the bookmark never moved, else a new entry after the bookmark. It is the
tail of its tag and class chains: the formatting element was the last
same-tag entry, and the bookmark lies after it (stack order and AFE order
agree for entries on both; assert this in debug builds, and on a violation
walk to the right chain position, which keeps the result exact).

**Queries.** Noah's Ark (R6): walk the class chain back from its tail while
`md` is current, at most 3 steps; if 3, remove the earliest of them. "An
`a` in the AFE after the last marker": `tail(a)` and its `md`.

**Complexity.** O(1) per push (plus O(attrs) hashing, once per element,
paid by the token); O(1 + clones) per reconstruction; O(1) per adoption
agency lookup. **Memory**: ~10 Int32 per entry, the class table (~16 B per
distinct class), 2 × 14 tails. **Fixes**: Noah's Ark with N distinct
`<b>`.

#### D3. Name interning for unknown tags

Per parse, an open-addressing table from unknown element names (ranges,
compared as ranges) to ids ≥ `TAG_COUNT`, filled at element creation;
an end tag with an unknown name looks it up without inserting (absent →
no such element is open). Seeded hash, so a crafted collision flood needs
the seed; outputs never depend on it. Makes R2 and R5 O(1) for unknown
names (today `</x>` compares names along the whole walk).

#### D4. `<html>`/`<body>` attribute merging (R8)

The root `html` and `body` keep their attribute records in a growable range
of their own (doubling, at the arena's end) plus a per-parse hash set of
their attribute names: each merged attribute is one lookup and one append.
Allowed because `html` and `body` are never cloned, so their records are
never shared (the "records are immutable" rule is about shared ones).

#### D5. Select and option bookkeeping (R7)

- **The sanitizer path skips it.** Selectedness and `selectedcontent`
  clones never reach sanitized output (`selectedcontent` is emitted empty,
  decided default 3, and selectedness is not an attribute), so the parser
  sanitizer configuration turns the bookkeeping off. Exact for `sanitize`,
  and linear whatever the input.
- **Parser API.** Per `select`: cached selected option, first enabled
  option candidate, display size and `multiple` (attributes are fixed after
  creation), and a list of its `selectedcontent` descendants. An option
  appended by the parser as the last node in tree order under its select
  updates the cache in O(1): selected → it is the last selected, unselect
  the cached one; none selected and display size 1 → the first enabled
  option. `selectedcontent` updates run only if the list is non-empty and
  clone the cached option's children (each option's content is cloned at
  most twice: inserted selected, popped). Any other change under a select
  (adoption agency or foster moves, patching) marks it dirty: one full
  recompute, O(its options), at the next option event.
- **Nearest select**: a per-element cached "select context" (nearest
  `select`, blocked by `datalist hr option` or a second `optgroup`)
  computed at insertion from the parent's in O(1), and recomputed for a
  subtree the adoption agency moves only when the moved node's old and new
  parent contexts differ. `isConnected`: always false in fragment parsing;
  a per-node bit set from the parent at insertion in document parsing.
- **Residual**: the dirty recompute and moved-subtree recompute are
  O(options) / O(subtree) per adoption-agency move under a select, which a
  hostile input can repeat (the spec's own algorithm walks ancestors and
  all options per insertion; so do browsers). Parser API only; accepted,
  and to be listed in `complexity-known.json` if a gate case shows it.

#### Not linear while spec-exact

**Reconstruction amplification (R10).** `<div>` + N distinct `<b c=i>` +
`</div>` + N × `<div>x</div>`: every `x` reconstructs all N formatting
elements, so the spec's tree has N² nodes (browsers build the same tree).
No data structure helps; the work is the output. Noah's Ark bounds only
identical elements, `maxDepth` only what is serialized (measured today:
N = 2,000 is 44 KB of input, 4M parsed nodes, 3.4 MB of output, ~1 s).

**Decided (owner): a node budget.** Arena nodes ≤ 16 × input length +
1,024. Past it, `sanitize` fails closed (returns `''`, like a round trip
that gives up) and the internal parser entry throws a `RangeError`. Real input stays
far below it (the bench corpus: ~0.1 nodes per input character); the
ratio may be tuned with the complexity gate. It also bounds output size,
since output nodes ≤ parsed nodes.

**Where it is enforced.** Every parse counts every node it creates in the
arena (elements, clones from reconstruction and the adoption agency,
text, comments, doctypes, processing instructions, template contents, the
fragment root and context element): `TreeBuilder.begin` sets
`Tree.limitNodes(nodeBudget(html.length))` (`src/tree/arena.ts`, input
length in UTF-16 code units), and `Tree.alloc` keeps its single fast-path
compare, now against `cap` = min(array length, budget + 1) instead of the
array length, so normal inputs pay nothing. Its slow path either grows the
arrays (never past budget + 1 slots) or throws a `NodeBudgetError` (a
`RangeError`), stopping the parse at the first node over the budget. The
builder catches it in `runOrAbort`, resets itself as `release()` does
(input dropped, buffers over the retain limit shrunk) and rethrows, so
`parseFragment`/`parseDocument` throw a `RangeError` and the builder is
ready for the next parse. `SanitizeEngine.run` catches `NodeBudgetError`
from any parse — each sanitize pass and each round-trip reparse is a parse
with its own budget, relative to its own input — releases both builders
and returns `''` (`engine.overBudget` says so). Tested in
`test/node-budget.test.ts`: R10 at N = 2,000 gives `''` without growing the
arena past the budget, the exact boundary (budget ≥ nodes parses, one
character less fails), ordinary large documents, and reuse after an abort.

The fail-closed path's work is O(budget) = O(input) in nodes, but R10
still needs N distinct formatting elements, whose pushes pay Noah's Ark's
whole-list scan (D2, not built yet), so its `complexity-known.json` entry
stays until D2 lands.

#### Gate status

`bench/complexity-known.json` now lists the 5 original classes plus those
found while writing this design (R1 button scope, R3, R4, R7 variants, R8,
R10). The node budget is built; after the rewrite with D1–D5, every listed
case must measure linear and be removed from the list (R10 included: the
gate then measures the fail-closed path, the bench's `parseFragment`
target counting a `RangeError` as a result). A cheap prototype was not built: the root causes were
confirmed by measurement (a scratch probe over the cases above), and each
design reduces its loop to O(1) lookups whose correctness argument is the
"target vs boundary" equivalence above, which the WPT ratchet and the
parse5 differential test exactly.

## Memory

Speed on one call is not enough: a busy server feels allocation as GC pauses,
and grow-only buffers can pin memory forever. `pnpm bench:memory`
(`bench/memory.ts`) measures it; numbers below are Node 22.22, Linux x64.
Since step 5, "ours: sanitize" is the public API, now `sanitize()` (the
safe default config, compiled once; in step 5 `createSanitizer().sanitize`),
and its footprint is measured on `dist/index.js`.

**Allocated per call** (bytes; × input size):

| | plain text, 66 B | rich text, 5.1 KB | messy, 6.3 KB | large rich text, 509 KB |
|---|---|---|---|---|
| ours: tokenize | 0 | 0 | 0 | 0 |
| ours: sanitize (step 4, default config) | 242 B (3.7×) | 5.2 KB (1.0×) | 8.1 KB (1.3×) | 504 KB (1.0×) |
| ours: `createSanitizer().sanitize` (step 5) | 186 B (2.8×) | 5.2 KB (1.0×) | 8.1 KB (1.3×) | 504 KB (1.0×) |
| htmlparser2 tokenize | 931 B (14×) | 30 KB (5.9×) | 39 KB (6.2×) | 2.9 MB (5.7×) |
| parse5 parseFragment | 5.3 KB (83×) | 302 KB (59×) | 345 KB (55×) | 29.7 MB (60×) |
| sanitize-html | 5.3 KB (82×) | 355 KB (70×) | 325 KB (52×) | 34.1 MB (69×) |
| isomorphic-dompurify | 4.7 KB (73×) | 2.1 MB (423×) | 2.8 MB (460×) | ≈ 206 MB (415×) |

(An earlier "parse5 ≥ 136 KB" here came from a window with GCs in it; the
current method gets a GC-free window or corrects for the GCs.)

**Leaks** across 100,000 varied calls (corpus + 2,000 generated documents),
heap growth after GC excluding JIT code, per 1,000 calls: ours 0.45 KB
(noise), htmlparser2 0.76 KB, sanitize-html 1.2 KB, parse5 5.1 KB,
isomorphic-dompurify 9.9 KB (67k calls in the 20 s box). parse5's and
jsdom's growth is steady, ~0.5 MB over the run: small, but a longer run
would tell a slow leak from a cache warming up.

**Peak heap during one call** (V8 heap + external, × input; time):

| | ours: tokenize | htmlparser2 | parse5 | sanitize-html | isomorphic-dompurify |
|---|---|---|---|---|---|
| large rich text, 509 KB | 0 · 7 ms | 2.0 MB (4×) · 31 ms | 15.8 MB (32×) · 176 ms | 16.2 MB (33×) · 111 ms | 63 MB (126×) · 615 ms |
| deep nesting, 100k `<div>`, 488 KB | 0 · 6 ms | 5.1 MB (11×) · **4.1 s** | **> 30 s** (81 s with a 120 s limit) | 51 MB (108×) · **2.5 s** | **> 30 s** |
| attribute flood, 100k attrs, 868 KB | 12.3 MB (15×) · 41 ms | 4.6 MB (5×) · 22 ms | **> 30 s** (29 s with a 120 s limit) | 19 MB (22×) · 112 ms | **> 30 s** |
| char refs, text + 1 attribute, 2.1 MB | 6.1 MB (3×) · 49 ms | 8.0 MB (4×) · 90 ms | 25 MB (12×) · 129 ms | 28 MB (13×) · 256 ms | skipped (> 2 MB) |
| unclosed formatting (adoption agency), 527 KB | 0 · 17 ms | 2.8 MB (5×) · **2.4 s** | 29 MB (56×) · 115 ms | 35 MB (68×) · **3.2 s** | **> 30 s** |
| huge table (foster parenting), 1.1 MB | 0 · 19 ms | 3.9 MB (4×) · 67 ms | 42 MB (40×) · **4.5 s** | 30 MB (28×) · 302 ms | 232 MB (219×) · 2.0 s |
| rich text, 50 MB | 0 · 540 ms | 4.0 MB · 1.2 s | **> 30 s** | 507 MB (10×) · 8.8 s | skipped (> 2 MB) |

Bold: superlinear blowups in other libraries. **Retained after the call and
a GC**: 0 for every library except isomorphic-dompurify (46.6 MB after the
509 KB input: jsdom holds on to the last document) and ours:

- attribute flood: **7.3 MB**: `attrs` (`Int32Array`, grown to fit 100k
  attributes) plus `dupSet` (a `Set` of the 100k attribute names, cleared
  only by the next tag with as many attributes);
- char refs: **4.0 MB**: `buf` (`Uint16Array`) grown to hold the decoded
  1 MB attribute value.

The tokenizer has no shrink-back yet; policy 2 below makes the tree builder
responsible for it.

**Fixed footprint** (fresh process each):

| | bundle, min + gzip | import time | heap after import | first call, rich text |
|---|---|---|---|---|
| ours: tokenize | 26.8 KB (53 KB min) | 4 ms | 0.45 MB | 2.1 ms |
| htmlparser2 | — | 21 ms | 1.2 MB | 4.2 ms |
| parse5 | — | 22 ms | 1.2 MB | 10 ms |
| sanitize-html | — | 48 ms | 2.4 MB | 14 ms |
| isomorphic-dompurify | — | 736 ms | 34 MB | 39 ms |

Step 5 bundles (rolldown, each entry alone): `dist/index.js` (`pure-sanity`,
the sanitizer API) 319 KB raw, 186 KB minified, 66.1 KB min + gzip;
`dist/parser.js` (`pure-sanity/parser`) 185 KB / 120 KB / 44.4 KB. Import
21.9 ms and 1.29 MB of heap, first rich-text call 9.0 ms. The tokenizer
isn't exported, so the benchmark bundles it separately.

### Policy (all phases must follow it)

1. **Allocation per call ≈ output string only.** No per-node, per-token or
   per-attribute objects; strings materialized only where the design already
   says so (decoded text the output needs, unknown names, URL checks).
2. **Buffers are owned by a reusable instance, grow on demand, and shrink
   back.** After a call that grew any buffer (tree arrays, stacks, side
   buffers) beyond a retain limit, reallocate it to its initial capacity
   before returning. Default retain limit: about 4 MB of buffers in total;
   configurable. So a single 50 MB input never pins memory after it returns.
3. **Bounded bytes per node.** The arena should cost at most ~48 bytes per
   node (about a dozen 32-bit fields). Track "arena bytes per input byte".
4. **Nesting depth limit, without breaking parsing.** Real browsers deviate
   from the spec on very deep trees (Chromium's tree builder has a maximum
   DOM depth, 512 as far as I know — verify with the browser oracle), and
   nesting-based mXSS against DOMPurify has exploited exactly that gap. So:
   - the tree builder parses the full input exactly per spec, at any depth;
   - the sanitizer drops (with descendants) any node deeper than `maxDepth`
     (default well under browser limits, e.g. 256), so output never contains
     nesting a browser would parse differently.
   This also bounds the serializer's work and the output size per level.
5. **Optional input size limit.** `maxInputLength` (default: none) rejects
   oversized input up front with a `RangeError`, before allocating.
6. **Adversarial inputs are benchmarked**: deep nesting, attribute floods,
   long runs of `&` references, unclosed formatting elements (the adoption
   agency's worst case), huge tables (foster parenting). Their time must
   scale linearly: `pnpm bench:complexity --check` (see "Verification",
   "Speed and complexity gates"), in CI with `pnpm bench:memory --check`.

### What `pnpm bench:memory` measures

```sh
pnpm bench:memory                       # all four, every implementation (~10 min)
pnpm bench:memory --only ours           # substring match on implementation name
pnpm bench:memory --sections alloc,leak # any of alloc, leak, peak, footprint
pnpm bench:memory --check               # CI: ours only, alloc+leak+peak (~20 s), exit 1 on violation
pnpm bench:memory --json [path]         # also write bench/results/memory.json (gitignored)
```

Every measurement runs in a forked process (`bench/memory-probe.ts`) that
loads only the implementation under test, with `--expose-gc`, a 4 GB heap
cap and a time limit, so one library's retained state or crash never
pollutes another's numbers. "Heap" is V8's `used_heap_size` plus
`external_memory`: typed array backing stores (our buffers) are external.

1. **Allocation per call** for every corpus case. Warm up (≤ 1 s), then run
   N calls between two heap readings, with a 128 MB young generation and
   `v8.GCProfiler` watching. A window with any GC is discarded and N halved;
   the result is the median of 3 GC-free windows ÷ N. If even one call GCs
   (isomorphic-dompurify on 509 KB), it adds back what each GC freed (the
   profiler gives heap size before and after every GC) and is shown as "≈".
   Validated every run against calibrators of known size (no allocation,
   `Array(1000)`, a 64 KiB `Uint8Array`, 8 MB per call, and 8 MB per call
   with GCs forced to check the correction): all within 0.3%. A window has a
   fixed overhead of a few KB (JIT code, bookkeeping), so a few bytes per
   call on large inputs (few calls per window) is noise.
2. **Retention**: up to 100,000 calls round-robin over the corpus under
   100 KB plus 2,000 generated documents (`test/support/html-arbitrary.ts`,
   fixed seed), time-boxed at 20 s per implementation, after up to 5
   warm-up passes. Heap after a full GC is compared with the post-warm-up
   baseline at ¼, ½, ¾ and the end. Growth of the code and trusted spaces
   (JIT code; V8 keeps optimizing new paths) is reported separately and
   excluded from the check. A control that retains a 48-byte object per call
   must read back as calls × 48 B (it does, within 0.4%).
3. **Peak and retained** for the 509 KB corpus case and `ADVERSARIAL` in
   `bench/corpus.ts`, one fresh process per implementation × input (30 s
   limit, `--peak-timeout-s`). Peak = highest heap during the call: the heap
   only grows between GCs, so the maximum of `GCProfiler`'s before-GC
   readings and the end reading is the peak at that granularity (it includes
   the result, e.g. parse5's tree). Also the rise in the process's max RSS,
   which is coarse (page granularity, young-generation reservation, 0 when
   under an earlier peak). Retained = heap after dropping the result and a
   full GC, minus the baseline before the call. JIT code compiled during the
   call is excluded from both. isomorphic-dompurify skips inputs over 2 MB.
4. **Fixed footprint**: `pnpm build`, then bundle sizes (raw, minified,
   minified + gzip, via rolldown), and per implementation in a fresh
   process: import time and heap growth (including setup such as
   `new Tokenizer()`; ours imported from the bundle), first-call time on rich
   text, and the mean of the next ≤ 1,000 calls.

`--check` enforces `THRESHOLDS` in `bench/memory.ts`, for ours only:

- calibrations and the leak control within 5% (else the method is broken);
- allocation per call: tokenizer ≤ 256 B; `sanitize` ≤ 2 × output length +
  4 KB (TODO: tighten when it lands); `parseFragment` not enforced (it
  returns a DOM; TODO once the arena tree lands);
- leak run: growth excluding JIT code ≤ 256 KB (ours: ~45 KB);
- retained after each large/adversarial call ≤ the 4 MB retain limit +
  256 KB, for `parseFragment` and `sanitize` (policy 2); `sanitize` may
  also keep the serializer's output buffer (+ 2 MB,
  `serializerRetainBytes`). Skipped, with a message, for the bare
  tokenizer, which retains up to 7.3 MB today.

For those checks to pass once the tree builder lands, after any call that
grew buffers past the retain limit it must reset the tokenizer's `buf` and
`attrs` (and clear `dupSet`) as well as its own arena arrays and stacks, and
`parseFragment`/`sanitize` must not allocate per token or per node beyond
what they return.

## Verification

| Tier | Oracle | Where |
|---|---|---|
| 0 | html5lib tokenizer suite | `vendor/html5lib-tests/tokenizer` |
| 1 | WPT tree construction, ratchet baseline | `test/conformance.test.ts` |
| 2 | Differential vs parse5 (fast-check) | `test/differential.test.ts` |
| 3 | Browser oracle: tree equality in Chromium/Firefox/WebKit | `fuzz/browser-oracle.ts` |
| 3 | Browser deep-nesting behavior vs ours | `fuzz/depth-probe.ts` |
| 4 | Execution oracle: safe output never executes in Chromium/Firefox/WebKit (innerHTML and page source) | `fuzz/xss-oracle.ts` (`pnpm fuzz:xss`) |
| 1 | WPT sanitizer-api through the public API, ratchet baseline | `test/sanitizer-api-wpt.test.ts`, `test/sanitizer-api-html.test.ts` |
| 2 | Public API properties: idempotence, stable reparse, nothing "remove unsafe" removes, URL/style policies by the WHATWG `URL` parser | `test/api-properties.test.ts` |
| 0 | CSS: css-parsing-tests and WPT css-syntax (ported), ratchet baselines | `test/css-parsing-tests.test.ts`, `test/css-wpt.test.ts` |
| 2 | CSS properties: re-tokenization round trip, filter idempotence, URL schemes by the WHATWG parser, injection regressions | `test/css.test.ts` |
| 3 | CSS browser oracle: `element.style` vs ours, and our filter output read back | `fuzz/css-oracle.ts` |
| — | Speed: public API per corpus case vs. reference scores, gated in CI | `bench/run.ts --check`, `bench/speed-check.ts` |
| — | Complexity: hostile inputs at N, 2N, 4N scale linearly, ratchet list of known super-linear cases | `bench/complexity.ts`, `bench/complexity-known.json` |
| — | Memory: allocation per call, leaks, retention, footprint, gated in CI | `bench/memory.ts` |

Profiling: `node --cpu-prof`, `--trace-deopt`, `--trace-opt`.

CI (`.github/workflows/ci.yml`), on every PR and push: `typecheck`, `test`,
`build`; the three gates (`bench:memory --check`, `bench --check`,
`bench:complexity --check`); and short runs of `fuzz:browser`, `fuzz:css`
(5,000 each, `--skip-known`) and `fuzz:xss` (1,000) with fixed seeds, each
in Chromium, Firefox and WebKit (Playwright 1.56.1: Chromium 141, Firefox
142, WebKit 26; about a minute in all). Nightly the same oracles run with
random seeds (printed in the log) and longer budgets (100,000, 100,000,
10,000); findings are uploaded as an artifact. `--skip-known` applies each
engine's own list of documented deviations.

### Speed and complexity gates

Both test the public API, so a rewrite of the internals is measured by
what users call.

**Speed (`pnpm bench --check`, ~15 s).** `sanitize()`, `sanitize` with a
reused Sanitizer for the `extensions` config of `pnpm bench`, and one with a
`style` rule on `<p style>`, on
every `CORPUS`/`CSS_CORPUS` case (12 cases). Absolute times vary 2–3×
between CI machines and with load, so each case is scored relative to a
calibration workload in the same process (`bench/speed-check.ts`): a fixed
pure-JS scanner (string scanning, typed-array writes, `Map` lookups,
string building) sharing no code with ours. Nine samples of ~40 ms
alternate case and calibration; the score is the median of the per-sample
ratios (time per call ÷ calibration time per call). The limit is 2× the
reference score in `bench/speed-baseline.json`. The slack is wide on
purpose: the gate is for regressions in kind (an accidental quadratic
step, a deopt, a per-node allocation), not for a few percent; CPUs differ
in more than speed, so the ratio itself moves between machines (± ~30%
expected). Locally (4 cores), repeated runs and runs with 3 in parallel
stay within ±15% of the reference except "plain text" (~70 ns per call;
up to +45%). After an intended change in speed, or to re-anchor on CI's
machine, `pnpm bench --check --update-baseline` and commit the file.

**Complexity (`pnpm bench:complexity --check`, ~1 min).** About 60 hostile
inputs (`CASES` in `bench/complexity.ts`), each through
`sanitize()` and, where the parser does the work, the
`pure-sanity/parser` `parseFragment` (the CSS cases through a sanitizer
with a `style` rule): scope checks under deep nesting (`<li>`, `<p>`,
`</p>`, `<button>`, headings, table scope in a cell, "any other end tag"),
deep nesting, the adoption agency, `<a>`/`<nobr>`, Noah's Ark, foster
parenting, deep SVG/MathML and their end tags, attribute floods, long
comments, character reference floods, raw text, templates, `<select>`,
and style attributes (declaration floods, deep blocks, `url()`, escapes,
comments). It is a ratio test: sizes N, 2N and 4N, each time the fastest
of 5 runs after a full GC, exponent = log2(t(4N) / t(N)) / 2 (1 linear,
2 quadratic). N doubles from the case's size until a call takes ≥ 4 ms.
Linear means exponent ≤ 1.4, super-linear ≥ 1.7. Noise only makes a run
slower, so a case gets up to 3 measurements to land on its expected side.
Locally the linear cases measure ≤ 1.22 (≤ 1.40 with 4 runs in parallel
on 4 cores) and the listed ones 1.9–2.1 (≥ 1.72 in parallel).

`bench/complexity-known.json` is a ratchet like the WPT baselines: a
listed case must still be super-linear (once fixed, remove it), any other
must be linear. Listed today (not fixed; exponent ≈ 1.9–2.5), by root
cause (section 8 has the loops R1–R10 and the fixes D1–D5):

| Case | Cause |
|---|---|
| `</h2>` with no open heading under N `<div>`; `<p></p>` under `<p><button>` + N `<div>` (sanitize, parser) | R1: "has an element in scope" walks the stack |
| `</x>` under N `<span>` (sanitize, parser) | R2: "any other end tag" walks past non-special elements |
| `<li></li>` under `<li><ul>` + N `<div>` (sanitize, parser) | R3: the `li` start tag loop walks past `div` |
| `<table></table>` under N `<div>` (sanitize, parser) | R4: "reset the insertion mode" walks the stack |
| `</x>` in SVG under N `<g>` (sanitize, parser) | R5: foreign content's end-tag loop walks the stack |
| N distinct `<b c=i>` (sanitize, parser) | R6: Noah's Ark scans the formatting list on every push |
| N `<option>`, N `<option selected>` in `<select>`; `<option>` under `<select>` + N `<div>` (parser only) | R7: option insertion rescans the select |
| N `<html a_i>` (parser only) | R8: attribute merging rescans and copies |
| N `<b c=i>` reopened in N `<div>`s (parser) | R10: inherent, the tree has N² nodes |

### Execution oracle (`pnpm fuzz:xss`, Chromium 141, Firefox 142, WebKit 26)

`fuzz/xss-oracle.ts` sanitizes inputs with `sanitize()` under three
`sanitizer` options (none: the default; a Sanitizer with an
extension-heavy config: `$urls` host lists, `tokens` and `style` rules,
`$setAttributes` and SVG/MathML links; and `new Sanitizer({})`, i.e.
everything "remove unsafe" leaves, comments and data attributes included) in a `div`
context, dedupes the outputs and puts them into a page in batches of 40,
two ways: `innerHTML` into a loaded page, and as the server-rendered page
source (scripts would run while parsing). Inputs: 25 classic vectors, the
72 mXSS patterns, and seeded mutations of them plus generated markup
(`seededHtmlArbitrary`). After insertion every element gets ~30 event
types dispatched, is focused and clicked (links and submit buttons
activate: `javascript:` URLs run, other navigations are cancelled in the
page), and the page waits 60 ms for subresource errors (every request is
answered 404). Execution is detected by hooks on `alert`/`confirm`/
`prompt`/`print`/`eval`/`Function`/string timers/`fetch`/XHR/
`sendBeacon`/`WebSocket`/`window.open` in every frame, dialogs, and the
DevTools `Debugger.scriptParsed` event for any script compiled outside the
harness (inline scripts, handler attributes, `javascript:` URLs). A control
run feeds the raw vectors through the same harness first: 20 of 25 execute
alone with `innerHTML`, 22 of 25 as page source (the rest don't execute in
Chromium at all: `javascript:` in `embed`/`object`, a `javascript:` base
URL, and scripts via `innerHTML`), and every batch of them is detected.

Results (step 5): seeds 11 and 12, 10,000 generated inputs each (8,399 and
8,338 distinct with the seeds): 3,028 / 2,937 / 6,917 and 3,023 / 2,915 /
6,977 distinct outputs (default / extensions / permissive), each in both
modes: **0 executions**, no main-frame navigation; ~65 s per seed.

**Firefox and WebKit** (`--browsers`, default all three). No DevTools
Debugger there, so every page is also served with a report-only CSP of
`script-src 'none'` and the init script records `securitypolicyviolation`
events: they fire for each inline script, handler and `javascript:` URL the
page runs, in every engine (with the payload changed to `void 0`, so no
hook fires, the control still sees 18–22 of 25 vectors in Firefox and
20–22 in WebKit). WebKit's `page.evaluate` goes through `eval`, so the eval
and `Function` hooks ignore the harness's own commands. Raw vectors that
don't execute: in Firefox, `<svg><set>` animating `href` (innerHTML) and
the same ones as Chromium; in WebKit, the same ones as Chromium. Results:
seed 1, 1,000 inputs, and seed 11, 5,000 inputs, every config and mode:
**0 executions** in either. In the `extensions` and `permissive` configs a
few outputs (22 and 27 of ~2,400 and ~5,800 at seed 11) navigate the main
frame to a relative `https://oracle.test/page/…` URL in both: link
activation the harness's click cancellation doesn't stop; not execution.

### parse5 as an oracle

parse5 8.0.1 deviates from the spec where Chromium agrees with us, so
`test/differential.test.ts` filters inputs that can hit: end tags matched
by tag ID ignoring namespace ("any other end tag" in body), `<form>` in
table modes inside templates (older rule), table scope not stopping at
`template`, `</tbody|tfoot|thead>` in "in row" (OR instead of AND), runs
of U+0000 in foreign content collapsed to one U+FFFD, "reset the insertion
mode" taking an SVG/MathML `template` for HTML, and `&#xD;` (CR) counted
as non-whitespace in table text. The filters keep 93% of the inputs that
pass the existing blind-spot filter.

### Browser oracle findings (Chromium 141.0.7390.37, Firefox 142.0.1, WebKit 26.0; Playwright 1.56.1)

`pnpm fuzz:browser --browsers chromium --runs 20000` (several seeds, and
200k with `--seed 100`): every divergence is one of these Chromium
deviations from the current spec. `--skip-known` filters them (default
runs still report them); each was confirmed with `--probe`.

| Deviation | Example (Chromium; spec) |
|---|---|
| No HTML processing instructions (pre-2025 tokenizer) | `<?x y?>` → comment `?x y?`; `<?` at EOF → comment `?` (spec: nothing) |
| `<` followed by U+0000 in body | `a<\0b` → `"a<�b"` (spec: `"a<b"`) |
| A legacy reference + alphanumeric in an attribute is decoded when any `;` follows later in the input, even after the tag | `<div r="&gtY;">` and `<div r="&gtY">;` → `>Y` (spec: `&gtY`); `&notit;` → `¬it;` |
| U+0000 after a character reference in a quoted attribute value is kept | `r="a&lt;b\0"` → `a<b\0` (spec: `a<b�`) |
| `<!` + a partial `DOCTYPE` keyword is dropped, with pending text before it | `x<!D` → nothing (spec: `"x"`, comment `D`) |
| `<command>` is void | `<command>A` → `<command>`, `"A"` (spec: `A` inside) |
| `<search>` is not special | `<x><search></x>y` closes `x` (spec: ignored); `<li><search><li>` |
| `<![CDATA[` at an integration point (`mi`, `mtext`, SVG `title`/`desc`/`foreignObject`) is a bogus comment (parse5 agrees) | `<svg><desc><![CDATA[x]]>` → comment (spec: text `x`; the adjusted current node is not HTML) |
| "in template" sends only `link meta script style template` to "in head"; `base basefont bgsound noframes title` become "any other start tag" | `<template><base><tr>` drops `tr` (spec: kept) |
| Adoption agency inner loop stops after 3 iterations (old spec); the spec removes later nodes from the formatting list instead | `<b><em><o><f><o><aside></b></em>` → `aside > em > b` (spec: `aside > b`) |
| Fragment parsing never clones the selected option into `<selectedcontent>` (the spec's option-popped hook has no connectedness check) | `<select><button><selectedcontent></button><option>X` → empty (spec: `"X"`) |
| No content patching (`<template for>`) | contents stay in the template |

**Firefox 142.0.1 and WebKit 26.0** (`--browsers firefox,webkit`, seeds
1–8, 2,000–20,000 inputs each; `KNOWN_DEVIATIONS` in
`fuzz/browser-oracle.ts`). Every divergence is one of these deviations,
each confirmed with `--probe` and checked against the other engines;
none is a bug of ours. Both share Chromium's processing-instruction
deviation; WebKit also shares `<` + U+0000, `<search>` and `<![CDATA[` at
integration points.

| Deviation | Engine | Example (engine; spec, and the other engines) |
|---|---|---|
| No customizable `<select>` (the old "in select" mode) | Firefox, WebKit | `<select><p>` → `<select>` alone (spec, Chromium: `p` inside) |
| A breakout start tag in foreign content in fragment parsing is inserted as foreign (pre-2023 spec: the "fragment case" rule) | Firefox | `<svg><p>` → `svg p` inside `svg` (spec: HTML `p` after `svg`) |
| `innerHTML` in a document without a browsing context parses with scripting on | Firefox | scripting off: `<noscript><p>x` → text `<p>x` (spec: a `p` element) |
| `<form>` in table modes is ignored whenever a template is open (older rule; parse5 too) | Firefox | `<template><table><form>` → no `form` (spec, WPT `template.dat`: kept) |
| "tr in table scope" in "in row" isn't stopped by an inner `template` | Firefox | `<template><tr><template><td><tr>` → a second `tr` in the outer template (spec: ignored) |
| `<nobr>` with a `nobr` in scope but before a marker: the adoption agency's "any other end tag" fallback isn't run | Firefox | `<nobr><table><object></table><nobr>x` → nested `nobr` (spec: siblings) |
| `&#` at the end of the input after a numeric reference repeats that reference's character | Firefox | `&#65&#` → `AA` (spec: `A&#`) |
| A DOCTYPE in "in table text" is dropped without flushing the pending whitespace | Firefox | `<table> <!DOCTYPE>x` → `" x"` before the table (spec: `"x"` before, `" "` in it) |
| A valueless attribute named `on…` ending a `<br>` start tag is dropped | WebKit | `<br onx>` → `<br>` (spec: `onx=""`; `<br onx class=a>` keeps it) |

**Deep nesting.** Chromium caps the stack, not the DOM: when the stack of
open elements already holds more than 512 elements, a new node is attached
to the current node's *parent* instead of the current node (and is still
pushed). Measured with `fuzz/depth-probe.ts`:

- Fragment (`innerHTML`; stack = html root + elements): nesting stops at
  512 levels under the container. 513 nested `<div>`s → 511 levels of one
  div, then 2 siblings at level 512; 10,000 → 9,489 siblings at level 512.
  Same for `<b>`, SVG `<g>`, MathML `<mrow>`, and text.
- Document (`DOMParser`; stack = html, body, …): elements reach depth 513
  counting `html` as 1 (511 levels under `body`).
- Not a DOM depth limit: table structures escape it, because rows and
  cells are inserted relative to elements popped back to. 10,000 levels of
  `<table><tr><td>` give DOM depth 2,884 (fragment); 1,000 give 634–635.
- Below the cap Chromium's tree is identical to ours for every construct.

So output nested at most 512 − (stack depth at the insertion point in the
target page) levels parses the same in Chromium as per spec; a default
`maxDepth` of 256 leaves 256 levels for the embedding page.


## Phases

1. **Tokenizer** to 100% of the html5lib tokenizer suite, with a tokenizer-only
   benchmark. ✅ *done*: 7,049/7,049 html5lib runs, parse5 differential
   green; `ours: tokenize` runs at about 2× htmlparser2's (non-spec) tokenizer
   on every corpus case (≈90–100 MB/s on rich text, Node 22).
   Future work, not done:
   - Per-token overhead (~40–50 ns) dominates tag-heavy input: tag-name
     hashing plus verification is ~30% of the messy case. Ideas: verify short
     names by exact packed keys, a trie walk instead of hash and verify.
   - Attribute names → integer IDs (for sanitizer allow lists), computed
     while scanning like tag IDs.
   - Decoded attribute values cost ~2 ns/unit to copy into `buf`
     (`Uint16Array` stores are slow in V8); JS string slices + concat were
     ~10× cheaper per unit in a micro-benchmark, at the cost of allocation.
   - Optional parse-error reporting (codes and positions) for html5lib
     `errors` coverage.
   - The bench harness caps iterations at 2,000, so tiny inputs (plain text)
     are measured mostly before full JIT optimization.
2. **Tree builder** on the arena, driving the WPT ratchet to zero (except
   spec-pending cases, if any), plus differential tests green.
   ✅ *done*: 3,898/3,904 WPT tree-construction runs; the 6 left
   (`scripted_*.dat`, script-on) execute JavaScript during parsing. parse5
   differential green over 1.2M generated inputs; browser oracle: only
   known Chromium deviations (above). Rich text 5.1 KB: 107–144 µs vs
   parse5's 278–300 µs (harness-dependent); 509 KB: 11.5–12.3 ms vs
   108–129 ms (parse5 is GC-bound). Allocation per call within noise of
   0 B (parse5: ~350 KB on rich text). Retained after a 50 MB input: 0 B.
   Future work, not done:
   - Tokenizer tag scanning is 14% (rich text) to 25% (messy) of parse
     time; see phase 1's per-token ideas.
   - `alloc` writes 13 typed arrays per node; packing kind/ns/tag/flags
     into one Int32 would cut stores and bounds checks.
   - Scope checks and other stack walks still cost O(depth) per token on
     hostile input (per-TagId counts only make "not present" O(1)); the
     indexed stack and the other structures of section 8 bound them.
   - Growth by doubling peaks at ~9× the input in heap on a 50 MB input;
     sizing the arena from the input length up front would cut copies.
   - `selectedcontent` microtask updates (an option moved by the adoption
     agency) and declarative shadow roots, if a caller needs them.
3. **Serializer** + public `parseFragment` / round-trip property tests.
   ✅ *done*: serializer (spec and sanitize modes, section 4), round-trip
   guarantee and its properties (phase 4 step 4); `parseFragment` was public
   in the experimental `pure-sanity/parser` subpath, since removed (internal
   now, section 7).
4. ✅ *done*: parser sanitizer hooks, config conversion/validation and
   compiled tables, sanitize-mode serialization, the round-trip guarantee,
   and the public API (step 5, now the `Sanitizer` class with `sanitize` /
   `sanitizeUnsafe` and the section 7 extensions). WPT sanitizer-api
   through the public API: 994 of 1,016 runs and 134 of 142 Sanitizer
   class tests, the others in a reasoned ratchet baseline.
   Compatibility presets for DOMPurify / sanitize-html are not planned
   (superseded by section 7: the same functionality through `$` keys).
5. **Hardening and speed**: execution oracle ✅ (`pnpm fuzz:xss`, step 5),
   fast paths, profiling, CI bench gate, nightly multi-browser fuzzing.
