// "Rules for parsing pseudo-attributes from a string" (XML-stylesheet §3),
// which DOM uses for a processing instruction's attribute map. Only content
// patching (<template for>) needs it, so it allocates freely.
//
//   PseudoAtts ::= S? (PseudoAtt (S PseudoAtt)*)? S?
//   PseudoAtt  ::= Name S? '=' S? PseudoAttValue
//   PseudoAttValue ::= '"' ([^"<&] | CharRef | PredefEntityRef)* '"'
//                    | "'" ([^'<&] | CharRef | PredefEntityRef)* "'"

const PREDEFINED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

const isS = (c: string) => c === ' ' || c === '\t' || c === '\r' || c === '\n'

// XML Name characters, by code point (XML 1.0 fifth edition).
function isNameStart(c: number): boolean {
  return (
    c === 0x3a || (c >= 0x41 && c <= 0x5a) || c === 0x5f || (c >= 0x61 && c <= 0x7a) ||
    (c >= 0xc0 && c <= 0xd6) || (c >= 0xd8 && c <= 0xf6) || (c >= 0xf8 && c <= 0x2ff) ||
    (c >= 0x370 && c <= 0x37d) || (c >= 0x37f && c <= 0x1fff) || (c >= 0x200c && c <= 0x200d) ||
    (c >= 0x2070 && c <= 0x218f) || (c >= 0x2c00 && c <= 0x2fef) || (c >= 0x3001 && c <= 0xd7ff) ||
    (c >= 0xf900 && c <= 0xfdcf) || (c >= 0xfdf0 && c <= 0xfffd) || (c >= 0x10000 && c <= 0xeffff)
  )
}

function isName(c: number): boolean {
  return (
    isNameStart(c) || c === 0x2d || c === 0x2e || (c >= 0x30 && c <= 0x39) || c === 0xb7 ||
    (c >= 0x300 && c <= 0x36f) || (c >= 0x203f && c <= 0x2040)
  )
}

/** The pseudo-attributes of `data`, or null if it doesn't match the grammar. */
export function parsePseudoAttrs(data: string): Map<string, string> | null {
  const out = new Map<string, string>()
  let i = 0
  const n = data.length
  while (i < n && isS(data[i]!)) i++
  while (i < n) {
    let c = data.codePointAt(i)!
    if (!isNameStart(c)) return null
    const ns = i
    while (i < n && isName((c = data.codePointAt(i)!))) i += c > 0xffff ? 2 : 1
    const name = data.slice(ns, i)
    while (i < n && isS(data[i]!)) i++
    if (data[i] !== '=') return null
    i++
    while (i < n && isS(data[i]!)) i++
    const q = data[i]
    if (q !== '"' && q !== "'") return null
    i++
    let value = ''
    for (;;) {
      if (i >= n) return null
      const ch = data[i]!
      if (ch === q) break
      if (ch === '<') return null
      if (ch === '&') {
        const semi = data.indexOf(';', i)
        if (semi < 0) return null
        const ref = data.slice(i + 1, semi)
        let decoded: string | undefined
        if (/^#[0-9]+$/.test(ref)) decoded = codePoint(parseInt(ref.slice(1), 10))
        else if (/^#x[0-9a-fA-F]+$/.test(ref)) decoded = codePoint(parseInt(ref.slice(2), 16))
        else decoded = PREDEFINED[ref]
        if (decoded === undefined) return null
        value += decoded
        i = semi + 1
        continue
      }
      value += ch
      i++
    }
    i++
    if (out.has(name)) return null
    out.set(name, value)
    if (i < n && !isS(data[i]!)) return null
    while (i < n && isS(data[i]!)) i++
  }
  return out
}

function codePoint(c: number): string | undefined {
  // XML Char production.
  if (c === 0x9 || c === 0xa || c === 0xd || (c >= 0x20 && c <= 0xd7ff) || (c >= 0xe000 && c <= 0xfffd) || (c >= 0x10000 && c <= 0x10ffff)) {
    return String.fromCodePoint(c)
  }
  return undefined
}
