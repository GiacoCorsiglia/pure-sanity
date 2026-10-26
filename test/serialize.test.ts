// The serializer (src/serialize/): the spec's fragment serialization, checked
// by unit tests, by round trips over the WPT tree-construction inputs, and
// against parse5's serializer on generated inputs; then each sanitize-mode
// rule.

import fc from 'fast-check'
import * as parse5 from 'parse5'
import { defaultTreeAdapter } from 'parse5'
import { describe, expect, test } from 'vitest'
import { parserSanitizer } from '../src/sanitize/index.ts'
import { Serializer, commentRoundTrips, serialize, type SerializeOptions } from '../src/serialize/index.ts'
import { TagId } from '../src/tokenizer/tag-ids.ts'
import { NamespaceId, NodeFlag, NodeKind, TreeBuilder, dumpArena, type Tree } from '../src/tree/index.ts'
import { loadSuite } from './support/dat.ts'
import { parse5ComparableInput } from './support/parse5-input.ts'

const NUM_RUNS = Number(process.env.FC_RUNS ?? 2000)

const b = new TreeBuilder()
/** Parse as the children of `context`, then serialize them back (as that context's innerHTML). */
const rt = (html: string, opts: SerializeOptions & { parseContext?: string } = {}) => {
  const context = opts.parseContext ?? 'div'
  const t = b.parseFragment(html, context, { scripting: opts.scripting ?? true })
  return serialize(t, { context, ...opts })
}
const san = (html: string, opts: SerializeOptions & { parseContext?: string } = {}) => rt(html, { ...opts, sanitize: true })

/** Children of `n` (or of its template contents), as node indices. */
function children(t: Tree, n: number): number[] {
  const out: number[] = []
  const c = t.templateContents(n)
  for (let x = t.firstChild[c !== 0 ? c : n]!; x !== 0; x = t.nextSibling[x]!) out.push(x)
  return out
}

describe('spec serialization', () => {
  test('text escaping: & U+00A0 < >, not quotes', () => {
    expect(rt('a&amp;b&nbsp;c&lt;d&gt;e"f\'g')).toBe('a&amp;b&nbsp;c&lt;d&gt;e"f\'g')
  })

  test('attribute escaping: & U+00A0 " < >', () => {
    expect(rt(`<p title='a&b "<>' x="&notit;">`)).toBe('<p title="a&amp;b&nbsp;&quot;&lt;&gt;" x="&amp;notit;"></p>')
  })

  test('decoded text and attributes (side buffer) are escaped the same', () => {
    expect(rt('&lt;&amp;&#xa0;<a title="&quot;&lt;">&#x3e;</a>')).toBe('&lt;&amp;&nbsp;<a title="&quot;&lt;">&gt;</a>')
  })

  test('void elements have no end tag (including the legacy ones)', () => {
    expect(rt('<br><img src=x><input><wbr><hr><embed><area><keygen><param><source><track><col>'))
      .toBe('<br><img src="x"><input><wbr><hr><embed><area><keygen><param><source><track>')
    expect(rt('<basefont><bgsound><link><meta><base>')).toBe('<basefont><bgsound><link><meta><base>')
    expect(rt('<frame><col>', { parseContext: 'frameset' })).toBe('<frame>')
    expect(rt('<col>', { parseContext: 'colgroup' })).toBe('<col>')
  })

  test('raw text parents emit their text literally', () => {
    expect(rt('<style>a<b&amp;</style><xmp>&lt;</xmp><iframe><p></iframe><noembed>&</noembed><noframes>&</noframes>'))
      .toBe('<style>a<b&amp;</style><xmp>&lt;</xmp><iframe><p></iframe><noembed>&</noembed><noframes>&</noframes>')
    expect(rt('<script>if (a < b && c) x()</script>')).toBe('<script>if (a < b && c) x()</script>')
    expect(rt('<plaintext>a<b>&amp;')).toBe('<plaintext>a<b>&amp;</plaintext>')
  })

  test('RCDATA text is escaped', () => {
    expect(rt('<textarea>a<b&amp;</textarea><title>&lt;</title>')).toBe('<textarea>a&lt;b&amp;</textarea><title>&lt;</title>')
  })

  test('noscript text is literal only when scripting is enabled', () => {
    expect(rt('<noscript>&lt;b&gt;</noscript>', { scripting: true })).toBe('<noscript>&lt;b&gt;</noscript>')
    expect(rt('<noscript>&lt;b&gt;</noscript>', { scripting: false })).toBe('<noscript>&lt;b&gt;</noscript>')
    // Scripting off: the content is markup, and the text decoded.
    const t = b.parseFragment('<noscript>a&amp;b</noscript>', 'div', { scripting: false })
    expect(serialize(t, { scripting: false })).toBe('<noscript>a&amp;b</noscript>')
    expect(serialize(t, { scripting: true })).toBe('<noscript>a&b</noscript>')
  })

  test('only HTML elements make text literal', () => {
    expect(rt('<svg><style>a&lt;b</style><script>&amp;</script></svg>')).toBe('<svg><style>a&lt;b</style><script>&amp;</script></svg>')
  })

  test('the context decides literal text at the root', () => {
    expect(rt('a<b&c', { parseContext: 'style' })).toBe('a<b&c')
    const t = b.parseFragment('a<b&c', 'style')
    expect(serialize(t)).toBe('a&lt;b&amp;c')
    expect(rt('x', { parseContext: 'br' })).toBe('')
  })

  test('template serializes its contents', () => {
    expect(rt('<template><td>x</td><template>y</template></template>')).toBe('<template><td>x</td><template>y</template></template>')
    expect(rt('<td>x</td>', { parseContext: 'template' })).toBe('<td>x</td>')
  })

  test('foreign elements and attribute names', () => {
    expect(rt('<svg viewbox="0 0 1 1"><foreignobject><p>x</p></foreignobject><clippath/></svg>'))
      .toBe('<svg viewBox="0 0 1 1"><foreignObject><p>x</p></foreignObject><clipPath></clipPath></svg>')
    expect(rt('<svg xlink:href=a xml:lang=b xmlns=c xmlns:xlink=d xml:base=e><use xlink:title=f /></svg>'))
      .toBe('<svg xlink:href="a" xml:lang="b" xmlns="c" xmlns:xlink="d" xml:base="e"><use xlink:title="f"></use></svg>')
    expect(rt('<math definitionurl=x><mi>y</mi></math>')).toBe('<math definitionURL="x"><mi>y</mi></math>')
    // On HTML elements, no adjustment: the raw (lowercased) names.
    expect(rt('<p xlink:href=a VIEWBOX=b>')).toBe('<p xlink:href="a" viewbox="b"></p>')
  })

  test('unknown names, comments, processing instructions, doctype', () => {
    expect(rt('<My-Element a=1>x</my-element><!--c--><?pi a b?>')).toBe('<my-element a="1">x</my-element><!--c--><?pi a b?>')
    expect(serialize(b.parseDocument('<!DOCTYPE html PUBLIC "x" "y"><title>t</title>')))
      .toBe('<!DOCTYPE html><html><head><title>t</title></head><body></body></html>')
  })

  test('the node option serializes an element\'s children; void elements give ""', () => {
    const t = b.parseFragment('<p class=a><b>x</b>y</p><br><template>t</template>')
    const [p, br, tpl] = children(t, t.root)
    expect(serialize(t, { node: p! })).toBe('<b>x</b>y')
    expect(serialize(t, { node: br! })).toBe('')
    expect(serialize(t, { node: tpl! })).toBe('t')
  })

  test('lone surrogates survive', () => {
    expect(rt('a\uD800b<p title="\uDC00">')).toBe('a\uD800b<p title="\uDC00"></p>')
    expect(rt('😀&#x1F600;')).toBe('😀😀')
  })

  test('a leading U+FEFF is content, not a byte order mark', () => {
    expect(rt('\uFEFFx<b>\uFEFF</b>')).toBe('\uFEFFx<b>\uFEFF</b>')
    expect(san('\uFEFFx')).toBe('\uFEFFx')
  })

  test('removed attributes and sanitizer-flagged elements are honored', () => {
    const s = parserSanitizer({ elements: ['p', 'b'], attributes: ['id'] }, true)
    const t = b.parseFragment('<p id=1 class=x>a<b title=t>b</b><i>c</i></p>', 'div', { sanitizer: s })
    expect(serialize(t)).toBe('<p id="1">a<b>b</b></p>')
    // Flags set by hand (a sanitized parse never inserts flagged elements).
    const u = b.parseFragment('<p>a<b>b<i>c</i></b>d<u>e</u></p>')
    const [, bEl, , uEl] = children(u, children(u, u.root)[0]!)
    u.flags[bEl!]! |= NodeFlag.SANITIZE_REPLACE
    u.flags[uEl!]! |= NodeFlag.SANITIZE_REMOVE
    expect(serialize(u)).toBe('<p>ab<i>c</i>d</p>')
  })

  test('100k nested elements serialize without recursion', () => {
    const n = 100_000
    const out = rt('<div>'.repeat(n) + 'x')
    expect(out).toBe('<div>'.repeat(n) + 'x' + '</div>'.repeat(n))
  })

  test('a reused serializer gives the same output, and drops a huge buffer', () => {
    const s = new Serializer()
    const inputs = ['<p>a&amp;b</p>', '<svg><path/></svg>', '', '<table><td>x']
    const fresh = inputs.map((h) => rt(h))
    for (let round = 0; round < 2; round++) {
      for (const [i, h] of inputs.entries()) expect(s.serialize(b.parseFragment(h))).toBe(fresh[i])
    }
    const big = 'x&amp;'.repeat(300_000)
    expect(s.serialize(b.parseFragment(big))).toBe(big)
    expect((s as unknown as { buf: Uint16Array }).buf.length).toBeLessThanOrEqual(4096)
  })
})

// ---- Round trips over the WPT tree-construction inputs ----
//
// The spec doesn't promise that serializing and reparsing gives the same
// tree ("It is possible that the output of this algorithm, if parsed with an
// HTML parser, will not return the original tree structure"). Every case
// that doesn't round-trip must fall in one of these classes.

/** Tree properties that make a round trip lossy, by the spec's own rules. */
function lossy(t: Tree, html: string): string | null {
  // Walk everything reachable (template contents too).
  const stack = [t.root]
  while (stack.length > 0) {
    const n = stack.pop()!
    const k = t.kind[n]
    if (k === NodeKind.DOCTYPE && (t.publicId(n) !== '' || t.systemId(n) !== '')) return 'doctype ids are not serialized'
    if (k === NodeKind.TEXT && t.data(n).includes('\r')) return 'CR reparses as LF'
    if (k === NodeKind.ELEMENT && t.ns[n] === 1) {
      const name = t.localName(n)
      if (name === 'plaintext') return '</plaintext> is text'
      const first = children(t, n)[0]
      if ((name === 'pre' || name === 'textarea' || name === 'listing') && first !== undefined &&
        t.kind[first] === NodeKind.TEXT && t.data(first).startsWith('\n')) return 'leading LF in pre/textarea/listing'
      if (name === 'script' && first !== undefined && /<!--[\s\S]*<script/i.test(t.data(first))) {
        return 'script data escape: the end tag does not close'
      }
    }
    stack.push(...children(t, n))
  }
  // Nesting the parser builds (foster parenting, the adoption agency, form
  // pointers) but never from its own serialization.
  if (/<a\b[^]*<table\b[^]*<a\b|<nobr\b[^]*<table\b[^]*<nobr\b|<form\b[^]*<table\b[^]*<\/form>[^]*<form\b|<p\b[^]*<table\b[^]*<\/p>/i.test(html)) {
    return 'parser-only nesting'
  }
  return null
}

describe('round trip: serialize(parse(x)) parses to the same tree', () => {
  test('every WPT tree-construction input, or a documented reason why not', () => {
    const bb = new TreeBuilder()
    const reasons = new Map<string, number>()
    let same = 0
    for (const c of loadSuite('tree-construction')) {
      const modes = 'script-off' in c.fields ? [false] : 'script-on' in c.fields ? [true] : [true, false]
      for (const scripting of modes) {
        const ctx = c.fields['document-fragment']
        const html = c.fields.data ?? ''
        const parse = (s: string) => (ctx !== undefined ? bb.parseFragment(s, ctx, { scripting }) : bb.parseDocument(s, { scripting }))
        const t = parse(html)
        const before = dumpArena(t)
        const why = lossy(t, html)
        const out = serialize(t, { context: ctx ?? null, scripting })
        const after = dumpArena(parse(out))
        if (after === before) {
          same++
          continue
        }
        expect(why, `${c.id} script-${scripting ? 'on' : 'off'} ${JSON.stringify(html)} -> ${JSON.stringify(out)}`).not.toBeNull()
        reasons.set(why!, (reasons.get(why!) ?? 0) + 1)
      }
    }
    expect(same).toBeGreaterThan(3700)
  })
})

// ---- Differential: parse5's serializer on parse5's tree ----
//
// The trees agree on these inputs (test/differential.test.ts), so the
// strings must too, except where parse5 8.0.1 lags the spec: it doesn't
// escape < and > in attribute values. Both outputs are compared with &lt;
// and &gt; turned back into < and > (the same map on both sides).

const unescapeLtGt = (s: string) => s.replaceAll('&lt;', '<').replaceAll('&gt;', '>')

function parse5Serialize(html: string, scripting: boolean): string {
  const ctx = defaultTreeAdapter.createElement('div', 'http://www.w3.org/1999/xhtml' as never, [])
  const frag = parse5.parseFragment(ctx, html, { scriptingEnabled: scripting })
  return parse5.serialize(frag, { scriptingEnabled: scripting })
}

describe('differential vs parse5 serializer (fragment in <div>)', () => {
  for (const scripting of [true, false]) {
    test(`same string, scripting ${scripting ? 'on' : 'off'}`, () => {
      fc.assert(
        fc.property(parse5ComparableInput, (html) => {
          const ours = rt(html, { scripting })
          expect(unescapeLtGt(ours)).toBe(unescapeLtGt(parse5Serialize(html, scripting)))
        }),
        { numRuns: NUM_RUNS },
      )
    }, Math.max(5000, NUM_RUNS / 5))
  }

  test('the known divergence: < > in attribute values', () => {
    expect(rt('<p title="<b>">')).toBe('<p title="&lt;b&gt;"></p>')
    expect(parse5Serialize('<p title="<b>">', true)).toBe('<p title="<b>"></p>')
  })
})

describe('comments', () => {
  test('commentRoundTrips agrees with the tokenizer on every string up to 6 units over "-<!>a"', () => {
    const alphabet = ['-', '<', '!', '>', 'a']
    const bb = new TreeBuilder()
    const work = ['']
    while (work.length > 0) {
      const s = work.pop()!
      const t = bb.parseFragment(`<!--${s}-->`)
      const n = t.firstChild[t.root]!
      const ok = t.lastChild[t.root] === n && t.kind[n] === NodeKind.COMMENT && t.data(n) === s
      expect(commentRoundTrips(s), JSON.stringify(s)).toBe(ok)
      if (s.length < 6) for (const c of alphabet) work.push(s + c)
    }
  })
})

// ---- Sanitize mode ----

describe('sanitize mode', () => {
  test('& is escaped in attributes, always (Chromium decodes some legacy references the spec leaves)', () => {
    expect(san('<a title="&notit; &gtY" href="?a=1&b=2">')).toBe('<a title="&amp;notit; &amp;gtY" href="?a=1&amp;b=2"></a>')
  })

  test('CR is escaped as &#13; in text and attributes', () => {
    expect(rt('a&#13;b<p title="&#xd;">')).toBe('a\rb<p title="\r"></p>')
    expect(san('a&#13;b<p title="&#xd;">')).toBe('a&#13;b<p title="&#13;"></p>')
    expect(san('<textarea>&#13;</textarea>')).toBe('<textarea>&#13;</textarea>')
  })

  test('an extra LF after pre, textarea, listing when the text starts with one', () => {
    for (const tag of ['pre', 'textarea', 'listing']) {
      expect(san(`<${tag}>\n\nx</${tag}>`)).toBe(`<${tag}>\n\nx</${tag}>`)
      expect(rt(`<${tag}>\n\nx</${tag}>`)).toBe(`<${tag}>\nx</${tag}>`)
      expect(san(`<${tag}>x\n</${tag}>`)).toBe(`<${tag}>x\n</${tag}>`)
    }
    expect(san('<pre><b>\nx</b></pre>')).toBe('<pre><b>\nx</b></pre>')
    // And it round-trips.
    const out = san('<pre>\n\n\nx</pre>')
    expect(san(out)).toBe(out)
  })

  test('processing instructions are dropped', () => {
    expect(rt('a<?pi x?>b')).toBe('a<?pi x?>b')
    expect(san('a<?pi x?>b')).toBe('ab')
  })

  test('for is dropped from template (content patching), not from other elements', () => {
    expect(san('<template for=x id=y>t</template><label for=z>')).toBe('<template id="y">t</template><label for="z"></label>')
    expect(rt('<template for=x>t</template>')).toBe('<template for="x">t</template>')
    expect(san('<svg><template for=x></template></svg>')).toBe('<svg><template for="x"></template></svg>')
  })

  test('selectedcontent is emitted empty', () => {
    const html = '<select><button><selectedcontent></selectedcontent></button><option selected>X</option></select>'
    expect(rt(html)).toContain('<selectedcontent>X</selectedcontent>')
    expect(san(html)).toBe('<select><button><selectedcontent></selectedcontent></button><option selected="">X</option></select>')
  })

  test('raw text under a select is dropped: legacy "in select" parsing would read it as markup', () => {
    // parse5 7 and pre-customizable-select browsers ignore these start tags
    // in a select, so <select><xmp><img onerror></xmp> creates the img.
    for (const tag of ['style', 'xmp', 'iframe', 'noembed', 'noframes']) {
      expect(rt(`<select><${tag}><img></${tag}></select>`)).toBe(`<select><${tag}><img></${tag}></select>`)
      expect(san(`<select><${tag}><img></${tag}></select>`)).toBe('<select></select>')
      expect(san(`<select><div><b><${tag}>x</${tag}></b></div><option>o</option></select>`)).toBe('<select><div><b></b></div><option>o</option></select>')
      // Foreign content in between doesn't help.
      expect(san(`<select><svg><foreignObject><${tag}>x</${tag}></foreignObject></svg></select>`)).toBe('<select><svg><foreignObject></foreignObject></svg></select>')
      // A template resets it, in both parsers; outside a select nothing changes.
      expect(san(`<select><template><${tag}>x</${tag}></template></select>`)).toBe(`<select><template><${tag}>x</${tag}></template></select>`)
      expect(san(`<template><select><${tag}>x</${tag}></select></template>`)).toBe('<template><select></select></template>')
      expect(san(`<div><${tag}>x</${tag}></div>`)).toBe(`<div><${tag}>x</${tag}></div>`)
      // A select context counts as a select.
      expect(san(`<option>o</option><${tag}>x</${tag}>`, { parseContext: 'select', context: 'select' })).toBe('<option>o</option>')
    }
    expect(san('<select><plaintext><img>')).toBe('<select></select>')
    // Legacy "in select" processes script with the "in head" rules: kept.
    expect(san('<select><script>a</script></select>')).toBe('<select><script>a</script></select>')
  })

  test('command is emitted childless (void in Chromium)', () => {
    expect(rt('<command>A<b>B</b></command>')).toBe('<command>A<b>B</b></command>')
    expect(san('<command>A<b>B</b></command>C')).toBe('<command></command>C')
  })

  test('noscript keeps text only, and only without < & CR', () => {
    expect(san('<noscript>plain > text</noscript>')).toBe('<noscript>plain > text</noscript>')
    expect(san('<noscript>a&amp;b</noscript>')).toBe('<noscript></noscript>')
    expect(san('<noscript><p>x</p></noscript>')).toBe('<noscript></noscript>')
    const off = { scripting: false }
    expect(san('<noscript><b>x</b>y</noscript>', off)).toBe('<noscript>y</noscript>')
    expect(san('<noscript>&lt;img&gt;</noscript>', off)).toBe('<noscript></noscript>')
    expect(san('<noscript>a&amp;b</noscript>', off)).toBe('<noscript></noscript>')
  })

  test('raw text: dropped if it could end the element or start a script escape', () => {
    expect(san('<style>a > b {}</style>')).toBe('<style>a > b {}</style>')
    expect(rt('a</b>', { parseContext: 'style' })).toBe('a</b>')
    // Directly under a raw-text context no end tag follows, and a fragment
    // parse has no appropriate end tag: literal.
    expect(san('a</style><!--b', { parseContext: 'style' })).toBe('a</style><!--b')
    expect(san('a</script><!--<script>b', { parseContext: 'script' })).toBe('a</script><!--<script>b')
    expect(san('<script>x<!--y</script>')).toBe('<script></script>')
    expect(rt('<script><!--<script>x')).toBe('<script><!--<script>x</script>')
  })

  test('text-only elements lose other children (only reachable by DOM-style edits)', () => {
    const t = b.parseFragment('<textarea>a</textarea><style>b</style>')
    for (const host of children(t, t.root)) {
      t.appendChild(host, t.alloc(NodeKind.COMMENT))
      const el = t.alloc(NodeKind.ELEMENT)
      t.ns[el] = NamespaceId.HTML
      t.tag[el] = TagId.B
      t.appendChild(host, el)
    }
    expect(serialize(t)).toBe('<textarea>a<!----><b></b></textarea><style>b<!----><b></b></style>')
    expect(serialize(t, { sanitize: true })).toBe('<textarea>a</textarea><style>b</style>')
  })

  test('plaintext ends the output: its text, then no end tags and nothing after', () => {
    expect(rt('<div><plaintext>a<b>c')).toBe('<div><plaintext>a<b>c</plaintext></div>')
    expect(san('<div><plaintext>a<b>c')).toBe('<div><plaintext>a<b>c')
    // Foster parenting puts the plaintext before the table: the table goes.
    expect(rt('<table><plaintext>x')).toBe('<plaintext>x</plaintext><table></table>')
    expect(san('<table><plaintext>x')).toBe('<plaintext>x')
    expect(san('<p>a</p><plaintext>')).toBe('<p>a</p><plaintext>')
    // Everything after <plaintext> is its text, "</plaintext>" included.
    expect(san('<plaintext></plaintext>')).toBe('<plaintext></plaintext>')
  })

  test('comments that would not reparse as one comment are dropped', () => {
    const t = b.parseFragment('<!--a--><!--b-->')
    const [c1, c2] = children(t, t.root)
    t.a[c1!] = t.pushString('x-->y')
    t.b[c1!] = t.charsLen
    t.flags[c1!]! |= NodeFlag.DATA_IN_BUF
    expect(serialize(t)).toBe('<!--x-->y--><!--b-->')
    expect(serialize(t, { sanitize: true })).toBe('<!--b-->')
    expect(c2).toBeGreaterThan(0)
  })

  test('maxDepth (default 256) drops deeper nodes with their descendants', () => {
    const deep = '<div>'.repeat(300) + 'x'
    expect(san(deep)).toBe('<div>'.repeat(256) + '</div>'.repeat(256))
    // Text counts as a level too: x inside the 256th div is at depth 257.
    expect(san('<div>'.repeat(256) + 'x')).toBe('<div>'.repeat(256) + '</div>'.repeat(256))
    expect(san('<div>'.repeat(255) + 'x')).toBe('<div>'.repeat(255) + 'x' + '</div>'.repeat(255))
    expect(san('<b><i><u>x</u></i>y</b>z', { maxDepth: 2 })).toBe('<b><i></i>y</b>z')
    expect(san('<template><b>x</b></template>', { maxDepth: 1 })).toBe('<template></template>')
    expect(rt(deep)).toBe(deep + '</div>'.repeat(300))
  })

  test('namespace boundaries: elements the parser would put in another namespace are dropped', () => {
    // An HTML <div> redirected into <svg> when its foreignObject is replaced with its children.
    const s = parserSanitizer({ replaceWithChildrenElements: [{ name: 'foreignObject', namespace: 'http://www.w3.org/2000/svg' }] }, false)
    const t = b.parseFragment('<svg><foreignObject><div>x</div><style>&lt;</style></foreignObject></svg>', 'div', { sanitizer: s })
    expect(dumpArena(t)).toContain('|   <div>')
    expect(serialize(t, { context: 'div' })).toBe('<svg><div>x</div><style>&lt;</style></svg>')
    expect(serialize(t, { context: 'div', sanitize: true })).toBe('<svg></svg>')
    // SVG elements parsed in an SVG context, serialized for an HTML one.
    const svg = b.parseFragment('<circle/>x', 'svg svg')
    expect(serialize(svg, { context: 'svg svg', sanitize: true })).toBe('<circle></circle>x')
    expect(serialize(svg, { context: 'div', sanitize: true })).toBe('x')
  })

  test('namespace boundaries: what the parser itself builds is kept', () => {
    const cases = [
      '<svg><g><circle/></g><foreignObject><p>x</p><svg><a/></svg></foreignObject><desc><b>y</b></desc></svg>',
      '<math><mi><mglyph/><malignmark/><b>z</b><svg><path/></svg></mi><annotation-xml><svg><g/></svg></annotation-xml></math>',
      '<math><annotation-xml encoding="text/html"><p>x</p></annotation-xml></math>',
    ]
    for (const html of cases) expect(san(html)).toBe(rt(html))
    // Breakout tags under a foreign context are HTML children of the root.
    expect(san('<p>x</p><g></g>', { parseContext: 'svg path' })).toBe('<p>x</p><g></g>')
    // A font with color breaks out; one without stays SVG.
    expect(san('<svg><font color=red></font></svg>')).toBe(rt('<svg><font color=red></font></svg>'))
    expect(san('<svg><font>x</font></svg>')).toBe('<svg><font>x</font></svg>')
  })
})
