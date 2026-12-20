// Multi-Viewport Visual Pixel/Structural Diff Engine (Phase 6).
// Captures and compares baseline vs candidate snapshots across mobile, tablet, and desktop viewports
// so verification gates and the Browser Telemetry workbench surface compact pass/fail visual diffs.

export interface ViewportSpec {
  id: "mobile" | "tablet" | "desktop";
  label: string;
  width: number;
  height: number;
}

export const VIEWPORT_MATRIX: readonly ViewportSpec[] = [
  { id: "mobile", label: "Mobile 390×844", width: 390, height: 844 },
  { id: "tablet", label: "Tablet 768×1024", width: 768, height: 1024 },
  { id: "desktop", label: "Desktop 1280×800", width: 1280, height: 800 },
];

export interface VisualDiffViewportResult {
  viewport: ViewportSpec["id"];
  width: number;
  height: number;
  mismatchPct: number;
  passed: boolean;
  mode: "pixel" | "structural";
  baselineSaved?: boolean;
  screenshotDataUrl?: string;
}

/** Compute deterministic percentage mismatch (0..100) between two equal-or-different-length byte/string snapshots. */
export function computeMismatchPct(baseline: string | Uint8Array, candidate: string | Uint8Array): number {
  const a = typeof baseline === "string" ? new TextEncoder().encode(baseline) : baseline;
  const b = typeof candidate === "string" ? new TextEncoder().encode(candidate) : candidate;
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 0;
  let diff = Math.abs(a.length - b.length);
  const minLen = Math.min(a.length, b.length);
  for (let i = 0; i < minLen; i++) {
    if (a[i] !== b[i]) diff++;
  }
  return Math.round((diff / maxLen) * 10000) / 100;
}

/** Compare baseline and candidate snapshot maps across the viewport matrix against a tolerance threshold (%). */
export function compareVisualSnapshots(
  baselines: Record<string, string>,
  candidates: Record<string, string>,
  tolerancePct = 2.0,
): VisualDiffViewportResult[] {
  return VIEWPORT_MATRIX.map((vp) => {
    const base = baselines[vp.id] ?? "";
    const cur = candidates[vp.id] ?? "";
    const mismatchPct = base ? computeMismatchPct(base, cur) : 0;
    return {
      viewport: vp.id,
      width: vp.width,
      height: vp.height,
      mismatchPct,
      passed: !base || mismatchPct <= tolerancePct,
      mode: base.startsWith("data:image/") && cur.startsWith("data:image/") ? "pixel" : "structural",
      baselineSaved: !base && Boolean(cur),
    };
  });
}

/** Request a live multi-viewport visual diff from the dev browser controller (`/__random/browser`). */
export async function runLiveVisualDiff(
  url: string,
  opts?: { updateBaseline?: boolean; tolerancePct?: number },
): Promise<{ results: VisualDiffViewportResult[]; error?: string }> {
  try {
    const res = await fetch("/__random/browser", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "visual-diff",
        url,
        updateBaseline: opts?.updateBaseline === true,
        tolerancePct: opts?.tolerancePct ?? 2.0,
      }),
    });
    const json = (await res.json()) as { results?: VisualDiffViewportResult[]; error?: string };
    if (!res.ok) return { results: [], error: json.error || `Visual diff failed (HTTP ${res.status}).` };
    return { results: json.results ?? [] };
  } catch (e) {
    return { results: [], error: e instanceof Error ? e.message : "Could not reach visual diff controller." };
  }
}
