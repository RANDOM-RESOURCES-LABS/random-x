import { describe, expect, it } from "vitest";
import { cleanFolderList, DEFAULT_SETTINGS, HIDDEN_FOLDERS_MAX, parseSettings } from "../settings/settings";
import { inHiddenFolder, permissionQuestion } from "./sessions";

const none = { temp: false, folders: [] };

describe("hidden folders", () => {
  it("hides the system's temporary folders only when asked", () => {
    const temp = { temp: true, folders: [] };
    for (const dir of [
      "/tmp/x",
      "/private/tmp",
      "/var/folders/63/k8/T/tmp.thzJzGgXcY",
      "/private/var/folders/63/k8/T/tmp.B8n",
      "C:\\Users\\me\\AppData\\Local\\Temp\\run1",
    ]) {
      expect(inHiddenFolder(dir, temp)).toBe(true);
      expect(inHiddenFolder(dir, none)).toBe(false);
    }
    expect(inHiddenFolder("/Users/me/tmpfiles", temp)).toBe(false);
    expect(inHiddenFolder("/tmpx", temp)).toBe(false);
  });

  it("matches a chosen folder and everything inside it, not look-alike names", () => {
    const rules = { temp: false, folders: ["/Users/me/bench-suite"] };
    expect(inHiddenFolder("/Users/me/bench-suite", rules)).toBe(true);
    expect(inHiddenFolder("/Users/me/bench-suite/runs/opencode__flint__tier1-fix", rules)).toBe(true);
    expect(inHiddenFolder("/Users/me/bench-suite-2", rules)).toBe(false);
    expect(inHiddenFolder("/Users/other/bench-suite", rules)).toBe(false);
    expect(inHiddenFolder(undefined, rules)).toBe(false);
  });

  it("reads ~/ as any user's home folder on macOS, Linux and Windows", () => {
    const rules = { temp: false, folders: ["~/bench-suite/"] };
    expect(inHiddenFolder("/Users/alex/bench-suite/runs/a", rules)).toBe(true);
    expect(inHiddenFolder("/home/alex/bench-suite", rules)).toBe(true);
    expect(inHiddenFolder("C:\\Users\\Alex\\Bench-Suite\\runs", rules)).toBe(true);
    expect(inHiddenFolder("/Users/alex/Desktop/bench-suite", rules)).toBe(false);
    expect(inHiddenFolder("/opt/bench-suite", rules)).toBe(false);
  });

  it("keeps the stored list clean", () => {
    expect(cleanFolderList(["  ~/a/ ", "~/a", "", 3, "/b//", "/"])).toEqual(["~/a", "/b", "/"]);
    expect(cleanFolderList("~/a")).toEqual([]);
    expect(cleanFolderList(Array.from({ length: 80 }, (_, i) => `/f${i}`))).toHaveLength(HIDDEN_FOLDERS_MAX);
    expect(cleanFolderList(["/x".padEnd(600, "y")])).toEqual([]);
  });

  it("defaults to hiding temporary folders and repairs bad stored values", () => {
    expect(DEFAULT_SETTINGS.sidebar).toMatchObject({ hideTempFolders: true, hiddenFolders: [] });
    expect(parseSettings({ sidebar: { hideTempFolders: "no", hiddenFolders: ["~/bench", 4] } }).sidebar).toMatchObject({
      hideTempFolders: true,
      hiddenFolders: ["~/bench"],
    });
    expect(parseSettings({ sidebar: { hideTempFolders: false } }).sidebar.hideTempFolders).toBe(false);
  });
});

describe("permission question", () => {
  it("asks in a few words, singular or plural", () => {
    expect(permissionQuestion("shell", 1)).toBe("Run this command?");
    expect(permissionQuestion("bash", 2)).toBe("Run these commands?");
    expect(permissionQuestion("edit", 3)).toBe("Change these files?");
    expect(permissionQuestion("external_directory", 1)).toBe("Work outside the project folder?");
    expect(permissionQuestion("mcp_tool", 1)).toBe('Allow "mcp_tool"?');
  });
});
