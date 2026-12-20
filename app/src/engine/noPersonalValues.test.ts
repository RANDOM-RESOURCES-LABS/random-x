import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Structural guards against personal machine hostnames, real tailnets, private LAN endpoints, or non-placeholder
// user home paths leaking into tracked repository files (without embedding personal values in this test file).
const ALLOWED_HOMES = new Set([
  "a",
  "ada",
  "alex",
  "alice",
  "bob",
  "codespace",
  "demo",
  "dev",
  "me",
  "node",
  "o",
  "o'neil",
  "other",
  "runner",
  "test",
  "u",
  "ubuntu",
  "user",
  "x",
]);

const REAL_TAILNET_RE = /[a-z0-9-]+\.tail[0-9a-f]{4,}\.ts\.net/i;
const PRIVATE_SUBNET_ZERO_RE = /192\.168\.0\.\d+/;
const UNIX_HOME_RE = /\/(?:Users|home)\/([A-Za-z0-9_'-]+)(?:\/|["'\s`)]|$)/g;
const WIN_HOME_RE = /C:\\+Users\\+([A-Za-z0-9_'-]+)(?:\\+|\/|["'\s`)]|$)/gi;

const SKIP_DIRS = new Set(["node_modules", "target", "dist", ".git", ".claude", ".design-shots"]);
const TEXT_EXT = /\.(?:[cm]?[jt]sx?|rs|json|md|ya?ml|toml|sh|ps1|css|html)$/i;

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (TEXT_EXT.test(entry) && entry !== "package-lock.json") out.push(full);
  }
  return out;
}

describe("no personal values in repository", () => {
  it("contains no personal user paths, private tailnets, or hardcoded home-LAN endpoints", () => {
    const repoRoot = resolve(__dirname, "../../..");
    const roots = [
      "app/src",
      "app/src-tauri",
      "app/dev",
      "config",
      "tools",
      "models",
      "install",
      "docker",
      "docs",
      ".github",
    ].map((d) => join(repoRoot, d));
    const hits: string[] = [];

    for (const root of roots) {
      for (const file of walk(root)) {
        const rel = relative(repoRoot, file);
        const lines = readFileSync(file, "utf8").split(/\r?\n/);
        lines.forEach((line, idx) => {
          if (REAL_TAILNET_RE.test(line)) {
            hits.push(`${rel}:${idx + 1}: real tailnet domain: ${line.trim()}`);
          }
          if (PRIVATE_SUBNET_ZERO_RE.test(line)) {
            hits.push(`${rel}:${idx + 1}: hardcoded home-LAN endpoint: ${line.trim()}`);
          }
          for (const m of line.matchAll(UNIX_HOME_RE)) {
            if (!ALLOWED_HOMES.has(m[1].toLowerCase())) {
              hits.push(`${rel}:${idx + 1}: non-placeholder home user "${m[1]}": ${line.trim()}`);
            }
          }
          for (const m of line.matchAll(WIN_HOME_RE)) {
            if (!ALLOWED_HOMES.has(m[1].toLowerCase())) {
              hits.push(`${rel}:${idx + 1}: non-placeholder Windows user "${m[1]}": ${line.trim()}`);
            }
          }
        });
      }
    }
    expect(hits).toEqual([]);
  });
});
