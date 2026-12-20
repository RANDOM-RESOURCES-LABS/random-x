// Where the `opencode` on PATH really lives. The desktop app ships its own copy of the command (macOS: inside
// OpenCode.app); `opencode upgrade` cannot update that one, the app's own update (or Homebrew's cask) does.
export function cliOwner(realPath) {
  const p = (realPath || "").replaceAll("\\", "/")
  if (/\/[^/]*opencode[^/]*\.app\/contents\//i.test(p)) return "desktop-app"
  if (/\/(program files|appdata\/local\/programs)\/opencode[^/]*\//i.test(p) && !/node_modules/i.test(p)) return "desktop-app"
  return "cli"
}
