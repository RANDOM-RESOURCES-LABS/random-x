// System notifications, the Dock/taskbar badge and the Dock bounce. The desktop app uses Tauri's notification
// plugin and window API; a plain browser (the phone web build) uses the Web Notification API and has no badge.

import { isTauri } from "@tauri-apps/api/core";

export type NotifyPermission = "granted" | "denied" | "default" | "unsupported";

export async function notifyPermission(): Promise<NotifyPermission> {
  if (isTauri()) {
    const n = await import("@tauri-apps/plugin-notification");
    return (await n.isPermissionGranted()) ? "granted" : "default";
  }
  if (!("Notification" in globalThis)) return "unsupported";
  return Notification.permission;
}

/** Ask the system once; the answer is kept by the system, not here. */
export async function askNotifyPermission(): Promise<NotifyPermission> {
  if (isTauri()) {
    const n = await import("@tauri-apps/plugin-notification");
    const r = await n.requestPermission();
    return r === "granted" ? "granted" : r === "denied" ? "denied" : "default";
  }
  if (!("Notification" in globalThis)) return "unsupported";
  return Notification.requestPermission();
}

/** Show one notification; clicking it (where the system allows) brings the window up and calls onClick. */
export async function showNotification(
  title: string,
  body: string,
  opts: { sound: boolean; onClick?: () => void },
): Promise<void> {
  if (isTauri()) {
    const n = await import("@tauri-apps/plugin-notification");
    if (!(await n.isPermissionGranted())) return;
    n.sendNotification({ title, body, ...(opts.sound ? { sound: "default" } : {}) });
    return;
  }
  if (!("Notification" in globalThis) || Notification.permission !== "granted") return;
  const note = new Notification(title, { body, silent: !opts.sound });
  note.onclick = () => {
    globalThis.focus?.();
    opts.onClick?.();
    note.close();
  };
}

/** The number on the Dock/taskbar icon (0 clears it). Desktop app only. */
export async function setBadge(count: number): Promise<void> {
  if (!isTauri()) return;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  await getCurrentWindow().setBadgeCount(count > 0 ? count : undefined);
}

/** Bounce the Dock icon once (flash the taskbar on Windows). Desktop app only. */
export async function bounce(): Promise<void> {
  if (!isTauri()) return;
  const { getCurrentWindow, UserAttentionType } = await import("@tauri-apps/api/window");
  await getCurrentWindow().requestUserAttention(UserAttentionType.Informational);
}

/** Whether the person is looking at the app right now. */
export function appInFocus(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "visible" && document.hasFocus();
}
