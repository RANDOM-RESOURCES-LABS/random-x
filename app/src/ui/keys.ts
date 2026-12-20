// Keys shared by every message box, following Settings -> General.

export interface KeyLike {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  isComposing: boolean;
}

/**
 * Whether this key press sends the message. With "Enter sends": Enter sends and Shift+Enter adds a line. Otherwise
 * Ctrl+Enter (Cmd+Enter on a Mac) sends and Enter adds a line. Never while an input method is still composing.
 */
export function isSendKey(e: KeyLike, enterSends: boolean): boolean {
  if (e.key !== "Enter" || e.isComposing) return false;
  return enterSends ? !e.shiftKey : e.ctrlKey || e.metaKey;
}

/** The hint shown in message boxes. */
export function sendHint(
  enterSends: boolean,
  mac = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? ""),
): string {
  const mod = mac ? "Cmd" : "Ctrl";
  return enterSends ? "Enter sends, Shift+Enter adds a line" : `${mod}+Enter sends, Enter adds a line`;
}
