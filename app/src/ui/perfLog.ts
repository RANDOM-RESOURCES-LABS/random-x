// What still feels slow, written down while the app is used: window freezes (a frame that took over 250 ms while
// the window was visible) and engine calls that took over 300 ms go to ~/.random/logs/app.log as "[perf]" lines.
// Desktop app only; cheap (one timestamp per frame).

import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { desktop } from "../engine/platform";

const FREEZE_MS = 250;
export const SLOW_CALL_MS = 300;

const pending: string[] = [];
let timer: ReturnType<typeof setTimeout> | undefined;

/** Queue one perf line; lines are written in batches, at most once a second. */
export function perfNote(line: string): void {
  if (!desktop()) return;
  pending.push(line);
  if (timer) return;
  timer = setTimeout(() => {
    timer = undefined;
    const batch = pending.splice(0, 50).join(" | ");
    void tauriInvoke("log_frontend_error", { message: `[perf] ${batch}`, source: null }).catch(() => undefined);
  }, 1000);
}

/** Watch for frames that took too long. Returns a stop function. */
export function watchFreezes(where: () => string): () => void {
  if (!desktop() || typeof requestAnimationFrame !== "function") return () => undefined;
  let last = performance.now();
  let raf = 0;
  const tick = (t: number) => {
    const gap = t - last;
    last = t;
    if (gap > FREEZE_MS && document.visibilityState === "visible")
      perfNote(`freeze ${Math.round(gap)} ms on ${where()}`);
    raf = requestAnimationFrame(tick);
  };
  raf = requestAnimationFrame(tick);
  const onVis = () => (last = performance.now());
  document.addEventListener("visibilitychange", onVis);
  return () => {
    cancelAnimationFrame(raf);
    document.removeEventListener("visibilitychange", onVis);
  };
}
