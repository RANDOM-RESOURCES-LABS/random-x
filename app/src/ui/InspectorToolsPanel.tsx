// Non-Destructive Database Inspector (SQLite, Postgres, Prisma read-only) & Local HTTP/Webhook Inspector Panel.

import { invoke } from "../platform/ipc";
import { createSignal, For, Match, Show, Switch, type JSX } from "solid-js";
import { desktop } from "../engine/platform";

interface CapturedWebhook {
  id: string;
  method: string;
  path: string;
  headers: string[];
  body: string;
  receivedAt: number;
}

export function InspectorToolsPanel(props: { directory: string | undefined }): JSX.Element {
  const [tab, setTab] = createSignal<"db" | "http">("db");
  const [dbEngine, setDbEngine] = createSignal<"sqlite" | "postgres" | "prisma">("sqlite");
  const [dbTarget, setDbTarget] = createSignal("");
  const [dbQuery, setDbQuery] = createSignal("SELECT name FROM sqlite_master WHERE type='table' LIMIT 25;");
  const [dbOut, setDbOut] = createSignal("");
  const [dbErr, setDbErr] = createSignal("");
  const [busy, setBusy] = createSignal(false);

  const [webhookUrl, setWebhookUrl] = createSignal("");
  const [webhooks, setWebhooks] = createSignal<CapturedWebhook[]>([]);

  const runDb = async (e: Event) => {
    e.preventDefault();
    if (!desktop() || busy()) return;
    setBusy(true);
    setDbErr("");
    try {
      const target = dbTarget().trim() || props.directory || "";
      const res = await invoke<{ output: string }>("db_inspect_readonly", {
        engine: dbEngine(),
        target,
        query: dbQuery(),
      });
      setDbOut(res.output || "(no rows returned)");
    } catch (err) {
      setDbErr(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const startWebhook = async () => {
    if (!desktop()) return;
    try {
      const url = await invoke<string>("webhook_inspector_start");
      setWebhookUrl(url);
      const list = await invoke<CapturedWebhook[]>("webhook_inspector_list");
      setWebhooks(list);
    } catch (err) {
      setDbErr(err instanceof Error ? err.message : String(err));
    }
  };

  const refreshWebhooks = async () => {
    if (!desktop()) return;
    const list = await invoke<CapturedWebhook[]>("webhook_inspector_list").catch(() => []);
    setWebhooks(list);
  };

  return (
    <div class="inspector-tools-panel">
      <div class="segmented" role="tablist" aria-label="Runtime inspectors">
        <button type="button" role="tab" aria-selected={tab() === "db"} onClick={() => setTab("db")}>
          Database (Read-Only)
        </button>
        <button type="button" role="tab" aria-selected={tab() === "http"} onClick={() => setTab("http")}>
          HTTP &amp; Webhooks
        </button>
      </div>
      <Show when={dbErr()}>
        <p class="form-error" role="alert">
          {dbErr()}
        </p>
      </Show>
      <Switch>
        <Match when={tab() === "db"}>
          <form class="form" onSubmit={(e) => void runDb(e)}>
            <label class="field field-inline">
              <span>Engine</span>
              <select
                value={dbEngine()}
                onChange={(e) => setDbEngine(e.currentTarget.value as "sqlite" | "postgres" | "prisma")}
              >
                <option value="sqlite">SQLite (read-only)</option>
                <option value="postgres">PostgreSQL (READ ONLY tx)</option>
                <option value="prisma">Prisma (migrate status)</option>
              </select>
            </label>
            <label class="field field-inline">
              <span>Target</span>
              <input
                value={dbTarget()}
                placeholder={
                  dbEngine() === "sqlite"
                    ? "/path/to/dev.db"
                    : dbEngine() === "postgres"
                      ? "postgres://localhost/mydb"
                      : props.directory || "Project directory"
                }
                onInput={(e) => setDbTarget(e.currentTarget.value)}
              />
            </label>
            <label class="field">
              <span>Read-only SQL query</span>
              <textarea rows={3} value={dbQuery()} onInput={(e) => setDbQuery(e.currentTarget.value)} />
            </label>
            <div>
              <button type="submit" class="btn btn-small btn-primary" disabled={!desktop() || busy()}>
                {busy() ? "Running…" : "Run read-only query"}
              </button>
            </div>
          </form>
          <Show when={dbOut()}>
            <pre class="tool-output">
              <code>{dbOut()}</code>
            </pre>
          </Show>
        </Match>
        <Match when={tab() === "http"}>
          <div class="row-wrap">
            <button
              type="button"
              class="btn btn-small btn-primary"
              disabled={!desktop()}
              onClick={() => void startWebhook()}
            >
              {webhookUrl() ? "Listener active" : "Start local webhook listener"}
            </button>
            <Show when={webhookUrl()}>
              <code>{webhookUrl()}</code>
              <button type="button" class="btn btn-small" onClick={() => void refreshWebhooks()}>
                Refresh
              </button>
            </Show>
          </div>
          <Show when={webhooks().length > 0} fallback={<p class="muted">No incoming webhook requests captured yet.</p>}>
            <ul class="git-tree-list">
              <For each={webhooks()}>
                {(w) => (
                  <li class="inspector-group">
                    <strong>
                      {w.method} {w.path}
                    </strong>
                    <Show when={w.body}>
                      <pre class="tool-output">
                        <code>{w.body}</code>
                      </pre>
                    </Show>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </Match>
      </Switch>
    </div>
  );
}
