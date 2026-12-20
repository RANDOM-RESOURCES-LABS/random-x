// Peer Sessions panel: message, instruct, delegate, and view completion reports across sibling sessions
// strictly within the same project folder (D20).

import { createMemo, createSignal, For, Show, type JSX } from "solid-js";
import {
  listProjectPeers,
  projectMeshEvents,
  sendCrossSessionEnvelope,
  spawnDelegatedPeerSession,
  type PeerEnvelopeKind,
} from "../engine/sessionMesh";
import { sessionTitle, STATE_LABEL } from "../engine/sessions";
import type { Engine } from "../engine/store";
import type { Nav } from "../nav";

export function PeerSessionsPanel(props: {
  engine: Engine;
  nav: Nav;
  machineId: string;
  sessionID: string;
  directory: string | undefined;
}): JSX.Element {
  const [targetId, setTargetId] = createSignal("");
  const [kind, setKind] = createSignal<PeerEnvelopeKind>("instruction");
  const [delivery, setDelivery] = createSignal<"steer" | "queue">("steer");
  const [message, setMessage] = createSignal("");
  const [delegatePrompt, setDelegatePrompt] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [notice, setNotice] = createSignal("");
  const [error, setError] = createSignal("");

  const peers = createMemo(() => listProjectPeers(props.engine, props.machineId, props.sessionID, props.directory));
  const events = createMemo(() => projectMeshEvents(props.directory));

  const sendToPeer = async (e: Event) => {
    e.preventDefault();
    const dir = props.directory;
    const to = targetId() || peers()[0]?.session.id || "";
    if (!dir || !to || !message().trim() || busy()) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const ev = await sendCrossSessionEnvelope(props.engine, {
        machineId: props.machineId,
        fromSessionId: props.sessionID,
        toSessionId: to,
        projectDir: dir,
        kind: kind(),
        text: message(),
        delivery: delivery(),
      });
      setMessage("");
      setNotice(`Sent ${ev.kind} to "${ev.toTitle}".`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send message to peer session.");
    } finally {
      setBusy(false);
    }
  };

  const spawnPeer = async (e: Event) => {
    e.preventDefault();
    const dir = props.directory;
    if (!dir || !delegatePrompt().trim() || busy()) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const { sessionID: newId } = await spawnDelegatedPeerSession(props.engine, {
        machineId: props.machineId,
        fromSessionId: props.sessionID,
        projectDir: dir,
        instruction: delegatePrompt(),
      });
      setDelegatePrompt("");
      setTargetId(newId);
      setNotice(`Started delegated peer session (${newId.slice(0, 12)}…).`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delegate new peer session.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="device-panel">
      <div class="inspector-group-head">
        <h3 class="inspector-group-title">Peer Sessions in This Project ({peers().length})</h3>
      </div>
      <p class="muted">
        Message, instruct, or receive reports from sibling sessions inside this exact project folder (isolated per
        project).
      </p>
      <Show when={error()}>
        <p class="form-error" role="alert">
          {error()}
        </p>
      </Show>
      <Show when={notice()}>
        <p class="muted" role="status">
          {notice()}
        </p>
      </Show>

      <Show
        when={peers().length > 0}
        fallback={<p class="empty-note">No sibling sessions in this project yet. Delegate one below.</p>}
      >
        <ul class="git-tree-list">
          <For each={peers()}>
            {(row) => {
              const selected = () => (targetId() || peers()[0]?.session.id) === row.session.id;
              return (
                <li class="git-tree-row" data-selected={selected() ? "true" : undefined}>
                  <button type="button" class="git-file-pick" onClick={() => setTargetId(row.session.id)}>
                    <span class="badge-soft">{STATE_LABEL[row.state]}</span>
                    <span class="git-file-path" title={sessionTitle(row.session)}>
                      {sessionTitle(row.session)}
                    </span>
                  </button>
                  <button
                    type="button"
                    class="btn btn-small"
                    onClick={() => props.nav.openSplit({ machineId: row.machineId, sessionID: row.session.id })}
                  >
                    Split
                  </button>
                </li>
              );
            }}
          </For>
        </ul>

        <form class="form" onSubmit={(e) => void sendToPeer(e)}>
          <div class="row-wrap">
            <div class="segmented" role="tablist" aria-label="Envelope type">
              <button
                type="button"
                role="tab"
                aria-selected={kind() === "instruction"}
                onClick={() => setKind("instruction")}
              >
                Instruct
              </button>
              <button type="button" role="tab" aria-selected={kind() === "message"} onClick={() => setKind("message")}>
                Message
              </button>
              <button type="button" role="tab" aria-selected={kind() === "report"} onClick={() => setKind("report")}>
                Report
              </button>
            </div>
            <div class="segmented" role="tablist" aria-label="Delivery mode">
              <button
                type="button"
                role="tab"
                aria-selected={delivery() === "steer"}
                onClick={() => setDelivery("steer")}
              >
                Steer now
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={delivery() === "queue"}
                onClick={() => setDelivery("queue")}
              >
                Queue
              </button>
            </div>
          </div>
          <div class="git-commit-box">
            <input
              class="search-input"
              placeholder="Write instruction, message, or status report for selected peer…"
              value={message()}
              onInput={(e) => setMessage(e.currentTarget.value)}
            />
            <button type="submit" class="btn btn-small btn-primary" disabled={busy() || !message().trim()}>
              {busy() ? "Sending…" : "Send"}
            </button>
          </div>
        </form>
      </Show>

      <div class="inspector-group">
        <h4 class="inspector-group-title">Delegate New Peer Task</h4>
        <form class="git-commit-box" onSubmit={(e) => void spawnPeer(e)}>
          <input
            class="search-input"
            placeholder="Start a sibling session in this project that reports back here…"
            value={delegatePrompt()}
            onInput={(e) => setDelegatePrompt(e.currentTarget.value)}
          />
          <button
            type="submit"
            class="btn btn-small btn-primary"
            disabled={busy() || !delegatePrompt().trim() || !props.directory}
          >
            Delegate
          </button>
        </form>
      </div>

      <Show when={events().length > 0}>
        <div class="inspector-group">
          <h4 class="inspector-group-title">Recent Cross-Session Messages &amp; Reports ({events().length})</h4>
          <ul class="git-tree-list">
            <For each={events().slice(0, 15)}>
              {(ev) => (
                <li class="git-tree-row">
                  <div class="perm-saved-meta">
                    <span class="badge-soft">{ev.kind}</span>
                    <strong>
                      {ev.fromTitle} → {ev.toTitle}
                    </strong>
                    <span class="muted">{ev.text}</span>
                  </div>
                </li>
              )}
            </For>
          </ul>
        </div>
      </Show>
    </div>
  );
}
