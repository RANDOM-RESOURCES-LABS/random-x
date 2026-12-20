// Settings → Remote control: carry on this computer's sessions from a phone over Tailscale (src-tauri/src/remote.rs).
// Turn it on, open the address on the phone, type the code; paired devices are listed here and can be removed.

import { createResource, createSignal, For, onCleanup, Show, type JSX } from "solid-js";
import { invoke } from "../engine/bridge";
import { desktop } from "../engine/platform";
import { timeAgo } from "../engine/sessions";
import { SettingGroup, SettingRow, Switch } from "../ui/SettingRow";

export interface RemoteStatus {
  enabled: boolean;
  running: boolean;
  shareNew: boolean;
  address: string | null;
  problem: string | null;
  code: string | null;
  codeExpiresAt: number | null;
  devices: Array<{ id: string; name: string; pairedAt: number; lastSeen: number }>;
}

export function RemoteControl(): JSX.Element {
  const [status, { mutate, refetch }] = createResource(() =>
    desktop() ? invoke<RemoteStatus>("remote_status") : Promise.resolve(null),
  );
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  // The code runs out: keep the screen current while it is open.
  const tick = setInterval(() => void refetch(), 15_000);
  onCleanup(() => clearInterval(tick));
  const run = async (cmd: string, args?: Record<string, unknown>) => {
    setBusy(true);
    setError("");
    try {
      mutate(await invoke<RemoteStatus>(cmd, args));
    } catch (e) {
      setError(e instanceof Error ? e.message : "That did not work. Try again.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <section class="screen" aria-labelledby="remote-title">
      <header class="screen-head">
        <div>
          <h1 id="remote-title" class="screen-title">
            Remote control
          </h1>
          <p class="settings-lead">
            Carry on this computer's sessions from your phone. It only answers over Tailscale, never on the open
            internet; the work still runs here. It starts by itself when Tailscale comes on.
          </p>
        </div>
      </header>
      <Show when={!desktop()}>
        <p class="muted">Remote control is set up in the desktop app.</p>
      </Show>
      <Show when={error() || status()?.problem}>
        <p class="form-error" role="alert">
          {error() || status()?.problem}
        </p>
      </Show>
      <SettingGroup>
        <SettingRow
          id="remote-on"
          title="Remote control"
          description={
            status()?.running
              ? `On. Open ${status()!.address} on your phone (with Tailscale on).`
              : status()?.enabled
                ? "On, waiting for Tailscale on this computer."
                : "Off. Paired devices are kept while it is off."
          }
        >
          <Switch
            checked={!!status()?.enabled}
            disabled={!desktop()}
            label="Remote control"
            onChange={(on) => void run("remote_set_enabled", { enabled: on })}
          />
        </SettingRow>
        <Show when={status()?.running}>
          <SettingRow
            id="remote-code"
            title="Pairing code"
            description={
              status()?.code
                ? `Type it on the phone. Works once, until ${new Date(status()!.codeExpiresAt ?? 0).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.`
                : "Show a code to pair a new device."
            }
          >
            <Show when={status()?.code}>
              <span class="remote-code" aria-label="Pairing code">
                {status()!.code!.slice(0, 3)} {status()!.code!.slice(3)}
              </span>
            </Show>
            <button type="button" class="btn btn-small" disabled={busy()} onClick={() => void run("remote_new_code")}>
              New code
            </button>
          </SettingRow>
        </Show>
        <SettingRow
          id="remote-share-new"
          title="Share new sessions"
          description="On: every session shows on paired devices unless you turn it off in its overview. Off: only the sessions you turn on."
        >
          <Switch
            checked={status()?.shareNew ?? true}
            disabled={!desktop()}
            label="Share new sessions"
            onChange={(on) => void run("remote_set_share_new", { shareNew: on })}
          />
        </SettingRow>
      </SettingGroup>
      <SettingGroup title="Paired devices">
        <Show when={(status()?.devices.length ?? 0) > 0} fallback={<p class="muted">No devices yet.</p>}>
          <For each={status()?.devices}>
            {(d) => (
              <SettingRow
                id={`remote-device-${d.id}`}
                title={d.name}
                description={`Paired ${timeAgo(d.pairedAt)} · last seen ${timeAgo(d.lastSeen)}`}
              >
                <button
                  type="button"
                  class="btn btn-small btn-danger"
                  disabled={busy()}
                  onClick={() => void run("remote_remove_device", { id: d.id })}
                >
                  Remove
                </button>
              </SettingRow>
            )}
          </For>
        </Show>
      </SettingGroup>
    </section>
  );
}
