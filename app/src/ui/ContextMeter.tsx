// The context meter in the session header: a small ring with how full the model's context is; it opens the
// breakdown (what fills it) with Compact now.

import { createSignal, For, Show, type JSX } from "solid-js";
import type { createContextMeter } from "../engine/context";
import { shortNumber } from "../engine/sessions";
import { Dialog } from "./Dialog";

type Meter = ReturnType<typeof createContextMeter>;

const R = 8;
const C = 2 * Math.PI * R;

export function ContextMeter(props: { meter: Meter }): JSX.Element {
  const [open, setOpen] = createSignal(false);
  const s = () => props.meter.summary();
  return (
    <Show when={s()}>
      {(sum) => (
        <>
          <button
            type="button"
            class="context-button"
            data-level={sum().level}
            aria-label={`Context ${sum().percent}% full: see what fills it, compact`}
            title="How full the model's context is"
            onClick={() => setOpen(true)}
          >
            <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
              <circle cx="10" cy="10" r={R} class="context-track" />
              <circle
                cx="10"
                cy="10"
                r={R}
                class="context-fill"
                stroke-dasharray={`${(C * sum().percent) / 100} ${C}`}
                transform="rotate(-90 10 10)"
              />
            </svg>
            <span>{sum().percent}%</span>
          </button>
          <Show when={open()}>
            <Dialog title="Context" onClose={() => setOpen(false)}>
              <div class="context-panel">
                <p class="context-line">
                  <strong>{sum().percent}% full</strong>
                  <Show when={sum().limit > 0}>
                    <span class="muted">
                      {" "}
                      · {shortNumber(sum().used)} of {shortNumber(sum().limit)} tokens
                    </span>
                  </Show>
                </p>
                <div
                  class="context-bar"
                  data-level={sum().level}
                  role="meter"
                  aria-label="Context used"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={sum().percent}
                >
                  <span style={{ width: `${sum().percent}%` }} />
                  <Show when={sum().autoAt}>{(at) => <i style={{ left: `${at()}%` }} aria-hidden="true" />}</Show>
                </div>
                <p class="muted context-note">
                  {sum().autoAt
                    ? `The engine compacts by itself at ${sum().autoAt}%: it replaces older turns with a summary.`
                    : "When it fills up, the engine replaces older turns with a summary."}
                  {sum().compactions > 0
                    ? ` Compacted ${sum().compactions} ${sum().compactions === 1 ? "time" : "times"} so far.`
                    : ""}
                </p>
                <Show when={sum().parts.length > 0}>
                  <h3 class="context-sub">What fills it</h3>
                  <ul class="context-parts">
                    <For each={sum().parts}>
                      {(p) => (
                        <li>
                          <span class="context-part-name">{p.label}</span>
                          <span class="context-part-bar" aria-hidden="true">
                            <span style={{ width: `${Math.max(2, p.percent)}%` }} />
                          </span>
                          <span class="muted context-part-n">{shortNumber(p.tokens)}</span>
                        </li>
                      )}
                    </For>
                  </ul>
                </Show>
                <Show when={props.meter.error()}>
                  <p class="form-error" role="alert">
                    {props.meter.error()}
                  </p>
                </Show>
                <div class="dialog-actions">
                  <button type="button" class="btn" onClick={() => setOpen(false)}>
                    Close
                  </button>
                  <button
                    type="button"
                    class="btn btn-primary"
                    disabled={props.meter.compacting()}
                    onClick={() => void props.meter.compact()}
                  >
                    {props.meter.compacting() ? "Compacting…" : "Compact now"}
                  </button>
                </div>
              </div>
            </Dialog>
          </Show>
        </>
      )}
    </Show>
  );
}
