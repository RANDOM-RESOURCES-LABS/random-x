// Schedules: scheduled agent tasks (G7). Each schedule runs a fresh session on its cron on a
// chosen machine, queued as a background task so it keeps running when this computer sleeps.
// Schedules live in settings.schedules (device-local); the actual cron trigger is the
// .github/workflows/schedules.yml schedule job (or a systemd timer on a home server, owner OK first).

import { createSignal, For, Show, type JSX } from "solid-js";
import type { ScheduleRunner } from "../engine/schedules";
import { cronError, describeCron } from "../engine/cron";
import type { SettingsApi, Schedule } from "../settings/settings";
import type { Engine } from "../engine/store";
import type { Nav } from "../nav";
import { Dialog } from "../ui/Dialog";
import { Glyph } from "../ui/glyphs";
import { SettingGroup, SettingRow, Switch } from "../ui/SettingRow";

const DEFAULT_MACHINE = "local";

export function Schedules(props: { engine: Engine; api: SettingsApi; nav: Nav; runner: ScheduleRunner }): JSX.Element {
  // The settings API and engine are created once by the app shell and never replaced.
  // eslint-disable-next-line solid/reactivity
  const api = props.api;
  // eslint-disable-next-line solid/reactivity
  const engine = props.engine;
  const [editing, setEditing] = createSignal<Schedule | null>(null);
  const [deleting, setDeleting] = createSignal<Schedule | null>(null);
  // One runner for the whole app (App.tsx), so schedules keep their time while this screen is closed.
  // eslint-disable-next-line solid/reactivity
  const runner = props.runner;

  const schedules = () => api.settings.schedules;

  const machineNames = (): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const m of engine.machines()) out[m.id] = m.name;
    out[DEFAULT_MACHINE] = "This computer";
    return out;
  };

  const addSchedule = () => {
    const now = Date.now();
    const next: Schedule = {
      id: `schedule-${now}`,
      machineId: DEFAULT_MACHINE,
      name: "New schedule",
      directory: "~/",
      prompt: "What should this scheduled session do?",
      cron: "0 9 * * *",
      enabled: true,
    };
    api.update((d) => ({ ...d, schedules: [...d.schedules, next] }));
    setEditing(next);
  };

  const saveSchedule = (updated: Schedule) => {
    api.update((d) => ({
      ...d,
      schedules: d.schedules.map((s) => (s.id === updated.id ? updated : s)),
    }));
    setEditing(null);
  };

  const deleteSchedule = (id: string) => {
    api.update((d) => ({ ...d, schedules: d.schedules.filter((s) => s.id !== id) }));
    setDeleting(null);
  };

  const toggleSchedule = (id: string, enabled: boolean) => {
    api.update((d) => ({
      ...d,
      schedules: d.schedules.map((s) => (s.id === id ? { ...s, enabled, nextRun: undefined } : s)),
    }));
  };

  const machineLabel = (id: string) => machineNames()[id] || id;

  const machineConnected = (id: string) => id === DEFAULT_MACHINE || engine.machines().some((m) => m.id === id);

  return (
    <section class="screen" aria-labelledby="schedules-title">
      <header class="screen-head">
        <div>
          <h1 id="schedules-title" class="screen-title">
            Automations
          </h1>
          <p class="settings-lead">
            Run a prompt on a schedule, like a morning summary of yesterday's changes. Each run is a fresh session on
            the chosen machine; runs show up in the session list.
          </p>
        </div>
        <button type="button" class="btn btn-small btn-primary" onClick={addSchedule}>
          <Glyph name="plus" size={16} /> New
        </button>
      </header>

      <Show
        when={schedules().length > 0}
        fallback={<p class="empty-note">No schedules yet. Add one to run a session on a cron.</p>}
      >
        <ul class="schedule-list">
          <For each={schedules()}>
            {(s) => (
              <li class="schedule-row">
                <div class="schedule-info">
                  <div class="schedule-name">{s.name}</div>
                  <div class="schedule-meta">
                    <Glyph name="server" size={14} /> {machineLabel(s.machineId)}
                    &nbsp;·&nbsp;
                    <Glyph name="folder" size={14} /> {s.directory}
                    &nbsp;·&nbsp;
                    <Glyph name="bell" size={14} /> {describeCron(s.cron)}
                    {s.lastRun ? ` · last run ${timeAgo(s.lastRun)}` : ""}
                    {s.nextRun && s.enabled ? ` · next ${new Date(s.nextRun).toLocaleString()}` : ""}
                  </div>
                </div>
                <div class="schedule-actions">
                  <Switch
                    checked={s.enabled}
                    label={s.name}
                    onChange={(next) => toggleSchedule(s.id, next)}
                    disabled={!machineConnected(s.machineId)}
                  />
                  <button
                    type="button"
                    class="btn btn-small"
                    title="Run now"
                    aria-label={`Run ${s.name} now`}
                    disabled={!machineConnected(s.machineId)}
                    onClick={() => {
                      void runner.run(s).then(() =>
                        api.update((d) => ({
                          ...d,
                          schedules: d.schedules.map((x) => (x.id === s.id ? { ...x, lastRun: Date.now() } : x)),
                        })),
                      );
                    }}
                  >
                    <Glyph name="play" size={14} />
                  </button>
                  <button
                    type="button"
                    class="btn btn-small"
                    title="Edit"
                    aria-label={`Edit ${s.name}`}
                    onClick={() => setEditing(s)}
                  >
                    <Glyph name="pen" size={14} />
                  </button>
                  <button
                    type="button"
                    class="btn btn-small"
                    title="Delete"
                    aria-label={`Delete ${s.name}`}
                    onClick={() => setDeleting(s)}
                  >
                    <Glyph name="trash" size={14} />
                  </button>
                </div>
              </li>
            )}
          </For>
        </ul>
      </Show>

      <Show when={editing()}>
        <ScheduleDialog
          schedule={editing()!}
          machines={engine.machines()}
          onClose={() => setEditing(null)}
          onSave={saveSchedule}
        />
      </Show>
      <Show when={deleting()}>
        <Dialog title="Delete schedule" onClose={() => setDeleting(null)} wide>
          <p>Delete "{deleting()!.name}"? Its runs will stop, but nothing already run is changed.</p>
          <div class="dialog-actions">
            <button type="button" class="btn btn-small" onClick={() => setDeleting(null)}>
              Cancel
            </button>
            <button type="button" class="btn btn-small btn-danger" onClick={() => deleteSchedule(deleting()!.id)}>
              Delete
            </button>
          </div>
        </Dialog>
      </Show>
    </section>
  );
}

function timeAgo(ms: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function ScheduleDialog(props: {
  schedule: Schedule;
  machines: { id: string; name: string }[];
  onClose: () => void;
  onSave: (updated: Schedule) => void;
}): JSX.Element {
  // The dialog edits a copy of the schedule it was opened with.
  // eslint-disable-next-line solid/reactivity
  const [draft, setDraft] = createSignal<Schedule>(props.schedule);
  const machineOptions = () => [{ id: DEFAULT_MACHINE, name: "This computer" }, ...props.machines];

  const setField = (patch: Partial<Schedule>) => setDraft((d) => ({ ...d, ...patch, id: d.id }));

  return (
    <Dialog title={draft().id ? "Edit schedule" : "New schedule"} onClose={props.onClose} wide>
      <SettingGroup>
        <SettingRow id="schedule-name" title="Name" description="Shown in the schedules list.">
          <input
            class="input-pill"
            value={draft().name}
            onInput={(e) => setField({ name: (e.target as HTMLInputElement).value })}
          />
        </SettingRow>
        <SettingRow id="schedule-machine" title="Machine" description="Where the scheduled session runs.">
          <select
            class="select-pill"
            value={draft().machineId}
            onChange={(e) => setField({ machineId: (e.target as HTMLSelectElement).value })}
          >
            <For each={machineOptions()}>{(m) => <option value={m.id}>{m.name}</option>}</For>
          </select>
        </SettingRow>
        <SettingRow id="schedule-directory" title="Directory" description="The folder the session works in.">
          <input
            class="input-pill"
            value={draft().directory}
            onInput={(e) => setField({ directory: (e.target as HTMLInputElement).value })}
          />
        </SettingRow>
        <SettingRow id="schedule-prompt" title="Prompt" description="What the session should do.">
          <textarea
            class="input-pill"
            rows={3}
            value={draft().prompt}
            onInput={(e) => setField({ prompt: (e.target as HTMLTextAreaElement).value })}
          />
        </SettingRow>
        <SettingRow id="schedule-agent" title="Agent" description="Optional; defaults to the machine's agent.">
          <input
            class="input-pill"
            value={draft().agent ?? ""}
            onInput={(e) => setField({ agent: (e.target as HTMLInputElement).value || undefined })}
          />
        </SettingRow>
        <SettingRow
          id="schedule-cron"
          title="When"
          description='Minute hour day month weekday, e.g. "0 9 * * 1-5" for weekdays at 09:00, or "once" to run one time.'
          below={
            <p classList={{ "form-error": !!cronError(draft().cron), muted: !cronError(draft().cron) }}>
              {cronError(draft().cron) ?? describeCron(draft().cron)}
            </p>
          }
        >
          <input
            class="input-pill"
            value={draft().cron}
            onInput={(e) => setField({ cron: (e.target as HTMLInputElement).value })}
          />
        </SettingRow>
      </SettingGroup>
      <div class="dialog-actions">
        <button type="button" class="btn btn-small" onClick={() => props.onClose()}>
          Cancel
        </button>
        <button
          type="button"
          class="btn btn-small btn-primary"
          disabled={!!cronError(draft().cron)}
          // A changed time or a schedule turned back on gets a fresh next run.
          onClick={() => props.onSave({ ...draft(), nextRun: undefined })}
        >
          Save
        </button>
      </div>
    </Dialog>
  );
}
