import { describe, expect, it } from "vitest";
import { createRoot } from "solid-js";
import { createPromptQueue, enterAction } from "./promptQueue";

function memStore() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    raw: m,
  };
}

describe("prompt queue", () => {
  it("adds, takes newest/oldest, and persists without inline files", () => {
    createRoot((dispose) => {
      const store = memStore();
      const q = createPromptQueue("m:s1", store);
      expect(q.add("   ")).toBeNull();
      q.add("first");
      q.add("second", [
        { id: "a", kind: "upload", name: "pic.png", dataUrl: "data:image/png;base64,AAA" },
        { id: "b", kind: "workspace", name: "src/a.ts", path: "src/a.ts" },
      ]);
      expect(q.items().map((i) => i.text)).toEqual(["first", "second"]);
      const saved = JSON.parse(store.raw.get("random.promptQueue.m:s1")!);
      expect(saved[1].attachments).toEqual([{ id: "b", kind: "workspace", name: "src/a.ts", path: "src/a.ts" }]);
      // Survives a new screen (switching chats / restart).
      const again = createPromptQueue("m:s1", store);
      expect(again.items()).toHaveLength(2);
      expect(q.takeLast()?.text).toBe("second");
      expect(q.shift()?.text).toBe("first");
      expect(q.items()).toEqual([]);
      expect(store.raw.has("random.promptQueue.m:s1")).toBe(false);
      dispose();
    });
  });

  it("take, unshift and clear (which also resumes)", () => {
    createRoot((dispose) => {
      const q = createPromptQueue("k", memStore());
      const a = q.add("a")!;
      q.add("b");
      expect(q.take(a.id)?.text).toBe("a");
      q.unshift(a);
      expect(q.items().map((i) => i.text)).toEqual(["a", "b"]);
      q.setPaused(true);
      q.clear();
      expect(q.items()).toEqual([]);
      expect(q.paused()).toBe(false);
      dispose();
    });
  });

  it("maps Enter to queue, steer or send", () => {
    const base = { busy: true, hasText: true, queued: 0, followUp: "queue" as const, alt: false };
    expect(enterAction(base)).toBe("queue");
    expect(enterAction({ ...base, alt: true })).toBe("steer-now");
    expect(enterAction({ ...base, followUp: "steer" })).toBe("steer-now");
    expect(enterAction({ ...base, hasText: false, queued: 2 })).toBe("send-queued-now");
    expect(enterAction({ ...base, hasText: false })).toBe("nothing");
    expect(enterAction({ ...base, busy: false })).toBe("send");
    expect(enterAction({ ...base, busy: false, hasText: false, queued: 1 })).toBe("send-queued-now");
  });
});
