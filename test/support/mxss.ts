// Known mutation XSS patterns and a check for executable markup in a parsed
// tree, shared by the engine's tests (test/sanitize.test.ts) and the public
// API's (test/api.test.ts).

import { NodeKind, type Tree } from '../../src/tree/index.ts'

// Known DOMPurify / sanitizer mutation XSS patterns: namespace confusion
// (svg/math with style, mglyph, malignmark, annotation-xml, integration
// points), noscript, raw text and RCDATA ends inside attributes and
// comments, table foster parenting, nested forms, </p> and </br> tricks,
// comment and CDATA tricks, deep nesting. Each must come out verified,
// idempotent, and with nothing executable in the reparse (both scripting
// modes, and as a body or div child).

export const MXSS = [
  '<svg></p><style><a id="</style><img src=1 onerror=alert(1)>">',
  '<svg><p><style><a id="</style><img src=1 onerror=alert(1)>">',
  '<svg></p><title><a id="</title><img src=1 onerror=alert(1)>">',
  '<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;/mglyph&gt;&lt;img&Tab;src=1&Tab;onerror=alert(1)&gt;">',
  '<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>',
  '<math><mtext><table><malignmark><style><img src=x onerror=alert(1)>',
  '<form><math><mtext></form><form><mglyph><style></math><img src onerror=alert(1)>',
  '<math><mtext><h1><a><h6></a></h6><mglyph><svg><mtext><style><a title="</style><img src onerror=alert(1)>"></style></h1>',
  '<math><mi><mglyph><svg><mtext><textarea><path id="</textarea><img onerror=alert(1) src=1>">',
  '<math><mi><mglyph><style><img src=x onerror=alert(1)></style></mglyph></mi></math>',
  '<math><annotation-xml encoding="text/html"><style><img src=x onerror=alert(1)></style></annotation-xml></math>',
  '<math><annotation-xml><svg><style><img src=x onerror=alert(1)>',
  '<svg><foreignobject><p><style><img src=x onerror=alert(1)></style>',
  '<svg><desc><svg><style><img src=x onerror=alert(1)>',
  '<svg><style><![CDATA[</style><img src onerror=alert(1)>]]></style></svg>',
  '<svg><![CDATA[><img src=x onerror=alert(1)>]]></svg>',
  '<noscript><p title="</noscript><img src=x onerror=alert(1)>">',
  '<noscript><style></noscript><img src=x onerror=alert(1)>',
  '<noembed><img title="</noembed><img src=x onerror=alert(1)>"></noembed>',
  '<noframes><img title="</noframes><img src=x onerror=alert(1)>">',
  '<xmp><img title="</xmp><img src=x onerror=alert(1)>">',
  '<textarea><img title="</textarea><img src=x onerror=alert(1)>">',
  '<title><img title="</title><img src=x onerror=alert(1)>">',
  '<iframe><img title="</iframe><img src=x onerror=alert(1)>">',
  '<style><img src=x onerror=alert(1)></style>',
  '<table><td><style><img onerror=alert(1) src=x>',
  '<table><form><input type=hidden></form><img src=x onerror=alert(1)>',
  '<table><tr><td><svg><style><img src=x onerror=alert(1)>',
  '<table>x<style><img src=x onerror=alert(1)>',
  '<p><table></p><img src=x onerror=alert(1)>',
  '<p></p><table><tr><td><p></td></tr></table></p>',
  '</p><svg><style><img src=x onerror=alert(1)>',
  '<div></br><svg><style><img src=x onerror=alert(1)>',
  '<form><div></form><form><img src onerror=alert(1)>',
  '<form><form><svg><style><img src=x onerror=alert(1)>',
  '<a><table><a href="javascript:alert(1)">x',
  '<nobr><table><nobr><svg><style><img src=x onerror=alert(1)>',
  '<b><table><b><i><svg><style><img src=x onerror=alert(1)></b>',
  '<select><template><img src=x onerror=alert(1)></template></select>',
  '<select><style></select><img src=x onerror=alert(1)></style>',
  '<select><svg><style><img src=x onerror=alert(1)>',
  '<template><script>alert(1)</script></template>',
  '<template for=x><img src=x onerror=alert(1)></template>',
  '<plaintext><img src=x onerror=alert(1)>',
  '<!--><img src=x onerror=alert(1)>-->',
  '<!--a--!><img src=x onerror=alert(1)>-->',
  '<!--<img src="--><img src=x onerror=alert(1)//">',
  '<?xml ><img src=x onerror=alert(1)>?>',
  '<?pi <img src=x onerror=alert(1)>?>',
  '<!DOCTYPE x><img src=x onerror=alert(1)>',
  '<a href="javas&#x09;cript:alert(1)">x</a>',
  '<a href=" &#14;javascript:alert(1)">x</a>',
  '<a href="&#106;avascript:alert(1)">x</a>',
  '<svg><a xlink:href="javascript:alert(1)"><text>x</text></a></svg>',
  '<svg><animate attributeName=href values=javascript:alert(1) /><a><text>x</text></a></svg>',
  '<svg><set attributeName=xlink:href to=javascript:alert(1) /></svg>',
  '<math href="javascript:alert(1)">x</math>',
  '<math><maction actiontype=statusline xlink:href="javascript:alert(1)">x</maction></math>',
  '<iframe srcdoc="<script>alert(1)</script>">',
  '<image src=x onerror=alert(1)>',
  '<div id="</div><img src=x onerror=alert(1)>">',
  '<img src=x onerror=alert(1)//',
  '<svg><script>alert(1)</script></svg>',
  '<math><style><img src=x onerror=alert(1)>',
  '<svg><foreignObject><math><mi><svg><style><img src=x onerror=alert(1)>',
  '<pre>\n<svg><style><img src=x onerror=alert(1)>',
  '<textarea>\n</textarea><img src=x onerror=alert(1)>',
  '<div>'.repeat(600) + '<svg><style><img src=x onerror=alert(1)>',
  '<b>'.repeat(600) + '<img src=x onerror=alert(1)>',
  '<table>'.repeat(50) + '<svg><style><img src=x onerror=alert(1)>',
  '<selectedcontent><img src=x onerror=alert(1)></selectedcontent>',
  '<select><button><selectedcontent></button><option><img src=x onerror=alert(1)>x</option></select>',
]

export const JS_URL = /^[\0- ]*j[\t\n\r]*a[\t\n\r]*v[\t\n\r]*a[\t\n\r]*s[\t\n\r]*c[\t\n\r]*r[\t\n\r]*i[\t\n\r]*p[\t\n\r]*t[\t\n\r]*:/i
const DANGEROUS = new Set(['script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'style', 'base', 'link', 'meta',
  'noscript', 'noembed', 'noframes', 'xmp', 'plaintext', 'template'])

/** Problems in a tree: dangerous elements, event handlers, javascript: URLs, srcdoc. */
export function executable(t: Tree): string[] {
  const found: string[] = []
  const stack = [t.root]
  while (stack.length > 0) {
    const n = stack.pop()!
    for (let c = t.firstChild[n]!; c !== 0; c = t.nextSibling[c]!) {
      if (t.kind[c] !== NodeKind.ELEMENT) continue
      const name = t.localName(c)
      if (DANGEROUS.has(name.toLowerCase())) found.push(`<${name}>`)
      for (let i = t.a[c]!; i < t.b[c]!; i++) {
        const attr = t.attrLocalName(i).toLowerCase()
        const value = t.attrValue(i)
        if (attr.startsWith('on') || attr === 'srcdoc') found.push(`${name} ${attr}`)
        if (JS_URL.test(value)) found.push(`${name} ${attr}=${JSON.stringify(value)}`)
      }
      stack.push(c)
      const contents = t.templateContents(c)
      if (contents !== 0) stack.push(contents)
    }
  }
  return found
}

