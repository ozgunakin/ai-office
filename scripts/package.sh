#!/bin/bash
# Sürüm paketi: dist/ai-office-<sürüm>.tar.gz (commit'lenmiş hali; testler, notlar ve geliştirme araçları girmez, bkz. .gitattributes).
# Bağımlılıklar pakete konmaz: kurulumda npm ci ile iner (Homebrew tarifi).
# Kullanım: scripts/package.sh [ref]   (varsayılan HEAD)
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
