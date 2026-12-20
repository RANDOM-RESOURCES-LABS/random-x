// Permission modes, as in Claude's apps, for one session. Each mode is a short list of the engine's own permission
// rules kept on the session. Checked against the engine (2026-12-12): a session's rules come after the config's
// rules and the last matching rule wins, so a mode only overrides what it names. Modes never use "*" for the
// action, so the config's other rules (for example "github_* deny") keep working.

import type { SessionInfo } from "./types";

export const PERMISSION_MODES = ["project", "ask", "readonly", "auto"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export interface Rule {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
}

const all = (actions: string[], effect: Rule["effect"]): Rule[] =>
  actions.map((action) => ({ action, resource: "*", effect }));

export const MODE_RULES: Record<PermissionMode, Rule[]> = {
  /** The config's rules as they are (on this setup: edits allowed, commands asked except read-only ones). */
  project: [],
  ask: all(["edit", "write", "shell", "webfetch"], "ask"),
  readonly: [...all(["edit", "write", "shell"], "deny"), ...all(["webfetch"], "ask")],
  /** Edits and commands without asking; pushing with git still asks, and so does work outside the folder. */
  auto: [...all(["edit", "write", "shell"], "allow"), { action: "shell", resource: "git push*", effect: "ask" }],
};

export const MODE_LABEL: Record<PermissionMode, string> = {
  project: "Project rules",
  ask: "Ask before changes",
  readonly: "Read only",
  auto: "Allow edits and commands",
};

export const MODE_DETAIL: Record<PermissionMode, string> = {
  project: "Follow the rules in the engine's settings.",
  ask: "Ask before every file change, command or web page.",
  readonly: "Look and plan only: no file changes or commands.",
  auto: "Change files and run commands without asking. Pushing with git, and work outside the folder, still ask.",
};

const same = (a: readonly Rule[], b: readonly Rule[]) =>
  a.length === b.length &&
  a.every((r, i) => r.action === b[i].action && r.resource === b[i].resource && r.effect === b[i].effect);

/** The mode a session is in, or "custom" when its rules were set some other way. */
export function sessionMode(s: Pick<SessionInfo, "permissions"> | undefined): PermissionMode | "custom" {
  const rules = (s?.permissions ?? []) as readonly Rule[];
  return PERMISSION_MODES.find((m) => same(rules, MODE_RULES[m])) ?? "custom";
}
