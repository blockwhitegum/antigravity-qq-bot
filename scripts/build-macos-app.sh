#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_NAME="Antigravity QQ Agent"
APP_BUNDLE="$PROJECT_DIR/dist/${APP_NAME}.app"
MACOS_DIR="$APP_BUNDLE/Contents/MacOS"
RES_DIR="$APP_BUNDLE/Contents/Resources"
MODULE_CACHE="/tmp/swift-module-cache"
ICONSET_DIR="/tmp/qq-agent-AppIcon.iconset"

mkdir -p "$MACOS_DIR" "$RES_DIR" "$MODULE_CACHE"

echo "=== Building Native macOS App: ${APP_NAME}.app ==="
echo "1. Generating Aurora AppIcon.icns..."
/usr/bin/swift -module-cache-path "$MODULE_CACHE" "$PROJECT_DIR/scripts/generate-icon.swift" "$ICONSET_DIR"
/usr/bin/iconutil -c icns "$ICONSET_DIR" -o "$RES_DIR/AppIcon.icns"
rm -rf "$ICONSET_DIR"

echo "2. Compiling SwiftUI sources (arm64 native)..."
/usr/bin/swiftc \
  -O \
  -parse-as-library \
  -target arm64-apple-macosx14.0 \
  -module-cache-path "$MODULE_CACHE" \
  "$PROJECT_DIR"/macos/Sources/*.swift \
  -o "$MACOS_DIR/AntigravityQQAgent"

echo "3. Writing Info.plist..."
cat > "$APP_BUNDLE/Contents/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>Antigravity QQ Agent</string>
  <key>CFBundleExecutable</key>
  <string>AntigravityQQAgent</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>com.antigravity.qq-agent</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Antigravity QQ Agent</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
EOF

echo "4. Ad-hoc signing app bundle..."
/usr/bin/codesign --force --deep --sign - "$APP_BUNDLE"

echo "5. Installing to ~/Applications/${APP_NAME}.app..."
mkdir -p "$HOME/Applications"
rm -rf "$HOME/Applications/${APP_NAME}.app"
cp -R "$APP_BUNDLE" "$HOME/Applications/${APP_NAME}.app"

echo "=== Built Successfully ==="
file "$MACOS_DIR/AntigravityQQAgent"
ls -la "$HOME/Applications/${APP_NAME}.app"
