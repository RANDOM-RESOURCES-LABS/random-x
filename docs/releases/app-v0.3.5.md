**random 0.3.5**: deleting an open chat works cleanly, and every model call costs less.

## Fixed
- **Deleting the chat you have open** no longer shows an error and leaves the deleted chat on screen until the app
  is restarted. It closes straight away.
- **A screen that runs into a problem** now says so, with **Try again** and **Go to Home**, instead of freezing that
  part of the window until the app is restarted. The details go to `~/.random/logs/app.log`.

## Faster and cheaper
- **About 1,100 fewer tokens on every model call**: agents still get every tool and skill, described once instead of
  twice, with shorter skill summaries (the full skill loads when it is used).

## Downloads
| Device                       | File                                                                          |
| ---------------------------- | ----------------------------------------------------------------------------- |
| Mac (Apple silicon or Intel) | `random_0.3.5_universal.dmg`                                                  |
| Windows                      | `random_0.3.5_x64-setup.exe` (or `.msi`); ARM: `random_0.3.5_arm64-setup.exe` |
| Linux: Ubuntu, Debian, Mint  | `random_0.3.5_amd64.deb`                                                      |
| Linux: Fedora, openSUSE      | `random-0.3.5-1.x86_64.rpm`                                                   |
| Linux: any other             | `random_0.3.5_amd64.AppImage`                                                 |

## Opening it the first time
These builds are not signed with an Apple or Microsoft certificate yet:

- **Mac:** right-click (or Control-click) **random** in Applications → **Open** → **Open**. Or System Settings →
  Privacy & Security → **Open Anyway**.
- **Linux AppImage:** `chmod +x random_*.AppImage`, then open it.
