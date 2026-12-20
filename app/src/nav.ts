// Moving between screens. Screens get this instead of reaching into App, so each can be tested on its own.

import type { ProjectRef, SessionFilter } from "./engine/sessions";

export type Screen =
  | "home"
  | "sessions"
  | "inbox"
  | "projects"
  | "settings"
  | "session"
  | "schedules"
  | "plugins"
  | "agents"
  | "artifacts";

/** The Plugins screen's tabs: connectors (MCP), plugins and skills in one place. */
export type PluginsTab = "connectors" | "plugins" | "skills";

export const SETTINGS_SECTIONS = [
  "general",
  "appearance",
  "shortcuts",
  "data",
  "models",
  "sessions",
  "environment",
  "permissions",
  "engine",
  "connectors",
  "plugins",
  "skills",
  "browser",
  "machines",
  "remote",
  "notifications",
  "about",
] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

export interface OpenSession {
  machineId: string;
  sessionID: string;
}

export interface Nav {
  go: (s: Screen) => void;
  /** Settings, open at one section. */
  openSettings: (section: SettingsSection) => void;
  /** The Plugins screen at one tab. */
  openPlugins: (tab: PluginsTab) => void;
  openSession: (t: OpenSession) => void;
  /** Home's start page, with this project chosen when given. */
  newSession: (project?: ProjectRef, agent?: string) => void;
  /** The agent a new session should start with when one was picked elsewhere (Agents screen); null = default. */
  startAgent: () => string | null;
  /** The project the person is working in (chosen on Home or Projects, or the open session's). */
  project: () => ProjectRef | null;
  setProject: (p: ProjectRef | null) => void;
  /** The Sessions page's filter; kept here so it survives moving between screens. */
  filter: () => SessionFilter;
  setFilter: (f: SessionFilter) => void;
  /** The open session's unsent draft, keyed "machineId:sessionID", so leaving and coming back to a chat keeps it. */
  draft: (key: string) => string;
  setDraft: (key: string, value: string) => void;
  /** Split view: the two open sessions side by side, or null when split view is off. */
  split: () => { left: OpenSession | null; right: OpenSession | null } | null;
  /** Open a session in split view: fills the left pane first, then the right. */
  openSplit: (t: OpenSession) => void;
  /** Close one pane of split view; the other pane becomes the single session. */
  closeSplit: (side: "left" | "right") => void;
  /** Stacked view: primary on the left, up to 5 stacked sessions on the right. */
  stack: () => { primary: OpenSession | null; secondary: OpenSession[] } | null;
  /** Open a session as the primary chat in stacked view. */
  openStack: (t: OpenSession) => void;
  /** Add a session to the stacked secondary (max 5). */
  addToStack: (t: OpenSession) => void;
  /** Remove a session from the stack. */
  removeFromStack: (t: OpenSession) => void;
  /** Swap the primary with a stacked secondary session. */
  swapStack: (t: OpenSession) => void;
  /** Close the stacked view entirely. */
  closeStack: () => void;
}
