// pure-sanity: the internal parser interface.
//
// NORMATIVE, like ./public.ts, but internal: it is not part of the package
// (no build entry, no export). It is the one seam the contract tests reach
// past the public API, so the parsers can be checked against their full
// conformance suites, which the public API can't feed (it parses only
// fragments, in 17 contexts, with scripting on, and never runs the
// tokenizer or the CSS parser on their own). docs/TESTING.md, "The parser
// interface", says why these functions and no others.
//
// Each function is a spec algorithm the product itself runs, and returns a
// format the suite that tests it defines, so this file fixes what the
// parsers compute and nothing about how they are built: there is no seam
// for filtering, serializing or the round-trip check, which are tested
// through the public API. A rewrite keeps this file unchanged; change it
// only on purpose, together with docs/TESTING.md.
//
// Every return value is plain JSON data: equal (by `Object.is` on every
// leaf) to `JSON.parse(JSON.stringify(value))`. So no `-0`, no `undefined`
// and no objects with a null or custom prototype.
//
// Declarations only: this module has no runtime code. The implementation
// provides the values in src/parser.ts, and src/parser.test-d.ts checks at
// compile time that they match these declarations exactly, as
// src/index.test-d.ts does for ./public.ts. The parsers here are the spec's
// algorithms alone: no config, no filtering, no depth limit and no node
// budget. Options are required on purpose: a test always says which mode
// it runs.

// ---- HTML ----

/**
 * A token in the html5lib tokenizer-test format (html5lib-tests
 * `tokenizer/README.md`, at the revision pinned in test/suites.json), with
 * adjacent `Character` tokens coalesced. `DOCTYPE`'s last entry is true when
 * the force-quirks flag is off. `StartTag` has the fourth entry `true` only
 * when the self-closing flag is set. `ProcessingInstruction` is
 * `[target, data]`, as the suite's test data writes it (its README says
 * `[data]`; the data is what the tests check).
 */
export type HtmlToken =
  | readonly ['DOCTYPE', name: string | null, publicId: string | null, systemId: string | null, correctness: boolean]
  | readonly ['StartTag', name: string, attributes: Readonly<Record<string, string>>]
  | readonly ['StartTag', name: string, attributes: Readonly<Record<string, string>>, selfClosing: true]
  | readonly ['EndTag', name: string]
  | readonly ['Comment', data: string]
  | readonly ['ProcessingInstruction', target: string, data: string]
  | readonly ['Character', data: string]

/** The tokenizer states a tokenizer test can start in (its `initialStates`). */
export type HtmlTokenizerState =
  | 'Data state'
  | 'PLAINTEXT state'
  | 'RCDATA state'
  | 'RAWTEXT state'
  | 'Script data state'
  | 'CDATA section state'

/**
 * Runs the HTML tokenizer alone (no tree construction) over `input`, after
 * the spec's input stream preprocessing, to end of file, and returns its
 * tokens. It starts in `initialState`, and the state changes only as the
 * tokenizer's own rules change it (no tree construction switches it after a
 * start tag). The adjusted current node is taken to be an element in the
 * HTML namespace, so `<![CDATA[` is a bogus comment. `lastStartTag` is the
 * name of the last start tag emitted, for "appropriate end tag token";
 * absent means none was. Parse errors are not reported.
 */
export declare function tokenizeHtml(
  input: string,
  options: { initialState: HtmlTokenizerState; lastStartTag?: string | undefined },
): HtmlToken[]

/**
 * A fragment parsing context in the `.dat` format's notation: an element's
 * local name, prefixed with `svg ` or `math ` for those namespaces (`td`,
 * `svg path`, `math mi`). Any other string is outside this interface.
 */
export type HtmlContext = string

/**
 * Parses `html` as a whole document with the spec's HTML parser and returns
 * it in the html5lib tree-construction dump format: exactly the lines of a
 * `.dat` test's `#document` section, `| ` prefixes included, joined by
 * `\n`, with no trailing newline. There is no browsing context: no script
 * runs, `scripting` only sets the scripting flag, and declarative shadow
 * roots are not allowed. The document's mode follows from its doctype, as
 * the spec says; it is not an iframe `srcdoc` document.
 */
export declare function parseHtmlDocument(html: string, options: { scripting: boolean }): string

/**
 * Runs the spec's HTML fragment parsing algorithm on `html` with a context
 * element named by `context`, with no attributes, in a no-quirks document,
 * with declarative shadow roots not allowed, and returns the fragment's
 * children in the same dump format as {@link parseHtmlDocument} (`""` when
 * there are none).
 */
export declare function parseHtmlFragment(html: string, context: HtmlContext, options: { scripting: boolean }): string

// ---- CSS ----

/**
 * A value in the css-parsing-tests JSON format (SimonSapin/css-parsing-tests
 * `README.rst`, at the revision pinned in test/suites.json), exactly as the
 * suite writes it, its `["error", …]` entries included: `bad-string`,
 * `bad-url` and unmatched closing brackets are component values; `eof-in-*`
 * notes say a construct was closed by the end of input; `invalid`, `empty`
 * and `extra-input` are what the suite writes for a construct dropped or a
 * parse that fails.
 */
export type CssJson = string | number | boolean | null | readonly CssJson[]

/** CSS Syntax 3 "parse a list of component values", as `component_value_list.json` expects. */
export declare function parseCssComponentValueList(input: string): CssJson[]

/** CSS Syntax 3 "parse a component value", as `one_component_value.json` expects. */
export declare function parseCssComponentValue(input: string): CssJson

/**
 * CSS Syntax 3 "parse a list of declarations" (the algorithm a `style`
 * attribute's value goes through), at the revision docs/SPEC.md pins, as
 * `declaration_list.json` expects: declarations and at-rules both. That the
 * `style` filter then drops at-rules (docs/SPEC.md, "Deviations" §4) is not
 * part of parsing.
 */
export declare function parseCssDeclarationList(input: string): CssJson[]

/** CSS Syntax 3 "parse a declaration", as `one_declaration.json` expects. */
export declare function parseCssDeclaration(input: string): CssJson
