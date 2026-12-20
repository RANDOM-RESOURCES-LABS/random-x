import { describe, expect, it } from "vitest";
import { BACKGROUNDS } from "./backgrounds";
import { contrast, parseHex } from "./contrast";
import { DEFAULT_THEME_ID, MOTION_FEELS, THEMES, findAccent, findTheme, themeVars } from "./themes";

// Every theme and every accent must stay readable: WCAG AA (4.5:1) for text, 3:1 for controls.
describe.each(THEMES.map((t) => [t.id, t] as const))("theme %s", (_id, t) => {
  const p = t.palette;
  const text: [string, string, string][] = [
    ["text on page", p.text, p.surface],
    ["text on panels", p.text, p.raised],
    ["text in wells", p.text, p.sunken],
    ["muted text on page", p.muted, p.surface],
    ["muted text on panels", p.muted, p.raised],
    ["sidebar text", p.sidebarText, p.sidebar],
    ["sidebar muted text", p.sidebarMuted, p.sidebar],
  ];
  it.each(text)("%s reaches 4.5:1", (_name, fg, bg) => {
    expect(contrast(fg, bg)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(t.accents.map((a) => [a.name, a] as const))("accent %s is readable and visible", (_n, a) => {
    expect(contrast(a.on, a.color)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(a.color, p.surface)).toBeGreaterThanOrEqual(3);
    expect(contrast(a.color, p.sidebar)).toBeGreaterThanOrEqual(3);
  });

  it("uses real colours and a known background", () => {
    for (const v of Object.values(p)) expect(() => parseHex(v.slice(0, 7))).not.toThrow();
    expect(BACKGROUNDS.some((b) => b.id === t.background)).toBe(true);
    expect(new Set(t.accents.map((a) => a.id)).size).toBe(t.accents.length);
  });

  it("sets its motion feel", () => {
    const v = themeVars(t, t.accents[0]);
    const feel = MOTION_FEELS[t.motion];
    expect(v["--motion-enter-duration"]).toBe(`${feel.duration}ms`);
    expect(v["--motion-enter-distance"]).toBe(`${feel.distance}px`);
    expect(feel.duration).toBeLessThanOrEqual(450);
  });

  it("gives links a readable colour", () => {
    for (const a of t.accents) {
      expect(contrast(themeVars(t, a)["--color-accent-text"], p.surface)).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe("theme lookup", () => {
  it("has unique ids and includes the requested looks", () => {
    const ids = THEMES.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(expect.arrayContaining(["cyber", "matrix", "earth", "paper"]));
  });
  it("falls back to the default theme and its first accent", () => {
    expect(findTheme("gone").id).toBe(DEFAULT_THEME_ID);
    const t = findTheme("cyber");
    expect(findAccent(t, "nope").id).toBe(t.accents[0].id);
  });
  it("keeps Matrix and Pen and paper free of colour", () => {
    for (const id of ["matrix", "paper"]) {
      const t = findTheme(id);
      for (const hex of [...Object.values(t.palette).map((v) => v.slice(0, 7)), ...t.accents.map((a) => a.on)]) {
        if (id === "paper" && hex === t.palette.pattern.slice(0, 7)) continue; // the blue ruling of the paper
        const [r, g, b] = parseHex(hex);
        expect(Math.max(r, g, b) - Math.min(r, g, b), `${id} ${hex}`).toBeLessThanOrEqual(12);
      }
    }
  });
});
