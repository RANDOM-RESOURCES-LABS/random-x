// The looks people can pick. Each theme is a full palette (chat, sidebar, text, lines) plus accents that all pass
// contrast against it (checked by themes.test.ts). Components never use these colours directly: they read the CSS
// roles that themeVars() produces.

import type { BackgroundId } from "./backgrounds";
import { readableOn } from "./contrast";

export interface Accent {
  id: string;
  name: string;
  /** Buttons, your messages, selection. */
  color: string;
  /** Text on top of `color`. */
  on: string;
}

export interface Palette {
  surface: string;
  raised: string;
  sunken: string;
  sidebar: string;
  sidebarText: string;
  sidebarMuted: string;
  text: string;
  muted: string;
  border: string;
  /** Lines and dots of the chat background patterns (may be translucent: #rrggbbaa). */
  pattern: string;
}

export interface Theme {
  id: string;
  name: string;
  blurb: string;
  scheme: "light" | "dark";
  palette: Palette;
  accents: Accent[];
  /** The theme's own chat background (people can pick another per theme). */
  background: BackgroundId;
  /** How things move in this theme: how far and how fast messages, panels and screens come in. */
  motion: MotionFeel;
  font: "sans" | "mono" | "serif";
}

export type MotionFeel = "smooth" | "snappy" | "gentle" | "floaty";

/** Entry motion per feel: distance moved (px), starting scale, duration (ms) and easing curve. */
export const MOTION_FEELS: Record<MotionFeel, { distance: number; scale: number; duration: number; ease: string }> = {
  smooth: { distance: 8, scale: 0.985, duration: 240, ease: "cubic-bezier(0.22, 1, 0.36, 1)" },
  snappy: { distance: 4, scale: 1, duration: 140, ease: "cubic-bezier(0.2, 0.9, 0.1, 1)" },
  gentle: { distance: 5, scale: 0.995, duration: 340, ease: "cubic-bezier(0.33, 0, 0.2, 1)" },
  floaty: { distance: 12, scale: 0.97, duration: 420, ease: "cubic-bezier(0.34, 1.3, 0.64, 1)" },
};

const INK = "#0b0b0f";
const WHITE = "#ffffff";

export const THEMES: readonly Theme[] = [
  {
    id: "dusk",
    name: "Dusk",
    blurb: "Calm dark blue-grey. The default.",
    scheme: "dark",
    font: "sans",
    background: "starfield",
    motion: "smooth",
    palette: {
      surface: "#15161c",
      raised: "#1e2029",
      sunken: "#101116",
      sidebar: "#0e0f14",
      sidebarText: "#e6e7ee",
      sidebarMuted: "#9a9db0",
      text: "#e8e9f0",
      muted: "#a3a6b8",
      border: "#2c2f3b",
      pattern: "#ffffff14",
    },
    accents: [
      { id: "indigo", name: "Indigo", color: "#8b8ff5", on: INK },
      { id: "violet", name: "Violet", color: "#b48cf2", on: INK },
      { id: "teal", name: "Teal", color: "#4fd1c5", on: INK },
      { id: "amber", name: "Amber", color: "#f5b84a", on: INK },
      { id: "rose", name: "Rose", color: "#f27a9b", on: INK },
    ],
  },
  {
    id: "daylight",
    name: "Daylight",
    blurb: "Bright and clean for sunny rooms.",
    scheme: "light",
    font: "sans",
    background: "aurora",
    motion: "smooth",
    palette: {
      surface: "#f7f7fa",
      raised: "#ffffff",
      sunken: "#eceef3",
      sidebar: "#eceef3",
      sidebarText: "#1d1f27",
      sidebarMuted: "#565a69",
      text: "#1b1d24",
      muted: "#555968",
      border: "#dcdee6",
      pattern: "#1b1d2414",
    },
    accents: [
      { id: "indigo", name: "Indigo", color: "#4f52c4", on: WHITE },
      { id: "violet", name: "Violet", color: "#7a3fc4", on: WHITE },
      { id: "teal", name: "Teal", color: "#0b7a70", on: WHITE },
      { id: "amber", name: "Amber", color: "#935700", on: WHITE },
      { id: "rose", name: "Rose", color: "#b8285a", on: WHITE },
    ],
  },
  {
    id: "cyber",
    name: "Cyber",
    blurb: "Neon green on black, terminal type.",
    scheme: "dark",
    font: "mono",
    background: "stream",
    motion: "snappy",
    palette: {
      surface: "#07090a",
      raised: "#0e1512",
      sunken: "#030504",
      sidebar: "#020403",
      sidebarText: "#c8ffd9",
      sidebarMuted: "#5fae7d",
      text: "#d6ffe3",
      muted: "#7fbf96",
      border: "#173826",
      pattern: "#39ff8822",
    },
    accents: [
      { id: "neon", name: "Neon green", color: "#39ff88", on: "#021a0b" },
      { id: "lime", name: "Acid lime", color: "#b6ff3b", on: "#121a02" },
      { id: "cyan", name: "Cyan", color: "#2ef2ff", on: "#011a1c" },
      { id: "magenta", name: "Magenta", color: "#ff4df2", on: "#14001a" },
    ],
  },
  {
    id: "matrix",
    name: "Matrix",
    blurb: "Black, white and greys only.",
    scheme: "dark",
    font: "mono",
    background: "rain",
    motion: "snappy",
    palette: {
      surface: "#0b0b0b",
      raised: "#171717",
      sunken: "#050505",
      sidebar: "#000000",
      sidebarText: "#f2f2f2",
      sidebarMuted: "#9e9e9e",
      text: "#ededed",
      muted: "#a6a6a6",
      border: "#2b2b2b",
      pattern: "#ffffff12",
    },
    accents: [
      { id: "white", name: "White", color: "#f5f5f5", on: "#000000" },
      { id: "silver", name: "Silver", color: "#bdbdbd", on: "#000000" },
      { id: "graphite", name: "Graphite", color: "#808080", on: "#000000" },
    ],
  },
  {
    id: "earth",
    name: "Earth",
    blurb: "Forest green with sunlit yellow.",
    scheme: "dark",
    font: "sans",
    background: "fireflies",
    motion: "gentle",
    palette: {
      surface: "#13201a",
      raised: "#1c2c23",
      sunken: "#0e1813",
      sidebar: "#0d1712",
      sidebarText: "#f1ead0",
      sidebarMuted: "#b7b08a",
      text: "#f0ecd8",
      muted: "#bdb895",
      border: "#2c3f33",
      pattern: "#e8c54714",
    },
    accents: [
      { id: "sun", name: "Sun yellow", color: "#e8c547", on: "#1d1a05" },
      { id: "moss", name: "Moss", color: "#9bc46b", on: "#0f1a06" },
      { id: "clay", name: "Clay", color: "#d98c4a", on: "#1f0f02" },
      { id: "sky", name: "Sky", color: "#8cc3d9", on: "#06161d" },
    ],
  },
  {
    id: "paper",
    name: "Pen and paper",
    blurb: "Black ink on white paper, ruled lines.",
    scheme: "light",
    font: "serif",
    background: "ruled",
    motion: "gentle",
    palette: {
      surface: "#fbfaf6",
      raised: "#ffffff",
      sunken: "#f1efe7",
      sidebar: "#f3f1ea",
      sidebarText: "#111111",
      sidebarMuted: "#555555",
      text: "#111111",
      muted: "#555555",
      border: "#d8d6cf",
      pattern: "#2a4fa82a",
    },
    accents: [
      { id: "ink", name: "Black ink", color: "#111111", on: "#fbfaf6" },
      { id: "blue", name: "Blue ink", color: "#1f3fa8", on: WHITE },
      { id: "red", name: "Red pen", color: "#b3261e", on: WHITE },
      { id: "pencil", name: "Pencil", color: "#5e5e5e", on: WHITE },
    ],
  },
  {
    id: "ocean",
    name: "Ocean",
    blurb: "Deep sea blue with bright water.",
    scheme: "dark",
    font: "sans",
    background: "waves",
    motion: "floaty",
    palette: {
      surface: "#0b1a24",
      raised: "#122532",
      sunken: "#07131b",
      sidebar: "#06111a",
      sidebarText: "#e3f2fa",
      sidebarMuted: "#8fb1c4",
      text: "#e6f3fa",
      muted: "#9bbbcc",
      border: "#1f3a4b",
      pattern: "#4cc9f01a",
    },
    accents: [
      { id: "aqua", name: "Aqua", color: "#4cc9f0", on: "#03161d" },
      { id: "coral", name: "Coral", color: "#ff8a6b", on: "#1f0a04" },
      { id: "foam", name: "Sea foam", color: "#7ee0b5", on: "#03180f" },
    ],
  },
  {
    id: "ember",
    name: "Ember",
    blurb: "Warm charcoal with fire colours.",
    scheme: "dark",
    font: "sans",
    background: "embers",
    motion: "smooth",
    palette: {
      surface: "#1a1311",
      raised: "#251b18",
      sunken: "#130d0c",
      sidebar: "#110b0a",
      sidebarText: "#f6e6df",
      sidebarMuted: "#bf9d90",
      text: "#f7e9e2",
      muted: "#c4a395",
      border: "#3a2a25",
      pattern: "#ff8f3d18",
    },
    accents: [
      { id: "flame", name: "Flame", color: "#ff8f3d", on: "#1f0c00" },
      { id: "red", name: "Hot red", color: "#ff6161", on: "#1f0303" },
      { id: "gold", name: "Gold", color: "#f2c14e", on: "#1c1402" },
    ],
  },
];

export const DEFAULT_THEME_ID = "dusk";

export function findTheme(id: string): Theme {
  return THEMES.find((t) => t.id === id) ?? THEMES.find((t) => t.id === DEFAULT_THEME_ID)!;
}

export function findAccent(theme: Theme, id: string | undefined): Accent {
  return theme.accents.find((a) => a.id === id) ?? theme.accents[0];
}

const FONTS: Record<Theme["font"], string> = {
  sans: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
  mono: 'ui-monospace, "JetBrains Mono", "SFMono-Regular", Menlo, Consolas, monospace',
  serif: '"Iowan Old Style", Charter, "Palatino Linotype", Georgia, serif',
};

const mix = (a: string, pct: number, b: string) => `color-mix(in oklch, ${a} ${pct}%, ${b})`;

/** CSS custom properties for one theme + accent. Set on <html> for the app, on a card for a preview. */
export function themeVars(theme: Theme, accent: Accent): Record<string, string> {
  const p = theme.palette;
  // Links and accent-coloured words must stay readable on the page, so fall back to the text colour if needed.
  const accentText = readableOn(p.surface, [accent.color, p.text]);
  const feel = MOTION_FEELS[theme.motion];
  return {
    "color-scheme": theme.scheme,
    "--font-body": FONTS[theme.font],
    "--font-display": FONTS[theme.font],
    "--color-surface": p.surface,
    "--color-surface-raised": p.raised,
    "--color-surface-sunken": p.sunken,
    "--color-surface-inverse": p.text,
    "--color-text": p.text,
    "--color-text-muted": p.muted,
    "--color-text-subtle": mix(p.muted, 70, p.surface),
    "--color-text-inverse": p.surface,
    "--color-border": p.border,
    "--color-border-strong": mix(p.border, 70, p.muted),
    "--color-border-control": mix(p.muted, 80, p.surface),
    "--color-accent": accent.color,
    "--color-on-accent": accent.on,
    "--color-accent-hover": mix(accent.color, 85, p.text),
    "--color-accent-soft": mix(accent.color, 16, p.surface),
    "--color-accent-text": accentText,
    "--color-focus": accent.color,
    "--color-selection": mix(accent.color, 35, p.surface),
    "--color-sidebar": p.sidebar,
    "--color-sidebar-text": p.sidebarText,
    "--color-sidebar-muted": p.sidebarMuted,
    "--color-sidebar-active": mix(accent.color, 18, p.sidebar),
    "--color-pattern": p.pattern,
    "--motion-enter-distance": `${feel.distance}px`,
    "--motion-enter-scale": String(feel.scale),
    "--motion-enter-duration": `${feel.duration}ms`,
    "--motion-enter-ease": feel.ease,
  };
}
