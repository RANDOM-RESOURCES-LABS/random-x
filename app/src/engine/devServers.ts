// A project's dev servers, run by the desktop app (src-tauri/src/devservers.rs): saved in the project's
// .claude/launch.json (Claude Code's file, so either app runs them), found in its files when not saved yet,
// started on a free port, watched until they answer, with their output kept. On this computer only.

import { invoke } from "../platform/ipc";
import { listen } from "@tauri-apps/api/event";
import { createResource, onCleanup, type Accessor } from "solid-js";
import { desktop } from "./platform";

export type ServerStatus = "starting" | "running" | "stopping" | "exited" | "failed";

export interface ServerConfig {
  name: string;
  runtimeExecutable: string;
  runtimeArgs?: string[];
  port?: number;
  cwd?: string;
  env?: Record<string, string>;
  url?: string;
}

export interface ServerState {
  name: string;
  command: string;
  status: ServerStatus;
  port?: number | null;
  url?: string | null;
  pid?: number | null;
  exitCode?: number | null;
  message: string;
  startedAt?: number | null;
}

export interface DetectedServer {
  config: ServerConfig;
  source: string;
}

export interface ServersView {
  servers: ServerState[];
  configs: ServerConfig[];
  detected: DetectedServer[];
  file: string;
}

const call = <T>(cmd: string, args: Record<string, unknown>) => invoke<T>(cmd, args);

/** Dev servers can be run from the app on this computer only. */
export const devServersAvailable = (): boolean => desktop();

export const serversView = (project: string) => call<ServersView>("dev_servers_view", { project });
export const saveServer = (project: string, config: ServerConfig) =>
  call<ServerConfig[]>("dev_server_save", { project, config });
export const removeServer = (project: string, name: string) =>
  call<ServerConfig[]>("dev_server_remove", { project, name });
export const startServer = (project: string, name: string) => call<ServerState>("dev_server_start", { project, name });
export const stopServer = (project: string, name: string) => call<ServerState>("dev_server_stop", { project, name });
export const restartServer = (project: string, name: string) =>
  call<ServerState>("dev_server_restart", { project, name });
export const serverLogs = (project: string, name: string, tail = 400) =>
  call<string[]>("dev_server_logs", { project, name, tail });

/** A typed command line as launch.json keeps it (the app splits it the same way when it saves). */
export function configFromCommand(name: string, command: string, port?: number): ServerConfig {
  return { name: name.trim(), runtimeExecutable: command.trim(), ...(port ? { port } : {}) };
}

/** Whether a server is up or on its way. */
export const isLive = (s: Pick<ServerState, "status">) => s.status === "starting" || s.status === "running";

/** Status in the person's words. */
export function statusLabel(s: Pick<ServerState, "status">): string {
  switch (s.status) {
    case "starting":
      return "Starting";
    case "running":
      return "Running";
    case "stopping":
      return "Stopping";
    case "failed":
      return "Failed";
    default:
      return "Stopped";
  }
}

/**
 * The project's servers, kept current: refetched when the folder changes and whenever any server of it changes
 * (the app sends a `dev-server` event for every start, ready, exit and stop).
 */
export function createDevServers(project: Accessor<string | undefined>) {
  const [view, { refetch, mutate }] = createResource(
    () => (devServersAvailable() ? project() || null : null),
    (dir) => serversView(dir),
  );
  if (devServersAvailable()) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = listen<{ project: string; server: ServerState }>("dev-server", (ev) => {
      const cur = view();
      // Show the new state at once, then reload the list (a stopped server may have been removed).
      if (cur && ev.payload?.server && cur.file.startsWith(ev.payload.project)) {
        const s = ev.payload.server;
        const has = cur.servers.some((x) => x.name === s.name);
        mutate({
          ...cur,
          servers: has ? cur.servers.map((x) => (x.name === s.name ? s : x)) : [...cur.servers, s],
        });
      }
      clearTimeout(timer);
      timer = setTimeout(() => void refetch(), 250);
    });
    onCleanup(() => {
      clearTimeout(timer);
      void off.then((fn) => fn()).catch(() => undefined);
    });
  }
  return { view, refetch };
}
