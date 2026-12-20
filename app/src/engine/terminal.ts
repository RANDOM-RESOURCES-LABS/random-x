// Unified interactive PTY terminal transport across Tauri desktop (portable-pty) and Vite dev (Python PTY bridge).

import { invoke } from "../platform/ipc";
import { listen } from "@tauri-apps/api/event";
import { desktop } from "./platform";

export interface TerminalInfo {
  id: string;
  shell: string;
  cwd: string;
}

const DEV_TERMINAL_BASE = "/__random/terminal";

async function devPost<T>(action: string, body: Record<string, unknown>): Promise<T> {
  const res = await fetch(`${DEV_TERMINAL_BASE}/${action}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(errText || `Terminal ${action} failed (${res.status})`);
  }
  return (await res.json()) as T;
}

export async function spawnTerminal(opts: {
  cwd: string;
  cols: number;
  rows: number;
  command?: string;
}): Promise<TerminalInfo> {
  if (desktop()) {
    // Listen first: a fast command's output (or exit) can arrive before the caller subscribes.
    await ensureDesktopHub();
    // The shell rejects with a plain string: make it an Error so screens show the real reason.
    return invoke<TerminalInfo>("terminal_spawn", {
      cwd: opts.cwd,
      cols: opts.cols,
      rows: opts.rows,
      command: opts.command ?? null,
    }).catch((e: unknown) => {
      throw e instanceof Error ? e : new Error(String(e || "The terminal could not start."));
    });
  }
  return devPost<TerminalInfo>("spawn", {
    cwd: opts.cwd,
    cols: opts.cols,
    rows: opts.rows,
    command: opts.command,
  });
}

export async function writeTerminal(id: string, data: string): Promise<void> {
  if (desktop()) {
    await invoke("terminal_write", { id, data });
    return;
  }
  await devPost("write", { id, data });
}

export async function resizeTerminal(id: string, cols: number, rows: number): Promise<void> {
  if (desktop()) {
    await invoke("terminal_resize", { id, cols, rows });
    return;
  }
  await devPost("resize", { id, cols, rows });
}

export async function killTerminal(id: string): Promise<void> {
  early.delete(id);
  if (desktop()) {
    await invoke("terminal_kill", { id });
    return;
  }
  await devPost("kill", { id });
}

export async function openExternalTerminal(cwd: string, command?: string): Promise<void> {
  if (desktop()) {
    await invoke("shell_open_external_terminal", {
      directory: cwd,
      command: command?.trim() || null,
    });
    return;
  }
  await devPost("open-external", { cwd, command });
}

type TerminalHandlers = { onData: (data: string) => void; onExit: (code: number) => void };

/** Output that arrived before anyone listened (between spawn and subscribe), per terminal, capped. */
const EARLY_LIMIT = 64 * 1024;
const listeners = new Map<string, Set<TerminalHandlers>>();
const early = new Map<string, { data: string; exit: number | null }>();
let desktopHub: Promise<void> | null = null;

function dispatchData(id: string, data: string) {
  const set = listeners.get(id);
  if (set && set.size > 0) {
    for (const h of set) h.onData(data);
    return;
  }
  const e = early.get(id) ?? { data: "", exit: null };
  e.data = (e.data + data).slice(-EARLY_LIMIT);
  early.set(id, e);
}

function dispatchExit(id: string, code: number) {
  const set = listeners.get(id);
  if (set && set.size > 0) {
    for (const h of [...set]) h.onExit(code);
    return;
  }
  const e = early.get(id) ?? { data: "", exit: null };
  e.exit = code;
  early.set(id, e);
}

/**
 * One app-wide listener for every terminal's output, handed to the one terminal it belongs to. Event names may hold
 * only letters, digits, `-`, `/`, `:` and `_`: the desktop shell refuses any other (the old "terminal.data" made every
 * terminal fail to start).
 */
function ensureDesktopHub(): Promise<void> {
  desktopHub ??= Promise.all([
    listen<{ id: string; data: string }>("terminal-data", (ev) => {
      if (ev.payload?.id) dispatchData(ev.payload.id, ev.payload.data);
    }),
    listen<{ id: string; code: number }>("terminal-exit", (ev) => {
      if (ev.payload?.id) dispatchExit(ev.payload.id, ev.payload.code ?? 0);
    }),
  ]).then(() => undefined);
  return desktopHub;
}

/** Call before spawning on the desktop so no output is missed. */
export async function prepareTerminalEvents(): Promise<void> {
  if (desktop()) await ensureDesktopHub();
}

/** For tests: forget the app-wide listener and anything waiting. */
export function resetTerminalHub(): void {
  desktopHub = null;
  listeners.clear();
  early.clear();
}

export async function subscribeTerminal(id: string, handlers: TerminalHandlers): Promise<() => void> {
  if (desktop()) {
    await ensureDesktopHub();
    let set = listeners.get(id);
    if (!set) {
      set = new Set();
      listeners.set(id, set);
    }
    set.add(handlers);
    const waiting = early.get(id);
    if (waiting) {
      early.delete(id);
      if (waiting.data) handlers.onData(waiting.data);
      if (waiting.exit !== null) handlers.onExit(waiting.exit);
    }
    return () => {
      const cur = listeners.get(id);
      cur?.delete(handlers);
      if (cur && cur.size === 0) listeners.delete(id);
    };
  }

  const es = new EventSource(`${DEV_TERMINAL_BASE}/stream?id=${encodeURIComponent(id)}`);
  const onDataEv = (ev: MessageEvent) => {
    try {
      const parsed = JSON.parse(String(ev.data)) as { data?: string };
      if (typeof parsed.data === "string") handlers.onData(parsed.data);
    } catch {
      // ignore malformed event
    }
  };
  const onExitEv = (ev: MessageEvent) => {
    try {
      const parsed = JSON.parse(String(ev.data)) as { code?: number };
      handlers.onExit(typeof parsed.code === "number" ? parsed.code : 0);
    } catch {
      handlers.onExit(0);
    }
    es.close();
  };
  es.addEventListener("data", onDataEv as EventListener);
  es.addEventListener("exit", onExitEv as EventListener);
  return () => {
    es.removeEventListener("data", onDataEv as EventListener);
    es.removeEventListener("exit", onExitEv as EventListener);
    es.close();
  };
}
