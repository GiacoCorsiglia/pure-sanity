#!/bin/sh
# Re-vendor the WPT .dat suites. Pass a commit SHA to pin; defaults to master.
set -eu
REV="${1:-master}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
git clone -q --filter=blob:none --sparse https://github.com/web-platform-tests/wpt.git "$TMP/wpt"
git -C "$TMP/wpt" checkout -q "$REV"
git -C "$TMP/wpt" sparse-checkout set html/syntax/parsing/resources sanitizer-api
rm -f vendor/wpt/tree-construction/*.dat vendor/wpt/sanitizer-api/*.dat
cp "$TMP"/wpt/html/syntax/parsing/resources/*.dat vendor/wpt/tree-construction/
cp "$TMP"/wpt/sanitizer-api/*.dat vendor/wpt/sanitizer-api/
cp "$TMP"/wpt/LICENSE.md vendor/wpt/LICENSE.md
git -C "$TMP/wpt" rev-parse HEAD > vendor/wpt/REVISION
echo "Vendored WPT $(cat vendor/wpt/REVISION)"
