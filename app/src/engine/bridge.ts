// How the app reaches the desktop engine: through the desktop shell (Tauri), or, when it was opened from a phone
// over Tailscale (remote control, `src-tauri/src/remote.rs`), through that computer's small HTTP server: the same
// command names and arguments, a bearer token from pairing, and a live event stream.

import { invoke as tauriInvoke, isTauri } from "@tauri-apps/api/core";
import { listen as tauriListen, type UnlistenFn } from "@tauri-apps/api/event";
import { asError } from "../platform/ipc";
import { perfNote, SLOW_CALL_MS } from "../ui/perfLog";

const TOKEN_KEY = "random.remote.token";

/** Opened from a phone (the computer's remote control server marks the page). */
export function remoteMode(): boolean {
  return !isTauri() && typeof document !== "undefined" && !!document.querySelector('meta[name="random-remote"]');
}

export function remoteToken(): string | null {
  try {
    return globalThis.localStorage?.getItem(TOKEN_KEY) ?? null;
  } catch {
    return null;
  }
}

export function forgetRemote(): void {
  try {
    globalThis.localStorage?.removeItem(TOKEN_KEY);
  } catch {
    // Private mode: nothing was kept.
  }
}

/** Pair this device with the 6-digit code the computer shows; keeps the token on this device only. */
export async function pairRemote(code: string, name: string): Promise<void> {
  const res = await fetch("/api/pair", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: code.replace(/\D/g, ""), name }),
  });
  const body = (await res.json().catch(() => ({}))) as { token?: string; error?: string };
  if (!res.ok || !body.token) throw new Error(body.error ?? "Pairing did not work. Try again.");
  globalThis.localStorage.setItem(TOKEN_KEY, body.token);
}

/** Thrown when the computer no longer knows this device: the app shows the pairing screen again. */
export class RemoteUnpairedError extends Error {}

export async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!remoteMode()) {
    const started = performance.now();
    try {
      return await tauriInvoke<T>(cmd, args);
    } catch (e) {
      // The desktop shell rejects with the engine's message as a plain string: keep it as an Error so every
      // screen shows the real reason instead of its generic fallback.
      throw asError(e, cmd);
    } finally {
      const ms = performance.now() - started;
      if (ms > SLOW_CALL_MS) perfNote(`slow call ${cmd} ${Math.round(ms)} ms`);
    }
  }
  const res = await fetch(`/api/invoke/${encodeURIComponent(cmd)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${remoteToken() ?? ""}` },
    body: JSON.stringify(args ?? {}),
  });
  const body = (await res.json().catch(() => null)) as unknown;
  if (res.status === 401) {
    forgetRemote();
    globalThis.dispatchEvent?.(new Event("random-remote-unpaired"));
    throw new RemoteUnpairedError((body as { error?: string } | null)?.error ?? "Pair this device again.");
  }
  if (!res.ok) throw new Error((body as { error?: string } | null)?.error ?? `The computer said ${res.status}.`);
  return body as T;
}

/** Split a server-sent event stream into the `data:` payloads of whole events. */
export function sseEvents(buffer: string): { events: string[]; rest: string } {
  const parts = buffer.split(/\r?\n\r?\n/);
  const rest = parts.pop() ?? "";
  const events = parts
    .map((block) =>
      block
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).replace(/^ /, ""))
        .join("\n"),
    )
    .filter((d) => d.length > 0);
  return { events, rest };
}

/** Engine events, from the shell or (remote) from the computer's event stream, reconnecting after drops. */
export async function listen<T>(
  event: string,
  handler: (e: { event: string; payload: T }) => void,
): Promise<UnlistenFn> {
  if (!remoteMode()) return tauriListen<T>(event, handler);
  let stopped = false;
  let ctrl: AbortController | undefined;
  const run = async () => {
    let wait = 1000;
    while (!stopped) {
      ctrl = new AbortController();
      try {
        const res = await fetch("/api/events", {
          headers: { Authorization: `Bearer ${remoteToken() ?? ""}` },
          signal: ctrl.signal,
        });
        if (res.status === 401) {
          forgetRemote();
          globalThis.dispatchEvent?.(new Event("random-remote-unpaired"));
          return;
        }
        if (!res.ok || !res.body) throw new Error(String(res.status));
        wait = 1000;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const { events, rest } = sseEvents(buf);
          buf = rest;
          for (const data of events) {
            try {
              handler({ event, payload: JSON.parse(data) as T });
            } catch {
              // A malformed event is skipped; the next refresh catches up.
            }
          }
        }
      } catch {
        if (stopped) return;
      }
      await new Promise((r) => setTimeout(r, wait));
      wait = Math.min(wait * 2, 15_000);
    }
  };
  void run();
  return () => {
    stopped = true;
    ctrl?.abort();
  };
}
