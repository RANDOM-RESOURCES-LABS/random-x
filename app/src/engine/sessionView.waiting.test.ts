import { createRoot } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import { createSessionView, inboxFromEngine } from "./sessionView";
import type { Engine } from "./store";
import type { SessionMessageInfo } from "./types";

type Ev = { type: string; data?: Record<string, unknown> };

function fakeEngine() {
  let stored: SessionMessageInfo[] = [];
  let pending: { steer: Array<{ id: string; text: string }>; queue: Array<{ id: string; text: string }> } = {
    steer: [],
    queue: [],
  };
  let listener: ((e: Ev) => void) | undefined;
  const client = {
    message: { list: async () => ({ data: stored, cursor: { next: null } }) },
    session: { diff: async () => [], inbox: { list: async () => pending } },
  };
  const engine = {
    client: () => client,
    onSession: (_m: string, _s: string, fn: (e: Ev) => void) => {
      listener = fn;
      return () => undefined;
    },
  } as unknown as Engine;
  return {
    engine,
    emit: (e: Ev) => listener?.(e),
    store: (m: SessionMessageInfo) => (stored = [...stored, m]),
    setPending: (p: typeof pending) => (pending = p),
  };
}

const user = (id: string, text: string, created: number) =>
  ({ id, type: "user", text, time: { created } }) as unknown as SessionMessageInfo;

const texts = (list: SessionMessageInfo[]) =>
  list.map((m) => `${(m as { text?: string }).text}${m.id.startsWith("waiting-") ? " (waiting)" : ""}`);

describe("a message sent while the agent works shows at once (it took minutes to appear)", () => {
  it("reads the engine's waiting list", () => {
    const known = [{ id: "a", text: "x", kind: "steer" as const, at: 5 }];
    expect(
      inboxFromEngine({ steer: [{ id: "a", text: "x" }], queue: [{ id: "b", text: "y" }, { id: 3 }] }, known, 9),
    ).toEqual([
      { id: "a", text: "x", kind: "steer", at: 5 },
      { id: "b", text: "y", kind: "queue", at: 9 },
    ]);
    expect(inboxFromEngine(null, [])).toEqual([]);
  });

  it("shows a steered message until the engine stores it, then only the stored one", async () => {
    vi.useFakeTimers();
    const f = fakeEngine();
    f.store(user("m1", "first", 1));
    await createRoot(async (dispose) => {
      const view = createSessionView(f.engine, "local", "s1");
      await vi.runAllTimersAsync();
      expect(texts(view.messages())).toEqual(["first"]);

      f.emit({ type: "session.inbox.added", data: { id: "in1", text: "change of plan", delivery: "steer" } });
      expect(texts(view.messages())).toEqual(["first", "change of plan (waiting)"]);

      // The agent's step ends: the engine stores it and says so; after the re-read only the stored copy is left.
      f.store(user("m2", "change of plan", 2));
      f.emit({ type: "session.inbox.started", data: { id: "in1" } });
      await vi.runAllTimersAsync();
      expect(texts(view.messages())).toEqual(["first", "change of plan"]);
      dispose();
    });
    vi.useRealTimers();
  });

  it("shows this window's queue and drops a withdrawn message", async () => {
    vi.useFakeTimers();
    const f = fakeEngine();
    await createRoot(async (dispose) => {
      const view = createSessionView(f.engine, "local", "s1");
      await vi.runAllTimersAsync();
      view.setLaterQueue([
        { id: "q1", text: "after this, run the tests" },
        { id: "q2", text: "  " },
      ]);
      expect(texts(view.messages())).toEqual(["after this, run the tests (waiting)"]);
      view.setLaterQueue([]);
      expect(view.messages()).toEqual([]);

      f.emit({ type: "session.inbox.added", data: { id: "in2", text: "oops", delivery: "queue" } });
      f.emit({ type: "session.inbox.cancelled", data: { id: "in2" } });
      expect(view.messages()).toEqual([]);
      dispose();
    });
    vi.useRealTimers();
  });

  it("re-reads the waiting list when the turn ends", async () => {
    vi.useFakeTimers();
    const f = fakeEngine();
    await createRoot(async (dispose) => {
      const view = createSessionView(f.engine, "local", "s1");
      await vi.runAllTimersAsync();
      f.emit({ type: "session.inbox.added", data: { id: "in3", text: "later", delivery: "queue" } });
      f.setPending({ steer: [], queue: [] });
      f.emit({ type: "session.idle" });
      await vi.runAllTimersAsync();
      expect(view.messages()).toEqual([]);
      dispose();
    });
    vi.useRealTimers();
  });
});
