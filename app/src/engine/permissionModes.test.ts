import { describe, expect, it } from "vitest";
import { MODE_RULES, PERMISSION_MODES, sessionMode } from "./permissionModes";

describe("permission modes", () => {
  it("never name every action, so the config's other rules (github_* deny) keep working", () => {
    for (const m of PERMISSION_MODES) expect(MODE_RULES[m].every((r) => r.action !== "*")).toBe(true);
  });

  it("let edits and commands run in auto mode, but pushing with git still asks (last rule wins)", () => {
    const shell = MODE_RULES.auto.filter((r) => r.action === "shell");
    expect(shell[shell.length - 1]).toEqual({ action: "shell", resource: "git push*", effect: "ask" });
    expect(MODE_RULES.auto.some((r) => r.action === "external_directory")).toBe(false);
  });

  it("read only denies changes and commands", () => {
    for (const action of ["edit", "write", "shell"])
      expect(MODE_RULES.readonly).toContainEqual({ action, resource: "*", effect: "deny" });
  });

  it("reads a session's mode back from its rules", () => {
    expect(sessionMode({ permissions: [] })).toBe("project");
    expect(sessionMode(undefined)).toBe("project");
    for (const m of PERMISSION_MODES) expect(sessionMode({ permissions: MODE_RULES[m] })).toBe(m);
    expect(sessionMode({ permissions: [{ action: "edit", resource: "src/*", effect: "allow" }] })).toBe("custom");
  });
});
