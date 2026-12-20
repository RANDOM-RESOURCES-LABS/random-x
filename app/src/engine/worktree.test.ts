import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, describe, expect, it } from "vitest";
import type { Engine } from "./store";
import { createWorktree, listWorktrees, parseWorktreeList, worktreePath, worktreeSlug } from "./worktree";

describe("worktree slug & path", () => {
  it("slugs a branch name into a folder-safe slug", () => {
    expect(worktreeSlug("fix-typo")).toBe("fix-typo");
    expect(worktreeSlug("Feature/long branch name!")).toBe("feature-long-branch-name");
    expect(worktreeSlug("a b__c")).toBe("a-b-c");
    expect(worktreeSlug("")).toBe("worktree");
    expect(worktreeSlug("a".repeat(100))).toHaveLength(60);
  });

  it("builds a worktree path inside the project", () => {
    expect(worktreePath("/repo", "fix-typo")).toBe("/repo/.random/worktrees/fix-typo");
    expect(worktreePath("C:\\repo", "fix-typo")).toBe("C:\\repo\\.random\\worktrees\\fix-typo");
  });
});

describe("parseWorktreeList", () => {
  const machineId = "local";
  const directory = "/repo";

  it("parses several worktree blocks", () => {
    const raw = [
      "worktree /repo",
      "HEAD abc123",
      "branch refs/heads/main",
      "",
      "worktree /repo/.random/worktrees/fix-typo",
      "HEAD def456",
      "branch refs/heads/fix-typo",
      "",
      "worktree /repo/.random/worktrees/feature-x",
      "HEAD fedcba",
      "branch refs/heads/feature-x",
    ].join("\n");
    const out = parseWorktreeList(raw, machineId, directory);
    expect(out.map((w) => `${w.branch}@${w.path}`)).toEqual([
      "fix-typo@/repo/.random/worktrees/fix-typo",
      "feature-x@/repo/.random/worktrees/feature-x",
    ]);
    for (const w of out) {
      expect(w.machineId).toBe(machineId);
      expect(w.directory).toBe(directory);
    }
  });

  it("skips the main worktree and blocks without a branch", () => {
    const raw = [
      "worktree /repo",
      "HEAD abc123",
      "branch refs/heads/main",
      "",
      "worktree /repo/.random/worktrees/detached",
      "HEAD deadbeef",
    ].join("\n");
    const out = parseWorktreeList(raw, machineId, directory);
    expect(out).toEqual([]);
  });

  it("handles empty output", () => {
    expect(parseWorktreeList("", machineId, directory)).toEqual([]);
  });
});

describe("desktop worktrees", () => {
  const g = globalThis as { isTauri?: boolean };
  afterEach(() => {
    clearMocks();
    delete g.isTauri;
  });

  it("lists the app's worktree records and creates one from the returned record", async () => {
    g.isTauri = true;
    const calls: string[] = [];
    mockIPC((cmd) => {
      calls.push(cmd);
      if (cmd === "git_worktree_list")
        return [
          {
            path: "/repo/.random/worktrees/fix",
            branch: "refs/heads/fix",
            head: "abc1234def",
            changes: 2,
            ahead: 1,
          },
        ];
      if (cmd === "git_worktree_add")
        return {
          path: "/repo/.random/worktrees/new-one",
          branch: "refs/heads/new-one",
          head: "x",
          changes: 0,
          ahead: 0,
        };
      return null;
    });
    const engine = {} as Engine;
    const list = await listWorktrees(engine, "local", "/repo");
    expect(list).toEqual([
      {
        path: "/repo/.random/worktrees/fix",
        branch: "fix",
        head: "abc1234def",
        machineId: "local",
        directory: "/repo",
        changes: 2,
        ahead: 1,
      },
    ]);
    expect(await createWorktree(engine, "local", "/repo", "new-one")).toEqual({
      path: "/repo/.random/worktrees/new-one",
      branch: "new-one",
    });
    expect(calls).toEqual(["git_worktree_list", "git_worktree_add"]);
  });
});
