// Model picker: a search box over every model the engine offers, one row per model (a model several providers offer
// shows each provider as a small choice), short names without bracket notes, and the context size and image input
// as chips. Used in the composer (compact pill) and in Settings (full width field).

import { createMemo, createSignal, For, onCleanup, onMount, Show, type JSX } from "solid-js";
import { Portal } from "solid-js/web";
import type { ModelChoice, ProviderChoice } from "../engine/choices";
import {
  cleanModelName,
  contextLabel,
  filterRows,
  mergeModels,
  thinkingLabel,
  type ModelRow,
} from "../engine/modelNames";
import { Glyph } from "./glyphs";

const EDGE = 8;
const GAP = 6;

export function ModelPicker(props: {
  models: ModelChoice[] | undefined;
  /** Provider display names and order (engine order); ids are shown when missing. */
  providers?: ProviderChoice[];
  /** "providerID/id"; "" = the engine's default. */
  value: string;
  onChange: (v: string) => void;
  /** Label beside the full-width field. */
  label?: string;
  /** Pill for the composer instead of a full-width field. */
  compact?: boolean;
  /** What "" means here (default "Auto model"); null hides that choice. */
  autoLabel?: string | null;
  /** Only offer models that pass (e.g. image input for screen work). */
  filter?: (m: ModelChoice) => boolean;
  /** A link at the bottom of the list, e.g. to Settings → Models. */
  manage?: { label: string; onSelect: () => void };
  disabled?: boolean;
}): JSX.Element {
  const [open, setOpen] = createSignal<HTMLElement | null>(null);
  const providerName = (id: string) => props.providers?.find((p) => p.id === id)?.name ?? id;
  const autoLabel = () => (props.autoLabel === undefined ? "Auto model" : props.autoLabel);
  const current = () => props.models?.find((m) => m.value === props.value);
  const currentLabel = () => {
    if (!props.value) return autoLabel() ?? "Choose a model";
    const m = current();
    return m ? cleanModelName(m.name, m.id) : props.value;
  };

  return (
    <>
      <Show
        when={props.compact}
        fallback={
          <div class="field field-inline model-field">
            <Show when={props.label}>
              <span>{props.label}</span>
            </Show>
            <button
              type="button"
              class="model-select"
              disabled={props.disabled || !props.models}
              aria-haspopup="listbox"
              aria-expanded={!!open()}
              aria-label={`${props.label ?? "Model"}: ${currentLabel()}`}
              onClick={(e) => setOpen(open() ? null : e.currentTarget)}
            >
              <span class="model-select-name">{currentLabel()}</span>
              <Show when={current()}>{(m) => <ModelChips model={m()} provider={providerName(m().providerID)} />}</Show>
              <Glyph name="chevron" size={14} />
            </button>
          </div>
        }
      >
        <button
          type="button"
          class="start-pill"
          disabled={props.disabled || !props.models}
          aria-haspopup="listbox"
          aria-expanded={!!open()}
          aria-label={`Model: ${currentLabel()}`}
          title={currentLabel()}
          onClick={(e) => setOpen(open() ? null : e.currentTarget)}
        >
          <Glyph name="cube" size={14} />
          <span>{currentLabel()}</span>
        </button>
      </Show>
      <Show when={open()}>
        {(anchor) => (
          <ModelPopover
            anchor={anchor()}
            models={(props.models ?? []).filter((m) => !props.filter || props.filter(m))}
            providers={props.providers ?? []}
            providerName={providerName}
            value={props.value}
            autoLabel={autoLabel()}
            manage={props.manage}
            onPick={(v) => {
              setOpen(null);
              props.onChange(v);
            }}
            onClose={() => setOpen(null)}
          />
        )}
      </Show>
    </>
  );
}

/** Context size and image input, small. */
export function ModelChips(props: { model: ModelChoice; provider?: string }): JSX.Element {
  return (
    <span class="model-chips">
      <Show when={contextLabel(props.model.context)}>
        <span class="mchip">{contextLabel(props.model.context)}</span>
      </Show>
      <Show when={props.model.vision}>
        <span class="mchip">Images</span>
      </Show>
      <Show when={props.provider}>
        <span class="mchip mchip-quiet">{props.provider}</span>
      </Show>
    </span>
  );
}

function ModelPopover(props: {
  anchor: HTMLElement;
  models: ModelChoice[];
  providers: ProviderChoice[];
  providerName: (id: string) => string;
  value: string;
  autoLabel: string | null;
  manage?: { label: string; onSelect: () => void };
  onPick: (v: string) => void;
  onClose: () => void;
}): JSX.Element {
  let box: HTMLDivElement | undefined;
  let search: HTMLInputElement | undefined;
  const before = document.activeElement as HTMLElement | null;
  const [query, setQuery] = createSignal("");
  const [pos, setPos] = createSignal({ left: -9999, top: -9999, width: 0 });
  const rows = createMemo(() =>
    mergeModels(
      props.models,
      props.providers.map((p) => p.id),
    ),
  );
  const shown = createMemo(() => filterRows(rows(), query(), props.providerName));
  const items = () => [...(box?.querySelectorAll<HTMLElement>("[data-model-item]") ?? [])];

  const close = (restore = true) => {
    props.onClose();
    if (restore) before?.focus?.();
  };

  onMount(() => {
    const r = props.anchor.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(Math.max(r.width, 420), vw - EDGE * 2);
    const h = box?.offsetHeight ?? 0;
    let top = r.bottom + GAP;
    if (top + h > vh - EDGE) top = Math.max(EDGE, r.top - h - GAP);
    setPos({ left: Math.max(EDGE, Math.min(r.left, vw - width - EDGE)), top, width });
    search?.focus();
  });
  const onDocDown = (e: PointerEvent) => {
    if (box && !box.contains(e.target as Node) && !props.anchor.contains(e.target as Node)) close(false);
  };
  const onResize = () => close(false);
  document.addEventListener("pointerdown", onDocDown, true);
  window.addEventListener("resize", onResize);
  onCleanup(() => {
    document.removeEventListener("pointerdown", onDocDown, true);
    window.removeEventListener("resize", onResize);
  });

  const onKey = (e: KeyboardEvent) => {
    const list = items();
    const i = list.indexOf(document.activeElement as HTMLElement);
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      list[i < 0 ? 0 : Math.min(i + 1, list.length - 1)]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (i <= 0) search?.focus();
      else list[i - 1]?.focus();
    } else if (e.key === "Enter" && document.activeElement === search) {
      e.preventDefault();
      const first = shown()[0];
      if (first) props.onPick(pickFor(first, props.value));
    } else if (e.key === "Tab") {
      close(false);
    }
  };

  return (
    <Portal>
      <div
        ref={box}
        class="model-popover"
        role="dialog"
        aria-label="Choose a model"
        style={{ left: `${pos().left}px`, top: `${pos().top}px`, width: `${pos().width}px` }}
        onKeyDown={onKey}
      >
        <label class="model-search">
          <Glyph name="search" size={14} />
          <input
            ref={search}
            value={query()}
            placeholder="Search models"
            aria-label="Search models"
            onInput={(e) => setQuery(e.currentTarget.value)}
          />
        </label>
        <div class="model-list" role="listbox" aria-label="Models">
          <Show when={props.autoLabel !== null && !query().trim()}>
            <button
              type="button"
              role="option"
              aria-selected={!props.value}
              class="model-item"
              data-model-item=""
              onClick={() => props.onPick("")}
            >
              <span class="model-item-check" aria-hidden="true">
                <Show when={!props.value}>
                  <Glyph name="check" size={14} />
                </Show>
              </span>
              <span class="model-item-name">{props.autoLabel}</span>
              <span class="muted model-item-note">The engine's default</span>
            </button>
          </Show>
          <For each={shown()} fallback={<p class="muted model-empty">No model matches “{query()}”.</p>}>
            {(row) => (
              <ModelRowItem row={row} value={props.value} providerName={props.providerName} onPick={props.onPick} />
            )}
          </For>
        </div>
        <Show when={props.manage}>
          {(m) => (
            <button
              type="button"
              class="model-manage"
              onClick={() => {
                close(false);
                m().onSelect();
              }}
            >
              <Glyph name="sliders" size={14} />
              {m().label}
            </button>
          )}
        </Show>
      </div>
    </Portal>
  );
}

/** The value a row stands for: the chosen provider when it is one of the row's, else its first. */
function pickFor(row: ModelRow, value: string): string {
  return row.options.find((o) => o.value === value)?.value ?? row.options[0].value;
}

function ModelRowItem(props: {
  row: ModelRow;
  value: string;
  providerName: (id: string) => string;
  onPick: (v: string) => void;
}): JSX.Element {
  const chosen = () => props.row.options.find((o) => o.value === props.value);
  const shownModel = () => chosen() ?? props.row.options[0];
  return (
    <div class="model-row">
      <button
        type="button"
        role="option"
        aria-selected={!!chosen()}
        class="model-item"
        data-model-item=""
        onClick={() => props.onPick(pickFor(props.row, props.value))}
      >
        <span class="model-item-check" aria-hidden="true">
          <Show when={chosen()}>
            <Glyph name="check" size={14} />
          </Show>
        </span>
        <span class="model-item-name">{props.row.label}</span>
        <ModelChips
          model={shownModel()}
          provider={props.row.options.length === 1 ? props.providerName(shownModel().providerID) : undefined}
        />
        <Show when={shownModel().variants.length > 0}>
          <div class="model-thinking" aria-label="Thinking">
            <For each={shownModel().variants}>{(v) => <span class="mchip">{thinkingLabel(v)}</span>}</For>
          </div>
        </Show>
      </button>
      <Show when={props.row.options.length > 1}>
        <div class="model-providers" role="group" aria-label={`${props.row.label}: provider`}>
          <For each={props.row.options}>
            {(o) => (
              <button
                type="button"
                class="model-provider"
                aria-pressed={o.value === (chosen()?.value ?? "")}
                data-model-item=""
                title={`${props.row.label} through ${props.providerName(o.providerID)}`}
                onClick={() => props.onPick(o.value)}
              >
                {props.providerName(o.providerID)}
                <Show when={contextLabel(o.context)}>
                  <span class="muted"> · {contextLabel(o.context)}</span>
                </Show>
              </button>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}
