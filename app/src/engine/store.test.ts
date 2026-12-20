import { describe, expect, it } from "vitest";
import type { OpenCodeClient } from "@opencode/client";
import type { OpenCodeEvent, SessionInfo } from "@opencode/client";
import { createEngine } from "./store";
import { sessionKey } from "./store";

const makeSession = (overrides: Partial<SessionInfo> = {}): SessionInfo =>
  ({
    id: "s1",
    title: "Test session",
    outcome: undefined,
    time: { created: 1000, updated: 2000, idle: 2000, viewed: 1000 },
    tokens: { input: 0, output: 0, reasoning: 0 },
    ...overrides,
  }) as SessionInfo;

const busyEvent = (sessionID = "s1"): OpenCodeEvent =>
  ({
    type: "session.status",
    data: { sessionID, status: { type: "busy" } },
  }) as unknown as OpenCodeEvent;

const executionEvent = (
  type: "session.execution.succeeded" | "session.execution.failed" | "session.execution.interrupted",
  sessionID = "s1",
): OpenCodeEvent =>
  ({
    type,
    data: { sessionID },
  }) as unknown as OpenCodeEvent;

describe("store: busy status cleared when execution ends", () => {
  it("clears busy on session.execution.succeeded", () => {
    const engine = createEngine();
    const key = sessionKey("local", "s1");

    // Set up session state using test helper
    engine._test.upsertSession("local", makeSession());
    engine._test.setStatus(key, { type: "busy" });

    // Verify initial state
    expect(engine._test.getStatus(key)).toEqual({ type: "busy" });

    // Fire busy event (should remain busy)
    engine.handleEvent("local", busyEvent());
    expect(engine._test.getStatus(key)).toEqual({ type: "busy" });

    // Fire execution succeeded -> should clear to idle
    engine.handleEvent("local", executionEvent("session.execution.succeeded"));
    expect(engine._test.getStatus(key)).toEqual({ type: "idle" });
  });

  it("clears busy on session.execution.failed", () => {
    const engine = createEngine();
    const key = sessionKey("local", "s1");

    engine._test.upsertSession("local", makeSession());
    engine._test.setStatus(key, { type: "busy" });

    engine.handleEvent("local", busyEvent());
    engine.handleEvent("local", executionEvent("session.execution.failed"));
    expect(engine._test.getStatus(key)).toEqual({ type: "idle" });
  });

  it("clears busy on session.execution.interrupted", () => {
    const engine = createEngine();
    const key = sessionKey("local", "s1");

    engine._test.upsertSession("local", makeSession());
    engine._test.setStatus(key, { type: "busy" });

    engine.handleEvent("local", busyEvent());
    engine.handleEvent("local", executionEvent("session.execution.interrupted"));
    expect(engine._test.getStatus(key)).toEqual({ type: "idle" });
  });

  it("does not clear busy on step-level events (turn still in progress)", () => {
    const engine = createEngine();
    const key = sessionKey("local", "s1");

    engine._test.upsertSession("local", makeSession());
    engine._test.setStatus(key, { type: "busy" });

    engine.handleEvent("local", busyEvent());
    engine.handleEvent("local", {
      type: "session.step.ended",
      data: { sessionID: "s1" },
    } as unknown as OpenCodeEvent);
    expect(engine._test.getStatus(key)).toEqual({ type: "busy" });
  });

  it("session.idle still clears busy", () => {
    const engine = createEngine();
    const key = sessionKey("local", "s1");

    engine._test.upsertSession("local", makeSession());
    engine._test.setStatus(key, { type: "busy" });

    engine.handleEvent("local", {
      type: "session.idle",
      data: { sessionID: "s1" },
    } as unknown as OpenCodeEvent);
    expect(engine._test.getStatus(key)).toEqual({ type: "idle" });
  });
});

describe("store: a stale Working status goes back to idle", () => {
  it("asks the engine which turns still run and clears the rest", async () => {
    const engine = createEngine();
    engine._test.setClient("m1", {
      session: { active: async () => ({ s2: {} }) },
    } as unknown as OpenCodeClient);
    engine._test.setStatus(sessionKey("m1", "s1"), { type: "busy" });
    engine._test.setStatus(sessionKey("m1", "s2"), { type: "busy" });
    await engine.reconcileBusy();
    expect(engine._test.getStatus(sessionKey("m1", "s1"))).toEqual({ type: "idle" });
    expect(engine._test.getStatus(sessionKey("m1", "s2"))).toEqual({ type: "busy" });
    engine.dispose();
  });
});
