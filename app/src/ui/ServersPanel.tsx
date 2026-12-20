// The project's dev servers: what is saved (with its live state), what the project's files suggest, a log per
// server, and a short form to add one. Saved in the project's .claude/launch.json (Claude Code reads the same file).

import { createEffect, createSignal, For, onCleanup, Show, type JSX } from "solid-js";
import {
  configFromCommand,
  createDevServers,
  devServersAvailable,
  isLive,
  removeServer,
  restartServer,
  saveServer,
  serverLogs,
  startServer,
  statusLabel,
  stopServer,
  type ServerConfig,
  type ServerState,
} from "../engine/devServers";
import { Glyph } from "./glyphs";

const TONE: Record<ServerState["status"], string | undefined> = {
  running: "ok",
  starting: "busy",
  stopping: "busy",
  failed: "bad",
  exited: undefined,
};

function why(e: unknown): string {
  return e instanceof Error ? e.message : typeof e === "string" ? e : "That did not work.";
}

function ServerLog(props: { project: string; name: string; live: boolean }): JSX.Element {
  const [lines, setLines] = createSignal<string[]>([]);
  let box: HTMLPreElement | undefined;
  const load = async () => {
    const next = await serverLogs(props.project, props.name, 400).catch(() => null);
    if (!next) return;
    const atEnd = !box || box.scrollHeight - box.scrollTop - box.clientHeight < 24;
    setLines(next);
    if (atEnd) queueMicrotask(() => box && (box.scrollTop = box.scrollHeight));
  };
  createEffect(() => {
    void load();
    // Follow the output while the server runs.
    if (!props.live) return;
    const t = setInterval(() => void load(), 1000);
    onCleanup(() => clearInterval(t));
  });
  return (
    <pre ref={box} class="tool-output server-log" aria-label={`Output of ${props.name}`}>
      <code>{lines().length ? lines().join("\n") : "No output yet."}</code>
    </pre>
  );
}

export function ServersPanel(props: {
  project: string | undefined;
  /** The project's servers (the chat screen keeps one list for this panel, the browser and the count). */
  store: ReturnType<typeof createDevServers>;
  /** Open a running server's address (the browser panel). */
  onOpen: (url: string) => void;
  onOpenTerminal: () => void;
}): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- the store lives as long as the chat screen
  const { view, refetch } = props.store;
  const [error, setError] = createSignal("");
  const [busy, setBusy] = createSignal<string | null>(null);
  const [logsOf, setLogsOf] = createSignal<string | null>(null);
  const [removing, setRemoving] = createSignal<string | null>(null);
  const [adding, setAdding] = createSignal(false);
  const [name, setName] = createSignal("");
  const [command, setCommand] = createSignal("");
  const [port, setPort] = createSignal("");

  const act = async (key: string, run: () => Promise<unknown>) => {
    setBusy(key);
    setError("");
    try {
      await run();
      await refetch();
    } catch (e) {
      setError(why(e));
    } finally {
      setBusy(null);
    }
  };
  const project = () => props.project ?? "";

  /** Save a server (from the form or the found list), and start it when asked. Called from click handlers. */
  async function add(config: ServerConfig, thenStart = false) {
    const dir = project();
    await act(`add:${config.name}`, async () => {
      await saveServer(dir, config);
      if (thenStart) {
        await startServer(dir, config.name);
        setLogsOf(config.name);
      }
    });
  }

  const submit = (e: Event) => {
    e.preventDefault();
    const p = Number(port().trim());
    if (!name().trim() || !command().trim()) {
      setError("Give the server a name and the command that starts it.");
      return;
    }
    if (port().trim() && (!Number.isInteger(p) || p < 1 || p > 65535)) {
      setError("The port is a number from 1 to 65535.");
      return;
    }
    void add(configFromCommand(name(), command(), p || undefined)).then(() => {
      if (!error()) {
        setAdding(false);
        setName("");
        setCommand("");
        setPort("");
      }
    });
  };

  return (
    <div class="inspector-subpanel servers-panel">
      <Show
        when={devServersAvailable() && props.project}
        fallback={
          <p class="inspector-empty">
            {devServersAvailable()
              ? "Choose a folder for this chat to run its servers."
              : "Servers run in the desktop app."}
          </p>
        }
      >
        <Show when={error()}>
          <p class="form-error" role="alert">
            {error()}
          </p>
        </Show>
        <Show when={view.error}>
          <p class="form-error" role="alert">
            {why(view.error)}
          </p>
        </Show>

        <For each={view()?.servers ?? []}>
          {(srv) => (
            <div class="server-block">
              <div class="server-row">
                <span class="status-dot" data-tone={TONE[srv.status]} aria-hidden="true" />
                <div class="server-info">
                  <span class="server-name">
                    {srv.name} <span class="muted">· {statusLabel(srv)}</span>
                  </span>
                  <code class="server-cmd" title={srv.command}>
                    {srv.command}
                  </code>
                  <span class="server-msg muted">{srv.message}</span>
                </div>
                <Show when={srv.status === "running" && srv.url}>
                  <button
                    type="button"
                    class="btn btn-small"
                    title={`Open ${srv.url}`}
                    onClick={() => props.onOpen(srv.url!)}
                  >
                    <Glyph name="globe" size={12} /> Open
                  </button>
                </Show>
                <Show
                  when={isLive(srv) || srv.status === "stopping"}
                  fallback={
                    <button
                      type="button"
                      class="btn btn-small btn-primary"
                      disabled={busy() !== null}
                      title={`Start ${srv.name}`}
                      onClick={() =>
                        void act(`start:${srv.name}`, async () => {
                          await startServer(project(), srv.name);
                          setLogsOf(srv.name);
                        })
                      }
                    >
                      <Glyph name="play" size={12} /> Start
                    </button>
                  }
                >
                  <button
                    type="button"
                    class="btn btn-small"
                    disabled={busy() !== null || srv.status === "stopping"}
                    title={`Restart ${srv.name}`}
                    onClick={() => void act(`restart:${srv.name}`, () => restartServer(project(), srv.name))}
                  >
                    Restart
                  </button>
                  <button
                    type="button"
                    class="btn btn-small btn-danger"
                    disabled={busy() !== null || srv.status === "stopping"}
                    title={`Stop ${srv.name}`}
                    onClick={() => void act(`stop:${srv.name}`, () => stopServer(project(), srv.name))}
                  >
                    <Glyph name="stop" size={12} /> Stop
                  </button>
                </Show>
              </div>
              <div class="server-actions">
                <button
                  type="button"
                  class="link"
                  aria-expanded={logsOf() === srv.name}
                  onClick={() => setLogsOf((cur) => (cur === srv.name ? null : srv.name))}
                >
                  {logsOf() === srv.name ? "Hide output" : "Output"}
                </button>
                <Show
                  when={removing() === srv.name}
                  fallback={
                    <button type="button" class="link" onClick={() => setRemoving(srv.name)}>
                      Remove
                    </button>
                  }
                >
                  <span class="muted">Remove {srv.name} from launch.json?</span>
                  <button
                    type="button"
                    class="link"
                    onClick={() =>
                      void act(`remove:${srv.name}`, async () => {
                        await removeServer(project(), srv.name);
                        setRemoving(null);
                        if (logsOf() === srv.name) setLogsOf(null);
                      })
                    }
                  >
                    Remove
                  </button>
                  <button type="button" class="link" onClick={() => setRemoving(null)}>
                    Keep
                  </button>
                </Show>
              </div>
              <Show when={logsOf() === srv.name}>
                <ServerLog project={project()} name={srv.name} live={isLive(srv)} />
              </Show>
            </div>
          )}
        </For>

        <Show when={(view()?.detected ?? []).length > 0}>
          <p class="inspector-group-label">Found in this project</p>
          <For each={view()?.detected ?? []}>
            {(d) => (
              <div class="server-row">
                <Glyph name="server" size={13} />
                <div class="server-info">
                  <span class="server-name">{d.config.name}</span>
                  <code class="server-cmd" title={d.source}>
                    {d.config.runtimeArgs?.length
                      ? [d.config.runtimeExecutable, ...d.config.runtimeArgs].join(" ")
                      : d.config.runtimeExecutable}
                  </code>
                </div>
                <button
                  type="button"
                  class="btn btn-small btn-primary"
                  disabled={busy() !== null}
                  title={`Save ${d.config.name} and start it`}
                  onClick={() => void add(d.config, true)}
                >
                  <Glyph name="play" size={12} /> Start
                </button>
                <button
                  type="button"
                  class="btn btn-small"
                  disabled={busy() !== null}
                  title={`Save ${d.config.name} in launch.json`}
                  onClick={() => void add(d.config)}
                >
                  Save
                </button>
              </div>
            )}
          </For>
        </Show>

        <Show when={!view.loading && (view()?.servers ?? []).length === 0 && (view()?.detected ?? []).length === 0}>
          <p class="inspector-empty">No servers yet. Add the command that starts this project's app.</p>
        </Show>

        <div class="server-actions">
          <button type="button" class="btn btn-small" onClick={() => setAdding((v) => !v)}>
            <Glyph name="plus" size={12} /> Add server
          </button>
          <button type="button" class="btn btn-small" onClick={() => props.onOpenTerminal()}>
            <Glyph name="terminal" size={12} /> Terminal
          </button>
        </div>
        <Show when={adding()}>
          <form class="server-add-form" onSubmit={submit}>
            <label class="visually-hidden" for="srv-name">
              Name
            </label>
            <input
              id="srv-name"
              placeholder="Name, e.g. web"
              value={name()}
              onInput={(e) => setName(e.currentTarget.value)}
            />
            <label class="visually-hidden" for="srv-cmd">
              Command
            </label>
            <input
              id="srv-cmd"
              placeholder="Command, e.g. npm run dev -- --port $PORT"
              value={command()}
              onInput={(e) => setCommand(e.currentTarget.value)}
              spellcheck={false}
            />
            <label class="visually-hidden" for="srv-port">
              Port
            </label>
            <input
              id="srv-port"
              inputmode="numeric"
              placeholder="Port (optional), e.g. 3000"
              value={port()}
              onInput={(e) => setPort(e.currentTarget.value)}
            />
            <button type="submit" class="btn btn-small btn-primary" disabled={busy() !== null}>
              Save server
            </button>
            <p class="muted">
              Saved in <code>.claude/launch.json</code>, which Claude Code also reads. <code>$PORT</code> in the command
              becomes the port it gets.
            </p>
          </form>
        </Show>
      </Show>
    </div>
  );
}
