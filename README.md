# pure-sanitize (working name)

A zero-dependency HTML sanitizer in TypeScript, built on its own
WHATWG-compliant parser. **Status: test harness only — the parser is a stub.**

## Development

Requires Node ≥ 22.18 (tsdown's minimum). TypeScript 7 (the native compiler)
type-checks; tsdown builds ESM + `.d.ts` into `dist/`.

```sh
npm ci              # install from the lockfile
npm run typecheck   # tsc 7, no emit
npm test            # vitest
npm run build       # tsdown
npm run bench       # throughput vs. sanitize-html, DOMPurify, parse5
```

Use `npm ci` / `npm install` with the committed lockfile. Re-resolving the
dependency tree from scratch (no lockfile) crashes npm 10 on tsdown's optional
peer dependencies; regenerate the lockfile with `npx npm@11 install`.

## Testing strategy

Sanitizers fail when their parser disagrees with the browser that later
renders the output (mutation XSS). So parser conformance comes first, and real
browsers are the final judge.

| Tier | What | Command | When |
|---|---|---|---|
| 1 | WPT tree-construction suite (1,870 cases × scripting on/off) with a ratchet baseline | `npm test` | Every PR |
| 2 | Property tests: our tree == parse5's tree on generated inputs | `npm test` (`FC_RUNS=50000` for more) | Every PR |
| 3 | Browser oracle: our tree == Chromium/Firefox/WebKit tree; divergences minimized to `fuzz/findings/` | `npm run fuzz:browser -- --runs 20000` | Short on PRs, long nightly |

### The ratchet baseline

`test/baseline/<impl>.tree-construction.json` lists the WPT cases each
implementation currently fails. A case outside the list must pass; a case in
the list must still fail. When you fix cases, run `npm run baseline` and commit
the shrunken list — it can only get shorter.

`parse5` runs through the same suite (`test/reference.test.ts`) to validate the
harness. Its baseline shows where parse5 8.0.1 lags the spec (processing
instructions, customizable `<select>`), which is where it is excluded as a
differential oracle.

### Debugging a case

```sh
node --experimental-strip-types scripts/show-case.ts 'tests1.dat#12'
node --experimental-strip-types scripts/show-case.ts --impl parse5 'template.dat#3 script-off'
```

### Test data

`vendor/wpt/` holds `.dat` files from
[web-platform-tests](https://github.com/web-platform-tests/wpt) (3-Clause BSD,
see `vendor/wpt/LICENSE.md`), pinned to the commit in `vendor/wpt/REVISION`.
Refresh with `npm run update-wpt [sha]`.

## Not yet built

- The tokenizer and tree builder (`src/parser.ts`)
- The sanitizer, its WPT Sanitizer API suite runner (`vendor/wpt/sanitizer-api/`,
  which adds `#config`/`#method` sections) and the DOMPurify / sanitize-html
  compatibility suites
- Browser oracle tier 4: insert sanitized output into a live page and check
  that nothing executes
