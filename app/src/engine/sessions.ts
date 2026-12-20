// Pure helpers for turning engine data into what people see: session state, marks, groups, project names, times.
// No engine calls here, so all of it is unit-tested.

import type { SessionInfo, SessionStatus } from "./types";
import type { ThinkingDisplay } from "../settings/settings";

export type SessionState = "working" | "retrying" | "waiting" | "done" | "failed" | "stopped" | "new";

export function sessionState(s: SessionInfo, status: SessionStatus | undefined, waiting: boolean): SessionState {
  if (waiting) return "waiting";
  if (status?.type === "busy") return "working";
  if (status?.type === "retry") return "retrying";
  if (s.outcome === "succeeded") return "done";
  if (s.outcome === "failed") return "failed";
  if (s.outcome === "interrupted") return "stopped";
  return "new";
}

export const STATE_LABEL: Record<SessionState, string> = {
  working: "Working",
  retrying: "Retrying",
  waiting: "Needs you",
  done: "Done",
  failed: "Failed",
  stopped: "Stopped",
  new: "Not started",
};

/** Last folder name of a path, for people ("/Users/alex/projects/My Project" -> "My Project"). */
/**
 * Sessions started with "No folder" work in a scratch folder of their own on that machine (the engine always needs
 * one): ~/.random/scratch/<when>. Screens call these "No folder".
 */
export const SCRATCH_SEGMENT = "/.random/scratch/";

export function isScratch(path: string | undefined): boolean {
  return !!path && path.replace(/\\/g, "/").includes(SCRATCH_SEGMENT);
}

/** A new scratch folder's path under a machine's home, named by the local time ("2026-12-11-1742-08"). */
export function scratchPath(home: string, now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const slug = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}-${p(now.getSeconds())}`;
  return `${home.replace(/[\\/]+$/, "")}${SCRATCH_SEGMENT}${slug}`;
}

/** README RANDOM writes into every scratch folder; a folder holding only this file has nothing of the person's. */
export const SCRATCH_NOTE = "README.md";

const SCRATCH_TAIL = /\/\.random\/scratch\/\d{4}-\d{2}-\d{2}-\d{4}-\d{2}$/;

/**
 * The command that removes one scratch folder on a machine, or null when the path is not exactly a scratch folder
 * made by scratchPath under that machine's home (anything else is never removed). POSIX homes use rm; Windows homes
 * use PowerShell, which every Windows shell can start.
 */
export function scratchRemovalCommand(home: string, directory: string): string | null {
  const base = home.replace(/[\\/]+$/, "");
  if (!base || (!directory.startsWith(`${base}/`) && !directory.startsWith(`${base}\\`))) return null;
  if (!SCRATCH_TAIL.test(directory.slice(base.length).replace(/\\/g, "/"))) return null;
  if (/["`$\n\r\0]/.test(directory)) return null;
  const single = (s: string, escaped: string) => `'${s.replace(/'/g, escaped)}'`;
  if (/^[a-z]:[\\/]/i.test(base))
    return `powershell -NoProfile -NonInteractive -Command "Remove-Item -LiteralPath ${single(directory, "''")} -Recurse -Force"`;
  if (!base.startsWith("/")) return null;
  return `rm -rf -- ${single(directory, `'\\''`)}`;
}

// ---------- Folders left out of lists (temporary folders, test runs) ----------

export interface HiddenFolderRules {
  /** Leave out the system's temporary folders. */
  temp: boolean;
  /** The person's own list; "~/x" means x under any user's home folder. */
  folders: string[];
}

const TEMP_FOLDERS = [
  /^\/tmp(\/|$)/,
  /^\/private\/tmp(\/|$)/,
  /^\/var\/tmp(\/|$)/,
  /^\/private\/var\/tmp(\/|$)/,
  /^\/var\/folders\//,
  /^\/private\/var\/folders\//,
  /^[a-z]:\/users\/[^/]+\/appdata\/local\/temp(\/|$)/i,
  /^[a-z]:\/windows\/temp(\/|$)/i,
];
const HOME_PREFIX = /^(\/Users\/[^/]+|\/home\/[^/]+|\/root|[a-z]:\/users\/[^/]+)(\/.*)?$/i;

const slashes = (p: string) => p.replace(/\\/g, "/").replace(/(.)\/+$/, "$1");

function sameOrUnder(path: string, base: string, ignoreCase: boolean): boolean {
  const a = ignoreCase ? path.toLowerCase() : path;
  const b = ignoreCase ? base.toLowerCase() : base;
  return a === b || a.startsWith(b.endsWith("/") ? b : `${b}/`);
}

/** Whether a folder is the system's temporary folder or one the person chose to hide (or inside one). */
export function inHiddenFolder(directory: string | undefined, rules: HiddenFolderRules): boolean {
  if (!directory) return false;
  const dir = slashes(directory);
  if (rules.temp && TEMP_FOLDERS.some((re) => re.test(dir))) return true;
  const ignoreCase = /^[a-z]:\//i.test(dir);
  return rules.folders.some((raw) => {
    const f = slashes(raw.trim());
    if (!f) return false;
    if (f === "~" || f.startsWith("~/")) {
      const m = HOME_PREFIX.exec(dir);
      return !!m && sameOrUnder(m[2] ?? "/", f.slice(1) || "/", ignoreCase);
    }
    return sameOrUnder(dir, f, ignoreCase);
  });
}

/** The chat's own scratch folder (not a folder made inside it, which has a name of its own). */
const SCRATCH_ROOT = /\/\.random\/scratch(\/[^/]+)?\/?$/;

export function folderName(path: string | undefined): string {
  if (!path || SCRATCH_ROOT.test(path.replace(/\\/g, "/"))) return "No folder";
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

export function sessionDirectory(s: SessionInfo): string | undefined {
  const loc = (s as SessionInfo & { location?: { directory?: string } }).location;
  return loc?.directory;
}

/**
 * When the session last did something: its last turn started or ended. The engine's own "updated" time also moves
 * when a session is only looked at, renamed or marked, which would reorder lists for no reason.
 */
export function lastActivity(s: Pick<SessionInfo, "time">): number {
  return Math.max(s.time.idle ?? 0, s.time.busy ?? 0) || s.time.updated || s.time.created;
}

export function sessionTitle(s: SessionInfo): string {
  return s.title?.trim() || "Untitled session";
}

/** "just now", "5 min ago", "3 h ago", "yesterday", "4 days ago", then the date. */
export function timeAgo(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d === 1) return "yesterday";
  if (d < 7) return `${d} days ago`;
  return new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

/** Tokens in short form: 950, 12.4k, 3.1M. */
export function shortNumber(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

export function totalTokens(s: SessionInfo): number {
  const t = s.tokens;
  return (t?.input ?? 0) + (t?.output ?? 0) + (t?.reasoning ?? 0);
}

/** "12.4k in · 3.1k out · 900 thinking · 80k from cache", for a tooltip. */
export function tokenDetail(s: SessionInfo): string {
  const t = s.tokens;
  if (!t) return "";
  const parts = [
    `${shortNumber(t.input ?? 0)} in`,
    `${shortNumber(t.output ?? 0)} out`,
    t.reasoning ? `${shortNumber(t.reasoning)} thinking` : "",
    t.cache?.read ? `${shortNumber(t.cache.read)} from cache` : "",
  ];
  return parts.filter(Boolean).join(" · ");
}

/** Plain words for a permission the engine asks for. */
export function permissionSentence(action: string, resources: string[]): string {
  const what = resources.filter(Boolean).slice(0, 3).join(", ");
  const verbs: Record<string, string> = {
    shell: "run a command",
    edit: "change files",
    write: "write files",
    read: "read files",
    webfetch: "open a web page",
    websearch: "search the web",
    external_directory: "work outside the project folder",
    task: "start another agent",
    question: "ask you a question",
  };
  const verb = verbs[action] ?? `use "${action}"`;
  return what ? `wants to ${verb}: ${what}` : `wants to ${verb}`;
}

/** The short question a permission card asks, e.g. "Run this command?". */
export function permissionQuestion(action: string, count: number): string {
  const many = count > 1;
  const questions: Record<string, string> = {
    shell: many ? "Run these commands?" : "Run this command?",
    bash: many ? "Run these commands?" : "Run this command?",
    edit: many ? "Change these files?" : "Change this file?",
    write: many ? "Write these files?" : "Write this file?",
    read: many ? "Read these files?" : "Read this file?",
    webfetch: "Open this web page?",
    websearch: "Search the web?",
    external_directory: "Work outside the project folder?",
    task: "Start another agent?",
  };
  return questions[action] ?? `Allow "${action}"?`;
}

// ---------- Sessions page: which sessions to show ----------

export type SessionFilter = "all" | "project" | "waiting";

export interface ProjectRef {
  machineId: string;
  directory: string;
}

export interface SessionRow {
  machineId: string;
  session: SessionInfo;
  state: SessionState;
  directory: string | undefined;
}

/** Newest first; "waiting" keeps only sessions that need the person; "project" only the chosen folder's. */
export function filterSessions(rows: SessionRow[], filter: SessionFilter, project: ProjectRef | null): SessionRow[] {
  const keep = rows.filter((r) => {
    if (filter === "waiting") return r.state === "waiting";
    if (filter === "project")
      return !!project && r.machineId === project.machineId && r.directory === project.directory;
    return true;
  });
  // Needing the person first, then working, then by last change.
  const rank = (s: SessionState) => (s === "waiting" ? 0 : s === "working" || s === "retrying" ? 1 : 2);
  return keep.sort((a, b) => rank(a.state) - rank(b.state) || lastActivity(b.session) - lastActivity(a.session));
}

// ---------- Sidebar: marks, dots and groups ----------

/** The app's own marks live under this key of the engine's session `metadata`, so every app and machine sees them. */
export const MARKS_KEY = "random";

/** Session-level settings stored alongside marks in session metadata. */
export interface SessionSettings {
  /** How model reasoning/thinking is shown in timelines (overrides global default). */
  thinking?: ThinkingDisplay;
  /** Auto-open tool rows in timelines (overrides global default). */
  verboseTools?: boolean;
  /** The id of the person's sidebar section this session lives in ("" = none). */
  section?: string;
  /** Manual position within a section (0 = not ordered, higher = later). */
  order?: number;
  /** Additional workspace folders (up to 5) for cross-repo sessions. */
  extraFolders?: string[];
  /** Manual parent session ID for nesting a session under another in the sidebar ("" = top-level). */
  parentId?: string;
}

export interface SessionMarks {
  pinned: boolean;
  starred: boolean;
  /** Marked unread by the person (the engine's own "viewed" time covers the rest). */
  unread: boolean;
  /** When the person marked it completed: a failed or unread dot older than this is cleared. */
  completedAt: number;
  /** The id of the person's sidebar section this session lives in ("" = none). */
  section: string;
  /** Explicit position within a section (0 = not ordered, higher = later). Draggable sessions. */
  order: number;
  /** Additional workspace folders (up to 5) for cross-repo sessions. */
  extraFolders: string[];
  /** Manual parent session ID for nesting a session under another in the sidebar ("" = top-level). */
  parentId: string;
}

type Json = string | number | boolean | null | Json[] | { [k: string]: Json };

/** A session that is gone (deleted while a screen still shows it) has no marks. */
export function sessionMarks(s: Pick<SessionInfo, "metadata"> | undefined): SessionMarks {
  const raw = s?.metadata?.[MARKS_KEY];
  const r = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    pinned: r.pinned === true,
    starred: r.starred === true,
    unread: r.unread === true,
    completedAt: typeof r.completedAt === "number" && Number.isFinite(r.completedAt) ? r.completedAt : 0,
    section: typeof r.section === "string" ? r.section : "",
    order: typeof r.order === "number" && Number.isFinite(r.order) ? r.order : 0,
    extraFolders: Array.isArray(r.extraFolders)
      ? r.extraFolders.filter((x): x is string => typeof x === "string" && x.trim().length > 0).slice(0, 5)
      : [],
    parentId: typeof r.parentId === "string" ? r.parentId : "",
  };
}

/** The session's metadata with the marks changed; everything else in it is kept, and unset marks are left out. */
export function withMarks(
  metadata: SessionInfo["metadata"] | undefined,
  patch: Partial<SessionMarks>,
): { [k: string]: Json } {
  const next = { ...sessionMarks({ metadata }), ...patch };
  const marks: { [k: string]: Json } = {};
  if (next.pinned) marks.pinned = true;
  if (next.starred) marks.starred = true;
  if (next.unread) marks.unread = true;
  if (next.completedAt > 0) marks.completedAt = next.completedAt;
  if (next.section) marks.section = next.section;
  if (next.order > 0) marks.order = next.order;
  if (next.extraFolders.length > 0) marks.extraFolders = next.extraFolders.slice(0, 5);
  if (next.parentId) marks.parentId = next.parentId;
  const out = { ...((metadata ?? {}) as { [k: string]: Json }) };
  if (Object.keys(marks).length) out[MARKS_KEY] = marks;
  else delete out[MARKS_KEY];
  return out;
}

/** Get session-specific settings from the session's metadata. */
export function sessionSettings(s: Pick<SessionInfo, "metadata"> | undefined): SessionSettings {
  const raw = s?.metadata?.["random-session-settings"];
  return raw && typeof raw === "object" && !Array.isArray(raw) ? { ...(raw as SessionSettings) } : {};
}

/** Merge session settings into metadata (for saving). */
export function withSessionSettings(
  metadata: SessionInfo["metadata"] | undefined,
  patch: Partial<SessionSettings>,
): { [k: string]: Json } {
  const next = { ...sessionSettings({ metadata }), ...patch };
  const out = { ...((metadata ?? {}) as { [k: string]: Json }) };
  if (Object.keys(next).length) out["random-session-settings"] = next;
  else delete out["random-session-settings"];
  return out;
}

/** The last turn ended after the person last looked, or they marked it unread. */
export function isUnread(s: SessionInfo): boolean {
  const m = sessionMarks(s);
  if (m.unread) return true;
  const idle = s.time.idle ?? 0;
  return idle > 0 && idle > (s.time.viewed ?? 0) && idle > m.completedAt;
}

export type SessionDot = "waiting" | "working" | "failed" | "unread";

export const DOT_LABEL: Record<SessionDot, string> = {
  waiting: "Needs you",
  working: "Working",
  failed: "Failed",
  unread: "Unread",
};

/** The one dot a sidebar row shows, most urgent first. */
export function sessionDot(row: Pick<SessionRow, "session" | "state">): SessionDot | null {
  if (row.state === "waiting") return "waiting";
  if (row.state === "working" || row.state === "retrying") return "working";
  const s = row.session;
  if (row.state === "failed" && sessionMarks(s).completedAt < (s.time.idle ?? s.time.updated)) return "failed";
  return isUnread(s) ? "unread" : null;
}

export const GROUP_BY = ["folder", "date", "status", "machine", "none"] as const;
export type GroupBy = (typeof GROUP_BY)[number];
export const SORT_BY = ["updated", "created", "name"] as const;
export type SortBy = (typeof SORT_BY)[number];

export const GROUP_LABEL: Record<GroupBy, string> = {
  folder: "Project",
  date: "Date",
  status: "Status",
  machine: "Machine",
  none: "None",
};
export const SORT_LABEL: Record<SortBy, string> = {
  updated: "Last updated",
  created: "Created",
  name: "Name",
};

export interface SidebarGroup {
  key: string;
  label: string;
  rows: SessionRow[];
}

export function sortRows(rows: SessionRow[], by: SortBy): SessionRow[] {
  const out = [...rows];
  if (by === "name")
    return out.sort(
      (a, b) =>
        sessionTitle(a.session).localeCompare(sessionTitle(b.session), undefined, { sensitivity: "base" }) ||
        lastActivity(b.session) - lastActivity(a.session),
    );
  if (by === "created") return out.sort((a, b) => b.session.time.created - a.session.time.created);
  return out.sort((a, b) => lastActivity(b.session) - lastActivity(a.session));
}

const DAY = 24 * 3600 * 1000;

/** "Today", "Yesterday", "Previous 7 days", "Previous 30 days", "Older", by the local calendar day. */
export function dateBucket(ms: number, now = Date.now()): { key: string; label: string; order: number } {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const today = start.getTime();
  if (ms >= today) return { key: "today", label: "Today", order: 0 };
  if (ms >= today - DAY) return { key: "yesterday", label: "Yesterday", order: 1 };
  if (ms >= today - 7 * DAY) return { key: "week", label: "Previous 7 days", order: 2 };
  if (ms >= today - 30 * DAY) return { key: "month", label: "Previous 30 days", order: 3 };
  return { key: "older", label: "Older", order: 4 };
}

const STATUS_ORDER: SessionState[] = ["waiting", "working", "retrying", "failed", "stopped", "done", "new"];

/**
 * The sidebar's list: pinned first, then starred, then everything else in groups. Groups by project and machine are
 * ordered by their newest session; date and status groups keep their natural order.
 */
export function sidebarSections(
  rows: SessionRow[],
  opts: { groupBy: GroupBy; sortBy: SortBy; now?: number; machineName: (id: string) => string; manyMachines: boolean },
): { pinned: SessionRow[]; starred: SessionRow[]; groups: SidebarGroup[] } {
  const pinned: SessionRow[] = [];
  const starred: SessionRow[] = [];
  const rest: SessionRow[] = [];
  for (const r of rows) {
    const m = sessionMarks(r.session);
    if (m.pinned) pinned.push(r);
    else if (m.starred) starred.push(r);
    else rest.push(r);
  }
  const groups = new Map<string, SidebarGroup & { order: number }>();
  const add = (key: string, label: string, order: number, r: SessionRow) => {
    const g = groups.get(key) ?? { key, label, rows: [], order };
    g.rows.push(r);
    g.order = Math.min(g.order, order);
    groups.set(key, g);
  };
  for (const r of rest) {
    const t = lastActivity(r.session);
    switch (opts.groupBy) {
      case "folder": {
        const name = folderName(r.directory);
        add(
          `${r.machineId}\n${isScratch(r.directory) ? "scratch" : (r.directory ?? "")}`,
          opts.manyMachines ? `${name} · ${opts.machineName(r.machineId)}` : name,
          -t,
          r,
        );
        break;
      }
      case "date": {
        const b = dateBucket(t, opts.now);
        add(b.key, b.label, b.order, r);
        break;
      }
      case "status": {
        const st = r.state === "retrying" ? "working" : r.state;
        add(st, STATE_LABEL[st], STATUS_ORDER.indexOf(st), r);
        break;
      }
      case "machine":
        add(r.machineId, opts.machineName(r.machineId), -t, r);
        break;
      case "none":
        add("all", "Sessions", 0, r);
        break;
    }
  }
  return {
    pinned: sortRows(pinned, opts.sortBy),
    starred: sortRows(starred, opts.sortBy),
    groups: [...groups.values()]
      .sort((a, b) => a.order - b.order || a.label.localeCompare(b.label))
      .map((g) => ({ key: g.key, label: g.label, rows: sortRows(g.rows, opts.sortBy) })),
  };
}

/** Most sessions archived in one pass, so a first run after turning the setting on stays gentle. */
export const AUTO_ARCHIVE_BATCH = 50;

/**
 * Sessions to archive under Settings -> Sessions -> "Archive after": nothing happened in them for that many days,
 * they are not pinned, not working and not waiting for the person. 0 days = never.
 */
export function autoArchiveCandidates(rows: SessionRow[], days: number, now = Date.now()): SessionRow[] {
  if (!(days > 0)) return [];
  const before = now - days * DAY;
  return rows
    .filter(
      (r) =>
        !sessionMarks(r.session).pinned &&
        (r.state === "done" || r.state === "failed" || r.state === "stopped" || r.state === "new") &&
        lastActivity(r.session) < before,
    )
    .sort((a, b) => lastActivity(a.session) - lastActivity(b.session))
    .slice(0, AUTO_ARCHIVE_BATCH);
}

/** Sessions whose title, folder or machine contains every word of the query (case and accents ignored). */
export function searchRows(rows: SessionRow[], query: string, machineName: (id: string) => string): SessionRow[] {
  const fold = (v: string) => v.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  return sortRows(
    rows.filter((r) => {
      const hay = fold(`${sessionTitle(r.session)} ${r.directory ?? ""} ${machineName(r.machineId)}`);
      return words.every((w) => hay.includes(w));
    }),
    "updated",
  );
}

// ---------- Session view: tool steps and changes ----------

const SUMMARY_KEYS = [
  "command",
  "filePath",
  "path",
  "file",
  "pattern",
  "url",
  "query",
  "description",
  "prompt",
  "name",
];

/** One line saying what a tool step did, from its input ("bash: npm test", "edit: src/app.ts"). */
export function toolSummary(name: string, input: unknown, max = 120): string {
  let detail = "";
  if (input && typeof input === "object") {
    const rec = input as Record<string, unknown>;
    for (const k of SUMMARY_KEYS) {
      const v = rec[k];
      if (typeof v === "string" && v.trim()) {
        detail = v.trim().split("\n")[0];
        break;
      }
    }
  }
  const line = detail ? `${name}: ${detail}` : name;
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export type PatchLineKind = "add" | "del" | "hunk" | "meta" | "ctx";

/** Lines of a unified diff with their kind, for colouring the Changes tab. */
export function patchLines(patch: string): { kind: PatchLineKind; text: string }[] {
  return patch
    .replace(/\n$/, "")
    .split("\n")
    .map((text) => {
      if (
        text.startsWith("+++") ||
        text.startsWith("---") ||
        /^(diff|index|new file|deleted file|similarity|rename) /.test(text)
      )
        return { kind: "meta" as const, text };
      if (text.startsWith("@@")) return { kind: "hunk" as const, text };
      if (text.startsWith("+")) return { kind: "add" as const, text };
      if (text.startsWith("-")) return { kind: "del" as const, text };
      return { kind: "ctx" as const, text };
    });
}

/** Shell exit code in words: 0 -> "Finished", n -> "Exit code n", timeout/killed in plain words. */
export function shellOutcome(status: string, exit: unknown): string {
  if (status === "running") return "Running…";
  if (status === "timeout") return "Stopped: took too long";
  if (status === "killed") return "Stopped";
  if (exit === 0) return "Finished (exit code 0)";
  return typeof exit === "number" ? `Failed (exit code ${exit})` : "Finished";
}

/** When a project was last used (for sorting recent first). */
export function projectTime(p: { time: { active?: number; updated?: number; created?: number } }): number {
  return p.time.active || p.time.updated || p.time.created || 0;
}

/** One entry per folder: the engine can hold several project records for the same path (kept: newest, named). */
export function uniqueProjects<
  P extends { canonical: string; name?: string; time: { created: number; archived?: number } },
>(list: P[]): P[] {
  const byPath = new Map<string, P>();
  for (const p of list) {
    if (p.time.archived || isScratch(p.canonical)) continue;
    const prev = byPath.get(p.canonical);
    if (!prev || (!prev.name && p.name) || (!!prev.name === !!p.name && p.time.created > prev.time.created))
      byPath.set(p.canonical, p);
  }
  return [...byPath.values()];
}

// ---------- The agent's plan (task list) ----------

export type PlanStatus = "pending" | "in_progress" | "completed" | "cancelled";
export interface PlanItem {
  text: string;
  status: PlanStatus;
}

const TODO_TOOL = /todo/i;
const CHECK_LINE = /^\s*[-*+]\s+\[([ xX~-])\]\s+(.+?)\s*$/;

function normalStatus(v: unknown): PlanStatus {
  const s = String(v ?? "")
    .toLowerCase()
    .replace(/[\s-]/g, "_");
  if (s === "completed" || s === "done" || s === "complete") return "completed";
  if (s === "in_progress" || s === "active" || s === "doing" || s === "running") return "in_progress";
  if (s === "cancelled" || s === "canceled" || s === "skipped") return "cancelled";
  return "pending";
}

/** Items from a todo tool's input: { todos: [{ content | text | title, status }] }. */
export function planFromTodoInput(input: unknown): PlanItem[] | null {
  const list = (input as { todos?: unknown } | null)?.todos;
  if (!Array.isArray(list)) return null;
  const items = list
    .map((t) => {
      const r = (t ?? {}) as Record<string, unknown>;
      const text = [r.content, r.text, r.title].find((x): x is string => typeof x === "string" && !!x.trim());
      return text ? { text: text.trim(), status: normalStatus(r.status) } : null;
    })
    .filter((x): x is PlanItem => !!x);
  return items.length ? items : null;
}

/** Items from a markdown task list ("- [ ] step", "- [x] done"); at least two, so a stray checkbox is not a plan. */
export function planFromMarkdown(text: string): PlanItem[] | null {
  const items: PlanItem[] = [];
  for (const line of text.split("\n")) {
    const m = CHECK_LINE.exec(line);
    if (!m) continue;
    const mark = m[1];
    items.push({
      text: m[2],
      status: mark === " " ? "pending" : mark === "~" ? "in_progress" : mark === "-" ? "cancelled" : "completed",
    });
  }
  return items.length >= 2 ? items : null;
}

/** The newest plan in the conversation: a todo tool call, else a markdown task list in the agent's text. */
/**
 * The plan to pin above the composer: the latest plan of the current turn (after the person's last message), only
 * while some step is still open. A finished plan, or one from an earlier turn, stays in the chat and leaves the dock,
 * so the chat is ready for the next request instead of holding a finished list like a question.
 */
export function pinnedPlan(messages: Parameters<typeof latestPlan>[0]): PlanItem[] | null {
  let start = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].type === "user") {
      start = i + 1;
      break;
    }
  }
  const plan = latestPlan(messages.slice(start));
  if (!plan || plan.every((i) => i.status === "completed" || i.status === "cancelled")) return null;
  return plan;
}

export function latestPlan(
  messages: { type: string; content?: { type: string; name?: string; text?: string; state?: { input?: unknown } }[] }[],
): PlanItem[] | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.type !== "assistant") continue;
    const parts = m.content ?? [];
    for (let j = parts.length - 1; j >= 0; j--) {
      const p = parts[j];
      if (p.type === "tool" && p.name && TODO_TOOL.test(p.name)) {
        const items = planFromTodoInput(p.state?.input);
        if (items) return items;
      }
      if (p.type === "text" && p.text) {
        const items = planFromMarkdown(p.text);
        if (items) return items;
      }
    }
  }
  return null;
}
