import { describe, expect, it } from "vitest";
import { selectOptimalFleetMachine, type FleetNodeStatus } from "./fleet";

describe("fleet (multi-host sandbox load orchestrator)", () => {
  it("picks the least-loaded healthy online node and ignores offline nodes", () => {
    const nodes: FleetNodeStatus[] = [
      {
        machineId: "local",
        name: "This computer",
        kind: "local",
        online: true,
        activeRuns: 3,
        waitingRuns: 0,
        totalSessions: 5,
        score: 48,
      },
      {
        machineId: "remote-1",
        name: "Build Host",
        kind: "remote",
        online: true,
        activeRuns: 0,
        waitingRuns: 0,
        totalSessions: 2,
        score: 100,
      },
      {
        machineId: "remote-2",
        name: "Offline Host",
        kind: "remote",
        online: false,
        activeRuns: 0,
        waitingRuns: 0,
        totalSessions: 0,
        score: -1,
      },
    ];
    expect(selectOptimalFleetMachine(nodes)?.machineId).toBe("remote-1");
  });

  it("returns null when no nodes are online", () => {
    expect(selectOptimalFleetMachine([])).toBeNull();
  });
});
