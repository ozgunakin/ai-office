#!/bin/sh
# Installs or updates AI Office on a Mac, without Homebrew. No password, no developer tools.
#
#   curl -fsSL https://github.com/ozgunakin/ai-office-releases/releases/latest/download/install.sh | sh
#
# What it does:
#   1. Downloads the official Node.js 22 (nodejs.org) into AI Office's own folder and checks its SHA-256.
#      It is not put on your PATH, so the Node.js you use yourself is not touched.
#   2. Downloads AI Office from GitHub Releases, checks its SHA-256 and installs its packages (npm ci).
#   3. Puts the `ai-office` command in ~/.local/bin and starts AI Office with your Mac (a login item, launchd).
#   4. Opens it in your browser.
# Running it again updates AI Office (`ai-office update` does exactly that). Your data stays in ~/.ai-office.
#
# Environment (optional):
#   AI_OFFICE_VERSION   install this version instead of the latest (for example 0.5.0)
#   AI_OFFICE_PACKAGE   install from this local ai-office-<version>.tar.gz (testing)
#   AI_OFFICE_ROOT      where the app goes (default ~/.local/share/ai-office)
#   AI_OFFICE_NO_START  set to 1 to install without starting
set -eu

RELEASES="https://github.com/ozgunakin/ai-office-releases/releases"
ROOT="${AI_OFFICE_ROOT:-$HOME/.local/share/ai-office}"
DATA_DIR="${AI_OFFICE_HOME:-$HOME/.ai-office}"
BIN_DIR="$HOME/.local/bin"
CMD="$BIN_DIR/ai-office"
UPDATING="${AI_OFFICE_UPDATE:-0}"

step() { printf '\033[36m==>\033[0m %s\n' "$1"; }
fail() { printf '\033[31mAI Office could not be installed:\033[0m %s\n' "$1" >&2; exit 1; }
fetch() { curl -fsSL --retry 3 --retry-delay 2 -o "$2" "$1" || fail "download failed: $1"; }
sha256() { shasum -a 256 "$1" | cut -d' ' -f1; }
# Hash of a file in a SHA256SUMS list ("<hash>  <name>" or "<hash> *<name>")
hash_for() { awk -v n="$2" '{ f = $2; sub(/^\*/, "", f); if (f == n) { print tolower($1); exit } }' "$1"; }

# Bütün betik main'in içinde: `curl … | sh` ile okunurken bir komut girdiyi okursa betiğin geri kalanını yutamasın
main() {
  # ---------- Checks ----------
  [ "$(uname -s)" = Darwin ] || fail "this installer is for macOS. On Windows: irm $RELEASES/latest/download/install.ps1 | iex"
  case "$(uname -m)" in
    arm64) ARCH=arm64 ;;
    x86_64) ARCH=x64 ;;
    *) fail "this processor ($(uname -m)) is not supported." ;;
  esac
  # Homebrew ile kurulu olanla aynı servisi, portu ve veriyi kullanır: ikisi birden kurulmaz
  for p in /opt/homebrew/opt/ai-office /usr/local/opt/ai-office; do
    [ -e "$p" ] && fail "AI Office is already installed with Homebrew. Update it with: ai-office update  (to switch to this installer: brew uninstall ai-office, then run this again; your data stays)"
  done
  # Git kopyasından `ai-office link` ile kurulmuş bir komut varsa üstüne yazılmaz
  if [ -L "$CMD" ] || { [ -e "$CMD" ] && ! grep -q 'AI_OFFICE_INSTALL=script' "$CMD" 2>/dev/null; }; then
    fail "$CMD already exists and was not made by this installer (a git checkout?). Remove it first if you want this install."
  fi

  WORK="$(mktemp -d "${TMPDIR:-/tmp}/ai-office-install.XXXXXX")"
  cleanup() { rm -rf "$WORK" "$ROOT"/.node-* "$ROOT"/app/.staging-* 2>/dev/null || true; }
  trap cleanup EXIT

  # ---------- AI Office package ----------
  if [ -n "${AI_OFFICE_PACKAGE:-}" ]; then
    PKG="$(cd "$(dirname "$AI_OFFICE_PACKAGE")" && pwd)/$(basename "$AI_OFFICE_PACKAGE")"
    VERSION="$(basename "$PKG" | sed -n 's/^ai-office-\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)\.tar\.gz$/\1/p')"
    [ -n "$VERSION" ] || fail "AI_OFFICE_PACKAGE must be an ai-office-<version>.tar.gz file."
    step "Using the local package $PKG"
  else
    if [ -n "${AI_OFFICE_VERSION:-}" ]; then BASE="$RELEASES/download/v${AI_OFFICE_VERSION#v}"; else BASE="$RELEASES/latest/download"; fi
    fetch "$BASE/SHA256SUMS" "$WORK/SHA256SUMS"
    NAME="$(grep -o 'ai-office-[0-9][0-9.]*[0-9]\.tar\.gz' "$WORK/SHA256SUMS" | head -1)"
    [ -n "$NAME" ] || fail "the release does not list a package."
    VERSION="$(echo "$NAME" | sed 's/^ai-office-//; s/\.tar\.gz$//')"
    step "Downloading AI Office $VERSION"
    PKG="$WORK/$NAME"
    fetch "$RELEASES/download/v$VERSION/$NAME" "$PKG"
    [ "$(sha256 "$PKG")" = "$(hash_for "$WORK/SHA256SUMS" "$NAME")" ] || fail "the download of $NAME is damaged (SHA-256 does not match). Try again."
  fi

  # ---------- Node.js (AI Office's own copy) ----------
  NODE_DIR="$ROOT/node"
  NODE="$NODE_DIR/bin/node"
  NEW_NODE=""
  if ! { [ -x "$NODE" ] && "$NODE" -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a===22&&b>=13?0:1)' 2>/dev/null; }; then
    fetch "https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt" "$WORK/node-SHASUMS256.txt"
    TARBALL="$(grep -o "node-v22\.[0-9]*\.[0-9]*-darwin-$ARCH\.tar\.gz" "$WORK/node-SHASUMS256.txt" | head -1)"
    [ -n "$TARBALL" ] || fail "Node.js for $ARCH was not found on nodejs.org."
    step "Downloading Node.js ($TARBALL) for AI Office"
    fetch "https://nodejs.org/dist/latest-v22.x/$TARBALL" "$WORK/$TARBALL"
    [ "$(sha256 "$WORK/$TARBALL")" = "$(hash_for "$WORK/node-SHASUMS256.txt" "$TARBALL")" ] || fail "the Node.js download is damaged (SHA-256 does not match). Try again."
    mkdir -p "$ROOT"
    NEW_NODE="$(mktemp -d "$ROOT/.node-XXXXXX")"
    tar -xzf "$WORK/$TARBALL" -C "$NEW_NODE" --strip-components 1
  fi
  USE_NODE="${NEW_NODE:+$NEW_NODE/bin/node}"
  USE_NODE="${USE_NODE:-$NODE}"

  # ---------- Unpack and install packages (next to the running version; nothing is replaced yet) ----------
  APP_ROOT="$ROOT/app"
  TARGET="$APP_ROOT/$VERSION"
  mkdir -p "$APP_ROOT"
  STAGING="$(mktemp -d "$APP_ROOT/.staging-XXXXXX")"
  step "Unpacking"
  tar -xzf "$PKG" -C "$STAGING" || fail "the package could not be unpacked."
  INNER="$STAGING/ai-office-$VERSION"
  [ -f "$INNER/package.json" ] || fail "the package looks incomplete."
  step "Installing packages (a minute or two)"
  ( cd "$INNER" && PATH="$(dirname "$USE_NODE"):$PATH" "$USE_NODE" "$(dirname "$USE_NODE")/../lib/node_modules/npm/bin/npm-cli.js" ci --omit=dev --no-audit --no-fund --loglevel=error ) \
    || fail "installing packages failed (npm ci). Your current version, if any, was not changed."

  # ---------- Stop the running version, back up the database, switch ----------
  CURRENT="$APP_ROOT/current"
  WAS_RUNNING=0
  if [ -x "$CMD" ]; then
    "$CMD" status 2>/dev/null | grep -q '^Running' && WAS_RUNNING=1
    [ "$WAS_RUNNING" = 1 ] && "$CMD" stop >/dev/null 2>&1 || true
  fi
  if [ -f "$DATA_DIR/office.db" ]; then
    BACKUP="$DATA_DIR/backups/office.before-update.db"
    mkdir -p "$(dirname "$BACKUP")"
    rm -f "$BACKUP"
    # Tutarlı bir kopya (eski sürüm yazarken durmuş olsa da)
    "$USE_NODE" -e 'const { DatabaseSync } = require("node:sqlite"); const d = new DatabaseSync(process.argv[1]); d.exec("VACUUM INTO \x27" + process.argv[2].replace(/\x27/g, "\x27\x27") + "\x27"); d.close();' \
      "$DATA_DIR/office.db" "$BACKUP" 2>/dev/null && step "Database backed up to $BACKUP"
  fi
  if [ -n "$NEW_NODE" ]; then
    rm -rf "$NODE_DIR"
    mv "$NEW_NODE" "$NODE_DIR"
  fi
  rm -rf "$TARGET"
  mv "$INNER" "$TARGET"
  rm -rf "$STAGING"
  ln -sfn "$TARGET" "$CURRENT"

  # ---------- The ai-office command ----------
  mkdir -p "$BIN_DIR"
  cat > "$CMD.tmp" <<EOF
#!/bin/sh
# ai-office, installed by the AI Office installer ($RELEASES). AI_OFFICE_INSTALL=script
export AI_OFFICE_NODE="$NODE" AI_OFFICE_APP="$CURRENT" AI_OFFICE_INSTALL=script AI_OFFICE_ROOT="$ROOT"
exec "$CURRENT/bin/ai-office" "\$@"
EOF
  chmod 755 "$CMD.tmp"
  mv "$CMD.tmp" "$CMD"
  case ":$PATH:" in
    *":$BIN_DIR:"*) ON_PATH=1 ;;
    *) ON_PATH=0
       # zsh macOS'un varsayılan kabuğu; yeni açılan Terminal'ler ~/.local/bin'i görsün
       PROFILE="$HOME/.zprofile"; [ "$(basename "${SHELL:-zsh}")" = bash ] && PROFILE="$HOME/.bash_profile"
       grep -qs '.local/bin' "$PROFILE" || printf '\n# AI Office\nexport PATH="$HOME/.local/bin:$PATH"\n' >> "$PROFILE" ;;
  esac

  # Older versions: keep the one before this, remove the rest
  ls -1 "$APP_ROOT" | grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' | grep -vx "$VERSION" | sort -t. -k1,1nr -k2,2nr -k3,3nr | tail -n +2 \
    | while read -r v; do rm -rf "${APP_ROOT:?}/$v"; done

  # ---------- Start ----------
  echo
  printf '\033[32mAI Office %s is installed.\033[0m\n' "$VERSION"
  if [ "${AI_OFFICE_NO_START:-0}" = 1 ]; then echo "Start it with: ai-office start"; exit 0; fi
  if [ "$UPDATING" = 1 ] && [ "$WAS_RUNNING" = 0 ]; then echo "It was not running before; start it with: ai-office start"; exit 0; fi
  "$CMD" start || { echo "Check what is missing with: ai-office doctor"; exit 1; }
  [ "$UPDATING" = 1 ] || "$CMD" open || true

  echo
  [ -x "$HOME/.local/bin/claude" ] || command -v claude >/dev/null 2>&1 || echo "To use a Claude subscription, install Claude Code: https://claude.com/product/claude-code"
  [ -d /Applications/Tailscale.app ] || echo "To use AI Office from your phone, install Tailscale: https://tailscale.com/download"
  [ "$ON_PATH" = 1 ] || echo "Open a new Terminal window to use the ai-office command (ai-office help lists everything)."
}

main "$@" </dev/null
