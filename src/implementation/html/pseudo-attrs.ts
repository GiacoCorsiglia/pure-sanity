// "Rules for parsing pseudo-attributes" (XML-stylesheet §3), which DOM uses
// for a processing instruction's attributes. Only content patching
// (<template for>) asks for them, so this allocates freely.
//
//   PseudoAtts     ::= S? (PseudoAtt (S PseudoAtt)*)? S?
//   PseudoAtt      ::= Name S? '=' S? PseudoAttValue
//   PseudoAttValue ::= '"' ([^"<&] | CharRef | PredefEntityRef)* '"'
//                    | "'" ([^'<&] | CharRef | PredefEntityRef)* "'"

const PREDEFINED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

const isS = (c: number): boolean => c === 0x20 || c === 0x09 || c === 0x0d || c === 0x0a

// XML 1.0 (fifth edition) NameStartChar and NameChar, by code point.
function isNameStart(c: number): boolean {
  return (
    c === 0x3a ||
    (c >= 0x41 && c <= 0x5a) ||
    c === 0x5f ||
    (c >= 0x61 && c <= 0x7a) ||
    (c >= 0xc0 && c <= 0xd6) ||
    (c >= 0xd8 && c <= 0xf6) ||
    (c >= 0xf8 && c <= 0x2ff) ||
    (c >= 0x370 && c <= 0x37d) ||
    (c >= 0x37f && c <= 0x1fff) ||
    (c >= 0x200c && c <= 0x200d) ||
    (c >= 0x2070 && c <= 0x218f) ||
    (c >= 0x2c00 && c <= 0x2fef) ||
    (c >= 0x3001 && c <= 0xd7ff) ||
    (c >= 0xf900 && c <= 0xfdcf) ||
    (c >= 0xfdf0 && c <= 0xfffd) ||
    (c >= 0x10000 && c <= 0xeffff)
  )
}

const isName = (c: number): boolean =>
  isNameStart(c) || c === 0x2d || c === 0x2e || (c >= 0x30 && c <= 0x39) || c === 0xb7 || (c >= 0x300 && c <= 0x36f) || (c >= 0x203f && c <= 0x2040)

/** An XML Char, as a string; undefined for a code point outside the Char production. */
function xmlChar(c: number): string | undefined {
  const ok = c === 0x9 || c === 0xa || c === 0xd || (c >= 0x20 && c <= 0xd7ff) || (c >= 0xe000 && c <= 0xfffd) || (c >= 0x10000 && c <= 0x10ffff)
  return ok ? String.fromCodePoint(c) : undefined
}

/** The pseudo-attribute `name` of `data`, or null when `data` doesn't match the grammar or has no such attribute. */
export function pseudoAttribute(data: string, name: string): string | null {
  const n = data.length
  let i = 0
  let found: string | null = null
  const seen = new Set<string>()
  while (i < n && isS(data.charCodeAt(i))) i++
  while (i < n) {
    let c = data.codePointAt(i)!
    if (!isNameStart(c)) return null
    const start = i
    while (i < n && isName((c = data.codePointAt(i)!))) i += c > 0xffff ? 2 : 1
    const key = data.slice(start, i)
    while (i < n && isS(data.charCodeAt(i))) i++
    if (data.charCodeAt(i) !== 0x3d) return null
    i++
    while (i < n && isS(data.charCodeAt(i))) i++
    const q = data.charCodeAt(i)
    if (q !== 0x22 && q !== 0x27) return null
    i++
    let value = ''
    for (;;) {
      if (i >= n) return null
      const ch = data.charCodeAt(i)
      if (ch === q) break
      if (ch === 0x3c) return null
      if (ch === 0x26) {
        const semi = data.indexOf(';', i)
        if (semi < 0) return null
        const ref = data.slice(i + 1, semi)
        const decoded = /^#[0-9]+$/.test(ref)
          ? xmlChar(parseInt(ref.slice(1), 10))
          : /^#x[0-9a-fA-F]+$/.test(ref)
            ? xmlChar(parseInt(ref.slice(2), 16))
            : PREDEFINED[ref]
        if (decoded === undefined) return null
        value += decoded
        i = semi + 1
        continue
      }
      value += data[i]
      i++
    }
    i++
    if (seen.has(key)) return null
    seen.add(key)
    if (key === name) found = value
    if (i < n && !isS(data.charCodeAt(i))) return null
    while (i < n && isS(data.charCodeAt(i))) i++
  }
  return found
}
