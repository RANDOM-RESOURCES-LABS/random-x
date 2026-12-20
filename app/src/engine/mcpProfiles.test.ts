import { describe, expect, it, vi } from "vitest";
import { applyMcpProfile, inferMcpProfile } from "./mcpProfiles";
import type { Engine } from "./store";

describe("mcpProfiles (on-demand connector tiering)", () => {
  it("defaults plain coding tasks to lean profile and activates specialized profiles only when relevant", () => {
    expect(inferMcpProfile("Fix the off-by-one bug in timer.py and run pytest")).toBe("lean");
    expect(inferMcpProfile("Check the latest Playwright viewport screenshot layout")).toBe("browser-ui");
    expect(inferMcpProfile("Open a GitHub pull request and check Vercel deploy logs")).toBe("cloud-ops");
    expect(inferMcpProfile("Look up the latest version API reference documentation")).toBe("docs");
  });

  it("connects only the target profile servers and disconnects idle managed servers", async () => {
    const connect = vi.fn().mockResolvedValue(undefined);
    const disconnect = vi.fn().mockResolvedValue(undefined);
    const bump = vi.fn();
    const engine = {
      client: () => ({ experimental: { mcp: { connect, disconnect } } }),
      sync: { bump },
    } as unknown as Engine;

    const res = await applyMcpProfile(engine, "local", "/repo", "docs");
    expect(res.connected).toEqual(["context7", "exa"]);
    expect(res.disconnected).toContain("playwright");
    expect(bump).toHaveBeenCalledWith("extensions");
  });
});
