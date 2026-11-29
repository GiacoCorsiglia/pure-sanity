// Implementation tests for tree construction's parser sanitizer and node
// budget (docs/REWRITE.md, M2), written against docs/FINDINGS.md §1 and
// docs/SPEC.md "Hostile input protection".
import { decodeText } from './canon.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import fc from 'fast-check'
import { fcParams, htmlArbitrary } from '../../../test/support/arbitraries.ts'
import { KEEP, type ParserSanitizer, REMOVE, REPLACE, TreeBuilder } from './builder.ts'
import { TEMPLATE } from './tags.ts'
import { COMMENT, DOCTYPE, ELEMENT, NodeBudgetError, NS_HTML, NS_MATH, NS_SVG, PI, TEXT, type Tree } from './tree.ts'

// A copy of src/implementation/html.observe.ts's dump: code under src/ may not import *.observe.ts
// modules (test/meta/wiring.test.ts), and contract code may not reach the arena.

const ATTR_PREFIX = ['', 'xlink ', 'xml ', 'xmlns ']

function attrLines(t: Tree, n: number, pad: string, out: string[]): void {
  const attrs: [string, string][] = []
  for (let i = t.attrStart(n), e = i + t.attrLength(n); i < e; i++) {
    if (t.attrFlags(i) & 8 /* A_REMOVED */) continue
    attrs.push([ATTR_PREFIX[t.attrNs(i)] + t.attrLocalName(i), t.attrValue(i)])
  }
  attrs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  for (const [name, value] of attrs) out.push(`${pad}${name}="${value}"`)
}

/** The html5lib tree-construction dump (the `#document` format of the .dat tests) of `root`'s children (default: the tree's root). Iterative: any depth works. */
function dump(t: Tree, root = t.root): string {
  const lines: string[] = []
  // [node, depth] pairs; a node's children are pushed in reverse so the first pops first.
  const stack: number[] = []
  const pushChildren = (parent: number, depth: number): void => {
    const start = stack.length
    for (let c = t.lastChild(parent); c !== 0; c = t.prev(c)) stack.push(c, depth)
    void start
  }
  pushChildren(root, 0)
  while (stack.length > 0) {
    const depth = stack.pop()!
    const n = stack.pop()!
    const pad = `| ${'  '.repeat(depth)}`
    switch (t.kind(n)) {
      case DOCTYPE: {
        const i = t.d0(n)
        const name = t.strs[i] ?? ''
        const pub = t.strs[i + 1]
        const sys = t.strs[i + 2]
        lines.push(pub || sys ? `${pad}<!DOCTYPE ${name} "${pub ?? ''}" "${sys ?? ''}">` : `${pad}<!DOCTYPE ${name}>`)
        break
      }
      case COMMENT:
        lines.push(`${pad}<!-- ${text(t, n)} -->`)
        break
      case PI:
        lines.push(`${pad}<?${t.strs[t.d0(n)]} ${t.strs[t.d0(n) + 1]}?>`)
        break
      case TEXT: {
        // Adjacent text nodes (a sanitizing parse may leave them) dump as one.
        const p = t.prev(n)
        if (p !== 0 && t.kind(p) === TEXT) lines.push(lines.pop()!.slice(0, -1) + `${text(t, n)}"`)
        else lines.push(`${pad}"${text(t, n)}"`)
        break
      }
      case ELEMENT: {
        const ns = t.ns(n)
        const prefix = ns === NS_SVG ? 'svg ' : ns === NS_MATH ? 'math ' : ''
        lines.push(`${pad}<${prefix}${t.localName(n)}>`)
        const attrPad = `| ${'  '.repeat(depth + 1)}`
        attrLines(t, n, attrPad, lines)
        // Children go on the stack first, so the template contents (pushed last) come out first.
        pushChildren(n, depth + 1)
        if (ns === NS_HTML && t.is(n, TEMPLATE)) {
          pushChildren(t.contents(n), depth + 2)
          lines.push(`${attrPad}content`)
        }
        break
      }
    }
  }
  return lines.join('\n')
}

const builder = new TreeBuilder()

/** A parser sanitizer from lists: elements removed or replaced (HTML only, by name), attributes removed (by name). */
function lists(opts: { remove?: string[]; replace?: string[]; dropAttrs?: string[]; comments?: boolean }): ParserSanitizer {
  const remove = new Set(opts.remove ?? [])
  const replace = new Set(opts.replace ?? [])
  const drop = new Set(opts.dropAttrs ?? [])
  return {
    element: (t, n) => {
      const name = t.localName(n)
      return remove.has(name) ? REMOVE : replace.has(name) ? REPLACE : KEEP
    },
    attribute: (t, _n, i) => !drop.has(t.attrLocalName(i)),
    comments: opts.comments ?? true,
    processingInstruction: () => true,
  }
}

function parse(html: string, sanitizer: ParserSanitizer | null = null, context = 'body'): string {
  try {
    return dump(builder.parseFragment(html, NS_HTML, context, { scripting: true, sanitizer }))
  } finally {
    builder.release()
  }
}

// ---- A tree as objects, to edit an unsanitized parse ----

type Node = { text: string } | { comment: string } | { name: string; ns: number; attrs: string; children: Node[] }

function toObjects(t: Tree, parent: number): Node[] {
  const out: Node[] = []
  for (let c = t.firstChild(parent); c !== 0; c = t.next(c)) {
    const k = t.kind(c)
    if (k === TEXT) out.push({ text: text(t, c) })
    else if (k === COMMENT) out.push({ comment: text(t, c) })
    else if (k === ELEMENT) {
      const attrs: string[] = []
      for (let i = t.attrStart(c), e = i + t.attrLength(c); i < e; i++) attrs.push(`${t.attrLocalName(i)}=${t.attrValue(i)}`)
      // Template contents aren't compared here: the generated markup can make them, so keep them in the children.
      const kids = toObjects(t, c)
      if (t.ns(c) === NS_HTML && t.localName(c) === 'template') kids.unshift({ name: '#content', ns: 0, attrs: '', children: toObjects(t, t.contents(c)) })
      out.push({ name: t.localName(c), ns: t.ns(c), attrs: attrs.sort().join(' '), children: kids })
    }
  }
  return out
}

/** `nodes` with HTML elements named `name` unwrapped (or deleted), and adjacent text merged. */
function edit(nodes: Node[], name: string, mode: 'unwrap' | 'delete'): Node[] {
  const out: Node[] = []
  const add = (n: Node): void => {
    const last = out[out.length - 1]
    if ('text' in n && last !== undefined && 'text' in last) out[out.length - 1] = { text: last.text + n.text }
    else out.push(n)
  }
  for (const n of nodes) {
    if ('name' in n && n.ns === NS_HTML && n.name === name) {
      if (mode === 'unwrap') for (const c of edit(n.children, name, mode)) add(c)
    } else if ('name' in n) add({ ...n, children: edit(n.children, name, mode) })
    else add(n)
  }
  return out
}

function objects(html: string, sanitizer: ParserSanitizer | null): Node[] {
  try {
    const t = builder.parseFragment(html, NS_HTML, 'body', { scripting: true, sanitizer })
    return edit(toObjects(t, t.root), '#none', 'unwrap')
  } finally {
    builder.release()
  }
}

describe('parser sanitizer', () => {
  test('a removed element is still created and pushed: what follows parses as without the sanitizer', () => {
    // The table still makes "x" foster parented and the rows table rows; none of it is inserted.
    assert.equal(parse('<table>x<tr><td>a</td></tr></table>b', lists({ remove: ['table'] })), '| "xb"')
    assert.equal(parse('<table>x<tr><td>a</td></tr></table>b'), '| "x"\n| <table>\n|   <tbody>\n|     <tr>\n|       <td>\n|         "a"\n| "b"')
    // A removed <svg> still makes its content foreign: <p> breaks out, <title> stays SVG.
    assert.equal(parse('<svg><title><p>a</p></title></svg>c', lists({ remove: ['svg'] })), '| "c"')
  })

  test("a replaced element's children go where it would have been", () => {
    assert.equal(parse('<div>a<span>b</span>c</div>', lists({ replace: ['span'] })), '| <div>\n|   "abc"')
    // The div would have closed the p, so "b" lands in the body, and "c" merges with it.
    assert.equal(parse('<p>a<div>b</div>c', lists({ replace: ['div'] })), '| <p>\n|   "a"\n| "bc"')
  })

  test('replacing elements during the parse differs from unwrapping after it (FINDINGS §1)', () => {
    const html = '<b><div><section>Text</b>after'
    const sanitized = edit(objects(html, lists({ replace: ['div', 'section'] })), '#none', 'unwrap')
    const after = edit(edit(objects(html, null), 'div', 'unwrap'), 'section', 'unwrap')
    assert.notDeepEqual(sanitized, after)
    // "Text" goes where the section would be, inside the <b>; each of the adoption agency's two
    // outer iterations makes an empty <b> where the replaced furthest block would be; "after" lands
    // where the section (now redirected to the body) would be.
    assert.equal(parse(html, lists({ replace: ['div', 'section'] })), '| <b>\n|   "Text"\n| <b>\n| <b>\n| "after"')
  })

  for (const name of ['span', 'b', 'a', 'nobr', 'x-unknown']) {
    test(`replacing ${name} with its children equals unwrapping it after an unsanitized parse`, () => {
      fc.assert(
        fc.property(htmlArbitrary, (html) => {
          const input = html.replace(/<(\/?)span\b/g, `<$1${name}`)
          assert.deepEqual(objects(input, lists({ replace: [name] })), edit(objects(input, null), name, 'unwrap'))
        }),
        fcParams(300),
      )
    })
  }

  for (const name of ['span', 'b', 'img', 'br']) {
    test(`removing ${name} equals deleting it after an unsanitized parse`, () => {
      fc.assert(
        fc.property(htmlArbitrary, (html) => {
          const input = html.replace(/<(\/?)span\b/g, `<$1${name}`)
          assert.deepEqual(objects(input, lists({ remove: [name] })), edit(objects(input, null), name, 'delete'))
        }),
        fcParams(300),
      )
    })
  }

  test('attributes are filtered at creation', () => {
    assert.equal(parse('<p id=a title=t>x', lists({ dropAttrs: ['id'] })), '| <p>\n|   title="t"\n|   "x"')
  })

  test("Noah's Ark compares the parsed attributes, removed ones included", () => {
    // Parsed, the four <b>s are x=1, x=2, x=1, x=1: no three match, so all four reopen after </div>.
    const html = '<div><b x=1><b x=2><b x=1><b x=1></div>t'
    const reopened = (s: string) => (s.match(/<b>/g) ?? []).length
    assert.equal(reopened(parse(html)), 8)
    assert.equal(reopened(parse(html, lists({ dropAttrs: ['x'] }))), 8)
    // Four identical ones: the earliest is dropped from the list, so three reopen.
    assert.equal(reopened(parse('<div><b><b><b><b></div>t', lists({ dropAttrs: ['x'] }))), 7)
  })

  test('<html> and <body> attribute merging filters the attributes it adds', () => {
    const san = lists({ dropAttrs: ['onclick'] })
    assert.equal(
      dump(builder.parseDocument('<body a=1><body b=2 onclick=x a=3>', { scripting: true, sanitizer: san }, () => 0))
        .split('\n')
        .filter((l) => l.includes('='))
        .join('\n'),
      '|     a="1"\n|     b="2"',
    )
    builder.release()
  })

  test('comments are dropped when the config has none', () => {
    assert.equal(parse('a<!--c-->b', lists({ comments: false })), '| "ab"')
    assert.equal(parse('a<!--c-->b'), '| "a"\n| <!-- c -->\n| "b"')
  })

  test('the ancestor guard does not walk the parent chain on every insertion', () => {
    const html = '<div>'.repeat(100_000) + 'x'
    const t0 = performance.now()
    builder.parseFragment(html, NS_HTML, 'body', { scripting: true, sanitizer: lists({ replace: ['span'] }) })
    builder.release()
    assert.ok(performance.now() - t0 < 2000, 'took too long')
  })
})

describe('node budget', () => {
  const count = (html: string, context = 'body'): number => {
    try {
      return builder.parseFragment(html, NS_HTML, context, { scripting: true }).count - 1
    } finally {
      builder.release()
    }
  }

  test('the fragment scaffolding is the root, the context element and the html element (and template contents)', () => {
    assert.equal(count(''), 3)
    assert.equal(count('', 'template'), 4)
  })

  test('every node created counts: text, comments, elements, template contents', () => {
    assert.equal(count('a'), 4)
    assert.equal(count('a<!--c-->b'), 6)
    assert.equal(count('<p>x</p>'), 5)
    assert.equal(count('<template>x</template>'), 6)
  })

  test("the formatting elements' clones count", () => {
    // <b>, <p>, the clone of <b> the adoption agency makes inside <p>, and two text nodes.
    assert.equal(count('<b>x<p>y</b>z'), 3 + 6)
  })

  test('the option clones that fill <selectedcontent> count', () => {
    // select, button, selectedcontent, option, its text, and the clone of the text.
    assert.equal(count('<select><button><selectedcontent></selectedcontent></button><option>x</option></select>'), 3 + 6)
  })

  test('a parse that would pass 16 n + 1024 nodes throws NodeBudgetError', () => {
    const n = 500
    const html = '<div>' + Array.from({ length: n }, (_, i) => `<b c=${i}>`).join('') + '</div>' + '<div>x</div>'.repeat(n)
    assert.throws(() => builder.parseFragment(html, NS_HTML, 'body', { scripting: true }), NodeBudgetError)
    builder.release()
    // Within the budget, a parse with the same builder still works.
    assert.equal(parse('<p>ok'), '| <p>\n|   "ok"')
    // Unbounded (the parser interface): no limit.
    assert.ok(builder.parseFragment(html, NS_HTML, 'body', { scripting: true, unbounded: true }).count > 16 * html.length + 1024)
    builder.release()
  })
})

// The select steps' ancestry memo, the quiet adoption-agency moves and the
// resumed marker searches (docs/DESIGN.md, D5 and "Content patching") are
// shortcuts: these trees are the ones the full walks gave.
const SHORTCUTS: [string, string][] = [
  [
    '<select><button><selectedcontent></selectedcontent></button><option selected><a><p>x</a>y<option>z',
    '| <select>\n|   <button>\n|     <selectedcontent>\n|       <a>\n|       <p>\n|         <a>\n|           "x"\n|         "y"\n|   <option>\n|     selected=""\n|     <a>\n|     <p>\n|       <a>\n|         "x"\n|       "y"\n|   <option>\n|     "z"',
  ],
  [
    '<p>x</p><template for=a></template><?marker name="a"><template for=a>t</template>',
    '| <p>\n|   "x"\n| <template>\n|   for="a"\n|   content\n| "t"\n| <template>\n|   for="a"\n|   content',
  ],
  [
    '<div><?start name="a">o<?end></div><template for=a>q</template><template for=a>r</template><div><?marker name="a"></div><template for=a>s</template>',
    '| <div>\n|   "q"\n| <template>\n|   for="a"\n|   content\n| <template>\n|   for="a"\n|   content\n|     "r"\n| <div>\n|   "s"\n| <template>\n|   for="a"\n|   content',
  ],
  [
    '<select><div><option>a</div><div><option selected>b<b><p>c</b></option><option>d',
    '| <select>\n|   <div>\n|     <option>\n|       "a"\n|   <div>\n|     <option>\n|       selected=""\n|       "b"\n|       <b>\n|       <p>\n|         <b>\n|           "c"\n|     <option>\n|       "d"',
  ],
]

test('select and content-patching shortcuts give the trees the full walks give', () => {
  for (const [html, tree] of SHORTCUTS) assert.equal(parse(html), tree, html)
})

/** A text, comment or processing instruction node's data, decoded. */
function text(t: Tree, n: number): string {
  const s = t.dataSrc(n)
  return t.dataRaw(n) ? decodeText(s, t.dataFrom(n), t.dataTo(n)) : s.slice(t.dataFrom(n), t.dataTo(n))
}
