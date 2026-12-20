// The app's view of every engine it knows: machines, their sessions, what each session is doing, and what
// waits for the person (permission requests and questions). Kept current from each engine's event stream; after a
// reconnect everything is loaded again so nothing missed while offline is lost.

import { invoke } from "../platform/ipc";
import { batch, createEffect, createSignal, untrack } from "solid-js";
import { createStore, produce, reconcile } from "solid-js/store";
import { createConnection, type Connection } from "./connection";
import type { EngineDriver } from "./driver";
import { createNativeConnection, createNativeDriver } from "./drivers/native";
import { createOpenCodeDriver } from "./drivers/opencode";
import { createHarnessHooks } from "./hooks";
import { LOCAL_ID, loadMachines, machineId, saveMachines, type Machine } from "./machines";
import { deleteSecret, desktop, hasLocalEngine, setSecret } from "./platform";
import { remoteMode } from "./bridge";
import {
  inHiddenFolder,
  isScratch,
  SCRATCH_NOTE,
  scratchPath,
  scratchRemovalCommand,
  sessionDirectory,
  withMarks,
  withSessionSettings,
  type HiddenFolderRules,
  type SessionMarks,
  type SessionSettings,
} from "./sessions";
import { disposeTerminalScope, terminalScope } from "./terminalSessions";
import { createWorkspaceSync } from "./workspaceSync";
import type {
  FormInfo,
  OpenCodeClient,
  OpenCodeEvent,
  PermissionRequest,
  Project,
  SessionInfo,
  SessionStatus,
} from "./types";

export interface InboxPermission {
  kind: "permission";
  key: string;
  machineId: string;
  request: PermissionRequest;
  at: number;
}
export interface InboxForm {
  kind: "form";
  key: string;
  machineId: string;
  form: FormInfo;
  at: number;
}
export type InboxItem = InboxPermission | InboxForm;

export interface EngineState {
  /** machineId -> sessionID -> session */
  sessions: Record<string, Record<string, SessionInfo>>;
  /** "machine:session" -> status */
  status: Record<string, SessionStatus>;
  inbox: Record<string, InboxItem>;
  projects: Record<string, Project[]>;
}

export const sessionKey = (machineId: string, sessionID: string) => `${machineId}:${sessionID}`;

type SessionListener = (e: OpenCodeEvent) => void;

const RECENT_MS = 3 * 24 * 3600 * 1000;
const MAX_SCAN_DIRS = 15;

function dataOf(e: OpenCodeEvent): Record<string, unknown> {
  return ((e as { data?: unknown }).data ?? {}) as Record<string, unknown>;
}

export interface EngineOptions {
  /** Folders whose sessions and recent-folder entries stay out of lists (from settings; read when lists build). */
  hiddenFolders?: () => HiddenFolderRules;
  /** Which engine powers this computer ("opencode" default, or "native" RANDOM Rust engine, D38 N5). */
  engineMode?: () => "opencode" | "native";
}

export function createEngine(options: EngineOptions = {}) {
  const [machines, setMachines] = createSignal<Machine[]>([
    ...(hasLocalEngine() ? [{ id: LOCAL_ID, name: "This computer", kind: "local" as const }] : []),
    ...loadMachines(),
  ]);
  const [state, setState] = createStore<EngineState>({ sessions: {}, status: {}, inbox: {}, projects: {} });
  const connections = new Map<string, Connection>();
  const [connList, setConnList] = createSignal<Connection[]>([]);
  const listeners = new Map<string, Set<SessionListener>>();
  const homes = new Map<string, string>();
  const hooks = createHarnessHooks();
  const sync = createWorkspaceSync(hooks);

  const client = (id: string): OpenCodeClient => {
    const c = connections.get(id)?.client();
    if (!c) throw new Error("That machine is not connected right now.");
    return c;
  };

  const upsertSession = (id: string, s: SessionInfo) =>
    setState("sessions", id, (prev) => ({ ...(prev ?? {}), [s.id]: s }));

  const refreshSession = async (id: string, sessionID: string) => {
    try {
      const s = await client(id).session.get({ sessionID });
      if ((s as SessionInfo & { time: { archived?: number } }).time.archived) removeSession(id, sessionID);
      else upsertSession(id, s);
    } catch {
      // Gone or offline: the next full load settles it.
    }
  };

  const removeSession = (id: string, sessionID: string) =>
    batch(() => {
      setState(
        "sessions",
        id,
        produce((m) => {
          if (m) delete m[sessionID];
        }),
      );
      setState(
        "status",
        produce((m) => {
          delete m[sessionKey(id, sessionID)];
        }),
      );
      setState(
        "inbox",
        produce((m) => {
          for (const [k, v] of Object.entries(m)) {
            const sid = v.kind === "permission" ? v.request.sessionID : v.form.sessionID;
            if (v.machineId === id && sid === sessionID) delete m[k];
          }
        }),
      );
    });

  const loadAll = async (id: string) => {
    const c = client(id);
    const [list, active, projects] = await Promise.all([
      c.session.list({ limit: 200, order: "desc", archived: false }),
      c.session.active(),
      c.project.list(),
    ]);
    const map: Record<string, SessionInfo> = {};
    for (const s of list.data) map[s.id] = s;
    batch(() => {
      setState("sessions", id, reconcile(map));
      setState("projects", id, reconcile(projects));
      setState(
        "status",
        produce((m) => {
          for (const k of Object.keys(m)) if (k.startsWith(`${id}:`)) delete m[k];
          for (const sid of Object.keys(active)) m[sessionKey(id, sid)] = { type: "busy" };
        }),
      );
    });
    // Waiting requests: ask each recently used folder (the engine answers per folder).
    const now = Date.now();
    const dirs = [
      ...new Set(
        list.data
          .filter((s) => active[s.id] || now - s.time.updated < RECENT_MS)
          .map(sessionDirectory)
          .filter((d): d is string => !!d),
      ),
    ].slice(0, MAX_SCAN_DIRS);
    const inbox: Record<string, InboxItem> = {};
    await Promise.all(
      dirs.map(async (directory) => {
        const location = { directory };
        const [perms, forms] = await Promise.all([
          c.permission.request.list({ location }).catch(() => null),
          c.form.list({ location }).catch(() => null),
        ]);
        for (const r of perms?.data ?? [])
          inbox[`${id}:p:${r.id}`] = { kind: "permission", key: `${id}:p:${r.id}`, machineId: id, request: r, at: now };
        for (const f of forms?.data ?? [])
          inbox[`${id}:f:${f.id}`] = { kind: "form", key: `${id}:f:${f.id}`, machineId: id, form: f, at: now };
      }),
    );
    setState(
      "inbox",
      produce((m) => {
        for (const k of Object.keys(m)) if (m[k].machineId === id) delete m[k];
        Object.assign(m, inbox);
      }),
    );
  };

  const onEvent = (id: string, e: OpenCodeEvent) => {
    const d = dataOf(e);
    const sessionID = typeof d.sessionID === "string" ? d.sessionID : undefined;
    switch (e.type) {
      case "session.created":
        if (sessionID) void refreshSession(id, sessionID);
        break;
      case "session.renamed":
      case "session.metadata.updated":
      case "session.model.selected":
      case "session.agent.selected":
      case "session.usage.updated":
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "session.execution.interrupted":
        // Turn finished: clear the busy status so the session shows done/failed/stopped and
        // the elapsed-seconds timer stops. refreshSession picks up updated time.idle/outcome.
        if (sessionID && state.sessions[id]?.[sessionID]) {
          void refreshSession(id, sessionID);
          setState("status", sessionKey(id, sessionID), { type: "idle" });
        }
        break;
      case "session.unarchived":
      case "session.moved":
      case "session.viewed":
      case "session.permissions":
        if (sessionID && state.sessions[id]?.[sessionID]) void refreshSession(id, sessionID);
        break;
      case "session.archived":
      case "session.deleted":
        if (sessionID) removeSession(id, sessionID);
        break;
      case "session.status":
        if (sessionID) setState("status", sessionKey(id, sessionID), d.status as SessionStatus);
        break;
      case "session.idle":
        if (sessionID) {
          setState("status", sessionKey(id, sessionID), { type: "idle" });
          // Refresh to pick up updated time.idle, which may mark the session as unread
          void refreshSession(id, sessionID);
        }
        break;
      case "session.step.ended":
      case "session.step.failed":
      case "session.text.ended":
        // Turn ended - refresh to pick up updated time.idle if the user hasn't looked yet
        if (sessionID && state.sessions[id]?.[sessionID]) void refreshSession(id, sessionID);
        break;
      case "permission.asked": {
        const r = d as unknown as PermissionRequest;
        setState("inbox", `${id}:p:${r.id}`, {
          kind: "permission",
          key: `${id}:p:${r.id}`,
          machineId: id,
          request: r,
          at: Date.now(),
        });
        break;
      }
      case "permission.replied":
        setState(
          "inbox",
          produce((m) => {
            delete m[`${id}:p:${String(d.requestID)}`];
          }),
        );
        break;
      case "form.created": {
        const f = d.form as FormInfo;
        setState("inbox", `${id}:f:${f.id}`, {
          kind: "form",
          key: `${id}:f:${f.id}`,
          machineId: id,
          form: f,
          at: Date.now(),
        });
        break;
      }
      case "form.replied":
      case "form.cancelled":
        setState(
          "inbox",
          produce((m) => {
            delete m[`${id}:f:${String(d.id)}`];
          }),
        );
        break;
      case "project.updated":
        void client(id)
          .project.list()
          .then((p) => setState("projects", id, reconcile(p)))
          .catch(() => undefined);
        break;
    }
    sync.ingestEngineEvent(e);
    if (sessionID) listeners.get(sessionKey(id, sessionID))?.forEach((fn) => fn(e));
  };

  const connect = (m: Machine) => {
    const handlers = {
      onEvent: (e: OpenCodeEvent) => onEvent(m.id, e),
      onOnline: () => void loadAll(m.id).catch(() => undefined),
    };
    const conn =
      m.id === LOCAL_ID && (remoteMode() || (desktop() && untrack(() => options.engineMode?.()) === "native"))
        ? createNativeConnection(m, handlers)
        : createConnection(m, handlers);
    connections.set(m.id, conn);
    setConnList([...connections.values()]);
  };

  // Machines known at start; addMachine/removeMachine connect and drop later ones.
  untrack(() => machines().forEach(connect));

  // A session shown as working whose turn is no longer running (a missed idle event, the computer slept, the
  // engine restarted) goes back to idle, so its timer stops instead of counting for hours.
  const reconcileBusy = async () => {
    for (const mid of connections.keys()) {
      const prefix = `${mid}:`;
      const busyIds = Object.entries(state.status)
        .filter(([k, v]) => k.startsWith(prefix) && v?.type === "busy")
        .map(([k]) => k.slice(prefix.length));
      if (busyIds.length === 0) continue;
      try {
        const active = await client(mid).session.active();
        batch(() => {
          for (const sid of busyIds) if (!(sid in active)) setState("status", sessionKey(mid, sid), { type: "idle" });
        });
      } catch {
        // Machine offline: its sessions are refreshed when it comes back.
      }
    }
  };
  const busyTimer = setInterval(() => void reconcileBusy(), 15_000);

  if (options.engineMode) {
    let initializedMode = false;
    createEffect(() => {
      options.engineMode!();
      if (!initializedMode) {
        initializedMode = true;
        return;
      }
      const local = untrack(() => machines().find((m) => m.id === LOCAL_ID));
      if (!local) return;
      connections.get(LOCAL_ID)?.dispose();
      connections.delete(LOCAL_ID);
      batch(() => {
        setState(
          "sessions",
          produce((m) => void delete m[LOCAL_ID]),
        );
        setState(
          "projects",
          produce((m) => void delete m[LOCAL_ID]),
        );
      });
      connect(local);
    });
  }

  const homeOf = async (id: string): Promise<string> => {
    const known = homes.get(id);
    if (known) return known;
    const loc = await client(id).location.get();
    homes.set(id, loc.directory);
    return loc.directory;
  };

  const SCRATCH_README = new TextEncoder().encode(
    "This folder belongs to a random session started without a folder. RANDOM removes it when the session is " +
      "deleted, or archived while it holds nothing else.\n",
  );

  /** Write the scratch README from the home folder: the engine creates the missing folders on the way. */
  const writeScratchNote = async (id: string, home: string, dir: string) => {
    const relative = dir.slice(home.replace(/[\\/]+$/, "").length + 1);
    await client(id).experimental.file.write({
      location: { directory: home },
      path: `${relative}/${SCRATCH_NOTE}`,
      payload: SCRATCH_README,
    });
  };

  /** Another loaded, unarchived session still works in this folder (sub-agents share their parent's folder). */
  const folderInUse = (id: string, dir: string, except: string) =>
    Object.values(state.sessions[id] ?? {}).some((s) => s.id !== except && sessionDirectory(s) === dir);

  /** Whether a scratch folder holds anything besides RANDOM's README. Unknown (unreadable) counts as yes. */
  const scratchHasWork = async (id: string, dir: string): Promise<boolean> => {
    try {
      const res = await client(id).file.list({ location: { directory: dir } });
      return res.data.some((e) => e.path.replace(/^.*[\\/]/, "") !== SCRATCH_NOTE);
    } catch {
      return true;
    }
  };

  /** Remove a session's scratch folder on its machine; waits up to 15 s for the command to finish. */
  const removeScratch = async (id: string, dir: string): Promise<void> => {
    const home = await homeOf(id);
    const command = scratchRemovalCommand(home, dir);
    if (!command) throw new Error(`RANDOM only removes its own scratch folders, not ${dir}.`);
    const location = { directory: home };
    const created = await client(id).shell.create({ location, cwd: home, command, timeout: 15_000 });
    let info = created.data;
    const until = Date.now() + 15_000;
    while (info.status === "running" && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 250));
      info = (await client(id).shell.get({ id: info.id, location })).data;
    }
    if (info.status !== "exited" || (info.exit ?? 0) !== 0)
      throw new Error(`The No folder files in ${dir} could not be removed. Delete that folder by hand.`);
    // The engine keeps a place for every folder it worked in; a gone folder would make its next reload fail.
    await client(id)
      .debug.location.evict({ location: { directory: dir } })
      .catch(() => undefined);
  };

  /**
   * Reload the engine's settings (config, providers, keys) and wait until its providers are back: the engine loads
   * each folder again lazily after a reload. A folder that no longer exists is let go of instead of failing it all.
   */
  const reloadEngine = async (
    id: string,
    /** When the reload counts as done, by the provider ids the engine lists (default: any provider is back). */
    ready: (providerIDs: ReadonlySet<string>) => boolean = (ids) => ids.size > 0,
  ): Promise<void> => {
    const c = client(id);
    for (let attempt = 0; ; attempt++) {
      try {
        await c.location.reload();
        break;
      } catch (e) {
        const gone = /Directory not found: ([^\n]+)/.exec(e instanceof Error ? e.message : String(e));
        if (!gone || attempt >= 3)
          throw new Error("The engine could not reload its settings. Restart the engine.", { cause: e });
        await c.debug.location.evict({ location: { directory: gone[1].trim() } }).catch(() => undefined);
      }
    }
    const location = { directory: await homeOf(id) };
    const until = Date.now() + 20_000;
    while (Date.now() < until) {
      const res = await c.provider.list({ location }).catch(() => ({ data: [] as { id: string }[] }));
      if (ready(new Set(res.data.map((p) => p.id)))) return;
      await new Promise((r) => setTimeout(r, 400));
    }
    throw new Error("The engine is still reloading its settings. Check again in a moment.");
  };

  /** After a session leaves: remove its scratch folder when nothing else uses it (always on delete). */
  const tidyScratch = async (id: string, dir: string | undefined, sessionID: string, always: boolean) => {
    if (!dir || !isScratch(dir) || folderInUse(id, dir, sessionID)) return;
    if (!always && (await scratchHasWork(id, dir))) return;
    await removeScratch(id, dir);
  };

  return {
    state,
    hooks,
    sync,
    reloadSettings: reloadEngine,
    /** Whether a folder is left out of session lists and recent folders (temporary folders, test runs). */
    isHiddenFolder: (directory: string | undefined): boolean =>
      options.hiddenFolders ? inHiddenFolder(directory, options.hiddenFolders()) : false,
    machines,
    connections: connList,
    connection: (id: string) => connections.get(id),
    client,
    /** Follow everything that happens in one session (for the open session's timeline). */
    onSession(id: string, sessionID: string, fn: SessionListener): () => void {
      const k = sessionKey(id, sessionID);
      if (!listeners.has(k)) listeners.set(k, new Set());
      listeners.get(k)!.add(fn);
      return () => listeners.get(k)?.delete(fn);
    },
    reload: (id: string) => loadAll(id),
    /** Test utilities --- only used in tests, not in production code. */
    _test: {
      /** Get the raw state for a machine ID (for testing). */
      getState: (id: string): EngineState["sessions"][string] | undefined => state.sessions[id],
      /** Get the status for a specific session key. */
      getStatus: (key: string): SessionStatus | undefined => state.status[key],
      /** Set the status for a session key (for testing). */
      setStatus: (key: string, value: SessionStatus) => {
        setState("status", key, value);
      },
      /** Force-set a session (for testing without a real engine connection). */
      upsertSession: (id: string, s: SessionInfo) => upsertSession(id, s),
      /** Use a stand-in engine client for a machine (for testing). */
      setClient: (id: string, c: OpenCodeClient) => {
        connections.set(id, { client: () => c, dispose: () => undefined } as unknown as Connection);
      },
    },
    async addMachine(name: string, url: string, password: string): Promise<Machine> {
      const id = machineId(
        name,
        machines().map((m) => m.id),
      );
      if (password) await setSecret(id, password);
      const m: Machine = { id, name: name.trim().slice(0, 40), kind: "remote", url };
      const next = [...machines(), m];
      setMachines(next);
      saveMachines(next);
      connect(m);
      return m;
    },
    async setPassword(id: string, password: string) {
      await setSecret(id, password);
      connections.get(id)?.retry();
    },
    async removeMachine(id: string) {
      if (id === LOCAL_ID) return;
      connections.get(id)?.dispose();
      connections.delete(id);
      setConnList([...connections.values()]);
      const next = machines().filter((m) => m.id !== id);
      setMachines(next);
      saveMachines(next);
      await deleteSecret(id);
      batch(() => {
        setState(
          "sessions",
          produce((m) => void delete m[id]),
        );
        setState(
          "projects",
          produce((m) => void delete m[id]),
        );
        setState(
          "inbox",
          produce((m) => {
            for (const k of Object.keys(m)) if (m[k].machineId === id) delete m[k];
          }),
        );
      });
    },
    async replyPermission(item: InboxPermission, decision: "once" | "always" | "reject", message?: string) {
      await client(item.machineId).permission.reply({
        sessionID: item.request.sessionID,
        requestID: item.request.id,
        decision,
        ...(message ? { message } : {}),
      });
      setState(
        "inbox",
        produce((m) => void delete m[item.key]),
      );
    },
    async replyForm(item: InboxForm, answer: Record<string, string | number | boolean | string[]>) {
      await client(item.machineId).session.form.reply({ sessionID: item.form.sessionID, formID: item.form.id, answer });
      setState(
        "inbox",
        produce((m) => void delete m[item.key]),
      );
    },
    async cancelForm(item: InboxForm) {
      await client(item.machineId).session.form.cancel({ sessionID: item.form.sessionID, formID: item.form.id });
      setState(
        "inbox",
        produce((m) => void delete m[item.key]),
      );
    },
    async createSession(
      id: string,
      input: {
        directory: string;
        text: string;
        agent?: string;
        model?: { id: string; providerID: string; variant?: string };
        /** The session's own permission rules (a permission mode); none = the config's rules. */
        permissions?: { action: string; resource: string; effect: "allow" | "deny" | "ask" }[];
        files?: { uri: string; source?: { type: "inline" }; name?: string }[];
      },
    ): Promise<SessionInfo> {
      const c = client(id);
      const s = await c.session.create({
        location: { directory: input.directory },
        ...(input.permissions?.length ? { permissions: input.permissions } : {}),
        ...(input.agent ? { agent: input.agent } : {}),
        ...(input.model ? { model: input.model } : {}),
      });
      upsertSession(id, s);
      // Working before the prompt goes out: a quick turn can end (session.idle) before the call returns, and
      // marking it busy afterwards left it "Working" for good.
      setState("status", sessionKey(id, s.id), { type: "busy" });
      try {
        await c.session.prompt({
          sessionID: s.id,
          text: input.text,
          ...(input.files?.length ? { files: input.files } : {}),
        });
      } catch (e) {
        setState("status", sessionKey(id, s.id), { type: "idle" });
        throw e;
      }
      return s;
    },
    async renameSession(id: string, sessionID: string, title: string) {
      const clean = title.replace(/\s+/g, " ").trim().slice(0, 200);
      if (!clean) throw new Error("Give the session a name.");
      await client(id).session.update({ sessionID, title: clean });
      const s = state.sessions[id]?.[sessionID];
      if (s) upsertSession(id, { ...s, title: clean });
    },
    /** Star, pin, unread and completed are kept in the session's metadata, merged with whatever else is there. */
    async setMarks(id: string, sessionID: string, patch: Partial<SessionMarks>) {
      const s = state.sessions[id]?.[sessionID] ?? (await client(id).session.get({ sessionID }));
      const metadata = withMarks(s.metadata, patch);
      await client(id).session.update({ sessionID, metadata });
      if (state.sessions[id]?.[sessionID]) upsertSession(id, { ...s, metadata });
    },
    /** Session-specific settings (thinking, verboseTools) that override global defaults. */
    async setSessionSettings(id: string, sessionID: string, patch: Partial<SessionSettings>) {
      const s = state.sessions[id]?.[sessionID] ?? (await client(id).session.get({ sessionID }));
      const metadata = withSessionSettings(s.metadata, patch);
      await client(id).session.update({ sessionID, metadata });
      if (state.sessions[id]?.[sessionID]) upsertSession(id, { ...s, metadata });
    },
    /** Whether paired phones see this session (remote control); `null` follows "Share new sessions". */
    async setRemoteShared(id: string, sessionID: string, shared: boolean | null) {
      const s = state.sessions[id]?.[sessionID] ?? (await client(id).session.get({ sessionID }));
      const metadata = { ...(s.metadata ?? {}) };
      if (shared === null) delete metadata.remoteControl;
      else metadata.remoteControl = shared;
      await client(id).session.update({ sessionID, metadata });
      if (state.sessions[id]?.[sessionID]) upsertSession(id, { ...s, metadata });
    },
    /** The person has seen the session up to its last finished turn. */
    async markViewed(id: string, sessionID: string) {
      const s = state.sessions[id]?.[sessionID];
      if (!s) return;
      const c = client(id);
      const idle = s.time.idle ?? s.time.updated;
      if ((s.time.viewed ?? 0) < idle) await c.session.view({ sessionID, idle });
      const metadata = withMarks(s.metadata, { unread: false });
      const hadUnread = JSON.stringify(metadata) !== JSON.stringify(s.metadata ?? {});
      if (hadUnread) await c.session.update({ sessionID, metadata });
      const now = state.sessions[id]?.[sessionID];
      if (now)
        upsertSession(id, { ...now, time: { ...now.time, viewed: Math.max(now.time.viewed ?? 0, idle) }, metadata });
    },
    /** Replace the session's own permission rules (a permission mode). */
    async setPermissions(
      id: string,
      sessionID: string,
      permissions: { action: string; resource: string; effect: "allow" | "deny" | "ask" }[],
    ) {
      await client(id).session.update({ sessionID, permissions });
      const s = state.sessions[id]?.[sessionID];
      if (s) upsertSession(id, { ...s, permissions });
    },
    /** The folder's git branch and changed files (null when it is not a git folder). */
    async gitInfo(
      id: string,
      directory: string,
    ): Promise<{ branch: string; files: number; additions: number; deletions: number } | null> {
      const c = client(id);
      const location = { directory };
      const info = await c.vcs.get({ location }).catch(() => null);
      if (!info?.data?.provider && !info?.data?.branch?.current) return null;
      const status = await c.vcs.status({ location }).catch(() => null);
      const files = status?.data ?? [];
      return {
        branch: info.data.branch.current ?? "",
        files: files.length,
        additions: files.reduce((n, f) => n + (f.additions || 0), 0),
        deletions: files.reduce((n, f) => n + (f.deletions || 0), 0),
      };
    },
    /**
     * Archive or bring back a session. Archiving a "No folder" session removes its scratch folder when it holds only
     * RANDOM's README (nothing to lose); bringing one back makes the folder again if it is gone.
     */
    async setArchived(id: string, sessionID: string, archived: boolean) {
      const known = state.sessions[id]?.[sessionID];
      await client(id).session.update({ sessionID, archived });
      if (archived) {
        removeSession(id, sessionID);
        await disposeTerminalScope(terminalScope(id, sessionID));
        await tidyScratch(id, known && sessionDirectory(known), sessionID, false);
      } else {
        await refreshSession(id, sessionID);
        const back = state.sessions[id]?.[sessionID];
        const dir = back && sessionDirectory(back);
        if (dir && isScratch(dir)) await writeScratchNote(id, await homeOf(id), dir);
      }
    },
    async moveSession(id: string, sessionID: string, directory: string) {
      await client(id).session.move({ sessionID, directory });
      await refreshSession(id, sessionID);
    },
    async setSessionEnv(id: string, sessionID: string, variables: Record<string, string>) {
      await client(id).session.environment({ sessionID, variables });
    },
    /**
     * Delete a session; a "No folder" session's scratch folder goes with it unless another session still uses it.
     * Resolves once the session is gone; its terminals and scratch folder are tidied after that (`cleanup`), so the
     * window moves on at once instead of waiting for the folder to be removed.
     */
    async deleteSession(id: string, sessionID: string): Promise<{ cleanup: Promise<void> }> {
      const known =
        state.sessions[id]?.[sessionID] ??
        (await client(id)
          .session.get({ sessionID })
          .catch(() => undefined));
      await client(id).session.remove({ sessionID });
      removeSession(id, sessionID);
      const cleanup = (async () => {
        await disposeTerminalScope(terminalScope(id, sessionID));
        await tidyScratch(id, known && sessionDirectory(known), sessionID, true);
      })();
      // Callers that do not watch it must not leave an unhandled rejection behind.
      cleanup.catch(() => undefined);
      return { cleanup };
    },
    /** The machine's home folder (where its engine starts), asked once per connection. */
    async homeDir(id: string): Promise<string> {
      return homeOf(id);
    },
    /** New folders can be made from the app on this computer only (other machines' engines have no such call). */
    canMakeFolder(id: string): boolean {
      return id === LOCAL_ID && desktop() && !remoteMode();
    },
    /** Make a folder on this computer; returns its full path. */
    async makeFolder(id: string, path: string): Promise<string> {
      if (!this.canMakeFolder(id)) throw new Error("New folders can only be made on this computer.");
      return invoke<string>("native_engine_make_folder", { path }).catch((e: unknown) => {
        throw e instanceof Error ? e : new Error(String(e || "The folder could not be made."));
      });
    },
    /** Sub-folders of a folder on that machine (hidden ones left out), sorted by name, as absolute paths. */
    async listFolders(id: string, directory: string): Promise<string[]> {
      const res = await client(id).file.list({ location: { directory } });
      const base = res.location.directory.replace(/[\\/]+$/, "");
      const sep = base.includes("\\") && !base.includes("/") ? "\\" : "/";
      return res.data
        .filter((e) => e.type === "directory")
        .map((e) => e.path.replace(/[\\/]+$/, ""))
        .filter((name) => name && !name.startsWith(".") && !name.includes("/") && !name.includes("\\"))
        .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true }))
        .map((name) => `${base}${sep}${name}`);
    },
    /** A new, empty scratch folder for a session started with "No folder" (D21). */
    async makeScratch(id: string): Promise<string> {
      const home = await homeOf(id);
      const dir = scratchPath(home);
      await writeScratchNote(id, home, dir);
      return dir;
    },
    /** Keep a session found by search (older than the loaded list) in the live store while it is open. */
    track(id: string, s: SessionInfo) {
      if (!state.sessions[id]?.[s.id] && !s.time.archived) upsertSession(id, s);
    },
    /** Archived sessions of one machine, newest first (not kept in the live store). */
    async listArchived(id: string): Promise<SessionInfo[]> {
      const res = await client(id).session.list({ limit: 200, order: "desc", parentID: null, archived: true });
      return res.data.filter((s) => !!s.time.archived);
    },
    /** The engine's own search over one machine's sessions (titles), for what the live store has not loaded. */
    async searchSessions(id: string, query: string): Promise<SessionInfo[]> {
      const res = await client(id).session.list({ limit: 20, order: "desc", parentID: null, search: query });
      return res.data;
    },
    dispose() {
      clearInterval(busyTimer);
      sync.dispose();
      for (const c of connections.values()) c.dispose();
    },
    /** Test hook: run the stale-"working" check now. */
    reconcileBusy,
    /** Test hook: feed one engine event into the store's event handler for a machine. */
    handleEvent(id: string, e: OpenCodeEvent): void {
      onEvent(id, e);
    },
    /** Driver abstraction (D38 N1/N5): returns native Rust driver when selected for local, else OpenCode driver. */
    driver(id: string): EngineDriver {
      if (id === LOCAL_ID && (remoteMode() || (desktop() && options.engineMode?.() === "native"))) {
        return createNativeDriver();
      }
      return createOpenCodeDriver(client(id));
    },
  };
}

export type Engine = ReturnType<typeof createEngine>;
