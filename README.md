# Pure Sanity

[![npm](https://img.shields.io/npm/v/pure-sanity)](https://www.npmjs.com/package/pure-sanity)
[![license: MIT](https://img.shields.io/npm/l/pure-sanity)](https://github.com/GiacoCorsiglia/pure-sanity/blob/main/LICENSE)

The browser's [HTML Sanitizer API](https://developer.mozilla.org/en-US/docs/Web/API/HTML_Sanitizer_API), for strings. Runs anywhere: Node.js, Deno, Bun, workers and browsers.  Zero dependencies.

**Important:** This package—including the README beyond this point—was written entirely by LLMs.  I designed the API, but haven't looked at the code.  It's an experiment.  On one hand, HTML sanitization seems eminently *verifiable*, as smart people have already written a spec and lots of test cases that pure-sanity reuses.  This makes it a great candidate for LLM implementation.  On the other hand, it's security sensitive.  How much do you trust the bots?

- **Zero dependencies.**. No transitive dependencies, no bundled dependencies.
- **Behaves like the browser.** Follows the WHATWG spec and is tested against the web-platform-tests, so a config that works in `setHTML` works here.
- **Sanitizes while parsing.** It doesn't filter a finished tree, and the output is checked to parse back to the tree that was sanitized.
- **Safe on hostile input.** Time is linear in the input, nesting is capped at 256, and no input blows up.
- **Small and fast.** ~63 KB minified and gzipped, and about [3× faster than sanitize-html](https://github.com/GiacoCorsiglia/pure-sanity/blob/main/docs/BENCHMARKING.md#comparisons) on rich text.

## Install

```sh
npm install pure-sanity
```

ES modules only. Needs Node.js 22.12 or later (`require()` works there too).

## Usage

```ts
import { Sanitizer, sanitize, sanitizeUnsafe } from 'pure-sanity'

// The built-in safe default config:
sanitize(input) // like element.setHTML(input)

// Parse and re-serialize, without sanitizing:
sanitizeUnsafe(input) // like element.setHTMLUnsafe(input)

// A custom config, compiled once and reused:
const sanitizer = new Sanitizer({
  elements: ['p', 'b', 'i', { name: 'a', attributes: ['href'] }],
})
sanitize(input, { sanitizer }) // like element.setHTML(input, { sanitizer })
```

Configs are the spec's [`SanitizerConfig`](https://developer.mozilla.org/en-US/docs/Web/API/SanitizerConfig). Pass a plain object or a `Sanitizer`, as in the browser.

### Context

In the browser, the element you call `setHTML` on decides how the input is parsed: `<td>` survives inside a `<tr>` but not inside a `<div>`. pure-sanity returns a string, so you say where the output will go. The default is `body`, which covers most destinations (`div`, `p`, `li`, …).

```ts
sanitize('<td>cell</td>', { context: 'tr' }) // '<td>cell</td>'
sanitize('<td>cell</td>') // 'cell'
```

The output is only guaranteed safe when it's inserted into an element of that kind.

### Extensions

pure-sanity adds restrictions the browser API lacks, under `$` keys. The spec can never define a `$` key, so these configs still work in a browser's `setHTML`, which ignores them (and doesn't enforce them).

```ts
new Sanitizer({
  elements: [
    // Force attributes onto every kept element:
    { name: 'a', $setAttributes: { rel: 'noopener' } },
    'p',
    'img',
  ],
  attributes: [
    // Keep only matching class names:
    { name: 'class', $value: { type: 'tokens', allow: ['btn', 'btn-*'] } },
    // Parse and filter inline CSS, property by property:
    { name: 'style', $value: { type: 'style', properties: ['color', 'font-weight'] } },
    // A URL policy for one attribute:
    { name: 'src', $value: { type: 'url', schemes: { https: ['cdn.example.com'] } } },
    'href',
  ],
  // The URL policy for every other URL: these schemes and relative URLs only.
  $urls: { schemes: { https: true, mailto: true } },
})
```

There's also `$safeOnAttributes`, for `on*` attributes that aren't event handlers. See [Extensions](https://github.com/GiacoCorsiglia/pure-sanity/blob/main/docs/SPEC.md#extensions) in the spec for all of them.

## Coming from DOMPurify or sanitize-html

| Need | DOMPurify | sanitize-html | pure-sanity |
|---|---|---|---|
| Allowed elements | `ALLOWED_TAGS` | `allowedTags` | `elements` |
| Allowed attributes | `ALLOWED_ATTR` | `allowedAttributes` | `attributes`, or per element |
| Keep the content of a removed element | `KEEP_CONTENT` | default | `replaceWithChildrenElements` |
| URL schemes | `ALLOWED_URI_REGEXP` | `allowedSchemes` | `$urls.schemes` |
| Allowed hosts | (hook) | `allowedIframeHostnames` | a host list per scheme |
| Class allowlist | (hook) | `allowedClasses` | `$value: { type: 'tokens' }` |
| Inline style filtering | — | `allowedStyles` | `$value: { type: 'style' }` |
| Force `rel="noopener"` | (hook) | `transformTags` | `$setAttributes` |

The main difference: elements that aren't listed are removed **with** their content, as in the spec. List them in `replaceWithChildrenElements` to keep their content.

Not supported: hooks and callbacks, DOM output, tag renaming, and escaping disallowed tags. See the [full comparison](https://github.com/GiacoCorsiglia/pure-sanity/blob/main/docs/SPEC.md#ecosystem-compatibility-informative).

## Differences from the browser

The output is a string that some unknown browser will parse later, so pure-sanity is stricter than the spec in a few places. For example, it removes every `on*` attribute, re-checks that the output parses back the same, and caps nesting depth. [Deviations from the specs](https://github.com/GiacoCorsiglia/pure-sanity/blob/main/docs/SPEC.md#deviations-from-the-specs) lists every difference.

## Documentation

- [Specification](https://github.com/GiacoCorsiglia/pure-sanity/blob/main/docs/SPEC.md): everything the library does, in full.
- [Design](https://github.com/GiacoCorsiglia/pure-sanity/blob/main/docs/DESIGN.md): how it's built.
- [Testing](https://github.com/GiacoCorsiglia/pure-sanity/blob/main/docs/TESTING.md): how conformance is checked.
- [Benchmarking](https://github.com/GiacoCorsiglia/pure-sanity/blob/main/docs/BENCHMARKING.md): performance budgets and comparisons.
- [Findings](https://github.com/GiacoCorsiglia/pure-sanity/blob/main/docs/FINDINGS.md): what we learned about browsers and parsers along the way.
