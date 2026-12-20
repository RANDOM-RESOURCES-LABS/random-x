import { describe, expect, it } from "vitest";
import { alertSnapshot, doneWording, newAlerts } from "./alerts";
import type { SessionRow } from "./sessions";
import type { InboxItem } from "./store";
import type { SessionInfo } from "./types";

const row = (id: string, state: SessionRow["state"], machineId = "local"): SessionRow => ({
  machineId,
  state,
  directory: "/a",
  session: { id, time: { created: 0, updated: 0 } } as unknown as SessionInfo,
});

const perm = (machineId: string, id: string, sessionID: string): InboxItem =>
  ({
    kind: "permission",
    key: `${machineId}:p:${id}`,
    machineId,
    at: 0,
    request: { id, sessionID, action: "shell", resources: ["npm test"] },
  }) as unknown as InboxItem;
const form = (machineId: string, id: string, sessionID: string): InboxItem =>
  ({ kind: "form", key: `${machineId}:f:${id}`, machineId, at: 0, form: { id, sessionID } }) as unknown as InboxItem;

describe("newAlerts", () => {
  it("tells each new approval and question once", () => {
    const a = perm("local", "p1", "s1");
    const q = form("forge", "f1", "s2");
    const inbox1 = { [a.key]: a };
    const inbox2 = { [a.key]: a, [q.key]: q };
    const s1 = alertSnapshot(inbox1, []);
    const s2 = alertSnapshot(inbox2, []);
    expect(newAlerts(s1, s2, inbox2).map((x) => [x.kind, x.machineId, x.sessionID])).toEqual([
      ["question", "forge", "s2"],
    ]);
    expect(newAlerts(s2, s2, inbox2)).toEqual([]);
  });

  it("tells a session that stopped working, keeping machine ids that contain no colon apart", () => {
    const s1 = alertSnapshot({}, [row("s1", "working"), row("s2", "retrying", "forge"), row("s3", "done")]);
    const s2 = alertSnapshot({}, [row("s1", "done"), row("s2", "retrying", "forge"), row("s3", "done")]);
    expect(newAlerts(s1, s2, {})).toEqual([{ kind: "done", machineId: "local", sessionID: "s1", key: "local:s1" }]);
  });

  it("words the end of a turn, and stays quiet when the person stopped it", () => {
    expect(doneWording("done")).toBe("Finished");
    expect(doneWording("failed")).toBe("Failed");
    expect(doneWording("stopped")).toBeNull();
    expect(doneWording("waiting")).toBeNull();
    expect(doneWording(undefined)).toBeNull();
  });
});
