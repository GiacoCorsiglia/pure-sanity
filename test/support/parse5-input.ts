// Generated inputs on which parse5 8.0.1 is a valid oracle for our tree
// builder: inputs that touch its known gaps are filtered out. Shared by the
// tree and serializer differential tests.

import { loadSuite } from './dat.ts'
import { seededHtmlArbitrary } from './html-arbitrary.ts'

// Areas where parse5 8.0.1 is known to lag the current spec (see
// test/baseline/parse5.tree-construction.json). Inputs touching them are
// left to the browser oracle.
export const PARSE5_BLIND_SPOTS = /<\?|<(?:select|option|optgroup|selectedcontent|menuitem|search)\b|CDATA/i

// parse5 bugs outside the WPT suite, where Chromium agrees with the spec
// (checked with `pnpm fuzz:browser --probe`):
// - "any other end tag" in body matches elements by tag ID, ignoring the
//   namespace, so `<math><mi><span></mi>` closes the MathML mi; the spec only
//   matches HTML elements, and the special mi stops the search.
// - A <form> start tag in table modes inside a template is ignored by parse5;
//   the current spec inserts it (form pointer untouched).
// - "Has an element in table scope" doesn't stop at <template>.
// - </tbody>, </tfoot>, </thead> in "in row" act if either the tag or a tr is
//   in table scope; the spec requires both.
// - Consecutive U+0000 characters in foreign content become a single U+FFFD.
// - "Reset the insertion mode appropriately" takes an SVG/MathML <template>
//   for an HTML one.
// - A U+000D from a character reference (&#xD;) counts as non-whitespace in
//   "in table text" (CR is ASCII whitespace).
export const PARSE5_BUGS = [
  (s: string) => /<(?:svg|math)\b/i.test(s) && /<template\b/i.test(s),
  (s: string) => /&#(?:x0*d|0*13)(?![0-9a-f])/i.test(s),
  (s: string) => /<(?:svg|math)\b/i.test(s) && /\u0000\u0000/.test(s),
  (s: string) => /<(?:svg|math)\b/i.test(s) && /<\/(?:mi|mo|mn|ms|mtext|annotation-xml|foreignobject|desc|title)\b/i.test(s),
  (s: string) => /<template\b/i.test(s) && /<\/?(?:form|t[rdh]|tbody|thead|tfoot|table|caption|col|colgroup)\b/i.test(s),
  (s: string) => /<\/t(?:body|head|foot)\b/i.test(s),
]

const seeds = loadSuite('tree-construction')
  .filter((c) => c.fields['document-fragment'] === undefined)
  .map((c) => c.fields.data ?? '')

/** Seeded generated HTML, minus inputs that hit parse5's blind spots and bugs. */
export const parse5ComparableInput = seededHtmlArbitrary(seeds).filter((s) => !PARSE5_BLIND_SPOTS.test(s) && !PARSE5_BUGS.some((bug) => bug(s)))
