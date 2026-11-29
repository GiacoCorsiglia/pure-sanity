// SPEC "Context".
import assert from 'node:assert/strict'
import { describe } from 'node:test'
import { sanitize, sanitizeUnsafe, type SanitizeOptions } from '../../src/index.ts'
import { assertFormatting, assertStable, assertTypeError, specTest } from '../support/spec.ts'

const test = specTest(import.meta.url)

type Context = NonNullable<SanitizeOptions['context']>
const CONTEXTS: Context[] = [
  'body',
  'td',
  'th',
  'caption',
  'html',
  'form',
  'table',
  'tbody',
  'thead',
  'tfoot',
  'tr',
  'colgroup',
  'select',
  'template',
  'textarea',
  'title',
  'script',
]
const unsafe = (html: string, context: Context): string => sanitizeUnsafe(html, { context })

describe('Context', () => {
  test("SPEC's examples: a <td> stays a cell in a <tr>, is dropped in body; a <b> in a <textarea> is text", () => {
    assertFormatting(unsafe('<td>x</td>', 'tr'), '<td>x</td>')
    assertFormatting(unsafe('<td>x</td>', 'body'), 'x')
    assertStable(unsafe('<b>x</b>', 'textarea'), '&lt;b&gt;x&lt;/b&gt;')
  })

  test('the 17 contexts are accepted; body is the default', () => {
    for (const context of CONTEXTS) assert.equal(typeof sanitize('<b>x</b>', { context }), 'string', context)
    assert.equal(sanitizeUnsafe('<td>x</td>'), unsafe('<td>x</td>', 'body'))
  })

  test('deliberately absent and foreign contexts throw TypeError', () => {
    for (const context of [
      'style',
      'xmp',
      'iframe',
      'noembed',
      'noframes',
      'plaintext',
      'noscript',
      'head',
      'frameset',
      'div',
      'p',
      'svg',
      'math',
      'svg path',
      'foreignObject',
    ]) {
      assertTypeError(() => sanitize('x', { context: context as Context }), context)
    }
  })

  test('td, th and caption parse exactly like body', () => {
    const inputs = ['<td>x</td>', '<tr><td>x', '<caption>c</caption>y', '<table><caption>c<td>d</table>', '<p>a<table>b', '<li>a<li>b', '<form><form>x']
    for (const context of ['td', 'th', 'caption'] as const) {
      for (const h of inputs) assert.equal(unsafe(h, context), unsafe(h, 'body'), `${context}: ${h}`)
    }
  })

  test('no-quirks: a <table> start tag closes an open <p>', () => {
    assertFormatting(unsafe('<p>a<table></table>', 'body'), '<p>a</p><table></table>')
  })

  test('scripting is enabled: <noscript> content is raw text', () => {
    // Its text has a `<`, so the §2 noscript rule drops it; the element stays.
    assertFormatting(unsafe('<noscript><p>x</p></noscript>', 'body'), '<noscript></noscript>')
    assertFormatting(unsafe('<noscript>plain</noscript>', 'body'), '<noscript>plain</noscript>')
  })

  test('no form ancestor in body; the form context sets the form element pointer', () => {
    assertFormatting(unsafe('<form><form>x</form>', 'body'), '<form>x</form>')
    assertFormatting(unsafe('<form>x</form>y', 'form'), 'xy')
    assertFormatting(unsafe('<div>a</div>', 'form'), '<div>a</div>')
  })

  test('declarative shadow roots are ordinary templates', () => {
    assertFormatting(
      unsafe('<div><template shadowrootmode="open"><b>x</b></template></div>', 'body'),
      '<div><template shadowrootmode="open"><b>x</b></template></div>',
    )
    // The safe default doesn't keep shadowrootmode.
    assert.equal(sanitize('<div><template shadowrootmode="open"><b>x</b></template></div>').includes('shadowrootmode'), false)
  })

  test('html: content parses into <head> and <body>', () => {
    assertFormatting(unsafe('<title>t</title><p>x', 'html'), '<head><title>t</title></head><body><p>x</p></body>')
    // The safe default keeps both.
    assertFormatting(sanitize('<title>t</title><p>x', { context: 'html' }), '<head><title>t</title></head><body><p>x</p></body>')
    // Without head, the output would reparse with an implied <head>: the round-trip check fails, so ''.
    assertFormatting(sanitizeUnsafe('<title>t</title><p>x', { context: 'html', sanitizer: { removeElements: ['head'] } }), '')
  })

  test('table, tbody/thead/tfoot, tr and colgroup use their table insertion modes', () => {
    assertFormatting(unsafe('<tr><td>x', 'table'), '<tbody><tr><td>x</td></tr></tbody>')
    for (const context of ['tbody', 'thead', 'tfoot'] as const) assertFormatting(unsafe('<td>x', context), '<tr><td>x</td></tr>', context)
    assertFormatting(unsafe('<td>x', 'tr'), '<td>x</td>')
    assertFormatting(unsafe('<col><col>', 'colgroup'), '<col><col>')
    assertFormatting(unsafe('x<col>', 'colgroup'), '<col>')
  })

  test('select: like body, but <input> and <select> start tags are ignored', () => {
    assertFormatting(unsafe('<option>a</option><input><select><option>b', 'select'), '<option>a</option><option>b</option>')
    assertFormatting(unsafe('<p>x</p>', 'select'), '<p>x</p>')
  })

  test('template: in template', () => {
    assertFormatting(unsafe('<td>x</td>', 'template'), '<td>x</td>')
    assertFormatting(unsafe('<col>', 'template'), '<col>')
  })

  test('textarea and title: RCDATA, markup comes out escaped', () => {
    for (const context of ['textarea', 'title'] as const) {
      assertStable(unsafe('a<b>&amp;</b>', context), 'a&lt;b&gt;&amp;&lt;/b&gt;', context)
      assertStable(sanitize('a<b>&amp;</b>', { context }), 'a&lt;b&gt;&amp;&lt;/b&gt;', context)
    }
  })

  test("script: sanitize returns ''; sanitizeUnsafe the script text after input preprocessing, </script> and <!-- verbatim", () => {
    assertStable(sanitize('alert(1)', { context: 'script' }), '')
    assertStable(sanitize('alert(1)', { context: 'script', sanitizer: { elements: ['script'] } }), '')
    assertStable(unsafe('a</script>b<!--c', 'script'), 'a</script>b<!--c')
    assertStable(unsafe('a\r\nb\rc\0d', 'script'), 'a\nb\nc�d')
  })
})
