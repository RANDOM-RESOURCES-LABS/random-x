// Observable Goal Checklist: renders explicit Goal steps in place with evidence badges (CLI / AST / Visual)
// and surfaces failure diagnostic + Crash Pad telemetry without restarting the task.

import { createSignal, For, Show, type JSX } from "solid-js";
import type { GoalPipeline } from "../engine/goals";
import { Glyph } from "./glyphs";

export function GoalChecklist(props: { pipeline: GoalPipeline }): JSX.Element {
  const [open, setOpen] = createSignal(true);
  const goal = () => props.pipeline.goal();
  const prog = () => props.pipeline.progress();

  return (
    <Show when={goal()}>
      {(g) => (
        <section class="plan goal-checklist" aria-label="Active goal">
          <button type="button" class="plan-head" aria-expanded={open()} onClick={() => setOpen((v) => !v)}>
            <Glyph name="target" size={16} />
            <span class="plan-title">
              Goal: {g().title} · {prog().done}/{prog().total} verified
            </span>
            <Glyph name="chevron" size={14} />
          </button>
          <div class="plan-progress" aria-hidden="true">
            <span style={{ width: `${prog().percent}%` }} />
          </div>
          <Show when={open()}>
            <ol class="plan-list">
              <For each={g().steps}>
                {(step) => (
                  <li class="plan-item" data-status={step.status}>
                    <span class="plan-box" aria-hidden="true">
                      <Show when={step.status === "passed"}>
                        <Glyph name="check" size={12} />
                      </Show>
                      <Show when={step.status === "failed"}>
                        <Glyph name="close" size={10} />
                      </Show>
                    </span>
                    <span class="plan-text">{step.title}</span>
                    <span class="badge-soft">
                      {step.evidence
                        ? `${step.evidence.kind.toUpperCase()} · ${step.evidence.diagnostic.status}`
                        : step.requiredEvidence.toUpperCase()}
                    </span>
                    <Show when={step.evidence && step.status === "failed"}>
                      <span class="muted">
                        {step.evidence!.diagnostic.summary}
                        {step.evidence!.diagnostic.crashPadId
                          ? ` (Crash Pad: ${step.evidence!.diagnostic.crashPadId})`
                          : ""}
                      </span>
                    </Show>
                  </li>
                )}
              </For>
            </ol>
          </Show>
        </section>
      )}
    </Show>
  );
}
