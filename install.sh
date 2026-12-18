#!/bin/sh
# okati installer.
#
#   curl -fsSL https://okati-api.sgunturi.workers.dev/install | sh
#
# The service serves this script and the client it installs, so there is no
# repo to clone, no GitHub token to hold, and no vendor account to open. The
# only thing this machine will ever hold is one okati token, and that arrives
# later, from `okati login`.
set -eu

API="${OKATI_API:-__API__}"
HOME_DIR="${OKATI_HOME:-$HOME/.okati}"
BIN_DIR="${OKATI_BIN:-$HOME/.local/bin}"

command -v node >/dev/null 2>&1 || { echo "okati needs node 20 or newer. Not found."; exit 1; }
MAJOR=$(node -p 'process.versions.node.split(".")[0]')
[ "$MAJOR" -ge 20 ] || { echo "okati needs node 20 or newer, found $(node -v)."; exit 1; }
command -v curl >/dev/null 2>&1 || { echo "okati's installer needs curl."; exit 1; }

# Stage into a temp dir and move it in one step. A half-written install with a
# working shim in front of it is worse than no install at all.
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT

echo "fetching okati from $API"

# Every file is fetched pinned to the version the manifest named, and the
# service refuses to serve a different one. Without that pin an install that
# lands midway through a deploy quietly writes a mix of two builds and then
# reports the version it asked for. That happened on 2026-09-16.
read_manifest() { printf '%s' "$1" | node -p "JSON.parse(require('fs').readFileSync(0,'utf8')).$2"; }

fetch_all() {
  MANIFEST=$(curl -fsSL "$API/v1/client/manifest") || return 1
  VERSION=$(read_manifest "$MANIFEST" version) || return 1
  rm -rf "${STAGE:?}"/* 2>/dev/null || true
  for f in $(read_manifest "$MANIFEST" 'files.join("\n")'); do
    mkdir -p "$STAGE/$(dirname "$f")"
    curl -fsSL "$API/v1/client/file/$f?v=$VERSION" -o "$STAGE/$f" || return 1
  done
}

fetch_all || { sleep 3; fetch_all; } || { echo "could not fetch okati from $API"; exit 1; }

# Prove it loads before putting a shim in front of it. An install that claims
# success and dies on its first import looks like okati is broken, not absent.
node --input-type=module -e "
  const ops = ['search','product','offers','reviews','orders','cart','cart add','cart remove','lucky'];
  const d = await import('file://$STAGE/direct.mjs');
  for (const o of ops) d.loadSchema(o);
  await import('file://$STAGE/broker.mjs');
  console.log('  ' + ops.length + ' schemas loaded');
" || { echo "the downloaded okati did not load. Nothing was installed."; exit 1; }

mkdir -p "$HOME_DIR" "$BIN_DIR"
rm -rf "$HOME_DIR/schemas"
cp -R "$STAGE"/. "$HOME_DIR/"
chmod +x "$HOME_DIR/okati.mjs"
printf '%s' "$VERSION" > "$HOME_DIR/.version"

# okati drives a real browser over CDP, so a driver is a genuine dependency.
# Only the driver, never a local chromium: the browser runs on okati's side,
# which is the entire point of the service.
# linkedom is the DOM okati reads a replayed page with, so a learned site
# never needs the browser again.
if [ ! -d "$HOME_DIR/node_modules/playwright-core" ] || [ ! -d "$HOME_DIR/node_modules/linkedom" ]; then
  command -v npm >/dev/null 2>&1 || { echo "okati needs npm once, to install its browser driver."; exit 1; }
  echo "installing the browser driver (one time)"
  (cd "$HOME_DIR" && npm install --silent --no-fund --no-audit --omit=optional playwright-core@1 linkedom@0 >/dev/null 2>&1) \
    || { echo "could not install okati's dependencies into $HOME_DIR"; exit 1; }
fi

# An install talks to the service that served it, unless told otherwise.
cat > "$BIN_DIR/okati" <<SHIM
#!/bin/sh
OKATI_API="\${OKATI_API:-$API}"
export OKATI_API
exec node "$HOME_DIR/okati.mjs" "\$@"
SHIM
chmod +x "$BIN_DIR/okati"

echo
echo "installed okati $VERSION to $BIN_DIR/okati"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) echo; echo "add it to your PATH:"; echo "  echo 'export PATH=\"$BIN_DIR:\$PATH\"' >> ~/.zshrc && exec zsh" ;;
esac
echo
echo "next:  okati amazon.com"
