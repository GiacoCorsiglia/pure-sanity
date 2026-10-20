// The sanitizer end to end (src/sanitize/sanitize.ts): the round-trip
// guarantee. Property tests over generated inputs and configs (output
// idempotent, reparses to the tree that was serialized, and the plain flag
// never set when a reparse would differ: sanitizeChecked always reparses),
// then known mXSS patterns under the default config.

import fc from 'fast-check'
import { describe, expect, test } from 'vitest'
import { SanitizeEngine, parserSanitizer, type SanitizeOptions } from '../src/sanitize/index.ts'
import { TreeMatcher, Serializer } from '../src/serialize/index.ts'
import { NodeFlag, NodeKind, TreeBuilder, type Tree } from '../src/tree/index.ts'
import { configArbitrary } from './support/config-arbitrary.ts'
import { htmlArbitrary } from './support/html-arbitrary.ts'

const NUM_RUNS = Number(process.env.FC_RUNS ?? 2000)

const engine = new SanitizeEngine()
const b = new TreeBuilder()

/** Rich-text-like token soup: what the plain path is for, plus the constructs that end it. */
const RICH_TAGS = ['p', 'div', 'span', 'b', 'i', 'em', 'strong', 'u', 's', 'code', 'a', 'ul', 'ol', 'li', 'dl', 'dd', 'dt',
  'h1', 'h2', 'h3', 'pre', 'listing', 'blockquote', 'br', 'img', 'hr', 'sub', 'sup', 'small', 'nobr', 'font', 'ruby', 'rt',
  'rp', 'section', 'table', 'td', 'button', 'textarea', 'svg', 'math', 'option', 'template', 'x-custom']
const RICH_TEXT = ['a', ' ', '\n', '\n\n', '&amp;', '&', '<', '>', '\0', '\r', '&nbsp;', '&#13;', '<!--c-->', '<!-- \0 -->', '<!---->']
const richArbitrary = fc
  .array(
    fc.oneof(
      { weight: 5, arbitrary: fc.tuple(fc.constantFrom(...RICH_TAGS), fc.constantFrom('', ' href="https://x/"', ' title="&quot;t"', ' onclick="x()"', ' color=red'))
        .map(([t, a]) => `<${t}${a}>`) },
      { weight: 4, arbitrary: fc.constantFrom(...RICH_TAGS).map((t) => `</${t}>`) },
      { weight: 4, arbitrary: fc.constantFrom(...RICH_TEXT) },
    ),
    { maxLength: 40 },
  )
  .map((ts) => ts.join(''))

const CONTEXTS = ['body', 'body', 'div', 'p', 'pre', 'li', 'table', 'tr', 'template', 'select', 'textarea', 'style', 'noscript',
  'svg path', 'svg foreignObject', 'math mi', 'math annotation-xml', 'script']

/** Compile a generated config for the safe or unsafe methods; undefined if invalid. */
function compile(raw: unknown, safe: boolean): SanitizeOptions['sanitizer'] | undefined {
  try {
    return parserSanitizer(raw, safe)
  } catch (e) {
    if (e instanceof TypeError) return undefined
    throw e
  }
}

describe('round-trip guarantee (properties)', () => {
  const stats = { runs: 0, plain: 0, multi: 0, gaveUp: 0 }

  /** The guarantee for one input: verified, idempotent; returns the output. */
  function check(html: string, opts: SanitizeOptions): string {
    const out = engine.sanitizeChecked(html, opts)
    stats.runs++
    if (engine.plain) stats.plain++
    if (engine.rounds > 1) stats.multi++
    if (engine.gaveUp) stats.gaveUp++
    // Plain or not, the output reparses to the tree it was serialized from.
    expect(engine.verified, `${JSON.stringify(html)} -> ${JSON.stringify(out)} (plain: ${engine.plain})`).toBe(true)
    expect(engine.sanitize(out, opts), `idempotent: ${JSON.stringify(html)}`).toBe(out)
    return out
  }

  test('default config, generated inputs and contexts', () => {
    fc.assert(
      fc.property(fc.oneof(htmlArbitrary, richArbitrary), fc.constantFrom(...CONTEXTS), fc.boolean(), (html, context, scripting) => {
        check(html, { context, scripting })
      }),
      { numRuns: NUM_RUNS },
    )
  }, 60_000)

  test('generated configs (safe and unsafe methods, and none)', () => {
    fc.assert(
      fc.property(fc.option(configArbitrary), fc.boolean(), fc.oneof(htmlArbitrary, richArbitrary), fc.constantFrom(...CONTEXTS), (raw, safe, html, context) => {
        const sanitizer = compile(raw ?? undefined, safe)
        if (sanitizer === undefined) return
        check(html, { sanitizer, context })
      }),
      { numRuns: NUM_RUNS },
    )
  }, 60_000)

  test('rich text in a body context mostly takes the plain path', () => {
    let plain = 0
    fc.assert(
      fc.property(richArbitrary, (html) => {
        check(html, {})
        if (engine.plain) plain++
      }),
      { numRuns: NUM_RUNS },
    )
    // The generator ends the plain path often (tables, nesting); a regression
    // that never sets it would show here.
    expect(plain).toBeGreaterThan(NUM_RUNS / 4)
  }, 60_000)

  test('small maxDepth', () => {
    fc.assert(
      fc.property(fc.oneof(htmlArbitrary, richArbitrary), fc.integer({ min: 0, max: 4 }), (html, maxDepth) => {
        check(html, { maxDepth })
      }),
      { numRuns: NUM_RUNS / 4 },
    )
  })

  test('stats', () => {
    // Not an assertion on rates, just visibility (FC_RUNS=... to scale).
    console.log(`round trip: ${stats.runs} runs, ${stats.plain} plain, ${stats.multi} needed > 1 round, ${stats.gaveUp} gave up`)
    expect(stats.runs).toBeGreaterThan(0)
  })
})

describe('plain flag', () => {
  const ser = new Serializer()
  const reparser = new TreeBuilder()
  const matcher = new TreeMatcher()
  const plain = (html: string, context = 'body') => {
    const t = b.parseFragment(html, context, { sanitizer: parserSanitizer({ removeElements: [] }, false) })
    const out = ser.serialize(t, { sanitize: true, context })
    // Soundness, every time.
    if (ser.plain) expect(matcher.matches(t, ser.log, ser.logLen, reparser.parseFragment(out, context)), out).toBe(true)
    return ser.plain
  }

  test('set for rich text in body and div', () => {
    for (const html of ['', 'text', '<p>a <b>b</b> <a href="x">c</a></p>', '<ul><li>a<li>b</ul>', '<ol><li><p>x</p></li></ol>',
      '<h1>t</h1><p>x</p>', '<dl><dt>a<dd>b</dl>', '<pre>\n\nx</pre>', '<pre>x\ny</pre>', '<b><b>x</b></b>', '<p>a<br>b<img src=x></p>',
      '<blockquote><p>q</p></blockquote>', '<ruby>a<rt>b</rt></ruby>', '<x-custom>x</x-custom>', '<!--c-->x', '<hr>']) {
      expect(plain(html), html).toBe(true)
      expect(plain(html, 'div'), html).toBe(true)
    }
  })

  test('not set where a reparse could differ', () => {
    for (const html of [
      '<table><td>x</table>', '<select><option>x</select>', '<form>x</form>', '<svg></svg>', '<math></math>',
      '<template>x</template>', '<textarea>x</textarea>', '<noscript>x</noscript>', '<button>x</button>',
      '<b><b><b>x</b></b></b>', '<option>a<option>b',
    ]) {
      const t = b.parseFragment(html, 'body')
      ser.serialize(t, { sanitize: true, context: 'body' })
      expect(ser.plain, html).toBe(false)
    }
    // Nesting the parser only builds with replaced elements (redirection).
    for (const [html, replaced] of [
      ['<li>a<ul><li>b</ul>', 'ul'], ['<dd>a<dl><dt>b</dl>', 'dl'], ['<h1>a<div><h2>b</h2></div></h1>', 'div'],
      ['<p>a<button><div>b</div></button>', 'button'], ['<ruby><rt>a<span><rp>b', 'span'],
    ] as const) {
      const t = b.parseFragment(html, 'body', { sanitizer: parserSanitizer({ replaceWithChildrenElements: [replaced] }, false) })
      const out = ser.serialize(t, { sanitize: true, context: 'body' })
      expect(ser.plain, `${html} -> ${out}`).toBe(false)
      expect(matcher.matches(t, ser.log, ser.logLen, reparser.parseFragment(out, 'body')), out).toBe(false)
    }
    // Contexts other than body and div, and no context.
    for (const context of ['p', 'li', 'span', 'template', 'svg g']) expect(plain('x', context), context).toBe(false)
    ser.serialize(b.parseFragment('x'), { sanitize: true })
    expect(ser.plain).toBe(false)
  })

  test('trees only DOM edits or sanitizer redirection build', () => {
    // p in p: the second <p> would close the first.
    const t = b.parseFragment('<p>a<span>b</span></p>', 'body', { sanitizer: parserSanitizer({ replaceWithChildrenElements: ['span'] }, false) })
    expect(ser.serialize(t, { sanitize: true, context: 'body' })).toBe('<p>ab</p>')
    expect(ser.plain).toBe(true)
    // A div replaced inside a p: its children stay in the p.
    const u = b.parseFragment('<p>a</p><div><p>b</p></div>', 'body', { sanitizer: parserSanitizer({ replaceWithChildrenElements: ['div'] }, false) })
    expect(ser.serialize(u, { sanitize: true, context: 'body' })).toBe('<p>a</p><p>b</p>')
    expect(ser.plain).toBe(true)
    // Text starting with LF reaching a <pre> only after a dropped first child.
    const v = b.parseFragment('<pre><span></span>\nx</pre>', 'body')
    const span = v.firstChild[v.firstChild[v.root]!]!
    v.flags[span] = v.flags[span]! | NodeFlag.SANITIZE_REMOVE
    expect(ser.serialize(v, { sanitize: true, context: 'body' })).toBe('<pre>\nx</pre>')
    expect(ser.plain).toBe(false)
    // U+0000 in text.
    const w = b.parseFragment('<p>ab</p>', 'body')
    const text = w.firstChild[w.firstChild[w.root]!]!
    const s = w.pushString('a\0b')
    w.a[text] = s
    w.b[text] = s + 3
    w.flags[text] = w.flags[text]! | NodeFlag.DATA_IN_BUF
    expect(ser.serialize(w, { sanitize: true, context: 'body' })).toBe('<p>a\0b</p>')
    expect(ser.plain).toBe(false)
  })
})

describe('fixpoint', () => {
  test('a mismatching output is sanitized again', () => {
    const sanitizer = parserSanitizer({ replaceWithChildrenElements: ['table'] }, true)
    expect(engine.sanitize('<table>x<tr><td>y', { sanitizer })).toBe('xy')
    // The second round's output is plain.
    expect(engine.rounds).toBe(2)
  })

  test("no stable output: ''", () => {
    const sanitizer = parserSanitizer({ replaceWithChildrenElements: ['tbody'] }, true)
    expect(engine.sanitize('<table><tr><td>x', { sanitizer })).toBe('')
    expect(engine.gaveUp).toBe(true)
  })

  test("script contexts: ''", () => {
    expect(engine.sanitize('x', { context: 'script' })).toBe('')
    expect(engine.sanitize('x', { context: 'svg script' })).toBe('')
    expect(engine.rounds).toBe(0)
  })

  test('default context is body; the default config is the safe default', () => {
    expect(engine.sanitize('<p onclick=x()>a<script>alert(1)</script></p>')).toBe('<p>a</p>')
    expect(engine.plain).toBe(true)
    expect(engine.sanitize('<frameset>')).toBe('')
  })
})

// ---- mXSS regressions ----
//
// Known DOMPurify / sanitizer mutation XSS patterns: namespace confusion
// (svg/math with style, mglyph, malignmark, annotation-xml, integration
// points), noscript, raw text and RCDATA ends inside attributes and
// comments, table foster parenting, nested forms, </p> and </br> tricks,
// comment and CDATA tricks, deep nesting. Each must come out verified,
// idempotent, and with nothing executable in the reparse (both scripting
// modes, and as a body or div child).

const MXSS = [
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

const JS_URL = /^[\0- ]*j[\t\n\r]*a[\t\n\r]*v[\t\n\r]*a[\t\n\r]*s[\t\n\r]*c[\t\n\r]*r[\t\n\r]*i[\t\n\r]*p[\t\n\r]*t[\t\n\r]*:/i
const DANGEROUS = new Set(['script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'style', 'base', 'link', 'meta',
  'noscript', 'noembed', 'noframes', 'xmp', 'plaintext', 'template'])

/** Problems in a tree: dangerous elements, event handlers, javascript: URLs, srcdoc. */
function executable(t: Tree): string[] {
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

describe('mXSS regressions (default config)', () => {
  for (const html of MXSS) {
    test(JSON.stringify(html.length > 100 ? html.slice(0, 60) + '…' + html.slice(-40) : html), () => {
      for (const context of ['body', 'div']) {
        for (const scripting of [true, false]) {
          const out = engine.sanitizeChecked(html, { context, scripting })
          expect(engine.verified, out).toBe(true)
          expect(engine.sanitize(out, { context, scripting }), 'idempotent').toBe(out)
          // A browser reparsing the output, either scripting mode, in either context.
          for (const reparseScripting of [true, false]) {
            for (const reparseContext of ['body', 'div']) {
              const t = b.parseFragment(out, reparseContext, { scripting: reparseScripting })
              expect(executable(t), `${JSON.stringify(out)} (${reparseContext}, scripting ${reparseScripting})`).toEqual([])
            }
          }
          expect(out).not.toMatch(/<(script|style|iframe|img[^>]*onerror)/i)
        }
      }
    })
  }
})
