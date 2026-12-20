// Event-driven lifecycle hook bus and observable diagnostic payload pipeline.
// Emits typed before/after events for file edits, server lifecycle, terminal commands, git operations,
// snapshots, goals, and verification gates, replacing binary pass/fail returns with structured diagnostics.

export type LifecyclePhase =
  | "file.edit"
  | "server.lifecycle"
  | "terminal.command"
  | "git.mutation"
  | "snapshot.lifecycle"
  | "goal.step"
  | "verification.gate";

export type HookStage = "before" | "after";

export interface LspDiagnostic {
  file: string;
  line: number;
  column?: number;
  severity: "error" | "warning" | "info";
  code?: string;
  source?: string;
  message: string;
}

export interface StructuredDiffSummary {
  file: string;
  additions: number;
  deletions: number;
  hunkPreview?: string;
}

export interface StackFrame {
  file: string;
  line: number;
  column?: number;
  symbol?: string;
}

export interface VisualDiffSummary {
  viewport: string;
  mismatchRatio: number;
  baselineUri?: string;
  actualUri?: string;
  diffUri?: string;
}

/** Observable diagnostic payload replacing binary pass/fail returns across every check, test, and gate. */
export interface DiagnosticPayload {
  status: "passed" | "failed" | "warning";
  phase: LifecyclePhase;
  summary: string;
  exitCode?: number;
  durationMs?: number;
  structuredDiffs: StructuredDiffSummary[];
  lspDiagnostics: LspDiagnostic[];
  stderr: string;
  stdout?: string;
  stackTraces: StackFrame[];
  visualDiffs?: VisualDiffSummary[];
  crashPadId?: string;
  scratchPadPurged?: boolean;
  timestamp: number;
}

export interface LifecycleHookEvent {
  id: string;
  phase: LifecyclePhase;
  stage: HookStage;
  sessionID?: string;
  machineId?: string;
  directory?: string;
  target?: string;
  metadata?: Record<string, unknown>;
  diagnostic?: DiagnosticPayload;
  timestamp: number;
}

export type HookListener = (event: LifecycleHookEvent) => void;

const MAX_HISTORY = 200;

/** Parse TypeScript / ESLint / Rust compiler diagnostics from stderr/stdout into structured LSP entries. */
export function parseCompilerDiagnostics(output: string): LspDiagnostic[] {
  const out: LspDiagnostic[] = [];
  const seen = new Set<string>();
  const lines = output.split(/\r?\n/);
  for (const raw of lines) {
    // TypeScript: path/file.ts(12,5): error TS2322: Message
    const tsMatch = /^([^\s(]+)\((\d+),(\d+)\):\s+(error|warning)\s+(TS\d+):\s+(.+)$/.exec(raw.trim());
    if (tsMatch) {
      const key = `${tsMatch[1]}:${tsMatch[2]}:${tsMatch[5]}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({
          file: tsMatch[1],
          line: Number(tsMatch[2]),
          column: Number(tsMatch[3]),
          severity: tsMatch[4] === "warning" ? "warning" : "error",
          code: tsMatch[5],
          source: "tsc",
          message: tsMatch[6].trim(),
        });
      }
      continue;
    }
    // Generic file:line:col: error|warning: message (rustc, eslint unix, vitest)
    const genMatch = /^([^\s:]+\.[a-zA-Z0-9]+):(\d+):(\d+):\s*(error|warning)?:?\s*(.+)$/.exec(raw.trim());
    if (genMatch && genMatch[5]) {
      const key = `${genMatch[1]}:${genMatch[2]}:${genMatch[3]}:${genMatch[5].slice(0, 40)}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({
          file: genMatch[1],
          line: Number(genMatch[2]),
          column: Number(genMatch[3]),
          severity: genMatch[4] === "warning" ? "warning" : "error",
          message: genMatch[5].trim(),
        });
      }
    }
  }
  return out;
}

/** Extract clickable file:line stack frames from JS/TS/Rust/Python stack traces. */
export function parseStackFrames(stderr: string): StackFrame[] {
  const frames: StackFrame[] = [];
  const seen = new Set<string>();
  const re = /(?:at\s+([^\s(]+)\s+\()?([/\\]?[^\s():]+\.[a-zA-Z0-9]+):(\d+):(\d+)\)?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stderr)) !== null) {
    const file = m[2];
    const line = Number(m[3]);
    const column = Number(m[4]);
    const key = `${file}:${line}:${column}`;
    if (!seen.has(key)) {
      seen.add(key);
      frames.push({ symbol: m[1] || undefined, file, line, column });
    }
    if (frames.length >= 20) break;
  }
  return frames;
}

/** Build an observable DiagnosticPayload from a command or verification run. */
export function createDiagnosticPayload(input: {
  phase: LifecyclePhase;
  status?: "passed" | "failed" | "warning";
  summary: string;
  exitCode?: number;
  durationMs?: number;
  stderr?: string;
  stdout?: string;
  structuredDiffs?: StructuredDiffSummary[];
  lspDiagnostics?: LspDiagnostic[];
  visualDiffs?: VisualDiffSummary[];
  crashPadId?: string;
  scratchPadPurged?: boolean;
}): DiagnosticPayload {
  const stderr = (input.stderr ?? "").trim();
  const stdout = (input.stdout ?? "").trim();
  const combined = [stderr, stdout].filter(Boolean).join("\n");
  const lspDiagnostics = input.lspDiagnostics ?? parseCompilerDiagnostics(combined);
  const stackTraces = parseStackFrames(stderr || stdout);
  const status =
    input.status ??
    (input.exitCode != null && input.exitCode !== 0
      ? "failed"
      : lspDiagnostics.some((d) => d.severity === "error")
        ? "failed"
        : lspDiagnostics.some((d) => d.severity === "warning")
          ? "warning"
          : "passed");

  return {
    status,
    phase: input.phase,
    summary: input.summary,
    exitCode: input.exitCode,
    durationMs: input.durationMs,
    structuredDiffs: input.structuredDiffs ?? [],
    lspDiagnostics,
    stderr: stderr.slice(-4000),
    stdout: stdout ? stdout.slice(-2000) : undefined,
    stackTraces,
    visualDiffs: input.visualDiffs,
    crashPadId: input.crashPadId,
    scratchPadPurged: input.scratchPadPurged,
    timestamp: Date.now(),
  };
}

/** Format a failed DiagnosticPayload into a compact self-healing directive for the orchestrator loop. */
export function formatSelfHealDirective(payload: DiagnosticPayload): string {
  const lines: string[] = [
    `[Self-Heal Diagnostic · ${payload.phase} · ${payload.status.toUpperCase()}]`,
    payload.summary,
  ];
  if (payload.exitCode != null) lines.push(`Exit code: ${payload.exitCode}`);
  if (payload.crashPadId) lines.push(`Crash Pad artifact: .random/crashpad/${payload.crashPadId}.json`);
  if (payload.scratchPadPurged) lines.push("Scratch Pad dirty mutations were purged.");
  if (payload.lspDiagnostics.length > 0) {
    lines.push("Diagnostics:");
    for (const d of payload.lspDiagnostics.slice(0, 12)) {
      lines.push(`- ${d.file}:${d.line}${d.column ? `:${d.column}` : ""} [${d.code ?? d.severity}] ${d.message}`);
    }
  }
  if (payload.stackTraces.length > 0) {
    lines.push("Top stack frames:");
    for (const f of payload.stackTraces.slice(0, 6)) {
      lines.push(`- ${f.symbol ? `${f.symbol} ` : ""}${f.file}:${f.line}`);
    }
  }
  if (payload.stderr) {
    lines.push("Stderr tail:", payload.stderr.slice(-1200));
  }
  return lines.join("\n");
}

/** Create an event-driven lifecycle hook bus for the harness. */
export function createHarnessHooks() {
  const globalListeners = new Set<HookListener>();
  const phaseListeners = new Map<string, Set<HookListener>>();
  const history: LifecycleHookEvent[] = [];

  const keyOf = (phase: LifecyclePhase, stage?: HookStage) => (stage ? `${phase}:${stage}` : phase);

  const emit = (input: Omit<LifecycleHookEvent, "id" | "timestamp">): LifecycleHookEvent => {
    const event: LifecycleHookEvent = {
      ...input,
      id: `hk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      timestamp: Date.now(),
    };
    history.push(event);
    if (history.length > MAX_HISTORY) history.shift();
    for (const fn of globalListeners) fn(event);
    for (const fn of phaseListeners.get(keyOf(event.phase)) ?? []) fn(event);
    for (const fn of phaseListeners.get(keyOf(event.phase, event.stage)) ?? []) fn(event);
    return event;
  };

  /** Wrap an async operation with before/after lifecycle hooks and observable diagnostic capture. */
  async function runWithHooks<T>(
    phase: LifecyclePhase,
    context: {
      sessionID?: string;
      machineId?: string;
      directory?: string;
      target?: string;
      metadata?: Record<string, unknown>;
    },
    fn: () => Promise<{ result: T; diagnostic?: DiagnosticPayload }>,
  ): Promise<{ result: T; diagnostic: DiagnosticPayload }> {
    const started = Date.now();
    emit({ phase, stage: "before", ...context });
    try {
      const { result, diagnostic } = await fn();
      const diag =
        diagnostic ??
        createDiagnosticPayload({
          phase,
          status: "passed",
          summary: `${phase} completed${context.target ? ` (${context.target})` : ""}.`,
          durationMs: Date.now() - started,
        });
      emit({ phase, stage: "after", ...context, diagnostic: diag });
      return { result, diagnostic: diag };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const diag = createDiagnosticPayload({
        phase,
        status: "failed",
        summary: `${phase} failed: ${message}`,
        stderr: err instanceof Error && err.stack ? err.stack : message,
        durationMs: Date.now() - started,
      });
      emit({ phase, stage: "after", ...context, diagnostic: diag });
      throw err;
    }
  }

  return {
    emit,
    runWithHooks,
    onAny(fn: HookListener): () => void {
      globalListeners.add(fn);
      return () => globalListeners.delete(fn);
    },
    on(phase: LifecyclePhase, fn: HookListener, stage?: HookStage): () => void {
      const k = keyOf(phase, stage);
      if (!phaseListeners.has(k)) phaseListeners.set(k, new Set());
      phaseListeners.get(k)!.add(fn);
      return () => phaseListeners.get(k)?.delete(fn);
    },
    recent(limit = 50): LifecycleHookEvent[] {
      return history.slice(-limit);
    },
    recentDiagnostics(limit = 20): DiagnosticPayload[] {
      return history
        .map((e) => e.diagnostic)
        .filter((d): d is DiagnosticPayload => !!d)
        .slice(-limit);
    },
  };
}

export type HarnessHooks = ReturnType<typeof createHarnessHooks>;
