import { createRoot } from "solid-js";
import { describe, expect, it } from "vitest";
import { createHarnessHooks } from "./hooks";
import { channelsForEngineEvent, createWorkspaceSync } from "./workspaceSync";
import type { OpenCodeEvent } from "./types";

describe("bi-directional workspace sync", () => {
  it("maps engine SSE events and lifecycle hooks to reactive UI channel revisions", () => {
    createRoot((dispose) => {
      const hooks = createHarnessHooks();
      const sync = createWorkspaceSync(hooks);

      expect(channelsForEngineEvent({ type: "filesystem.changed" } as OpenCodeEvent)).toEqual(["files", "git"]);
      sync.ingestEngineEvent({ type: "filesystem.changed", data: { path: "src/App.tsx" } } as unknown as OpenCodeEvent);
      expect(sync.filesRev()).toBe(1);
      expect(sync.gitRev()).toBe(1);
      expect(sync.lastChangedPath()).toBe("src/App.tsx");

      hooks.emit({ phase: "terminal.command", stage: "after", target: "npm test" });
      expect(sync.shellsRev()).toBe(1);

      sync.ingestEngineEvent({ type: "provider.updated" } as OpenCodeEvent);
      expect(sync.providersRev()).toBe(1);

      sync.dispose();
      dispose();
    });
  });
});
