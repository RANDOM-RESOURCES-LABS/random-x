// Multi-Host Sandbox Fleet & Load Orchestrator (Phase 6).
// Aggregates paired local + remote engine nodes, tracks active session load per host,
// and selects the optimal healthy host for new or parallel delegated runs.

import { allSessionRows } from "./selectors";
import type { Engine } from "./store";

export interface FleetNodeStatus {
  machineId: string;
  name: string;
  kind: "local" | "remote";
  online: boolean;
  version?: string;
  activeRuns: number;
  waitingRuns: number;
  totalSessions: number;
  score: number;
}

/** Build a live snapshot of all paired machines with active load and dispatch suitability scores. */
export function computeFleetSnapshot(engine: Engine): FleetNodeStatus[] {
  const rows = allSessionRows(engine);
  const byMachine = new Map<string, { active: number; waiting: number; total: number }>();
  for (const r of rows) {
    const cur = byMachine.get(r.machineId) ?? { active: 0, waiting: 0, total: 0 };
    cur.total++;
    if (r.state === "working" || r.state === "retrying") cur.active++;
    if (r.state === "waiting") cur.waiting++;
    byMachine.set(r.machineId, cur);
  }

  return engine.connections().map((conn) => {
    const st = conn.state();
    const online = st.kind === "online";
    const load = byMachine.get(conn.machine.id) ?? { active: 0, waiting: 0, total: 0 };
    // Higher score = better dispatch target (online bonus, minus active load penalty, slight local tie-breaker).
    const score = online ? 100 - load.active * 18 - load.waiting * 4 + (conn.machine.kind === "local" ? 2 : 0) : -1;
    return {
      machineId: conn.machine.id,
      name: conn.machine.name,
      kind: conn.machine.kind,
      online,
      version: online ? st.version : undefined,
      activeRuns: load.active,
      waitingRuns: load.waiting,
      totalSessions: load.total,
      score,
    };
  });
}

/** Select the healthiest, least-loaded online machine in the fleet. */
export function selectOptimalFleetMachine(nodes: FleetNodeStatus[]): FleetNodeStatus | null {
  const online = nodes.filter((n) => n.online);
  if (online.length === 0) return null;
  return [...online].sort((a, b) => b.score - a.score)[0] ?? null;
}
