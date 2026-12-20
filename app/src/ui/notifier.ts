// Tells the person when something needs them while the app is in the background (Settings -> Notifications):
// a request for approval, a question, a finished or failed turn. Keeps the app icon's badge at the number waiting.

import { createEffect, onCleanup, untrack } from "solid-js";
import { alertSnapshot, doneWording, newAlerts, type Alert, type AlertSnapshot } from "../engine/alerts";
import { allSessionRows, sessionRow } from "../engine/selectors";
import { permissionSentence, sessionTitle } from "../engine/sessions";
import type { Engine } from "../engine/store";
import type { OpenSession } from "../nav";
import { appInFocus, bounce, setBadge, showNotification } from "../platform/notify";
import type { Settings } from "../settings/settings";

/** A turn's outcome arrives a moment after it stops working: look again after this long. */
const OUTCOME_WAIT_MS = 1500;
/** Right after start the engines load what was already waiting: that is not news. */
const STARTUP_QUIET_MS = 10_000;

export function createNotifier(engine: Engine, settings: Settings, open: (t: OpenSession) => void) {
  let prev: AlertSnapshot | null = null;
  const started = Date.now();
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const titleOf = (a: Alert) => {
    const s = engine.state.sessions[a.machineId]?.[a.sessionID];
    return s ? sessionTitle(s) : "A session";
  };

  const tell = (a: Alert, body: string, urgent: boolean) => {
    const n = settings.notifications;
    void showNotification(titleOf(a), body, {
      sound: n.sound,
      onClick: () => open({ machineId: a.machineId, sessionID: a.sessionID }),
    }).catch(() => undefined);
    if (urgent && n.bounce) void bounce().catch(() => undefined);
  };

  const handle = (a: Alert) => {
    const n = settings.notifications;
    if (a.kind === "approval" && n.approval && a.item?.kind === "permission") {
      const r = a.item.request;
      tell(a, `Needs your approval: ${permissionSentence(r.action, r.resources ?? [])}`, true);
    } else if (a.kind === "question" && n.question) {
      tell(a, "Has a question for you", true);
    } else if (a.kind === "done" && n.done) {
      const t = setTimeout(() => {
        timers.delete(t);
        const s = engine.state.sessions[a.machineId]?.[a.sessionID];
        const word = s ? doneWording(sessionRow(engine, a.machineId, s).state) : null;
        if (word && !appInFocus()) tell(a, word, false);
      }, OUTCOME_WAIT_MS);
      timers.add(t);
    }
  };

  // Every change to the inbox or a session's state: compare with the last moment, tell only when away.
  createEffect(() => {
    const next = alertSnapshot(engine.state.inbox, allSessionRows(engine));
    const before = prev;
    prev = next;
    // The first look after start (or a reconnect's reload) is what already was there: nothing to tell.
    if (!before || Date.now() - started < STARTUP_QUIET_MS) return;
    untrack(() => {
      if (appInFocus()) return;
      for (const a of newAlerts(before, next, engine.state.inbox)) handle(a);
    });
  });

  // The badge: requests and questions waiting.
  createEffect(() => {
    const count = Object.keys(engine.state.inbox).length;
    void setBadge(settings.notifications.badge ? count : 0).catch(() => undefined);
  });

  onCleanup(() => {
    for (const t of timers) clearTimeout(t);
    void setBadge(0).catch(() => undefined);
  });
}
