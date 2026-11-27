// The html5lib tree-construction dump format (a `.dat` file's `#document`,
// and what parseHtmlFragment / parseHtmlDocument return), parsed into a
// small tree and written back, for the test-side normalizer and serializer.
// Test code only: written from the format, not from an implementation.

export type Namespace = 'html' | 'svg' | 'math'

export interface ElementNode {
  type: 'element'
  ns: Namespace
  name: string
  /** In dump order: `[name, value]`, the name as the dump writes it (`xlink href`). */
  attrs: [string, string][]
  children: DumpNode[]
  /** A template's contents (the dump's `content` line), HTML templates only. */
  content?: DumpNode[]
}
export interface TextNode {
  type: 'text'
  data: string
}
export interface CommentNode {
  type: 'comment'
  data: string
}
export interface PiNode {
  type: 'pi'
  target: string
  data: string
}
export interface DoctypeNode {
  type: 'doctype'
  /** Everything between `<!DOCTYPE ` and the final `>`. */
  raw: string
}
export type DumpNode = ElementNode | TextNode | CommentNode | PiNode | DoctypeNode

const NODE_START = '\n| '

/** The end of a value that runs to `terminator`, followed by the next line or the end. */
function endOf(s: string, from: number, terminator: string): number {
  let i = from
  for (;;) {
    const j = s.indexOf(terminator, i)
    if (j < 0) throw new Error(`dump: unterminated value at ${from}: ${JSON.stringify(s.slice(from - 10, from + 40))}`)
    const after = j + terminator.length
    if (after === s.length || s.startsWith(NODE_START, after)) return j
    i = j + 1
  }
}

/** An element line: `<name>`, ending at its line's end (an attribute line, even one named `<`, ends with `"`). */
function isTagLine(s: string, pos: number): boolean {
  const gt = s.indexOf('>', pos)
  if (gt < 0) return false
  const nl = s.indexOf('\n', pos)
  return nl < 0 ? gt === s.length - 1 : gt === nl - 1
}

/**
 * Whether the line at `pos` is an attribute of `owner` (one named `<?pi`, say)
 * rather than a node that looks like one: only while `owner` has no children
 * yet, and only when `="` comes before the line's first space.
 */
function isAttrLine(s: string, pos: number, owner: ElementNode | null | undefined): boolean {
  if (!owner || owner.children.length > 0 || owner.content) return false
  const eq = s.indexOf('="', pos)
  if (eq < 0) return false
  return !/\s/.test(s.slice(pos, eq))
}

/** Parses a dump into the root's children. */
export function parseDump(dump: string): DumpNode[] {
  const root: DumpNode[] = []
  if (dump === '') return root
  // stack[d] = the child list at depth d, and owner[d] the element that owns it (for attributes).
  const lists: DumpNode[][] = [root]
  const owners: (ElementNode | null)[] = [null]
  let pos = 0
  while (pos < dump.length) {
    if (!dump.startsWith('| ', pos)) throw new Error(`dump: expected "| " at ${pos}: ${JSON.stringify(dump.slice(pos, pos + 40))}`)
    pos += 2
    let indent = 0
    while (dump.charCodeAt(pos + indent) === 32) indent++
    if (indent % 2 !== 0) throw new Error(`dump: odd indentation at ${pos}`)
    const depth = indent / 2
    pos += indent
    let end: number
    const c = dump[pos]
    if (c === '"') {
      end = endOf(dump, pos + 1, '"')
      add(depth, { type: 'text', data: dump.slice(pos + 1, end) })
      end += 1
    } else if (dump.startsWith('<!-- ', pos)) {
      end = endOf(dump, pos + 5, ' -->')
      add(depth, { type: 'comment', data: dump.slice(pos + 5, end) })
      end += 4
    } else if (dump.startsWith('<!DOCTYPE ', pos)) {
      end = endOf(dump, pos + 10, '>')
      add(depth, { type: 'doctype', raw: dump.slice(pos + 10, end) })
      end += 1
    } else if (dump.startsWith('<?', pos) && !isAttrLine(dump, pos, owners[depth])) {
      end = endOf(dump, pos + 2, '?>')
      const body = dump.slice(pos + 2, end)
      const sp = body.indexOf(' ')
      add(depth, { type: 'pi', target: body.slice(0, sp), data: body.slice(sp + 1) })
      end += 2
    } else if (c === '<' && isTagLine(dump, pos)) {
      end = dump.indexOf('>', pos)
      const tag = dump.slice(pos + 1, end)
      let ns: Namespace = 'html'
      let name = tag
      if (tag.startsWith('svg ')) [ns, name] = ['svg', tag.slice(4)]
      else if (tag.startsWith('math ')) [ns, name] = ['math', tag.slice(5)]
      const el: ElementNode = { type: 'element', ns, name, attrs: [], children: [] }
      add(depth, el)
      lists[depth + 1] = el.children
      owners[depth + 1] = el
      lists.length = depth + 2
      owners.length = depth + 2
      end += 1
    } else if (dump.startsWith('content', pos) && (pos + 7 === dump.length || dump.startsWith(NODE_START, pos + 7))) {
      const el = owners[depth]
      if (!el) throw new Error(`dump: content without a template at ${pos}`)
      el.content = []
      lists[depth + 1] = el.content
      owners[depth + 1] = null
      lists.length = depth + 2
      owners.length = depth + 2
      end = pos + 7
    } else {
      // An attribute line: name="value".
      const eq = dump.indexOf('="', pos)
      const el = owners[depth]
      if (eq < 0 || !el) throw new Error(`dump: unexpected line at ${pos}: ${JSON.stringify(dump.slice(pos, pos + 40))}`)
      end = endOf(dump, eq + 2, '"')
      el.attrs.push([dump.slice(pos, eq), dump.slice(eq + 2, end)])
      end += 1
    }
    pos = end
    if (pos < dump.length) {
      if (!dump.startsWith('\n', pos)) throw new Error(`dump: expected a newline at ${pos}`)
      pos += 1
    }
  }
  return root

  function add(depth: number, node: DumpNode): void {
    const list = lists[depth]
    if (!list) throw new Error(`dump: node at depth ${depth} has no parent`)
    list.push(node)
    lists.length = depth + 1
    owners.length = depth + 1
  }
}

/** Writes nodes back in the dump format. Attributes are written in their order (sort them first if needed). */
export function writeDump(nodes: DumpNode[]): string {
  const lines: string[] = []
  const walk = (list: DumpNode[], depth: number): void => {
    const pad = `| ${'  '.repeat(depth)}`
    for (const n of list) {
      switch (n.type) {
        case 'text':
          lines.push(`${pad}"${n.data}"`)
          break
        case 'comment':
          lines.push(`${pad}<!-- ${n.data} -->`)
          break
        case 'doctype':
          lines.push(`${pad}<!DOCTYPE ${n.raw}>`)
          break
        case 'pi':
          lines.push(`${pad}<?${n.target} ${n.data}?>`)
          break
        case 'element': {
          lines.push(n.ns === 'html' ? `${pad}<${n.name}>` : `${pad}<${n.ns} ${n.name}>`)
          const inner = `| ${'  '.repeat(depth + 1)}`
          for (const [k, v] of n.attrs) lines.push(`${inner}${k}="${v}"`)
          if (n.content) {
            lines.push(`${inner}content`)
            walk(n.content, depth + 2)
          }
          walk(n.children, depth + 1)
          break
        }
      }
    }
  }
  walk(nodes, 0)
  return lines.join('\n')
}

/** Merges adjacent text nodes and drops empty ones, as reparsing does. */
export function mergeText(nodes: DumpNode[]): DumpNode[] {
  const out: DumpNode[] = []
  for (const n of nodes) {
    if (n.type === 'text') {
      if (n.data === '') continue
      const prev = out[out.length - 1]
      if (prev?.type === 'text') {
        out[out.length - 1] = { type: 'text', data: prev.data + n.data }
        continue
      }
    }
    if (n.type === 'element') {
      n.children = mergeText(n.children)
      if (n.content) n.content = mergeText(n.content)
    }
    out.push(n)
  }
  return out
}
