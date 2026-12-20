// A popup menu: opened from a button ("...") or a right-click, placed inside the window, moved through with the
// arrow keys, closed with Escape, Tab or a click outside. Focus goes back to where it was.

import { createSignal, For, onCleanup, onMount, untrack, type JSX } from "solid-js";
import { Portal } from "solid-js/web";
import { Glyph, type GlyphName } from "./glyphs";

export type MenuEntry =
  | {
      kind?: "item";
      label: string;
      icon?: GlyphName;
      danger?: boolean;
      /** Shown as a choice (radio) when set; true marks the current one. */
      checked?: boolean;
      onSelect: () => void;
    }
  | { kind: "separator" }
  | { kind: "label"; label: string };

/** Where the menu opens: under a button, or at the pointer for a right-click. */
export type MenuAnchor = { el: HTMLElement } | { x: number; y: number };

const GAP = 4;
const EDGE = 8;

export function PopupMenu(props: {
  label: string;
  anchor: MenuAnchor;
  entries: MenuEntry[];
  onClose: () => void;
}): JSX.Element {
  let box: HTMLDivElement | undefined;
  const before = document.activeElement as HTMLElement | null;
  // What the menu offers when it opens: live data changing behind it must not rebuild it under the pointer.
  const entries = untrack(() => props.entries);
  const [pos, setPos] = createSignal({ left: -9999, top: -9999 });
  const items = () => [...(box?.querySelectorAll<HTMLElement>("[role^='menuitem']") ?? [])];

  const close = (restore = true) => {
    props.onClose();
    if (restore) before?.focus?.();
  };

  onMount(() => {
    const w = box?.offsetWidth ?? 0;
    const h = box?.offsetHeight ?? 0;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const a = props.anchor;
    let left: number;
    let top: number;
    if ("el" in a) {
      const r = a.el.getBoundingClientRect();
      left = r.right - w;
      if (left < EDGE) left = r.left;
      top = r.bottom + GAP;
      if (top + h > vh - EDGE) top = r.top - h - GAP;
    } else {
      left = a.x;
      top = a.y;
      if (left + w > vw - EDGE) left = a.x - w;
      if (top + h > vh - EDGE) top = a.y - h;
    }
    setPos({
      left: Math.max(EDGE, Math.min(left, vw - w - EDGE)),
      top: Math.max(EDGE, Math.min(top, vh - h - EDGE)),
    });
    items()[0]?.focus();
  });

  const onDocDown = (e: PointerEvent) => {
    if (box && !box.contains(e.target as Node)) close(false);
  };
  const onResize = () => close(false);
  document.addEventListener("pointerdown", onDocDown, true);
  window.addEventListener("resize", onResize);
  onCleanup(() => {
    document.removeEventListener("pointerdown", onDocDown, true);
    window.removeEventListener("resize", onResize);
  });

  const onKey = (e: KeyboardEvent) => {
    const list = items();
    const i = list.indexOf(document.activeElement as HTMLElement);
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      list[(i + 1) % list.length]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      list[(i - 1 + list.length) % list.length]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      list[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      list[list.length - 1]?.focus();
    } else if (e.key === "Tab") {
      e.preventDefault();
      close();
    }
  };

  return (
    <Portal>
      <div
        ref={box}
        class="popup-menu"
        role="menu"
        aria-label={props.label}
        style={{ left: `${pos().left}px`, top: `${pos().top}px` }}
        onKeyDown={onKey}
        onContextMenu={(e) => e.preventDefault()}
      >
        <For each={entries}>{(entry) => renderEntry(entry, close)}</For>
      </div>
    </Portal>
  );
}

function renderEntry(entry: MenuEntry, close: () => void): JSX.Element {
  if (entry.kind === "separator") return <div class="menu-sep" role="separator" />;
  if (entry.kind === "label") return <p class="menu-label">{entry.label}</p>;
  const choice = entry.checked !== undefined;
  const icon = choice ? (entry.checked ? "check" : undefined) : entry.icon;
  return (
    <button
      type="button"
      role={choice ? "menuitemradio" : "menuitem"}
      aria-checked={choice ? entry.checked : undefined}
      class="menu-item"
      data-danger={entry.danger ? "" : undefined}
      tabindex="-1"
      onClick={() => {
        close();
        entry.onSelect();
      }}
    >
      <span class="menu-icon" aria-hidden="true">
        {icon ? <Glyph name={icon} size={16} /> : null}
      </span>
      {entry.label}
    </button>
  );
}

/** Open/close state for one menu: `open(anchor)` from a click or right-click, `render(entries)` where it shows. */
export function createMenu() {
  const [anchor, setAnchor] = createSignal<MenuAnchor | null>(null);
  return {
    anchor,
    isOpen: () => anchor() !== null,
    openAt: (a: MenuAnchor) => setAnchor(a),
    close: () => setAnchor(null),
  };
}
