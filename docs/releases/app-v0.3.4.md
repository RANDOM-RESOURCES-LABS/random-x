**random 0.3.4**: the Mac installer is back in the release, with everything from 0.3.4: what you send shows at once, deleting a chat no longer freezes the window, and agents know what they can do.

## Fixed
- **What you send shows at once.** A message sent while the agent works appears in the chat straight away, marked
  "waiting for the agent's next step" or "queued: sends when the agent finishes". Before, it could stay out of sight
  for many minutes.
- **Deleting a chat no longer freezes the window.** The engine's work now runs beside the window instead of on it,
  and a deleted chat's folder is tidied afterwards.
- **No more early summaries after a screenshot.** A screenshot was counted as if it were 150,000 words, so short
  chats were summarised and the picture was lost. Pictures now count as what they cost a model.
- **Connectors:** Reconnect tries again (also for ones that need a sign-in), the status updates by itself, Refresh
  and Remove take effect at once, and a connector that stopped says why.

## What's new
- **Agents know their tools.** Every agent is told which tools it has this turn, so it uses them instead of saying
  it can't.
- **Pictures on demand.** Agents can ask a model that sees pictures about a screenshot or an image file, as often as
  they need.
- **Helpers.** The auto agent can hand work to your configured helpers (designer, reviewer, GitHub, design critic),
  each with its own instructions and model.
- **Skills from your Claude plugins** can be found and used by every agent.

## Downloads
| Device                      | File                          |
| --------------------------- | ----------------------------- |
| Mac (Apple silicon or Intel) | `random_0.3.4_universal.dmg` |
| Windows                     | `random_0.3.4_x64-setup.exe` (or `.msi`); ARM: `random_0.3.4_arm64-setup.exe` |
| Linux: Ubuntu, Debian, Mint | `random_0.3.4_amd64.deb`      |
| Linux: Fedora, openSUSE     | `random-0.3.4-1.x86_64.rpm`   |
| Linux: any other            | `random_0.3.4_amd64.AppImage` |

## Opening it the first time
These builds are not signed with an Apple or Microsoft certificate yet:

- **Mac:** right-click (or Control-click) **random** in Applications → **Open** → **Open**. Or System Settings →
  Privacy & Security → **Open Anyway**.
- **Linux AppImage:** `chmod +x random_*.AppImage`, then open it.
