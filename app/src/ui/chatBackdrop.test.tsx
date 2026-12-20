import { cleanup, render } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, describe, expect, it } from "vitest";
import { BACKGROUNDS, backdropState, findBackground, isBackgroundId, type BackgroundId } from "../theme/backgrounds";
import { THEMES } from "../theme/themes";
import { ChatBackdrop } from "./ChatBackdrop";
import { ENTER_WINDOW_MS, arrivedJustNow } from "./motion";

afterEach(cleanup);

describe("backgrounds", () => {
  it("has unique ids, plain names and only known layers", () => {
    expect(new Set(BACKGROUNDS.map((b) => b.id)).size).toBe(BACKGROUNDS.length);
    for (const b of BACKGROUNDS) {
      expect(b.name.length).toBeGreaterThan(0);
      expect(b.blurb.endsWith(".")).toBe(true);
      for (const l of b.layers) expect(["glow", "far", "near"]).toContain(l);
      expect(new Set(b.layers).size).toBe(b.layers.length);
    }
    expect(isBackgroundId("starfield")).toBe(true);
    expect(isBackgroundId("theme")).toBe(false);
    expect(findBackground("gone" as BackgroundId).id).toBe("plain");
  });
  it("gives every theme a background of its own", () => {
    const own = THEMES.map((t) => t.background);
    for (const id of own) expect(isBackgroundId(id)).toBe(true);
    // No two themes share one.
    expect(new Set(own).size).toBe(THEMES.length);
  });
  it("is still when moving is off or motion is reduced, and paused while hidden", () => {
    expect(backdropState({ moving: true, reduced: false, hidden: false })).toBe("moving");
    expect(backdropState({ moving: true, reduced: false, hidden: true })).toBe("paused");
    expect(backdropState({ moving: true, reduced: true, hidden: false })).toBe("still");
    expect(backdropState({ moving: false, reduced: false, hidden: true })).toBe("still");
  });
});

describe("ChatBackdrop", () => {
  it("draws the layers of the scene and swaps them when the background changes", () => {
    const [bg, setBg] = createSignal<BackgroundId>("starfield");
    const { container } = render(() => <ChatBackdrop background={bg()} state="moving" accent="#fff" />);
    const el = () => container.querySelector(".chat-backdrop")!;
    expect(el().getAttribute("data-scene")).toBe("starfield");
    expect(el().getAttribute("aria-hidden")).toBe("true");
    expect([...el().querySelectorAll(".bd-layer")].map((l) => l.className)).toEqual([
      "bd-layer bd-glow",
      "bd-layer bd-far",
      "bd-layer bd-near",
    ]);
    setBg("plain");
    expect(el().getAttribute("data-scene")).toBe("plain");
    expect(el().querySelectorAll(".bd-layer").length).toBe(0);
  });
  it("uses a canvas only for Code rain, and none while still", () => {
    const [state, setState] = createSignal<"moving" | "paused" | "still">("moving");
    const { container } = render(() => <ChatBackdrop background="rain" state={state()} accent="#fff" />);
    expect(container.querySelector(".bd-canvas")).not.toBeNull();
    setState("paused");
    expect(container.querySelector(".bd-canvas")).not.toBeNull();
    expect(container.querySelector(".chat-backdrop")!.getAttribute("data-state")).toBe("paused");
    setState("still");
    expect(container.querySelector(".bd-canvas")).toBeNull();
    cleanup();
    const other = render(() => <ChatBackdrop background="waves" state="moving" accent="#fff" />);
    expect(other.container.querySelector(".bd-canvas")).toBeNull();
  });
});

describe("arrivedJustNow", () => {
  const now = 1_800_000_000_000;
  it("slides in only messages that just arrived", () => {
    expect(arrivedJustNow(now - 500, now)).toBe(true);
    expect(arrivedJustNow(now - ENTER_WINDOW_MS - 1, now)).toBe(false);
    expect(arrivedJustNow((now - 1000) / 1000, now)).toBe(true); // seconds
    expect(arrivedJustNow(undefined, now)).toBe(false);
    expect(arrivedJustNow(Number.NaN, now)).toBe(false);
    expect(arrivedJustNow(now + 60_000, now)).toBe(false); // a clock far ahead
  });
});
