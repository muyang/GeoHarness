#!/usr/bin/env bash
# Compatibility wrapper: the Rust API is now the default of scripts/dev.mjs, which also
# starts the GeoNodes and Vite. Kept so existing instructions keep working.
exec node "$(dirname "$0")/dev.mjs"
