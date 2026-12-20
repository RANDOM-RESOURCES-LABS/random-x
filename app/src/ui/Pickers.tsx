import { For, Show, type JSX } from "solid-js";
import type { AgentChoice } from "../engine/choices";
import { internalEngineAgentIds } from "../engine/runtimeLoops";
import { Glyph } from "./glyphs";
import { createMenu, PopupMenu, type MenuEntry } from "./Menu";

export { ModelPicker } from "./ModelSelect";

/** Normalize agent list: remove "Default agent", merge "" into "Auto", place "Auto" first, hide internal engine agents. */
export function normalizeAgentChoices(agents: AgentChoice[] | undefined): AgentChoice[] {
  const internal = internalEngineAgentIds();
  const list = (agents ?? []).filter((a) => !internal.has(a.id));
  const autoExisting = list.find((a) => a.id === "auto");
  const rest = list.filter((a) => a.id !== "auto").sort((a, b) => a.name.localeCompare(b.name));
  return [
    autoExisting ?? { id: "auto", name: "Auto", description: "Autonomous builder with smart escalation" },
    ...rest,
  ];
}

/** Agent picker: "Auto" is merged with default and always placed first (no "Default agent" entry). */
export function AgentPicker(props: {
  agents: AgentChoice[] | undefined;
  value: string;
  onChange: (v: string) => void;
  label?: string;
  compact?: boolean;
}): JSX.Element {
  const menu = createMenu();
  const normalizedValue = () => props.value || "auto";
  const ordered = () => normalizeAgentChoices(props.agents);
  const currentLabel = () => ordered().find((a) => a.id === normalizedValue())?.name ?? normalizedValue();

  const entries = (): MenuEntry[] => [
    { kind: "label", label: "Agent" },
    ...ordered().map((a) => ({
      label: a.name,
      checked: a.id === normalizedValue(),
      onSelect: () => props.onChange(a.id),
    })),
  ];

  return (
    <Show
      when={props.compact}
      fallback={
        <label class="field field-inline">
          <span>{props.label ?? "Agent"}</span>
          <select onChange={(e) => props.onChange(e.currentTarget.value)} disabled={!props.agents}>
            <For each={ordered()}>
              {(a) => (
                <option value={a.id} selected={a.id === normalizedValue()}>
                  {a.name}
                </option>
              )}
            </For>
            <Show when={normalizedValue() && !ordered().some((a) => a.id === normalizedValue())}>
              <option value={normalizedValue()} selected>
                {normalizedValue()}
              </option>
            </Show>
          </select>
        </label>
      }
    >
      <button
        type="button"
        class="start-pill"
        disabled={!props.agents}
        aria-haspopup="menu"
        aria-expanded={menu.isOpen()}
        aria-label={`Agent: ${currentLabel()}`}
        title={currentLabel()}
        onClick={(e) => (menu.isOpen() ? menu.close() : menu.openAt({ el: e.currentTarget }))}
      >
        <Glyph name="spark" size={14} />
        <span>{currentLabel()}</span>
      </button>
      <Show when={menu.anchor()}>
        {(a) => <PopupMenu label="Agent" anchor={a()} entries={entries()} onClose={menu.close} />}
      </Show>
    </Show>
  );
}

/** Effort for the chosen model (its engine variants); hidden when the model has none. */
export function EffortPicker(props: { variants: string[]; value: string; onChange: (v: string) => void }): JSX.Element {
  const menu = createMenu();
  const currentLabel = () => (props.value ? effortLabel(props.value) : "Default effort");
  const entries = (): MenuEntry[] => [
    { kind: "label", label: "Thinking effort" },
    { label: "Default effort", checked: !props.value, onSelect: () => props.onChange("") },
    ...props.variants.map((v) => ({
      label: v.toLowerCase() === "xhigh" ? "Extra high effort (slower, verbose)" : effortLabel(v),
      checked: v === props.value,
      onSelect: () => props.onChange(v),
    })),
  ];

  return (
    <Show when={props.variants.length > 0}>
      <button
        type="button"
        class="start-pill"
        aria-haspopup="menu"
        aria-expanded={menu.isOpen()}
        aria-label={`Effort: ${currentLabel()}`}
        title={props.value.toLowerCase() === "xhigh" ? "Extra high effort (slower, verbose)" : currentLabel()}
        onClick={(e) => (menu.isOpen() ? menu.close() : menu.openAt({ el: e.currentTarget }))}
      >
        <Glyph name="gauge" size={14} />
        <span>{currentLabel()}</span>
      </button>
      <Show when={menu.anchor()}>
        {(a) => <PopupMenu label="Effort" anchor={a()} entries={entries()} onClose={menu.close} />}
      </Show>
    </Show>
  );
}

/** "high" -> "High effort", "xhigh" -> "Extra high effort"; other ids as given. */
export function effortLabel(id: string): string {
  const known: Record<string, string> = {
    minimal: "Minimal",
    low: "Low",
    medium: "Medium",
    high: "High",
    xhigh: "Extra high",
    max: "Max",
  };
  return `${known[id.toLowerCase()] ?? id} effort`;
}
