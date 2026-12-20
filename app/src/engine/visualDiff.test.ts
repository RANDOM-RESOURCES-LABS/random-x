import { describe, expect, it } from "vitest";
import { compareVisualSnapshots, computeMismatchPct } from "./visualDiff";

describe("visualDiff (multi-viewport visual baseline engine)", () => {
  it("computes 0% mismatch for identical buffers and positive mismatch for changed bytes", () => {
    expect(computeMismatchPct("same-dom-tree", "same-dom-tree")).toBe(0);
    expect(computeMismatchPct("aaaa", "aabb")).toBe(50);
  });

  it("evaluates mobile, tablet, and desktop snapshots against tolerance", () => {
    const res = compareVisualSnapshots(
      { mobile: "<html>ok</html>", tablet: "<html>ok</html>", desktop: "<html>ok</html>" },
      { mobile: "<html>ok</html>", tablet: "<html>changed-layout</html>", desktop: "<html>ok</html>" },
      2.0,
    );
    expect(res).toHaveLength(3);
    expect(res.find((r) => r.viewport === "mobile")?.passed).toBe(true);
    expect(res.find((r) => r.viewport === "tablet")?.passed).toBe(false);
    expect(res.find((r) => r.viewport === "desktop")?.passed).toBe(true);
  });
});
