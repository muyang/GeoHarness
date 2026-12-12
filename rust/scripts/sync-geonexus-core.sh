#!/usr/bin/env bash
# Refresh the vendored GeoNexus Rust SDK from its repository.
#
# The SDK is vendored (not a git dependency) because cargo cannot reach
# github.com from this network, and because a build should not depend on a
# remote being up. Run this after an SDK release, then commit vendor/ together
# with any API changes the new version requires.
#
# Usage: scripts/sync-geonexus-core.sh [path-to-GeoNexusSDK-Rs]
set -euo pipefail

SRC="${1:-${GEONEXUS_SDK_RS:-$HOME/GeoNexusSDK-Rs}}"
DEST="$(cd "$(dirname "$0")/.." && pwd)/vendor/geonexus-core"

if [ ! -f "$SRC/Cargo.toml" ]; then
  echo "not an SDK checkout: $SRC" >&2
  echo "pass the path: scripts/sync-geonexus-core.sh /path/to/GeoNexusSDK-Rs" >&2
  exit 1
fi

rm -rf "$DEST"
mkdir -p "$DEST"
rsync -a --exclude '.git' --exclude 'target' --exclude '.github' "$SRC/" "$DEST/"

version=$(grep -m1 '^version' "$DEST/Cargo.toml")
echo "geonexus-core vendored: $version"
echo "run: cargo test"
