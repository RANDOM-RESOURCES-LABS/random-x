#!/usr/bin/env bash
# random OpenCode setup for macOS and Linux. First time:
#   git clone https://github.com/RANDOM-RESOURCES-LABS/random-x.git ~/.random-x && ~/.random-x/install/install.sh
# Later (update): run the same script again. Options are passed on (see: node tools/eg-opencode.mjs).
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if ! command -v node >/dev/null 2>&1; then
  if [[ "$(uname)" == "Darwin" ]] && command -v brew >/dev/null 2>&1; then
    echo "Node.js is missing: installing it with Homebrew."
    brew install node
  else
    echo "Node.js 20 or newer is needed: https://nodejs.org (or your package manager), then run this again."
    exit 1
  fi
fi
major="$(node -p 'process.versions.node.split(".")[0]')"
if (( major < 20 )); then
  echo "Node.js $(node -v) is too old; 20 or newer is needed. Update it, then run this again."
  exit 1
fi
exec node "$REPO/tools/eg-opencode.mjs" install "$@"
