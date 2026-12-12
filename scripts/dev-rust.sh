#!/usr/bin/env bash
# Run the Rust server and the Vite dev server together.
#
#   scripts/dev-rust.sh            # http://127.0.0.1:8188
#   PORT=3000 scripts/dev-rust.sh  # another web port
#
# The web build talks to /api, which Vite proxies to API_PORT (default 8787) —
# so the Rust server must listen there for the browser to see data.
set -euo pipefail
cd "$(dirname "$0")/.."

API_PORT="${API_PORT:-8787}"
WEB_PORT="${PORT:-8188}"
HOST="${HOST:-127.0.0.1}"
STORE="${GH_STORE:-./data/store.json}"

# This machine's xcrun is broken and its SDK lives under /Volumes/mac; without
# this, cargo fails while *linking*. On a healthy machine the block is harmless.
SDK=/Volumes/mac/Library/Developer/CommandLineTools/SDKs/MacOSX15.5.sdk
WRAPPER=""
for candidate in "$PWD/.rust-toolchain/ld-wrapper.sh" "$PWD/../.rust-toolchain/ld-wrapper.sh"; do
  [ -x "$candidate" ] && WRAPPER="$candidate" && break
done
if [ -n "$WRAPPER" ] && [ -d "$SDK" ]; then
  export RUSTFLAGS="-C linker=$WRAPPER -C link-arg=-syslibroot -C link-arg=$SDK -C link-arg=-platform_version -C link-arg=macos -C link-arg=10.12 -C link-arg=15.5"
fi

echo "building the Rust server..."
cargo build --manifest-path rust/Cargo.toml -p gh-server

mkdir -p "$(dirname "$STORE")"
GH_STORE="$STORE" PORT="$API_PORT" HOST=127.0.0.1 rust/target/debug/geoharness &
SERVER=$!
trap 'kill $SERVER 2>/dev/null || true' EXIT INT TERM

HOST="$HOST" PORT="$WEB_PORT" API_PORT="$API_PORT" npm run dev:web
