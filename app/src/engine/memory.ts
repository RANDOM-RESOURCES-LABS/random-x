// Memory (G11): one fact per entry, an index the agent reads at the start of every turn.
//
// Same format as the native engine (`src-tauri/src/native_engine/memory.rs`), so the person, the agent and
// every machine read and write the same files:
//   <folder>/.random/memory/<name>.md   front matter (name, description, metadata.type) + the fact
//   <folder>/.random/memory/MEMORY.md   index, one line per entry: "- [Title](name.md) — description"
// Global memory lives in the home folder (`~/.random/memory/`), project memory in the project.
//
// Two stores: the native engine's own commands (desktop), or plain file reads/writes through any engine
// client (remote machines running another engine). Both refuse text that looks like a secret.

import { invoke } from "../platform/ipc";

export type MemoryScope = "global" | "project";
export type MemoryKind = "user" | "feedback" | "project" | "reference";
export const MEMORY_KINDS: readonly MemoryKind[] = ["user", "feedback", "project", "reference"];

export const KIND_LABEL: Record<MemoryKind, string> = {
  user: "About you",
  feedback: "How to work",
  project: "About the project",
  reference: "Where to look",
};

export interface MemoryEntry {
  name: string;
  description: string;
  type: MemoryKind;
  body: string;
  scope: MemoryScope;
  file: string;
  modified: number;
}

export interface MemoryStore {
  list(): Promise<MemoryEntry[]>;
  save(e: {
    scope: MemoryScope;
    name: string;
    description: string;
    type: MemoryKind;
    body: string;
  }): Promise<MemoryEntry>;
  remove(scope: MemoryScope, name: string): Promise<boolean>;
}

const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /\bgithub_pat_[A-Za-z0-9_]{40,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\bsk_live_[0-9a-zA-Z]{20,}/,
  /\b(password|passwd|secret|api[_-]?key|token)\s*[:=]\s*\S{8,}/i,
];

export function looksSecret(text: string): boolean {
  return SECRET_PATTERNS.some((re) => re.test(text));
}

/** Lowercase-dashed file-safe name (max 64). */
export function slug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

export function titleOf(name: string): string {
  return name
    .split("-")
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

const oneLine = (s: string) => s.split(/\s+/).filter(Boolean).join(" ");

export function serializeEntry(e: Pick<MemoryEntry, "name" | "description" | "type" | "body">): string {
  return `---\nname: ${e.name}\ndescription: ${oneLine(e.description)}\nmetadata:\n  type: ${e.type}\n---\n\n${e.body.trim()}\n`;
}

export function parseEntry(raw: string, file: string, scope: MemoryScope, modified = 0): MemoryEntry {
  let name = file.replace(/\.md$/, "");
  let description = "";
  let type: MemoryKind = "project";
  let body = raw.trim();
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (m) {
    body = m[2].trim();
    for (const line of m[1].split(/\r?\n/)) {
      const t = line.trim();
      if (t.startsWith("name:")) name = t.slice(5).trim();
      else if (t.startsWith("description:")) description = t.slice(12).trim();
      else if (t.startsWith("type:")) {
        const k = t.slice(5).trim() as MemoryKind;
        if (MEMORY_KINDS.includes(k)) type = k;
      }
    }
  }
  return { name, description, type, body, scope, file, modified };
}

export function buildIndex(entries: MemoryEntry[]): string {
  return [...entries]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((e) => `- [${titleOf(e.name)}](${e.file}) — ${e.description || "(no description)"}\n`)
    .join("");
}

/** Validate before saving (plain sentences for the screen). */
export function validateEntry(e: { name: string; body: string }): string | null {
  if (!slug(e.name)) return "Give the memory a short name, like prefers-small-commits.";
  if (!e.body.trim()) return "Write the fact itself.";
  if (e.body.length > 8 * 1024) return "Keep one fact per memory (under 8 KB).";
  if (looksSecret(e.body)) return "That looks like a secret (key, token or password). Memory never stores secrets.";
  return null;
}

interface NativeMemoryDto {
  name: string;
  description: string;
  type: MemoryKind;
  body: string;
  scope: MemoryScope;
  file: string;
  modified: number;
}

/** The native engine's memory commands (desktop). */
export function nativeMemoryStore(directory: string | null): MemoryStore {
  return {
    list: () => invoke<NativeMemoryDto[]>("native_engine_memory_list", { directory }),
    save: (e) => {
      const err = validateEntry(e);
      if (err) return Promise.reject(new Error(err));
      return invoke<NativeMemoryDto>("native_engine_memory_save", {
        directory,
        scope: e.scope,
        name: e.name,
        description: e.description,
        kind: e.type,
        body: e.body,
      });
    },
    remove: (scope, name) => invoke<boolean>("native_engine_memory_delete", { directory, scope, name }),
  };
}

/** Minimal file access any engine client offers. */
export interface MemoryFiles {
  list(dir: string): Promise<string[]>;
  read(path: string): Promise<string>;
  write(path: string, content: string): Promise<void>;
  remove?(path: string): Promise<void>;
}

/** Memory over plain files (remote machines). Deleting empties the file and drops it from the index. */
export function fileMemoryStore(files: MemoryFiles, homeDir: string | null, projectDir: string | null): MemoryStore {
  const dirOf = (scope: MemoryScope) => {
    const base = scope === "global" ? homeDir : projectDir;
    return base ? `${base.replace(/\/+$/, "")}/.random/memory` : null;
  };
  const listScope = async (scope: MemoryScope): Promise<MemoryEntry[]> => {
    const dir = dirOf(scope);
    if (!dir) return [];
    const names = await files.list(dir).catch(() => [] as string[]);
    const out: MemoryEntry[] = [];
    for (const n of names) {
      if (!n.endsWith(".md") || n === "MEMORY.md") continue;
      const raw = await files.read(`${dir}/${n}`).catch(() => "");
      if (raw.trim()) out.push(parseEntry(raw, n, scope));
    }
    return out;
  };
  const writeIndex = async (scope: MemoryScope) => {
    const dir = dirOf(scope);
    if (dir) await files.write(`${dir}/MEMORY.md`, buildIndex(await listScope(scope)));
  };
  return {
    async list() {
      return [...(await listScope("global")), ...(projectDir ? await listScope("project") : [])];
    },
    async save(e) {
      const err = validateEntry(e);
      if (err) throw new Error(err);
      const dir = dirOf(e.scope);
      if (!dir) throw new Error("There is no folder for that memory.");
      const name = slug(e.name);
      const entry: MemoryEntry = {
        name,
        description: oneLine(e.description).slice(0, 200),
        type: e.type,
        body: e.body.trim(),
        scope: e.scope,
        file: `${name}.md`,
        modified: Date.now(),
      };
      await files.write(`${dir}/${entry.file}`, serializeEntry(entry));
      await writeIndex(e.scope);
      return entry;
    },
    async remove(scope, name) {
      const dir = dirOf(scope);
      if (!dir) return false;
      const path = `${dir}/${slug(name)}.md`;
      if (files.remove) await files.remove(path);
      else await files.write(path, "");
      await writeIndex(scope);
      return true;
    },
  };
}

/** File access through an engine client (OpenCode-compatible `file.list/read` + `experimental.file.write`). */
export function engineMemoryFiles(client: {
  file: {
    list(p: {
      location: { directory: string };
    }): Promise<{ data: Array<{ path: string; name?: string; type: string }> }>;
    read(p: { location: { directory: string }; path: string }): Promise<Uint8Array>;
  };
  experimental: {
    file: { write(p: { location: { directory: string }; path: string; payload: Uint8Array }): Promise<unknown> };
  };
}): MemoryFiles {
  const split = (path: string) => {
    const i = path.lastIndexOf("/");
    return { dir: path.slice(0, i), name: path.slice(i + 1) };
  };
  return {
    list: async (dir) =>
      (await client.file.list({ location: { directory: dir } })).data
        .filter((f) => f.type !== "directory")
        .map((f) => f.name ?? f.path.replace(/^.*[\\/]/, "")),
    read: async (path) => {
      const { dir, name } = split(path);
      return new TextDecoder().decode(await client.file.read({ location: { directory: dir }, path: name }));
    },
    write: async (path, content) => {
      const { dir, name } = split(path);
      await client.experimental.file.write({
        location: { directory: dir },
        path: name,
        payload: new TextEncoder().encode(content),
      });
    },
  };
}
