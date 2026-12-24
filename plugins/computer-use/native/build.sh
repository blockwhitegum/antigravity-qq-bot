#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
OUT_DIR="${CUA_BIN_DIR:-$PLUGIN_ROOT/bin}"
OUT_BIN="$OUT_DIR/MacCuaHelper"
TMP_BIN="$OUT_DIR/.MacCuaHelper.tmp.$$"
MODULE_CACHE="${TMPDIR:-/tmp}/antigravity-swift-module-cache"

mkdir -p "$OUT_DIR" "$MODULE_CACHE"
trap 'rm -f "$TMP_BIN"' EXIT

/usr/bin/swiftc \
  -O \
  -module-cache-path "$MODULE_CACHE" \
  -framework Cocoa \
  -framework ApplicationServices \
  -framework ScreenCaptureKit \
  -framework CoreGraphics \
  -framework ImageIO \
  -framework IOKit \
  -framework UniformTypeIdentifiers \
  "$SCRIPT_DIR/MacCuaHelper.swift" \
  -o "$TMP_BIN"

chmod +x "$TMP_BIN"
/usr/bin/codesign --force --sign - --identifier com.antigravity.mac-cua-helper "$TMP_BIN"
mv -f "$TMP_BIN" "$OUT_BIN"
echo "Built native helper: $OUT_BIN"
