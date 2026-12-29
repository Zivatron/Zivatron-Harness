#!/usr/bin/env bash
set -euo pipefail

REPO_URL="${ZIVATRON_REPO_URL:-https://github.com/Zivatron/Zivatron-Harness.git}"
INSTALL_DIR="${ZIVATRON_INSTALL_DIR:-$HOME/.zivatron-app}"
ZIVATRON_HOME_DIR="${ZIVATRON_HOME:-$HOME/.harness}"
MIN_NODE_MAJOR=22
MIN_NODE_MINOR=5

echo ""
echo "⚡ Zivatron Harness Installer (macOS / Linux)"
echo "   Repository  : $REPO_URL"
echo "   Install Dir : $INSTALL_DIR"
echo "   Data Home   : $ZIVATRON_HOME_DIR"
echo ""

# 1. Check Git
if ! command -v git >/dev/null 2>&1; then
  echo "Error: git is required but was not found on PATH." >&2
  echo "Install Git from: https://git-scm.com/downloads" >&2
  exit 1
fi

# 2. Check Node.js >= 22.5.0
if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}+ is required (uses built-in node:sqlite)." >&2
  echo "Install Node.js 22 LTS from: https://nodejs.org/" >&2
  exit 1
fi

NODE_VER_RAW="$(node -p "process.versions.node")"
NODE_MAJOR="${NODE_VER_RAW%%.*}"
NODE_REST="${NODE_VER_RAW#*.}"
NODE_MINOR="${NODE_REST%%.*}"

if [ "$NODE_MAJOR" -lt "$MIN_NODE_MAJOR" ] || { [ "$NODE_MAJOR" -eq "$MIN_NODE_MAJOR" ] && [ "$NODE_MINOR" -lt "$MIN_NODE_MINOR" ]; }; then
  echo "Error: Found Node.js v${NODE_VER_RAW}, but Zivatron Harness requires Node.js >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0." >&2
  echo "Upgrade to Node.js 22 LTS from: https://nodejs.org/" >&2
  exit 1
fi

if ! command -v npm >/dev/null 2>&1; then
  echo "Error: npm is required but was not found on PATH." >&2
  exit 1
fi

echo "✓ Found git ($(git --version | awk '{print $3}')) and Node.js v${NODE_VER_RAW}"

# 3. Clone or fast-forward update
if [ -d "$INSTALL_DIR/.git" ]; then
  echo "→ Updating existing installation in $INSTALL_DIR..."
  git -C "$INSTALL_DIR" pull --ff-only
elif [ -e "$INSTALL_DIR" ] && [ -n "$(ls -A "$INSTALL_DIR" 2>/dev/null || true)" ]; then
  echo "Error: $INSTALL_DIR already exists and is not a Zivatron Harness git checkout." >&2
  echo "Set ZIVATRON_INSTALL_DIR to a different path and re-run." >&2
  exit 1
else
  echo "→ Cloning Zivatron Harness into $INSTALL_DIR..."
  git clone "$REPO_URL" "$INSTALL_DIR"
fi

# 4. Install dependencies & build
cd "$INSTALL_DIR"
echo "→ Installing dependencies..."
if [ -f "package-lock.json" ]; then
  npm ci
else
  npm install
fi

echo "→ Building Zivatron Harness packages..."
npm run build

# 5. Ensure ZIVATRON_HOME & generate a persistent random access token if missing
mkdir -p "$ZIVATRON_HOME_DIR"
chmod 700 "$ZIVATRON_HOME_DIR" 2>/dev/null || true
TOKEN_FILE="$ZIVATRON_HOME_DIR/.access-token"
if [ ! -s "$TOKEN_FILE" ]; then
  node -e "const crypto = require('node:crypto'); process.stdout.write(crypto.randomBytes(24).toString('hex'));" > "$TOKEN_FILE"
  chmod 600 "$TOKEN_FILE" 2>/dev/null || true
  echo "✓ Generated secure random Agent Host access token at $TOKEN_FILE"
else
  echo "✓ Preserving existing Agent Host access token at $TOKEN_FILE"
fi

# 6. Create start-zivatron.sh launcher
LAUNCHER="$INSTALL_DIR/start-zivatron.sh"
cat > "$LAUNCHER" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export ZIVATRON_HOME="${ZIVATRON_HOME:-$HOME/.harness}"
export ZIVATRON_HOST="${ZIVATRON_HOST:-127.0.0.1}"
export ZIVATRON_PORT="${ZIVATRON_PORT:-4310}"

mkdir -p "$ZIVATRON_HOME"
TOKEN_FILE="$ZIVATRON_HOME/.access-token"
if [ -z "${ZIVATRON_TOKEN:-}" ]; then
  if [ ! -s "$TOKEN_FILE" ]; then
    node -e "const crypto = require('node:crypto'); process.stdout.write(crypto.randomBytes(24).toString('hex'));" > "$TOKEN_FILE"
    chmod 600 "$TOKEN_FILE" 2>/dev/null || true
  fi
  export ZIVATRON_TOKEN="$(tr -d '\r\n' < "$TOKEN_FILE")"
fi

DISPLAY_HOST="$ZIVATRON_HOST"
if [ "$DISPLAY_HOST" = "0.0.0.0" ] || [ "$DISPLAY_HOST" = "::" ]; then
  DISPLAY_HOST="127.0.0.1"
fi
WORKBENCH_URL="http://${DISPLAY_HOST}:${ZIVATRON_PORT}/?token=${ZIVATRON_TOKEN}"

if [ "${ZIVATRON_NO_OPEN:-0}" != "1" ]; then
  (
    for _ in $(seq 1 30); do
      if curl -fsS "http://${DISPLAY_HOST}:${ZIVATRON_PORT}/health" >/dev/null 2>&1; then
        if command -v open >/dev/null 2>&1; then
          open "$WORKBENCH_URL" >/dev/null 2>&1 || true
        elif command -v xdg-open >/dev/null 2>&1; then
          xdg-open "$WORKBENCH_URL" >/dev/null 2>&1 || true
        fi
        break
      fi
      sleep 0.5
    done
  ) &
fi

exec node "$SCRIPT_DIR/packages/server/dist/cli.js" "$@"
EOF
chmod +x "$LAUNCHER"

# 7. Optional ~/.local/bin/zivatron shim
LOCAL_BIN="$HOME/.local/bin"
if mkdir -p "$LOCAL_BIN" 2>/dev/null; then
  ln -sf "$LAUNCHER" "$LOCAL_BIN/zivatron"
  CLI_INSTALLED=1
else
  CLI_INSTALLED=0
fi

echo ""
echo "✅ Zivatron Harness installed successfully!"
echo ""
echo "To start Zivatron Harness:"
echo "  $LAUNCHER"
if [ "$CLI_INSTALLED" -eq 1 ]; then
  echo "  (or run 'zivatron' if $LOCAL_BIN is on your PATH)"
fi
echo ""
echo "To run the Rig Preflight Diagnostic:"
echo "  $LAUNCHER preflight"
echo ""
