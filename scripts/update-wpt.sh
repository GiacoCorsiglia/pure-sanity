#!/bin/sh
# Re-vendor the WPT .dat suites, the Sanitizer API tests and css/css-syntax.
# Pass a commit SHA to pin; defaults to master.
set -eu
REV="${1:-master}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
git clone -q --filter=blob:none --sparse https://github.com/web-platform-tests/wpt.git "$TMP/wpt"
git -C "$TMP/wpt" checkout -q "$REV"
git -C "$TMP/wpt" sparse-checkout set html/syntax/parsing/resources sanitizer-api css/css-syntax
rm -f vendor/wpt/tree-construction/*.dat
rm -rf vendor/wpt/sanitizer-api vendor/wpt/css-syntax
mkdir -p vendor/wpt/sanitizer-api vendor/wpt/css-syntax
cp "$TMP"/wpt/html/syntax/parsing/resources/*.dat vendor/wpt/tree-construction/
# The whole Sanitizer API directory: test/support/sanitizer-api-suite.ts reads
# the .dat files, and test/sanitizer-wpt-html.test.ts ports data from the .html
# tests (see the notes there on which apply to a string sanitizer).
cp -R "$TMP"/wpt/sanitizer-api/. vendor/wpt/sanitizer-api/
# css/css-syntax: test/css-wpt.test.ts ports the checks that don't need a
# browser (tokenization, declaration parsing, serialization).
cp -R "$TMP"/wpt/css/css-syntax/. vendor/wpt/css-syntax/
cp "$TMP"/wpt/LICENSE.md vendor/wpt/LICENSE.md
git -C "$TMP/wpt" rev-parse HEAD > vendor/wpt/REVISION
echo "Vendored WPT $(cat vendor/wpt/REVISION)"
