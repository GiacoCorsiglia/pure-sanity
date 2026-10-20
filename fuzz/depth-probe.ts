// Depth probe: how real browsers restructure very deep trees, which the spec
// parses at any depth. The sanitizer's maxDepth default depends on it
// (docs/ARCHITECTURE.md, "Memory", policy 4).
//
//   node --experimental-strip-types fuzz/depth-probe.ts [--browsers chromium] [--depths 510,511,512,513,600,1000,10000]
//
// For each construct and depth N it parses N nested elements (innerHTML on a
// detached <div>, and a full document via DOMParser), then reports the
// deepest element, the depth where elements stop nesting, and whether the
// tree differs from ours.

import { parseArgs } from 'node:util'
import { chromium, firefox, webkit, type BrowserType } from 'playwright'
import { parseDocument, parseFragment } from '../src/parser-entry.ts'
import { NodeKind, type Tree } from '../src/tree/index.ts'

const { values: opts } = parseArgs({
  options: {
    browsers: { type: 'string', default: 'chromium' },
    depths: { type: 'string', default: '510,511,512,513,514,600,1000,10000' },
  },
})
const ENGINES: Record<string, BrowserType> = { chromium, firefox, webkit }

const CONSTRUCTS: Record<string, (n: number) => string> = {
  div: (n) => '<div>'.repeat(n) + 'x',
  'div + text': (n) => '<div>a'.repeat(n) + 'x',
  'b (formatting)': (n) => '<b>'.repeat(n) + 'x',
  'b + </b> at end': (n) => '<b>'.repeat(n) + 'x' + '</b>'.repeat(n) + 'y',
  'span + div + p': (n) => '<span><div><p>'.repeat(Math.ceil(n / 3)) + 'x',
  'table/tr/td': (n) => '<table><tr><td>'.repeat(Math.ceil(n / 4)) + 'x',
  'svg g': (n) => '<svg>' + '<g>'.repeat(n - 1) + 'x',
  'math mrow': (n) => '<math>' + '<mrow>'.repeat(n - 1) + 'x',
  'div then sibling': (n) => '<div>'.repeat(n) + '<p>1</p><p>2</p>',
}

// In the page: per-depth element counts and max depth (iteratively).
function measure(inputs: string[], whole: boolean): { maxDepth: number; deepest: string; widthByDepth: number[] }[] {
  return inputs.map((html) => {
    let root: Node
    if (whole) {
      root = new DOMParser().parseFromString(html, 'text/html')
    } else {
      const div = document.createElement('div')
      div.innerHTML = html
      root = div
    }
    const width: number[] = []
    let maxDepth = 0
    let deepest = ''
    const stack: [Node, number][] = [[root, 0]]
    while (stack.length) {
      const [n, d] = stack.pop()!
      for (let c = n.firstChild; c; c = c.nextSibling) {
        if (c.nodeType !== 1) continue
        width[d] = (width[d] ?? 0) + 1
        if (d + 1 > maxDepth) {
          maxDepth = d + 1
          deepest = (c as Element).localName
        }
        stack.push([c, d + 1])
      }
    }
    return { maxDepth, deepest, widthByDepth: width }
  })
}

function oursMeasure(t: Tree): { maxDepth: number; widthByDepth: number[] } {
  const width: number[] = []
  let maxDepth = 0
  const stack: number[] = [t.root, 0]
  while (stack.length) {
    const d = stack.pop()!
    const n = stack.pop()!
    for (let c = t.firstChild[n]!; c !== 0; c = t.nextSibling[c]!) {
      if (t.kind[c] !== NodeKind.ELEMENT) continue
      width[d] = (width[d] ?? 0) + 1
      maxDepth = Math.max(maxDepth, d + 1)
      stack.push(c, d + 1)
    }
  }
  return { maxDepth, widthByDepth: width }
}

/** Depths (0-based levels under the root) where the number of elements changes. */
function profile(width: number[]): string {
  const parts: string[] = []
  let start = 0
  for (let d = 1; d <= width.length; d++) {
    if (d === width.length || width[d] !== width[start]) {
      parts.push(start === d - 1 ? `L${start}:${width[start]}` : `L${start}-${d - 1}:${width[start]}`)
      start = d
    }
  }
  return parts.join(' ')
}

const depths = opts.depths.split(',').map(Number)
for (const name of opts.browsers.split(',')) {
  const browser = await ENGINES[name]!.launch()
  const page = await browser.newPage()
  await page.setContent('<!doctype html>')
  await page.evaluate(`globalThis.measure = ${measure.toString()}`)
  console.log(`# ${name} ${browser.version()}`)
  for (const whole of [false, true]) {
    console.log(`\n## ${whole ? 'document (DOMParser)' : 'fragment (innerHTML on a div)'}`)
    for (const [cname, make] of Object.entries(CONSTRUCTS)) {
      const inputs = depths.map(make)
      const got = await page.evaluate(([i, w]) => measure(i, w), [inputs, whole] as const)
      for (const [k, n] of depths.entries()) {
        const g = got[k]!
        const t = whole ? parseDocument(inputs[k]!) : parseFragment(inputs[k]!)
        const o = oursMeasure(t)
        const same = profile(g.widthByDepth) === profile(o.widthByDepth)
        console.log(
          `${cname.padEnd(18)} N=${String(n).padEnd(6)} ${name}: max depth ${String(g.maxDepth).padEnd(6)} (deepest <${g.deepest}>)  ours: ${String(o.maxDepth).padEnd(6)} ${same ? 'same shape' : `\n    ${name}: ${profile(g.widthByDepth)}\n    ours:   ${profile(o.widthByDepth)}`}`,
        )
      }
    }
  }
  await browser.close()
}
