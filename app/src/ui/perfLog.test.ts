import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { perfNote } from "./perfLog";

const g = globalThis as { isTauri?: boolean };

describe("perf log", () => {
  afterEach(() => {
    clearMocks();
    delete g.isTauri;
    vi.useRealTimers();
  });

  it("writes queued lines in one batch a second later", async () => {
    vi.useFakeTimers();
    g.isTauri = true;
    const written: unknown[] = [];
    mockIPC((cmd, args) => {
      if (cmd === "log_frontend_error") written.push(args);
      return null;
    });
    perfNote("freeze 400 ms on session");
    perfNote("slow call native_engine_messages 900 ms");
    expect(written).toEqual([]);
    await vi.advanceTimersByTimeAsync(1100);
    expect(written).toEqual([
      {
        message: "[perf] freeze 400 ms on session | slow call native_engine_messages 900 ms",
        source: null,
      },
    ]);
  });
});
