// How full the model's context is for one session (D21): the engine measures it; this turns it into a percentage,
// a breakdown in plain words, and the point where the engine compacts by itself. Re-read when a step or turn ends
// or a compaction finishes, at most once a second.

import { createSignal, onCleanup } from "solid-js";
import type { Engine } from "./store";

/** The parts of the engine's answer this needs (its full type lives in the client). */
export interface ContextUsage {
  compacted: boolean;
  compactionCount: number;
  estimatedTotal: number;
  window: { measured: number; limit: number; compactionTrigger?: number; reserve?: number };
  buckets: { id: string; tokens: number; count: number }[];
}

export const BUCKET_LABEL: Record<string, string> = {
  baseline: "System prompt and tools",
  agents_global: "Global instructions",
  agents_local: "Project instructions",
  skills: "Skills",
  mcp: "Connectors",
  cm_catalog: "Tool list",
  codemode: "Code runs",
  chat: "Conversation",
  reasoning: "Thinking",
  files: "Files read",
  shell: "Commands",
  agents: "Other agents",
  media: "Pictures and files",
  compaction: "Summary of earlier work",
  notices: "Notices",
};

export interface ContextSummary {
  used: number;
  limit: number;
  /** 0-100, rounded down; 0 when the model's limit is unknown. */
  percent: number;
  /** Where the engine compacts by itself, as a percentage of the limit (null when it does not say). */
  autoAt: number | null;
  level: "ok" | "high" | "full";
  parts: { id: string; label: string; tokens: number; percent: number }[];
  compactions: number;
}

export function summarizeContext(u: ContextUsage): ContextSummary {
  const limit = Math.max(0, u.window.limit || 0);
  const used = Math.max(0, u.window.measured || u.estimatedTotal || 0);
  const percent = limit > 0 ? Math.min(100, Math.floor((used / limit) * 100)) : 0;
  const trigger = u.window.compactionTrigger;
  const autoAt = limit > 0 && trigger && trigger > 0 ? Math.min(100, Math.round((trigger / limit) * 100)) : null;
  const level = percent >= 90 || (autoAt !== null && percent >= autoAt) ? "full" : percent >= 70 ? "high" : "ok";
  const total = u.buckets.reduce((n, b) => n + Math.max(0, b.tokens), 0);
  const parts = u.buckets
    .filter((b) => b.tokens > 0)
    .map((b) => ({
      id: b.id,
      label: BUCKET_LABEL[b.id] ?? b.id,
      tokens: b.tokens,
      percent: total > 0 ? Math.round((b.tokens / total) * 100) : 0,
    }))
    .sort((a, b) => b.tokens - a.tokens);
  return { used, limit, percent, autoAt, level, parts, compactions: u.compactionCount || 0 };
}

const REFRESH_EVENTS = new Set([
  "session.idle",
  "session.step.ended",
  "session.compaction.ended",
  "session.compaction.failed",
  "session.model.selected",
  "session.usage.updated",
  "session.compaction.prepared",
  "session.turn.ended",
]);
const MIN_GAP_MS = 1000;

export function createContextMeter(engine: Engine, machineId: string, sessionID: string) {
  const [summary, setSummary] = createSignal<ContextSummary | null>(null);
  const [compacting, setCompacting] = createSignal(false);
  const [error, setError] = createSignal("");
  let disposed = false;
  let last = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const load = async () => {
    last = Date.now();
    try {
      const u = await engine.client(machineId).experimental.session.contextUsage({ sessionID, topItems: 1 });
      if (!disposed) {
        setSummary(summarizeContext(u as ContextUsage));
        setError("");
      }
    } catch {
      // Older engines or a session with no turn yet: no meter rather than an error.
      if (!disposed) setSummary(null);
    }
  };
  const soon = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void load(), Math.max(0, MIN_GAP_MS - (Date.now() - last)));
  };

  void load();
  const off = engine.onSession(machineId, sessionID, (e) => {
    if (e.type === "session.compaction.started") setCompacting(true);
    if (e.type === "session.compaction.ended" || e.type === "session.compaction.failed") setCompacting(false);
    if (e.type === "session.compaction.failed") setError("Compacting did not work. Try again.");
    // A compaction queued behind the agent's work can be dropped from the queue; then nothing is compacting.
    if (e.type === "session.inbox.cancelled") setCompacting(false);
    if (REFRESH_EVENTS.has(e.type)) soon();
  });
  onCleanup(() => {
    disposed = true;
    clearTimeout(timer);
    off();
  });

  return {
    summary,
    compacting,
    error,
    /** Ask the engine to summarise the conversation so far now (queued if the agent is working). */
    async compact() {
      setError("");
      setCompacting(true);
      try {
        await engine.client(machineId).session.compact({ sessionID, delivery: "queue" });
      } catch (e) {
        setCompacting(false);
        setError(e instanceof Error && e.message ? e.message : "Compacting did not start. Try again.");
      }
    },
  };
}
