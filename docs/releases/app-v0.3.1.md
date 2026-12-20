**random 0.3.1**: the crash on the first message is fixed, the app is quicker, and you can carry on from your phone.

## Fixed
- **No more crash on the first message.** Sending anything (even "hi") closed the app in 0.3.0.
- **Picking a model sticks.** Orchestrator, Executor and the other routes now save at once instead of waiting and
  showing "The engine is still reloading".
- **Quicker.** Reading files, listing folders, git and message lists no longer freeze the window while they work.
- **Worktrees work** in the desktop app: start one, open a session in it, merge it back or discard it.
- **Safer helpers.** A helper agent that edits a single function now asks first, like any other edit.

## What's new
- **Remote control.** Settings → Remote control: turn it on, open the address on your phone (Tailscale on), type
  the 6-digit code. Your sessions follow you; the work still runs on the computer. Each session can be hidden from
  phones in its overview.
- **@ and / in the message box.** `@` finds files in the session's folder and sends the one you pick with your
  message. `/` lists /compact, /new, your agents, your saved prompts (`.claude/commands`, `.random/commands`) and
  your skills.
- **Claude as a provider.** Models → Add a provider → With an API key: the key goes into the system keychain, and
  the models it can use are listed straight away.
- **Moving chat backgrounds** for each theme, and **Reduce motion** in Appearance.
- **Overview:** Arrange is an icon; Subagents and Activity fold shut.
- **A guide for animation work** (Motion, anime.js, Lottie, Konva, Two.js, Lume, Motion Canvas, Manim, gifenc and
  more) so agents pick the right library.

## Downloads
| Device | File |
|---|---|
| Mac (Intel) | `random_0.3.1_x64.dmg` |
| Linux: Ubuntu, Debian, Mint | `random_0.3.1_amd64.deb` |
| Linux: Fedora, openSUSE | `random-0.3.1-1.x86_64.rpm` |
| Linux: any other | `random_0.3.1_amd64.AppImage` |

Windows and Apple-silicon builds come with the next release run (the build service is paused).

## Opening it the first time
These builds are not signed with an Apple or Microsoft certificate yet:
- **Mac:** right-click (or Control-click) **random** in Applications → **Open** → **Open**. Or System Settings →
  Privacy & Security → **Open Anyway**.
- **Linux AppImage:** `chmod +x random_*.AppImage`, then open it.
