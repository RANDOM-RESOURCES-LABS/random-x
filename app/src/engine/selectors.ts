// Read-only views over the engine store that several screens share.

import type { Engine } from "./store";
import { sessionDirectory, sessionState, type SessionRow } from "./sessions";
import { sessionKey } from "./store";
import type { SessionInfo } from "./types";

/** Sessions (as "machine:session") that have a permission or question waiting. */
export function waitingKeys(engine: Engine): Set<string> {
  const out = new Set<string>();
  for (const item of Object.values(engine.state.inbox)) {
    const sid = item.kind === "permission" ? item.request.sessionID : item.form.sessionID;
    out.add(sessionKey(item.machineId, sid));
  }
  return out;
}

/** One row for a session, with its live state. */
export function sessionRow(
  engine: Engine,
  machineId: string,
  s: SessionInfo,
  waiting = waitingKeys(engine),
): SessionRow {
  const k = sessionKey(machineId, s.id);
  return {
    machineId,
    session: s,
    state: sessionState(s, engine.state.status[k], waiting.has(k)),
    directory: sessionDirectory(s),
  };
}

export function allSessionRows(engine: Engine): SessionRow[] {
  const waiting = waitingKeys(engine);
  const rows: SessionRow[] = [];
  for (const [machineId, sessions] of Object.entries(engine.state.sessions)) {
    for (const s of Object.values(sessions ?? {})) rows.push(sessionRow(engine, machineId, s, waiting));
  }
  return rows;
}

/**
 * Sessions people see in lists (sidebar, Sessions page, Projects, search recents): every session except those in
 * hidden folders (temporary folders, test runs). An open session always stays listed. Alerts, auto-archive and
 * waiting counts keep using allSessionRows, so nothing that needs the person is hidden.
 */
export function listedSessionRows(
  engine: Engine,
  keep?: { machineId: string; sessionID: string } | null,
): SessionRow[] {
  return allSessionRows(engine).filter(
    (r) =>
      !engine.isHiddenFolder(r.directory) ||
      (!!keep && keep.machineId === r.machineId && keep.sessionID === r.session.id),
  );
}

export function machineName(engine: Engine, id: string): string {
  return engine.machines().find((m) => m.id === id)?.name ?? id;
}

/** Machines whose engine is connected right now. */
export function onlineMachines(engine: Engine) {
  return engine.connections().filter((c) => c.state().kind === "online");
}
