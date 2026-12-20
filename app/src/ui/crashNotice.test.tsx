import { cleanup, render, screen, waitFor } from "@solidjs/testing-library";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, describe, expect, it } from "vitest";
import { CrashNotice } from "./CrashNotice";

const g = globalThis as { isTauri?: boolean };

describe("CrashNotice", () => {
  afterEach(() => {
    cleanup();
    clearMocks();
    delete g.isTauri;
  });

  it("tells once that the app closed on an error and logs window errors", async () => {
    g.isTauri = true;
    const logged: unknown[] = [];
    mockIPC((cmd, args) => {
      if (cmd === "last_crash") return { path: "/u/.random/logs/crash-5.log", at: 5, error: "boom" };
      if (cmd === "log_frontend_error") logged.push(args);
      return null;
    });
    render(() => <CrashNotice />);
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("boom"));
    expect(screen.getByRole("status").textContent).toContain("crash-5.log");
    window.dispatchEvent(new ErrorEvent("error", { message: "kaput", filename: "app.js", lineno: 3 }));
    await waitFor(() => expect(logged).toEqual([{ message: "kaput", source: "app.js:3" }]));
  });
});
