// Says once, on the next start, that the app closed on an error and where the report is (src-tauri/src/crash_log.rs).
// Also sends the window's own uncaught errors to ~/.random/logs/app.log.

import { invoke } from "../platform/ipc";
import { createResource, createSignal, onCleanup, Show, type JSX } from "solid-js";
import { desktop } from "../engine/platform";

interface LastCrash {
  path: string;
  at: number;
  error: string;
}

/** Window errors and rejected promises → the app log (desktop only; never throws). */
export function logWindowErrors(): () => void {
  if (!desktop()) return () => undefined;
  const send = (message: string, source?: string) =>
    void invoke("log_frontend_error", { message: message.slice(0, 4000), source: source ?? null }).catch(
      () => undefined,
    );
  const onError = (e: ErrorEvent) => send(e.message || String(e.error), e.filename ? `${e.filename}:${e.lineno}` : "");
  const onRejection = (e: PromiseRejectionEvent) =>
    send(e.reason instanceof Error ? `${e.reason.message}\n${e.reason.stack ?? ""}` : String(e.reason), "promise");
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  return () => {
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
  };
}

export function CrashNotice(): JSX.Element {
  const [crash] = createResource(() => (desktop() ? invoke<LastCrash | null>("last_crash").catch(() => null) : null));
  const [hidden, setHidden] = createSignal(false);
  onCleanup(logWindowErrors());
  return (
    <Show when={!hidden() && crash()}>
      {(c) => (
        <div class="crash-notice" role="status">
          <span>
            random closed on an error at {new Date(c().at).toLocaleString()}
            {c().error ? `: ${c().error}` : ""}. The report is in <code>{c().path}</code>.
          </span>
          <button type="button" class="btn btn-small" onClick={() => setHidden(true)}>
            Close
          </button>
        </div>
      )}
    </Show>
  );
}
