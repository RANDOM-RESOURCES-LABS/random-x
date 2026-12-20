// Session activity (built-in engine): each turn's time, model calls, tool steps, tokens and slowest step
// (from the engine's traces), and the file checkpoints kept per turn with "Roll back".

import { invoke } from "../platform/ipc";
import { createResource, createSignal, For, onCleanup, Show, type JSX } from "solid-js";
import type { Engine } from "../engine/store";
import { Glyph } from "./glyphs";

interface TraceSummary {
  traceId: string;
  durationMs: number;
  modelCalls: number;
  modelMs: number;
  toolCalls: number;
  toolMs: number;
  inputTokens: number;
  outputTokens: number;
  subagents: number;
  errors: number;
  slowest: string;
}

interface Checkpoint {
  turnId: string;
  createdAt: number;
  entries: { path: string; blob: string | null }[];
}

const secs = (ms: number) => (ms >= 60_000 ? `${Math.round(ms / 6000) / 10} min` : `${Math.round(ms / 100) / 10} s`);
const tokens = (n: number) => (n >= 1000 ? `${Math.round(n / 100) / 10}k` : String(n));

export function SessionActivity(props: { engine: Engine; machineId: string; sessionID: string }): JSX.Element {
  const [traces, { refetch: refetchTraces }] = createResource(() =>
    invoke<TraceSummary[]>("native_engine_traces", { sessionId: props.sessionID }).catch(() => []),
  );
  const [checkpoints, { refetch: refetchCheckpoints }] = createResource(() =>
    invoke<Checkpoint[]>("native_engine_checkpoints", { sessionId: props.sessionID }).catch(() => []),
  );
  const [confirm, setConfirm] = createSignal<Checkpoint | null>(null);
  const [msg, setMsg] = createSignal("");
  // eslint-disable-next-line solid/reactivity -- one panel per session; its ids never change
  const off = props.engine.onSession(props.machineId, props.sessionID, (e) => {
    if (e.type === ("session.turn.ended" as string) || e.type === ("session.revert.committed" as string)) {
      void refetchTraces();
      void refetchCheckpoints();
    }
  });
  onCleanup(off);

  const rollBack = async (c: Checkpoint) => {
    setMsg("");
    try {
      const files = await invoke<string[]>("native_engine_revert_turn", {
        sessionId: props.sessionID,
        turnId: c.turnId,
      });
      setMsg(`Put back ${files.length} file${files.length === 1 ? "" : "s"} to how they were before that turn.`);
      setConfirm(null);
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    }
  };

  const totals = () =>
    (traces() ?? []).reduce(
      (a, t) => ({ input: a.input + t.inputTokens, output: a.output + t.outputTokens, ms: a.ms + t.durationMs }),
      { input: 0, output: 0, ms: 0 },
    );

  return (
    <div class="session-activity">
      <Show when={(traces() ?? []).length > 0} fallback={<p class="inspector-empty">No turns recorded yet.</p>}>
        <p class="muted">
          {traces()!.length} turns · {secs(totals().ms)} · {tokens(totals().input)} in / {tokens(totals().output)} out
        </p>
        <ol class="activity-turns">
          <For each={[...(traces() ?? [])].reverse().slice(0, 20)}>
            {(t) => (
              <li data-errors={t.errors > 0 ? "true" : undefined}>
                <span class="activity-main">
                  {secs(t.durationMs)} · {t.modelCalls} model call{t.modelCalls === 1 ? "" : "s"} · {t.toolCalls} step
                  {t.toolCalls === 1 ? "" : "s"}
                  {t.subagents ? ` · ${t.subagents} helper${t.subagents === 1 ? "" : "s"}` : ""}
                </span>
                <span class="muted">
                  {tokens(t.inputTokens)} in / {tokens(t.outputTokens)} out
                  {t.slowest ? ` · slowest: ${t.slowest.replace(/^tool\./, "")}` : ""}
                  {t.errors ? ` · ${t.errors} failed` : ""}
                </span>
              </li>
            )}
          </For>
        </ol>
      </Show>
      <h4 class="activity-subtitle">File changes by turn</h4>
      <Show
        when={(checkpoints() ?? []).length > 0}
        fallback={<p class="inspector-empty">No file changes kept for this session.</p>}
      >
        <ul class="activity-checkpoints">
          <For each={checkpoints()}>
            {(c) => (
              <li>
                <Glyph name="file" size={12} />
                <span class="activity-main" title={c.entries.map((e) => e.path).join("\n")}>
                  {new Date(c.createdAt).toLocaleString()} · {c.entries.length} file{c.entries.length === 1 ? "" : "s"}
                </span>
                <Show
                  when={confirm() === c}
                  fallback={
                    <button type="button" class="btn btn-small" onClick={() => setConfirm(c)}>
                      Roll back
                    </button>
                  }
                >
                  <span class="activity-confirm">
                    Put these files back to how they were before this turn? Later changes to them are lost.
                    <button type="button" class="btn btn-small btn-danger" onClick={() => void rollBack(c)}>
                      Roll back
                    </button>
                    <button type="button" class="btn btn-small" onClick={() => setConfirm(null)}>
                      Keep
                    </button>
                  </span>
                </Show>
              </li>
            )}
          </For>
        </ul>
      </Show>
      <Show when={msg()}>
        <p class="muted" role="status">
          {msg()}
        </p>
      </Show>
    </div>
  );
}
