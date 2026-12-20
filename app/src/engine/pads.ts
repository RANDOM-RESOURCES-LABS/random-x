// Ephemeral Scratch Pad (volatile read/write memory buffer for staging AST mutations and compiler/linter checks,
// purged immediately on failure to prevent context pollution) and Crash Pad (dead-letter isolation buffer
// serializing failing AST states, container logs, and stack traces to `.random/crashpad/` without halting).

import ts from "typescript";
import type { DiagnosticPayload } from "./hooks";
import { createDiagnosticPayload } from "./hooks";

export interface StagedMutation {
  file: string;
  content: string;
  stagedAt: number;
}

export interface CrashPadRecord {
  id: string;
  phase: string;
  createdAt: number;
  failedMutations: Array<{ file: string; preview: string }>;
  logs: string;
  diagnostic: DiagnosticPayload;
}

export interface ScratchValidationResult {
  passed: boolean;
  purged: boolean;
  diagnostic: DiagnosticPayload;
  crashPadRecord?: CrashPadRecord;
}

/** Validate staged TypeScript/JavaScript/JSON mutations syntactically without touching the working tree. */
export function validateStagedMutations(mutations: StagedMutation[]): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  for (const m of mutations) {
    if (m.file.endsWith(".json")) {
      try {
        JSON.parse(m.content);
      } catch (e) {
        errors.push(`${m.file}:1:1: error: Invalid JSON: ${e instanceof Error ? e.message : String(e)}`);
      }
      continue;
    }
    if (/\.(tsx?|jsx?|mjs|cjs)$/.test(m.file)) {
      const kind = m.file.endsWith(".tsx")
        ? ts.ScriptKind.TSX
        : m.file.endsWith(".jsx")
          ? ts.ScriptKind.JSX
          : ts.ScriptKind.TS;
      const sf = ts.createSourceFile(m.file, m.content, ts.ScriptTarget.Latest, true, kind);
      const parseDiags = (sf as ts.SourceFile & { parseDiagnostics?: ts.Diagnostic[] }).parseDiagnostics ?? [];
      for (const d of parseDiags) {
        const pos = d.start != null ? sf.getLineAndCharacterOfPosition(d.start) : { line: 0, character: 0 };
        const msg = ts.flattenDiagnosticMessageText(d.messageText, " ");
        errors.push(`${m.file}(${pos.line + 1},${pos.character + 1}): error TS${d.code}: ${msg}`);
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

/** Create an ephemeral Scratch Pad paired with a Crash Pad dead-letter buffer. */
export function createScratchAndCrashPads(opts?: {
  onPersistCrash?: (record: CrashPadRecord) => Promise<void> | void;
}) {
  const staged = new Map<string, StagedMutation>();
  const crashPad: CrashPadRecord[] = [];

  const stage = (file: string, content: string) => {
    staged.set(file, { file, content, stagedAt: Date.now() });
  };

  const purge = () => {
    staged.clear();
  };

  const listStaged = (): StagedMutation[] => [...staged.values()];

  const recordCrash = async (input: {
    phase: string;
    logs: string;
    diagnostic: DiagnosticPayload;
  }): Promise<CrashPadRecord> => {
    const id = `cp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const record: CrashPadRecord = {
      id,
      phase: input.phase,
      createdAt: Date.now(),
      failedMutations: listStaged().map((m) => ({ file: m.file, preview: m.content.slice(0, 1200) })),
      logs: input.logs.slice(-8000),
      diagnostic: { ...input.diagnostic, crashPadId: id },
    };
    crashPad.unshift(record);
    if (crashPad.length > 50) crashPad.pop();
    await opts?.onPersistCrash?.(record);
    return record;
  };

  /**
   * Run compiler/AST validation against staged Scratch Pad mutations.
   * On failure: serialize to Crash Pad and purge the Scratch Pad immediately to prevent context pollution.
   */
  const validateOrPurge = async (extraLogs = ""): Promise<ScratchValidationResult> => {
    const mutations = listStaged();
    const check = validateStagedMutations(mutations);
    if (check.ok) {
      return {
        passed: true,
        purged: false,
        diagnostic: createDiagnosticPayload({
          phase: "file.edit",
          status: "passed",
          summary: `Scratch Pad validated ${mutations.length} staged file(s).`,
        }),
      };
    }
    const rawDiag = createDiagnosticPayload({
      phase: "file.edit",
      status: "failed",
      exitCode: 1,
      summary: `Scratch Pad validation failed (${check.errors.length} AST/syntax error(s)); staged buffer purged.`,
      stderr: [...check.errors, extraLogs].filter(Boolean).join("\n"),
      scratchPadPurged: true,
    });
    const crashRecord = await recordCrash({
      phase: "file.edit",
      logs: rawDiag.stderr,
      diagnostic: rawDiag,
    });
    purge();
    return {
      passed: false,
      purged: true,
      diagnostic: crashRecord.diagnostic,
      crashPadRecord: crashRecord,
    };
  };

  return {
    stage,
    purge,
    listStaged,
    recordCrash,
    validateOrPurge,
    crashRecords: () => [...crashPad],
  };
}
