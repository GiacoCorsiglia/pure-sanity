// Minimal tree produced by the parser. Deliberately not a DOM: just enough
// structure for the tree-construction algorithm, sanitization and
// serialization.

export const NS = {
  html: 'http://www.w3.org/1999/xhtml',
  svg: 'http://www.w3.org/2000/svg',
  math: 'http://www.w3.org/1998/Math/MathML',
  xlink: 'http://www.w3.org/1999/xlink',
  xml: 'http://www.w3.org/XML/1998/namespace',
  xmlns: 'http://www.w3.org/2000/xmlns/',
} as const

export type Namespace = (typeof NS)[keyof typeof NS]

export interface Attribute {
  name: string
  value: string
  /** Set only for adjusted foreign attributes (xlink:href etc.). */
  namespace?: Namespace
  prefix?: string
}

export interface Document {
  type: 'document'
  mode: 'no-quirks' | 'quirks' | 'limited-quirks'
  children: Node[]
}

export interface DocumentFragment {
  type: 'fragment'
  children: Node[]
}

export interface Element {
  type: 'element'
  namespace: Namespace
  localName: string
  attrs: Attribute[]
  children: Node[]
  /** Present only for HTML <template>. */
  content?: DocumentFragment
}

export interface Text {
  type: 'text'
  data: string
}

export interface Comment {
  type: 'comment'
  data: string
}

/** HTML processing instructions (`<?target data?>`), a recent spec addition. */
export interface ProcessingInstruction {
  type: 'pi'
  target: string
  data: string
}

export interface DocumentType {
  type: 'doctype'
  name: string
  publicId: string
  systemId: string
}

export type ParentNode = Document | DocumentFragment | Element
export type Node = Element | Text | Comment | ProcessingInstruction | DocumentType
