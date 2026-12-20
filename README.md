# random

**random** is a desktop workbench for AI coding agents, made by **Random Resources Labs**. Agents read, edit and run
your projects while you watch their changes, terminal and browser side by side, and every command they run stays
inside a sandbox with network rules you control. random runs on macOS, Windows and Linux, with its own agent engine and
any OpenAI-compatible model: cloud providers, a self-hosted gateway, or local models.

<img src="docs/brand/kit/random-app-icon-512.png" alt="random" width="96">

## Download

Get the newest installer from the [Releases page](https://github.com/RANDOM-RESOURCES-LABS/random-x/releases/latest).

| Your computer | Download | Then |
|---|---|---|
| **Mac** (Apple silicon or Intel) | `random_<version>_universal.dmg` | Open it, drag **random** to Applications. First start: right-click **random** → **Open** → **Open**. |
| **Windows** (most PCs) | `random_<version>_x64-setup.exe` | Run it. If "Windows protected your PC" shows: **More info** → **Run anyway**. Managed installs: the `.msi`. |
| **Windows on ARM** (Snapdragon, Surface Pro X) | `random_<version>_arm64-setup.exe` | As above. |
| **Ubuntu / Debian / Mint** | `random_<version>_amd64.deb` | `sudo apt install ./random_<version>_amd64.deb` |
| **Fedora / openSUSE** | `random-<version>-1.x86_64.rpm` | `sudo dnf install ./random-<version>-1.x86_64.rpm` |
| **Any other Linux** | `random_<version>_amd64.AppImage` | `chmod +x random_*.AppImage` and open it. |

random updates itself (Settings → General → Updates). Installers are not yet signed with Apple or Microsoft
certificates, which is why the first start needs the extra click.

**Requirements:** macOS 11+, Windows 10/11 (WebView2 is installed by the setup if missing), or a Linux desktop with
WebKitGTK 4.1 (Ubuntu 22.04+, Debian 12+, Fedora 38+). For agent commands in containers: Docker. For the strongest
sandbox on Linux: `bubblewrap` and `socat`.

## Getting started
1. Open random → **Settings → Models** and add a provider (an API key, a gateway address, or a local model).
2. **New session**, pick a project folder, describe the work.
3. Optional: **Settings → Engine & safety** for the helper model, network rules and where agent commands run;
   **Plugins** for connectors (GitHub, Notion, Slack, …) and skills; **Settings → Sessions → Sidebar** to choose what
   the sidebar shows.

## Features
| | |
|---|---|
| Sessions | streaming replies; messages sent while the agent works show at once and reach it at its next step; plans, checkpoints and roll back; long chats summarised automatically |
| Workspace | Changes (review, stage, commit with a drafted message), terminal, browser with dev-server preview, files, artifacts; save pictures and files from the chat |
| Safety | every agent command goes through a network gateway (allow list, audit log) and an OS sandbox (macOS Seatbelt, Linux bubblewrap) or a Docker container; output and time limits on every command |
| Agents | main agents and helpers, each with its own model and permissions; subagents; automations on a schedule; pictures read by a model that sees them |
| Connectors | MCP servers (local and online), plus a library of free ones; skills, including those from Claude plugins |
| Remote control | continue a session from your phone over your private network (Tailscale), with a pairing code |
| Traces | OpenTelemetry export (`docker/otel` has a collector + Jaeger) |

## Build from source
Needs Node.js 22, Rust (stable) and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for your
system.
```bash
git clone https://github.com/RANDOM-RESOURCES-LABS/random-x.git && cd random-x/app
npm ci
npm run tauri dev        # live desktop app
npm run tauri build      # installers for this computer in src-tauri/target/release/bundle/
```
Or open the repository in **GitHub Codespaces** (`.devcontainer/`): everything is installed on first start.
Developer notes, checks and layout: [`app/README.md`](app/README.md). Releases: push a tag `app-vX.Y.Z` (version in
`app/package.json`, `app/src-tauri/tauri.conf.json`, `app/src-tauri/Cargo.toml`, notes in `docs/releases/`): the
`app` workflow builds every installer above and publishes them with the in-app update file.

## Repository
| Path | What |
|---|---|
| `app/` | the random desktop app (Tauri 2 + SolidJS, Rust agent engine) |
| `config/`, `tools/`, `install/`, `models/` | the OpenCode setup and its cross-platform installer: see [`docs/OPENCODE_SETUP.md`](docs/OPENCODE_SETUP.md) |
| `docker/` | container sandbox (`docker/sandbox`), OpenTelemetry stack (`docker/otel`), and headless worker (`docker/worker`) |
| `docs/releases/` | release notes for each `app-v*` release |
| `.github/workflows/` | `test` (every push: Linux + Windows), `upstream` (daily: new OpenCode releases), `app` (app checks; installers on `app-v*` tags) |

## Licence
© Random Resources Labs. All rights reserved. The source is published for reference; no licence to use, copy or
redistribute it is granted unless stated otherwise.

## Security
Report a vulnerability privately through GitHub's **Security → Report a vulnerability** on this repository; please do
not open a public issue for it.
