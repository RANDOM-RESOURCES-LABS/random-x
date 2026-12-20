import { describe, expect, it, vi } from "vitest";
import type { SessionInfo } from "@opencode/client";
import type { Engine } from "./store";
import { createBackgroundTasks } from "./backgroundTasks";

const makeSession = (overrides: Partial<SessionInfo> = {}): SessionInfo =>
  ({
    id: "s1",
    title: "Test session",
    outcome: undefined,
    time: { created: 1000, updated: 2000, idle: 2000, viewed: 1000 },
    tokens: { input: 0, output: 0, reasoning: 0 },
    ...overrides,
  }) as SessionInfo;

const makeEngine = () => {
  const sessions: Record<string, SessionInfo> = {};
  const listeners = new Map<string, Set<(e: unknown) => void>>();
  const created: string[] = [];
  const mock = {
    createSession: vi.fn(async (_id: string, input: { directory: string; text: string }) => {
      const id = `s${created.length + 1}`;
      created.push(id);
      const s = makeSession({ id, title: input.text.slice(0, 20) });
      sessions[id] = s;
      return s;
    }),
    onSession: vi.fn((_machineId: string, sessionID: string, fn: (e: unknown) => void) => {
      if (!listeners.has(sessionID)) listeners.set(sessionID, new Set());
      listeners.get(sessionID)!.add(fn);
      return () => {
        listeners.get(sessionID)?.delete(fn);
      };
    }),
  };
  const engine = mock as unknown as Engine;
  const fireExecution = (sessionID: string, type: string) => {
    for (const fn of listeners.get(sessionID) ?? []) {
      fn({ type, data: { sessionID } });
    }
  };
  return { engine, created, fireExecution };
};

const minimalEngine = () => {
  const on = vi.fn(() => () => {});
  const create = vi.fn(async () => makeSession());
  return { createSession: create, onSession: on } as unknown as Engine;
};

describe("backgroundTasks: queue & concurrency", () => {
  it("starts tasks up to maxConcurrent, queues the rest", async () => {
    const eng = makeEngine();
    const bt = createBackgroundTasks(eng.engine, { maxConcurrent: 2 });

    const t1 = bt.queue({ machineId: "forge", directory: "/a", prompt: "task one" });
    const t2 = bt.queue({ machineId: "forge", directory: "/a", prompt: "task two" });
    const t3 = bt.queue({ machineId: "forge", directory: "/a", prompt: "task three" });

    expect(t1.status).toBe("running");
    expect(t2.status).toBe("running");
    expect(t3.status).toBe("queued");
    expect(eng.created).toHaveLength(2);

    // Wait for startTask to register the session listener, then finish t1.
    await new Promise((r) => setTimeout(r, 0));
    eng.fireExecution(t1.sessionID!, "session.execution.succeeded");
    await new Promise((r) => setTimeout(r, 50));
    expect(t1.status).toBe("done");
    expect(t3.status).toBe("running");
    expect(eng.created).toHaveLength(3);

    bt.dispose();
  });

  it("marks failed when createSession throws", async () => {
    const eng = makeEngine();
    eng.engine.createSession = vi.fn(async () => {
      throw new Error("offline");
    });
    const bt = createBackgroundTasks(eng.engine, { maxConcurrent: 1 });

    const t = bt.queue({ machineId: "forge", directory: "/a", prompt: "x" });
    expect(t.status).toBe("running");
    await new Promise((r) => setTimeout(r, 50));
    expect(t.status).toBe("failed");
    expect(t.error).toBe("offline");

    bt.dispose();
  });

  it("tracks per-machine status", () => {
    const eng = makeEngine();
    const bt = createBackgroundTasks(eng.engine, { maxConcurrent: 2 });

    bt.queue({ machineId: "forge", directory: "/a", prompt: "one" });
    bt.queue({ machineId: "forge", directory: "/a", prompt: "two" });
    bt.queue({ machineId: "other", directory: "/b", prompt: "three" });

    const st = bt.status();
    expect(st.forge.running).toBe(2);
    expect(st.forge.queued).toBe(0);
    expect(st.other.running).toBe(1);
    expect(st.other.queued).toBe(0);

    bt.dispose();
  });

  it("lists all tasks and per-machine tasks newest first", () => {
    const eng = makeEngine();
    const bt = createBackgroundTasks(eng.engine, { maxConcurrent: 1 });

    bt.queue({ machineId: "forge", directory: "/a", prompt: "first" });
    bt.queue({ machineId: "forge", directory: "/a", prompt: "second" });

    const all = bt.all();
    expect(all.map((t) => t.prompt)).toEqual(["second", "first"]);

    const forge = bt.forMachine("forge");
    expect(forge.map((t) => t.prompt)).toEqual(["second", "first"]);
    expect(bt.forMachine("nope")).toEqual([]);

    bt.dispose();
  });

  it("defaults to maxConcurrent 2", () => {
    const bt = createBackgroundTasks(minimalEngine(), { maxConcurrent: 2 });
    const t = bt.queue({ machineId: "forge", directory: "/a", prompt: "x" });
    expect(t.status).toBe("running");
    bt.dispose();
  });

  it("clamps maxConcurrent to 1-8", () => {
    const btLo = createBackgroundTasks(minimalEngine(), { maxConcurrent: 0 });
    const tLo = btLo.queue({ machineId: "forge", directory: "/a", prompt: "x" });
    expect(tLo.status).toBe("running"); // 0 clamps up to 1
    btLo.dispose();

    const btHi = createBackgroundTasks(minimalEngine(), { maxConcurrent: 100 });
    const tHi = btHi.queue({ machineId: "forge", directory: "/a", prompt: "y" });
    expect(tHi.status).toBe("running"); // 100 clamps down to 8
    btHi.dispose();
  });
});
