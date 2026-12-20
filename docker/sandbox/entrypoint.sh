#!/usr/bin/env bash
set -euo pipefail

# Deterministic Xvfb virtual display for pixel-accurate UI rendering & coordinate mapping.
DISPLAY_NUM="${DISPLAY:-:99}"
SCREEN_SPEC="${XVFB_WHD:-1440x900x24}"

Xvfb "$DISPLAY_NUM" -screen 0 "$SCREEN_SPEC" -ac -nolisten tcp >/tmp/xvfb.log 2>&1 &
XVFB_PID=$!
trap 'kill "$XVFB_PID" 2>/dev/null || true' EXIT

exec "$@"
