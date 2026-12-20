import { describe, expect, it } from "vitest";
import { parseSettings } from "../settings/settings";
import { scratchPath, scratchRemovalCommand } from "./sessions";
import { cleanTrustedFolders, isBroadFolder, isTrusted, withoutTrusted, withTrusted } from "./trust";

describe("folder trust", () => {
  const list = withTrusted([], "local", "/Users/me/CODE/app", 1);

  it("trusts the folder and the folders inside it, on that machine only", () => {
    expect(isTrusted(list, "local", "/Users/me/CODE/app")).toBe(true);
    expect(isTrusted(list, "local", "/Users/me/CODE/app/web/")).toBe(true);
    expect(isTrusted(list, "local", "/Users/me/CODE/app-2")).toBe(false);
    expect(isTrusted(list, "local", "/Users/me/CODE")).toBe(false);
    expect(isTrusted(list, "forge", "/Users/me/CODE/app")).toBe(false);
  });

  it("never spreads trust down from a home folder or a drive's top level", () => {
    for (const broad of ["/", "/Users", "/Users/me", "/home/alex", "/root", "C:\\", "C:\\Users\\Alex"])
      expect(isBroadFolder(broad)).toBe(true);
    expect(isBroadFolder("/Users/me/projects")).toBe(false);
    const home = withTrusted([], "local", "/Users/me");
    expect(isTrusted(home, "local", "/Users/me")).toBe(true);
    expect(isTrusted(home, "local", "/Users/me/Downloads/thing")).toBe(false);
  });

  it("compares Windows paths without case and with either slash", () => {
    const win = withTrusted([], "pc", "C:\\Users\\Alex\\Code\\App");
    expect(isTrusted(win, "pc", "c:/users/alex/code/app/src")).toBe(true);
  });

  it("always trusts RANDOM's own No folder scratch folders", () => {
    expect(isTrusted([], "local", scratchPath("/Users/me", new Date(2026, 11, 13, 9, 5, 7)))).toBe(true);
  });

  it("keeps one entry per folder, newest first, and removes cleanly", () => {
    const again = withTrusted(withTrusted(list, "local", "/x", 2), "local", "/Users/me/CODE/app/", 3);
    expect(again.map((t) => t.directory)).toEqual(["/Users/me/CODE/app/", "/x"]);
    expect(withoutTrusted(again, "local", "/Users/me/CODE/app")).toEqual([
      { machineId: "local", directory: "/x", at: 2 },
    ]);
  });

  it("repairs stored trust and defaults to none", () => {
    expect(parseSettings({}).trustedFolders).toEqual([]);
    expect(
      cleanTrustedFolders([
        { machineId: "local", directory: " /a ", at: 5 },
        { machineId: "local", directory: "/a/" },
        { machineId: "", directory: "/b" },
        { machineId: "local", directory: 7 },
        "junk",
        { machineId: "local", directory: "/c", at: -1 },
      ]),
    ).toEqual([
      { machineId: "local", directory: "/a", at: 5 },
      { machineId: "local", directory: "/c", at: 0 },
    ]);
  });
});

describe("scratch folder removal", () => {
  const dir = scratchPath("/Users/me", new Date(2026, 11, 13, 9, 5, 7));

  it("removes exactly RANDOM's scratch folder under that home", () => {
    expect(dir).toBe("/Users/me/.random/scratch/2026-12-13-0905-07");
    expect(scratchRemovalCommand("/Users/me", dir)).toBe(`rm -rf -- '${dir}'`);
    expect(scratchRemovalCommand("/Users/me/", dir)).toBe(`rm -rf -- '${dir}'`);
  });

  it("quotes a home with a quote in it", () => {
    const odd = scratchPath("/Users/o'neil", new Date(2026, 0, 2, 3, 4, 5));
    expect(scratchRemovalCommand("/Users/o'neil", odd)).toBe(
      `rm -rf -- '/Users/o'\\''neil/.random/scratch/2026-01-02-0304-05'`,
    );
  });

  it("uses PowerShell on Windows homes", () => {
    const win = scratchPath("C:\\Users\\Alex", new Date(2026, 0, 2, 3, 4, 5));
    expect(scratchRemovalCommand("C:\\Users\\Alex", win)).toBe(
      `powershell -NoProfile -NonInteractive -Command "Remove-Item -LiteralPath 'C:\\Users\\Alex/.random/scratch/2026-01-02-0304-05' -Recurse -Force"`,
    );
  });

  it("refuses anything that is not exactly a scratch folder", () => {
    for (const bad of [
      "/Users/me",
      "/Users/me/.random/scratch",
      "/Users/me/.random/scratch/probe",
      "/Users/me/.random/scratch/2026-12-13-0905-07/..",
      "/Users/me/.random/scratch/2026-12-13-0905-07/sub",
      "/Users/other/.random/scratch/2026-12-13-0905-07",
      "/Users/me/CODE/app",
    ])
      expect(scratchRemovalCommand("/Users/me", bad)).toBeNull();
    expect(scratchRemovalCommand("", dir)).toBeNull();
    expect(scratchRemovalCommand("/Users/$me", "/Users/$me/.random/scratch/2026-12-13-0905-07")).toBeNull();
  });
});
