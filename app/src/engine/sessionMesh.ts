// Cross-Session Messaging, Instructing & Reporting Mesh (D20).
// Enforces strict same-project isolation: sessions can discover, message, instruct, delegate,
// and report completion ONLY to peer sessions sharing the exact same canonical project folder.

import { createSignal } from "solid-js";
import { allSessionRows } from "./selectors";
import { sessionDirectory, sessionTitle, type SessionRow } from "./sessions";
import type { Engine } from "./store";

export type PeerEnvelopeKind = "message" | "instruction" | "report";

export interface PeerMeshEvent {
  id: string;
  at: number;
  projectDir: string;
  machineId: string;
  fromSessionId: string;
  fromTitle: string;
  toSessionId: string;
  toTitle: string;
  kind: PeerEnvelopeKind;
  delivery: "steer" | "queue";
  text: string;
}

const [meshEvents, setMeshEvents] = createSignal<PeerMeshEvent[]>([]);

/** Normalize a filesystem path for strict canonical project equality checks. */
export function normalizeProjectDir(dir: string | undefined | null): string {
  if (!dir) return "";
  return dir.trim().replace(/[\\/]+$/, "");
}

/** D20 invariant: two sessions may only communicate when they share the exact same canonical project directory. */
export function sameCanonicalProject(dirA: string | undefined | null, dirB: string | undefined | null): boolean {
  const a = normalizeProjectDir(dirA);
  const b = normalizeProjectDir(dirB);
  return Boolean(a && b && a === b);
}

/** List all sibling sessions on `machineId` inside the exact same project folder (excluding `currentSessionId`). */
export function listProjectPeers(
  engine: Engine,
  machineId: string,
  currentSessionId: string,
  projectDir: string | undefined,
): SessionRow[] {
  if (!projectDir) return [];
  return allSessionRows(engine).filter(
    (row) =>
      row.machineId === machineId &&
      row.session.id !== currentSessionId &&
      sameCanonicalProject(sessionDirectory(row.session), projectDir),
  );
}

/** Format a structured envelope sent to a peer session so the receiving agent knows who sent it and how to report back. */
export function formatPeerEnvelope(opts: {
  kind: PeerEnvelopeKind;
  fromSessionId: string;
  fromTitle: string;
  text: string;
}): string {
  const header =
    opts.kind === "instruction"
      ? `[Peer Session Instruction from "${opts.fromTitle}" (${opts.fromSessionId})]`
      : opts.kind === "report"
        ? `[Peer Session Report from "${opts.fromTitle}" (${opts.fromSessionId})]`
        : `[Peer Session Message from "${opts.fromTitle}" (${opts.fromSessionId})]`;
  const footer =
    opts.kind === "instruction"
      ? `\n\nWhen finished, report back to session \`${opts.fromSessionId}\` using \`session_report_back\`.`
      : "";
  return `${header}\n${opts.text.trim()}${footer}`;
}

/** Reactive read of recorded cross-session mesh events for a given project directory. */
export function projectMeshEvents(projectDir: string | undefined): PeerMeshEvent[] {
  const norm = normalizeProjectDir(projectDir);
  if (!norm) return [];
  return meshEvents().filter((e) => e.projectDir === norm);
}

/** Send a message, instruction, or completion report to a peer session in the exact same project folder. */
export async function sendCrossSessionEnvelope(
  engine: Engine,
  opts: {
    machineId: string;
    fromSessionId: string;
    toSessionId: string;
    projectDir: string;
    kind: PeerEnvelopeKind;
    text: string;
    delivery?: "steer" | "queue";
  },
): Promise<PeerMeshEvent> {
  const cleanText = opts.text.trim();
  if (!cleanText) throw new Error("Enter a message or instruction first.");
  const target = engine.state.sessions[opts.machineId]?.[opts.toSessionId];
  if (!target) throw new Error("Target peer session not found.");
  const targetDir = sessionDirectory(target);
  if (!sameCanonicalProject(opts.projectDir, targetDir)) {
    throw new Error("Cross-session messaging is restricted to sessions inside the same project folder (D20).");
  }
  const source = engine.state.sessions[opts.machineId]?.[opts.fromSessionId];
  const fromTitle = source ? sessionTitle(source) : opts.fromSessionId;
  const toTitle = sessionTitle(target);
  const delivery = opts.delivery ?? "steer";
  const envelope = formatPeerEnvelope({
    kind: opts.kind,
    fromSessionId: opts.fromSessionId,
    fromTitle,
    text: cleanText,
  });

  await engine.client(opts.machineId).session.prompt({
    sessionID: opts.toSessionId,
    text: envelope,
    delivery,
  });

  const record: PeerMeshEvent = {
    id: `mesh-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    at: Date.now(),
    projectDir: normalizeProjectDir(opts.projectDir),
    machineId: opts.machineId,
    fromSessionId: opts.fromSessionId,
    fromTitle,
    toSessionId: opts.toSessionId,
    toTitle,
    kind: opts.kind,
    delivery,
    text: cleanText,
  };
  setMeshEvents((prev) => [record, ...prev].slice(0, 100));

  // Best-effort persist to `.random/mesh/events.json` so agent plugin tools (`session_list_peers`) can read it too.
  try {
    const recent = projectMeshEvents(opts.projectDir).slice(0, 50);
    await engine.client(opts.machineId).experimental.file.write({
      location: { directory: opts.projectDir },
      path: ".random/mesh/events.json",
      payload: new TextEncoder().encode(JSON.stringify(recent, null, 2)),
    });
  } catch {
    // Non-fatal if workspace is read-only.
  }

  return record;
}

/** Spawn a new sibling session in the same project folder pre-briefed with an instruction and report-back target. */
export async function spawnDelegatedPeerSession(
  engine: Engine,
  opts: {
    machineId: string;
    fromSessionId: string;
    projectDir: string;
    instruction: string;
  },
): Promise<{ sessionID: string; event: PeerMeshEvent }> {
  const clean = opts.instruction.trim();
  if (!clean) throw new Error("Describe the task to delegate.");
  const source = engine.state.sessions[opts.machineId]?.[opts.fromSessionId];
  const fromTitle = source ? sessionTitle(source) : opts.fromSessionId;
  const envelope = formatPeerEnvelope({
    kind: "instruction",
    fromSessionId: opts.fromSessionId,
    fromTitle,
    text: clean,
  });
  const created = await engine.createSession(opts.machineId, {
    directory: opts.projectDir,
    text: envelope,
    agent: "auto",
  });
  const record: PeerMeshEvent = {
    id: `mesh-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    at: Date.now(),
    projectDir: normalizeProjectDir(opts.projectDir),
    machineId: opts.machineId,
    fromSessionId: opts.fromSessionId,
    fromTitle,
    toSessionId: created.id,
    toTitle: created.title || created.id,
    kind: "instruction",
    delivery: "steer",
    text: clean,
  };
  setMeshEvents((prev) => [record, ...prev].slice(0, 100));
  return { sessionID: created.id, event: record };
}
