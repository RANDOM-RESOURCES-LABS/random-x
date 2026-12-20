import { describe, expect, it } from "vitest";
import {
  comboFromEvent,
  effectiveShortcut,
  findConflict,
  matchesShortcut,
  SHORTCUT_ACTIONS,
  shortcutChips,
} from "./shortcuts";

describe("shortcuts keymap (S1)", () => {
  it("formats chips and resolves effective shortcuts with overrides", () => {
    expect(effectiveShortcut("palette", {})).toBe("Mod+K");
    expect(effectiveShortcut("palette", { palette: "Mod+P" })).toBe("Mod+P");
    expect(shortcutChips("Mod+K", true)).toEqual(["⌘", "K"]);
    expect(shortcutChips("Alt+Shift+ArrowUp", false)).toEqual(["Alt", "Shift", "↑"]);
  });

  it("matches KeyboardEvents and detects conflicts", () => {
    const ev = new KeyboardEvent("keydown", { key: "k", metaKey: true });
    expect(comboFromEvent(ev)).toBe("Mod+K");
    expect(matchesShortcut(ev, "Mod+K")).toBe(true);
    expect(matchesShortcut(ev, "Mod+P")).toBe(false);

    expect(findConflict("newSession", "Mod+K", {})?.id).toBe("palette");
    expect(findConflict("palette", "Mod+K", {})).toBeUndefined();
    expect(SHORTCUT_ACTIONS.length).toBeGreaterThanOrEqual(12);
  });
});
