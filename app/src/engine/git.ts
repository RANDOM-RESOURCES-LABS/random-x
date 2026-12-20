// Stateful Git Diff & Commit inspector engine bound to the "Review" lifecycle event.
// Works seamlessly across Desktop (Tauri native git commands), Web dev (/__random/git bridge),
// and remote OpenCode machines (client.vcs.diff with mode: "working" | "committed" + untracked: "files").

import { invoke } from "../platform/ipc";
import { desktop as isDesktop } from "./platform";
import type { Engine } from "./store";

export type GitFileBucket = "staged" | "modified" | "untracked";

export interface GitFileEntry {
  path: string;
  /** Porcelain XY two-char status code (e.g. "M ", " M", "MM", "A ", "D ", "??"). */
  xy: string;
  bucket: GitFileBucket;
  statusLabel: "A" | "M" | "D" | "R" | "U";
  staged: boolean;
  unstaged: boolean;
  additions?: number;
  deletions?: number;
}

export interface GitStatusSnapshot {
  branch: string;
  ahead: number;
  behind: number;
  staged: GitFileEntry[];
  modified: GitFileEntry[];
  untracked: GitFileEntry[];
  stagedCount: number;
  uncommittedCount: number;
  totalAdditions: number;
  totalDeletions: number;
  clean: boolean;
}

export interface GitCommitEntry {
  hash: string;
  shortHash: string;
  author: string;
  relativeTime: string;
  subject: string;
}

export interface NumberedPatchLine {
  kind: "meta" | "hunk" | "add" | "del" | "ctx";
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

function mapCode(ch: string): "A" | "M" | "D" | "R" | "U" {
  if (ch === "A") return "A";
  if (ch === "D") return "D";
  if (ch === "R" || ch === "C") return "R";
  if (ch === "?") return "U";
  return "M";
}

/** Parse `git diff --numstat` output into a map of `path -> { additions, deletions }`. */
export function parseGitNumstat(raw: string): Map<string, { additions: number; deletions: number }> {
  const map = new Map<string, { additions: number; deletions: number }>();
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const add = parts[0] === "-" ? 0 : Number.parseInt(parts[0], 10) || 0;
    const del = parts[1] === "-" ? 0 : Number.parseInt(parts[1], 10) || 0;
    const path = parts.slice(2).join("\t").trim();
    if (path) map.set(path, { additions: add, deletions: del });
  }
  return map;
}

/** Parse `git log --pretty=format:%H%x1f%h%x1f%an%x1f%ar%x1f%s` output into structured commit entries. */
export function parseGitLog(raw: string): GitCommitEntry[] {
  const out: GitCommitEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [hash, shortHash, author, relativeTime, ...rest] = line.split("\x1f");
    if (!hash || !shortHash) continue;
    out.push({
      hash: hash.trim(),
      shortHash: shortHash.trim(),
      author: (author ?? "").trim(),
      relativeTime: (relativeTime ?? "").trim(),
      subject: rest.join(" ").trim(),
    });
  }
  return out;
}

/** Synthesize a standard unified green `+` diff for an untracked file from its text content. */
export function synthesizeAddedPatch(path: string, content: string): string {
  const lines = content.split(/\r?\n/);
  return [
    `diff --git a/${path} b/${path}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${path}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
  ].join("\n");
}

/** Parse unified diff text into line-numbered rows for crisp green/red rendering. */
export function parseNumberedPatchLines(patch: string): NumberedPatchLine[] {
  const out: NumberedPatchLine[] = [];
  let oldNum = 0;
  let newNum = 0;
  const hunkRe = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
  for (const line of patch.split(/\r?\n/)) {
    const hm = hunkRe.exec(line);
    if (hm) {
      oldNum = Number.parseInt(hm[1], 10);
      newNum = Number.parseInt(hm[2], 10);
      out.push({ kind: "hunk", text: line, oldLine: null, newLine: null });
      continue;
    }
    if (
      line.startsWith("diff --git ") ||
      line.startsWith("index ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ") ||
      line.startsWith("new file ") ||
      line.startsWith("deleted file ") ||
      line.startsWith("commit ") ||
      line.startsWith("Author:") ||
      line.startsWith("Date:")
    ) {
      out.push({ kind: "meta", text: line, oldLine: null, newLine: null });
      continue;
    }
    if (line.startsWith("+")) {
      out.push({ kind: "add", text: line, oldLine: null, newLine: newNum > 0 ? newNum++ : null });
      continue;
    }
    if (line.startsWith("-")) {
      out.push({ kind: "del", text: line, oldLine: oldNum > 0 ? oldNum++ : null, newLine: null });
      continue;
    }
    out.push({
      kind: "ctx",
      text: line,
      oldLine: oldNum > 0 ? oldNum++ : null,
      newLine: newNum > 0 ? newNum++ : null,
    });
  }
  return out;
}

/** Parse `git status --porcelain=v1 -b` output into grouped Staged, Modified, and Untracked trees with accurate counters. */
export function parseGitPorcelain(
  raw: string,
  stagedStats?: Map<string, { additions: number; deletions: number }>,
  unstagedStats?: Map<string, { additions: number; deletions: number }>,
): GitStatusSnapshot {
  let branch = "";
  let ahead = 0;
  let behind = 0;
  const staged: GitFileEntry[] = [];
  const modified: GitFileEntry[] = [];
  const untracked: GitFileEntry[] = [];

  for (const line of raw.split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith("## ")) {
      const head = line.slice(3).trim();
      const [branchPart, metaPart] = head.split(" [");
      branch = branchPart
        .split("...")[0]
        .replace(/^No commits yet on /, "")
        .trim();
      if (metaPart) {
        const am = /ahead (\d+)/.exec(metaPart);
        const bm = /behind (\d+)/.exec(metaPart);
        if (am) ahead = Number(am[1]);
        if (bm) behind = Number(bm[1]);
      }
      continue;
    }
    if (line.length < 4) continue;
    const x = line[0];
    const y = line[1];
    const pathPart = line.slice(3).trim();
    const path = pathPart.includes(" -> ") ? pathPart.split(" -> ").pop()!.trim() : pathPart;
    const xy = `${x}${y}`;

    if (xy === "??") {
      untracked.push({ path, xy, bucket: "untracked", statusLabel: "U", staged: false, unstaged: true });
      continue;
    }
    if (x !== " " && x !== "?") {
      const st = stagedStats?.get(path);
      staged.push({
        path,
        xy,
        bucket: "staged",
        statusLabel: mapCode(x),
        staged: true,
        unstaged: y !== " ",
        additions: st?.additions,
        deletions: st?.deletions,
      });
    }
    if (y !== " " && y !== "?") {
      const st = unstagedStats?.get(path);
      modified.push({
        path,
        xy,
        bucket: "modified",
        statusLabel: mapCode(y),
        staged: x !== " ",
        unstaged: true,
        additions: st?.additions,
        deletions: st?.deletions,
      });
    }
  }

  const uniquePaths = new Set([
    ...staged.map((f) => f.path),
    ...modified.map((f) => f.path),
    ...untracked.map((f) => f.path),
  ]);

  let totalAdditions = 0;
  let totalDeletions = 0;
  for (const f of [...staged, ...modified]) {
    totalAdditions += f.additions ?? 0;
    totalDeletions += f.deletions ?? 0;
  }

  return {
    branch,
    ahead,
    behind,
    staged,
    modified,
    untracked,
    stagedCount: staged.length,
    uncommittedCount: uniquePaths.size,
    totalAdditions,
    totalDeletions,
    clean: uniquePaths.size === 0,
  };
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

/** Run git status on desktop via native Tauri command, web dev via `/__random/git`, or remote engine VCS API. */
export async function fetchGitStatus(engine: Engine, machineId: string, directory: string): Promise<GitStatusSnapshot> {
  if (isDesktop() && machineId === "local") {
    const [raw, numstat] = await Promise.all([
      invoke<string>("git_status", { directory }),
      invoke<{ unstaged: string; staged: string }>("git_numstat", { directory }).catch(() => ({
        unstaged: "",
        staged: "",
      })),
    ]);
    return parseGitPorcelain(raw, parseGitNumstat(numstat.staged), parseGitNumstat(numstat.unstaged));
  }
  if (machineId === "local") {
    const dev = await callDevGit<{ porcelain: string; unstagedNumstat: string; stagedNumstat: string }>({
      action: "status",
      directory,
    });
    if (dev && typeof dev.porcelain === "string") {
      return parseGitPorcelain(dev.porcelain, parseGitNumstat(dev.stagedNumstat), parseGitNumstat(dev.unstagedNumstat));
    }
  }
  const c = engine.client(machineId);
  const location = { directory };
  const [info, status, diffs] = await Promise.all([
    c.vcs.get({ location }).catch(() => null),
    c.vcs.status({ location }).catch(() => null),
    c.vcs.diff({ location, mode: "working", untracked: "files" }).catch(() => null),
  ]);
  const branch = info?.data?.branch?.current ?? "";
  const diffByFile = new Map<string, { additions: number; deletions: number }>();
  for (const d of (diffs as { data?: Array<{ file?: string; additions?: number; deletions?: number }> } | null)?.data ??
    []) {
    if (d.file) diffByFile.set(d.file, { additions: d.additions ?? 0, deletions: d.deletions ?? 0 });
  }
  const files = status?.data ?? [];
  const modified: GitFileEntry[] = [];
  const untracked: GitFileEntry[] = [];
  for (const f of files) {
    const rec = f as { file?: string; path?: string; status?: string };
    const p = rec.file ?? rec.path ?? "";
    const stats = diffByFile.get(p);
    if (rec.status === "untracked") {
      untracked.push({
        path: p,
        xy: "??",
        bucket: "untracked",
        statusLabel: "U",
        staged: false,
        unstaged: true,
        additions: stats?.additions,
        deletions: 0,
      });
    } else {
      const statusLabel: "A" | "M" | "D" | "R" | "U" =
        rec.status === "added" ? "A" : rec.status === "deleted" ? "D" : "M";
      modified.push({
        path: p,
        xy: ` ${statusLabel}`,
        bucket: "modified",
        statusLabel,
        staged: false,
        unstaged: true,
        additions: stats?.additions,
        deletions: stats?.deletions,
      });
    }
  }
  let totalAdditions = 0;
  let totalDeletions = 0;
  for (const f of [...modified, ...untracked]) {
    totalAdditions += f.additions ?? 0;
    totalDeletions += f.deletions ?? 0;
  }
  const totalCount = modified.length + untracked.length;
  return {
    branch,
    ahead: 0,
    behind: 0,
    staged: [],
    modified,
    untracked,
    stagedCount: 0,
    uncommittedCount: totalCount,
    totalAdditions,
    totalDeletions,
    clean: totalCount === 0,
  };
}

export async function fetchGitFileDiff(
  engine: Engine,
  machineId: string,
  directory: string,
  path: string,
  staged: boolean,
): Promise<string> {
  if (isDesktop() && machineId === "local") {
    return invoke<string>("git_diff_file", { directory, path, staged });
  }
  if (machineId === "local") {
    const dev = await callDevGit<{ patch: string }>({ action: "diff", directory, path, staged });
    if (dev && typeof dev.patch === "string") return dev.patch;
  }
  const c = engine.client(machineId);
  const res = await c.vcs.diff({ location: { directory }, mode: "working", untracked: "files" }).catch(() => null);
  const list = (res as { data?: Array<{ file?: string; patch?: string }> } | null)?.data ?? [];
  const hit = list.find((d) => d.file === path)?.patch ?? "";
  if (hit.trim()) return hit;
  // Fallback for untracked files when remote vcs.diff does not include patch text.
  const bytes = await c.file.read({ location: { directory }, path }).catch(() => null);
  if (bytes) {
    return synthesizeAddedPatch(path, new TextDecoder().decode(bytes));
  }
  return "";
}

export async function fetchGitLog(
  _engine: Engine,
  machineId: string,
  directory: string,
  limit = 25,
): Promise<GitCommitEntry[]> {
  if (isDesktop() && machineId === "local") {
    const raw = await invoke<string>("git_log", { directory, limit });
    return parseGitLog(raw);
  }
  if (machineId === "local") {
    const dev = await callDevGit<{ raw: string }>({ action: "log", directory, limit });
    if (dev && typeof dev.raw === "string") return parseGitLog(dev.raw);
  }
  return [];
}

export async function fetchGitCommitDiff(
  engine: Engine,
  machineId: string,
  directory: string,
  sha: string,
): Promise<string> {
  if (isDesktop() && machineId === "local") {
    return invoke<string>("git_commit_diff", { directory, sha });
  }
  if (machineId === "local") {
    const dev = await callDevGit<{ patch: string }>({ action: "show", directory, sha });
    if (dev && typeof dev.patch === "string") return dev.patch;
  }
  const c = engine.client(machineId);
  const res = await c.vcs.diff({ location: { directory }, mode: "committed" }).catch(() => null);
  const list = (res as { data?: Array<{ file?: string; patch?: string }> } | null)?.data ?? [];
  return list.map((d) => d.patch ?? "").join("\n");
}

export async function stageGitFiles(
  engine: Engine,
  machineId: string,
  directory: string,
  paths: string[],
): Promise<void> {
  await engine.hooks.runWithHooks("git.mutation", { machineId, directory, target: paths.join(", ") }, async () => {
    if (isDesktop() && machineId === "local") {
      await invoke("git_stage_files", { directory, paths });
    } else if (machineId === "local" && (await callDevGit<{ ok: boolean }>({ action: "stage", directory, paths }))) {
      // staged via dev bridge
    } else {
      const quoted = paths.map((p) => JSON.stringify(p)).join(" ");
      await engine
        .client(machineId)
        .shell.create({ location: { directory }, cwd: directory, command: `git add -- ${quoted}` });
    }
    engine.sync.bump("git", paths[0]);
    return { result: undefined };
  });
}

export async function unstageGitFiles(
  engine: Engine,
  machineId: string,
  directory: string,
  paths: string[],
): Promise<void> {
  await engine.hooks.runWithHooks("git.mutation", { machineId, directory, target: paths.join(", ") }, async () => {
    if (isDesktop() && machineId === "local") {
      await invoke("git_unstage_files", { directory, paths });
    } else if (machineId === "local" && (await callDevGit<{ ok: boolean }>({ action: "unstage", directory, paths }))) {
      // unstaged via dev bridge
    } else {
      const quoted = paths.map((p) => JSON.stringify(p)).join(" ");
      await engine
        .client(machineId)
        .shell.create({ location: { directory }, cwd: directory, command: `git reset HEAD -- ${quoted}` });
    }
    engine.sync.bump("git", paths[0]);
    return { result: undefined };
  });
}

export async function discardGitFile(
  engine: Engine,
  machineId: string,
  directory: string,
  path: string,
  untracked: boolean,
): Promise<void> {
  await engine.hooks.runWithHooks("git.mutation", { machineId, directory, target: path }, async () => {
    if (isDesktop() && machineId === "local") {
      await invoke("git_discard_file", { directory, path, untracked });
    } else if (
      machineId === "local" &&
      (await callDevGit<{ ok: boolean }>({ action: "discard", directory, path, untracked }))
    ) {
      // discarded via dev bridge
    } else {
      const cmd = untracked ? `git clean -f -- ${JSON.stringify(path)}` : `git checkout -- ${JSON.stringify(path)}`;
      await engine.client(machineId).shell.create({ location: { directory }, cwd: directory, command: cmd });
    }
    engine.sync.bump("git", path);
    return { result: undefined };
  });
}

export async function commitGitStaged(
  engine: Engine,
  machineId: string,
  directory: string,
  message: string,
): Promise<string> {
  const clean = message.trim();
  if (!clean) throw new Error("Enter a commit message first.");
  const { result } = await engine.hooks.runWithHooks(
    "git.mutation",
    { machineId, directory, target: "commit" },
    async () => {
      let out: string;
      if (isDesktop() && machineId === "local") {
        out = await invoke<string>("git_commit", { directory, message: clean });
      } else if (machineId === "local") {
        const dev = await callDevGit<{ output: string }>({ action: "commit", directory, message: clean });
        if (dev && typeof dev.output === "string") {
          out = dev.output;
        } else {
          await engine.client(machineId).shell.create({
            location: { directory },
            cwd: directory,
            command: `git commit -m ${JSON.stringify(clean)}`,
          });
          out = "Committed staged changes.";
        }
      } else {
        await engine
          .client(machineId)
          .shell.create({ location: { directory }, cwd: directory, command: `git commit -m ${JSON.stringify(clean)}` });
        out = "Committed staged changes.";
      }
      engine.sync.bump("git");
      return { result: out };
    },
  );
  return result;
}
