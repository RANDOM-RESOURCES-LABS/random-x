// Chat backgrounds. Each one is a small scene drawn behind the chat by ChatBackdrop (ui/ChatBackdrop.tsx): up to
// three layers of CSS gradients that move only by transform and opacity (the compositor does the work, nothing is
// repainted per frame), plus a low-rate canvas for Code rain. Every theme picks one as its own (themes.ts); people
// can choose another per theme (Settings → Appearance).

export type BackgroundId =
  | "plain"
  | "aurora"
  | "dots"
  | "grid"
  | "ruled"
  | "scanlines"
  | "rain"
  | "starfield"
  | "stream"
  | "data"
  | "waves"
  | "diagonal"
  | "fireflies"
  | "embers";

/** The parts of a scene. glow = soft colour light; far/near = two pattern layers moving at different speeds. */
export type BackdropLayer = "glow" | "far" | "near";

export interface Background {
  id: BackgroundId;
  name: string;
  /** One plain sentence for the picker. */
  blurb: string;
  layers: readonly BackdropLayer[];
  /** Drawn on a canvas as well (only Code rain). */
  canvas?: "rain";
}

export const BACKGROUNDS: readonly Background[] = [
  { id: "plain", name: "Plain", blurb: "No pattern.", layers: [] },
  { id: "aurora", name: "Soft light", blurb: "Slow drifting colour light.", layers: ["glow"] },
  { id: "starfield", name: "Night sky", blurb: "Stars drifting and twinkling.", layers: ["glow", "far", "near"] },
  { id: "dots", name: "Dots", blurb: "A fine dot grid drifting.", layers: ["glow", "far"] },
  { id: "grid", name: "Grid", blurb: "Graph-paper lines drifting.", layers: ["far"] },
  { id: "stream", name: "Circuit", blurb: "A grid with light running along it.", layers: ["far", "near", "glow"] },
  { id: "scanlines", name: "Scan lines", blurb: "Screen lines with a passing glow.", layers: ["far", "near"] },
  { id: "rain", name: "Code rain", blurb: "Falling characters.", layers: ["far"], canvas: "rain" },
  { id: "waves", name: "Waves", blurb: "Two rows of waves rolling by.", layers: ["glow", "far", "near"] },
  { id: "data", name: "Data lines", blurb: "Flowing lines like a chart.", layers: ["far", "near"] },
  { id: "fireflies", name: "Fireflies", blurb: "Small lights rising.", layers: ["glow", "far", "near"] },
  { id: "embers", name: "Embers", blurb: "Sparks rising from a warm glow.", layers: ["glow", "far", "near"] },
  { id: "diagonal", name: "Diagonal", blurb: "Fine slanted lines drifting.", layers: ["far"] },
  { id: "ruled", name: "Ruled paper", blurb: "Ruled lines with a faint ink wash.", layers: ["glow"] },
];

export function isBackgroundId(v: unknown): v is BackgroundId {
  return typeof v === "string" && BACKGROUNDS.some((b) => b.id === v);
}

export function findBackground(id: BackgroundId): Background {
  return BACKGROUNDS.find((b) => b.id === id) ?? BACKGROUNDS[0];
}

/**
 * How the backdrop behaves right now: moving, paused (window hidden; resumes where it stopped) or still (moving
 * backgrounds off, or less motion asked for by the person or the system: no animation, no canvas).
 */
export type BackdropState = "moving" | "paused" | "still";

export function backdropState(input: { moving: boolean; reduced: boolean; hidden: boolean }): BackdropState {
  if (!input.moving || input.reduced) return "still";
  return input.hidden ? "paused" : "moving";
}
