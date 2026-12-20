import { describe, expect, it } from "vitest";
import {
  createDiagnosticPayload,
  createHarnessHooks,
  formatSelfHealDirective,
  parseCompilerDiagnostics,
  parseStackFrames,
} from "./hooks";

describe("lifecycle hooks and observable diagnostics", () => {
  it("parses TypeScript and generic compiler diagnostics and stack frames", () => {
    const out = [
      "src/App.tsx(42,10): error TS2322: Type 'number' is not assignable to type 'string'.",
      "src/engine/store.ts:12:4: warning: unused variable",
    ].join("\n");
    const diags = parseCompilerDiagnostics(out);
    expect(diags).toHaveLength(2);
    expect(diags[0]).toMatchObject({ file: "src/App.tsx", line: 42, column: 10, code: "TS2322", severity: "error" });

    const frames = parseStackFrames("Error: boom\n    at runGate (/repo/app/src/engine/gate.ts:88:14)");
    expect(frames[0]).toEqual({ symbol: "runGate", file: "/repo/app/src/engine/gate.ts", line: 88, column: 14 });
  });

  it("emits before and after events and formats self-heal directives", async () => {
    const hooks = createHarnessHooks();
    const seen: string[] = [];
    hooks.on("file.edit", (e) => seen.push(`${e.phase}:${e.stage}:${e.diagnostic?.status ?? "pending"}`));

    const { diagnostic } = await hooks.runWithHooks("file.edit", { target: "src/a.ts" }, async () => ({
      result: true,
      diagnostic: createDiagnosticPayload({
        phase: "file.edit",
        exitCode: 1,
        summary: "Typecheck failed after edit",
        stderr: "src/a.ts(3,1): error TS2304: Cannot find name 'foo'.",
        crashPadId: "cp-1",
        scratchPadPurged: true,
      }),
    }));

    expect(seen).toEqual(["file.edit:before:pending", "file.edit:after:failed"]);
    expect(diagnostic.status).toBe("failed");
    const directive = formatSelfHealDirective(diagnostic);
    expect(directive).toContain("TS2304");
    expect(directive).toContain("cp-1");
    expect(directive).toContain("Scratch Pad dirty mutations were purged");
  });
});
