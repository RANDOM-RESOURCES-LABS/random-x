#!/usr/bin/env bash
# Codespaces / Dev Container first start: app build deps, the sandbox tools, the shared setup, and keys from
# Codespaces secrets written to the same key files the Mac uses (values never printed).
set -euo pipefail
cd "$(dirname "$0")/.."

sudo apt-get update -qq
sudo apt-get install -y -qq --no-install-recommends \
  libwebkit2gtk-4.1-dev build-essential curl wget file libxdo-dev libssl-dev libayatana-appindicator3-dev \
  librsvg2-dev patchelf bubblewrap socat xclip >/dev/null

# Key files from Codespaces secrets (only the ones that are set).
umask 077
if [ -n "${DEEPSEEK_API_KEY:-}" ]; then
  mkdir -p ~/.config/opencode
  printf %s "$DEEPSEEK_API_KEY" > ~/.config/opencode/deepseek.key
fi

# Same OpenCode config, agents, rules, MCP connectors and network gateway file as every other machine.
node tools/eg-opencode.mjs install --no-pull --no-browsers || echo "Setup check reported problems: run 'node tools/eg-opencode.mjs check' for details."

# App dependencies and the container-mode sandbox image (Docker-in-Docker).
(cd app && npm ci)
if docker info >/dev/null 2>&1; then
  docker build -q -t random-x-sandbox:latest docker/sandbox >/dev/null && echo "Sandbox image ready (random-x-sandbox:latest)."
fi
echo "Ready. Web build: cd app && npm run dev   ·   Gates: see app/README.md"
