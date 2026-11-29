// The known attribute names (docs/DESIGN.md, "Name ids"), ASCII-lowercased.
// Any other name is interned per parse. The list only needs the names that
// tree construction, the default configs and the serializer ask about by id;
// the rest are a speedup.

export const ATTR_NAMES: readonly string[] = `
  href src alt title class id style name type value lang dir rel target width height
  action method for form formaction srcset srcdoc ping data cite background poster
  encoding color face size xmlns xlink:href definitionurl is shadowrootmode
  selected disabled checked open hidden tabindex role colspan rowspan
`
  .trim()
  .split(/\s+/)
