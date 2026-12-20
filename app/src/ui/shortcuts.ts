// Unified keyboard shortcuts keymap (S1): one source of truth for defaults, conflict checks, and matching.

export type ShortcutGroup = "Navigation" | "Session" | "Composer";

export interface ShortcutAction {
  id: string;
  group: ShortcutGroup;
  label: string;
  defaultCombo: string;
}

export const SHORTCUT_ACTIONS: readonly ShortcutAction[] = [
  { id: "palette", group: "Navigation", label: "Open command palette", defaultCombo: "Mod+K" },
  { id: "settings", group: "Navigation", label: "Open Settings", defaultCombo: "Mod+," },
  { id: "searchSettings", group: "Navigation", label: "Search settings", defaultCombo: "Mod+F" },
  { id: "newSession", group: "Navigation", label: "New session", defaultCombo: "Mod+N" },
  { id: "closeTab", group: "Navigation", label: "Close workspace tab", defaultCombo: "Mod+W" },
  { id: "goBack", group: "Navigation", label: "Go back", defaultCombo: "Mod+[" },
  { id: "goForward", group: "Navigation", label: "Go forward", defaultCombo: "Mod+]" },

  { id: "prevSession", group: "Session", label: "Previous session", defaultCombo: "Alt+ArrowUp" },
  { id: "nextSession", group: "Session", label: "Next session", defaultCombo: "Alt+ArrowDown" },
  { id: "moveSessionUp", group: "Session", label: "Move session up", defaultCombo: "Alt+Shift+ArrowUp" },
  { id: "moveSessionDown", group: "Session", label: "Move session down", defaultCombo: "Alt+Shift+ArrowDown" },
  { id: "stop", group: "Session", label: "Stop active turn", defaultCombo: "Escape" },

  { id: "focusInput", group: "Composer", label: "Focus message box", defaultCombo: "Mod+L" },
  { id: "send", group: "Composer", label: "Send message", defaultCombo: "Enter" },
];

export function effectiveShortcut(actionId: string, overrides: Record<string, string>): string {
  const custom = overrides[actionId]?.trim();
  if (custom) return custom;
  return SHORTCUT_ACTIONS.find((a) => a.id === actionId)?.defaultCombo ?? "";
}

/** Split a combo like "Mod+Shift+K" into display key chips. */
export function shortcutChips(combo: string, isMac = false): string[] {
  return combo
    .split("+")
    .filter(Boolean)
    .map((part) => {
      if (part === "Mod") return isMac ? "⌘" : "Ctrl";
      if (part === "Alt") return isMac ? "⌥" : "Alt";
      if (part === "ArrowUp") return "↑";
      if (part === "ArrowDown") return "↓";
      if (part === "ArrowLeft") return "←";
      if (part === "ArrowRight") return "→";
      if (part === "Escape") return "Esc";
      return part;
    });
}

const MODIFIER_KEYS = new Set(["Control", "Meta", "Shift", "Alt"]);

/** Build a normalized combo string from a KeyboardEvent, or null for bare modifier presses. */
export function comboFromEvent(e: KeyboardEvent): string | null {
  if (MODIFIER_KEYS.has(e.key)) return null;
  const parts: string[] = [];
  if (e.metaKey || e.ctrlKey) parts.push("Mod");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  const key = e.key.length === 1 ? e.key.toUpperCase() : e.key;
  parts.push(key);
  return parts.join("+");
}

/** True when a KeyboardEvent matches a normalized combo string. */
export function matchesShortcut(e: KeyboardEvent, combo: string): boolean {
  if (!combo) return false;
  const parts = combo.split("+");
  const key = parts[parts.length - 1] ?? "";
  const wantMod = parts.includes("Mod");
  const wantAlt = parts.includes("Alt");
  const wantShift = parts.includes("Shift");
  if ((e.metaKey || e.ctrlKey) !== wantMod) return false;
  if (e.altKey !== wantAlt) return false;
  if (e.shiftKey !== wantShift) return false;
  const gotKey = e.key.length === 1 ? e.key.toUpperCase() : e.key;
  return gotKey === key;
}

/** Return the conflicting ShortcutAction if `combo` is already bound to another action. */
export function findConflict(
  actionId: string,
  combo: string,
  overrides: Record<string, string>,
): ShortcutAction | undefined {
  const norm = combo.trim().toLowerCase();
  return SHORTCUT_ACTIONS.find((a) => a.id !== actionId && effectiveShortcut(a.id, overrides).toLowerCase() === norm);
}
