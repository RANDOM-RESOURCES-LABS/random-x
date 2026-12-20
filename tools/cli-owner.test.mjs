import { test } from "node:test"
import assert from "node:assert/strict"
import { cliOwner } from "./cli-owner.mjs"

test("the desktop app's own opencode command is updated through the app, not `opencode upgrade`", () => {
  assert.equal(cliOwner("/Applications/OpenCode.app/Contents/Resources/opencode-cli"), "desktop-app")
  assert.equal(cliOwner("/Users/a/Applications/OpenCode Beta.app/Contents/MacOS/opencode"), "desktop-app")
  assert.equal(cliOwner("C:\\Program Files\\OpenCode\\resources\\opencode.exe"), "desktop-app")
  assert.equal(cliOwner("C:\\Users\\a\\AppData\\Local\\Programs\\opencode-desktop\\opencode.exe"), "desktop-app")
})

test("npm, Homebrew formula and script installs keep `opencode upgrade`", () => {
  assert.equal(cliOwner("/usr/local/lib/node_modules/@opencode/cli/bin/opencode"), "cli")
  assert.equal(cliOwner("/opt/homebrew/Cellar/opencode/2.6.1/bin/opencode"), "cli")
  assert.equal(cliOwner("/home/a/.opencode/bin/opencode"), "cli")
  assert.equal(cliOwner("C:\\Users\\a\\AppData\\Roaming\\npm\\node_modules\\@opencode\\cli\\bin\\opencode.exe"), "cli")
  assert.equal(cliOwner(""), "cli")
})
