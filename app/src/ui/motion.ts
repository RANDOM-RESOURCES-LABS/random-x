// Small helpers for the app's motion. The look of each motion lives in CSS (app.css "Motion"), timed by the theme's
// feel (themes.ts MOTION_FEELS); everything is calmed under :root[data-motion="reduced"].

/** How recent a message must be to play its entry motion when it appears. */
export const ENTER_WINDOW_MS = 4000;

/**
 * True for a message that arrived just now, so it slides in; messages loaded with the session (or mounted again by
 * scrolling a long timeline) appear without motion. Accepts seconds or milliseconds.
 */
export function arrivedJustNow(created: number | undefined, now = Date.now()): boolean {
  if (typeof created !== "number" || !Number.isFinite(created) || created <= 0) return false;
  const ms = created < 1e12 ? created * 1000 : created;
  return now - ms <= ENTER_WINDOW_MS && ms - now <= ENTER_WINDOW_MS;
}
