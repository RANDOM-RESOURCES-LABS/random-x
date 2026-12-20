# random: notes for agents

Read `README.md` for what this repository is, and `app/README.md` for the desktop app (`app/`).

## Commands
- Install / update this machine's OpenCode setup: `node tools/eg-opencode.mjs install` (add `--no-pull` while developing here).
- Check: `node tools/eg-opencode.mjs check` (`--live` adds one model call on OpenCode's free model).
- Save live public edits from `~/.config/opencode` into the repo: `node tools/eg-opencode.mjs capture`.
- Tool tests: `node --test tools/models.test.mjs tools/cli-owner.test.mjs` (uses a local stand-in server).
- Syntax & parity: `node --check tools/eg-opencode.mjs && node tools/release-check.mjs`.
- Desktop app (`app/`): see `app/README.md` for web and Rust gates. Release = tag `app-vX.Y.Z` (workflow `app`).

## Rules for this repo
- `config/opencode.json` is a template: `@@CLOUD_URL@@`, `@@LOCAL_URL@@`, `@@HOME@@` are filled per machine.
  Write it in OpenCode's V2 shape (`providers`, `permissions` list, `agents`, `mcp.servers` with `command` arrays).
  OpenCode silently drops malformed entries; `check` compares what it kept with the template, so run it.
- OpenAI-compatible gateway / local providers' models are auto-detected (`tools/models.mjs`): never list them in
  `config/opencode.json`; names and limits go in `models/overrides.json` (or private per-machine overrides in
  `~/.random/opencode-private.json`, never committed).
- Never commit keys or personal endpoints. Config points at key files (`{file:...}`) or variables (`{env:...}`);
  `set-key` stores them.
- Plugins in `config/plugins/<name>` are discovered from the config folder; do not add a `plugins` list.
- MCP servers that act outside OpenCode's permission rules (`shell`, `filesystem`, `docker`, `git`, `fetch`) stay
  `"disabled": true` by default.
- CI minutes: pushes test Linux + Windows; macOS runs for releases and manual workflow dispatches.
