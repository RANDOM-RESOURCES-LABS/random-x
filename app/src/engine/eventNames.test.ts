// The desktop shell refuses an event name with any character other than letters, digits, `-`, `/`, `:` and `_`
// (listen() rejects, so the feature behind it never starts: every terminal failed this way with "terminal.data").
// Every name the window listens to and the shell emits is checked here.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ALLOWED = /^[A-Za-z0-9\-/:_]+$/;

function files(dir: string, ext: RegExp): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return files(p, ext);
    return ext.test(name) && !/\.test\./.test(name) ? [p] : [];
  });
}

function names(paths: string[], pattern: RegExp): string[] {
  return paths.flatMap((p) => [...readFileSync(p, "utf8").matchAll(pattern)].map((m) => m[1]));
}

describe("event names", () => {
  it("are all names the desktop shell accepts", () => {
    const listened = names(files("src", /\.tsx?$/), /\blisten(?:<[^>]*>)?\(\s*"([^"]+)"/g);
    const emitted = names(files("src-tauri/src", /\.rs$/), /\.emit(?:_to)?\(\s*(?:[^,"]+,\s*)?"([^"]+)"/g);
    expect(listened.length).toBeGreaterThan(0);
    expect(emitted.length).toBeGreaterThan(0);
    expect([...listened, ...emitted].filter((n) => !ALLOWED.test(n))).toEqual([]);
  });
});
