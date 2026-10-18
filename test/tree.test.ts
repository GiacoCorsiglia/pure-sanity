// Tree builder behavior the WPT suite doesn't cover: the arena API, memory
// shrink-back, deep trees, and spec features newer than the suite.

import { describe, expect, test } from 'vitest'
import { dumpTree } from '../src/tree-dump.ts'
import { NodeKind, TreeBuilder, dumpArena, toDom } from '../src/tree/index.ts'
import { parsePseudoAttrs } from '../src/tree/pseudo-attrs.ts'
import { loadSuite } from './support/dat.ts'

const frag = (html: string, context = 'div') => dumpArena(new TreeBuilder().parseFragment(html, context))

describe('arena dump and object conversion agree', () => {
  test('on every WPT input', () => {
    const b = new TreeBuilder()
    for (const c of loadSuite('tree-construction')) {
      const ctx = c.fields['document-fragment']
      const tree = ctx !== undefined ? b.parseFragment(c.fields.data ?? '', ctx) : b.parseDocument(c.fields.data ?? '')
      expect(dumpTree(toDom(tree)), c.id).toBe(dumpArena(tree))
    }
  })
})

describe('reuse', () => {
  test('a builder gives the same trees in any order', () => {
    const inputs = ['<p>a&amp;b<b>c</p>d', '<table>x<tr><td>y</table>', '<svg><path/></svg>', '']
    const fresh = inputs.map((h) => frag(h))
    const b = new TreeBuilder()
    for (let round = 0; round < 3; round++) {
      for (const [i, h] of inputs.entries()) expect(dumpArena(b.parseFragment(h, 'div'))).toBe(fresh[i])
    }
  })
})

describe('text', () => {
  test('adjacent runs merge into one text node, across decoded and verbatim data', () => {
    const t = new TreeBuilder().parseFragment('a&amp;b\r\nc&lt;d<table>e</table>f')
    const texts: string[] = []
    for (let n = t.firstChild[t.root]!; n !== 0; n = t.nextSibling[n]!) if (t.kind[n] === NodeKind.TEXT) texts.push(t.data(n))
    expect(texts).toEqual(['a&b\nc<de', 'f'])
  })
})

describe('memory', () => {
  test('an oversized arena is handed over, the builder shrinks back', () => {
    const b = new TreeBuilder({ retainBytes: 256 * 1024 })
    const small = b.byteSize()
    const huge = '<p class="a">x &amp; y</p>'.repeat(20000)
    const t = b.parseFragment(huge)
    expect(t.count).toBeGreaterThan(40000)
    expect(b.tree).not.toBe(t)
    expect(b.byteSize()).toBeLessThanOrEqual(small + 1024)
    // The handed-over tree stays intact while the builder parses something else.
    const before = dumpArena(t)
    b.parseFragment('<b>other</b>')
    expect(dumpArena(t)).toBe(before)
  })

  test('a tree under the limit is reused', () => {
    const b = new TreeBuilder()
    const t1 = b.parseFragment('<p>x</p>')
    const t2 = b.parseFragment('<p>y</p>')
    expect(t2).toBe(t1)
  })

  test('the tokenizer drops a large attribute set', () => {
    const b = new TreeBuilder({ retainBytes: 64 * 1024 })
    const attrs = Array.from({ length: 20000 }, (_, i) => `a${i}=${i}`).join(' ')
    b.parseFragment(`<div ${attrs}>`)
    expect(b.byteSize()).toBeLessThan(64 * 1024)
  })
})

describe('depth', () => {
  test('parses 100k nested elements exactly per spec', () => {
    const n = 100_000
    const t = new TreeBuilder().parseFragment('<div>'.repeat(n) + 'x')
    let depth = 0
    let node = t.root
    while (t.firstChild[node] !== 0 && t.kind[t.firstChild[node]!] === NodeKind.ELEMENT) {
      node = t.firstChild[node]!
      depth++
    }
    expect(depth).toBe(n)
    expect(t.data(t.firstChild[node]!)).toBe('x')
  })

  test('dumps deep trees without recursion', () => {
    // Indentation makes the dump quadratic in depth, so not 100k here.
    expect(frag('<div>'.repeat(5000) + 'x').split('\n')).toHaveLength(5001)
  })
})

describe('content patching (<template for>)', () => {
  test('a marker receives the template contents', () => {
    expect(frag('<div><?marker name="x"?></div><template for=x><b>hi</b></template>after')).toBe(
      ['| <div>', '|   <b>', '|     "hi"', '| <template>', '|   for="x"', '|   content', '| "after"'].join('\n'),
    )
  })

  test('start/end markers: the range is replaced and the markers removed', () => {
    expect(frag('<p><?start name="a"?>1<?start?>2<?end?>3<?end?>4</p><template for=a>X</template>')).toBe(
      ['| <p>', '|   "X"', '|   "4"', '| <template>', '|   for="a"', '|   content'].join('\n'),
    )
  })

  test('no match (pseudo-attribute values must be quoted): normal template contents', () => {
    expect(frag('<div><?marker name=x?></div><template for=x>t</template>')).toBe(
      ['| <div>', '|   <?marker name=x?>', '| <template>', '|   for="x"', '|   content', '|     "t"'].join('\n'),
    )
  })

  test('pseudo-attribute grammar', () => {
    expect(parsePseudoAttrs(` name="a&amp;b" x='1&#x41;' `)).toEqual(new Map([['name', 'a&b'], ['x', '1A']]))
    expect(parsePseudoAttrs('name=a')).toBeNull()
    expect(parsePseudoAttrs('name="a"x="b"')).toBeNull()
    expect(parsePseudoAttrs('name="a&nbsp;"')).toBeNull()
    expect(parsePseudoAttrs('a="1" a="2"')).toBeNull()
    expect(parsePseudoAttrs('')).toEqual(new Map())
  })
})
