import { createRoot } from "solid-js";
import { describe, expect, it } from "vitest";
import { computeLineDiff, createArtifactStore } from "./artifacts";
import { createHarnessHooks } from "./hooks";
import { createWorkspaceSync } from "./workspaceSync";
import type { Engine } from "./store";

describe("artifact versioning, diffing, and incremental patching", () => {
  it("computes line diffs and incrementally patches artifact versions", () => {
    const diff = computeLineDiff("line1\nold\nline3", "line1\nnew\nline3");
    expect(diff.some((l) => l.kind === "del" && l.text === "old")).toBe(true);
    expect(diff.some((l) => l.kind === "add" && l.text === "new")).toBe(true);

    createRoot((dispose) => {
      const hooks = createHarnessHooks();
      const sync = createWorkspaceSync(hooks);
      const fakeEngine = { hooks, sync } as unknown as Engine;
      const store = createArtifactStore(fakeEngine, "local", () => "/repo");

      store.upsert({ id: "card", title: "Card", kind: "html", content: "<h1>Hello</h1>", targetPath: "index.html" });
      expect(store.selected()?.versions).toHaveLength(1);

      const res = store.patch("card", "<h1>Hello</h1>", "<h1>Updated</h1>", "Update title");
      expect(res.ok).toBe(true);
      expect(store.selected()?.versions).toHaveLength(2);
      expect(store.selected()?.versions[1].content).toBe("<h1>Updated</h1>");
      sync.dispose();
      dispose();
    });
  });
});
