// Dedicated Artifact Surface engine:
// Manages persistent real-time artifacts with version history, incremental line-diff patching,
// and direct application back to the working directory.

import { createSignal } from "solid-js";
import type { Engine } from "./store";

export type ArtifactKind = "html" | "svg" | "markdown" | "code" | "diff" | "screenshot";

export interface ArtifactVersion {
  version: number;
  content: string;
  summary: string;
  createdAt: number;
}

export interface ArtifactItem {
  id: string;
  title: string;
  kind: ArtifactKind;
  targetPath?: string;
  versions: ArtifactVersion[];
  updatedAt: number;
}

export interface DiffLine {
  kind: "same" | "add" | "del";
  text: string;
}

/** Compute a clean line-level version diff between two artifact snapshots. */
export function computeLineDiff(before: string, after: string): DiffLine[] {
  const a = before.split(/\r?\n/);
  const b = after.split(/\r?\n/);
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      out.push({ kind: "same", text: a[i] });
      i++;
      j++;
    } else if (j < b.length && (i >= a.length || a[i] !== b[j])) {
      // Look ahead 1-3 lines to resynchronize cleanly
      const matchInB = i < a.length ? b.slice(j + 1, j + 4).indexOf(a[i]) : -1;
      const matchInA = j < b.length ? a.slice(i + 1, i + 4).indexOf(b[j]) : -1;
      if (matchInB >= 0 && (matchInA < 0 || matchInB <= matchInA)) {
        out.push({ kind: "add", text: b[j++] });
      } else if (matchInA >= 0) {
        out.push({ kind: "del", text: a[i++] });
      } else {
        if (i < a.length) out.push({ kind: "del", text: a[i++] });
        if (j < b.length) out.push({ kind: "add", text: b[j++] });
      }
    }
  }
  return out;
}

export function createArtifactStore(engine: Engine, machineId: string, directory: () => string | undefined) {
  const [artifacts, setArtifacts] = createSignal<ArtifactItem[]>([]);
  const [selectedId, setSelectedId] = createSignal<string | null>(null);

  const upsert = (input: {
    id: string;
    title: string;
    kind: ArtifactKind;
    content: string;
    targetPath?: string;
    summary?: string;
  }): ArtifactItem => {
    const now = Date.now();
    let saved!: ArtifactItem;
    setArtifacts((prev) => {
      const existing = prev.find((a) => a.id === input.id);
      if (existing) {
        const nextVer = (existing.versions[existing.versions.length - 1]?.version ?? 0) + 1;
        saved = {
          ...existing,
          title: input.title,
          kind: input.kind,
          targetPath: input.targetPath ?? existing.targetPath,
          updatedAt: now,
          versions: [
            ...existing.versions,
            { version: nextVer, content: input.content, summary: input.summary ?? `v${nextVer}`, createdAt: now },
          ],
        };
        return prev.map((a) => (a.id === input.id ? saved : a));
      }
      saved = {
        id: input.id,
        title: input.title,
        kind: input.kind,
        targetPath: input.targetPath,
        updatedAt: now,
        versions: [{ version: 1, content: input.content, summary: input.summary ?? "v1", createdAt: now }],
      };
      return [saved, ...prev];
    });
    setSelectedId(saved.id);
    engine.sync.bump("artifacts", saved.targetPath);
    // Keep the same file the agent's artifact tools write, so both sides see every version.
    const dir = directory();
    if (dir) {
      const { updatedAt: _u, ...rec } = saved;
      void _u;
      try {
        void engine
          .client(machineId)
          .experimental.file.write({
            location: { directory: dir },
            path: `.random/artifacts/${saved.id.replace(/[^a-zA-Z0-9._-]+/g, "-")}.json`,
            payload: new TextEncoder().encode(JSON.stringify(rec, null, 2)),
          })
          .catch(() => undefined);
      } catch {
        // No engine connection (tests, offline machine): the artifact stays in memory.
      }
    }
    return saved;
  };

  /** Apply an incremental replacement patch to the newest version of an artifact. */
  const patch = (
    id: string,
    target: string,
    replacement: string,
    summary?: string,
  ): { ok: boolean; error?: string } => {
    const cur = artifacts().find((a) => a.id === id);
    if (!cur) return { ok: false, error: `Artifact ${id} not found.` };
    const latest = cur.versions[cur.versions.length - 1];
    if (!latest || !latest.content.includes(target)) {
      return { ok: false, error: "Target snippet was not found in the latest artifact version." };
    }
    upsert({
      id: cur.id,
      title: cur.title,
      kind: cur.kind,
      targetPath: cur.targetPath,
      content: latest.content.replace(target, replacement),
      summary: summary ?? `Patched v${latest.version + 1}`,
    });
    return { ok: true };
  };

  /** Apply an artifact's version content directly back to the working directory via OpenCode file.write. */
  const applyToWorkingDir = async (id: string, versionNumber?: number, overridePath?: string): Promise<string> => {
    const dir = directory();
    if (!dir) throw new Error("No working folder is attached to this session.");
    const item = artifacts().find((a) => a.id === id);
    if (!item) throw new Error(`Artifact ${id} not found.`);
    const ver =
      versionNumber != null
        ? item.versions.find((v) => v.version === versionNumber)
        : item.versions[item.versions.length - 1];
    if (!ver) throw new Error("Artifact version not found.");
    const targetPath = (overridePath ?? item.targetPath ?? "").trim();
    if (!targetPath) throw new Error("Specify a target file path before applying to the working directory.");
    await engine.hooks.runWithHooks("file.edit", { machineId, directory: dir, target: targetPath }, async () => {
      await engine.client(machineId).experimental.file.write({
        location: { directory: dir },
        path: targetPath,
        payload: new TextEncoder().encode(ver.content),
      });
      return { result: targetPath };
    });
    engine.sync.bump("files", targetPath);
    engine.sync.bump("git", targetPath);
    return targetPath;
  };

  /** Read the artifacts agents saved in `<project>/.random/artifacts/*.json` (merged with ones made here). */
  const load = async (): Promise<void> => {
    const dir = directory();
    if (!dir) return;
    const c = engine.client(machineId);
    let names: string[];
    try {
      const res = await c.file.list({ location: { directory: dir }, path: ".random/artifacts" });
      names = res.data.filter((f) => f.type !== "directory" && f.path.endsWith(".json")).map((f) => f.path);
    } catch {
      return; // no artifacts folder yet
    }
    const dec = new TextDecoder();
    const loaded: ArtifactItem[] = [];
    for (const path of names) {
      try {
        const rel = path.includes(".random/") ? path.slice(path.indexOf(".random/")) : `.random/artifacts/${path}`;
        const rec = JSON.parse(dec.decode(await c.file.read({ location: { directory: dir }, path: rel }))) as Omit<
          ArtifactItem,
          "updatedAt"
        >;
        if (!rec?.id || !Array.isArray(rec.versions) || rec.versions.length === 0) continue;
        loaded.push({ ...rec, updatedAt: rec.versions[rec.versions.length - 1].createdAt ?? 0 });
      } catch {
        // A half-written or foreign file: skip it.
      }
    }
    setArtifacts((prev) => {
      const byId = new Map(prev.map((a) => [a.id, a]));
      for (const a of loaded) {
        const mine = byId.get(a.id);
        if (!mine || a.versions.length >= mine.versions.length) byId.set(a.id, a);
      }
      return [...byId.values()].sort((x, y) => y.updatedAt - x.updatedAt);
    });
  };

  return {
    load,
    artifacts,
    selectedId,
    setSelectedId,
    selected: () => artifacts().find((a) => a.id === selectedId()) ?? artifacts()[0] ?? null,
    upsert,
    patch,
    applyToWorkingDir,
  };
}

export type ArtifactStore = ReturnType<typeof createArtifactStore>;
