// Look-and-feel settings, kept on this device. Versioned so later releases can move old settings forward; anything
// unknown or broken falls back to the default for that one field instead of resetting everything.

import { createStore, reconcile } from "solid-js/store";
import { PERMISSION_MODES, type PermissionMode } from "../engine/permissionModes";
import { GROUP_BY, SORT_BY, type GroupBy, type SortBy } from "../engine/sessions";
import { cleanTrustedFolders, type TrustedFolder } from "../engine/trust";
import { isBackgroundId, type BackgroundId } from "../theme/backgrounds";
import { DEFAULT_THEME_ID, THEMES, type Theme } from "../theme/themes";
import { LOCAL_ID } from "../engine/machines";

/** Links the sidebar can show above the session list. Inbox also shows by itself while something waits. */
export const SIDEBAR_NAV_ITEMS = [
  "search",
  "sessions",
  "projects",
  "inbox",
  "artifacts",
  "schedules",
  "plugins",
  "agents",
] as const;
export type SidebarNavItem = (typeof SIDEBAR_NAV_ITEMS)[number];
export const DEFAULT_NAV_ITEMS: readonly SidebarNavItem[] = [
  "search",
  "projects",
  "artifacts",
  "schedules",
  "plugins",
  "agents",
];

/** Known items only, each once, in the person's order; anything else falls back to the default list. */
/** The overview's rows that can be arranged (Session → Overview → Arrange). */
export const OVERVIEW_ROWS = ["instructions", "memory", "connectors", "changes", "servers"] as const;
export type OverviewRow = (typeof OVERVIEW_ROWS)[number];

/** Every known row once, in the saved order first, then any missing ones in their default place. */
export function cleanOverviewOrder(v: unknown): OverviewRow[] {
  const saved = Array.isArray(v)
    ? v.filter((x): x is OverviewRow => (OVERVIEW_ROWS as readonly string[]).includes(x))
    : [];
  const out = [...new Set(saved)];
  for (const r of OVERVIEW_ROWS) if (!out.includes(r)) out.push(r);
  return out;
}

/** Overview groups that fold shut. */
export const OVERVIEW_GROUPS = ["subagents", "activity"] as const;
export type OverviewGroup = (typeof OVERVIEW_GROUPS)[number];

export function cleanOverviewCollapsed(v: unknown): OverviewGroup[] {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.filter((x): x is OverviewGroup => (OVERVIEW_GROUPS as readonly string[]).includes(x)))];
}

/** Move one item up or down in a list (no change at the ends). */
export function moveInOrder<T>(list: readonly T[], item: T, dir: -1 | 1): T[] {
  const next = [...list];
  const i = next.indexOf(item);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= next.length) return next;
  [next[i], next[j]] = [next[j], next[i]];
  return next;
}

/** Earlier default lists: a list still equal to one of them was never changed, so it gets the current default. */
const PAST_DEFAULT_NAV_ITEMS: readonly (readonly string[])[] = [
  ["search", "projects", "schedules", "plugins", "agents"],
];

export function cleanNavItems(v: unknown): SidebarNavItem[] {
  if (!Array.isArray(v)) return [...DEFAULT_NAV_ITEMS];
  if (PAST_DEFAULT_NAV_ITEMS.some((d) => d.length === v.length && d.every((x, i) => v[i] === x)))
    return [...DEFAULT_NAV_ITEMS];
  const out: SidebarNavItem[] = [];
  for (const x of v) {
    if ((SIDEBAR_NAV_ITEMS as readonly string[]).includes(x) && !out.includes(x as SidebarNavItem))
      out.push(x as SidebarNavItem);
  }
  return out;
}
export const SETTINGS_KEY = "random-x.settings";
export const SETTINGS_VERSION = 1;

export const AVATAR_GLYPHS = ["spark", "bolt", "leaf", "moon", "cube", "pen"] as const;
export type AvatarGlyph = (typeof AVATAR_GLYPHS)[number];
export const AVATAR_SHAPES = ["circle", "rounded", "square"] as const;
export type AvatarShape = (typeof AVATAR_SHAPES)[number];
export const AVATAR_COLORS = ["accent", "soft", "mono"] as const;
export type AvatarColor = (typeof AVATAR_COLORS)[number];
export const THINKING_DISPLAY = ["Verbose", "Folded", "Hidden"] as const;
export type ThinkingDisplay = (typeof THINKING_DISPLAY)[number];
export const MAX_STACK_OPTIONS = [3, 5, 8, 10, 0] as const;
export const AUTO_COMPACT_PERCENTS = [0, 70, 80, 85, 90, 95] as const;
export const AGENT_ROUTE_ROLES = ["orchestrator", "executor", "visual", "quick", "none"] as const;
export type AgentRouteRole = (typeof AGENT_ROUTE_ROLES)[number];

export const SCHEDULE_ID_MAX = 100;
export const SCHEDULE_NAME_MAX = 120;
export const SCHEDULE_DIRECTORY_MAX = 500;
export const SCHEDULE_PROMPT_MAX = 5000;
export const SCHEDULE_CRON_MAX = 80;

export interface Schedule {
  id: string;
  machineId: string;
  name: string;
  directory: string;
  prompt: string;
  agent?: string;
  model?: { id: string; providerID: string; variant?: string };
  /** A cron expression (e.g. "0 9 * * *") or "once" for a one-off run. */
  cron: string;
  enabled: boolean;
  lastRun?: number;
  nextRun?: number;
}

export interface Settings {
  version: number;
  themeId: string;
  /** Follow the system's light/dark setting: lightThemeId by day, darkThemeId by night (themeId is ignored then). */
  themeFollowSystem: boolean;
  lightThemeId: string;
  darkThemeId: string;
  /** Chosen accent per theme, so switching themes back and forth keeps each choice. */
  accentByTheme: Record<string, string>;
  /** Chat background chosen per theme; a theme not listed uses its own (Theme.background). */
  backgroundByTheme: Record<string, BackgroundId>;
  messages: "bubbles" | "flat";
  user: {
    name: string;
    avatar: "initials" | "glyph" | "photo";
    /** Own picture as a small JPEG data URL ("" = none); made by photo.ts, never sent anywhere. */
    photo: string;
    glyph: AvatarGlyph;
    shape: AvatarShape;
    color: AvatarColor;
  };
  agentAvatars: "glyph" | "initials" | "photo";
  /** The assistant's picture (same format as user.photo), used for every agent when agentAvatars = "photo". */
  agentPhoto: string;
  /** How the sidebar lists sessions on this device. */
  sidebar: {
    groupBy: GroupBy;
    sortBy: SortBy;
    /** Folder and time under each session's name. */
    details: boolean;
    collapsed: boolean;
    /** Show empty user sections and empty groups in the sidebar (D21). */
    showEmptyGroups: boolean;
    /** The person's own sections (create, rename, delete), in order. Sessions can live in one of them. */
    sections: { id: string; label: string }[];
    /** Leave sessions and recent folders in the system's temporary folders out of lists (search still finds them). */
    hideTempFolders: boolean;
    /** Folders ("~/" allowed) whose sessions and recent-folder entries stay out of lists, e.g. test runs. */
    hiddenFolders: string[];
    /** Show Blocked / Ready for review / Done chips on session rows (S11). */
    statusLabels: boolean;
    /** The links at the top of the sidebar, in order (New session is always first); the rest sit under More. */
    navItems: SidebarNavItem[];
  };
  /** The newest release whose notes (What's new) the person has seen; "" = not set yet. */
  seenWhatsNew: string;
  /** Folders the person trusts, per machine (engine/trust.ts); a new session elsewhere asks first. */
  trustedFolders: TrustedFolder[];
  /** Typing and sending. */
  general: {
    /** true: Enter sends, Shift+Enter adds a line. false: Ctrl/Cmd+Enter sends, Enter adds a line. */
    enterSends: boolean;
    /** A message sent while the agent works: steer (it reads it right away) or queue (after the current step). */
    followUp: "steer" | "queue";
    /** "software": the full workbench (changes, terminal, code tools). "knowledge": a plain layout for writing and
     * research that hides the coding panels. */
    layout: "software" | "knowledge";
  };
  /** What new sessions start with, and housekeeping. */
  sessions: {
    /** The session overview's rows, in the person's order. */
    overviewOrder: OverviewRow[];
    /** Overview groups folded shut (Subagents, Activity). */
    overviewCollapsed: OverviewGroup[];
    /** Agent id; "" = the engine's default. */
    agent: string;
    /** "providerID/modelID"; "" = the engine's default. */
    model: string;
    /** Branch prefix for new worktrees (G5). */
    branchPrefix: string;
    /** Archive sessions idle this many days (pinned and busy ones never); 0 = never. */
    autoArchiveDays: number;
    /** Permission mode new sessions start in. */
    mode: PermissionMode;
    /** How model reasoning/thinking is shown in timelines by default. */
    thinking: ThinkingDisplay;
    /** Auto-open running and failed tool rows in timelines. */
    verboseTools: boolean;
    /** Max sessions in stacked view (0 = unlimited). */
    maxStack: number;
    /** Suggest a next prompt after the agent replies (S12). */
    suggestNext: boolean;
  };
  /** Background agents on the remote home server (at most 2 at once). GitHub Actions is overflow. */
  backgroundTasks: {
    /** Max concurrent background tasks on the home server. 1-8; 0 means background tasks stay queued locally. */
    maxConcurrent: number;
  };
  /** Scheduled agent tasks: each runs a fresh session on its cron (G7). */
  schedules: Schedule[];
  /** Named workspaces: a set of project folders opened together (G17, H3). */
  workspaces: { id: string; label: string; projects: string[] }[];
  /** The currently active workspace id ("" = all projects). */
  activeWorkspaceId: string;
  /** Auto-connected workflow skills: enabled by default for every session unless explicitly turned off. */
  skills: {
    autoConnect: boolean;
    disabledIds: string[];
  };
  /** Desktop power management, update checks, and default auto-compaction threshold (D19, D21, D36, D38). */
  desktop: {
    keepAwake: boolean;
    checkUpdates: boolean;
    updateMode: "off" | "notify" | "auto";
    autoCompactPercent: number;
    engineMode: "opencode" | "native";
    /** Keep RANDOM in the menu bar / tray when its windows are closed (S3). */
    tray: boolean;
  };
  /** System notifications while the app is in the background, and the Dock/taskbar icon. */
  notifications: {
    approval: boolean;
    question: boolean;
    /** A turn finished (or failed). */
    done: boolean;
    sound: boolean;
    /** Number of requests and questions waiting, on the app icon. */
    badge: boolean;
    /** Bounce the Dock icon (flash the taskbar) when something needs you. */
    bounce: boolean;
    /** Notification sound volume 0-100% (S2). */
    volume: number;
  };
  /** Typography & contrast (S5). */
  appearance: {
    font: "theme" | "system" | "mono";
    fontSize: number;
    contrast: "default" | "strong";
    /** Calm every animation and keep the chat background still, whatever the system says. Off = follow the system. */
    reduceMotion: boolean;
    /** Let the chat background move (it is still drawn when off). */
    movingBackground: boolean;
  };
  /** Custom keyboard shortcuts keyed by action id (S1). */
  shortcuts: Record<string, string>;
  /** Optional proxy usage log folder on this computer. */
  usage: {
    proxyLogDir: string;
  };
  /** Per-agent model routing roles on this device. */
  routing: {
    agentRoutes: Record<string, AgentRouteRole>;
  };
  /** Per-step model routing by task type. Disabled by default. */
  autoRouting: {
    enabled: boolean;
    tiers: { cheap: string; best: string; vision: string };
  };
  /** Voice Mode (G13 / D27 Tier 1): hands-free speech in sessions. */
  voice: {
    enabled: boolean;
    /** Silence after which a finished transcript is sent (ms). */
    silenceMs: number;
    /** Read new agent replies back with TTS while voice mode is on. */
    readBack: boolean;
    /** BCP-47 language, "" = device default. */
    language: string;
    /** Tier 2: low-latency bidirectional realtime voice (provider key needed). */
    realtime: boolean;
  };
  /** Browser & link preferences (S8). */
  browser: {
    openLinks: "random" | "default";
    downloadDir: string;
    sitePolicy: "all" | "ask" | "listed";
    allowedSites: string[];
    blockedSites: string[];
  };
  /** Default environment variables passed to sessions (S7). */
  environment: {
    variables: Record<string, string>;
  };
}

export const AUTO_ARCHIVE_DAYS = [0, 1, 3, 7, 14, 30, 90] as const;

export const DEFAULT_SETTINGS: Settings = {
  version: SETTINGS_VERSION,
  themeId: DEFAULT_THEME_ID,
  themeFollowSystem: false,
  lightThemeId: "daylight",
  darkThemeId: DEFAULT_THEME_ID,
  accentByTheme: {},
  backgroundByTheme: {},
  messages: "bubbles",
  user: { name: "You", avatar: "initials", photo: "", glyph: "spark", shape: "circle", color: "accent" },
  agentAvatars: "glyph",
  agentPhoto: "",
  sidebar: {
    groupBy: "folder",
    sortBy: "updated",
    details: false,
    collapsed: false,
    showEmptyGroups: true,
    sections: [],
    hideTempFolders: true,
    hiddenFolders: [],
    statusLabels: true,
    navItems: [...DEFAULT_NAV_ITEMS],
  },
  seenWhatsNew: "",
  trustedFolders: [],
  general: { enterSends: true, followUp: "queue", layout: "software" },
  sessions: {
    overviewOrder: [...OVERVIEW_ROWS],
    overviewCollapsed: [],
    agent: "auto",
    model: "",
    branchPrefix: "random-",
    autoArchiveDays: 0,
    mode: "project",
    thinking: "Verbose",
    verboseTools: false,
    maxStack: 5,
    suggestNext: false,
  },
  workspaces: [],
  activeWorkspaceId: "",
  backgroundTasks: { maxConcurrent: 2 },
  schedules: [],
  skills: {
    autoConnect: true,
    disabledIds: [],
  },
  desktop: {
    keepAwake: true,
    checkUpdates: true,
    updateMode: "auto",
    autoCompactPercent: 85,
    engineMode: "native",
    tray: true,
  },
  notifications: { approval: true, question: true, done: true, sound: true, badge: true, bounce: true, volume: 100 },
  appearance: { font: "theme", fontSize: 15, contrast: "default", reduceMotion: false, movingBackground: true },
  shortcuts: {},
  usage: { proxyLogDir: "" },
  routing: { agentRoutes: {} },
  autoRouting: { enabled: false, tiers: { cheap: "", best: "", vision: "" } },
  voice: { enabled: false, silenceMs: 1500, readBack: true, language: "en-US", realtime: false },
  browser: {
    openLinks: "random",
    downloadDir: "",
    sitePolicy: "all",
    allowedSites: [],
    blockedSites: [],
  },
  environment: { variables: {} },
};

const NAME_MAX = 40;
/** A 256 px JPEG is about 20-40 KB as a data URL; anything far bigger was not made by photo.ts. */
export const PHOTO_MAX_CHARS = 300_000;

export function cleanPhoto(v: unknown): string {
  return typeof v === "string" &&
    /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(v) &&
    v.length <= PHOTO_MAX_CHARS
    ? v
    : "";
}

function pick<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T {
  return typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
}

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export function cleanName(v: unknown): string {
  if (typeof v !== "string") return DEFAULT_SETTINGS.user.name;
  const s = v.replace(/\s+/g, " ").trim().slice(0, NAME_MAX);
  return s || DEFAULT_SETTINGS.user.name;
}

export const HIDDEN_FOLDERS_MAX = 50;
const FOLDER_PATH_MAX = 500;

/** Hidden folders as stored: trimmed paths without a trailing slash, no blanks or repeats, at most 50. */
export function cleanFolderList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const x of v) {
    if (typeof x !== "string") continue;
    const p = x.trim().replace(/(.)[\\/]+$/, "$1");
    if (!p || p.length > FOLDER_PATH_MAX || out.includes(p)) continue;
    out.push(p);
    if (out.length >= HIDDEN_FOLDERS_MAX) break;
  }
  return out;
}

export function parseProxyLogDir(v: unknown): string {
  if (typeof v !== "string") return "";
  const s = v.trim();
  if (!s || s.length > FOLDER_PATH_MAX) return "";
  return /^(\/|~\/|[A-Za-z]:[\\/])/.test(s) ? s : "";
}

/** A branch prefix must be a safe leading segment of a git branch name. */
export function parseBranchPrefix(v: unknown): string {
  if (typeof v !== "string") return DEFAULT_SETTINGS.sessions.branchPrefix;
  const s = v.trim().slice(0, 40);
  if (!s || /[^A-Za-z0-9._/-]/.test(s)) return DEFAULT_SETTINGS.sessions.branchPrefix;
  if (s.startsWith("-") || s.startsWith(".") || s.includes("..")) return DEFAULT_SETTINGS.sessions.branchPrefix;
  return s;
}

/** Named workspaces: { id, label, projects[] }. Kept minimal and defensive. */
export function parseWorkspaces(v: unknown): { id: string; label: string; projects: string[] }[] {
  if (!Array.isArray(v)) return [];
  const out: { id: string; label: string; projects: string[] }[] = [];
  const seen = new Set<string>();
  for (const x of v) {
    const r = x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : null;
    if (!r) continue;
    const id = typeof r.id === "string" ? r.id.trim() : "";
    const label = typeof r.label === "string" ? r.label.trim() : "";
    if (!id || !label || seen.has(id)) continue;
    const projects = Array.isArray(r.projects)
      ? r.projects.filter((p): p is string => typeof p === "string" && p.trim().length > 0).map((p) => p.trim())
      : [];
    seen.add(id);
    out.push({ id, label, projects });
  }
  return out;
}

function parseAgentRoutes(v: unknown): Record<string, AgentRouteRole> {
  const out: Record<string, AgentRouteRole> = {};
  for (const [k, role] of Object.entries(obj(v))) {
    if (k.length > 0 && k.length <= 120 && (AGENT_ROUTE_ROLES as readonly string[]).includes(role as string)) {
      out[k] = role as AgentRouteRole;
    }
  }
  return out;
}

/** A machine id for a schedule: non-empty, no control chars, at most 100. */
function cleanScheduleMachineId(v: unknown): string {
  if (typeof v !== "string") return "";
  const s = v.trim().slice(0, SCHEDULE_ID_MAX);
  if (!s || [...s].some((c) => c.charCodeAt(0) <= 32)) return "";
  return s;
}

/** A schedule id: non-empty, safe for use as a key, at most 100. */
function cleanScheduleId(v: unknown): string {
  if (typeof v !== "string") return "";
  const s = v.trim().slice(0, SCHEDULE_ID_MAX);
  if (!s || /[^A-Za-z0-9._-]/.test(s)) return "";
  return s;
}

/** A schedule name: non-empty, at most 120. */
function cleanScheduleName(v: unknown): string {
  if (typeof v !== "string") return "";
  const s = v.replace(/\s+/g, " ").trim().slice(0, SCHEDULE_NAME_MAX);
  return s || "";
}

/** A directory the schedule runs in: must be a rooted path, at most 500. */
function cleanScheduleDirectory(v: unknown): string {
  if (typeof v !== "string") return "";
  const s = v.trim().slice(0, SCHEDULE_DIRECTORY_MAX);
  if (!s || s.length > SCHEDULE_DIRECTORY_MAX) return "";
  return /^(\/|~\/|[A-Za-z]:[\\/])/.test(s) ? s : "";
}

/** A schedule prompt: non-empty, at most 5000. */
function cleanSchedulePrompt(v: unknown): string {
  if (typeof v !== "string") return "";
  const s = v.trim().slice(0, SCHEDULE_PROMPT_MAX);
  return s || "";
}

/** A cron expression: non-empty, at most 80. */
function cleanScheduleCron(v: unknown): string {
  if (typeof v !== "string") return "";
  const s = v.trim().slice(0, SCHEDULE_CRON_MAX);
  return s || "";
}

function parseScheduleModel(v: unknown): { id: string; providerID: string; variant?: string } | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const m = v as Record<string, unknown>;
  const id = typeof m.id === "string" ? m.id.trim() : "";
  const providerID = typeof m.providerID === "string" ? m.providerID.trim() : "";
  if (!id || !providerID) return undefined;
  const out: { id: string; providerID: string; variant?: string } = { id, providerID };
  if (typeof m.variant === "string" && m.variant.trim().length > 0) out.variant = m.variant.trim().slice(0, 100);
  return out;
}

/** Turn whatever is stored into valid schedules, repairing field by field. */
export function parseSchedules(raw: unknown): Schedule[] {
  if (!Array.isArray(raw)) return [];
  const out: Schedule[] = [];
  const seen = new Set<string>();
  for (const x of raw) {
    const r = x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : null;
    if (!r) continue;
    const id = cleanScheduleId(r.id);
    if (!id || seen.has(id)) continue;
    const machineId = cleanScheduleMachineId(r.machineId) || LOCAL_ID;
    const name = cleanScheduleName(r.name) || "Scheduled task";
    const directory = cleanScheduleDirectory(r.directory);
    if (!directory) continue;
    const prompt = cleanSchedulePrompt(r.prompt);
    if (!prompt) continue;
    const cron = cleanScheduleCron(r.cron) || "0 9 * * *";
    const enabled = typeof r.enabled === "boolean" ? r.enabled : true;
    const lastRun = typeof r.lastRun === "number" && Number.isFinite(r.lastRun) ? r.lastRun : undefined;
    const nextRun = typeof r.nextRun === "number" && Number.isFinite(r.nextRun) ? r.nextRun : undefined;
    const model = parseScheduleModel(r.model);
    seen.add(id);
    out.push({
      id,
      machineId,
      name,
      directory,
      prompt,
      cron,
      enabled,
      lastRun,
      nextRun,
      ...agentOrUndefined(r.agent),
      ...(model ? { model } : {}),
    });
  }
  return out;
}

function agentOrUndefined(v: unknown): { agent?: string } {
  if (typeof v === "string" && v.trim().length > 0) return { agent: v.trim().slice(0, 100) };
  return {};
}

/** Turn whatever is stored (possibly old, edited by hand or broken) into valid settings. */
export function parseSettings(raw: unknown): Settings {
  const r = obj(raw);
  const d = DEFAULT_SETTINGS;
  const themeIds = THEMES.map((t) => t.id);
  const accentByTheme: Record<string, string> = {};
  for (const [themeId, accentId] of Object.entries(obj(r.accentByTheme))) {
    const theme = THEMES.find((t) => t.id === themeId);
    if (theme && theme.accents.some((a) => a.id === accentId)) accentByTheme[themeId] = accentId as string;
  }
  const backgroundByTheme: Record<string, BackgroundId> = {};
  for (const [themeId, bg] of Object.entries(obj(r.backgroundByTheme))) {
    if (themeIds.includes(themeId) && isBackgroundId(bg)) backgroundByTheme[themeId] = bg;
  }
  // Before backgrounds were kept per theme, one choice ("background") applied to every theme: keep it for the
  // theme that was in use, so nothing the person picked is lost and the other themes get their own.
  if (r.backgroundByTheme === undefined && isBackgroundId(r.background)) {
    backgroundByTheme[pick(r.themeId, themeIds, d.themeId)] = r.background;
  }
  const u = obj(r.user);
  const sb = obj(r.sidebar);
  const g = obj(r.general);
  const ss = obj(r.sessions);
  const sk = obj(r.skills);
  const dk = obj(r.desktop);
  const nt = obj(r.notifications);
  const us = obj(r.usage);
  const rt = obj(r.routing);
  const ar = obj(r.autoRouting);
  const vo = obj(r.voice);
  const br = obj(r.browser);
  const envObj = obj(r.environment);
  const bt = obj(r.backgroundTasks);
  const ap = obj(r.appearance);
  const sc = obj(r.shortcuts);
  const shortcuts: Record<string, string> = {};
  for (const [k, v] of Object.entries(sc)) {
    if (k.length > 0 && k.length <= 40 && typeof v === "string" && v.trim().length > 0 && v.trim().length <= 40) {
      shortcuts[k] = v.trim();
    }
  }
  const rawFontSize =
    typeof ap.fontSize === "number" && Number.isFinite(ap.fontSize) ? Math.round(ap.fontSize) : d.appearance.fontSize;
  const rawVolume =
    typeof nt.volume === "number" && Number.isFinite(nt.volume) ? Math.round(nt.volume) : d.notifications.volume;
  const parseThinking = (v: unknown): ThinkingDisplay => {
    if (v === "Verbose" || v === "expanded") return "Verbose";
    if (v === "Folded" || v === "collapsed") return "Folded";
    if (v === "Hidden" || v === "hidden") return "Hidden";
    return d.sessions.thinking;
  };
  const flag = <K extends keyof Settings["notifications"]>(k: K) =>
    typeof nt[k] === "boolean" ? (nt[k] as boolean) : d.notifications[k];
  // Agent and model ids: no spaces or control characters.
  const id = (v: unknown, max = 200) =>
    typeof v === "string" && v.length <= max && [...v].every((c) => c.charCodeAt(0) > 32) ? v : "";
  return {
    version: SETTINGS_VERSION,
    themeId: pick(r.themeId, themeIds, d.themeId),
    themeFollowSystem: typeof r.themeFollowSystem === "boolean" ? r.themeFollowSystem : d.themeFollowSystem,
    lightThemeId: pick(r.lightThemeId, themeIds, d.lightThemeId),
    darkThemeId: pick(r.darkThemeId, themeIds, d.darkThemeId),
    accentByTheme,
    backgroundByTheme,
    messages: pick(r.messages, ["bubbles", "flat"] as const, d.messages),
    user: {
      name: cleanName(u.name),
      avatar: pick(u.avatar, ["initials", "glyph", "photo"] as const, d.user.avatar),
      photo: cleanPhoto(u.photo),
      glyph: pick(u.glyph, AVATAR_GLYPHS, d.user.glyph),
      shape: pick(u.shape, AVATAR_SHAPES, d.user.shape),
      color: pick(u.color, AVATAR_COLORS, d.user.color),
    },
    agentAvatars: pick(r.agentAvatars, ["glyph", "initials", "photo"] as const, d.agentAvatars),
    agentPhoto: cleanPhoto(r.agentPhoto),
    sidebar: {
      groupBy: pick(sb.groupBy, GROUP_BY, d.sidebar.groupBy),
      sortBy: pick(sb.sortBy, SORT_BY, d.sidebar.sortBy),
      details: typeof sb.details === "boolean" ? sb.details : d.sidebar.details,
      collapsed: typeof sb.collapsed === "boolean" ? sb.collapsed : d.sidebar.collapsed,
      showEmptyGroups: typeof sb.showEmptyGroups === "boolean" ? sb.showEmptyGroups : d.sidebar.showEmptyGroups,
      sections: Array.isArray(sb.sections)
        ? sb.sections
            .filter(
              (s: unknown) =>
                s &&
                typeof s === "object" &&
                typeof (s as { id?: unknown }).id === "string" &&
                typeof (s as { label?: unknown }).label === "string",
            )
            .map((s: { id: string; label: string }) => ({ id: s.id, label: s.label }))
        : d.sidebar.sections,
      hideTempFolders: typeof sb.hideTempFolders === "boolean" ? sb.hideTempFolders : d.sidebar.hideTempFolders,
      hiddenFolders: cleanFolderList(sb.hiddenFolders),
      statusLabels: typeof sb.statusLabels === "boolean" ? sb.statusLabels : d.sidebar.statusLabels,
      navItems: cleanNavItems(sb.navItems),
    },
    seenWhatsNew: typeof r.seenWhatsNew === "string" && /^\d+\.\d+\.\d+$/.test(r.seenWhatsNew) ? r.seenWhatsNew : "",
    trustedFolders: cleanTrustedFolders(r.trustedFolders),
    general: {
      enterSends: typeof g.enterSends === "boolean" ? g.enterSends : d.general.enterSends,
      followUp: pick(g.followUp, ["steer", "queue"] as const, d.general.followUp),
      layout: pick(g.layout, ["software", "knowledge"] as const, d.general.layout),
    },
    sessions: {
      overviewOrder: cleanOverviewOrder(ss.overviewOrder),
      overviewCollapsed: cleanOverviewCollapsed(ss.overviewCollapsed),
      agent: id(ss.agent) || "auto",
      model: id(ss.model),
      branchPrefix: parseBranchPrefix(ss.branchPrefix),
      autoArchiveDays: (AUTO_ARCHIVE_DAYS as readonly unknown[]).includes(ss.autoArchiveDays)
        ? (ss.autoArchiveDays as number)
        : d.sessions.autoArchiveDays,
      mode: pick(ss.mode, PERMISSION_MODES, d.sessions.mode),
      thinking: parseThinking(ss.thinking),
      verboseTools: typeof ss.verboseTools === "boolean" ? ss.verboseTools : d.sessions.verboseTools,
      maxStack: (MAX_STACK_OPTIONS as readonly unknown[]).includes(ss.maxStack)
        ? (ss.maxStack as number)
        : d.sessions.maxStack,
      suggestNext: typeof ss.suggestNext === "boolean" ? ss.suggestNext : d.sessions.suggestNext,
    },
    skills: {
      autoConnect: typeof sk.autoConnect === "boolean" ? sk.autoConnect : d.skills.autoConnect,
      disabledIds: Array.isArray(sk.disabledIds)
        ? [
            ...new Set(
              sk.disabledIds
                .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
                .map((x) => x.trim().slice(0, 100)),
            ),
          ].slice(0, 200)
        : [],
    },
    workspaces: parseWorkspaces(r.workspaces),
    backgroundTasks: {
      maxConcurrent:
        typeof bt?.maxConcurrent === "number" &&
        Number.isFinite(bt.maxConcurrent) &&
        bt.maxConcurrent >= 0 &&
        bt.maxConcurrent <= 8
          ? bt.maxConcurrent
          : d.backgroundTasks.maxConcurrent,
    },
    schedules: parseSchedules(r.schedules),
    activeWorkspaceId: typeof r.activeWorkspaceId === "string" ? r.activeWorkspaceId.slice(0, 100) : "",
    desktop: {
      keepAwake: typeof dk.keepAwake === "boolean" ? dk.keepAwake : d.desktop.keepAwake,
      checkUpdates:
        dk.updateMode === "off"
          ? false
          : typeof dk.checkUpdates === "boolean"
            ? dk.checkUpdates
            : d.desktop.checkUpdates,
      updateMode: pick(
        dk.updateMode,
        ["off", "notify", "auto"] as const,
        dk.checkUpdates === false ? "off" : d.desktop.updateMode,
      ),
      autoCompactPercent: (AUTO_COMPACT_PERCENTS as readonly unknown[]).includes(dk.autoCompactPercent)
        ? (dk.autoCompactPercent as number)
        : d.desktop.autoCompactPercent,
      engineMode: pick(dk.engineMode, ["opencode", "native"] as const, d.desktop.engineMode),
      tray: typeof dk.tray === "boolean" ? dk.tray : d.desktop.tray,
    },
    notifications: {
      approval: flag("approval"),
      question: flag("question"),
      done: flag("done"),
      sound: flag("sound"),
      badge: flag("badge"),
      bounce: flag("bounce"),
      volume: Math.min(100, Math.max(0, rawVolume)),
    },
    appearance: {
      font: pick(ap.font, ["theme", "system", "mono"] as const, d.appearance.font),
      fontSize: Math.min(18, Math.max(13, rawFontSize)),
      contrast: pick(ap.contrast, ["default", "strong"] as const, d.appearance.contrast),
      reduceMotion: typeof ap.reduceMotion === "boolean" ? ap.reduceMotion : d.appearance.reduceMotion,
      movingBackground: typeof ap.movingBackground === "boolean" ? ap.movingBackground : d.appearance.movingBackground,
    },
    shortcuts,
    usage: {
      proxyLogDir: parseProxyLogDir(us.proxyLogDir),
    },
    routing: {
      agentRoutes: parseAgentRoutes(rt.agentRoutes),
    },
    autoRouting: {
      enabled: typeof ar.enabled === "boolean" ? ar.enabled : d.autoRouting.enabled,
      tiers: {
        cheap: id(obj(ar.tiers).cheap),
        best: id(obj(ar.tiers).best),
        vision: id(obj(ar.tiers).vision),
      },
    },
    voice: {
      enabled: typeof vo.enabled === "boolean" ? vo.enabled : d.voice.enabled,
      silenceMs: (() => {
        const n =
          typeof vo.silenceMs === "number" && Number.isFinite(vo.silenceMs)
            ? Math.round(vo.silenceMs)
            : d.voice.silenceMs;
        return Math.min(10_000, Math.max(300, n));
      })(),
      readBack: typeof vo.readBack === "boolean" ? vo.readBack : d.voice.readBack,
      language: typeof vo.language === "string" && vo.language.length <= 10 ? vo.language : d.voice.language,
      realtime: typeof vo.realtime === "boolean" ? vo.realtime : d.voice.realtime,
    },
    browser: {
      openLinks: pick(br.openLinks, ["random", "default"] as const, d.browser.openLinks),
      downloadDir: parseProxyLogDir(br.downloadDir),
      sitePolicy: pick(br.sitePolicy, ["all", "ask", "listed"] as const, d.browser.sitePolicy),
      allowedSites: cleanFolderList(br.allowedSites),
      blockedSites: cleanFolderList(br.blockedSites),
    },
    environment: {
      variables: Object.fromEntries(
        Object.entries(obj(envObj.variables))
          .filter(([k, v]) => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k) && typeof v === "string" && v.length <= 2000)
          .slice(0, 100),
      ) as Record<string, string>,
    },
  };
}

function load(storage: Storage | undefined): Settings {
  try {
    const text = storage?.getItem(SETTINGS_KEY);
    return parseSettings(text ? JSON.parse(text) : {});
  } catch {
    return parseSettings({});
  }
}

export function createSettings(storage: Storage | undefined = globalThis.localStorage) {
  const [settings, setSettings] = createStore<Settings>(load(storage));

  const save = () => {
    try {
      storage?.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch {
      // Storage full or blocked: the choice still applies until the app closes.
    }
  };

  /** Apply a change and keep it. */
  const update = (fn: (draft: Settings) => Settings) => {
    setSettings(reconcile(parseSettings(fn(JSON.parse(JSON.stringify(settings)) as Settings))));
    save();
  };

  /** Another window of the app changed the settings: follow it. */
  const onStorage = (e: StorageEvent) => {
    if (e.key === SETTINGS_KEY) setSettings(reconcile(load(storage)));
  };
  globalThis.addEventListener?.("storage", onStorage);
  const dispose = () => globalThis.removeEventListener?.("storage", onStorage);

  /** Appearance's Reset: the look goes back to the defaults; your name, the sidebar and What's new are kept. */
  const reset = () =>
    update((d) => ({
      ...DEFAULT_SETTINGS,
      user: { ...DEFAULT_SETTINGS.user, name: d.user.name },
      sidebar: d.sidebar,
      seenWhatsNew: d.seenWhatsNew,
      general: d.general,
      sessions: d.sessions,
      notifications: d.notifications,
      shortcuts: d.shortcuts,
      usage: d.usage,
      routing: d.routing,
      autoRouting: DEFAULT_SETTINGS.autoRouting,
      voice: d.voice,
    }));

  return { settings, update, reset, dispose };
}

export type SettingsApi = ReturnType<typeof createSettings>;

/** The theme in use: the fixed one, or the light/dark pair when following the system. */
export function activeThemeId(
  s: Pick<Settings, "themeId" | "themeFollowSystem" | "lightThemeId" | "darkThemeId">,
  systemDark: boolean,
): string {
  if (!s.themeFollowSystem) return s.themeId;
  return systemDark ? s.darkThemeId : s.lightThemeId;
}

/** The chat background for a theme: the person's choice for it, else the theme's own. */
export function chatBackground(s: Pick<Settings, "backgroundByTheme">, theme: Theme): BackgroundId {
  return s.backgroundByTheme[theme.id] ?? theme.background;
}
