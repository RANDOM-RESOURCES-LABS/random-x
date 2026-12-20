// Folder trust, as in Claude's apps: before the first session in a folder, the person says whether they trust what is
// in it (files there, such as AGENTS.md or .random/INSTRUCTIONS.md, can steer the agent). Trust is kept per machine
// on this device, covers the folders inside, and never spreads from a home folder or a drive's top level downwards.
// RANDOM's own "No folder" scratch folders are always trusted: RANDOM made them empty.

import { isScratch } from "./sessions";

export interface TrustedFolder {
  machineId: string;
  directory: string;
  /** When the person trusted it (ms). */
  at: number;
}

export const TRUSTED_FOLDERS_MAX = 200;
const PATH_MAX = 1000;

const slashes = (p: string) => p.replace(/\\/g, "/").replace(/(.)\/+$/, "$1");
const caseless = (p: string) => /^[a-z]:\//i.test(p);
const key = (p: string) => (caseless(p) ? p.toLowerCase() : p);

/** A folder whose trust must not cover everything below it: a drive's top level, a home folder or the homes' parent. */
export function isBroadFolder(directory: string): boolean {
  const d = slashes(directory);
  return (
    d === "/" ||
    /^[a-z]:\/?$/i.test(d) ||
    /^(\/Users|\/home|[a-z]:\/users)$/i.test(d) ||
    /^(\/Users\/[^/]+|\/home\/[^/]+|\/root|\/var\/root|[a-z]:\/users\/[^/]+)$/i.test(d)
  );
}

/** Whether a new session may start in this folder without asking. */
export function isTrusted(list: readonly TrustedFolder[], machineId: string, directory: string): boolean {
  if (isScratch(directory)) return true;
  const d = key(slashes(directory));
  return list.some((t) => {
    if (t.machineId !== machineId) return false;
    const base = key(slashes(t.directory));
    if (d === base) return true;
    return !isBroadFolder(t.directory) && d.startsWith(base.endsWith("/") ? base : `${base}/`);
  });
}

/** The list with this folder trusted (newest first; an existing entry moves to the top). */
export function withTrusted(
  list: readonly TrustedFolder[],
  machineId: string,
  directory: string,
  now = Date.now(),
): TrustedFolder[] {
  const d = key(slashes(directory));
  const rest = list.filter((t) => !(t.machineId === machineId && key(slashes(t.directory)) === d));
  return [{ machineId, directory, at: now }, ...rest].slice(0, TRUSTED_FOLDERS_MAX);
}

/** The list without this folder. */
export function withoutTrusted(list: readonly TrustedFolder[], machineId: string, directory: string): TrustedFolder[] {
  const d = key(slashes(directory));
  return list.filter((t) => !(t.machineId === machineId && key(slashes(t.directory)) === d));
}

/** Stored trust as it was saved, possibly old or edited by hand: keep only well-formed, unique entries. */
export function cleanTrustedFolders(v: unknown): TrustedFolder[] {
  if (!Array.isArray(v)) return [];
  const out: TrustedFolder[] = [];
  const seen = new Set<string>();
  for (const x of v) {
    if (!x || typeof x !== "object") continue;
    const { machineId, directory, at } = x as Record<string, unknown>;
    if (typeof machineId !== "string" || !machineId || machineId.length > 200) continue;
    if (typeof directory !== "string" || !directory.trim() || directory.length > PATH_MAX) continue;
    const id = `${machineId}\n${key(slashes(directory.trim()))}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      machineId,
      directory: directory.trim(),
      at: typeof at === "number" && Number.isFinite(at) && at > 0 ? at : 0,
    });
    if (out.length >= TRUSTED_FOLDERS_MAX) break;
  }
  return out;
}
