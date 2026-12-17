#!/bin/bash
# Release package: dist/ai-office-<version>.tar.gz (committed state; tests, notes and dev tools are left out, see .gitattributes).
# Dependencies are not bundled: they are installed with npm ci at install time (Homebrew formula).
# Usage: scripts/package.sh [ref]   (default HEAD)
set -euo pipefail
cd "$(dirname "$0")/.."
ref="${1:-HEAD}"
version="$(git show "$ref:package.json" | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).version')"
mkdir -p dist
out="dist/ai-office-$version.tar.gz"
git archive --format=tar.gz --prefix="ai-office-$version/" -o "$out" "$ref"
sha="$(shasum -a 256 "$out" | cut -d' ' -f1)"
echo "$out"
echo "sha256 $sha"
