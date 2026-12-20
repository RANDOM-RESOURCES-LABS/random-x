**random 0.3.7**: real dev servers, an agent that checks its own work in a browser, a steadier window, a working
terminal, symbols for Python projects, and your Claude Code rules in every chat.

## What's new
- **Servers that run properly.** Servers & Terminal now runs each server itself: it finds them in the project
  (package.json scripts, Django, FastAPI, Flask, Procfile, VS Code tasks, a plain site), gives each a free port,
  shows whether it is starting, running or failed, keeps its output, and has Start, Stop, Restart and Open. They
  are saved in the project's `.claude/launch.json`, the file Claude Code uses too, and stop when random quits.
- **The agent checks its own work.** After changing a page it starts the server and looks at it in a hidden
  browser (Chrome, Edge, Chromium or Brave) at phone and desktop width: it sees a screenshot, the text, the
  buttons and fields, and every console error, crash and failed request, can click and type to try what it
  built, and fixes what it finds before it says it is done.
- **Your rules from other tools.** Chats now also follow `~/.claude/CLAUDE.md`, `~/.config/opencode/AGENTS.md`
  and Claude Code's memory for the folder, as those tools do.
- **New folder** in the folder picker: name it, and random makes it and opens it (on this computer).
- **Symbols & AST understands Python**: classes, methods, functions, constants, imports and calls.

## Fixed
- **Error messages say what went wrong.** Many screens showed a general sentence ("Could not …") instead of the
  reason the app gave; they now show the reason.
- **Opening a chat asks the engine less.** Lists that several parts of the screen ask for at once are fetched
  once, a chat's changes are no longer worked out again when nothing changed, and long conversations open directly
  at the latest messages without mounting older rows or folded tool outputs first.
- **Panes that stayed empty or only drew when you moved the mouse.** Slow work (git, reading skill files,
  listing folders) no longer holds up the window, and the window keeps drawing after the screen was locked or the
  app was hidden.
- **The terminal never started** in the desktop app ("Could not start terminal"). It starts now, and if a shell
  cannot start the panel says why.
- **Symbols & AST said "Building" forever** and kept the app busy (about four times the usual CPU while idle).
- **A finished plan stayed pinned above the reply box** like a question. It now stays in the chat, and the box is
  ready for your next request.
- **Add folder** shows what went wrong instead of doing nothing, and a folder made inside a No-folder chat shows
  its own name instead of "No folder".

## Downloads
| Device                       | File                                                                          |
| ---------------------------- | ----------------------------------------------------------------------------- |
| Mac (Apple silicon or Intel) | `random_0.3.7_universal.dmg`                                                  |
| Windows                      | `random_0.3.7_x64-setup.exe` (or `.msi`); ARM: `random_0.3.7_arm64-setup.exe` |
| Linux: Ubuntu, Debian, Mint  | `random_0.3.7_amd64.deb`                                                      |
| Linux: Fedora, openSUSE      | `random-0.3.7-1.x86_64.rpm`                                                   |
| Linux: any other             | `random_0.3.7_amd64.AppImage`                                                 |

## Opening it the first time
These builds are not signed with an Apple or Microsoft certificate yet:

- **Mac:** right-click (or Control-click) **random** in Applications → **Open** → **Open**. Or System Settings →
  Privacy & Security → **Open Anyway**.
- **Linux AppImage:** `chmod +x random_*.AppImage`, then open it.
