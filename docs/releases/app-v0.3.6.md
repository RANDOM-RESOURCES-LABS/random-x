**random 0.3.6**: sign in to online connectors, see a chat's changes without git, and let the agent set up a project folder.

## What's new
- **Sign in to online connectors.** A connector that needs an account shows **Sign in**: random opens the service's
  sign-in page in your browser and connects when you are done. The sign-in is kept in your system keychain, renewed
  before it runs out, and only ever sent to that service. **Sign out** is in the connector's menu.
- **The agent can set up a project folder.** In a chat with no folder (or any chat), ask for one, for example
  "make me a project folder called my-app": the agent asks first, creates it and continues the chat there.

## Fixed
- **Changes in a chat without git** no longer breaks the chat. It shows what the chat changed, file by file with
  the differences, updated as the agent works, and offers **Track with git**.
- Reading a picture no longer asks for permission (it changes nothing).

## Downloads
| Device                       | File                                                                          |
| ---------------------------- | ----------------------------------------------------------------------------- |
| Mac (Apple silicon or Intel) | `random_0.3.6_universal.dmg`                                                  |
| Windows                      | `random_0.3.6_x64-setup.exe` (or `.msi`); ARM: `random_0.3.6_arm64-setup.exe` |
| Linux: Ubuntu, Debian, Mint  | `random_0.3.6_amd64.deb`                                                      |
| Linux: Fedora, openSUSE      | `random-0.3.6-1.x86_64.rpm`                                                   |
| Linux: any other             | `random_0.3.6_amd64.AppImage`                                                 |

## Opening it the first time
These builds are not signed with an Apple or Microsoft certificate yet:

- **Mac:** right-click (or Control-click) **random** in Applications → **Open** → **Open**. Or System Settings →
  Privacy & Security → **Open Anyway**.
- **Linux AppImage:** `chmod +x random_*.AppImage`, then open it.
