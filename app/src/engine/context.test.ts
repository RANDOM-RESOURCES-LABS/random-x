import { describe, expect, it } from "vitest";
import { summarizeContext, type ContextUsage } from "./context";

const usage = (
  over: Omit<Partial<ContextUsage>, "window"> & { window?: Partial<ContextUsage["window"]> } = {},
): ContextUsage => {
  const { window, ...rest } = over;
  return {
    compacted: false,
    compactionCount: 0,
    estimatedTotal: 0,
    buckets: [],
    ...rest,
    window: { measured: 0, limit: 0, ...window },
  };
};

describe("summarizeContext", () => {
  it("gives the share of the model's window in use, rounded down", () => {
    const s = summarizeContext(usage({ window: { measured: 12_999, limit: 100_000 } }));
    expect(s).toMatchObject({ used: 12_999, limit: 100_000, percent: 12, level: "ok", autoAt: null });
  });

  it("falls back to the engine's estimate before a turn was measured", () => {
    expect(summarizeContext(usage({ estimatedTotal: 50_000, window: { limit: 200_000 } })).percent).toBe(25);
  });

  it("says nothing about a percentage when the limit is unknown", () => {
    expect(summarizeContext(usage({ window: { measured: 5000 } }))).toMatchObject({ percent: 0, autoAt: null });
  });

  it("warns as it fills and marks where the engine compacts by itself", () => {
    expect(summarizeContext(usage({ window: { measured: 75, limit: 100 } })).level).toBe("high");
    expect(summarizeContext(usage({ window: { measured: 95, limit: 100 } })).level).toBe("full");
    const s = summarizeContext(usage({ window: { measured: 81, limit: 100, compactionTrigger: 80 } }));
    expect(s).toMatchObject({ autoAt: 80, level: "full" });
    expect(summarizeContext(usage({ window: { measured: 200, limit: 100 } })).percent).toBe(100);
  });

  it("lists what fills it in plain words, biggest first, empty parts left out", () => {
    const s = summarizeContext(
      usage({
        compactionCount: 2,
        buckets: [
          { id: "baseline", tokens: 1000, count: 1 },
          { id: "chat", tokens: 3000, count: 9 },
          { id: "mcp", tokens: 0, count: 0 },
          { id: "something_new", tokens: 1000, count: 1 },
        ],
      }),
    );
    expect(s.compactions).toBe(2);
    expect(s.parts.map((p) => [p.label, p.percent])).toEqual([
      ["Conversation", 60],
      ["System prompt and tools", 20],
      ["something_new", 20],
    ]);
  });
});
