// The test-only entry (docs/TESTING.md, "The parser interface"): the
// implementation's parsers, typed by ./interfaces/parser.ts and checked by
// ./parser.test-d.ts. Not built or published.
import type * as Api from './interfaces/parser.ts'
import * as Html from './implementation/html.observe.ts'
import * as Css from './implementation/css.observe.ts'

export const tokenizeHtml: typeof Api.tokenizeHtml = Html.tokenizeHtml
export const parseHtmlDocument: typeof Api.parseHtmlDocument = Html.parseHtmlDocument
export const parseHtmlFragment: typeof Api.parseHtmlFragment = Html.parseHtmlFragment
export const parseCssComponentValueList: typeof Api.parseCssComponentValueList = Css.parseCssComponentValueList
export const parseCssComponentValue: typeof Api.parseCssComponentValue = Css.parseCssComponentValue
export const parseCssDeclarationList: typeof Api.parseCssDeclarationList = Css.parseCssDeclarationList
export const parseCssDeclaration: typeof Api.parseCssDeclaration = Css.parseCssDeclaration
export type { CssJson, HtmlContext, HtmlToken, HtmlTokenizerState } from './interfaces/parser.ts'
