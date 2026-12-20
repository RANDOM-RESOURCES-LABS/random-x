// Machines whose engines the app talks to. "This computer" is found by itself (desktop app only); others are
// added by the person with an address. Their passwords live in the system keychain (desktop) or only in memory
// for this visit (web build), never in this list.

export const MACHINES_KEY = "random-x.machines";
export const LOCAL_ID = "local";

export interface Machine {
  id: string;
  name: string;
  /** "local" = this computer's engine, found automatically. */
  kind: "local" | "remote";
  /** Remote engines only. */
  url?: string;
}

const ID_RE = /^[a-z0-9-]{1,64}$/;

export function machineId(name: string, taken: string[]): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "machine";
  let id = base === LOCAL_ID ? `${base}-2` : base;
  for (let n = 2; taken.includes(id); n++) id = `${base}-${n}`;
  return id;
}

/** Accepts "server.local:4096", "http://10.0.0.5:4096/" etc.; returns a clean http(s) origin or null. */
export function cleanUrl(input: string): string | null {
  const raw = input.trim();
  if (!raw) return null;
  try {
    const u = new URL(/^https?:\/\//i.test(raw) ? raw : `http://${raw}`);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.username || u.password) return null;
    return u.origin;
  } catch {
    return null;
  }
}

export function parseMachines(raw: unknown): Machine[] {
  const list = Array.isArray(raw) ? raw : [];
  const out: Machine[] = [];
  for (const m of list) {
    if (!m || typeof m !== "object") continue;
    const r = m as Record<string, unknown>;
    const id = typeof r.id === "string" && ID_RE.test(r.id) && r.id !== LOCAL_ID ? r.id : null;
    const url = typeof r.url === "string" ? cleanUrl(r.url) : null;
    const name = typeof r.name === "string" ? r.name.trim().slice(0, 40) : "";
    if (!id || !url || !name || out.some((x) => x.id === id)) continue;
    out.push({ id, name, kind: "remote", url });
  }
  return out;
}

export function loadMachines(storage: Storage | undefined = globalThis.localStorage): Machine[] {
  try {
    return parseMachines(JSON.parse(storage?.getItem(MACHINES_KEY) ?? "[]"));
  } catch {
    return [];
  }
}

export function saveMachines(list: Machine[], storage: Storage | undefined = globalThis.localStorage): void {
  storage?.setItem(MACHINES_KEY, JSON.stringify(list.filter((m) => m.kind === "remote")));
}
