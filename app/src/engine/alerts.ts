// What deserves a notification, worked out from two moments of the live store: requests and questions that just
// arrived, and sessions that just stopped working. Pure, so it is tested without an engine.

import { sessionKey, type InboxItem } from "./store";
import type { SessionRow } from "./sessions";

export type AlertKind = "approval" | "question" | "done";

export interface Alert {
  kind: AlertKind;
  machineId: string;
  sessionID: string;
  /** Inbox key for approval/question (so each is told once). */
  key: string;
  item?: InboxItem;
}

export interface AlertSnapshot {
  inbox: Set<string>;
  working: Set<string>;
}

export function alertSnapshot(inbox: Record<string, InboxItem>, rows: SessionRow[]): AlertSnapshot {
  return {
    inbox: new Set(Object.keys(inbox)),
    working: new Set(
      rows
        .filter((r) => r.state === "working" || r.state === "retrying")
        .map((r) => sessionKey(r.machineId, r.session.id)),
    ),
  };
}

/** New approvals and questions, and sessions that were working and no longer are (asked to look again later). */
export function newAlerts(prev: AlertSnapshot, next: AlertSnapshot, inbox: Record<string, InboxItem>): Alert[] {
  const out: Alert[] = [];
  for (const key of next.inbox) {
    if (prev.inbox.has(key)) continue;
    const item = inbox[key];
    if (!item) continue;
    const sessionID = item.kind === "permission" ? item.request.sessionID : item.form.sessionID;
    out.push({
      kind: item.kind === "permission" ? "approval" : "question",
      machineId: item.machineId,
      sessionID,
      key,
      item,
    });
  }
  for (const key of prev.working) {
    if (next.working.has(key)) continue;
    const i = key.indexOf(":");
    out.push({ kind: "done", machineId: key.slice(0, i), sessionID: key.slice(i + 1), key });
  }
  return out;
}

/** How a finished turn ended, once the session's outcome has arrived: told as finished or failed, or not at all. */
export function doneWording(state: SessionRow["state"] | undefined): "Finished" | "Failed" | null {
  if (state === "failed") return "Failed";
  if (state === "done") return "Finished";
  // Stopped by the person, or waiting for them (that has its own notification), or not known.
  return null;
}
