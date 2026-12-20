import { createRoot } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import { createGoalPipeline } from "./goals";
import { createDiagnosticPayload, createHarnessHooks } from "./hooks";
import { createWorkspaceSync } from "./workspaceSync";
import type { Engine } from "./store";

describe("observable goal execution pipeline", () => {
  it("tracks step evidence and routes failed steps to the self-healing solver without restarting", async () => {
    await createRoot(async (dispose) => {
      const promptSpy = vi.fn().mockResolvedValue({});
      const hooks = createHarnessHooks();
      const sync = createWorkspaceSync(hooks);
      const fakeEngine = {
        hooks,
        sync,
        client: () => ({ session: { prompt: promptSpy } }),
      } as unknown as Engine;

      const pipeline = createGoalPipeline(fakeEngine, "local", "s1");
      pipeline.defineGoal("Ship Review Panel", [
        { id: "s1", title: "Parse git status", requiredEvidence: "cli" },
        { id: "s2", title: "Verify UI layout", requiredEvidence: "visual" },
      ]);

      const failDiag = createDiagnosticPayload({
        phase: "goal.step",
        exitCode: 1,
        summary: "Unit test failed",
        stderr: "src/engine/git.ts(10,2): error TS2304: Cannot find name 'x'.",
        crashPadId: "cp-git",
      });

      const r1 = await pipeline.recordStepEvidence(
        "s1",
        { kind: "cli", label: "vitest", diagnostic: failDiag },
        { autoSelfHeal: true },
      );
      expect(r1).toEqual({ passed: false, selfHealDispatched: true });
      expect(promptSpy).toHaveBeenCalledTimes(1);
      expect(pipeline.goal()?.steps[0].status).toBe("failed");

      const passDiag = createDiagnosticPayload({ phase: "goal.step", exitCode: 0, summary: "vitest green" });
      const r2 = await pipeline.recordStepEvidence("s1", { kind: "cli", label: "vitest", diagnostic: passDiag });
      expect(r2.passed).toBe(true);
      expect(pipeline.goal()?.steps[0].status).toBe("passed");
      expect(pipeline.goal()?.steps[1].status).toBe("in_progress");
      expect(pipeline.progress().percent).toBe(50);

      sync.dispose();
      dispose();
    });
  });
});
