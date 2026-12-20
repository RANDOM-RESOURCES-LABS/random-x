**random 0.3.2**: long sessions open quickly, runaway commands are stopped, and the app keeps a log when something goes wrong.

## Fixed
- **Pictures in the chat stay put.** They no longer vanish or flicker while you scroll or while a reply arrives.
- **Long sessions open quickly.** The window shows the newest messages first and loads older ones as you scroll up,
  instead of loading the whole history every time.
- **Smoother while replies arrive.** The session list is no longer rewritten for every new message.
- **Commands that print without end are stopped.** The model gets the start and the end of the output; the whole
  output is kept in `.random/output/` in your project. A command past its time limit or over 64 MB of output is
  stopped with everything it ran.
- **Big files and pages are handled safely.** Reading a file over 20 MB is refused, a web page download stops at
  2 MB, and the editor opens files up to 50 MB.
- **A reply that goes silent no longer hangs.** After 2 minutes with no word from the model it is retried, and Stop
  ends a silent reply within a second.

## What's new
- **Save pictures and files from the chat.** Each picture and file in a message has **Save**: it goes into your
  Downloads folder (never over a file already there), with **Show in folder** beside it.
- **One copy at a time.** Opening random again brings the open window to the front.
- **Crash log.** If the app ever closes unexpectedly, the details are saved in `~/.random/logs/` and the next start
  tells you where to find them.
- **Speed log.** Pauses in the window and slow engine calls are noted in `~/.random/logs/app.log`, so they can be
  found and fixed.

## Downloads
| Device | File |
|---|---|
| Mac (Intel) | `random_0.3.2_x64.dmg` |
| Linux: Ubuntu, Debian, Mint | `random_0.3.2_amd64.deb` |
| Linux: Fedora, openSUSE | `random-0.3.2-1.x86_64.rpm` |
| Linux: any other | `random_0.3.2_amd64.AppImage` |

Windows and Apple-silicon builds come with the next release run (the build service is paused).

## Opening it the first time
These builds are not signed with an Apple or Microsoft certificate yet:
- **Mac:** right-click (or Control-click) **random** in Applications → **Open** → **Open**. Or System Settings →
  Privacy & Security → **Open Anyway**.
- **Linux AppImage:** `chmod +x random_*.AppImage`, then open it.
