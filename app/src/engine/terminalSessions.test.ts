import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetTerminalHub } from "./terminal";
import {
  closeKeptTerminal,
  disposeTerminalScope,
  keepTail,
  keptTerminals,
  openKeptTerminal,
  resetKeptTerminals,
  restartKeptTerminal,
  runInKeptTerminal,
  terminalScope,
  watchKeptTerminals,
} from "./terminalSessions";

const g = globalThis as { isTauri?: boolean };
let calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
let next = 0;

beforeEach(() => {
  g.isTauri = true;
  calls = [];
  next = 0;
  mockIPC(
    (cmd, args) => {
      if (cmd.startsWith("plugin:event")) return null;
      calls.push({ cmd, args: args as Record<string, unknown> });
      if (cmd === "terminal_spawn") return { id: `pty-${++next}`, shell: "zsh", cwd: "/repo" };
      return null;
    },
    { shouldMockEvents: true },
  );
});

afterEach(() => {
  clearMocks();
  resetTerminalHub();
  resetKeptTerminals();
  delete g.isTauri;
});

const scope = terminalScope("local", "s1");
const opts = { cwd: "/repo", cols: 80, rows: 24 };

describe("kept terminals", () => {
  it("keeps output while no panel shows it, then follows the panel live", async () => {
    const kept = await openKeptTerminal(scope, opts);
    await emit("terminal-data", { id: kept.ptyId, data: "first " });
    expect(kept.output).toBe("first ");
    const live: string[] = [];
    kept.sink = { onData: (d) => live.push(d), onExit: () => undefined };
    await emit("terminal-data", { id: kept.ptyId, data: "second" });
    expect(live).toEqual(["second"]);
    expect(kept.output).toBe("first second");
    kept.sink = null;
    await emit("terminal-exit", { id: kept.ptyId, code: 2 });
    expect(kept.status).toBe("exited");
    expect(kept.exitCode).toBe(2);
  });

  it("keeps sessions apart and stops every shell of an archived session", async () => {
    const other = terminalScope("local", "s2");
    await openKeptTerminal(scope, opts);
    await openKeptTerminal(scope, opts);
    await openKeptTerminal(other, opts);
    expect(keptTerminals(scope)).toHaveLength(2);
    await disposeTerminalScope(scope);
    expect(keptTerminals(scope)).toEqual([]);
    expect(keptTerminals(other)).toHaveLength(1);
    expect(calls.filter((c) => c.cmd === "terminal_kill").map((c) => c.args.id)).toEqual(["pty-1", "pty-2"]);
  });

  it("tells watchers about added and closed shells", async () => {
    let changes = 0;
    const off = watchKeptTerminals(scope, () => changes++);
    const kept = await openKeptTerminal(scope, opts);
    await closeKeptTerminal(scope, kept.key);
    off();
    await openKeptTerminal(scope, opts);
    expect(changes).toBe(2);
    expect(calls.filter((c) => c.cmd === "terminal_kill")).toHaveLength(1);
  });

  it("restarts under the same key and drops the old output", async () => {
    const kept = await openKeptTerminal(scope, opts);
    await emit("terminal-data", { id: "pty-1", data: "old" });
    const again = await restartKeptTerminal(scope, kept.key, opts);
    expect(again.key).toBe(kept.key);
    expect(again.ptyId).toBe("pty-2");
    expect(again.output).toBe("");
    await emit("terminal-data", { id: "pty-1", data: "stale" });
    await emit("terminal-data", { id: "pty-2", data: "new" });
    expect(again.output).toBe("new");
    expect(keptTerminals(scope)).toHaveLength(1);
  });

  it("types a command into a fresh shell for Run in terminal", async () => {
    const kept = await runInKeptTerminal(scope, { cwd: "/repo", command: "  npm test  " });
    expect(kept.title).toBe("npm");
    const write = calls.find((c) => c.cmd === "terminal_write");
    expect(write?.args).toEqual({ id: kept.ptyId, data: "npm test\r" });
    await expect(runInKeptTerminal(scope, { cwd: "/repo", command: "  " })).rejects.toThrow(/no command/);
  });

  it("trims kept output from the front at a line break", () => {
    expect(keepTail("short", 10)).toBe("short");
    expect(keepTail("aaaa\nbbbb\ncccc", 9)).toBe("cccc");
    expect(keepTail("x".repeat(20), 5)).toBe("xxxxx");
  });
});
