Second major release of the **random** workbench (`app-v0.2.0`).

## What's new
- **Antigravity & Claude-style Settings**: Two-column searchable Settings (`⌘,`, `⌘F` search, `< 720px` sheet), Shortcuts editor, Notification volume & sample, Appearance typography/font size/contrast, Environment secrets & variables, Browser preferences, Data export & cleanup, and Model limits rings.
- **Decision Cards & Extensions Library**: Structured `question` tool decision cards (`1..N` keyboard shortcuts, `(Recommended)` badge, `Other…`, side-by-side preview) and a curated Extensions Library with one-click `opencode.json` editing.
- **Native RANDOM Rust Engine (Preview)**: `EngineDriver` abstraction + Rust SQLite/WAL agent loop (`read`, `write`, `edit`, `shell`, `list`, `search`, `todo_write`, `todo_read`), lazy MCP host, incremental code index, and Settings → Machines engine switch.
- **Workspace & Composer Upgrades**: Draggable workspace/overview panes, Antigravity-style Attach (`+`, workspace file search, paste, drag-and-drop), automatic proxy usage log detection, Search & Command Palette (`⌘K`) with type tabs, and 3-dot viewport picker in Browser preview.
- **3-in-1 Orchestrator, Git Diff & Mobile Simulator**: Unified Planner/Builder/Reviewer routing, structured API Key / Proxy / Custom Endpoint setup, line-numbered Working & Committed Git Diffs, and iOS/Android Simulator controls.

## How to open an unsigned app
`app-v0.2.0` is unsigned while shared only with invited repo members:
- **macOS**: Right-click (or Control-click) `random.app` → **Open**, or open **System Settings → Privacy & Security → Open Anyway**.
- **Windows**: In the SmartScreen prompt, click **More info → Run anyway**.
- **Linux**: Run `chmod +x random_*.AppImage` and launch it.
