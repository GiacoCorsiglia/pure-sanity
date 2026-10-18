// Fixed benchmark inputs. Keep these stable so numbers stay comparable over
// time; add new cases rather than changing existing ones.

const para =
  '<p>Hello <b>world</b>, see <a href="https://example.com/x?a=1&amp;b=2" title="t">this link</a> &amp; <i>more</i> text here.</p>\n'

const richText =
  para.repeat(40) + '<ul><li>one</li><li>two <img src="x.png" onerror="alert(1)"></li></ul><script>alert(1)</script>'

const messy =
  '<div><b><i>misnested</b></i><table><tr>foster<td>cell<p>unclosed</table>' +
  '<svg><foreignObject><p>html in svg</p></foreignObject><style>a{}</style></svg>' +
  '<math><mi><mglyph><style><img src=x onerror=alert(1)></style></mglyph></mi></math>' +
  '<form><form>nested</form></form><template><td>t</td></template>&notin; &amp &#x41;\r\n</div>'

export const CORPUS: { name: string; html: string }[] = [
  { name: 'plain text', html: 'Thanks, this was really helpful! Looking forward to the next post.' },
  { name: 'rich text', html: richText },
  { name: 'messy / adversarial', html: messy.repeat(20) },
  { name: 'large rich text', html: richText.repeat(100) },
]
