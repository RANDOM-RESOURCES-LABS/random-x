// Machines: this computer's engine (start it when it is stopped) and other machines added by address, such as
// a home server over the local network or VPN. Passwords go to the system keychain and are never shown again.

import { createMemo, createSignal, For, Match, Show, Switch, type JSX } from "solid-js";
import type { Connection } from "../engine/connection";
import { computeFleetSnapshot, selectOptimalFleetMachine } from "../engine/fleet";
import { cleanUrl, LOCAL_ID } from "../engine/machines";
import { desktop } from "../engine/platform";
import type { Engine } from "../engine/store";
import type { SettingsApi } from "../settings/settings";
import { Dialog } from "../ui/Dialog";
import { Glyph } from "../ui/glyphs";
import { SettingGroup, SettingRow } from "../ui/SettingRow";

export function Machines(props: { engine: Engine; api?: SettingsApi }): JSX.Element {
  const [adding, setAdding] = createSignal(false);
  const fleet = createMemo(() => computeFleetSnapshot(props.engine));
  const recommended = createMemo(() => selectOptimalFleetMachine(fleet()));
  return (
    <section class="screen" aria-labelledby="machines-title">
      <header class="screen-head">
        <div>
          <h1 id="machines-title" class="screen-title">
            Machines
          </h1>
          <p class="settings-lead">This computer and other machines running the engine.</p>
        </div>
        <button type="button" class="btn btn-small btn-primary" onClick={() => setAdding(true)}>
          <Glyph name="plus" size={16} /> Add a machine
        </button>
      </header>
      <SettingGroup>
        <SettingRow
          id="machines-list"
          title="Connected machines"
          description={
            !desktop()
              ? "In the browser, passwords are kept only until this page closes. The desktop app keeps them in the system keychain."
              : "Engines on this computer and over your network."
          }
          below={
            <Show when={props.engine.connections().length > 0} fallback={<p class="empty-note">No machines yet.</p>}>
              <ul class="machine-list">
                <For each={props.engine.connections()}>{(c) => <MachineRow engine={props.engine} conn={c} />}</For>
              </ul>
            </Show>
          }
        >
          <Show when={fleet().length > 0} fallback={<span class="muted">0 online</span>}>
            <div class="row-wrap">
              <span class="badge-soft">
                {fleet().filter((n) => n.online).length}/{fleet().length} online
              </span>
              <span class="badge-soft">{fleet().reduce((sum, n) => sum + n.activeRuns, 0)} active runs</span>
              <Show when={recommended()}>
                {(best) => (
                  <span class="muted">
                    Target: <strong>{best().name}</strong>
                  </span>
                )}
              </Show>
            </div>
          </Show>
        </SettingRow>
      </SettingGroup>
      <Show when={adding()}>
        <AddMachine engine={props.engine} onClose={() => setAdding(false)} />
      </Show>
    </section>
  );
}

function stateWords(c: Connection): string {
  const s = c.state();
  switch (s.kind) {
    case "online":
      return `Connected · engine ${s.version}`;
    case "connecting":
      return "Connecting…";
    case "starting":
      return "Starting the engine…";
    case "stopped":
      return "Engine not running";
    case "needs-password":
      return "Needs the password";
    case "unreachable":
      return `Does not answer · trying again in ${s.retryIn} s`;
    case "error":
      return `Problem: ${s.message}`;
  }
}

function MachineRow(props: { engine: Engine; conn: Connection }): JSX.Element {
  const [password, setPassword] = createSignal("");
  const [error, setError] = createSignal("");
  const [confirmRemove, setConfirmRemove] = createSignal(false);
  const m = () => props.conn.machine;
  const s = () => props.conn.state();

  const savePassword = async (e: Event) => {
    e.preventDefault();
    if (!password()) return;
    try {
      await props.engine.setPassword(m().id, password());
      setPassword("");
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "The password was not saved.");
    }
  };

  return (
    <li class="machine-row" data-state={s().kind}>
      <Glyph name="server" size={22} />
      <div class="machine-main">
        <span class="machine-name">{m().name}</span>
        <span class="muted">{m().kind === "local" ? "Found on this computer" : m().url}</span>
        <span class="machine-state" data-state={s().kind}>
          {stateWords(props.conn)}
        </span>
        <Show when={s().kind === "online" && (s() as { versionWarning: boolean }).versionWarning}>
          <span class="form-error">This app is tested with engine 2.5; some parts may not work with this version.</span>
        </Show>
        <Show when={s().kind === "needs-password"}>
          <form class="row-wrap" onSubmit={(e) => void savePassword(e)}>
            <label class="field field-inline">
              <span>Password</span>
              <input
                type="password"
                autocomplete="off"
                value={password()}
                onInput={(e) => setPassword(e.currentTarget.value)}
              />
            </label>
            <button type="submit" class="btn btn-primary" disabled={!password()}>
              Save
            </button>
          </form>
        </Show>
        <Show when={error()}>
          <p class="form-error" role="alert">
            {error()}
          </p>
        </Show>
      </div>
      <div class="machine-actions">
        <Switch>
          <Match when={m().id === LOCAL_ID && s().kind === "stopped"}>
            <button type="button" class="btn btn-primary" onClick={() => void props.conn.start()}>
              <Glyph name="play" size={16} /> Start engine
            </button>
          </Match>
          <Match when={s().kind !== "online" && s().kind !== "connecting" && s().kind !== "starting"}>
            <button type="button" class="btn" onClick={() => props.conn.retry()}>
              Try again
            </button>
          </Match>
        </Switch>
        <Show when={m().id !== LOCAL_ID}>
          <button type="button" class="btn" onClick={() => setConfirmRemove(true)}>
            Remove
          </button>
        </Show>
      </div>
      <Show when={confirmRemove()}>
        <Dialog title={`Remove ${m().name}?`} onClose={() => setConfirmRemove(false)}>
          <p>
            The app stops showing this machine's sessions and forgets its password. Nothing on the machine is changed.
          </p>
          <div class="dialog-actions">
            <button type="button" class="btn" onClick={() => setConfirmRemove(false)}>
              Cancel
            </button>
            <button type="button" class="btn btn-danger" onClick={() => void props.engine.removeMachine(m().id)}>
              Remove
            </button>
          </div>
        </Dialog>
      </Show>
    </li>
  );
}

function AddMachine(props: { engine: Engine; onClose: () => void }): JSX.Element {
  const [name, setName] = createSignal("");
  const [address, setAddress] = createSignal("");
  const [password, setPassword] = createSignal("");
  const [error, setError] = createSignal("");
  const [busy, setBusy] = createSignal(false);

  const submit = async (e: Event) => {
    e.preventDefault();
    const url = cleanUrl(address());
    if (!name().trim()) return setError("Give the machine a name, for example Home server.");
    if (!url) return setError("Enter an address such as server.local:4096 or https://name.example.net.");
    if (props.engine.machines().some((m) => m.url === url)) return setError("That machine is already in the list.");
    setBusy(true);
    try {
      await props.engine.addMachine(name().trim(), url, password());
      props.onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "The machine was not added.");
      setBusy(false);
    }
  };

  return (
    <Dialog title="Add a machine" onClose={() => props.onClose()}>
      <form class="form" onSubmit={(e) => void submit(e)}>
        <label class="field">
          <span>Name</span>
          <input value={name()} onInput={(e) => setName(e.currentTarget.value)} maxLength={40} autofocus />
        </label>
        <label class="field">
          <span>Address of its engine</span>
          <input
            value={address()}
            onInput={(e) => setAddress(e.currentTarget.value)}
            placeholder="server.local:4096"
            autocomplete="off"
            spellcheck={false}
          />
        </label>
        <label class="field">
          <span>Password (if the engine has one)</span>
          <input
            type="password"
            autocomplete="off"
            value={password()}
            onInput={(e) => setPassword(e.currentTarget.value)}
          />
        </label>
        <Show when={error()}>
          <p class="form-error" role="alert">
            {error()}
          </p>
        </Show>
        <div class="dialog-actions">
          <button type="button" class="btn" onClick={() => props.onClose()}>
            Cancel
          </button>
          <button type="submit" class="btn btn-primary" disabled={busy()}>
            Add
          </button>
        </div>
      </form>
    </Dialog>
  );
}
