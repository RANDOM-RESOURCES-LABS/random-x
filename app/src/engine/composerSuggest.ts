// What the message box offers while typing (like Claude Code): `@` finds files and folders in the session's folder,
// `/` at the start lists commands: the app's own (compact, new session, agents) and saved ones (Markdown prompts in
// `.claude/commands`, `.random/commands`, `~/.claude/commands`, ...), plus skills. The engine side is
// `native_engine/composer.rs`; this file holds the parts that need no engine (token under the caret, ranking,
// filling in a command), so they are tested on their own.

import { invoke, remoteMode } from "./bridge";
import { desktop } from "./platform";

export type SuggestTrigger = "@" | "/";

/** The `@word` or leading `/word` the caret is in, and where it sits in the text. */
export interface ActiveToken {
  trigger: SuggestTrigger;
  query: string;
  start: number;
  end: number;
}

export interface SuggestItem {
  /** Stable key for the list. */
  id: string;
  /** What the list shows first (a path, or `/name`). */
  label: string;
  detail?: string;
  /** Small tag on the right: "Folder", "Project", "Skill", ... */
  tag?: string;
  /** Text that replaces the token (a trailing space is added). */
  insert: string;
}

/**
 * The token under the caret. `@` counts at the start or after a space or bracket (not in an email address);
 * `/` only as the first thing in the box, so paths written in a message never open the list.
 */
export function activeToken(text: string, caret: number): ActiveToken | null {
  const before = text.slice(0, caret);
  const at = /(^|[\s([{"'])@([^\s@]*)$/.exec(before);
  if (at) {
    const start = before.length - at[2].length - 1;
    return { trigger: "@", query: at[2], start, end: caret + wordTail(text, caret) };
  }
  const slash = /^\s*\/([\w:.-]*)$/.exec(before);
  if (slash) {
    const start = before.indexOf("/");
    return { trigger: "/", query: slash[1], start, end: caret + wordTail(text, caret) };
  }
  return null;
}

function wordTail(text: string, caret: number): number {
  const m = /^[^\s]*/.exec(text.slice(caret));
  return m ? m[0].length : 0;
}

/** Text with the token replaced, and where the caret goes. */
export function applySuggestion(text: string, token: ActiveToken, insert: string): { text: string; caret: number } {
  const after = text.slice(token.end);
  const sep = after.startsWith(" ") ? "" : " ";
  const next = `${text.slice(0, token.start)}${insert}${sep}${after}`;
  return { text: next, caret: token.start + insert.length + 1 };
}

/** Names that start with the query first, then ones that contain it; case ignored; stable otherwise. */
export function rankByName<T>(items: T[], query: string, name: (t: T) => string): T[] {
  const q = query.toLowerCase();
  if (!q) return items;
  const starts: T[] = [];
  const contains: T[] = [];
  for (const it of items) {
    const n = name(it).toLowerCase();
    if (n.startsWith(q)) starts.push(it);
    else if (n.includes(q)) contains.push(it);
  }
  return [...starts, ...contains];
}

/** A command's text with what was typed after it filled in (same rules as the engine's `expand_command`). */
export function expandCommand(body: string, args: string): string {
  const all = args.trim();
  const words = all.split(/\s+/).filter(Boolean);
  let used = false;
  const text = body.replace(/\$ARGUMENTS|\$([1-9])/g, (_m, d: string | undefined) => {
    used = true;
    return d ? (words[Number(d) - 1] ?? "") : all;
  });
  return !used && all ? `${text}\n\n${all}` : text;
}

/** `/name rest` → the name and the rest; null when the text is not a command. */
export function parseSlash(text: string): { name: string; args: string } | null {
  const m = /^\s*\/([\w:.-]+)(?:\s+([\s\S]*))?$/.exec(text);
  return m ? { name: m[1], args: m[2] ?? "" } : null;
}

export interface FileHit {
  path: string;
  kind: "file" | "directory";
}

export interface SavedCommand {
  name: string;
  description: string;
  argumentHint?: string;
  body: string;
  scope: "personal" | "project" | string;
  file: string;
}

/** Files and folders of a folder matching `query` (desktop app; the web build has no file search). */
export async function searchFiles(directory: string, query: string, limit = 20): Promise<FileHit[]> {
  if ((!desktop() && !remoteMode()) || !directory) return [];
  return invoke<FileHit[]>("native_engine_file_search", { directory, query, limit });
}

/** Saved commands for a folder (desktop app). */
export async function savedCommands(directory: string): Promise<SavedCommand[]> {
  if (!desktop() && !remoteMode()) return [];
  return invoke<SavedCommand[]>("native_engine_commands", { directory: directory || null });
}

export function fileItems(hits: FileHit[]): SuggestItem[] {
  return hits.map((h) => ({
    id: `f:${h.path}`,
    label: h.path,
    tag: h.kind === "directory" ? "Folder" : undefined,
    insert: `@${h.path}`,
  }));
}

/** The `/` list: the app's own commands, then saved ones, then skills; one entry per name, best match first. */
export function commandItems(
  query: string,
  builtins: Array<{ name: string; description: string }>,
  saved: SavedCommand[],
  skills: Array<{ name: string; description?: string }>,
): SuggestItem[] {
  const all: SuggestItem[] = [
    ...builtins.map((c) => ({ id: `b:${c.name}`, label: `/${c.name}`, detail: c.description, insert: `/${c.name}` })),
    ...saved.map((c) => ({
      id: `c:${c.name}`,
      label: `/${c.name}${c.argumentHint ? ` ${c.argumentHint}` : ""}`,
      detail: c.description,
      tag: c.scope === "project" ? "Project" : "Personal",
      insert: `/${c.name}`,
    })),
    ...skills.map((sk) => ({
      id: `s:${sk.name}`,
      label: `/${sk.name}`,
      detail: sk.description,
      tag: "Skill",
      insert: `/${sk.name}`,
    })),
  ];
  const seen = new Set<string>();
  return rankByName(all, query, (i) => i.insert.slice(1)).filter((i) => {
    if (seen.has(i.insert)) return false;
    seen.add(i.insert);
    return true;
  });
}

/** A saved `/command` becomes its prompt with what followed it filled in; other text is left as it is. */
export function expandSavedCommand(text: string, saved: SavedCommand[]): string {
  const slash = parseSlash(text);
  const cmd = slash && saved.find((c) => c.name === slash.name);
  return slash && cmd ? expandCommand(cmd.body, slash.args) : text;
}
