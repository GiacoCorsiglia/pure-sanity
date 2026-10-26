// pure-sanity: the internal parser interface.
//
// NORMATIVE, like ./public.ts, but internal: it is not part of the package
// (no build entry, no export). It is the one seam the tests reach past the
// public API, so the parsers can be checked against their full conformance
// suites, which the public API can't reach (it parses only fragments, in 17
// contexts, with scripting on). docs/TESTING.md, "The parser interface",
// says how the tests use it.
//
// Every function returns a format the suites themselves define, never an
// implementation's own structures, so this file fixes what the parsers
// compute and nothing about how. A rewrite keeps it unchanged; change it
// only on purpose, together with docs/TESTING.md.
//
// Declarations only: this module has no runtime code. The implementation
// provides the values in src/parser.ts, and src/parser.test-d.ts checks at
// compile time that they match these declarations exactly, as
// src/index.test-d.ts does for ./public.ts. The parsers here are the spec's algorithms alone: no config, no
// round-trip check, no depth limit and no node budget.

// ---- HTML ----

/**
 * A token in the html5lib tokenizer-test format (html5lib-tests
 * `tokenizer/README.md`, at the revision pinned in test/suites.json), with
 * adjacent `Character` tokens coalesced. `DOCTYPE`'s last entry is true when
 * the force-quirks flag is off. `StartTag` has the fourth entry `true` only
 * when the self-closing flag is set. `ProcessingInstruction` is
 * `[target, data]`, as the suite's test data writes it.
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
 * tokens. `lastStartTag` is the name of the last start tag emitted, for
 * "appropriate end tag token"; absent means none was. Parse errors are not
 * reported.
 */
export declare function tokenizeHtml(
  input: string,
  options: { initialState: HtmlTokenizerState; lastStartTag?: string | undefined },
): HtmlToken[]

/**
 * Parses `html` as a whole document with the spec's HTML parser (no
 * browsing context: no scripts run, `scripting` only sets the scripting
 * flag) and returns the document in the html5lib tree-construction dump
 * format: exactly the lines of a `.dat` test's `#document` section, `| `
 * prefixes included, joined by `\n`, with no trailing newline.
 */
export declare function parseHtmlDocument(html: string, options: { scripting: boolean }): string

/**
 * Runs the spec's HTML fragment parsing algorithm on `html` with a context
 * element named `context` in the `.dat` format's notation (`td`, `svg path`,
 * `math mi`: an HTML element unless prefixed with `svg ` or `math `), with
 * no attributes, in a no-quirks document, and returns the fragment's
 * children in the same dump format as {@link parseHtmlDocument}.
 */
export declare function parseHtmlFragment(html: string, context: string, options: { scripting: boolean }): string

// ---- CSS ----

/**
 * A component value or declaration in the css-parsing-tests JSON format
 * (SimonSapin/css-parsing-tests `README.rst`, at the revision pinned in
 * test/suites.json), without the suite's `["error", …]` notes: a parse
 * error that drops a construct drops it, and one that doesn't (EOF in a
 * string, URL, block or function) is not noted.
 */
export type CssJson = string | number | boolean | null | readonly CssJson[] | { readonly [key: string]: CssJson }

/** CSS Syntax 3 "parse a list of component values", as the suite's `component_value_list.json`. */
export declare function parseCssComponentValueList(input: string): CssJson[]

/** CSS Syntax 3 "parse a component value", as `one_component_value.json`; `'syntax error'` where it returns failure. */
export declare function parseCssComponentValue(input: string): CssJson | 'syntax error'

/** CSS Syntax 3 "parse a list of declarations" (at-rules dropped, SPEC "Deviations" §4), as `declaration_list.json`. */
export declare function parseCssDeclarationList(input: string): CssJson[]

/** CSS Syntax 3 "parse a declaration", as `one_declaration.json`; `'syntax error'` where it returns failure. */
export declare function parseCssDeclaration(input: string): CssJson | 'syntax error'
