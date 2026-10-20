#!/bin/sh
# Re-vendor SimonSapin/css-parsing-tests (CC0, see its LICENSE): the CSS
# Syntax JSON suites (not the color ones). Pass a commit SHA to pin;
# defaults to main.
set -eu
REV="${1:-main}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
git clone -q https://github.com/SimonSapin/css-parsing-tests.git "$TMP/cpt"
git -C "$TMP/cpt" checkout -q "$REV"
rm -rf vendor/css-parsing-tests
mkdir -p vendor/css-parsing-tests
for f in An+B blocks_contents component_value_list declaration_list one_component_value one_declaration one_rule rule_list stylesheet stylesheet_bytes; do
  cp "$TMP/cpt/$f.json" vendor/css-parsing-tests/
done
cp "$TMP/cpt/LICENSE" "$TMP/cpt/README.rst" vendor/css-parsing-tests/
git -C "$TMP/cpt" rev-parse HEAD > vendor/css-parsing-tests/REVISION
echo "Vendored css-parsing-tests $(cat vendor/css-parsing-tests/REVISION)"
