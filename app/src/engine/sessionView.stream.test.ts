import { describe, expect, it } from "vitest";
import { applyDelta, streamingMessage } from "./sessionView";

describe("streaming replies", () => {
  it("adds pieces of the same stream and starts over on a new one", () => {
    let s = applyDelta(null, { streamId: "a", text: "Hel" }, 5);
    s = applyDelta(s, { streamId: "a", text: "lo", reasoning: "hm" }, 9);
    expect(s).toEqual({ streamId: "a", text: "Hello", reasoning: "hm", started: 5 });
    s = applyDelta(s, { streamId: "b", text: "X" }, 20);
    expect(s).toEqual({ streamId: "b", text: "X", reasoning: "", started: 20 });
  });

  it("drops a reset stream and ignores events without an id", () => {
    const s = applyDelta(null, { streamId: "a", text: "partial" }, 1);
    expect(applyDelta(s, { text: "x" })).toBe(s);
    expect(applyDelta(s, { streamId: "other", reset: true })).toBe(s);
    expect(applyDelta(s, { streamId: "a", reset: true })).toBeNull();
  });

  it("shows reasoning before text as a provisional assistant message", () => {
    const m = streamingMessage({ streamId: "a", text: "Hi", reasoning: "think", started: 3 }, "plan") as unknown as {
      id: string;
      type: string;
      agent: string;
      content: Array<{ type: string; text: string }>;
    };
    expect(m.id).toBe("streaming-a");
    expect(m.type).toBe("assistant");
    expect(m.agent).toBe("plan");
    expect(m.content.map((c) => c.type)).toEqual(["reasoning", "text"]);
  });
});
