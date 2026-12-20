// A screen that fails while drawing shows a short message with a way back, instead of leaving that part of the
// window frozen until the app is restarted (deleting an open chat did that in 0.3.4). The error goes to the app log.

import { createEffect, ErrorBoundary, on, type JSX } from "solid-js";
import { invoke } from "../platform/ipc";
import { desktop } from "../engine/platform";

function logScreenError(err: unknown, where: string): void {
  if (!desktop()) return;
  const message = err instanceof Error ? `${err.message}\n${err.stack ?? ""}` : String(err);
  void invoke("log_frontend_error", { message: message.slice(0, 4000), source: `screen ${where}` }).catch(
    () => undefined,
  );
}

export function ScreenBoundary(props: {
  /** What is on screen now; the boundary tries again when it changes. */
  where: string;
  onHome: () => void;
  children: JSX.Element;
}): JSX.Element {
  return (
    <ErrorBoundary
      fallback={(err, reset) => {
        logScreenError(err, props.where);
        // Moving to another screen (or session) is a fresh start.
        createEffect(on(() => props.where, reset, { defer: true }));
        return (
          <div class="screen-error" role="alert">
            <h2>This screen hit a problem</h2>
            <p class="muted">Nothing was lost. The details are in the app log (~/.random/logs/app.log).</p>
            <div class="dialog-actions">
              <button type="button" class="btn" onClick={() => reset()}>
                Try again
              </button>
              <button
                type="button"
                class="btn btn-primary"
                onClick={() => {
                  props.onHome();
                  reset();
                }}
              >
                Go to Home
              </button>
            </div>
          </div>
        );
      }}
    >
      {props.children}
    </ErrorBoundary>
  );
}
