# OpenCode setup

Cross-platform OpenCode configuration: agents, skills, plugins, network gateway rules, and a single installer for
macOS, Windows and Linux, plus a daily check that tests every new OpenCode release against it. OpenCode itself is not
forked: this installs cleanly on top of standard OpenCode.

## Install on a machine
Needs: `git` and Node.js 20+ (the installer offers to install Node if missing).

macOS / Linux:
```bash
git clone https://github.com/RANDOM-RESOURCES-LABS/random-x.git ~/.random-x && ~/.random-x/install/install.sh
```

Windows (PowerShell):
```powershell
git clone https://github.com/RANDOM-RESOURCES-LABS/random-x.git "$HOME\.random-x"; & "$HOME\.random-x\install\install.ps1"
```

It installs the tested OpenCode version if OpenCode is missing, copies the setup into OpenCode's config folder (files
it replaces are saved in `eg-backups/<time>/` there, never deleted), merges optional private machine overrides from
`~/.random/opencode-private.json` and `~/.random/private-config/` when present, builds the plugins, installs the
screenshot browser, then checks everything loads and prints a PASS/WARN/FAIL table.

**Update:** run the same installer again. It pulls the latest setup first (if your copy has no local changes).

Options: `--proxy-url URL` / `--local-url URL` (model gateway addresses), `--no-browsers`, `--no-cli`, `--no-pull`.

## Keys (never in this repo)
Copy the key from your provider, then run (reads the clipboard, stores the key with `0600` permissions or in the OS
keychain, clears the clipboard, tests it, and never prints it):
```bash
node ~/.random-x/tools/eg-opencode.mjs set-key gateway
```
Names: `gateway` (self-hosted OpenAI-compatible gateway), `local-model` (local model server), `deepseek`, `github`
(GitHub connector). Connectors that sign in through the browser (Notion, Slack, Supabase, …): `opencode mcp auth <name>`.

## Check a machine
```bash
node ~/.random-x/tools/eg-opencode.mjs check          # add --live for one real model call
```

## Models (found automatically)
Auto-detected providers (`gateway`, `local`, plus any private providers in `~/.random/opencode-private.json`) list no
models in `config/opencode.json`. On each install, the installer queries `/v1/models` (and `/model/info` when served by
LiteLLM) and writes detected models into the installed config, falling back to `~/.config/opencode/eg-models-cache.json`
or `models/overrides.json` when offline.

## Keeping up with OpenCode
- `OPENCODE_VERSION` is the newest OpenCode release checks passed on.
- Every day the `upstream` workflow tests newer OpenCode releases on macOS, Windows and Linux, opening a PR on pass or
  an issue on failure.
- Tracked upstream workarounds live in `upstream.json`.

## What is inside
| Path | What |
|---|---|
| `config/` | OpenCode config template (`opencode.json`), `EG_AGENTS.md`, `agents/`, `skills/`, `plugins/` |
| `gateway/` | Default network & filesystem sandbox rules (`~/.random/gateway.json`) |
| `tools/eg-opencode.mjs` | `install`, `check`, `capture`, `set-key`, `upstream`, `bump` |
| `install/` | macOS/Linux (`install.sh`) and Windows (`install.ps1`) entry scripts |
| `app/` | the **random** desktop app (Tauri 2 + SolidJS + Rust native engine) |
| `docs/releases/` | release notes for `app-v*` tags |
| `.github/workflows/` | `test`, `upstream`, `app`, and manual worker workflows |
