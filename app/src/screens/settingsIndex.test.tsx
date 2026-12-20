import { cleanup, render, waitFor } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Engine } from "../engine/store";
import type { Nav, SettingsSection } from "../nav";
import { createSettings } from "../settings/settings";
import { Settings } from "./Settings";
import { searchSettings, SETTINGS_INDEX } from "./settingsIndex";

function stubEngine(): Engine {
  const client = {
    agent: { list: async () => ({ data: [] }) },
    model: { list: async () => ({ data: [] }) },
    provider: { list: async () => ({ data: [] }) },
    config: {
      get: async () => [],
      paths: async () => ({ data: { config: "/tmp/opencode.json" } }),
    },
    file: { list: async () => ({ data: [] }), read: async () => new Uint8Array() },
    mcp: { list: async () => ({ data: [] }) },
    plugin: { list: async () => ({ data: [] }) },
    skill: { list: async () => ({ data: [] }) },
    permission: { saved: { list: async () => [] } },
    integration: { list: async () => ({ data: [] }) },
    experimental: {
      session: { stats: async () => null },
      usage: { limits: async () => null },
    },
  };
  const conn = {
    machine: { id: "local", name: "This computer", kind: "local", url: "http://127.0.0.1:4096" },
    state: () => ({ kind: "online", version: "2.5.1", versionWarning: false }),
    client: () => client,
  };
  return {
    state: { inbox: {}, sessions: {}, status: {} },
    machines: () => [conn.machine],
    connections: () => [conn],
    client: () => client,
    homeDir: async () => "/Users/test",
    listFolders: async () => [],
    listArchived: async () => [],
    sync: {
      providersRev: () => 0,
      extensionsRev: () => 0,
      bump: vi.fn(),
    },
    sessions: () => [],
    statusFor: () => ({ type: "idle" }),
  } as unknown as Engine;
}

function stubNav(): Nav {
  return {
    go: vi.fn(),
    openSettings: vi.fn(),
    openSession: vi.fn(),
    newSession: vi.fn(),
    project: () => null,
    setProject: vi.fn(),
    filter: () => ({}),
    setFilter: vi.fn(),
    draft: () => "",
    setDraft: vi.fn(),
    split: () => null,
    openSplit: vi.fn(),
    closeSplit: vi.fn(),
    stack: () => null,
    openStack: vi.fn(),
    addToStack: vi.fn(),
    removeFromStack: vi.fn(),
    swapStack: vi.fn(),
    closeStack: vi.fn(),
  } as unknown as Nav;
}

describe("SETTINGS_INDEX", () => {
  afterEach(() => cleanup());

  it("finds settings by single and multiple words", () => {
    expect(searchSettings("awake").map((e) => e.id)).toContain("keep-awake");
    expect(searchSettings("proxy jsonl").map((e) => e.id)).toContain("proxy-usage-log");
    expect(searchSettings("")).toEqual([]);
  });

  it("every index entry renders a matching #setting-<id> row in its section", async () => {
    const bySection = new Map<SettingsSection, string[]>();
    for (const entry of SETTINGS_INDEX) {
      const list = bySection.get(entry.section) ?? [];
      list.push(entry.id);
      bySection.set(entry.section, list);
    }

    const api = createSettings(undefined);
    const engine = stubEngine();
    const nav = stubNav();

    for (const [section, ids] of bySection.entries()) {
      cleanup();
      render(() => (
        <Settings
          api={api}
          engine={engine}
          nav={nav}
          info={{ name: "random", version: "0.2.0", os: "macOS" }}
          section={section}
          themeId="dusk"
          backdrop="still"
          pluginsTab="plugins"
          onPluginsTab={() => undefined}
        />
      ));
      await waitFor(() => {
        for (const id of ids) {
          expect(document.getElementById(`setting-${id}`), `missing #setting-${id} in ${section}`).toBeTruthy();
        }
      });
    }
    api.dispose();
  }, 30_000); // renders every settings page in turn (Plugins, Engine and Sessions are large)
});
