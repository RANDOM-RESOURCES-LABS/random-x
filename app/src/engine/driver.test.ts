import { describe, expect, it, vi } from "vitest";
import type { EngineDriver } from "./driver";
import { createOpenCodeDriver } from "./drivers/opencode";
import type { OpenCodeClient } from "./types";

describe("EngineDriver & OpenCodeDriver (N1)", () => {
  it("delegates session, file, and model calls to the underlying OpenCodeClient", async () => {
    const prompt = vi.fn().mockResolvedValue({ id: "m1" });
    const listFiles = vi.fn().mockResolvedValue({ data: [{ path: "src/index.ts", type: "file" }] });
    const defaultModel = vi.fn().mockResolvedValue({ data: { id: "coder", providerID: "p1" } });
    const write = vi.fn().mockResolvedValue(undefined);

    const stubClient = {
      session: { prompt },
      file: { list: listFiles },
      experimental: { file: { write } },
      model: { default: defaultModel },
    } as unknown as OpenCodeClient;

    const driver: EngineDriver = createOpenCodeDriver(stubClient);
    expect(driver.kind).toBe("opencode");

    await driver.session.prompt({ sessionID: "s1", text: "hello" });
    expect(prompt).toHaveBeenCalledWith({ sessionID: "s1", text: "hello" });

    const files = await driver.file.list({ location: { directory: "/repo" } });
    expect(files.data).toEqual([{ path: "src/index.ts", type: "file" }]);

    const def = await driver.model.default({ location: { directory: "/repo" } });
    expect(def.data).toEqual({ id: "coder", providerID: "p1" });

    const bytes = new TextEncoder().encode("hi");
    await driver.file.write({ location: { directory: "/repo" }, path: "a.txt", payload: bytes });
    expect(write).toHaveBeenCalledWith({ location: { directory: "/repo" }, path: "a.txt", payload: bytes });
  });
});
