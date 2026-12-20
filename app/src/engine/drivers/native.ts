// Native RANDOM Rust engine driver (D38) over Tauri IPC commands + events.
//
// Maps the engine's records onto the shapes the screens already use (the OpenCode client types):
// - an assistant message's tool calls and their results become one assistant entry with tool parts
//   (`state: { status, input, content | error }`), so tool rows, the plan and the stream all work;
// - a compaction checkpoint ("summary") becomes a `compaction` timeline entry;
// - engine questions (decision gates, ask_user) become forms; "Always allow" rules become saved permissions;
// - queue / steer, interrupt, compaction, context use, connectors, skills, agents, projects and memory
//   call the engine's own commands.

// Through the desktop shell, or from a phone through remote control (same commands; see ../bridge.ts).
import { invoke as bridgeInvoke, listen } from "../bridge";
import { createSignal, type Accessor } from "solid-js";
import type { ConnState, Connection } from "../connection";
import type { EngineDriver } from "../driver";
import type { Machine } from "../machines";
import type {
  AgentInfo,
  FileDiffInfo,
  FormInfo,
  ModelInfo,
  OpenCodeClient,
  OpenCodeEvent,
  PermissionRequest,
  SessionInfo,
  SessionMessageInfo,
} from "../types";

interface NativeSessionDto {
  id: string;
  title: string;
  directory: string;
  agent: string;
  model?: { id: string; providerID: string; variant?: string } | null;
  archived: boolean;
  metadata: Record<string, unknown>;
  parentSessionId?: string;
  subagentRole?: string;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    lastPromptTokens: number;
    modelCalls: number;
    compactions: number;
  };
  createdAt: number;
  updatedAt: number;
}

export interface NativeMessageDto {
  id: string;
  sessionId: string;
  role: "user" | "assistant" | "tool" | "summary" | string;
  text: string;
  toolName?: string;
  toolCallId?: string;
  toolCalls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
  usage?: { inputTokens: number; outputTokens: number };
  keepFrom?: string;
  delivery?: string;
  status?: "completed" | "error" | "skipped";
  reasoning?: string;
  files?: Array<{ uri: string; name?: string }>;
  createdAt: number;
}

interface NativeEngineEventDto {
  kind: string;
  sessionId: string;
  data: Record<string, unknown>;
}

interface NativeQuestionDto {
  id: string;
  sessionID: string;
  title: string;
  fields: unknown[];
  metadata?: Record<string, unknown>;
}

/**
 * Catalog reads (agents, models, providers, skills, connectors): the screens ask for them together when a chat
 * opens, and the engine reads every skill and agent file for each. Calls with the same arguments within 2 s share
 * one answer; any other call (a change) clears them, so a change is seen at once.
 */
const CATALOG = new Set([
  "native_engine_agents",
  "native_engine_models",
  "native_engine_model_default",
  "native_engine_providers",
  "native_engine_skills",
  "native_engine_commands",
  "native_engine_mcp_status",
]);
const CATALOG_MS = 2000;
/** Calls that can change a catalog (keys, connectors, agents, skills written by the agent, folders). */
const CHANGES =
  /_(set|save|remove|reload|sign_in|sign_out|create|update|switch|enable|install|delete|write|move|prompt)/;
const catalog = new Map<string, { at: number; value: Promise<unknown> }>();

export function clearCatalogCache(): void {
  catalog.clear();
}

/** Every engine call of this driver goes through here (exported for tests). */
export function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!CATALOG.has(cmd)) {
    if (CHANGES.test(cmd)) catalog.clear();
    return bridgeInvoke<T>(cmd, args);
  }
  const key = `${cmd} ${JSON.stringify(args ?? {})}`;
  const hit = catalog.get(key);
  const now = Date.now();
  if (hit && now - hit.at < CATALOG_MS) return hit.value as Promise<T>;
  const value = bridgeInvoke<T>(cmd, args);
  catalog.set(key, { at: now, value });
  // A failed read is not kept.
  value.catch(() => catalog.delete(key));
  return value;
}

function toSessionInfo(s: NativeSessionDto): SessionInfo {
  return {
    id: s.id,
    title: s.title,
    directory: s.directory,
    location: { directory: s.directory },
    agent: s.agent,
    model: s.model ?? undefined,
    archived: s.archived,
    metadata: s.metadata,
    parentID: s.parentSessionId ?? null,
    usage: s.usage,
    // The engine keeps no outcome: a session that has run a turn reads "Done" when idle, not "Not started".
    ...(s.usage && s.usage.modelCalls > 0 ? { outcome: "succeeded" } : {}),
    time: {
      created: s.createdAt,
      updated: s.updatedAt,
      ...(s.archived ? { archived: s.updatedAt } : {}),
    },
  } as unknown as SessionInfo;
}

function parseArgs(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" ? (v as Record<string, unknown>) : { value: v };
  } catch {
    return { raw };
  }
}

function toolState(
  result: NativeMessageDto | undefined,
  input: Record<string, unknown>,
  stopped = false,
): Record<string, unknown> {
  // No result, but the conversation went on after it (the app closed mid-turn): it will never finish.
  if (!result && stopped)
    return {
      status: "error",
      input,
      error: { message: "Stopped before it finished." },
      content: [{ type: "text", text: "Stopped before it finished." }],
    };
  if (!result) return { status: "running", input };
  const text = result.text ?? "";
  if (result.status === "error" || (result.status === undefined && text.startsWith("Error:"))) {
    return {
      status: "error",
      input,
      error: { message: text.replace(/^Error:\s*/, "").split("\n")[0] || "The tool failed." },
      content: [{ type: "text", text }],
    };
  }
  return { status: "completed", input, content: [{ type: "text", text: text || "(no output)" }] };
}

/** The engine's permission request → the shape the Inbox and session cards read (one resource; "always" saves it). */
export function toPermissionRequest(p: {
  id: string;
  sessionId?: string;
  sessionID?: string;
  action: string;
  resource?: string;
  message?: string;
}): PermissionRequest {
  const resource = p.resource && p.resource !== "*" ? p.resource : "";
  return {
    id: p.id,
    sessionID: p.sessionID ?? p.sessionId ?? "",
    action: p.action,
    resources: resource ? [resource] : [],
    save: [resource || p.action],
    ...(p.message ? { message: p.message } : {}),
  } as unknown as PermissionRequest;
}

interface CachedAssistantRow {
  sessionId: string;
  text: string;
  reasoning?: string;
  createdAt: number;
  inTok?: number;
  outTok?: number;
  allDone: boolean;
  stopped: boolean;
  tools: Array<{
    id: string;
    name?: string;
    args?: string;
    resId?: string;
    resStatus?: string;
    resText?: string;
    resAt?: number;
  }>;
  value: SessionMessageInfo;
}

const MAX_MESSAGE_CACHE = 400;
const assistantRowCache = new Map<string, CachedAssistantRow>();

function rememberAssistantRow(id: string, entry: CachedAssistantRow): SessionMessageInfo {
  if (assistantRowCache.size >= MAX_MESSAGE_CACHE && !assistantRowCache.has(id)) {
    const oldest = assistantRowCache.keys().next().value;
    if (oldest !== undefined) assistantRowCache.delete(oldest);
  }
  assistantRowCache.set(id, entry);
  return entry.value;
}

/** Engine records → timeline messages (tool results folded into the call that asked for them). */
export function toMessages(list: NativeMessageDto[]): SessionMessageInfo[] {
  const results = new Map<string, NativeMessageDto>();
  for (const m of list) if (m.role === "tool" && m.toolCallId) results.set(m.toolCallId, m);
  const claimed = new Set<string>();
  const out: SessionMessageInfo[] = [];
  // Index of the last message that starts or answers a later turn (a person's message or a reply).
  let lastTurnMessage = -1;
  list.forEach((m, i) => {
    if (m.role === "assistant" || (m.role === "user" && m.delivery !== "tool-images")) lastTurnMessage = i;
  });
  for (const [index, m] of list.entries()) {
    if (m.role === "user") {
      out.push({
        id: m.id,
        sessionID: m.sessionId,
        type: "user",
        text: m.text,
        metadata: m.delivery && m.delivery !== "prompt" ? { delivery: m.delivery } : undefined,
        files: m.files?.map((f) => ({ uri: f.uri, name: f.name, source: { type: "inline" } })),
        time: { created: m.createdAt },
      } as unknown as SessionMessageInfo);
      continue;
    }
    if (m.role === "summary") {
      out.push({
        id: m.id,
        type: "compaction",
        status: "completed",
        reason: "auto",
        summary: m.text,
        time: { created: m.createdAt },
      } as unknown as SessionMessageInfo);
      continue;
    }
    if (m.role === "tool") {
      if (m.toolCallId && claimed.has(m.toolCallId)) continue;
      // A result whose call is not in view (older history): show it on its own.
      out.push({
        id: m.id,
        sessionID: m.sessionId,
        type: "assistant",
        agent: "build",
        time: { created: m.createdAt, completed: m.createdAt },
        content: [
          {
            type: "tool",
            id: m.toolCallId ?? m.id,
            name: m.toolName ?? "tool",
            state: toolState(m, {}),
            time: { created: m.createdAt, completed: m.createdAt },
          },
        ],
      } as unknown as SessionMessageInfo);
      continue;
    }
    const stopped = index < lastTurnMessage;
    const tcs = m.toolCalls ?? [];
    let allDone = true;
    for (const tc of tcs) {
      const id = tc.id ?? `${m.id}-tool`;
      const result = results.get(id);
      if (result) claimed.add(id);
      else if (!stopped) allDone = false;
    }
    const cached = assistantRowCache.get(m.id);
    if (
      cached &&
      cached.sessionId === m.sessionId &&
      cached.text === m.text &&
      cached.reasoning === m.reasoning &&
      cached.createdAt === m.createdAt &&
      cached.inTok === m.usage?.inputTokens &&
      cached.outTok === m.usage?.outputTokens &&
      cached.allDone === allDone &&
      cached.stopped === stopped &&
      cached.tools.length === tcs.length &&
      cached.tools.every((ct, ti) => {
        const tc = tcs[ti];
        const id = tc.id ?? `${m.id}-tool`;
        const res = results.get(id);
        return (
          ct.id === id &&
          ct.name === tc.function?.name &&
          ct.args === tc.function?.arguments &&
          ct.resId === res?.id &&
          ct.resStatus === res?.status &&
          ct.resText === res?.text &&
          ct.resAt === res?.createdAt
        );
      })
    ) {
      out.push(cached.value);
      continue;
    }

    const content: Array<Record<string, unknown>> = [];
    if (m.reasoning) content.push({ type: "reasoning", text: m.reasoning });
    if (m.text) content.push({ type: "text", text: m.text });
    const toolSnapshots: CachedAssistantRow["tools"] = [];
    for (const tc of tcs) {
      const id = tc.id ?? `${m.id}-tool`;
      const result = results.get(id);
      toolSnapshots.push({
        id,
        name: tc.function?.name,
        args: tc.function?.arguments,
        resId: result?.id,
        resStatus: result?.status,
        resText: result?.text,
        resAt: result?.createdAt,
      });
      content.push({
        type: "tool",
        id,
        name: tc.function?.name ?? "tool",
        state: toolState(result, parseArgs(tc.function?.arguments), stopped),
        time: { created: m.createdAt, ...(result ? { completed: result.createdAt } : {}) },
      });
    }
    if (content.length === 0) content.push({ type: "text", text: "" });
    const row = {
      id: m.id,
      sessionID: m.sessionId,
      type: "assistant",
      agent: "build",
      time: { created: m.createdAt, ...(allDone ? { completed: m.createdAt } : {}) },
      content,
      ...(m.usage ? { tokens: { input: m.usage.inputTokens, output: m.usage.outputTokens } } : {}),
      ...(m.text.startsWith("Error:") ? { error: { message: m.text.replace(/^Error:\s*/, "") } } : {}),
    } as unknown as SessionMessageInfo;
    out.push(
      rememberAssistantRow(m.id, {
        sessionId: m.sessionId,
        text: m.text,
        reasoning: m.reasoning,
        createdAt: m.createdAt,
        inTok: m.usage?.inputTokens,
        outTok: m.usage?.outputTokens,
        allDone,
        stopped,
        tools: toolSnapshots,
        value: row,
      }),
    );
  }
  return out;
}

function toForm(q: NativeQuestionDto): FormInfo {
  return {
    id: q.id,
    sessionID: q.sessionID,
    title: q.title,
    fields: q.fields,
    metadata: q.metadata,
  } as unknown as FormInfo;
}

/** Directory of a session (cached; sessions do not move often and moves emit an event). */
function createDirCache() {
  const dirs = new Map<string, string>();
  return {
    set: (id: string, dir: string) => dirs.set(id, dir),
    drop: (id: string) => dirs.delete(id),
    async get(id: string): Promise<string> {
      const known = dirs.get(id);
      if (known) return known;
      const s = await invoke<NativeSessionDto>("native_engine_session_get", { sessionId: id });
      dirs.set(id, s.directory);
      return s.directory;
    },
  };
}

/** "provider/model-id" (the model id may itself contain "/") → the engine's agent model shape. */
export function agentModel(ref: string | undefined): { providerID: string; id: string } | null {
  const v = ref?.trim() ?? "";
  const cut = v.indexOf("/");
  if (cut <= 0 || cut === v.length - 1) return null;
  return { providerID: v.slice(0, cut), id: v.slice(cut + 1) };
}

export function createNativeDriver(): EngineDriver {
  const dirs = createDirCache();
  let lastDirectory = "";

  return {
    kind: "native",
    session: {
      list: async (input) => {
        const opts = (input ?? {}) as {
          archived?: boolean;
          parentID?: string | null;
          search?: string;
          location?: { directory: string };
        };
        const list = await invoke<NativeSessionDto[]>("native_engine_session_list", {
          archived: opts.archived ?? null,
          // The main list nests helpers under their session; searches and archives show top-level sessions only.
          includeSubagents: opts.parentID !== null,
        });
        for (const s of list) dirs.set(s.id, s.directory);
        const q = opts.search?.trim().toLowerCase();
        const scoped = list
          .filter((s) => !opts.location?.directory || s.directory === opts.location.directory)
          .filter((s) => !q || s.title.toLowerCase().includes(q));
        return { data: scoped.map(toSessionInfo) };
      },
      create: async (input) => {
        const created = await invoke<NativeSessionDto>("native_engine_session_create", {
          directory: input.location.directory,
          agent: input.agent ?? null,
          model: input.model ?? null,
          permissions: input.permissions ?? null,
        });
        dirs.set(created.id, created.directory);
        lastDirectory = created.directory;
        return toSessionInfo(created);
      },
      get: async (input) => {
        const s = await invoke<NativeSessionDto>("native_engine_session_get", { sessionId: input.sessionID });
        dirs.set(s.id, s.directory);
        lastDirectory = s.directory;
        return toSessionInfo(s);
      },
      update: async (input) => {
        const s = await invoke<NativeSessionDto>("native_engine_session_update", {
          sessionId: input.sessionID,
          title: input.title ?? null,
          archived: input.archived ?? null,
          metadata: input.metadata ?? null,
        });
        return toSessionInfo(s);
      },
      remove: async (input) => {
        dirs.drop(input.sessionID);
        return invoke<boolean>("native_engine_session_remove", { sessionId: input.sessionID });
      },
      prompt: async (input) =>
        invoke<"started" | "steered" | "queued">("native_engine_prompt", {
          sessionId: input.sessionID,
          text: input.text,
          delivery: input.delivery ?? null,
          files: input.files?.map((f) => ({ uri: f.uri, name: f.name ?? "file" })) ?? null,
        }),
      interrupt: async (input) =>
        invoke<{ interrupted: boolean; returned: string[] }>("native_engine_interrupt", { sessionId: input.sessionID }),
      switchAgent: async (input) =>
        invoke("native_engine_switch_agent", { sessionId: input.sessionID, agent: input.agent }),
      switchModel: async (input) =>
        invoke("native_engine_switch_model", { sessionId: input.sessionID, model: input.model }),
      diff: async (input) => {
        const directory = await dirs.get(input.sessionID).catch(() => lastDirectory);
        // A folder git does not track answers from the chat's own snapshots (with each file's patch).
        const rows = await invoke<
          Array<{ file: string; additions: number; deletions: number; status?: string; patch?: string }>
        >("native_engine_session_diff", { directory, sessionId: input.sessionID });
        return rows.map((r) => ({ ...r, status: r.status ?? "modified" })) as unknown as FileDiffInfo[];
      },
      messages: async (input) => {
        const list = await invoke<NativeMessageDto[]>("native_engine_messages", { sessionId: input.sessionID });
        return { data: toMessages(list) };
      },
      shell: async (input) =>
        invoke("native_engine_shell", {
          directory: await dirs.get(input.sessionID).catch(() => lastDirectory),
          command: input.command,
        }),
      form: {
        list: async () => (await invoke<NativeQuestionDto[]>("native_engine_question_list")).map(toForm),
        reply: async (input) => invoke("native_engine_question_reply", { id: input.formID, answer: input.answer }),
        cancel: async (input) => invoke("native_engine_question_cancel", { id: input.formID, message: null }),
      },
    },
    permission: {
      list: async () => {
        const list = await invoke<
          Array<{ id: string; sessionId: string; action: string; resource: string; message: string }>
        >("native_engine_permission_list");
        return list.map(toPermissionRequest);
      },
      reply: async (input) =>
        invoke<boolean>("native_engine_permission_reply", {
          requestId: input.requestID,
          decision: input.decision,
          message: input.message ?? null,
        }),
    },
    file: {
      list: async (input) => {
        const data = await invoke<Array<{ path: string; name?: string; type: string }>>("native_engine_file_list", {
          directory: input.location.directory || lastDirectory,
          path: input.path ?? null,
        });
        return { data };
      },
      read: async (input) => {
        const bytes = await invoke<number[]>("native_engine_file_read", {
          directory: input.location.directory || lastDirectory,
          path: input.path,
        });
        return new Uint8Array(bytes);
      },
      write: async (input) =>
        invoke<string>("native_engine_file_write", {
          directory: input.location.directory || lastDirectory,
          path: input.path,
          payload: Array.from(input.payload),
          expectedHash: null,
        }),
    },
    provider: {
      list: async () => {
        const data = await invoke<Array<{ id: string; name: string; configured: boolean }>>("native_engine_providers");
        return { data };
      },
    },
    model: {
      list: async () => {
        const data =
          await invoke<
            Array<{ id: string; providerID: string; name: string; context?: number; output?: number; images?: boolean }>
          >("native_engine_models");
        return {
          data: data.map((m) => ({
            id: m.id,
            providerID: m.providerID,
            name: m.name || m.id,
            enabled: true,
            status: "active",
            ...(m.context ? { limit: { context: m.context, output: m.output ?? 0 } } : {}),
            capabilities: { input: m.images ? ["text", "image"] : ["text"], output: ["text"], tools: true },
          })) as unknown as ModelInfo[],
        };
      },
      default: async () => {
        const data = await invoke<{ id: string; providerID: string; variant?: string } | null>(
          "native_engine_model_default",
        );
        return { data: (data as unknown as ModelInfo) ?? null };
      },
    },
    agent: {
      list: async (input) => {
        const list = await invoke<Array<{ id: string; description: string; mode: string; model?: string }>>(
          "native_engine_agents",
          { directory: input?.location?.directory || null },
        );
        return {
          data: list.map(
            (a) =>
              ({
                id: a.id,
                name: a.id.charAt(0).toUpperCase() + a.id.slice(1),
                description: a.description,
                mode: a.mode,
                hidden: a.mode === "subagent",
                // "provider/model": routing compares this to see a new model took effect.
                ...(agentModel(a.model) ? { model: agentModel(a.model) } : {}),
              }) as unknown as AgentInfo,
          ),
        };
      },
    },
    config: {
      get: async () => [],
    },
    async *events(signal?: AbortSignal): AsyncIterable<OpenCodeEvent> {
      const queue: OpenCodeEvent[] = [];
      let notify: (() => void) | null = null;
      const unlisten = await listen<NativeEngineEventDto>("native-engine-event", (ev) => {
        const { kind, sessionId, data } = ev.payload;
        if (kind === "session.moved" || kind === "session.deleted") dirs.drop(sessionId);
        const merged = { ...(sessionId ? { sessionID: sessionId } : {}), ...data };
        const mapped = {
          type: kind,
          data:
            kind === "permission.asked"
              ? toPermissionRequest(merged as unknown as Parameters<typeof toPermissionRequest>[0])
              : merged,
        } as unknown as OpenCodeEvent;
        queue.push(mapped);
        notify?.();
        notify = null;
      });
      const onAbort = () => {
        notify?.();
        notify = null;
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        while (!signal?.aborted) {
          if (queue.length > 0) {
            yield queue.shift()!;
          } else {
            await new Promise<void>((resolve) => {
              notify = resolve;
            });
          }
        }
      } finally {
        signal?.removeEventListener("abort", onAbort);
        try {
          unlisten();
        } catch {
          // Ignore when Tauri event internals are absent (e.g. jsdom tests).
        }
      }
    },
  };
}

interface NativeShellEntry {
  id: string;
  command: string;
  cwd: string;
  status: "running" | "exited";
  exit: number | null;
  output: string;
}

/** OpenCodeClient-compatible adapter backed by `createNativeDriver()` so every screen works in native mode. */
export function createNativeClientAdapter(
  driver: EngineDriver = createNativeDriver(),
  initialHomeDir = "",
): OpenCodeClient {
  let cachedHome = initialHomeDir;
  let shellSeq = 0;
  const shells = new Map<string, NativeShellEntry>();
  return {
    session: {
      list: (input?: { archived?: boolean; location?: { directory: string } }) => driver.session.list(input),
      // Only sessions with a turn running now (listing every session made all of them show as working).
      active: async () => {
        const [ids, list] = await Promise.all([
          invoke<string[]>("native_engine_active").catch(() => [] as string[]),
          invoke<NativeSessionDto[]>("native_engine_session_list", { archived: false }).catch(
            () => [] as NativeSessionDto[],
          ),
        ]);
        const running = new Set(ids);
        return Object.fromEntries(list.filter((s) => running.has(s.id)).map((s) => [s.id, toSessionInfo(s)]));
      },
      get: (input: { sessionID: string }) => driver.session.get(input),
      create: (input: Parameters<EngineDriver["session"]["create"]>[0]) => driver.session.create(input),
      update: (input: Parameters<EngineDriver["session"]["update"]>[0]) => driver.session.update(input),
      remove: (input: { sessionID: string }) => driver.session.remove(input),
      prompt: (input: Parameters<EngineDriver["session"]["prompt"]>[0]) => driver.session.prompt(input),
      abort: (input: { sessionID: string }) => driver.session.interrupt(input),
      interrupt: (input: { sessionID: string }) => driver.session.interrupt(input),
      compact: (input: { sessionID: string; focus?: string }) =>
        invoke("native_engine_compact", { sessionId: input.sessionID, focus: input.focus ?? null }),
      view: async () => undefined,
      move: (input: { sessionID: string; location?: { directory: string }; directory?: string }) =>
        invoke("native_engine_session_move", {
          sessionId: input.sessionID,
          directory: input.location?.directory ?? input.directory ?? "",
        }),
      environment: async () => undefined,
      shell: (input: { sessionID: string; command: string }) => driver.session.shell(input),
      diff: (input: { sessionID: string }) => driver.session.diff(input),
      agent: { select: (input: { sessionID: string; agent: string }) => driver.session.switchAgent(input) },
      model: {
        select: (input: { sessionID: string; model: { id: string; providerID: string; variant?: string } }) =>
          driver.session.switchModel(input),
      },
      form: {
        reply: (input: { sessionID: string; formID: string; answer: Record<string, unknown> }) =>
          driver.session.form.reply(input),
        cancel: (input: { sessionID: string; formID: string }) => driver.session.form.cancel(input),
      },
      inbox: {
        list: (input: { sessionID: string }) => invoke("native_engine_inbox", { sessionId: input.sessionID }),
        withdraw: (input: { sessionID: string; id: string }) =>
          invoke<string | null>("native_engine_inbox_withdraw", { sessionId: input.sessionID, id: input.id }),
      },
      checkpoints: (input: { sessionID: string }) =>
        invoke("native_engine_checkpoints", { sessionId: input.sessionID }),
      revert: (input: { sessionID: string; turnID: string }) =>
        invoke<string[]>("native_engine_revert_turn", { sessionId: input.sessionID, turnId: input.turnID }),
      traces: (input: { sessionID: string }) => invoke("native_engine_traces", { sessionId: input.sessionID }),
    },
    message: {
      // The newest page (or the page before `cursor`): a long session is not sent whole on every refresh.
      list: async (input: { sessionID: string; limit?: number; cursor?: string | null }) => {
        const page = await invoke<{ messages: NativeMessageDto[]; next: string | null }>(
          "native_engine_messages_page",
          { sessionId: input.sessionID, limit: input.limit ?? 80, before: input.cursor ?? null },
        );
        return { data: toMessages(page.messages), cursor: { next: page.next } };
      },
    },
    permission: {
      request: {
        list: async () => ({ data: await driver.permission.list() }),
      },
      saved: {
        list: async () => {
          const rows = await invoke<
            Array<{ sessionID: string; sessionTitle: string; action: string; resource: string; effect: string }>
          >("native_engine_permission_saved");
          return rows.map((r) => ({
            id: `${r.sessionID}|${r.action}|${r.resource}|${r.effect}`,
            action: r.action,
            resource: r.resource,
            effect: r.effect,
            scope: { session: r.sessionID, title: r.sessionTitle },
          }));
        },
        remove: async (input: { id: string }) => {
          const [sessionId, action, resource, effect] = input.id.split("|");
          return invoke<boolean>("native_engine_permission_saved_remove", {
            sessionId,
            rule: { action, resource, effect },
          });
        },
      },
      reply: (input: {
        sessionID?: string;
        requestID: string;
        decision: "once" | "always" | "reject";
        message?: string;
      }) => driver.permission.reply(input),
    },
    form: {
      list: async () => ({ data: await driver.session.form.list() }),
    },
    project: {
      list: async () => {
        const rows = await invoke<
          Array<{
            id: string;
            directory: string;
            name: string;
            exists: boolean;
            git?: boolean;
            time: { updated: number };
          }>
        >("native_engine_projects");
        return rows
          .filter((r) => r.exists)
          .map((r) => ({
            id: r.id,
            name: r.name,
            canonical: r.directory,
            worktree: r.directory,
            directory: r.directory,
            // A git checkout: the project's menu offers Worktrees.
            vcs: r.git ? ("git" as const) : null,
            time: { created: r.time.updated, updated: r.time.updated },
          }));
      },
    },
    location: {
      get: async () => {
        if (!cachedHome) {
          const st = await invoke<{ homeDir?: string }>("native_engine_status").catch(() => null);
          if (st?.homeDir) cachedHome = st.homeDir;
        }
        return { directory: cachedHome || "/" };
      },
      reload: async () => undefined,
    },
    debug: {
      location: {
        evict: async () => undefined,
      },
    },
    file: {
      list: async (input: { location: { directory: string }; path?: string }) => ({
        location: input.location,
        ...(await driver.file.list(input)),
      }),
      read: (input: { location: { directory: string }; path: string }) => driver.file.read(input),
    },
    experimental: {
      file: {
        read: (input: { location: { directory: string }; path: string }) => driver.file.read(input),
        write: (input: { location: { directory: string }; path: string; payload: Uint8Array }) =>
          driver.file.write(input),
      },
      config: {
        update: async () => undefined,
      },
      mcp: {
        connect: (input: { server: string }) =>
          invoke("native_engine_mcp_set_enabled", { name: input.server, enabled: true }),
        disconnect: (input: { server: string }) =>
          invoke("native_engine_mcp_set_enabled", { name: input.server, enabled: false }),
      },
      usage: {
        limits: async () => null,
      },
      session: {
        stats: async () => null,
        contextUsage: (input: { sessionID: string }) =>
          invoke("native_engine_context_usage", { sessionId: input.sessionID }).then((u) => {
            if (!u) throw new Error("No context information yet.");
            return u;
          }),
        instructions: {
          entry: {
            list: async (input: { sessionID: string }) => {
              const rows = await invoke<Array<{ kind: string; path: string; bytes: number; truncated: boolean }>>(
                "native_engine_context_loaded",
                { sessionId: input.sessionID },
              ).catch(() => []);
              return rows.map((r) => ({ key: `${r.kind}:${r.path}`, kind: r.kind, path: r.path, bytes: r.bytes }));
            },
            set: async () => undefined,
            remove: async () => undefined,
          },
        },
      },
    },
    provider: {
      list: (input: Parameters<EngineDriver["provider"]["list"]>[0]) => driver.provider.list(input),
    },
    model: {
      list: (input: Parameters<EngineDriver["model"]["list"]>[0]) => driver.model.list(input),
      default: (input: Parameters<EngineDriver["model"]["default"]>[0]) => driver.model.default(input),
    },
    agent: {
      list: (input: Parameters<EngineDriver["agent"]["list"]>[0]) => driver.agent.list(input),
    },
    config: {
      // The shared config file, so Providers, Connectors and "Edit JSON" read and write it like on other engines.
      get: async () => {
        const path = await invoke<string>("native_engine_config_path");
        const providers = await invoke<Array<{ id: string }>>("native_engine_providers").catch(() => []);
        return [{ type: "document", path, info: { providers: Object.fromEntries(providers.map((p) => [p.id, {}])) } }];
      },
      paths: async () => ({ data: { config: await invoke<string>("native_engine_config_path") } }),
    },
    integration: {
      // Every configured provider takes an API key: in a key file or the config, or in the system keychain (shown
      // as the engine's key store, credential id `keychain:<provider>`).
      list: async () => {
        const providers = await invoke<Array<{ id: string; name: string; configured: boolean; keySaved?: boolean }>>(
          "native_engine_providers",
        ).catch(() => []);
        return {
          data: providers.map((p) => ({
            id: p.id,
            name: p.name,
            methods: [{ type: "key", label: "API key" }],
            connections: p.keySaved
              ? [{ type: "credential", id: `keychain:${p.id}`, label: "Saved in the system keychain" }]
              : [],
          })),
        };
      },
      connect: {
        // Straight to the keychain; for native Claude this also lists the models the key can use.
        key: async (input: { integrationID: string; key: string; label?: string }) => {
          await invoke<number>("native_engine_provider_key_set", { providerId: input.integrationID, key: input.key });
          return { data: true };
        },
      },
    },
    credential: {
      remove: async (input: { credentialID: string }) => {
        const providerId = input.credentialID.replace(/^keychain:/, "");
        await invoke("native_engine_provider_key_remove", { providerId });
        return { data: true };
      },
    },
    mcp: {
      list: async () => {
        const rows =
          await invoke<
            Array<{ name: string; kind: string; status: string; error?: string; toolCount: number; signedIn?: boolean }>
          >("native_engine_mcp_status");
        return {
          data: rows.map((r) => ({
            name: r.name,
            type: r.kind,
            status: r.status,
            error: r.error,
            tools: r.toolCount,
            enabled: r.status !== "disabled",
            signedIn: r.signedIn === true,
          })),
        };
      },
      status: async () => {
        const rows = await invoke<Array<{ name: string; status: string; error?: string }>>("native_engine_mcp_status");
        return { data: Object.fromEntries(rows.map((r) => [r.name, { status: r.status, error: r.error }])) };
      },
      reload: () => invoke("native_engine_mcp_reload"),
      /** Sign in to an online connector in the browser; resolves when the sign-in finished (or failed). */
      signIn: (input: { server: string }) => invoke("native_engine_mcp_sign_in", { name: input.server }),
      signOut: (input: { server: string }) => invoke("native_engine_mcp_sign_out", { name: input.server }),
    },
    plugin: {
      list: async () => ({ data: [] }),
    },
    skill: {
      list: async (input?: { location?: { directory?: string } }) => {
        const rows = await invoke<Array<{ name: string; description: string; path: string; source: string }>>(
          "native_engine_skills",
          { directory: input?.location?.directory || null },
        );
        return {
          data: rows.map((r) => ({
            id: r.name,
            name: r.name,
            description: r.description,
            location: r.path,
            source: r.source,
          })),
        };
      },
    },
    stats: {
      get: async () => null,
    },
    usage: {
      get: async () => null,
    },
    server: {
      pair: async () => ({ data: null }),
    },
    vcs: {
      get: async () => ({ data: null }),
      status: async () => ({ data: [] }),
    },
    shell: {
      list: async (input?: { location?: { directory?: string } }) => {
        const dir = input?.location?.directory;
        const rows = Array.from(shells.values())
          .reverse()
          .filter((entry) => !dir || entry.cwd === dir)
          .map(({ id, command, cwd, status, exit }) => ({ id, command, cwd, status, exit }));
        return { data: rows };
      },
      remove: async (input: { id: string }) => {
        shells.delete(input.id);
        return undefined;
      },
      output: async (input: { id: string }) => ({
        data: { output: shells.get(input.id)?.output ?? "" },
      }),
      create: async (input: { location: { directory: string }; cwd?: string; command: string }) => {
        const targetDir = input.cwd || input.location.directory;
        const id = `native-sh-${++shellSeq}`;
        const entry: NativeShellEntry = {
          id,
          command: input.command,
          cwd: targetDir,
          status: "running",
          exit: null,
          output: "",
        };
        shells.set(id, entry);
        try {
          const res = (await invoke<{ stdout?: string; stderr?: string; exitCode?: number }>("native_engine_shell", {
            directory: targetDir,
            command: input.command,
          })) as { stdout?: string; stderr?: string; exitCode?: number } | undefined;
          const stdout = res?.stdout ?? "";
          const stderr = res?.stderr ?? "";
          const output = stdout && stderr ? `${stdout}\n${stderr}` : stdout || stderr;
          entry.status = "exited";
          entry.exit = res?.exitCode ?? 0;
          entry.output = output;
          return {
            data: {
              id,
              command: input.command,
              cwd: targetDir,
              status: "exited",
              exit: entry.exit,
              stdout,
              stderr,
            },
          };
        } catch (err) {
          entry.status = "exited";
          entry.exit = 1;
          entry.output = err instanceof Error ? err.message : String(err);
          throw err;
        }
      },
      get: async (input: { id: string }) => {
        const found = shells.get(input.id);
        return {
          data: found
            ? { id: found.id, command: found.command, cwd: found.cwd, status: found.status, exit: found.exit }
            : { id: input.id, status: "exited", exit: 0 },
        };
      },
    },
  } as unknown as OpenCodeClient;
}

/** Live `Connection` implementation for the native RANDOM Rust engine on `LOCAL_ID`. */
export function createNativeConnection(
  machine: Machine,
  handlers: { onEvent: (e: OpenCodeEvent) => void; onOnline: () => void },
): Connection {
  const driver = createNativeDriver();
  const [state, setState] = createSignal<ConnState>({ kind: "connecting" });
  const [client, setClient] = createSignal<OpenCodeClient | null>(null);
  let disposed = false;
  let ctrl: AbortController | undefined;

  const boot = async () => {
    if (disposed) return;
    ctrl?.abort();
    setState({ kind: "connecting" });
    try {
      const status = await invoke<{ version: string; homeDir?: string }>("native_engine_status");
      if (disposed) return;
      if (!status || !status.version) {
        setClient(null);
        setState({ kind: "stopped" });
        return;
      }
      setClient(createNativeClientAdapter(driver, status.homeDir ?? ""));
      setState({ kind: "online", version: status.version, versionWarning: false });
      handlers.onOnline();
      ctrl = new AbortController();
      void (async () => {
        try {
          for await (const ev of driver.events(ctrl!.signal)) {
            if (ctrl?.signal.aborted || disposed) break;
            handlers.onEvent(ev);
          }
        } catch {
          // Listener stopped on dispose/switch.
        }
      })();
    } catch (e) {
      if (!disposed) {
        setClient(null);
        setState({ kind: "error", message: e instanceof Error ? e.message : String(e) });
      }
    }
  };

  void boot();

  return {
    machine,
    state: state as Accessor<ConnState>,
    client,
    start: boot,
    retry: () => void boot(),
    dispose: () => {
      disposed = true;
      ctrl?.abort();
      setClient(null);
    },
  };
}
