import { describe, expect, it } from "vitest";
import { checkForAppUpdate, isNewerVersion, UPDATE_CHECK_INTERVAL_MS } from "./updater";

describe("updater (D35/D36)", () => {
  it("compares semver release tags", () => {
    expect(isNewerVersion("0.2.0", "app-v0.2.1")).toBe(true);
    expect(isNewerVersion("0.2.0", "v0.3.0")).toBe(true);
    expect(isNewerVersion("0.2.0", "app-v0.2.0")).toBe(false);
    expect(isNewerVersion("0.2.1", "app-v0.2.0")).toBe(false);
  });

  it("checks every 6 hours and returns a safe fallback in web mode", async () => {
    expect(UPDATE_CHECK_INTERVAL_MS).toBe(6 * 3600 * 1000);
    const res = await checkForAppUpdate();
    expect(res.updateAvailable).toBe(false);
    expect(res.currentVersion).toBe("0.2.0");
    expect(res.statusText).toContain("desktop app");
  });
});
