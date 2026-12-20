import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../settings/settings";
import { checkSitePolicy, forgetProjectBrowser, normalizeBrowserUrl, openIsolatedBrowser } from "./browserProfiles";

const g = globalThis as { isTauri?: boolean };

describe("browserProfiles (H2 / G2 / D20)", () => {
  beforeEach(() => {
    g.isTauri = true;
  });

  afterEach(() => {
    clearMocks();
    delete g.isTauri;
  });

  it("normalizes external domains to https and localhost to http", () => {
    expect(normalizeBrowserUrl("google.com")).toBe("https://google.com");
    expect(normalizeBrowserUrl("https://google.com/search?q=random")).toBe("https://google.com/search?q=random");
    expect(normalizeBrowserUrl("localhost:5173")).toBe("http://localhost:5173");
    expect(normalizeBrowserUrl("127.0.0.1:3000/app")).toBe("http://127.0.0.1:3000/app");
  });

  it("enforces blockedSites and listed-only site policy", () => {
    const blocked = checkSitePolicy("https://ads.example.com", {
      ...DEFAULT_SETTINGS.browser,
      blockedSites: ["example.com"],
    });
    expect(blocked.allowed).toBe(false);

    const unlisted = checkSitePolicy("https://google.com", {
      ...DEFAULT_SETTINGS.browser,
      sitePolicy: "listed",
      allowedSites: ["docs.example.com"],
    });
    expect(unlisted.allowed).toBe(false);

    const allowed = checkSitePolicy("https://google.com", {
      ...DEFAULT_SETTINGS.browser,
      sitePolicy: "listed",
      allowedSites: ["google.com"],
    });
    expect(allowed.allowed).toBe(true);
  });

  it("opens isolated project window and forgets only the target project profile", async () => {
    const calls: Array<{ cmd: string; args: unknown }> = [];
    mockIPC((cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "browser_open_window") {
        return {
          profileId: "alpha-1234",
          projectDir: "/workspace/alpha",
          profilePath: "/Users/test/.random/browser-profiles/alpha-1234",
          exists: true,
          sizeBytes: 0,
        };
      }
      if (cmd === "browser_forget_project") return true;
      return undefined;
    });

    const info = await openIsolatedBrowser("/workspace/alpha", "google.com");
    expect(info?.profileId).toBe("alpha-1234");
    expect(calls[0]).toEqual({
      cmd: "browser_open_window",
      args: { projectDir: "/workspace/alpha", url: "https://google.com" },
    });

    localStorage.setItem("random-x.browser./workspace/alpha.lastUrl", "https://google.com");
    localStorage.setItem("random-x.browser./workspace/beta.lastUrl", "https://example.com");

    expect(await forgetProjectBrowser("/workspace/alpha")).toBe(true);
    expect(localStorage.getItem("random-x.browser./workspace/alpha.lastUrl")).toBeNull();
    expect(localStorage.getItem("random-x.browser./workspace/beta.lastUrl")).toBe("https://example.com");
  });
});
