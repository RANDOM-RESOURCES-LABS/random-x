// Bi-directional workspace synchronization: keeps Files, Editor, Git Review, Terminal, Servers, Artifacts,
// Providers, and Extensions panes synchronized in real time across OpenCode SSE events and UI mutations.

import { createSignal } from "solid-js";
import type { HarnessHooks, LifecyclePhase } from "./hooks";
import type { OpenCodeEvent } from "./types";

export type SyncChannel = "files" | "git" | "shells" | "artifacts" | "providers" | "extensions" | "goals";

export interface WorkspaceSyncState {
  filesRev: () => number;
  gitRev: () => number;
  shellsRev: () => number;
  artifactsRev: () => number;
  providersRev: () => number;
  extensionsRev: () => number;
  goalsRev: () => number;
  lastChangedPath: () => string | null;
  bump: (channel: SyncChannel, path?: string) => void;
  ingestEngineEvent: (event: OpenCodeEvent) => SyncChannel[];
  dispose: () => void;
}

/** Map OpenCode 2.5.1 SSE events to affected workspace UI channels. */
export function channelsForEngineEvent(event: OpenCodeEvent): SyncChannel[] {
  switch (event.type) {
    case "filesystem.changed":
      return ["files", "git"];
    case "vcs.branch.updated":
    case "session.revert.committed":
    case "session.revert.staged":
    case "session.revert.cleared":
      return ["git", "files"];
    case "artifact.updated":
      return ["artifacts"];
    case "shell.created":
    case "shell.deleted":
    case "shell.exited":
    case "session.shell.started":
    case "session.shell.ended":
      return ["shells"];
    case "session.tool.success":
    case "session.tool.failed":
      return ["files", "git", "goals"];
    case "provider.updated":
    case "model.updated":
    case "credential.updated":
    case "credential.switched":
      return ["providers"];
    case "mcp.status.changed":
    case "mcp.resources.changed":
    case "plugin.updated":
    case "skill.updated":
      return ["extensions"];
    default:
      return [];
  }
}

/** Map internal HarnessHooks lifecycle phases to workspace channels. */
export function channelsForHookPhase(phase: LifecyclePhase): SyncChannel[] {
  switch (phase) {
    case "file.edit":
      return ["files", "git"];
    case "git.mutation":
    case "snapshot.lifecycle":
      return ["git", "files"];
    case "server.lifecycle":
    case "terminal.command":
      return ["shells"];
    case "goal.step":
    case "verification.gate":
      return ["goals", "artifacts", "git"];
    default:
      return [];
  }
}

export function createWorkspaceSync(hooks?: HarnessHooks): WorkspaceSyncState {
  const [filesRev, setFilesRev] = createSignal(0);
  const [gitRev, setGitRev] = createSignal(0);
  const [shellsRev, setShellsRev] = createSignal(0);
  const [artifactsRev, setArtifactsRev] = createSignal(0);
  const [providersRev, setProvidersRev] = createSignal(0);
  const [extensionsRev, setExtensionsRev] = createSignal(0);
  const [goalsRev, setGoalsRev] = createSignal(0);
  const [lastChangedPath, setLastChangedPath] = createSignal<string | null>(null);

  const setters: Record<SyncChannel, (fn: (n: number) => number) => void> = {
    files: setFilesRev,
    git: setGitRev,
    shells: setShellsRev,
    artifacts: setArtifactsRev,
    providers: setProvidersRev,
    extensions: setExtensionsRev,
    goals: setGoalsRev,
  };

  const bump = (channel: SyncChannel, path?: string) => {
    setters[channel]((n) => n + 1);
    if (path) setLastChangedPath(path);
  };

  const ingestEngineEvent = (event: OpenCodeEvent): SyncChannel[] => {
    const channels = channelsForEngineEvent(event);
    const data = ((event as { data?: Record<string, unknown> }).data ?? {}) as Record<string, unknown>;
    const path = typeof data.path === "string" ? data.path : typeof data.file === "string" ? data.file : undefined;
    for (const ch of channels) bump(ch, path);
    return channels;
  };

  const offHooks = hooks
    ? hooks.onAny((ev) => {
        if (ev.stage !== "after") return;
        for (const ch of channelsForHookPhase(ev.phase)) bump(ch, ev.target);
      })
    : () => undefined;

  return {
    filesRev,
    gitRev,
    shellsRev,
    artifactsRev,
    providersRev,
    extensionsRev,
    goalsRev,
    lastChangedPath,
    bump,
    ingestEngineEvent,
    dispose: offHooks,
  };
}
