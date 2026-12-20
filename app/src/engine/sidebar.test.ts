import { describe, expect, it } from "vitest";
import {
  autoArchiveCandidates,
  dateBucket,
  isUnread,
  lastActivity,
  MARKS_KEY,
  searchRows,
  sessionDot,
  sessionMarks,
  sidebarSections,
  sortRows,
  withMarks,
  type SessionRow,
  type SessionState,
} from "./sessions";
import type { SessionInfo } from "./types";

const NOW = new Date(2026, 11, 11, 15, 0, 0).getTime();
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

function session(
  id: string,
  over: Omit<Partial<SessionInfo>, "time"> & { time?: Partial<SessionInfo["time"]> } = {},
): SessionInfo {
  const { time, ...rest } = over;
  return {
    id,
    projectID: "p",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    location: { directory: "/a" },
    ...rest,
    time: { created: NOW - HOUR, updated: NOW - HOUR, ...time },
  } as unknown as SessionInfo;
}

function row(
  id: string,
  opts: {
    state?: SessionState;
    dir?: string;
    machine?: string;
    updated?: number;
    created?: number;
    title?: string;
    marks?: Record<string, boolean | number>;
  } = {},
): SessionRow {
  return {
    machineId: opts.machine ?? "local",
    directory: opts.dir ?? "/code/a",
    state: opts.state ?? "done",
    session: session(id, {
      title: opts.title ?? id,
      metadata: opts.marks ? { [MARKS_KEY]: opts.marks } : undefined,
      time: { updated: opts.updated ?? NOW - HOUR, created: opts.created ?? NOW - 2 * HOUR },
    }),
  };
}

const opts = {
  groupBy: "folder" as const,
  sortBy: "updated" as const,
  now: NOW,
  machineName: (id: string) => id.toUpperCase(),
  manyMachines: false,
};

describe("session marks in the engine's metadata", () => {
  it("reads marks and ignores anything malformed", () => {
    expect(sessionMarks(session("a"))).toEqual({
      pinned: false,
      starred: false,
      unread: false,
      completedAt: 0,
      section: "",
      order: 0,
      extraFolders: [],
      parentId: "",
    });
    expect(
      sessionMarks(session("a", { metadata: { [MARKS_KEY]: { pinned: true, starred: "yes", completedAt: 5 } } })),
    ).toEqual({
      pinned: true,
      starred: false,
      unread: false,
      completedAt: 5,
      section: "",
      order: 0,
      extraFolders: [],
      parentId: "",
    });
    expect(sessionMarks(session("a", { metadata: { [MARKS_KEY]: [1, 2] } }))).toMatchObject({ pinned: false });
  });

  it("keeps other apps' metadata and drops the key when no mark is left", () => {
    const meta = withMarks({ other: { x: 1 } }, { pinned: true });
    expect(meta).toEqual({ other: { x: 1 }, [MARKS_KEY]: { pinned: true } });
    const off = withMarks(meta, { pinned: false });
    expect(off).toEqual({ other: { x: 1 } });
    const nested = withMarks(undefined, { parentId: "parent-1" });
    expect(nested).toEqual({ [MARKS_KEY]: { parentId: "parent-1" } });
    expect(withMarks(nested, { parentId: "" })).toEqual({});
    expect(withMarks(undefined, { starred: true, completedAt: 9 })).toEqual({
      [MARKS_KEY]: { starred: true, completedAt: 9 },
    });
  });
});

describe("unread and the sidebar dot", () => {
  it("is unread when a turn ended after the person last looked", () => {
    expect(isUnread(session("a", { time: { idle: 10, viewed: 5 } }))).toBe(true);
    expect(isUnread(session("a", { time: { idle: 10, viewed: 10 } }))).toBe(false);
    expect(isUnread(session("a"))).toBe(false);
  });
  it("follows the person's own marks", () => {
    expect(isUnread(session("a", { metadata: { [MARKS_KEY]: { unread: true } }, time: { idle: 1, viewed: 9 } }))).toBe(
      true,
    );
    expect(isUnread(session("a", { metadata: { [MARKS_KEY]: { completedAt: 20 } }, time: { idle: 10 } }))).toBe(false);
  });
  it("shows the most urgent dot", () => {
    const unread = session("a", { time: { idle: 10, viewed: 0 } });
    expect(sessionDot({ session: unread, state: "waiting" })).toBe("waiting");
    expect(sessionDot({ session: unread, state: "retrying" })).toBe("working");
    expect(sessionDot({ session: unread, state: "failed" })).toBe("failed");
    expect(sessionDot({ session: unread, state: "done" })).toBe("unread");
    expect(sessionDot({ session: session("b"), state: "done" })).toBeNull();
    const cleared = session("c", { metadata: { [MARKS_KEY]: { completedAt: 50 } }, time: { idle: 10, updated: 10 } });
    expect(sessionDot({ session: cleared, state: "failed" })).toBeNull();
  });
});

describe("sidebarSections", () => {
  it("puts pinned first, then starred (a pinned star stays pinned), then groups", () => {
    const s = sidebarSections(
      [row("p", { marks: { pinned: true, starred: true } }), row("s", { marks: { starred: true } }), row("r")],
      opts,
    );
    expect(s.pinned.map((r) => r.session.id)).toEqual(["p"]);
    expect(s.starred.map((r) => r.session.id)).toEqual(["s"]);
    expect(s.groups.map((g) => g.rows.map((r) => r.session.id))).toEqual([["r"]]);
  });

  it("groups by project, newest project first, with the machine when there are several", () => {
    const rows = [
      row("a1", { dir: "/code/a", updated: NOW - 5 * HOUR }),
      row("b1", { dir: "/code/b", updated: NOW - HOUR }),
      row("a2", { dir: "/code/a", updated: NOW - 2 * HOUR }),
      row("f1", { dir: "/code/a", machine: "forge", updated: NOW - 3 * HOUR }),
    ];
    const s = sidebarSections(rows, { ...opts, manyMachines: true });
    expect(s.groups.map((g) => g.label)).toEqual(["b · LOCAL", "a · LOCAL", "a · FORGE"]);
    expect(s.groups[1].rows.map((r) => r.session.id)).toEqual(["a2", "a1"]);
  });

  it("groups by date in calendar order and by status in urgency order", () => {
    const rows = [
      row("old", { updated: NOW - 40 * DAY }),
      row("today", { updated: NOW - HOUR, state: "waiting" }),
      row("yday", { updated: NOW - 20 * HOUR, state: "retrying" }),
      row("week", { updated: NOW - 3 * DAY, state: "failed" }),
    ];
    expect(sidebarSections(rows, { ...opts, groupBy: "date" }).groups.map((g) => g.label)).toEqual([
      "Today",
      "Yesterday",
      "Previous 7 days",
      "Older",
    ]);
    expect(sidebarSections(rows, { ...opts, groupBy: "status" }).groups.map((g) => g.label)).toEqual([
      "Needs you",
      "Working",
      "Failed",
      "Done",
    ]);
    expect(sidebarSections(rows, { ...opts, groupBy: "none" }).groups.map((g) => g.rows.length)).toEqual([4]);
    expect(sidebarSections(rows, { ...opts, groupBy: "machine" }).groups.map((g) => g.label)).toEqual(["LOCAL"]);
  });

  it("sorts by name, creation or last update", () => {
    const rows = [
      row("x", { title: "beta", created: 3, updated: 1 }),
      row("y", { title: "Alpha", created: 1, updated: 3 }),
      row("z", { title: "gamma", created: 2, updated: 2 }),
    ];
    expect(sortRows(rows, "name").map((r) => r.session.id)).toEqual(["y", "x", "z"]);
    expect(sortRows(rows, "created").map((r) => r.session.id)).toEqual(["x", "z", "y"]);
    expect(sortRows(rows, "updated").map((r) => r.session.id)).toEqual(["y", "z", "x"]);
  });
});

describe("lastActivity", () => {
  it("ignores an engine update that only came from looking at or marking a session", () => {
    const looked = session("looked", { time: { updated: NOW, idle: NOW - 5 * HOUR, busy: NOW - 6 * HOUR } });
    const worked = session("worked", { time: { updated: NOW - HOUR, idle: NOW - HOUR } });
    expect(lastActivity(looked)).toBe(NOW - 5 * HOUR);
    const rows = [looked, worked].map((s) => ({ machineId: "m", session: s, state: "done" as const, directory: "/a" }));
    expect(sortRows(rows, "updated").map((r) => r.session.id)).toEqual(["worked", "looked"]);
    expect(lastActivity(session("new", { time: { updated: 7 } }))).toBe(7);
  });
});

describe("dateBucket", () => {
  it("uses the local calendar day", () => {
    const midnight = new Date(2026, 11, 11, 0, 0, 0).getTime();
    expect(dateBucket(midnight, NOW).label).toBe("Today");
    expect(dateBucket(midnight - 1, NOW).label).toBe("Yesterday");
    expect(dateBucket(midnight - 6 * DAY, NOW).label).toBe("Previous 7 days");
    expect(dateBucket(midnight - 20 * DAY, NOW).label).toBe("Previous 30 days");
    expect(dateBucket(midnight - 31 * DAY, NOW).label).toBe("Older");
  });
});

describe("searchRows", () => {
  const rows = [
    row("1", { title: "Fix the café login", dir: "/code/shop" }),
    row("2", { title: "Write docs", dir: "/code/shop", machine: "worker" }),
    row("3", { title: "Login page", dir: "/code/blog" }),
  ];
  const name = (id: string) => (id === "worker" ? "Home worker" : "This computer");
  it("matches every word in title, folder or machine, accents and case ignored", () => {
    expect(searchRows(rows, "CAFE login", name).map((r) => r.session.id)).toEqual(["1"]);
    expect(
      searchRows(rows, "login", name)
        .map((r) => r.session.id)
        .sort(),
    ).toEqual(["1", "3"]);
    expect(searchRows(rows, "shop worker", name).map((r) => r.session.id)).toEqual(["2"]);
    expect(searchRows(rows, "   ", name)).toEqual([]);
  });
});

describe("autoArchiveCandidates", () => {
  it("archives only idle, unpinned sessions that are not working or waiting, oldest first", () => {
    const rows = [
      row("old-done", { updated: NOW - 10 * DAY }),
      row("older-failed", { updated: NOW - 20 * DAY, state: "failed" }),
      row("recent", { updated: NOW - 2 * DAY }),
      row("old-pinned", { updated: NOW - 30 * DAY, marks: { pinned: true } }),
      row("old-waiting", { updated: NOW - 30 * DAY, state: "waiting" }),
      row("old-working", { updated: NOW - 30 * DAY, state: "working" }),
    ];
    expect(autoArchiveCandidates(rows, 7, NOW).map((r) => r.session.id)).toEqual(["older-failed", "old-done"]);
    expect(autoArchiveCandidates(rows, 0, NOW)).toEqual([]);
  });
  it("takes at most 50 in one pass", () => {
    const many = Array.from({ length: 80 }, (_, i) => row(`s${i}`, { updated: NOW - (40 + i) * DAY }));
    expect(autoArchiveCandidates(many, 30, NOW)).toHaveLength(50);
  });
});
