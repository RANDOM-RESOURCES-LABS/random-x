import { describe, expect, it } from "vitest";
import { createHarnessHooks } from "./hooks";
import { createWorkspaceSync } from "./workspaceSync";
import { runVerificationGate } from "./verificationGate";
import type { Engine } from "./store";

describe("pre-completion verification gate and visual_breadcrumbs flag", () => {
  it("attaches observable diagnostics and honors visual_breadcrumbs toggle", async () => {
    const hooks = createHarnessHooks();
    const sync = createWorkspaceSync(hooks);
    const engine = { hooks, sync } as unknown as Engine;

    const checks = [
      {
        id: "typecheck",
        label: "Typecheck",
        run: async () => ({ exitCode: 0, stdout: "ok", stderr: "" }),
      },
      {
        id: "visual",
        label: "Visual Diff",
        run: async () => ({
          exitCode: 0,
          stdout: "0% mismatch",
          stderr: "",
          visualDiffs: [{ viewport: "1440x900", mismatchRatio: 0, actualUri: "data:image/png;base64,AA==" }],
        }),
      },
    ];

    const withBreadcrumbs = await runVerificationGate({
      engine,
      machineId: "local",
      sessionID: "s1",
      directory: "/repo",
      visualBreadcrumbsEnabled: true,
      checks,
    });
    expect(withBreadcrumbs.passed).toBe(true);
    expect(withBreadcrumbs.visualBreadcrumbs).toHaveLength(1);

    const withoutBreadcrumbs = await runVerificationGate({
      engine,
      machineId: "local",
      sessionID: "s1",
      directory: "/repo",
      visualBreadcrumbsEnabled: false,
      checks,
    });
    expect(withoutBreadcrumbs.passed).toBe(true);
    expect(withoutBreadcrumbs.visualBreadcrumbs).toHaveLength(0);
    sync.dispose();
  });
});
