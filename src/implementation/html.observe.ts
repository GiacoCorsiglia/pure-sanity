// The parser interface's HTML functions (../interfaces/parser.ts). M0 stubs (docs/REWRITE.md).
import type { HtmlContext, HtmlToken, HtmlTokenizerState } from '../interfaces/parser.ts'
import { notImplemented } from './stub.ts'

export function tokenizeHtml(input: string, options: { initialState: HtmlTokenizerState; lastStartTag?: string | undefined }): HtmlToken[] {
  return notImplemented('tokenizeHtml()', input, options)
}

export function parseHtmlDocument(html: string, options: { scripting: boolean }): string {
  return notImplemented('parseHtmlDocument()', html, options)
}

export function parseHtmlFragment(html: string, context: HtmlContext, options: { scripting: boolean }): string {
  return notImplemented('parseHtmlFragment()', html, context, options)
}
