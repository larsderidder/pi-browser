#!/usr/bin/env bash
# apply-daemon-patch.sh — apply the pi-browser daemon patch: adds the
# /browser-liveness route and removes the age-based browser reaper (superseded
# by lease enforcement). pi-web updates overwrite the patched dist file, so
# run this again after any pi-web upgrade. Idempotent: safe to run any number
# of times. The daemon must be restarted afterwards for the changes to go live.
# Patch source: enforcement/pi-web-browser-liveness.patch (diff against
# enforcement/sessiond.js.orig, the pristine dist copy).

set -euo pipefail

TARGET="${1:-$HOME/.local/lib/node_modules/@jmfederico/pi-web/dist/server/sessiond.js}"
PATCH_DIR="$(cd "$(dirname "$0")" && pwd)"
PATCH="$PATCH_DIR/pi-web-browser-liveness.patch"

if [ ! -f "$TARGET" ]; then
    echo "FAIL: target not found: $TARGET" >&2
    exit 1
fi
if [ ! -f "$PATCH" ]; then
    echo "FAIL: patch not found: $PATCH" >&2
    exit 1
fi

if grep -q "browser-liveness" "$TARGET"; then
    echo "SKIP: $TARGET already carries the browser-liveness route"
    exit 0
fi

/usr/bin/patch "$TARGET" < "$PATCH"
echo "OK: patched $TARGET — restart pi-web-sessiond to load the route"
