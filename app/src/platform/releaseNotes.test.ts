import { describe, expect, it } from "vitest";
import { compareVersions, parseNotes, RELEASE_NOTES, unreadNotes } from "./releaseNotes";

describe("release notes (What's new)", () => {
  it("are built in from docs/releases", () => {
    expect(RELEASE_NOTES.some((n) => n.version === "0.1.0" && n.text.length > 20)).toBe(true);
  });
  it("sort newest first by number, not by text", () => {
    const notes = parseNotes({
      "x/app-v0.9.0.md": "nine",
      "x/app-v0.10.0.md": "ten",
      "x/app-v0.2.1.md": "two",
      "x/notes.md": "ignored",
      "x/app-v1.0.0.md": "   ",
    });
    expect(notes.map((n) => n.version)).toEqual(["0.10.0", "0.9.0", "0.2.1"]);
    expect(compareVersions("1.0.0", "0.99.99")).toBeGreaterThan(0);
  });
  it("count as new only after the last one read", () => {
    const notes = parseNotes({ "app-v0.1.0.md": "a", "app-v0.2.0.md": "b", "app-v0.3.0.md": "c" });
    expect(unreadNotes(notes, "0.2.0").map((n) => n.version)).toEqual(["0.3.0"]);
    expect(unreadNotes(notes, "0.3.0")).toEqual([]);
    expect(unreadNotes(notes, "")).toHaveLength(3);
  });
});
