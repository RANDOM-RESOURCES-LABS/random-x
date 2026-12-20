**random 0.3.0**: a cleaner layout after Claude Code and Antigravity, a built-in engine that streams its replies, and
safer agent commands.

## What's new
- **A sidebar you set up yourself.** Pick which links show (Search, Projects, Artifacts, Automations, Plugins,
  Agents, All sessions, Inbox) and their order in Settings → Sessions → Sidebar; the rest sit under **More**. Inbox
  shows by itself while something waits for you.
- **Search like Claude's.** One search box (sidebar or ⌘K / Ctrl+K) with type tabs, Recents and Actions, arrow keys,
  and Tab to start a new session with what you typed.
- **New screens:** **Agents** (who does the work, what each may do, recent sessions, start a session with one),
  **Plugins** (connectors, plugins and skills in one place), **Artifacts** (everything agents made, from every project).
- **Connectors laid out like Claude's:** Needs attention, Active, Turned off and Add more, with Reconnect / Turn on.
- **Projects as cards** with search, sort and New project.
- **A shorter session panel:** Instructions, Memory, Connectors, Changes, Servers & Terminal in view; the rest under
  More details. **Knowledge work** layout (Settings → General) hides the coding panels.
- **Replies stream** as the model writes them (built-in engine).
- **Helper model** for small jobs: next-prompt suggestions after each turn (Tab takes the first) and **Write message**
  for commit messages in Changes.
- **Terminal:** shells stay alive while you switch tabs or sessions, non-English characters no longer break, and
  **Run in terminal** for commands the agent suggests.
- **Container sandbox:** agent commands can run in a throwaway Docker container with no network of its own
  (Settings → Engine & safety → Where agent commands run).
- **Traces** to an OpenTelemetry collector (Jaeger compose in `docker/otel`).

## Downloads
| Device | File |
|---|---|
| Mac (Apple silicon and Intel) | `random_0.3.0_universal.dmg` |
| Windows (most PCs) | `random_0.3.0_x64-setup.exe` (or `random_0.3.0_x64_en-US.msi` for managed installs) |
| Windows on ARM (Surface Pro X, Snapdragon laptops) | `random_0.3.0_arm64-setup.exe` |
| Linux: Ubuntu, Debian, Mint | `random_0.3.0_amd64.deb` |
| Linux: Fedora, openSUSE | `random-0.3.0-1.x86_64.rpm` |
| Linux: any other | `random_0.3.0_amd64.AppImage` |

## Opening it the first time
These builds are not signed with an Apple or Microsoft certificate yet:
- **Mac:** right-click (or Control-click) **random** in Applications → **Open** → **Open**. Or System Settings →
  Privacy & Security → **Open Anyway**.
- **Windows:** in the blue "Windows protected your PC" box, click **More info** → **Run anyway**.
- **Linux AppImage:** `chmod +x random_*.AppImage`, then open it.

Once installed, random checks for new versions itself (Settings → General → Updates).
