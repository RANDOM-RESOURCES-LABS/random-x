import { Show, type JSX } from "solid-js";

/** A titled (or untitled) group of setting rows inside a raised rounded box. */
export function SettingGroup(props: { title?: string; children: JSX.Element }): JSX.Element {
  return (
    <section class="settings-section-group">
      <Show when={props.title}>
        <h2 class="settings-group-title">{props.title}</h2>
      </Show>
      <div class="settings-group-box">{props.children}</div>
    </section>
  );
}

/** One setting row: title + optional description on the left, control on the right, optional extra content below. */
export function SettingRow(props: {
  id: string;
  title: string;
  description?: string;
  below?: JSX.Element;
  children: JSX.Element;
}): JSX.Element {
  return (
    <div id={`setting-${props.id}`} class="setting-row">
      <div class="setting-row-text">
        <div class="setting-row-title">{props.title}</div>
        <Show when={props.description}>
          <p class="setting-row-desc">{props.description}</p>
        </Show>
      </div>
      <div class="setting-row-control">{props.children}</div>
      <Show when={props.below}>
        <div class="setting-row-below">{props.below}</div>
      </Show>
    </div>
  );
}

/** Accessible pill toggle switch. */
export function Switch(props: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
}): JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={props.checked}
      aria-label={props.label}
      disabled={props.disabled}
      class="setting-switch"
      onClick={() => props.onChange(!props.checked)}
    >
      <span class="setting-switch-thumb" aria-hidden="true" />
    </button>
  );
}
