import { describe, expect, it } from "vitest";
import { COMPOSER_MAX_ROWS, computeBoundedHeight } from "./ComposerCard";
import { computeVirtualRange, VIRTUALIZE_THRESHOLD } from "./VirtualTimeline";

describe("13-row ComposerCard and VirtualTimeline", () => {
  it("caps composer auto-expansion at exactly 13 rows and enables scroll beyond ceiling", () => {
    expect(COMPOSER_MAX_ROWS).toBe(13);
    const el = document.createElement("textarea");
    el.style.fontSize = "16px";
    el.style.lineHeight = "24px";
    el.style.paddingTop = "4px";
    el.style.paddingBottom = "4px";
    document.body.appendChild(el);
    try {
      Object.defineProperty(el, "scrollHeight", { value: 120, configurable: true });
      const small = computeBoundedHeight(el, 13);
      expect(small.maxHeightPx).toBe(24 * 13 + 8);
      expect(small.heightPx).toBe(120);
      expect(small.scrollable).toBe(false);

      Object.defineProperty(el, "scrollHeight", { value: 600, configurable: true });
      const tall = computeBoundedHeight(el, 13);
      expect(tall.heightPx).toBe(24 * 13 + 8);
      expect(tall.scrollable).toBe(true);
    } finally {
      el.remove();
    }
  });

  it("virtualizes long timelines above threshold and computes top/bottom spacers", () => {
    const heights = new Map<number, number>();
    const r = computeVirtualRange({
      count: VIRTUALIZE_THRESHOLD + 80,
      scrollTop: 2400,
      viewportHeight: 800,
      heights,
    });
    expect(r.start).toBeGreaterThan(0);
    expect(r.end).toBeLessThan(VIRTUALIZE_THRESHOLD + 80);
    expect(r.topSpacer).toBeGreaterThan(0);
    expect(r.bottomSpacer).toBeGreaterThan(0);
  });
});
