import { describe, expect, it } from "vitest";
import { proxyCalls } from "../../dev/localEngine";
import type { ProxyCall } from "./platform";
import {
  addStats,
  emptyTotals,
  formatCost,
  modelUse,
  planMeters,
  providerOf,
  startOfDay,
  summarizeProxy,
  tokenSum,
} from "./usage";

const call = (p: Partial<ProxyCall>): ProxyCall => ({
  at: 1,
  model: "",
  alias: null,
  provider: null,
  ok: true,
  input: 0,
  output: 0,
  requestsLeft: null,
  tokensLeft: null,
  ...p,
});

describe("engine stats", () => {
  it("adds machines' stats and keeps cost in whole millionths of a dollar", () => {
    const a = {
      sessions: 2,
      steps: 10,
      tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 50, write: 1 } },
      cost: 0.1,
    };
    const b = { sessions: 1, steps: 3, tokens: { input: 1, output: 1, reasoning: 0 }, cost: 0.2 };
    const t = addStats(addStats(emptyTotals(), a), b);
    expect(t.steps).toBe(13);
    expect(tokenSum(t.tokens)).toBe(127);
    expect(t.tokens.cacheRead).toBe(50);
    expect(t.costMicros).toBe(300000); // 0.1 + 0.2 without float drift
    expect(addStats(t, null)).toBe(t);
    expect(addStats(emptyTotals(), { steps: -4, cost: Number.NaN }).steps).toBe(0);
  });
  it("groups model use by provider and model across machines", () => {
    const m = (providerID: string, id: string, steps: number) => ({
      model: { providerID, id },
      steps,
      tokens: { input: steps, output: 0, reasoning: 0 },
      cost: 0,
    });
    const rows = modelUse([
      { models: [m("gateway", "nvidia-coder", 5), m("opencode", "free", 1)] },
      { models: [m("gateway", "nvidia-coder", 2)] },
      null,
    ]);
    expect(rows.map((r) => [r.key, r.steps])).toEqual([
      ["gateway/nvidia-coder", 7],
      ["opencode/free", 1],
    ]);
  });
  it("starts the day at local midnight", () => {
    const t = startOfDay(new Date(2026, 11, 11, 15, 30).getTime());
    expect(new Date(t).getHours()).toBe(0);
    expect(new Date(t).getDate()).toBe(11);
  });
});

describe("proxy calls", () => {
  it("finds the provider from the log, else the model prefix", () => {
    expect(providerOf(call({ provider: "nvidia_nim", model: "x" }))).toBe("nvidia");
    expect(providerOf(call({ model: "nvidia/nemotron" }))).toBe("nvidia");
    expect(providerOf(call({ model: "plain", alias: "cheap-first" }))).toBe("cheap-first");
    expect(providerOf(call({}))).toBe("other");
  });
  it("counts calls and failures per provider and keeps the newest 'left' figures", () => {
    const s = summarizeProxy([
      call({ at: 3, provider: "cerebras", requestsLeft: 2398 }),
      call({ at: 1, provider: "cerebras", requestsLeft: 2399, tokensLeft: 9 }),
      call({ at: 2, model: "nvidia/a", ok: false, input: 10, output: 2 }),
      call({ at: 4, model: "nvidia/b" }),
      call({ at: 5, provider: "cerebras" }),
    ]);
    expect(s.map((p) => [p.label, p.requests, p.failed])).toEqual([
      ["Cerebras", 3, 0],
      ["NVIDIA", 2, 1],
    ]);
    expect(s[0].requestsLeft).toBe(2398);
    expect(s[0].tokensLeft).toBe(9);
    expect(s[1].requestsLeft).toBeNull();
    expect(s[1].input).toBe(10);
  });
  it("reads the log like the desktop shell does (dev server twin)", () => {
    const text = [
      '{"ts": 100, "model": "nvidia/x", "ok": true, "in": 5, "out": 1, "rl_req": 7}',
      "garbage",
      '{"ts": 50, "model": "old"}',
      '{"ts": 200, "provider": "groq", "alias": "", "ok": false, "in": -3}',
    ].join("\n");
    const calls = proxyCalls(text, 60_000);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ at: 100_000, input: 5, requestsLeft: 7, alias: null });
    expect(calls[1]).toMatchObject({ provider: "groq", ok: false, input: 0 });
  });
});

describe("money and meters", () => {
  it("shows cost plainly, or nothing when free", () => {
    expect(formatCost(0)).toBe("");
    expect(formatCost(4_000)).toBe("under $0.01");
    expect(formatCost(420_000)).toBe("$0.42");
    expect(formatCost(12_345_678)).toBe("$12.35");
  });
  it("lists OpenCode plan meters only when there is a plan", () => {
    expect(planMeters("local", null)).toEqual([]);
    const m = planMeters("local", {
      go: { weekly: { percent: 82.4, limited: false, resetsAt: 9 } },
      budgets: [
        { id: "b", limit: 10, spent: 12, resetsAt: 1 },
        { id: "z", limit: 0, spent: 0, resetsAt: 1 },
      ],
    });
    expect(m.map((x) => [x.label, Math.round(x.percent), x.limited])).toEqual([
      ["OpenCode plan, this week", 82, false],
      ["OpenCode budget", 100, true],
    ]);
  });
});
