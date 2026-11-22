// How should the serializer build its output string? Same walk and escaping,
// four sinks:
//   +=        string concatenation (V8 ropes, flattened once at the end)
//   join      push pieces into an array, join('') at the end
//   u16+fcc   copy code units into a reused Uint16Array, String.fromCharCode
//             in 8 Ki chunks at the end
//   u16+td    the same buffer, decoded with TextDecoder('utf-16le')
//   node src/implementation/serialize/emit.bench.ts   (or pnpm bench:impl)
// An implementation benchmark (docs/BENCHMARKING.md). Results are in
// docs/FINDINGS.md ("The output buffer").

import { parseFragment } from '../parser.ts'
import { ATTR_STRIDE, ATTR_VALUE_IN_BUF, NodeFlag, NodeKind, type Tree } from '../tree/arena.ts'
import { TAG_NAMES } from '../tokenizer/tag-ids.ts'
import { CORPUS } from '../../../bench/corpus.ts'

const ESC: Record<number, string> = { 0x26: '&amp;', 0xa0: '&nbsp;', 0x3c: '&lt;', 0x3e: '&gt;', 0x22: '&quot;' }
const needsEsc = (c: number, attr: boolean) => c === 0x26 || c === 0x3c || c === 0x3e || c === 0xa0 || (attr && c === 0x22)

// Children of the root in document order, with end tags, as a flat event
// list computed once, so every sink sees the same walk: >0 start tag, <0 end
// tag, text nodes as themselves (kind tells them apart).
function events(t: Tree): Int32Array {
  const ev: number[] = []
  const stack: number[] = []
  let n = t.firstChild[t.root]!
  for (;;) {
    if (n === 0) {
      if (stack.length === 0) break
      const e = stack.pop()!
      ev.push(-e)
      n = t.nextSibling[e]!
      continue
    }
    ev.push(n)
    if (t.kind[n] === NodeKind.ELEMENT && t.firstChild[n] !== 0) {
      stack.push(n)
      n = t.firstChild[n]!
    } else {
      if (t.kind[n] === NodeKind.ELEMENT) ev.push(-n)
      n = t.nextSibling[n]!
    }
  }
  return Int32Array.from(ev)
}

function viaConcat(t: Tree, ev: Int32Array): string {
  const input = t.input
  let out = ''
  const esc = (s: number, e: number, inBuf: boolean, attr: boolean) => {
    if (inBuf) {
      const str = t.str(s, e, true)
      for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i)
        out += needsEsc(c, attr) ? ESC[c]! : str[i]!
      }
      return
    }
    let run = s
    for (let i = s; i < e; i++) {
      const c = input.charCodeAt(i)
      if (c > 0xa0 || !needsEsc(c, attr)) continue
      if (i > run) out += input.slice(run, i)
      out += ESC[c]!
      run = i + 1
    }
    if (e > run) out += input.slice(run, e)
  }
  for (let k = 0; k < ev.length; k++) {
    const n = ev[k]!
    if (n < 0) {
      out += '</' + TAG_NAMES[t.tag[-n]!]! + '>'
      continue
    }
    if (t.kind[n] === NodeKind.TEXT) {
      esc(t.a[n]!, t.b[n]!, (t.flags[n]! & NodeFlag.DATA_IN_BUF) !== 0, false)
      continue
    }
    out += '<' + TAG_NAMES[t.tag[n]!]!
    for (let i = t.a[n]!; i < t.b[n]!; i++) {
      const r = i * ATTR_STRIDE
      out += ' ' + t.str(t.attrs[r]!, t.attrs[r + 1]!, false) + '="'
      esc(t.attrs[r + 2]!, t.attrs[r + 3]!, (t.attrs[r + 4]! & ATTR_VALUE_IN_BUF) !== 0, true)
      out += '"'
    }
    out += '>'
  }
  return out
}

function viaJoin(t: Tree, ev: Int32Array): string {
  const input = t.input
  const out: string[] = []
  const esc = (s: number, e: number, inBuf: boolean, attr: boolean) => {
    if (inBuf) {
      const str = t.str(s, e, true)
      for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i)
        out.push(needsEsc(c, attr) ? ESC[c]! : str[i]!)
      }
      return
    }
    let run = s
    for (let i = s; i < e; i++) {
      const c = input.charCodeAt(i)
      if (c > 0xa0 || !needsEsc(c, attr)) continue
      if (i > run) out.push(input.slice(run, i))
      out.push(ESC[c]!)
      run = i + 1
    }
    if (e > run) out.push(input.slice(run, e))
  }
  for (let k = 0; k < ev.length; k++) {
    const n = ev[k]!
    if (n < 0) {
      out.push('</', TAG_NAMES[t.tag[-n]!]!, '>')
      continue
    }
    if (t.kind[n] === NodeKind.TEXT) {
      esc(t.a[n]!, t.b[n]!, (t.flags[n]! & NodeFlag.DATA_IN_BUF) !== 0, false)
      continue
    }
    out.push('<', TAG_NAMES[t.tag[n]!]!)
    for (let i = t.a[n]!; i < t.b[n]!; i++) {
      const r = i * ATTR_STRIDE
      out.push(' ', t.str(t.attrs[r]!, t.attrs[r + 1]!, false), '="')
      esc(t.attrs[r + 2]!, t.attrs[r + 3]!, (t.attrs[r + 4]! & ATTR_VALUE_IN_BUF) !== 0, true)
      out.push('"')
    }
    out.push('>')
  }
  return out.join('')
}

let buf = new Uint16Array(1 << 16)
const decoder = new TextDecoder('utf-16le', { ignoreBOM: true })

function viaBuffer(t: Tree, ev: Int32Array, decode: boolean): string {
  const input = t.input
  let len = 0
  const reserve = (n: number) => {
    if (len + n <= buf.length) return
    let size = buf.length * 2
    while (size < len + n) size *= 2
    const g = new Uint16Array(size)
    g.set(buf.subarray(0, len))
    buf = g
  }
  const lit = (s: string) => {
    reserve(s.length)
    for (let i = 0; i < s.length; i++) buf[len++] = s.charCodeAt(i)
  }
  const esc = (s: number, e: number, inBuf: boolean, attr: boolean) => {
    reserve((e - s) * 6)
    const ch = t.chars
    for (let i = s; i < e; i++) {
      const c = inBuf ? ch[i]! : input.charCodeAt(i)
      if (c <= 0xa0 && needsEsc(c, attr)) lit(ESC[c]!)
      else buf[len++] = c
    }
  }
  for (let k = 0; k < ev.length; k++) {
    const n = ev[k]!
    if (n < 0) {
      lit('</')
      lit(TAG_NAMES[t.tag[-n]!]!)
      lit('>')
      continue
    }
    if (t.kind[n] === NodeKind.TEXT) {
      esc(t.a[n]!, t.b[n]!, (t.flags[n]! & NodeFlag.DATA_IN_BUF) !== 0, false)
      continue
    }
    lit('<')
    lit(TAG_NAMES[t.tag[n]!]!)
    for (let i = t.a[n]!; i < t.b[n]!; i++) {
      const r = i * ATTR_STRIDE
      lit(' ')
      esc(t.attrs[r]!, t.attrs[r + 1]!, false, false)
      lit('="')
      esc(t.attrs[r + 2]!, t.attrs[r + 3]!, (t.attrs[r + 4]! & ATTR_VALUE_IN_BUF) !== 0, true)
      lit('"')
    }
    lit('>')
  }
  if (decode) return decoder.decode(buf.subarray(0, len))
  let out = ''
  for (let i = 0; i < len; i += 8192) {
    out += String.fromCharCode.apply(null, buf.subarray(i, Math.min(len, i + 8192)) as unknown as number[])
  }
  return out
}

const SINKS: Record<string, (t: Tree, ev: Int32Array) => string> = {
  '+=': viaConcat,
  join: viaJoin,
  'u16+fcc': (t, ev) => viaBuffer(t, ev, false),
  'u16+td': (t, ev) => viaBuffer(t, ev, true),
}

for (const { name, html } of CORPUS) {
  const t = parseFragment(html)
  const ev = events(t)
  const ref = viaConcat(t, ev)
  console.log(`\n## ${name} (${(html.length / 1024).toFixed(1)} KB)`)
  for (const [sink, fn] of Object.entries(SINKS)) {
    if (fn(t, ev) !== ref) throw new Error(`${sink} disagrees`)
    // Flatten, as a caller using the string would.
    const run = () => fn(t, ev).charCodeAt(0)
    for (let i = 0; i < 200; i++) run()
    let n = 0
    const t0 = performance.now()
    while (performance.now() - t0 < 700 && n < 200_000) {
      run()
      n++
    }
    const us = ((performance.now() - t0) / n) * 1000
    console.log(`${sink.padEnd(10)} ${us.toFixed(2).padStart(10)} µs/op ${(html.length / us).toFixed(0).padStart(6)} MB/s`)
  }
}
