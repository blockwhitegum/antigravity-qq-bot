#!/usr/bin/env bash
# Antigravity QQ-Agent — Native macOS Setup Script (Apple Silicon arm64 & Intel x64)
# Zero Docker Desktop, Zero Electron QQ.app required!

set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ARCH="$(uname -m)"
echo "=== Antigravity QQ-Agent Native macOS Setup ==="
echo "Project : $PROJECT_DIR"
echo "Arch    : $ARCH ($(uname -s))"

# 1. Check Node.js >= 22.5 (for built-in node:sqlite + FTS5 + native WebSocket)
if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] Node.js not found. Install Node.js 24+ via Homebrew:"
  echo "        brew install node"
  exit 1
fi

NODE_VER="$(node -v)"
echo "Node.js : $NODE_VER"
node -e "import('node:sqlite').then(({DatabaseSync})=>{const d=new DatabaseSync(':memory:');d.exec('CREATE VIRTUAL TABLE t USING fts5(x)');console.log('SQLite FTS5: OK');})" || {
  echo "[ERROR] Your Node.js ($NODE_VER) lacks built-in node:sqlite FTS5. Please upgrade to Node 22.5+ / 24+ (brew install node)."
  exit 1
}

# 2. Initialize config.json & native Lagrange.OneBot appsettings.json (matched Reverse WS token)
cd "$PROJECT_DIR"
node scripts/init-lagrange-macos.mjs

# 3. Install Antigravity Global Plugin (~/.gemini/config/plugins/qq-agent/)
node scripts/install-plugin.mjs

# 4. Run full verification test suite
npm test

echo ""
echo "=== Next Steps on MacBook (Zero Docker!) ==="
echo "1. Open Antigravity App -> Plugins -> Installed -> Enable 'QQ Agent (Memory-First)'."
echo "   Confirm CHAT_MODEL=gemini-helium-high, CONSOLIDATOR_MODEL=gemini-helium-medium, ONEBOT_TRANSPORT=reverse-ws,"
echo "   and enter your ALLOW_GROUPS and OWNER_QQ."
echo "2. Download native macOS Lagrange.OneBot (no Docker, no QQ.app):"
if [ "$ARCH" = "arm64" ]; then
  echo "   Target build: osx-arm64 (Apple Silicon) from https://github.com/LagrangeDev/Lagrange.Core/releases"
else
  echo "   Target build: osx-x64 (Intel Mac) from https://github.com/LagrangeDev/Lagrange.Core/releases"
fi
echo "   Extract the Lagrange.OneBot binary into: $PROJECT_DIR/lagrange/"
echo "   (appsettings.json is ALREADY pre-configured in $PROJECT_DIR/lagrange/appsettings.json!)"
echo "3. Run native Lagrange.OneBot and scan the QR code with your bot QQ:"
echo "   cd \"$PROJECT_DIR/lagrange\" && chmod +x ./Lagrange.OneBot && ./Lagrange.OneBot"
echo "4. Open the Management WebUI (Memory + Thinking Process + Context + Persona Editor):"
echo "   http://127.0.0.1:3190/?token=\$(cat \"$PROJECT_DIR/data/control-token\")"
