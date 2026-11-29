// Where browsers deviate from the spec, per oracle and engine (docs/
// TESTING.md, "Oracles"). Each entry's probe shows the browser's tree next
// to ours: `pnpm oracle:probe --browsers <engine> --context <context> '<html>'`.
import type { SanitizerConfig } from '../src/index.ts'
import type { Context } from '../test/support/contexts.ts'
import type { Deviation } from './support/harness.ts'

export interface TreeInput {
  html: string
  context: Context
}

export const TREE_DEVIATIONS: Deviation<TreeInput>[] = [
  {
    engines: ['firefox'],
    reason: 'innerHTML on a <script> sets its text without input preprocessing: CR and CRLF stay (not LF), U+0000 stays (not U+FFFD)',
    probe: { html: 'a\r\nb', context: 'script' },
    maxShare: 0.05,
    matches: ({ html, context }) => context === 'script' && /[\r\0]/.test(html),
  },
  {
    engines: ['firefox', 'webkit'],
    reason: 'no processing instructions yet: <?…> is a bogus comment, as before the spec added them',
    probe: { html: '<?pi x?>', context: 'body' },
    maxShare: 0.1,
    matches: ({ html }) => html.includes('<?'),
  },
  {
    engines: ['chromium', 'webkit'],
    reason: 'a U+0000 right after a < in text becomes U+FFFD; the data state emits it as U+0000, which "in body" ignores',
    probe: { html: 'a<\0b', context: 'body' },
    maxShare: 0.05,
    matches: ({ html }) => html.includes('<\0'),
  },
  {
    engines: ['chromium', 'firefox', 'webkit'],
    reason:
      'innerHTML on a <title> or <textarea> drops a U+0000 (Chromium, WebKit) or keeps it (Firefox), where the RCDATA state turns it into U+FFFD (a <textarea> inside the fragment gets the U+FFFD)',
    probe: { html: 'a\0b', context: 'title' },
    maxShare: 0.05,
    matches: ({ html, context }) => (context === 'title' || context === 'textarea') && html.includes('\0'),
  },
  {
    engines: ['chromium', 'webkit'],
    reason: '<search> is not a special element (the adoption agency and implied end tags treat it as ordinary)',
    probe: { html: '<b><search></b>x', context: 'body' },
    maxShare: 0.05,
    matches: ({ html }) => /<search/i.test(html),
  },
  {
    engines: ['chromium'],
    reason: 'reconstructing the active formatting elements skips one with an is attribute',
    probe: { html: '<div><b is></div><svg>', context: 'body' },
    maxShare: 0.05,
    matches: ({ html }) => /<(a|b|big|code|em|font|i|nobr|s|small|strike|strong|tt|u)\b(?:[^>"']|"[^"]*"|'[^']*')*\sis\b/i.test(html),
  },
  {
    engines: ['chromium'],
    reason: 'in a select context, an <input> start tag is inserted; the spec ignores it there (fragment case)',
    probe: { html: 'a<input>b', context: 'select' },
    maxShare: 0.05,
    matches: ({ html, context }) => context === 'select' && /<input/i.test(html),
  },
  {
    engines: ['chromium', 'webkit'],
    reason: 'innerHTML on a <template> parses with scripting off (<noscript> content is markup); the context element is in a scripted document',
    probe: { html: '<noscript><b>x</b></noscript>', context: 'template' },
    maxShare: 0.05,
    matches: ({ html, context }) => context === 'template' && /<noscript/i.test(html),
  },
  {
    engines: ['chromium', 'firefox', 'webkit'],
    reason:
      'innerHTML on an <html> ("before head"): a U+0000 is ignored there and leaves the mode as it is; the spec treats it as "anything else", which inserts <head> and <body> first (so a later space is body text, not ignored, and a later <?pi?> is in the body)',
    probe: { html: '\0 ', context: 'html' },
    maxShare: 0.05,
    matches: ({ html, context }) => context === 'html' && html.includes('\0'),
  },
  {
    engines: ['chromium', 'webkit'],
    reason:
      'a U+FFFD character token in "in body" (literal, or from a reference like &#0;) leaves frameset-ok as it is; the spec sets it to "not ok", so a later <frameset> is ignored',
    probe: { html: '&#0;<frameset>', context: 'html' },
    maxShare: 0.05,
    matches: ({ html, context }) => context === 'html' && /<frameset/i.test(html) && (html.includes('\uFFFD') || html.includes('&#')),
  },
  {
    engines: ['webkit'],
    reason: "docs/FINDINGS.md: a valueless attribute named on… that ends a void element's start tag (<br onx>, <input onfoo>) is dropped",
    probe: { html: '<input onfoo>', context: 'body' },
    maxShare: 0.05,
    matches: ({ html }) => /\son[^\s=>/]*\s*\/?>/i.test(html),
  },
  {
    engines: ['chromium', 'webkit'],
    reason:
      'docs/FINDINGS.md: "in template" sends only link, meta, script, style and template to "in head"; base, basefont, bgsound, noframes and title become "any other start tag" (so a later <th> is dropped)',
    probe: { html: '<base><th>', context: 'template' },
    maxShare: 0.05,
    matches: ({ html, context }) => (context === 'template' || /<template/i.test(html)) && /<(base|basefont|bgsound|noframes|title)\b/i.test(html),
  },
  {
    engines: ['firefox', 'webkit'],
    reason: 'docs/FINDINGS.md: no customizable <select> (the old "in select" mode), so an <option> after a <selectedcontent> goes inside it',
    probe: { html: '<select><selectedcontent><option>', context: 'body' },
    maxShare: 0.05,
    matches: ({ html }) => /<select/i.test(html) && /<selectedcontent/i.test(html),
  },
  {
    engines: ['firefox'],
    reason:
      'in foreign content, a </p> or </br> whose current node is an HTML or MathML text integration point (<svg desc>, <math mi>) pops out of the <svg> or <math>; the current node is already one, so nothing is popped',
    probe: { html: '<svg><desc></p>', context: 'body' },
    maxShare: 0.05,
    matches: ({ html }) => /<(svg|math)\b/i.test(html) && /<\/(p|br)\b/i.test(html),
  },
  {
    engines: ['firefox'],
    reason: 'docs/FINDINGS.md: <form> in the table modes is ignored whenever a template is open (the older rule); the spec inserts it',
    probe: { html: '<template><tr><form>', context: 'body' },
    maxShare: 0.05,
    matches: ({ html }) => /<template/i.test(html) && /<form/i.test(html),
  },
  {
    engines: ['firefox'],
    reason:
      'innerHTML on a table, table section or row: once the stack is back to the root, text there is inserted as in a table (no formatting reconstruction); the root is not a table element, so the spec reconstructs the open formatting elements around it',
    probe: { html: '<b><th></tr> ', context: 'tbody' },
    maxShare: 0.05,
    matches: ({ html, context }) =>
      ['table', 'tbody', 'thead', 'tfoot', 'tr'].includes(context) && /<(a|b|big|code|em|font|i|nobr|s|small|strike|strong|tt|u)\b/i.test(html),
  },
  {
    engines: ['chromium'],
    reason:
      'innerHTML on a <colgroup>: text after a table-section or row start tag in a <template> is dropped, where foster parenting puts it in the template (Chromium 153; 158 agrees)',
    probe: { html: '<template><tbody>x', context: 'colgroup' },
    maxShare: 0.05,
    matches: ({ html, context }) => context === 'colgroup' && /<template/i.test(html) && /<(tbody|thead|tfoot|tr)\b/i.test(html),
  },
]

/** Over a filtered `style` value (our output). */
export const CSS_DEVIATIONS: Deviation<string>[] = [
  {
    engines: ['webkit'],
    reason: 'a custom property whose value has a {}-block containing ! is invalid (CSS Syntax allows any tokens in a block)',
    probe: '--x: {!important;};',
    maxShare: 0.05,
    matches: (out) => /\{(?:[^}\\]|\\[^])*!/.test(out.replace(/^[^:]*:/, '')),
  },
  {
    engines: ['webkit'],
    reason:
      'an escaped e after a number (1\\65 3) starts an exponent; the tokenizer checks the raw code points, so it starts a unit (a dimension 1 with unit e3)',
    probe: '--x: 1\\65 3;',
    maxShare: 0.05,
    matches: (out) => /\d\\0*[46]5/i.test(out),
  },
  {
    engines: ['webkit'],
    reason:
      'a dimension whose unit has an escape (1e3px\\;) is re-serialized from its numeric value, so a number written other than canonically (1e3, 1.0, .1, +1, 01) changes: 1000px\\;',
    probe: '--x: 1e3px\\;;',
    maxShare: 0.05,
    matches: (out) => /(?:\d[.eE]|\+\d|(?<![\w.])[0.]\d)[\w.+-]*\\/.test(out.replace(/^[^:]*:/, '')),
  },
  {
    engines: ['webkit'],
    reason: 'an ident -- written escaped (-\\-) is re-serialized as --, so --> after it becomes a CDC token',
    probe: '--x: -\\->;',
    maxShare: 0.05,
    matches: (out) => /-\\-/.test(out.replace(/^[^:]*:/, '')),
  },
  {
    engines: ['webkit'],
    reason: 'whitespace right after url( before a string (url( "a")) is dropped from the function\'s arguments',
    probe: '--x: url( "a");',
    maxShare: 0.05,
    matches: (out) => /url\(\s/i.test(out),
  },
  {
    engines: ['webkit'],
    reason:
      'an escaped U+00A0 or U+00D7 (\\a0, \\d7) in an ident is re-serialized unescaped: U+00A0 as a space, which splits the ident, and U+00D7 raw, which is not an ident code point (a delim)',
    probe: '--x: a\\a0 b;',
    maxShare: 0.05,
    matches: (out) => /\\0*(a0|d7)(?![0-9a-f])/i.test(out),
  },
  {
    engines: ['chromium'],
    reason: 'a /* in an unquoted url() of a custom property starts a comment, which cuts the URL short',
    probe: '--x: url(a/*b);',
    maxShare: 0.05,
    matches: (out) => /url\([^)"'\s]*\/\*/i.test(out),
  },
  {
    engines: ['chromium', 'webkit'],
    reason: 'a custom function call (--f(…)) with a ; in its arguments makes the declaration invalid, a grammar check beyond CSS Syntax',
    probe: '--x: --f(1;2);',
    maxShare: 0.05,
    matches: (out) => /--[^\s(:;]*\([^;]*;/.test(out.replace(/^[^:]*:/, '')),
  },
]

export interface ApiInput {
  html: string
  config: SanitizerConfig | undefined
  /** Which comparison: setHTML's tree, or the package given a native Sanitizer. */
  check?: 'tree' | 'native'
}

/** Where setHTML and sanitize may differ: SPEC's deviations, and the browser's own. */
export const SANITIZER_API_DEVIATIONS: Deviation<ApiInput>[] = [
  {
    engines: ['chromium', 'firefox', 'webkit'],
    reason:
      'SPEC "Deviations" §2: sanitize removes every on* attribute but one (the on* rule); setHTML removes the handlers it knows, so it keeps an unknown onfoo',
    probe: { html: '<b onfoo>x', config: {}, check: 'tree' },
    spec: true,
    maxShare: 0.2,
    // An on* name other than one and the handlers every engine knows (onerror, onload, onclick).
    matches: ({ html, check }) => check === 'tree' && /\s(?!one\b|onerror\b|onload\b|onclick\b)on[a-z]/i.test(html),
  },
  {
    engines: ['firefox'],
    reason: 'setHTML does not foster-parent: text or elements misplaced in a <table> end up after it, not before (innerHTML gets it right)',
    probe: { html: '<table>a', config: undefined, check: 'tree' },
    maxShare: 0.1,
    matches: ({ html, check }) => check === 'tree' && /<table/i.test(html),
  },
  {
    engines: ['chromium', 'firefox', 'webkit'],
    reason: 'SPEC "Deviations" §1: a <template> for attribute is never emitted; setHTML keeps it',
    probe: { html: '<template for>', config: {}, check: 'tree' },
    spec: true,
    maxShare: 0.05,
    matches: ({ html, check }) => check === 'tree' && /<template[^>]*\sfor/i.test(html),
  },
  {
    engines: ['chromium'],
    reason: 'replacing a <template> with its children inserts its contents; the sanitize core inserts its children, which are none',
    probe: { html: '<template>x</template>', config: { replaceWithChildrenElements: ['template'] }, check: 'tree' },
    maxShare: 0.05,
    matches: ({ html, config, check }) =>
      check === 'tree' &&
      /<template/i.test(html) &&
      (config?.replaceWithChildrenElements ?? []).some((e) => (typeof e === 'string' ? e : e.name) === 'template'),
  },
  {
    engines: ['chromium', 'firefox', 'webkit'],
    reason: 'SPEC "Deviations" §2: processing instructions are never output (the processingInstructions keys have no effect); setHTML keeps them',
    probe: { html: '<?pi x?>', config: {}, check: 'tree' },
    spec: true,
    maxShare: 0.1,
    matches: ({ html, check }) => check === 'tree' && html.includes('<?'),
  },
  {
    engines: ['chromium', 'firefox', 'webkit'],
    reason: 'SPEC "Deviations" §2 parses with scripting on (noscript content is raw text, kept only without <, & or CR); setHTML parses with scripting off',
    probe: { html: '<noscript>&#x0;', config: {}, check: 'tree' },
    spec: true,
    maxShare: 0.05,
    matches: ({ html, check }) => check === 'tree' && /<noscript/i.test(html),
  },
  {
    engines: ['chromium', 'firefox', 'webkit'],
    reason: 'SPEC "Deviations" §1 (serializer rules): raw text containing </ or <!-- is dropped, since it is written verbatim; the DOM keeps it',
    probe: { html: '<noembed></svg>', config: {}, check: 'tree' },
    spec: true,
    maxShare: 0.1,
    // A </ or <!-- after the raw-text start tag (plaintext's text runs to the end).
    matches: ({ html, check }) => check === 'tree' && /<(?:(?:style|xmp|iframe|noembed|noframes)\b[^]*?(?:<\/|<!--)|plaintext\b[^]*(?:<\/|<!--))/i.test(html),
  },
  {
    engines: ['chromium', 'firefox', 'webkit'],
    reason: 'SPEC "Deviations" §2: <selectedcontent> is written empty (the parser refills it); setHTML keeps its children',
    probe: { html: '<selectedcontent>a', config: {}, check: 'tree' },
    spec: true,
    maxShare: 0.05,
    matches: ({ html, check }) => check === 'tree' && /<selectedcontent/i.test(html),
  },
]
