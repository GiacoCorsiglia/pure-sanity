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
    engines: ['firefox', 'webkit'],
    reason: 'no processing instructions yet: <?…> is a bogus comment, as before the spec added them',
    probe: { html: '<?pi x?>', context: 'body' },
    maxShare: 0.1,
    matches: ({ html }) => html.includes('<?'),
  },
  {
    engines: ['chromium'],
    reason: 'a U+0000 right after a < in text becomes U+FFFD; the data state emits it as U+0000, which "in body" ignores',
    probe: { html: 'a<\0b', context: 'body' },
    maxShare: 0.05,
    matches: ({ html }) => html.includes('<\0'),
  },
  {
    engines: ['chromium'],
    reason: 'innerHTML on a <title> or <textarea> drops a U+0000 the RCDATA state should turn into U+FFFD (a <textarea> inside the fragment keeps the U+FFFD)',
    probe: { html: 'a\0b', context: 'title' },
    maxShare: 0.05,
    matches: ({ html, context }) => (context === 'title' || context === 'textarea') && html.includes('\0'),
  },
  {
    engines: ['chromium'],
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
    matches: ({ html }) => /<(a|b|big|code|em|font|i|nobr|s|small|strike|strong|tt|u)\b[^>]*\sis\b/i.test(html),
  },
  {
    engines: ['chromium'],
    reason: 'in a select context, an <input> start tag is inserted; the spec ignores it there (fragment case)',
    probe: { html: 'a<input>b', context: 'select' },
    maxShare: 0.05,
    matches: ({ html, context }) => context === 'select' && /<input/i.test(html),
  },
  {
    engines: ['chromium'],
    reason: 'innerHTML on a <template> parses with scripting off (<noscript> content is markup); the context element is in a scripted document',
    probe: { html: '<noscript><b>x</b></noscript>', context: 'template' },
    maxShare: 0.05,
    matches: ({ html, context }) => context === 'template' && /<noscript/i.test(html),
  },
]

/** Over a filtered `style` value (our output). */
export const CSS_DEVIATIONS: Deviation<string>[] = [
  {
    engines: ['chromium'],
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
    reason: 'SPEC "Deviations" §2: processing instructions are never output (the processingInstructions keys have no effect); setHTML keeps them',
    probe: { html: '<?pi x?>', config: {}, check: 'tree' },
    spec: true,
    maxShare: 0.1,
    matches: ({ html, check }) => check === 'tree' && html.includes('<?'),
  },
  {
    engines: ['chromium'],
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
    matches: ({ html, check }) => check === 'tree' && /<(style|xmp|iframe|noembed|noframes|plaintext)/i.test(html) && /<\/|<!--/.test(html),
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
