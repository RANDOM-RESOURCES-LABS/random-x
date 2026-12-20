import { createRoot } from "solid-js";
import { describe, expect, it } from "vitest";
import { findTheme } from "../theme/themes";
import { squareCrop } from "./photo";
import {
  DEFAULT_SETTINGS,
  chatBackground,
  SETTINGS_KEY,
  cleanName,
  cleanPhoto,
  createSettings,
  parseBranchPrefix,
  parseSchedules,
  parseSettings,
  cleanNavItems,
  DEFAULT_NAV_ITEMS,
  parseWorkspaces,
} from "./settings";

function memoryStorage(init?: string): Storage {
  const m = new Map<string, string>(init ? [[SETTINGS_KEY, init]] : []);
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => void m.delete(k),
    setItem: (k, v) => void m.set(k, v),
  };
}

describe("parseSettings", () => {
  it("gives the defaults for nothing, junk and wrong types", () => {
    for (const raw of [undefined, null, 42, "x", [], {}]) expect(parseSettings(raw)).toEqual(DEFAULT_SETTINGS);
  });
  it("keeps valid choices and repairs only the broken ones", () => {
    const s = parseSettings({
      themeId: "cyber",
      accentByTheme: { cyber: "cyan", matrix: "neon", gone: "x" },
      background: "rain",
      messages: "sideways",
      user: { name: "  Ada   Lovelace ", avatar: "glyph", glyph: "rocket", shape: "square", color: "mono" },
      agentAvatars: "initials",
    });
    expect(s.themeId).toBe("cyber");
    expect(s.accentByTheme).toEqual({ cyber: "cyan" });
    // The old single background is kept for the theme that was in use.
    expect(s.backgroundByTheme).toEqual({ cyber: "rain" });
    expect(s.messages).toBe("bubbles");
    expect(s.user).toEqual({
      name: "Ada Lovelace",
      avatar: "glyph",
      photo: "",
      glyph: "spark",
      shape: "square",
      color: "mono",
    });
    expect(s.agentAvatars).toBe("initials");
  });
  it("keeps only known overview groups folded, once each", () => {
    expect(
      parseSettings({ sessions: { overviewCollapsed: ["activity", "nope", "activity", "subagents"] } }).sessions
        .overviewCollapsed,
    ).toEqual(["activity", "subagents"]);
    expect(parseSettings({ sessions: { overviewCollapsed: "activity" } }).sessions.overviewCollapsed).toEqual([]);
  });
  it("repairs General and Sessions field by field", () => {
    const s = parseSettings({
      general: { enterSends: false, followUp: "shout", layout: "space" },
      sessions: { agent: "build", model: "nvidia/coder big", autoArchiveDays: 5 },
    });
    expect(s.general).toEqual({ enterSends: false, followUp: "queue", layout: "software" });
    expect(s.sessions).toEqual({
      overviewOrder: ["instructions", "memory", "connectors", "changes", "servers"],
      overviewCollapsed: [],
      agent: "build",
      model: "",
      branchPrefix: "random-",
      autoArchiveDays: 0,
      mode: "project",
      thinking: "Verbose",
      verboseTools: false,
      maxStack: 5,
      suggestNext: false,
    });
    expect(parseSettings({ sessions: { mode: "auto" } }).sessions.mode).toBe("auto");
    expect(parseSettings({ sessions: { mode: "yolo" } }).sessions.mode).toBe("project");
    // Legacy thinking values migrate cleanly to Verbose / Folded / Hidden
    expect(
      parseSettings({ sessions: { thinking: "collapsed", verboseTools: true, maxStack: 0 } }).sessions,
    ).toMatchObject({
      thinking: "Folded",
      verboseTools: true,
      maxStack: 0,
    });
    expect(parseSettings({ sessions: { thinking: "hidden", agent: "" } }).sessions).toMatchObject({
      thinking: "Hidden",
      agent: "auto",
    });
    // The old in-app 3-in-1 orchestrator setting is ignored: model routing lives in the engine now.
    expect(parseSettings({ orchestrator: { enabled: true, roles: [] } })).not.toHaveProperty("orchestrator");
    expect(parseSettings({ sessions: { model: "cerebras/qwen-3", autoArchiveDays: 30 } }).sessions).toMatchObject({
      model: "cerebras/qwen-3",
      autoArchiveDays: 30,
    });
  });

  it("keeps notification switches and repairs broken ones to on", () => {
    expect(parseSettings({ notifications: { done: false, sound: "loud" } }).notifications).toEqual({
      approval: true,
      question: true,
      done: false,
      sound: true,
      badge: true,
      bounce: true,
      volume: 100,
    });
  });

  it("defaults skills to auto-connected and preserves disabled skill ids", () => {
    expect(parseSettings({}).skills).toEqual({ autoConnect: true, disabledIds: [] });
    expect(
      parseSettings({ skills: { autoConnect: false, disabledIds: ["remotion-studio", "", "remotion-studio"] } }).skills,
    ).toEqual({ autoConnect: false, disabledIds: ["remotion-studio"] });
  });

  it("parses voice mode settings and clamps silence to 300-10000 ms", () => {
    expect(parseSettings({}).voice).toEqual({
      enabled: false,
      silenceMs: 1500,
      readBack: true,
      language: "en-US",
      realtime: false,
    });
    expect(
      parseSettings({
        voice: { enabled: true, silenceMs: 900, readBack: false, language: "fr", realtime: true },
      }).voice,
    ).toEqual({
      enabled: true,
      silenceMs: 900,
      readBack: false,
      language: "fr",
      realtime: true,
    });
    expect(parseSettings({ voice: { silenceMs: 50 } }).voice.silenceMs).toBe(300);
    expect(parseSettings({ voice: { silenceMs: 99999 } }).voice.silenceMs).toBe(10_000);
    expect(parseSettings({ voice: { language: "way-too-long" } }).voice.language).toBe("en-US");
    expect(parseSettings({ voice: { enabled: "yes" } }).voice.enabled).toBe(false);
  });

  it("limits names and never leaves them empty", () => {
    expect(cleanName("   ")).toBe("You");
    expect(cleanName("x".repeat(100))).toHaveLength(40);
  });

  it("parses proxyLogDir and routing agentRoutes safely", () => {
    expect(parseSettings({}).usage).toEqual({ proxyLogDir: "" });
    expect(parseSettings({ usage: { proxyLogDir: "relative/path" } }).usage.proxyLogDir).toBe("");
    expect(parseSettings({ usage: { proxyLogDir: `/${"a".repeat(501)}` } }).usage.proxyLogDir).toBe("");
    expect(parseSettings({ usage: { proxyLogDir: 123 } }).usage.proxyLogDir).toBe("");
    expect(parseSettings({ usage: { proxyLogDir: "  /var/log/proxy  " } }).usage.proxyLogDir).toBe("/var/log/proxy");
    expect(parseSettings({ usage: { proxyLogDir: "~/logs" } }).usage.proxyLogDir).toBe("~/logs");
    expect(parseSettings({ usage: { proxyLogDir: "C:\\logs" } }).usage.proxyLogDir).toBe("C:\\logs");

    expect(parseSettings({}).routing).toEqual({ agentRoutes: {} });
    expect(
      parseSettings({
        routing: {
          agentRoutes: {
            designer: "visual",
            bad: "bogus",
            "": "executor",
            ["x".repeat(121)]: "quick",
          },
        },
      }).routing.agentRoutes,
    ).toEqual({ designer: "visual" });
    expect(parseSettings({}).desktop.engineMode).toBe("native");
    expect(parseSettings({ desktop: { engineMode: "opencode" } }).desktop.engineMode).toBe("opencode");
    expect(parseSettings({ desktop: { engineMode: "other" } }).desktop.engineMode).toBe("native");
    expect(parseSettings({ notifications: { volume: 150 } }).notifications.volume).toBe(100);
    expect(parseSettings({ notifications: { volume: -5 } }).notifications.volume).toBe(0);
    expect(parseSettings({ appearance: { font: "mono", fontSize: 16, contrast: "strong" } }).appearance).toEqual({
      font: "mono",
      fontSize: 16,
      contrast: "strong",
      movingBackground: true,
      reduceMotion: false,
    });
    expect(parseSettings({ appearance: { fontSize: 99 } }).appearance.fontSize).toBe(18);
    expect(parseSettings({ shortcuts: { palette: "Mod+P", bad: "" } }).shortcuts).toEqual({ palette: "Mod+P" });
  });

  it("parses branch prefix and workspaces safely", () => {
    expect(parseSettings({}).sessions.branchPrefix).toBe("random-");
    expect(parseSettings({ sessions: { branchPrefix: "feat/" } }).sessions.branchPrefix).toBe("feat/");
    expect(parseSettings({ sessions: { branchPrefix: "  random-  " } }).sessions.branchPrefix).toBe("random-");
    expect(parseSettings({ sessions: { branchPrefix: "bad name!" } }).sessions.branchPrefix).toBe("random-");
    expect(parseSettings({ sessions: { branchPrefix: "-leading" } }).sessions.branchPrefix).toBe("random-");
    expect(parseSettings({ sessions: { branchPrefix: "..escape" } }).sessions.branchPrefix).toBe("random-");

    expect(parseSettings({}).workspaces).toEqual([]);
    expect(parseSettings({}).activeWorkspaceId).toBe("");
    expect(
      parseSettings({
        workspaces: [
          { id: "ws-1", label: "Main", projects: ["/repo/a", "/repo/b"] },
          { id: "", label: "No id" },
          { id: "dup", label: "Dup", projects: [] },
          { id: "dup", label: "Dup again" },
          { label: "No id either" },
        ],
      }).workspaces,
    ).toEqual([
      { id: "ws-1", label: "Main", projects: ["/repo/a", "/repo/b"] },
      { id: "dup", label: "Dup", projects: [] },
    ]);
    expect(parseSettings({ activeWorkspaceId: "ws-1" }).activeWorkspaceId).toBe("ws-1");
    expect(parseSettings({ activeWorkspaceId: 123 }).activeWorkspaceId).toBe("");

    expect(parseBranchPrefix("feat/")).toBe("feat/");
    expect(parseBranchPrefix("  random-  ")).toBe("random-");
    expect(parseBranchPrefix("bad name!")).toBe("random-");
    expect(parseBranchPrefix("-leading")).toBe("random-");
    expect(parseBranchPrefix("..escape")).toBe("random-");
    expect(parseBranchPrefix(123)).toBe("random-");
    expect(parseWorkspaces([])).toEqual([]);
    expect(
      parseWorkspaces([
        { id: "ws-1", label: "Main", projects: ["/repo/a"] },
        { id: "", label: "No id" },
        { id: "ws-1", label: "Duplicate" },
      ]),
    ).toEqual([{ id: "ws-1", label: "Main", projects: ["/repo/a"] }]);
  });
});

describe("chat backgrounds and motion", () => {
  it("keeps one background per theme and drops unknown themes and backgrounds", () => {
    const s = parseSettings({
      backgroundByTheme: { dusk: "waves", ocean: "nope", gone: "grid", paper: "plain" },
      background: "rain",
    });
    // A stored per-theme map wins over the old single choice.
    expect(s.backgroundByTheme).toEqual({ dusk: "waves", paper: "plain" });
    expect(chatBackground(s, findTheme("dusk"))).toBe("waves");
    expect(chatBackground(s, findTheme("ocean"))).toBe(findTheme("ocean").background);
  });
  it("ignores the old 'match theme' value", () => {
    expect(parseSettings({ themeId: "earth", background: "theme" }).backgroundByTheme).toEqual({});
  });
  it("defaults to moving backgrounds that follow the system's motion setting", () => {
    expect(DEFAULT_SETTINGS.appearance).toMatchObject({ reduceMotion: false, movingBackground: true });
    const s = parseSettings({ appearance: { reduceMotion: true, movingBackground: "yes" } });
    expect(s.appearance.reduceMotion).toBe(true);
    expect(s.appearance.movingBackground).toBe(true);
  });
});

describe("createSettings", () => {
  it("loads, changes and keeps settings", () => {
    createRoot((dispose) => {
      const storage = memoryStorage(JSON.stringify({ themeId: "earth" }));
      const api = createSettings(storage);
      expect(api.settings.themeId).toBe("earth");
      api.update((d) => ({ ...d, themeId: "paper", backgroundByTheme: { paper: "grid" } }));
      expect(api.settings.themeId).toBe("paper");
      expect(JSON.parse(storage.getItem(SETTINGS_KEY)!).backgroundByTheme).toEqual({ paper: "grid" });
      api.dispose();
      dispose();
    });
  });
  it("survives unreadable storage and rejects bad updates", () => {
    createRoot((dispose) => {
      const api = createSettings(memoryStorage("{not json"));
      expect(api.settings).toEqual(DEFAULT_SETTINGS);
      api.update((d) => ({ ...d, themeId: "nope" }));
      expect(api.settings.themeId).toBe(DEFAULT_SETTINGS.themeId);
      api.dispose();
      dispose();
    });
  });
  it("reset keeps the person's name", () => {
    createRoot((dispose) => {
      const api = createSettings(memoryStorage());
      api.update((d) => ({ ...d, themeId: "matrix", user: { ...d.user, name: "Sam" } }));
      api.reset();
      expect(api.settings.themeId).toBe(DEFAULT_SETTINGS.themeId);
      expect(api.settings.user.name).toBe("Sam");
      api.dispose();
      dispose();
    });
  });
});

describe("photo avatars", () => {
  const ok = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ==";
  it("keeps a small picture made by the app", () => {
    expect(parseSettings({ user: { avatar: "photo", photo: ok } }).user).toMatchObject({ avatar: "photo", photo: ok });
  });
  it("drops anything else: other schemes, script, oversized", () => {
    for (const bad of [
      "https://example.com/a.jpg",
      "javascript:alert(1)",
      "data:image/svg+xml;base64,PHN2Zz4=",
      'data:image/jpeg;base64,abc"onerror=x',
      `data:image/jpeg;base64,${"A".repeat(400_000)}`,
      42,
    ]) {
      expect(cleanPhoto(bad)).toBe("");
    }
  });
});

describe("squareCrop", () => {
  it("crops tall pictures a little above the middle, wide ones in the middle", () => {
    expect(squareCrop(784, 1176)).toEqual([0, 78, 784]);
    expect(squareCrop(1200, 800)).toEqual([200, 0, 800]);
    expect(squareCrop(500, 500)).toEqual([0, 0, 500]);
  });
});

describe("assistant picture", () => {
  it("keeps a valid picture and drops a bad one", () => {
    const ok = "data:image/jpeg;base64,/9j/4AAQ";
    expect(parseSettings({ agentAvatars: "photo", agentPhoto: ok })).toMatchObject({
      agentAvatars: "photo",
      agentPhoto: ok,
    });
    expect(parseSettings({ agentAvatars: "photo", agentPhoto: "https://x.test/a.png" }).agentPhoto).toBe("");
  });
});

describe("Wave 2 settings (S3 tray, S7 environment, S8 browser)", () => {
  it("parses valid values and falls back on bad inputs", () => {
    const parsed = parseSettings({
      desktop: { tray: false },
      browser: {
        openLinks: "default",
        downloadDir: "~/Downloads",
        sitePolicy: "listed",
        allowedSites: ["localhost", "example.com"],
        blockedSites: ["bad.test"],
      },
      environment: {
        variables: { NODE_ENV: "development", "BAD KEY": "ignored" },
      },
    });
    expect(parsed.desktop.tray).toBe(false);
    expect(parsed.browser.openLinks).toBe("default");
    expect(parsed.browser.downloadDir).toBe("~/Downloads");
    expect(parsed.browser.sitePolicy).toBe("listed");
    expect(parsed.browser.allowedSites).toEqual(["localhost", "example.com"]);
    expect(parsed.browser.blockedSites).toEqual(["bad.test"]);
    expect(parsed.environment.variables).toEqual({ NODE_ENV: "development" });
    expect(parseSettings({ desktop: { updateMode: "notify" } }).desktop.updateMode).toBe("notify");
    expect(parseSettings({ desktop: { checkUpdates: false } }).desktop.updateMode).toBe("off");
  });
});

describe("parseSchedules", () => {
  it("gives nothing for missing or bad input", () => {
    for (const raw of [undefined, null, 42, "x", {}, { schedules: "nope" }]) {
      expect(parseSchedules(raw)).toEqual([]);
    }
    expect(parseSettings({}).schedules).toEqual([]);
  });

  it("keeps valid schedules and repairs field by field", () => {
    const s = parseSchedules([
      {
        id: "nightly-check",
        machineId: "forge",
        name: "  Nightly check  ",
        directory: "/Users/me/project",
        prompt: "Check stale deps.",
        cron: "0 9 * * *",
        enabled: true,
        agent: "build",
        model: { id: "nvidia-coder", providerID: "gateway", variant: "high" },
        lastRun: 1000,
        nextRun: 2000,
      },
      {
        id: "weekly",
        name: "Weekly",
        directory: "~/repo",
        prompt: "Run the suite.",
        enabled: false,
      },
      { id: "", name: "blank id", directory: "/a", prompt: "p" }, // dropped: blank id
      { id: "dup", name: "A", directory: "/a", prompt: "p" },
      { id: "dup", name: "B", directory: "/a", prompt: "p" }, // dropped: duplicate id
      { id: "rel", name: "rel", directory: "relative/path", prompt: "p" }, // dropped: not rooted
      { id: "noprompt", name: "x", directory: "/a", prompt: "" }, // dropped: blank prompt
    ]);
    expect(s).toHaveLength(3);
    expect(s[0]).toMatchObject({
      id: "nightly-check",
      machineId: "forge",
      name: "Nightly check",
      directory: "/Users/me/project",
      cron: "0 9 * * *",
      enabled: true,
      agent: "build",
      model: { id: "nvidia-coder", providerID: "gateway", variant: "high" },
      lastRun: 1000,
      nextRun: 2000,
    });
    expect(s[1]).toMatchObject({
      id: "weekly",
      machineId: "local",
      name: "Weekly",
      directory: "~/repo",
      cron: "0 9 * * *",
      enabled: false,
    });
    expect(s[1].agent).toBeUndefined();
    expect(s[1].model).toBeUndefined();
    expect(s[2].id).toBe("dup");
  });

  it("repairs broken fields instead of dropping the whole schedule", () => {
    const s = parseSchedules([
      {
        id: "ok",
        machineId: 42,
        name: 7,
        directory: "not a path",
        prompt: 3,
        cron: "",
        enabled: "yes",
        model: { id: 5, providerID: "" },
      },
    ]);
    expect(s).toHaveLength(0); // directory and prompt are blank -> dropped
  });

  it("keeps a schedule when only optional fields are bad", () => {
    const s = parseSchedules([
      { id: "a", name: "A", directory: "/x", prompt: "p", machineId: 42, enabled: "yes", cron: 42 },
    ]);
    expect(s).toHaveLength(1);
    expect(s[0].machineId).toBe("local");
    expect(s[0].enabled).toBe(true);
    expect(s[0].cron).toBe("0 9 * * *");
  });

  it("trims long values to the limits", () => {
    const s = parseSchedules([
      {
        id: "a".repeat(150),
        name: "n".repeat(200),
        directory: "/".repeat(600),
        prompt: "p".repeat(6000),
        cron: "c".repeat(120),
      },
    ]);
    expect(s).toHaveLength(1);
    expect(s[0].id.length).toBeLessThanOrEqual(100);
    expect(s[0].name.length).toBeLessThanOrEqual(120);
    expect(s[0].directory.length).toBeLessThanOrEqual(500);
    expect(s[0].prompt.length).toBeLessThanOrEqual(5000);
    expect(s[0].cron.length).toBeLessThanOrEqual(80);
  });
});

describe("parseSettings keeps schedules", () => {
  it("round-trips schedules through parseSettings", () => {
    const parsed = parseSettings({
      schedules: [{ id: "s1", name: "One", directory: "/a", prompt: "do it", cron: "0 0 * * *", enabled: true }],
    });
    expect(parsed.schedules).toHaveLength(1);
    expect(parsed.schedules[0].id).toBe("s1");
    expect(parsed.schedules[0].machineId).toBe("local");
  });
});

describe("sidebar links", () => {
  it("keeps known links once, in the person's order, and falls back to the defaults", () => {
    expect(cleanNavItems(["agents", "agents", "plugins", "nope", 3])).toEqual(["agents", "plugins"]);
    expect(cleanNavItems(undefined)).toEqual([...DEFAULT_NAV_ITEMS]);
    expect(cleanNavItems([])).toEqual([]);
    expect(cleanNavItems(["search", "projects", "schedules", "plugins", "agents"])).toEqual([...DEFAULT_NAV_ITEMS]);
    expect(parseSettings({ sidebar: { navItems: ["inbox"] } }).sidebar.navItems).toEqual(["inbox"]);
  });
});

describe("overview order", () => {
  it("keeps saved rows first, adds missing ones, moves within bounds", async () => {
    const { cleanOverviewOrder, moveInOrder } = await import("./settings");
    expect(cleanOverviewOrder(["changes", "nope", "changes"])).toEqual([
      "changes",
      "instructions",
      "memory",
      "connectors",
      "servers",
    ]);
    expect(moveInOrder(["a", "b", "c"], "b", -1)).toEqual(["b", "a", "c"]);
    expect(moveInOrder(["a", "b"], "a", -1)).toEqual(["a", "b"]);
  });
});

describe("theme following the system", () => {
  it("uses the light or dark theme only when following", async () => {
    const { activeThemeId } = await import("./settings");
    const s = { themeId: "cyber", themeFollowSystem: false, lightThemeId: "paper", darkThemeId: "dusk" };
    expect(activeThemeId(s, true)).toBe("cyber");
    expect(activeThemeId({ ...s, themeFollowSystem: true }, true)).toBe("dusk");
    expect(activeThemeId({ ...s, themeFollowSystem: true }, false)).toBe("paper");
  });
});
