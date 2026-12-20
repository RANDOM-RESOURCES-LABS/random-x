// Parallel sessions in git worktrees (G5) + named workspaces (G17).
//
// A worktree is a sibling checkout of the same git repo, so several agents can work
// on one project without stepping on each other. The app can create one, merge its
// changes back into the main branch, or discard it (delete the worktree + branch).
//
// Worktree paths live inside the project folder under `.random/worktrees/<slug>` so
// they are never committed and stay out of git's way.

import { invoke } from "../platform/ipc";
import { desktop as isDesktop } from "./platform";
import type { Engine } from "./store";

export interface WorktreeRef {
  /** Absolute path of the worktree on the machine. */
  path: string;
  /** Short branch name, e.g. "random-fix-typo". */
  branch: string;
  /** Short HEAD hash of the worktree. */
  head: string;
  /** The machine the worktree belongs to. */
  machineId: string;
  /** The project directory the worktree was branched from. */
  directory: string;
  /** Files changed and not committed yet (desktop only). */
  changes?: number;
  /** Commits on the branch that the project's current branch does not have (desktop only). */
  ahead?: number;
}

/** What the desktop app's `git_worktree_list` / `git_worktree_add` return. */
interface NativeWorktreeInfo {
  path: string;
  branch: string;
  head: string;
  changes: number;
  ahead: number;
}

function fromNative(w: NativeWorktreeInfo, machineId: string, directory: string): WorktreeRef {
  return {
    path: w.path,
    branch: shortBranch(w.branch),
    head: w.head,
    machineId,
    directory,
    changes: w.changes,
    ahead: w.ahead,
  };
}

export interface WorktreeCreated {
  path: string;
  branch: string;
}

/** A slug for a worktree folder: lowercase, runs of non-alphanumerics -> one dash. */
export function worktreeSlug(branch: string): string {
  return (
    branch
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 60) || "worktree"
  );
}

/** Where one worktree for a branch lives inside its project: <dir>/.random/worktrees/<slug>. */
export function worktreePath(directory: string, branch: string): string {
  const sep = directory.includes("\\") && !directory.includes("/") ? "\\" : "/";
  return `${directory.replace(/[\\/]+$/, "")}${sep}.random${sep}worktrees${sep}${worktreeSlug(branch)}`;
}

async function callDevGit<T>(payload: Record<string, unknown>): Promise<T | null> {
  if (typeof fetch !== "function") return null;
  try {
    const res = await fetch("/__random/git", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

/** List the worktrees of a project (desktop via Tauri, web dev via the /__random/git bridge). */
export async function listWorktrees(engine: Engine, machineId: string, directory: string): Promise<WorktreeRef[]> {
  if (isDesktop() && machineId === "local") {
    const list = await invoke<NativeWorktreeInfo[]>("git_worktree_list", { directory });
    return list.map((w) => fromNative(w, machineId, directory));
  }
  if (machineId === "local") {
    const dev = await callDevGit<{ raw: string }>({ action: "worktree-list", directory });
    if (dev && typeof dev.raw === "string") return parseWorktreeList(dev.raw, machineId, directory);
  }
  const c = engine.client(machineId);
  const [info, branches] = await Promise.all([
    c.vcs.get({ location: { directory } }).catch(() => null),
    c.vcs.branch.list({ location: { directory } }).catch(() => ({ data: [] as string[] })),
  ]);
  const current = info?.data?.branch?.current ?? "";
  const list = (branches as { data?: string[] } | null)?.data ?? [];
  return list
    .filter((b) => b !== current)
    .map((b) => shortBranch(b))
    .map((b) => ({ path: worktreePath(directory, b), branch: b, head: "", machineId, directory }));
}

function shortBranch(ref: string): string {
  return ref.replace(/^refs\/heads\//, "");
}

/** Parse `git worktree list --porcelain` output into worktree refs. */
export function parseWorktreeList(raw: string, machineId: string, directory: string): WorktreeRef[] {
  const collected: { path: string; branch: string; head: string }[] = [];
  let cur: { path: string; branch: string; head: string } | null = null;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trimEnd();
    if (!trimmed) {
      if (cur) collected.push(cur);
      cur = null;
      continue;
    }
    if (trimmed.startsWith("worktree ")) {
      cur = { path: trimmed.slice("worktree ".length).trim(), branch: "", head: "" };
      continue;
    }
    if (!cur) continue;
    if (trimmed.startsWith("HEAD ")) cur.head = trimmed.slice("HEAD ".length).trim();
    else if (trimmed.startsWith("branch ")) cur.branch = trimmed.slice("branch ".length).trim();
  }
  if (cur) collected.push(cur);
  return collected
    .filter((w) => w.branch && w.path !== directory)
    .map((w) => ({
      path: w.path,
      branch: shortBranch(w.branch),
      head: w.head,
      machineId,
      directory,
    }));
}

/** Create a worktree + a new branch for a parallel session. Returns the new branch + path. */
export async function createWorktree(
  engine: Engine,
  machineId: string,
  directory: string,
  branch: string,
): Promise<WorktreeCreated> {
  const clean = branch.trim();
  if (!clean) throw new Error("Give the worktree a branch name.");
  const path = worktreePath(directory, clean);
  if (isDesktop() && machineId === "local") {
    const made = await invoke<NativeWorktreeInfo>("git_worktree_add", { directory, branch: clean, worktreePath: path });
    return { path: made.path, branch: shortBranch(made.branch) };
  }
  if (machineId === "local") {
    const ok = await callDevGit<{ ok: boolean }>({
      action: "worktree-add",
      directory,
      branch: clean,
      worktreePath: path,
    });
    if (!ok) throw new Error("The worktree could not be created.");
    return { path, branch: clean };
  }
  await engine.client(machineId).shell.create({
    location: { directory },
    cwd: directory,
    command: `git worktree add ${JSON.stringify(path)} -b ${JSON.stringify(clean)}`,
  });
  return { path, branch: clean };
}

/** Merge a worktree's branch into the project's current branch, then delete the worktree + branch. */
export async function mergeWorktree(
  engine: Engine,
  machineId: string,
  directory: string,
  worktree: WorktreeRef,
): Promise<void> {
  const { branch, path } = worktree;
  const clean = branch.trim();
  if (!clean) throw new Error("Nothing to merge.");
  if (isDesktop() && machineId === "local") {
    await invoke<void>("git_worktree_merge", {
      directory,
      branch: clean,
      worktreePath: path,
    });
    return;
  }
  if (machineId === "local") {
    const dev = await callDevGit<{ ok: boolean }>({
      action: "worktree-merge",
      directory,
      branch: clean,
      worktreePath: path,
    });
    if (!dev) throw new Error("The worktree could not be merged.");
  } else {
    await engine.client(machineId).shell.create({
      location: { directory },
      cwd: directory,
      command: `git -C ${JSON.stringify(directory)} merge --no-ff ${JSON.stringify(clean)}`,
    });
  }
  await discardWorktree(engine, machineId, directory, worktree, true);
}

/** Delete a worktree (and optionally its branch). */
export async function discardWorktree(
  engine: Engine,
  machineId: string,
  directory: string,
  worktree: WorktreeRef,
  deleteBranch = false,
): Promise<void> {
  const { path, branch } = worktree;
  const clean = branch.trim();
  if (isDesktop() && machineId === "local") {
    await invoke<void>("git_worktree_remove", {
      directory,
      worktreePath: path,
      force: deleteBranch,
      branch: deleteBranch ? clean : undefined,
    });
    return;
  }
  if (machineId === "local") {
    const ok = await callDevGit<{ ok: boolean }>({
      action: "worktree-remove",
      directory,
      worktreePath: path,
      force: deleteBranch,
      branch: deleteBranch ? clean : undefined,
    });
    if (!ok) throw new Error("The worktree could not be removed.");
    return;
  }
  await engine.client(machineId).shell.create({
    location: { directory },
    cwd: directory,
    command: `git worktree remove --force ${JSON.stringify(path)}`,
  });
  if (deleteBranch && clean) {
    try {
      await engine.client(machineId).shell.create({
        location: { directory },
        cwd: directory,
        command: `git branch -D ${JSON.stringify(clean)}`,
      });
    } catch {
      // The branch may already be gone or checked out elsewhere; the worktree is
      // already removed, so do not fail the discard for it.
    }
  }
}
