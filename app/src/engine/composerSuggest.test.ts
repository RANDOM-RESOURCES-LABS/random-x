import { describe, expect, it } from "vitest";
import { activeToken, applySuggestion, expandCommand, parseSlash, rankByName } from "./composerSuggest";

describe("composer suggestions", () => {
  it("finds the @ or leading / token under the caret, not emails or paths mid-message", () => {
    expect(activeToken("look at @src/ma", 15)).toEqual({ trigger: "@", query: "src/ma", start: 8, end: 15 });
    expect(activeToken("@", 1)).toEqual({ trigger: "@", query: "", start: 0, end: 1 });
    expect(activeToken("mail me@x.com", 13)).toBeNull();
    expect(activeToken("/rev", 4)).toEqual({ trigger: "/", query: "rev", start: 0, end: 4 });
    expect(activeToken("  /git:pr", 9)?.query).toBe("git:pr");
    expect(activeToken("see /usr/bin", 12)).toBeNull();
    expect(activeToken("/review now", 11)).toBeNull();
    // Caret inside a word: the whole word is replaced.
    expect(activeToken("@scrfoo bar", 4)).toEqual({ trigger: "@", query: "scr", start: 0, end: 7 });
  });

  it("puts the pick in place with one space after it", () => {
    const tok = activeToken("fix @ses please", 8)!;
    expect(applySuggestion("fix @ses please", tok, "@src/Session.tsx")).toEqual({
      text: "fix @src/Session.tsx please",
      caret: 21,
    });
    const end = activeToken("/rev", 4)!;
    expect(applySuggestion("/rev", end, "/review")).toEqual({ text: "/review ", caret: 8 });
  });

  it("ranks names that start with the query first", () => {
    const names = ["preview", "review", "git:review", "plan"];
    expect(rankByName(names, "rev", (n) => n)).toEqual(["review", "preview", "git:review"]);
    expect(rankByName(names, "", (n) => n)).toEqual(names);
  });

  it("fills in a saved command like the engine does", () => {
    expect(parseSlash("/review src/a.ts quickly")).toEqual({ name: "review", args: "src/a.ts quickly" });
    expect(parseSlash("/compact")).toEqual({ name: "compact", args: "" });
    expect(parseSlash("hello /x")).toBeNull();
    expect(expandCommand("Fix $ARGUMENTS now", "the login bug")).toBe("Fix the login bug now");
    expect(expandCommand("Compare $1 with $2.", "a.rs b.rs extra")).toBe("Compare a.rs with b.rs.");
    expect(expandCommand("Review the diff.", "focus on auth")).toBe("Review the diff.\n\nfocus on auth");
    expect(expandCommand("Plain", "")).toBe("Plain");
  });
});
