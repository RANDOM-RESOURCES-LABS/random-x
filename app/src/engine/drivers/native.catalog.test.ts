import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, describe, expect, it } from "vitest";
import { clearCatalogCache, invoke } from "./native";

const g = globalThis as { isTauri?: boolean };

describe("native driver catalog reads", () => {
  afterEach(() => {
    clearMocks();
    clearCatalogCache();
    delete g.isTauri;
  });

  it("shares one answer for reads asked together, and a change clears it", async () => {
    g.isTauri = true;
    const calls: string[] = [];
    mockIPC((cmd, args) => {
      calls.push(`${cmd} ${JSON.stringify(args ?? {})}`);
      if (cmd === "native_engine_skills") return [{ name: "pdf" }];
      if (cmd === "native_engine_mcp_set_enabled") throw "Unknown connector x.";
      return null;
    });
    const a = invoke("native_engine_skills", { directory: "/repo" });
    const b = invoke("native_engine_skills", { directory: "/repo" });
    expect(await a).toEqual([{ name: "pdf" }]);
    expect(await b).toEqual([{ name: "pdf" }]);
    expect(calls.filter((c) => c.startsWith("native_engine_skills")).length).toBe(1);
    // Another folder is its own read.
    await invoke("native_engine_skills", { directory: "/other" });
    expect(calls.filter((c) => c.startsWith("native_engine_skills")).length).toBe(2);
    // Status reads leave the shared answers alone; a change clears them.
    await invoke("native_engine_status");
    await invoke("native_engine_skills", { directory: "/repo" });
    expect(calls.filter((c) => c.startsWith("native_engine_skills")).length).toBe(2);
    // The engine's own words come through as an Error.
    await expect(invoke("native_engine_mcp_set_enabled", { name: "x" })).rejects.toThrow("Unknown connector x.");
    await invoke("native_engine_skills", { directory: "/repo" });
    expect(calls.filter((c) => c.startsWith("native_engine_skills")).length).toBe(3);
  });
});
