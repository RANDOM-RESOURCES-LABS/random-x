// Today's model use on one line under the Home title, with the week's per-model table on request.

import { createSignal, For, Show, type JSX } from "solid-js";
import { shortNumber, timeAgo } from "../engine/sessions";
import { formatCost, tokenSum, type createUsage } from "../engine/usage";

type Usage = ReturnType<typeof createUsage>;

export function UsageStrip(props: { usage: Usage }): JSX.Element {
  const [open, setOpen] = createSignal(false);
  const t = () => props.usage.today();
  const cost = () => formatCost(t().costMicros);
  return (
    <section class="usage" aria-label="Usage">
      <div class="usage-line">
        <span class="usage-label">Today</span>
        <span>
          <Show when={t().steps > 0} fallback={props.usage.loaded() ? "no model use yet" : "…"}>
            {shortNumber(t().steps)} {t().steps === 1 ? "step" : "steps"} · {shortNumber(tokenSum(t().tokens))} tokens
            <Show when={cost()}> · {cost()}</Show>
          </Show>
        </span>
        <For each={props.usage.proxy() ?? []}>
          {(p) => (
            <span
              class="usage-chip"
              data-warn={p.failed > 0 ? "" : undefined}
              title={`${p.label} through your proxy today: ${p.requests} calls, ${p.failed} failed, ${shortNumber(p.input)} tokens in, ${shortNumber(p.output)} out; last call ${timeAgo(p.last)}`}
            >
              {p.label} {shortNumber(p.requests)}
              <Show when={p.failed > 0}> · {p.failed} failed</Show>
              <Show when={p.requestsLeft !== null}> · {shortNumber(p.requestsLeft!)} left</Show>
            </span>
          )}
        </For>
        <For each={props.usage.meters()}>
          {(m) => (
            <span class="usage-chip" data-warn={m.limited || m.percent >= 80 ? "" : undefined}>
              {m.label}: {Math.round(m.percent)}%
            </span>
          )}
        </For>
        <button
          type="button"
          class="btn btn-ghost btn-small usage-more"
          aria-expanded={open()}
          onClick={() => setOpen((v) => !v)}
        >
          Last 7 days
        </button>
      </div>
      <Show when={open()}>
        <Show when={props.usage.week().length > 0} fallback={<p class="muted">No model use in the last 7 days.</p>}>
          <table class="usage-table">
            <thead>
              <tr>
                <th scope="col">Model</th>
                <th scope="col">Steps</th>
                <th scope="col">Tokens</th>
                <th scope="col">Cost</th>
              </tr>
            </thead>
            <tbody>
              <For each={props.usage.week()}>
                {(m) => (
                  <tr>
                    <td>
                      <span class="muted">{m.providerID}/</span>
                      {m.model}
                    </td>
                    <td>{shortNumber(m.steps)}</td>
                    <td>{shortNumber(m.tokens)}</td>
                    <td>{formatCost(m.costMicros) || "free"}</td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </Show>
      </Show>
    </section>
  );
}
