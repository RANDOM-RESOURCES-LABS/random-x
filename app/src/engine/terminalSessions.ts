// Shells that belong to a chat session. They keep running (and keep their output) while the person looks at
// another workspace tab or another session; the terminal panel shows them again when it comes back. They stop when
// the person closes their tab, when the session is archived or deleted, and when the app quits.

import { killTerminal, spawnTerminal, subscribeTerminal, writeTerminal, type TerminalInfo } from "./terminal";

/** Output kept per shell for showing it again (the newest part). */
export const KEEP_OUTPUT = 512 * 1024;

export interface KeptTerminal {
  key: string;
  ptyId: string;
  title: string;
  cwd: string;
  status: "running" | "exited";
  exitCode: number | null;
  /** Everything shown so far (capped to the newest KEEP_OUTPUT characters). */
  output: string;
  /** The panel's live view while it is open. */
  sink: { onData: (data: string) => void; onExit: (code: number) => void } | null;
  unsub: () => void;
}

const scopes = new Map<string, KeptTerminal[]>();
const watchers = new Map<string, Set<() => void>>();
let seq = 0;

function setScope(scope: string, list: KeptTerminal[]) {
  if (list.length > 0) scopes.set(scope, list);
  else scopes.delete(scope);
  for (const fn of watchers.get(scope) ?? []) fn();
}

/** Be told when a scope's shells change (one added elsewhere, e.g. "Run in terminal"). */
export function watchKeptTerminals(scope: string, fn: () => void): () => void {
  let set = watchers.get(scope);
  if (!set) {
    set = new Set();
    watchers.set(scope, set);
  }
  set.add(fn);
  return () => {
    const cur = watchers.get(scope);
    cur?.delete(fn);
    if (cur && cur.size === 0) watchers.delete(scope);
  };
}

/** A session's scope key: one per machine and session. */
export const terminalScope = (machineId: string, sessionID: string) => `${machineId}:${sessionID}`;

/** Trim from the front at a line break where possible, so a cut escape sequence is rare. */
export function keepTail(text: string, limit = KEEP_OUTPUT): string {
  if (text.length <= limit) return text;
  const cut = text.length - limit;
  const nl = text.indexOf("\n", cut);
  return nl >= 0 && nl - cut < 4096 ? text.slice(nl + 1) : text.slice(cut);
}

export function keptTerminals(scope: string): KeptTerminal[] {
  return scopes.get(scope) ?? [];
}

/** Keep a shell's output and pass it on to the panel when one shows it. */
function sinkFor(kept: KeptTerminal) {
  return {
    onData: (data: string) => {
      kept.output = keepTail(kept.output + data);
      kept.sink?.onData(data);
    },
    onExit: (code: number) => {
      kept.status = "exited";
      kept.exitCode = code;
      kept.sink?.onExit(code);
    },
  };
}

/** Start a shell (or a command) for the scope and keep it. */
export async function openKeptTerminal(
  scope: string,
  opts: { cwd: string; cols: number; rows: number; command?: string; title?: string },
): Promise<KeptTerminal> {
  const info: TerminalInfo = await spawnTerminal({
    cwd: opts.cwd,
    cols: opts.cols,
    rows: opts.rows,
    ...(opts.command ? { command: opts.command } : {}),
  });
  const kept: KeptTerminal = {
    key: `kt-${++seq}`,
    ptyId: info.id,
    title: opts.title || (opts.command ? opts.command.split(/\s+/)[0] : info.shell || "shell"),
    cwd: info.cwd || opts.cwd,
    status: "running",
    exitCode: null,
    output: "",
    sink: null,
    unsub: () => undefined,
  };
  kept.unsub = await subscribeTerminal(info.id, sinkFor(kept));
  setScope(scope, [...keptTerminals(scope), kept]);
  return kept;
}

/** Open a new shell for the scope and type a command into it (the shell stays open afterwards). */
export async function runInKeptTerminal(
  scope: string,
  opts: { cwd: string; command: string; cols?: number; rows?: number },
): Promise<KeptTerminal> {
  const command = opts.command.trim();
  if (!command) throw new Error("There is no command to run.");
  const kept = await openKeptTerminal(scope, {
    cwd: opts.cwd,
    cols: opts.cols ?? 100,
    rows: opts.rows ?? 30,
    title: command.split(/\s+/)[0],
  });
  await writeTerminal(kept.ptyId, `${command}\r`);
  return kept;
}

/** Stop one shell and forget it. */
export async function closeKeptTerminal(scope: string, key: string): Promise<void> {
  const list = keptTerminals(scope);
  const hit = list.find((t) => t.key === key);
  if (!hit) return;
  setScope(
    scope,
    list.filter((t) => t.key !== key),
  );
  hit.sink = null;
  hit.unsub();
  if (hit.status === "running") await killTerminal(hit.ptyId).catch(() => undefined);
}

/** Replace a shell with a fresh one under the same key (Restart); the panel's live view stays attached. */
export async function restartKeptTerminal(
  scope: string,
  key: string,
  opts: { cwd: string; cols: number; rows: number; command?: string },
): Promise<KeptTerminal> {
  const kept = keptTerminals(scope).find((t) => t.key === key);
  if (!kept) return openKeptTerminal(scope, opts);
  kept.unsub();
  if (kept.status === "running") await killTerminal(kept.ptyId).catch(() => undefined);
  const info = await spawnTerminal(opts);
  kept.ptyId = info.id;
  kept.cwd = info.cwd || opts.cwd;
  kept.title = opts.command ? opts.command.split(/\s+/)[0] : info.shell || "shell";
  kept.status = "running";
  kept.exitCode = null;
  kept.output = "";
  kept.unsub = await subscribeTerminal(info.id, sinkFor(kept));
  setScope(scope, keptTerminals(scope));
  return kept;
}

/** Stop every shell of a session (archived, deleted). */
export async function disposeTerminalScope(scope: string): Promise<void> {
  const list = keptTerminals(scope);
  setScope(scope, []);
  await Promise.all(
    list.map(async (t) => {
      t.sink = null;
      t.unsub();
      if (t.status === "running") await killTerminal(t.ptyId).catch(() => undefined);
    }),
  );
}

/** For tests. */
export function resetKeptTerminals(): void {
  scopes.clear();
  watchers.clear();
  seq = 0;
}
