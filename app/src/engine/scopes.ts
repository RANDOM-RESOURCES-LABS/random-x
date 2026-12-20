// Hierarchical 4-Tier Configuration Scopes (D21):
// Resolves Connectors, Skills, Memory scope, Instructions and Auto-Compaction thresholds across
// Global -> Workspace -> Project -> Session with deterministic precedence and provenance reporting.
// Scope overrides live in localStorage on this device; engine-side sync copies a workspace value
// into each of its projects so every project in a workspace stays in sync.

import { createSignal } from "solid-js";

export const CONFIG_SCOPES = ["global", "workspace", "project", "session"] as const;
export type ConfigScope = (typeof CONFIG_SCOPES)[number];

export type MemoryScopeKind = "project" | "workspace" | "global";

export interface ScopedOverrideRecord {
  connectors?: Record<string, boolean>;
  skills?: Record<string, boolean>;
  autoCompactPercent?: number;
  memoryScope?: MemoryScopeKind;
  /** Instructions text applied at this scope (global rules, workspace/project/session notes). */
  instructions?: string;
}

type ScopeStoreData = Record<string, ScopedOverrideRecord>;

const STORAGE_KEY = "random-x.scopes.v1";

function loadStore(): ScopeStoreData {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as ScopeStoreData) : {};
  } catch {
    return {};
  }
}

function saveStore(data: ScopeStoreData): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch {
    // Storage unavailable
  }
}

export function scopeStorageKey(scope: ConfigScope, targetKey?: string): string {
  if (scope === "global") return "global";
  const clean = (targetKey ?? "default").trim().replace(/[\\/]+$/, "") || "default";
  return `${scope}:${clean}`;
}

export function getScopeRecord(scope: ConfigScope, targetKey?: string): ScopedOverrideRecord {
  return scopeStore()[scopeStorageKey(scope, targetKey)] ?? {};
}

/** The instructions text stored at a scope, or "" when none is set. */
export function getScopeInstructions(scope: ConfigScope, targetKey?: string): string {
  return getScopeRecord(scope, targetKey).instructions ?? "";
}

export function setScopePatch(
  scope: ConfigScope,
  targetKey: string | undefined,
  patch: Partial<ScopedOverrideRecord>,
): void {
  const key = scopeStorageKey(scope, targetKey);
  setScopeStore((prev) => {
    const cur = prev[key] ?? {};
    const next: ScopeStoreData = {
      ...prev,
      [key]: {
        ...cur,
        ...patch,
        ...(patch.connectors ? { connectors: { ...(cur.connectors ?? {}), ...patch.connectors } } : {}),
        ...(patch.skills ? { skills: { ...(cur.skills ?? {}), ...patch.skills } } : {}),
      },
    };
    saveStore(next);
    return next;
  });
}

export function clearScopeOverrides(scope: ConfigScope, targetKey?: string): void {
  const key = scopeStorageKey(scope, targetKey);
  setScopeStore((prev) => {
    const next = { ...prev };
    delete next[key];
    saveStore(next);
    return next;
  });
}

export interface EffectiveScopedConfig {
  autoCompactPercent: number;
  autoCompactSource: ConfigScope;
  memoryScope: MemoryScopeKind;
  memorySource: ConfigScope;
  /** Resolved instructions text and the scope it came from ("" = none set). */
  instructions: string;
  instructionsSource: ConfigScope;
  isConnectorEnabled: (name: string, fallback: boolean) => { enabled: boolean; source: ConfigScope };
  isSkillEnabled: (id: string, fallback: boolean) => { enabled: boolean; source: ConfigScope };
}

/** Merge Global -> Workspace -> Project -> Session overrides in strict D21 precedence order. */
export function resolveScopedConfig(input: {
  workspaceId?: string;
  projectDir?: string;
  sessionKey?: string;
  globalAutoCompactPercent: number;
}): EffectiveScopedConfig {
  const layers: Array<{ scope: ConfigScope; rec: ScopedOverrideRecord }> = [
    { scope: "global", rec: getScopeRecord("global") },
    ...(input.workspaceId
      ? [{ scope: "workspace" as const, rec: getScopeRecord("workspace", input.workspaceId) }]
      : []),
    ...(input.projectDir ? [{ scope: "project" as const, rec: getScopeRecord("project", input.projectDir) }] : []),
    ...(input.sessionKey ? [{ scope: "session" as const, rec: getScopeRecord("session", input.sessionKey) }] : []),
  ];

  let autoCompactPercent = input.globalAutoCompactPercent;
  let autoCompactSource: ConfigScope = "global";
  let memoryScope: MemoryScopeKind = "project";
  let memorySource: ConfigScope = "global";
  let instructions = "";
  let instructionsSource: ConfigScope = "global";

  for (const { scope, rec } of layers) {
    if (typeof rec.autoCompactPercent === "number") {
      autoCompactPercent = rec.autoCompactPercent;
      autoCompactSource = scope;
    }
    if (rec.memoryScope) {
      memoryScope = rec.memoryScope;
      memorySource = scope;
    }
    if (rec.instructions) {
      instructions = rec.instructions;
      instructionsSource = scope;
    }
  }

  const isConnectorEnabled = (name: string, fallback: boolean) => {
    let enabled = fallback;
    let source: ConfigScope = "global";
    for (const { scope, rec } of layers) {
      if (rec.connectors && typeof rec.connectors[name] === "boolean") {
        enabled = rec.connectors[name];
        source = scope;
      }
    }
    return { enabled, source };
  };

  const isSkillEnabled = (id: string, fallback: boolean) => {
    let enabled = fallback;
    let source: ConfigScope = "global";
    for (const { scope, rec } of layers) {
      if (rec.skills && typeof rec.skills[id] === "boolean") {
        enabled = rec.skills[id];
        source = scope;
      }
    }
    return { enabled, source };
  };

  return {
    autoCompactPercent,
    autoCompactSource,
    memoryScope,
    memorySource,
    instructions,
    instructionsSource,
    isConnectorEnabled,
    isSkillEnabled,
  };
}

/**
 * D21 engine-side sync: copy a workspace scope value into each of its projects, keeping every
 * project in the workspace in sync. Pure over the scope store; a caller persists the result.
 */
export function syncWorkspaceToProjects(workspaceId: string, projectDirs: string[]): void {
  const workspaceRec = getScopeRecord("workspace", workspaceId);
  if (!workspaceRec || Object.keys(workspaceRec).length === 0) return;
  for (const dir of projectDirs) {
    const clean = dir.trim().replace(/[\\/]+$/, "") || "default";
    setScopePatch("project", clean, {
      ...(workspaceRec.connectors ? { connectors: { ...workspaceRec.connectors } } : {}),
      ...(workspaceRec.skills ? { skills: { ...workspaceRec.skills } } : {}),
      ...(typeof workspaceRec.autoCompactPercent === "number"
        ? { autoCompactPercent: workspaceRec.autoCompactPercent }
        : {}),
      ...(workspaceRec.memoryScope ? { memoryScope: workspaceRec.memoryScope } : {}),
      ...(workspaceRec.instructions ? { instructions: workspaceRec.instructions } : {}),
    });
  }
}

const [scopeStore, setScopeStore] = createSignal<ScopeStoreData>(loadStore());
