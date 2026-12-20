# random app (`app/`)

Shown to people as **random** with the brand logo (kit in `docs/brand/kit/`; no X on screen); code, repo and tags use `random-x`. Logo in code: `src/ui/Brand.tsx` (the kit's paths); app icons: `npm run icons` from `src-tauri/icons/source.svg`.

Agent workbench built with Tauri 2 (desktop shell, `src-tauri/`) + SolidJS + TypeScript (screens, `src/`).

## Commands (in `app/`)

| What                       | Command                                                                                                                                                                     |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Install                    | `npm ci`                                                                                                                                                                    |
| Web UI in a browser        | `npm run dev` (http://localhost:1420); shows this computer's engine through a dev-server-only endpoint (`dev/localEngine.ts`, same-origin + localhost only, not in builds)  |
| Desktop app, live          | `npm run tauri dev`                                                                                                                                                         |
| Gates                      | `npm run lint && npm run format:check && npm run typecheck && npm test` and in `src-tauri/`: `cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test` |
| Installer for this machine | `npm run tauri build` (macOS `.app` + `.dmg` in `src-tauri/target/release/bundle/`)                                                                                         |
| App icons                  | `npm run icons` (from `src-tauri/icons/source.svg`)                                                                                                                         |

## Layout

- `src/theme/`: themes (palettes + accents), chat backgrounds, contrast maths. `themes.test.ts` checks every theme
  and accent against WCAG AA; a new theme must pass it.
- `src/settings/`: look-and-feel settings (versioned, kept in local storage, repaired field by field, synced
  between windows).
- `src/engine/`: connections to OpenCode engines (`connection.ts`), the live store (`store.ts`), the open session's
  timeline (`sessionView.ts`), agents/models per folder (`choices.ts`, names and ids only: model settings carry keys
  and are never shown), questions (`forms.ts`), and pure helpers (`sessions.ts`: state, marks, dots, sidebar groups, search; `selectors.ts`).
- `src/screens/`: Home (start page), Sessions (active and archived), Session (timeline, plan, composer, Changes,
  Run), Inbox, Projects, Machines, Appearance. `src/nav.ts`: moving between screens.
- `src/ui/`: sidebar (sessions, dots, groups), session menu and its dialogs, popup menu, search, avatars, glyphs, messages, safe Markdown with Run, dialog, pickers (agent, model, effort),
  dictation.
- `src/platform/`: what comes from the desktop shell (works in a plain browser too, for remote control over Tailscale).
- `src/styles/tokens.css`: generated scales (`ui-tokens` skill; command at the top of the file). Colours come from
  the theme at run time.

## Releasing

Bump `version` in `package.json`, `src-tauri/tauri.conf.json` and `src-tauri/Cargo.toml`, add
`docs/releases/app-vX.Y.Z.md`, then push the tag `app-vX.Y.Z`: the `app` workflow (tauri-action) builds the macOS
universal `.dmg`, Windows x64 (`.exe` + `.msi`) and ARM64 (`.exe`), and Linux (`.deb`, `.rpm`, `.AppImage`)
installers, publishes the release with the notes file, and uploads `latest.json` for in-app updates (signed with
`TAURI_SIGNING_PRIVATE_KEY`). Apple / Windows code signing starts once the `APPLE_*` secrets (and a Windows
certificate) are added; until then the release notes explain the first-start click.
