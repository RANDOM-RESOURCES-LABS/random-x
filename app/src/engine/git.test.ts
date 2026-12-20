import { describe, expect, it } from "vitest";
import { parseGitPorcelain } from "./git";

describe("git porcelain status parser", () => {
  it("parses branch ahead/behind, staged, modified, and untracked files with accurate counts", () => {
    const raw = [
      "## main...origin/main [ahead 2, behind 1]",
      "M  src/App.tsx",
      " M src/screens/Session.tsx",
      "MM src/styles/screens.css",
      "A  src/ui/GitReviewPanel.tsx",
      "?? notes.txt",
    ].join("\n");
    const parsed = parseGitPorcelain(raw);
    expect(parsed.branch).toBe("main");
    expect(parsed.ahead).toBe(2);
    expect(parsed.behind).toBe(1);
    expect(parsed.staged.map((f) => `${f.statusLabel}:${f.path}`)).toEqual([
      "M:src/App.tsx",
      "M:src/styles/screens.css",
      "A:src/ui/GitReviewPanel.tsx",
    ]);
    expect(parsed.modified.map((f) => `${f.statusLabel}:${f.path}`)).toEqual([
      "M:src/screens/Session.tsx",
      "M:src/styles/screens.css",
    ]);
    expect(parsed.untracked.map((f) => f.path)).toEqual(["notes.txt"]);
    expect(parsed.stagedCount).toBe(3);
    expect(parsed.uncommittedCount).toBe(5);
    expect(parsed.clean).toBe(false);
  });
});
