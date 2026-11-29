// Where parse5 lags the spec SPEC pins (docs/TESTING.md, "Differential").
// Generated inputs a gap matches are left out of the comparison. Each gap
// names the change, a tree-construction case parse5 fails because of it
// (test/baselines/parse5-tree-construction.json, category "parse5 gap"),
// and the browser behavior that confirms the spec. test/differential/
// parse5.test.ts fails a gap that filters nothing, or more than its share,
// so a broad predicate can't hide a whole feature.
import type { Context } from '../support/contexts.ts'

export interface Gap {
  reason: string
  /** A suite case parse5 fails for this reason, or a minimal input where the suite has none. */
  example: string
  /** What browsers do, per the spec. */
  browsers: string
  /** The most of the generated inputs this gap may filter. */
  maxShare: number
  matches(html: string, where: { context: Context | null; tokenizer: boolean }): boolean
}

export const GAPS: Gap[] = [
  {
    reason: 'no processing instructions: parse5 reads <? as a bogus comment',
    example: 'processing-instructions.dat#0',
    browsers: 'Chromium 141 and the spec parse <?target data> as a ProcessingInstruction node',
    maxShare: 0.12,
    matches: (h) => h.includes('<?'),
  },
  {
    reason: 'select parsing from before customizable <select>',
    example: 'tests1.dat#29',
    browsers: 'Chromium 135+ keeps markup inside <select> (customizable select); the spec dropped the "in select" insertion modes',
    maxShare: 0.32,
    matches: (h, w) => !w.tokenizer && (w.context === 'select' || /<\/?(select|option|optgroup|keygen|menuitem|selectedcontent|hr)\b/i.test(h)),
  },
  {
    reason: '<search> is not a special element in parse5',
    example: 'search-element.dat#3',
    browsers: 'the spec lists search among the special elements, so </p> and implied end tags treat it as a block',
    maxShare: 0.03,
    matches: (h, w) => !w.tokenizer && /search/i.test(h),
  },
  {
    reason: '<![CDATA[ in a foreign HTML integration point is read as a bogus comment',
    example: 'html5test-com.dat#13',
    browsers: "the spec checks the adjusted current node's namespace: in <svg><title> it is SVG, so a CDATA section starts",
    maxShare: 0.03,
    matches: (h, w) => !w.tokenizer && h.includes('<![CDATA['),
  },
  {
    reason: 'the template insertion mode and the form element pointer',
    example: 'template.dat#119',
    browsers: 'per the spec, a <form> inside <template> does not set the form element pointer, and <frameset> after a template is ignored',
    maxShare: 0.02,
    matches: (h, w) => !w.tokenizer && (/<template/i.test(h) || w.context === 'template') && /<\/?(form|frameset|table)/i.test(h),
  },
  {
    reason: 'a character reference to U+000D is classed as a non-whitespace character in tree construction',
    example: 'none in the suite: "&#13;" in a colgroup context (parse5 drops it), or as a whole document (parse5 inserts it into <body>)',
    browsers:
      'the spec makes &#13; a U+000D character token, which the insertion modes treat as whitespace (ignored before <head>, inserted in a column group)',
    maxShare: 0.08,
    matches: (h, w) => !w.tokenizer && /&#(0*13|x0*d)(?![0-9a-f])/i.test(h),
  },
]
