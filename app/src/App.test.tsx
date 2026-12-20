import { cleanup, fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import App from "./App";
import { initials } from "./ui/Avatar";

const g = globalThis as { isTauri?: boolean };

describe("App", () => {
  beforeEach(() => {
    localStorage.clear();
    // jsdom has no scrolling; each screen asks to open at its top.
    Element.prototype.scrollTo ??= () => undefined;
    g.isTauri = true;
    mockIPC((cmd) => (cmd === "app_info" ? { name: "random", version: "9.9.9", os: "macOS" } : undefined));
  });
  afterEach(() => {
    cleanup();
    clearMocks();
    delete g.isTauri;
  });

  it("shows the version the desktop shell reports", async () => {
    render(() => <App />);
    expect(screen.getByRole("heading", { name: "random" })).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("app-info").textContent).toBe("Version 9.9.9 on macOS"));
  });

  it("switches the whole window to a picked theme and keeps it", async () => {
    render(() => <App />);
    fireEvent.click(screen.getByRole("button", { name: /settings, machines/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Settings" }));
    fireEvent.click(
      within(screen.getByRole("navigation", { name: "Settings" })).getByRole("button", { name: "Appearance" }),
    );
    fireEvent.click(screen.getByRole("radio", { name: /Cyber/ }));
    const root = document.documentElement;
    expect(root.dataset.look).toBe("cyber");
    expect(root.style.getPropertyValue("--color-accent")).toBe("#39ff88");
    const scene = () => document.querySelector(".main-wrap > .chat-backdrop")!.getAttribute("data-scene");
    // Each theme brings its own moving background and motion feel.
    expect(scene()).toBe("stream");
    expect(root.style.getPropertyValue("--motion-enter-duration")).toBe("140ms");
    fireEvent.click(screen.getByRole("radio", { name: "Cyan" }));
    expect(root.style.getPropertyValue("--color-accent")).toBe("#2ef2ff");
    fireEvent.click(screen.getByRole("radio", { name: "Scan lines" }));
    expect(scene()).toBe("scanlines");
    expect(JSON.parse(localStorage.getItem("random-x.settings")!)).toMatchObject({
      themeId: "cyber",
      accentByTheme: { cyber: "cyan" },
      backgroundByTheme: { cyber: "scanlines" },
    });
    // Another theme keeps its own background; coming back finds the choice made for Cyber.
    fireEvent.click(screen.getByRole("radio", { name: /Dusk/ }));
    expect(scene()).toBe("starfield");
    fireEvent.click(screen.getByRole("radio", { name: /Cyber/ }));
    expect(scene()).toBe("scanlines");
    fireEvent.click(screen.getByRole("radio", { name: "Theme's own" }));
    expect(scene()).toBe("stream");
    expect(JSON.parse(localStorage.getItem("random-x.settings")!).backgroundByTheme).toEqual({});
  });

  it("moves the chat background until motion is reduced or moving backgrounds are off", () => {
    render(() => <App />);
    const root = document.documentElement;
    const state = () => document.querySelector(".main-wrap > .chat-backdrop")!.getAttribute("data-state");
    expect(state()).toBe("moving");
    expect(root.dataset.motion).toBe("full");
    fireEvent.click(screen.getByRole("button", { name: /settings, machines/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Settings" }));
    fireEvent.click(
      within(screen.getByRole("navigation", { name: "Settings" })).getByRole("button", { name: "Appearance" }),
    );
    fireEvent.click(screen.getByRole("switch", { name: "Reduce motion" }));
    expect(root.dataset.motion).toBe("reduced");
    expect(state()).toBe("still");
    expect(root.dataset.backdrop).toBe("still");
    fireEvent.click(screen.getByRole("switch", { name: "Reduce motion" }));
    expect(state()).toBe("moving");
    fireEvent.click(screen.getByRole("switch", { name: "Moving background" }));
    expect(state()).toBe("still");
    expect(root.dataset.motion).toBe("full");
    expect(JSON.parse(localStorage.getItem("random-x.settings")!).appearance).toMatchObject({
      reduceMotion: false,
      movingBackground: false,
    });
  });

  it("has a short sidebar: New session, Automations, Plugins, Agents, Search; Inbox only while something waits", () => {
    render(() => <App />);
    const nav = screen.getByRole("navigation", { name: "Main" });
    for (const name of ["New session", "Automations", "Plugins", "Agents", "Search"])
      expect(screen.getAllByRole("button", { name }).some((b) => nav.contains(b))).toBe(true);
    expect(screen.queryByRole("button", { name: "Inbox" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Sidebar options/ }));
    expect(screen.getByRole("menuitem", { name: "All sessions" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Projects" })).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    // The links are the person's choice: hiding Agents moves it under More.
    const saved = JSON.parse(localStorage.getItem("random-x.settings")!);
    expect(saved.sidebar.navItems).toEqual(["search", "projects", "artifacts", "schedules", "plugins", "agents"]);
    expect(screen.getByText("No sessions yet. Start one with New session.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close sidebar" }));
    expect(nav.hasAttribute("data-collapsed")).toBe(true);
    expect(JSON.parse(localStorage.getItem("random-x.settings")!).sidebar.collapsed).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Open sidebar" }));
    expect(nav.hasAttribute("data-collapsed")).toBe(false);
  });

  it("keeps the sidebar's grouping and sorting", () => {
    render(() => <App />);
    fireEvent.click(screen.getByRole("button", { name: /Sidebar options/ }));
    expect(screen.getByRole("menuitemradio", { name: "Project" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Date" }));
    fireEvent.click(screen.getByRole("button", { name: /Sidebar options/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Name" }));
    expect(JSON.parse(localStorage.getItem("random-x.settings")!).sidebar).toMatchObject({
      groupBy: "date",
      sortBy: "name",
    });
  });

  it("opens Search like Claude's: box, type tabs, Recents and Actions, keys at the bottom", () => {
    render(() => <App />);
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    const dialog = within(screen.getByRole("dialog", { name: "Search" }));
    for (const t of ["All", "Sessions", "Projects", "Automations", "Settings"])
      expect(dialog.getByRole("tab", { name: t })).toBeTruthy();
    expect(dialog.getByText("Actions")).toBeTruthy();
    expect(dialog.getByRole("option", { name: /New session/ })).toBeTruthy();
    const box = dialog.getByRole("combobox", { name: "Search" });
    fireEvent.keyDown(box, { key: "ArrowRight" });
    expect(dialog.getByRole("tab", { name: "Sessions" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.input(box, { target: { value: "interface layout" } });
    fireEvent.click(dialog.getByRole("tab", { name: "Settings" }));
    expect(dialog.getByRole("option", { name: /Interface layout/ })).toBeTruthy();
    fireEvent.keyDown(box, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();
  });

  it("opens Settings sections and About with What's new from the release notes", async () => {
    render(() => <App />);
    fireEvent.click(screen.getByRole("button", { name: /settings, machines/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: /What's new/ }));
    expect(screen.getByRole("heading", { name: "About" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "random 0.1.0" })).toBeTruthy();
    fireEvent.click(
      within(screen.getByRole("navigation", { name: "Settings" })).getByRole("button", { name: "Sessions" }),
    );
    fireEvent.change(screen.getByRole("combobox", { name: "Group by" }), { target: { value: "status" } });
    expect(JSON.parse(localStorage.getItem("random-x.settings")!).sidebar.groupBy).toBe("status");
  });

  it("opens Settings at General, where the send key and follow-up are chosen and kept", () => {
    render(() => <App />);
    fireEvent.click(screen.getByRole("button", { name: /settings, machines/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Settings" }));
    expect(screen.getByRole("heading", { name: "General" })).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: /\+Enter sends, Enter adds a line/ }));
    fireEvent.click(screen.getByRole("radio", { name: /^Queue/ }));
    fireEvent.click(screen.getByRole("radio", { name: "Knowledge work" }));
    expect(JSON.parse(localStorage.getItem("random-x.settings")!).general).toEqual({
      enterSends: false,
      followUp: "queue",
      layout: "knowledge",
    });
  });

  it("shows the web build's own version outside the desktop shell", async () => {
    delete g.isTauri;
    render(() => <App />);
    await waitFor(() => expect(screen.getByTestId("app-info").textContent).toMatch(/^Version \d+\.\d+\.\d+ on Web$/));
  });
});

describe("initials", () => {
  it("takes first and last word, or two letters of one word", () => {
    expect(initials("Ada Lovelace")).toBe("AL");
    expect(initials("design-critic")).toBe("DC");
    expect(initials("plan")).toBe("PL");
    expect(initials("  ")).toBe("?");
  });
});
