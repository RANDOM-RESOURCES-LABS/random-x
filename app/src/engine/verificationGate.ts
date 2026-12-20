// Pre-Completion Verification Gate:
// Runs typechecks, unit tests, and visual screenshot diffs before marking a task complete,
// returning compact observable DiagnosticPayloads and visual breadcrumb artifacts.

import type { DiagnosticPayload, VisualDiffSummary } from "./hooks";
import { createDiagnosticPayload } from "./hooks";
import type { Engine } from "./store";

export interface VerificationCheckInput {
  id: string;
  label: string;
  command?: string;
  run: () => Promise<{ exitCode: number; stdout: string; stderr: string; visualDiffs?: VisualDiffSummary[] }>;
}

export interface VerificationGateReport {
  passed: boolean;
  checks: Array<{ id: string; label: string; diagnostic: DiagnosticPayload }>;
  visualBreadcrumbs: Array<{ label: string; viewport: string; mismatchRatio: number; uri?: string }>;
  summary: string;
  completedAt: number;
}

/** Run all pre-completion verification checks, emitting lifecycle hooks and attaching observable artifacts. */
export async function runVerificationGate(input: {
  engine: Engine;
  machineId: string;
  sessionID: string;
  directory: string;
  visualBreadcrumbsEnabled: boolean;
  checks: VerificationCheckInput[];
}): Promise<VerificationGateReport> {
  const results: Array<{ id: string; label: string; diagnostic: DiagnosticPayload }> = [];
  const breadcrumbs: Array<{ label: string; viewport: string; mismatchRatio: number; uri?: string }> = [];

  input.engine.hooks.emit({
    phase: "verification.gate",
    stage: "before",
    machineId: input.machineId,
    sessionID: input.sessionID,
    directory: input.directory,
    target: `${input.checks.length} checks`,
  });

  for (const check of input.checks) {
    const started = Date.now();
    try {
      const out = await check.run();
      const diag = createDiagnosticPayload({
        phase: "verification.gate",
        exitCode: out.exitCode,
        durationMs: Date.now() - started,
        summary: `${check.label}: ${out.exitCode === 0 ? "passed" : `failed (exit ${out.exitCode})`}`,
        stdout: out.stdout,
        stderr: out.stderr,
        visualDiffs: out.visualDiffs,
      });
      results.push({ id: check.id, label: check.label, diagnostic: diag });
      if (input.visualBreadcrumbsEnabled && out.visualDiffs) {
        for (const v of out.visualDiffs) {
          breadcrumbs.push({
            label: check.label,
            viewport: v.viewport,
            mismatchRatio: v.mismatchRatio,
            uri: v.actualUri ?? v.diffUri,
          });
        }
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      results.push({
        id: check.id,
        label: check.label,
        diagnostic: createDiagnosticPayload({
          phase: "verification.gate",
          status: "failed",
          exitCode: 1,
          durationMs: Date.now() - started,
          summary: `${check.label}: threw ${msg}`,
          stderr: msg,
        }),
      });
    }
  }

  const passed = results.every((r) => r.diagnostic.status === "passed");
  const failedCount = results.filter((r) => r.diagnostic.status === "failed").length;
  const summary = passed
    ? `Verification gate passed (${results.length}/${results.length} checks).`
    : `Verification gate failed (${failedCount} of ${results.length} checks failed).`;

  const aggregate = createDiagnosticPayload({
    phase: "verification.gate",
    status: passed ? "passed" : "failed",
    summary,
    stderr: results
      .filter((r) => r.diagnostic.status === "failed")
      .map((r) => r.diagnostic.stderr)
      .filter(Boolean)
      .join("\n"),
    lspDiagnostics: results.flatMap((r) => r.diagnostic.lspDiagnostics),
  });

  input.engine.hooks.emit({
    phase: "verification.gate",
    stage: "after",
    machineId: input.machineId,
    sessionID: input.sessionID,
    directory: input.directory,
    diagnostic: aggregate,
  });

  return {
    passed,
    checks: results,
    visualBreadcrumbs: input.visualBreadcrumbsEnabled ? breadcrumbs : [],
    summary,
    completedAt: Date.now(),
  };
}
