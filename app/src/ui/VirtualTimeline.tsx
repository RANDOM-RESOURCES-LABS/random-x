// Virtualized chat timeline list: prevents runaway DOM growth in long sessions by mounting only the visible
// window plus an overscan buffer while caching real measured heights via ResizeObserver.

import { createEffect, createMemo, createSignal, For, onCleanup, onMount, type JSX } from "solid-js";

const DEFAULT_ROW_HEIGHT = 124;
const OVERSCAN = 6;
/** Below this threshold all messages mount directly so short conversations have zero virtualization overhead. */
export const VIRTUALIZE_THRESHOLD = 24;

export interface VirtualRange {
  start: number;
  end: number;
  topSpacer: number;
  bottomSpacer: number;
  totalHeight: number;
}

/** Compute the visible slice and top/bottom spacer heights from scroll position and cached row heights. */
export function computeVirtualRange(input: {
  count: number;
  scrollTop: number;
  viewportHeight: number;
  heights: ReadonlyMap<number, number>;
  overscan?: number;
}): VirtualRange {
  const { count, scrollTop, viewportHeight, heights } = input;
  const overscan = input.overscan ?? OVERSCAN;
  if (count === 0) return { start: 0, end: 0, topSpacer: 0, bottomSpacer: 0, totalHeight: 0 };
  if (count <= VIRTUALIZE_THRESHOLD) {
    return { start: 0, end: count, topSpacer: 0, bottomSpacer: 0, totalHeight: 0 };
  }

  const offsets = new Array<number>(count + 1);
  offsets[0] = 0;
  for (let i = 0; i < count; i++) {
    offsets[i + 1] = offsets[i] + (heights.get(i) ?? DEFAULT_ROW_HEIGHT);
  }
  const totalHeight = offsets[count];
  const viewBottom = scrollTop + Math.max(viewportHeight, 600);

  let start = 0;
  while (start < count && offsets[start + 1] < scrollTop) start++;
  let end = start;
  while (end < count && offsets[end] < viewBottom) end++;

  start = Math.max(0, start - overscan);
  end = Math.min(count, end + overscan);

  return {
    start,
    end,
    topSpacer: offsets[start],
    bottomSpacer: Math.max(0, totalHeight - offsets[end]),
    totalHeight,
  };
}

export function VirtualList<T extends { id: string }>(props: {
  items: T[];
  scroller: () => HTMLElement | null;
  class?: string;
  dataStyle?: string;
  /** Render the end of a long chat right away instead of mounting the top rows first and discarding them on scroll. */
  startAtBottom?: boolean;
  /** `index` follows the item when older pages are added above it. */
  renderItem: (item: T, index: () => number) => JSX.Element;
  onRegisterJump?: (jumpTo: (index: number) => void) => void;
}): JSX.Element {
  // Heights are kept by message id: indices move when older pages are added above.
  const heightCache = new Map<string, number>();
  const [cacheRev, setCacheRev] = createSignal(0);
  const [scrollTop, setScrollTop] = createSignal(0);
  const [viewportHeight, setViewportHeight] = createSignal(900);
  const [scrolled, setScrolled] = createSignal(false);
  let rafId = 0;
  const scheduleCacheBump = () => {
    if (rafId) return;
    if (typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        setCacheRev((v) => v + 1);
      });
    } else {
      setCacheRev((v) => v + 1);
    }
  };
  onCleanup(() => {
    if (rafId && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
  });

  const indexOf = createMemo(() => new Map(props.items.map((item, i) => [item.id, i] as const)));
  /** The item's current position, read where the row uses it (so it follows older pages added above). */
  const indexAccessor = (id: string) => () => indexOf().get(id) ?? 0;

  const range = createMemo(() => {
    void cacheRev();
    const items = props.items;
    const heights = new Map<number, number>();
    let estTotal = 0;
    if (items.length > VIRTUALIZE_THRESHOLD) {
      for (let i = 0; i < items.length; i++) {
        const h = heightCache.get(items[i].id);
        if (h !== undefined) heights.set(i, h);
        estTotal += h ?? DEFAULT_ROW_HEIGHT;
      }
    }
    const vp = viewportHeight();
    const effectiveScrollTop =
      props.startAtBottom && !scrolled() && items.length > VIRTUALIZE_THRESHOLD
        ? Math.max(0, estTotal - Math.max(vp, 600))
        : scrollTop();
    return computeVirtualRange({
      count: items.length,
      scrollTop: effectiveScrollTop,
      viewportHeight: vp,
      heights,
    });
  });

  // The items themselves (not wrappers), so <For> keeps a row mounted while it stays in view: a remounted row
  // reloads its pictures and measures short until they load, which made pictures vanish while scrolling.
  const visible = createMemo(() => {
    const r = range();
    return props.items.slice(r.start, r.end);
  });

  // Coalesce row measurements through ResizeObserver + rAF so mounting 15 rows never forces synchronous layout per row
  // or triggers WebKit's "ResizeObserver loop completed with undelivered notifications".
  const measureNode = (id: string, el: HTMLElement) => {
    const record = (h: number) => {
      if (h > 0 && Math.abs((heightCache.get(id) ?? 0) - h) > 2) {
        heightCache.set(id, h);
        scheduleCacheBump();
      }
    };
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver((entries) => {
        const entry = entries[0];
        const h =
          entry?.borderBoxSize?.[0]?.blockSize ?? entry?.contentRect?.height ?? el.getBoundingClientRect().height;
        record(h);
      });
      ro.observe(el);
      onCleanup(() => ro.disconnect());
    } else {
      queueMicrotask(() => record(el.getBoundingClientRect().height));
    }
  };

  onMount(() => {
    const sc = props.scroller();
    if (!sc) return;
    const syncSize = () => {
      setViewportHeight(sc.clientHeight || 900);
      if (sc.scrollTop > 0) {
        setScrolled(true);
        setScrollTop(sc.scrollTop);
      }
    };
    const onScroll = () => {
      setScrolled(true);
      setScrollTop(sc.scrollTop);
      setViewportHeight(sc.clientHeight || 900);
    };
    syncSize();
    sc.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", syncSize);
    onCleanup(() => {
      sc.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", syncSize);
    });
  });

  createEffect(() => {
    const sc = props.scroller();
    const items = props.items;
    const count = items.length;
    props.onRegisterJump?.((idx: number) => {
      if (!sc) return;
      const existing = sc.querySelector<HTMLElement>(`[data-turn-idx="${idx}"]`);
      if (existing) {
        existing.scrollIntoView({ behavior: "smooth", block: "center" });
        return;
      }
      let top = 0;
      for (let i = 0; i < idx && i < count; i++) top += heightCache.get(items[i].id) ?? DEFAULT_ROW_HEIGHT;
      sc.scrollTo({ top, behavior: "smooth" });
    });
  });

  return (
    <ol
      class={props.class ?? "chat-list"}
      data-style={props.dataStyle}
      data-virtualized={props.items.length > VIRTUALIZE_THRESHOLD ? "true" : undefined}
    >
      {range().topSpacer > 0 && (
        <li class="virtual-spacer" aria-hidden="true" style={{ height: `${range().topSpacer}px` }} />
      )}
      <For each={visible()}>
        {(item) => (
          <div class="virtual-row" ref={(el) => measureNode(item.id, el)}>
            {props.renderItem(item, indexAccessor(item.id))}
          </div>
        )}
      </For>
      {range().bottomSpacer > 0 && (
        <li class="virtual-spacer" aria-hidden="true" style={{ height: `${range().bottomSpacer}px` }} />
      )}
    </ol>
  );
}
