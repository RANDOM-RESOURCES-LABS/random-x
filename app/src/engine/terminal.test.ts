import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emit } from "@tauri-apps/api/event";
import {
  killTerminal,
  openExternalTerminal,
  resetTerminalHub,
  resizeTerminal,
  spawnTerminal,
  subscribeTerminal,
  writeTerminal,
} from "./terminal";

const g = globalThis as { isTauri?: boolean; fetch?: typeof fetch };

describe("terminal transport", () => {
  const origFetch = globalThis.fetch;

  afterEach(() => {
    clearMocks();
    resetTerminalHub();
    delete g.isTauri;
    globalThis.fetch = origFetch;
  });

  it("routes spawn, write, resize, kill, and external terminal through Tauri IPC on desktop", async () => {
    g.isTauri = true;
    const calls: Array<{ cmd: string; args: unknown }> = [];
    mockIPC((cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "terminal_spawn") return { id: "term-1", shell: "zsh", cwd: "/repo" };
      return null;
    });

    const info = await spawnTerminal({ cwd: "/repo", cols: 100, rows: 30, command: "claude" });
    expect(info).toEqual({ id: "term-1", shell: "zsh", cwd: "/repo" });

    await writeTerminal("term-1", "ls\n");
    await resizeTerminal("term-1", 120, 40);
    await killTerminal("term-1");
    await openExternalTerminal("/repo", "claude");

    expect(calls.map((c) => c.cmd)).toEqual([
      "plugin:event|listen",
      "plugin:event|listen",
      "terminal_spawn",
      "terminal_write",
      "terminal_resize",
      "terminal_kill",
      "shell_open_external_terminal",
    ]);
  });

  it("hands each terminal only its own output, keeps early output, and stops after unsubscribe", async () => {
    g.isTauri = true;
    mockIPC(
      (cmd) => {
        if (cmd === "terminal_spawn") return { id: "t1", shell: "zsh", cwd: "/repo" };
        return null;
      },
      { shouldMockEvents: true },
    );
    await spawnTerminal({ cwd: "/repo", cols: 80, rows: 24 });
    // Output and exit before anyone subscribed are kept for the first subscriber.
    await emit("terminal-data", { id: "t1", data: "early " });
    const one: string[] = [];
    const two: string[] = [];
    const exits: number[] = [];
    const off1 = await subscribeTerminal("t1", { onData: (d) => one.push(d), onExit: (c) => exits.push(c) });
    const off2 = await subscribeTerminal("t2", { onData: (d) => two.push(d), onExit: () => undefined });
    await emit("terminal-data", { id: "t1", data: "héllo" });
    await emit("terminal-data", { id: "t2", data: "other" });
    expect(one).toEqual(["early ", "héllo"]);
    expect(two).toEqual(["other"]);
    off1();
    await emit("terminal-data", { id: "t1", data: "later" });
    expect(one).toEqual(["early ", "héllo"]);
    await emit("terminal-exit", { id: "t2", code: 3 });
    off2();
    expect(exits).toEqual([]);
  });

  it("routes spawn, write, resize, and kill through /__random/terminal in web mode", async () => {
    delete g.isTauri;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/spawn")) {
        return new Response(JSON.stringify({ id: "dev-term-1", shell: "zsh", cwd: "/repo" }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, method: init?.method }), { status: 200 });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const info = await spawnTerminal({ cwd: "/repo", cols: 80, rows: 24 });
    expect(info).toEqual({ id: "dev-term-1", shell: "zsh", cwd: "/repo" });

    await writeTerminal("dev-term-1", "claude\r");
    await resizeTerminal("dev-term-1", 90, 28);
    await killTerminal("dev-term-1");

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      "/__random/terminal/spawn",
      "/__random/terminal/write",
      "/__random/terminal/resize",
      "/__random/terminal/kill",
    ]);
  });
});
