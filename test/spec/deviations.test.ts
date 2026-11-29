// SPEC "Deviations from the specs", §1 to §3 (§4 is css.test.ts, §5
// everything-else.test.ts).
import assert from 'node:assert/strict'
import { describe } from 'node:test'
import { Sanitizer, sanitize, sanitizeUnsafe, type SanitizeOptions } from '../../src/index.ts'
import { assertFormatting, assertStable, specTest, got } from '../support/spec.ts'

const test = specTest(import.meta.url)
const u = (html: string, options?: SanitizeOptions): string => sanitizeUnsafe(html, options)
const noJs = { sanitizer: { javascriptURLs: false } }

describe('Deviations from the specs', () => {
  test('each deviation makes the output stricter than a spec browser would, never looser', () => {
    // One example per kind: a dropped comment (§1), an on* attribute (§2), depth (§3).
    assertFormatting(u('<!--a-->b-->'), '<!--a-->b--&gt;')
    assertFormatting(sanitize('<b onboarding="x">y</b>'), '<b>y</b>')
    assert.equal(u(`${'<b>'.repeat(300)}x`).includes('x'), false)
  })
})

describe('Deviations from the specs > 1. Because the output is a string', () => {
  test('the round-trip check: ordinary input matches on the first pass', () => {
    assertFormatting(u('<p>a<b>b</p>c'), '<p>a<b>b</b></p><b>c</b>')
  })

  test('the round-trip check: a tree no string can produce is sanitized again until it converges, or gives ""', () => {
    // The config moves the rows out of their table; reparsed in body they vanish, so pass 2 sanitizes the output.
    assertFormatting(u('<table><tr><td>x</td></tr></table>', { sanitizer: { replaceWithChildrenElements: ['table'] } }), 'x')
    // Here every pass loses the same content and returns its own input: ''.
    assertFormatting(u('<table><tr><td>x</td></tr></table>', { sanitizer: { replaceWithChildrenElements: ['tbody'] } }), '')
    // In a table context the same rows are representable.
    assertFormatting(u('<tr><td>x</td></tr>', { context: 'tbody' }), '<tr><td>x</td></tr>')
  })

  test('the round-trip check compares template contents, and ignores template for and reparsed selectedcontent children', () => {
    assertFormatting(u('<template><td>x</td></template>'), '<template><td>x</td></template>')
    assertFormatting(u('<template for="a">x</template>'), '<template>x</template>')
    assertFormatting(
      u('<select><button><selectedcontent></selectedcontent></button><option selected>o</option></select>'),
      '<select><button><selectedcontent></selectedcontent></button><option selected="">o</option></select>',
    )
  })

  test('serializer: CR is written &#13; in text and attribute values', () => {
    assertStable(u('a&#13;b<p title="x&#13;y"></p>'), 'a&#13;b<p title="x&#13;y"></p>')
  })

  test('serializer: an extra LF after <pre>, <textarea> and <listing> when their text starts with LF', () => {
    for (const el of ['pre', 'textarea', 'listing']) {
      assertStable(u(`<${el}>\n\nx</${el}>`), `<${el}>\n\nx</${el}>`, el)
      assertStable(u(`<${el}>\nx</${el}>`), `<${el}>x</${el}>`, el)
    }
    // The first child dropped and the next emitted text starting with LF: it gets the extra LF too.
    assertStable(u('<pre><b>b</b>\n\nx</pre>', { sanitizer: { removeElements: ['b'] } }), '<pre>\n\n\nx</pre>')
  })

  test('serializer: text-only elements keep only their text children', () => {
    assertFormatting(u('<template><style>a</style></template>'), '<template><style>a</style></template>')
    assertFormatting(u('<textarea>&lt;b&gt;</textarea><title>a&amp;b</title>'), '<textarea>&lt;b&gt;</textarea><title>a&amp;b</title>')
  })

  test('serializer: raw text containing </ or <!-- is dropped, except directly under a raw-text context', () => {
    assertFormatting(u('<style>a</b</style><script><!--x</script><style>ok</style>'), '<style></style><script></script><style>ok</style>')
    for (const el of ['xmp', 'iframe', 'noembed', 'noframes']) assertFormatting(u(`<${el}>a</b</${el}>`), `<${el}></${el}>`, el)
    assertStable(u('a</b<!--c', { context: 'script' }), 'a</b<!--c')
  })

  test('serializer: a comment that would not tokenize back as one comment is dropped', () => {
    // Comment data with `-->` or `--!>`, or starting with `>` or `->`, can only come from a config change of the tree,
    // so build them through the tokenizer's own error paths.
    assertFormatting(u('<!-->a'), '<!---->a')
    assertFormatting(u('<!--->a'), '<!---->a')
    assertFormatting(u('<!--a--!>b'), '<!--a-->b')
  })

  test('serializer: the namespace rule', () => {
    // An HTML child of an SVG element in the tree can only come from the parser's foreign-content handling;
    // a breakout tag leaves foreign content, and font with color/face/size breaks out too.
    assertFormatting(u('<svg><p>x</p></svg>'), '<svg></svg><p>x</p>')
    assertFormatting(u('<svg><font color="red">x</font></svg>'), '<svg></svg><font color="red">x</font>')
    assertFormatting(u('<svg><font>x</font></svg>'), '<svg><font>x</font></svg>')
    assertFormatting(u('<svg><foreignObject><b>x</b></foreignObject></svg>'), '<svg><foreignObject><b>x</b></foreignObject></svg>')
    assertFormatting(u('<math><mi><mglyph></mglyph><b>x</b></mi></math>'), '<math><mi><mglyph></mglyph><b>x</b></mi></math>')
    assertFormatting(u('<math><annotation-xml><svg></svg></annotation-xml></math>'), '<math><annotation-xml><svg></svg></annotation-xml></math>')
    // A config that unwraps foreignObject would leave <b> as a child of <svg>: the element is dropped.
    assertFormatting(
      u('<svg><foreignObject><b>x</b></foreignObject></svg>', {
        sanitizer: { replaceWithChildrenElements: [{ name: 'foreignObject', namespace: 'http://www.w3.org/2000/svg' }] },
      }),
      '<svg></svg>',
    )
  })

  test('serializer: <plaintext>: its text, then the output ends', () => {
    assertStable(u('<plaintext>a</b>c'), '<plaintext>a</b>c')
    assertStable(u('<div><plaintext>a</div>b'), '<div><plaintext>a</div>b')
  })

  test('serializer: style, xmp, iframe, noembed, noframes and plaintext are dropped under a select', () => {
    assertFormatting(
      u('<select><xmp>x</xmp><style>s</style><iframe>i</iframe><noembed>n</noembed><noframes>f</noframes><script>s</script><textarea>t</textarea></select>'),
      '<select><script>s</script><textarea>t</textarea></select>',
    )
    assertFormatting(u('<select><template><style>t</style></template></select>'), '<select><template><style>t</style></template></select>')
    assertFormatting(u('<style>s</style><xmp>x</xmp>', { context: 'select' }), '')
    assertFormatting(u('<select><plaintext>x</plaintext></select>'), '<select></select>')
    // The nearest emitted select or template ancestor decides, not the parent.
    assertFormatting(u('<select><div><xmp><input autofocus onfocus=alert(1)></xmp></div></select>'), '<select><div></div></select>')
    assertFormatting(u('<select><span><style>s</style><script>x</script></span></select>'), '<select><span><script>x</script></span></select>')
    assertFormatting(u('<i><plaintext>x', { context: 'select' }), '<i></i>')
    assertFormatting(
      u('<select><template><div><style>t</style></div></template></select>'),
      '<select><template><div><style>t</style></div></template></select>',
    )
  })

  test('not provided: no script runs, document.write does nothing, custom elements are plain', () => {
    assertFormatting(u('<script>document.write("<b>x")</script>y'), '<script>document.write("<b>x")</script>y')
    assertFormatting(u('<my-el is="x">a</my-el>'), '<my-el is="x">a</my-el>')
  })
})

describe('Deviations from the specs > 2. Because we must assume the worst about the browser reading the output', () => {
  test('every on* attribute is removed by sanitize, listed or not, except one and $safeOnAttributes names', () => {
    assertFormatting(sanitize('<b onclick="x" onfoo="y" onboarding="z" one="1" title="t">x</b>'), '<b title="t">x</b>')
    assertFormatting(sanitize('<b onclick="x" onfoo="y" one="1">x</b>', { sanitizer: { attributes: ['onclick', 'onfoo', 'one'] } }), '<b one="1">x</b>')
    assertFormatting(sanitize('<b onfoo="y">x</b>', { sanitizer: { $safeOnAttributes: ['onfoo'] } }), '<b onfoo="y">x</b>')
    // Only the null namespace: an svg element's on* in a namespace isn't an HTML handler... but parsed names are null-namespace.
    assertFormatting(sanitize('<svg><a onclick="x" xlink:href="/y"></a></svg>', { sanitizer: {} }), '<svg><a xlink:href="/y"></a></svg>')
    // Unlisted names on SVG and MathML elements too (a listed handler would go anyway).
    assertFormatting(sanitize('<svg><circle onfoo="x" onbegin2="y" r="1"></circle></svg>', { sanitizer: {} }), '<svg><circle r="1"></circle></svg>')
    assertFormatting(sanitize('<math><mi onfoo="x" ONBAR="y">a</mi></math>', { sanitizer: {} }), '<math><mi>a</mi></math>')
  })

  test('the event handler list: remove unsafe takes the listed handlers out of the remove lists too', () => {
    const s = new Sanitizer({ removeAttributes: ['onclick', 'title'] })
    s.removeUnsafe()
    const removed = got(s).removeAttributes!.map((a) => a.name)
    for (const h of ['onclick', 'onload', 'onerror', 'onmouseover', 'onanimationend']) assert.ok(removed.includes(h), h)
  })

  test('navigating URL attributes: javascript: is removed unless sanitizeUnsafe with javascriptURLs: true', () => {
    assertFormatting(
      u(
        '<a href="javascript:x">a</a><area href="javascript:x"><form action="javascript:x"><button formaction="javascript:x">b</button><input formaction="javascript:x"></form>',
        noJs,
      ),
      '<a>a</a><area><form><button>b</button><input></form>',
    )
    assertFormatting(
      u('<svg><a href="javascript:x" xlink:href="javascript:y"></a></svg><math><mi href="javascript:x" xlink:href="javascript:x"></mi></math>', noJs),
      '<svg><a></a></svg><math><mi></mi></math>',
    )
    assertFormatting(u('<a href="javascript:x">a</a>', { sanitizer: { javascriptURLs: true } }), '<a href="javascript:x">a</a>')
    assertFormatting(sanitize('<a href="javascript:x">a</a>', { sanitizer: { javascriptURLs: true } }), '<a>a</a>')
    // Not a navigating attribute: the spec keeps it.
    assertFormatting(u('<img src="javascript:x">', noJs), '<img src="javascript:x">')
  })

  test('unparsable javascript: URLs on those attributes are removed too', () => {
    assertFormatting(u('<a href="javascript://exa mple/%0Aalert(1)">x</a>', noJs), '<a>x</a>')
    assertFormatting(u('<a href=" JAVA\tSCRIPT:x">x</a>', noJs), '<a>x</a>')
    assertFormatting(sanitize('<a href="javascript://exa mple/%0Aalert(1)">x</a>'), '<a>x</a>')
  })

  test('SVG href animations: any prefix', () => {
    const c = { sanitizer: {} }
    assertFormatting(sanitize('<svg><set attributeName="zlink:href" to="javascript:x"></set></svg>', c), '<svg><set to="javascript:x"></set></svg>')
    assertFormatting(sanitize('<svg><animate attributeName="xlink:href"></animate></svg>', c), '<svg><animate></animate></svg>')
  })

  test('scripting is assumed on: noscript text kept only without <, & or CR', () => {
    assertFormatting(u('<noscript>ab</noscript>'), '<noscript>ab</noscript>')
    for (const t of ['a<b', 'a&amp;b', 'a&#13;b']) assertFormatting(u(`<noscript>${t}</noscript>`), '<noscript></noscript>', t)
  })

  test('processing instructions are never output; for is removed from every HTML template', () => {
    assertFormatting(u('a<?x y?>b'), 'ab')
    assertFormatting(u('a<?x y?>b', { sanitizer: { processingInstructions: ['x'] } }), 'ab')
    assertFormatting(u('<template for="x" id="t">c</template>'), '<template id="t">c</template>')
    assertFormatting(u('<template for="x">c</template>', { sanitizer: { attributes: ['for'] } }), '<template>c</template>')
    // The keys are accepted and validated.
    assert.throws(() => new Sanitizer({ processingInstructions: ['x'], removeProcessingInstructions: ['x'] }), TypeError)
  })

  test('<selectedcontent> is written empty; <command> without children', () => {
    assertFormatting(
      u('<select><button><selectedcontent>z</selectedcontent></button><option selected>o</option></select>'),
      '<select><button><selectedcontent></selectedcontent></button><option selected="">o</option></select>',
    )
    assertFormatting(u('<command>x</command>'), '<command></command>')
  })
})

describe('Deviations from the specs > 3. Hostile input protection', () => {
  test('depth: text inside the 256th nested element is dropped, the rest is kept', () => {
    const at = (k: number, html = '<div>') => u(`${html.repeat(k)}x`)
    assert.equal(at(255).includes('x'), true)
    assert.equal(at(256).includes('x'), false)
    assert.equal((at(256).match(/<div>/g) ?? []).length, 256)
    assert.equal((at(300).match(/<div>/g) ?? []).length, 256)
    assertFormatting(u(`${'<div>'.repeat(256)}x${'</div>'.repeat(256)}y`), `${'<div>'.repeat(256)}${'</div>'.repeat(256)}y`)
  })

  test('depth: an element replaced with its children is not a level; template contents are children', () => {
    const unwrap = { sanitizer: { replaceWithChildrenElements: ['i'] } }
    assert.equal(u(`${'<i><b>'.repeat(128)}x`, unwrap).includes('x'), true)
    assert.equal(u(`${'<b>'.repeat(256)}x`, unwrap).includes('x'), false)
    assert.equal(u(`<template>${'<div>'.repeat(254)}x</template>`).includes('x'), true)
    assert.equal(u(`<template>${'<div>'.repeat(255)}x</template>`).includes('x'), false)
  })

  test('depth: parsing itself handles any depth exactly', () => {
    const deep = `${'<div>'.repeat(5000)}x${'</div>'.repeat(5000)}<p>after</p>`
    assert.ok(u(deep).endsWith('<p>after</p>'))
  })

  /**
   * An input whose node count is easy to work out: `<p>` and k distinct `<b id=…>` formatting elements,
   * then m times `<p>x` (each closes the previous paragraph, and its `x` makes the parser re-create the k
   * formatting elements), then t more text characters and c empty comments. Nodes: the 3 of the fragment
   * scaffolding (root, context element, html), the first p and the k b's, then k + 2 per `<p>x`, then c.
   */
  const budgetInput = (k: number, m: number, t: number, c: number) => {
    let s = '<p>'
    for (let i = 0; i < k; i++) s += `<b id=${i}>`
    s += '<p>x'.repeat(m) + 'x'.repeat(t) + '<!---->'.repeat(c)
    return { html: s, nodes: 3 + 1 + k + m * (k + 2) + c, budget: 16 * s.length + 1024 }
  }

  test('node budget: at 16n + 1024 nodes the output is kept, one over gives ""', () => {
    const at = budgetInput(100, 404, 9, 0)
    assert.equal(at.nodes, at.budget)
    assert.ok(u(at.html).length > 0)
    const over = budgetInput(100, 404, 2, 1)
    assert.equal(over.nodes, over.budget + 1)
    assertStable(u(over.html), '')
    // The sanitizer runs during parsing, so what it removes is never created: keep the ids (or the b's
    // become identical and Noah's ark stops the re-creation) and the comment.
    assertStable(sanitize(over.html, { sanitizer: { elements: ['p', { name: 'b', attributes: ['id'] }], comments: true } }), '')
    assert.ok(sanitize(over.html).length > 0)
  })

  test('node budget: the formatting-element clones count, and so does the template context scaffolding', () => {
    const at = budgetInput(100, 404, 9, 0)
    // In a template context, the context's template contents are one more node.
    assertStable(u(at.html, { context: 'template' }), '')
    const slack = budgetInput(100, 404, 10, 0)
    assert.ok(u(slack.html, { context: 'template' }).length > 0)
    // Other contexts have the same three nodes of scaffolding.
    for (const context of ['td', 'form', 'caption'] as const) assert.ok(u(at.html, { context }).length > 0, context)
  })

  test('node budget: each re-parse has its own budget, from the length it parses', () => {
    // The output is far longer than the input, so its re-parse is well within its own budget.
    const at = budgetInput(100, 404, 9, 0)
    assert.ok(u(at.html).length > at.html.length * 100)
  })
})
