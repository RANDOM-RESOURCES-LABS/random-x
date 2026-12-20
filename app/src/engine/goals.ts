// Observable Goal Execution Framework:
// Replaces conversational promises with explicit Goal definitions where every step ties to observable evidence
// (CLI command return, AST validation, or visual check). Failed steps route diagnostic + Scratch/Crash Pad telemetry
// back into the solver sub-loop to self-heal without restarting the session.

import { createSignal } from "solid-js";
import type { DiagnosticPayload } from "./hooks";
import { dispatchSelfHealDiagnostic } from "./runtimeLoops";
import type { Engine } from "./store";

export type EvidenceKind = "cli" | "ast" | "visual";
export type GoalStepStatus = "pending" | "in_progress" | "verifying" | "passed" | "failed";

export interface StepEvidence {
  kind: EvidenceKind;
  label: string;
  diagnostic: DiagnosticPayload;
  artifactId?: string;
}

export interface GoalStep {
  id: string;
  title: string;
  requiredEvidence: EvidenceKind;
  status: GoalStepStatus;
  attempts: number;
  evidence?: StepEvidence;
}

export interface GoalDefinition {
  id: string;
  title: string;
  createdAt: number;
  steps: GoalStep[];
}

export function createGoalPipeline(engine: Engine, machineId: string, sessionID: string) {
  const [goal, setGoal] = createSignal<GoalDefinition | null>(null);

  const defineGoal = (title: string, steps: Array<{ id?: string; title: string; requiredEvidence?: EvidenceKind }>) => {
    const def: GoalDefinition = {
      id: `goal_${Date.now().toString(36)}`,
      title: title.trim() || "Active Goal",
      createdAt: Date.now(),
      steps: steps.map((s, idx) => ({
        id: s.id ?? `step-${idx + 1}`,
        title: s.title,
        requiredEvidence: s.requiredEvidence ?? "cli",
        status: idx === 0 ? "in_progress" : "pending",
        attempts: 0,
      })),
    };
    setGoal(def);
    engine.sync.bump("goals");
    return def;
  };

  /**
   * Record observable evidence for a step. If the evidence failed, keep the goal alive,
   * increment attempts, emit a goal.step hook, and optionally steer the solver sub-loop with telemetry.
   */
  const recordStepEvidence = async (
    stepId: string,
    evidence: StepEvidence,
    opts?: { autoSelfHeal?: boolean },
  ): Promise<{ passed: boolean; selfHealDispatched: boolean }> => {
    const cur = goal();
    if (!cur) return { passed: false, selfHealDispatched: false };
    const passed = evidence.diagnostic.status === "passed";
    let advanced = false;

    const nextSteps: GoalStep[] = cur.steps.map((s) => {
      if (s.id === stepId) {
        return {
          ...s,
          status: passed ? "passed" : "failed",
          attempts: s.attempts + 1,
          evidence,
        };
      }
      if (passed && !advanced && s.status === "pending") {
        advanced = true;
        return { ...s, status: "in_progress" };
      }
      return s;
    });

    setGoal({ ...cur, steps: nextSteps });
    engine.hooks.emit({
      phase: "goal.step",
      stage: "after",
      machineId,
      sessionID,
      target: stepId,
      diagnostic: evidence.diagnostic,
    });
    engine.sync.bump("goals");

    let selfHealDispatched = false;
    if (!passed && opts?.autoSelfHeal) {
      await dispatchSelfHealDiagnostic(engine, machineId, sessionID, evidence.diagnostic);
      selfHealDispatched = true;
    }
    return { passed, selfHealDispatched };
  };

  const progress = () => {
    const g = goal();
    if (!g || g.steps.length === 0) return { done: 0, total: 0, percent: 0, complete: false };
    const done = g.steps.filter((s) => s.status === "passed").length;
    return {
      done,
      total: g.steps.length,
      percent: Math.round((done / g.steps.length) * 100),
      complete: done === g.steps.length,
    };
  };

  const clearGoal = () => setGoal(null);

  return {
    goal,
    defineGoal,
    recordStepEvidence,
    progress,
    clearGoal,
  };
}

export type GoalPipeline = ReturnType<typeof createGoalPipeline>;
