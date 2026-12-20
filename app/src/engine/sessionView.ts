// The open session's timeline: the newest messages, kept live from the session's events (re-read at most every
// 150 ms while the agent works), plus older pages on request. A reply the built-in engine is still streaming
// (`message.delta`) shows as a provisional last message until the finished one arrives.

import { createMemo, createSignal, onCleanup, untrack } from "solid-js";
import type { Engine } from "./store";
import type { FileDiffInfo, SessionMessageInfo } from "./types";

const PAGE = 80;
const REFRESH_MS = 150;

/** Merge pages by message id, oldest first. */
export function mergeMessages(...pages: SessionMessageInfo[][]): SessionMessageInfo[] {
  const byId = new Map<string, SessionMessageInfo>();
  for (const page of pages) for (const m of page) byId.set(m.id, m);
  return [...byId.values()].sort((a, b) => a.time.created - b.time.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Deep equality for plain message data (objects, arrays, strings, numbers, booleans, null). */
export function sameData(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    return a.length === bb.length && a.every((v, i) => sameData(v, bb[i]));
  }
  const ka = Object.keys(a);
  const ob = b as Record<string, unknown>;
  if (ka.length !== Object.keys(ob).length) return false;
  const oa = a as Record<string, unknown>;
  return ka.every((k) => Object.prototype.hasOwnProperty.call(ob, k) && sameData(oa[k], ob[k]));
}

/** Keep the earlier object for every message that did not change, so the timeline does not rebuild its rows (and
 * reload their pictures) on each refresh. Returns `prev` itself when nothing changed. */
export function keepUnchanged(prev: SessionMessageInfo[], next: SessionMessageInfo[]): SessionMessageInfo[] {
  const before = new Map(prev.map((m) => [m.id, m]));
  let changed = prev.length !== next.length;
  const out = next.map((m, i) => {
    const old = before.get(m.id);
    const keep = old !== undefined && sameData(old, m) ? old : m;
    if (keep !== prev[i]) changed = true;
    return keep;
  });
  return changed ? out : prev;
}

const dataOf = (e: unknown): Record<string, unknown> => (e as { data?: Record<string, unknown> }).data ?? {};

/** A reply still arriving: text and reasoning so far. */
export interface StreamingReply {
  streamId: string;
  text: string;
  reasoning: string;
  started: number;
}

/** Fold one `message.delta` event into the reply being streamed (a new stream id starts over; reset drops it). */
export function applyDelta(
  cur: StreamingReply | null,
  d: Record<string, unknown>,
  now = Date.now(),
): StreamingReply | null {
  const streamId = typeof d.streamId === "string" ? d.streamId : "";
  if (!streamId) return cur;
  if (d.reset === true) return cur?.streamId === streamId ? null : cur;
  const base = cur && cur.streamId === streamId ? cur : { streamId, text: "", reasoning: "", started: now };
  const text = typeof d.text === "string" ? d.text : "";
  const reasoning = typeof d.reasoning === "string" ? d.reasoning : "";
  if (!text && !reasoning && base === cur) return cur;
  return { ...base, text: base.text + text, reasoning: base.reasoning + reasoning };
}

/** The provisional assistant message shown for a streaming reply. */
export function streamingMessage(s: StreamingReply, agent: string | undefined): SessionMessageInfo {
  const content: Array<{ type: "reasoning" | "text"; text: string }> = [];
  if (s.reasoning) content.push({ type: "reasoning", text: s.reasoning });
  if (s.text) content.push({ type: "text", text: s.text });
  return {
    id: `streaming-${s.streamId}`,
    type: "assistant",
    agent: agent ?? "build",
    model: { id: "", providerID: "" },
    content,
    time: { created: s.started },
    metadata: { streaming: true },
  } as unknown as SessionMessageInfo;
}

/** A message the person sent that the agent has not read yet: waiting for the agent's next step ("steer"), for
 * the end of the turn in the engine ("queue"), or in this window's own queue ("later"). */
export interface WaitingMessage {
  id: string;
  text: string;
  kind: "steer" | "queue" | "later";
  at: number;
  /** The engine has stored it; it goes once the timeline has re-read it. */
  started?: boolean;
}

/** A waiting message as a provisional user message, so it shows in the chat the moment it is sent. */
export function waitingMessage(w: WaitingMessage, at: number): SessionMessageInfo {
  return {
    id: `waiting-${w.id}`,
    type: "user",
    text: w.text,
    files: [],
    time: { created: at },
    metadata: { delivery: `waiting-${w.kind}`, waiting: true },
  } as unknown as SessionMessageInfo;
}

/** The engine's waiting list (`{ steer: [{id,text}], queue: [...] }`) as waiting messages, keeping known times. */
export function inboxFromEngine(raw: unknown, known: WaitingMessage[], now = Date.now()): WaitingMessage[] {
  const r = (raw ?? {}) as {
    steer?: Array<{ id?: unknown; text?: unknown }>;
    queue?: Array<{ id?: unknown; text?: unknown }>;
  };
  const at = (id: string) => known.find((k) => k.id === id)?.at ?? now;
  const take = (list: unknown, kind: "steer" | "queue") =>
    (Array.isArray(list) ? list : [])
      .filter((i): i is { id: string; text: string } => typeof i?.id === "string" && typeof i?.text === "string")
      .map((i) => ({ id: i.id, text: i.text, kind, at: at(i.id) }));
  return [...take(r.steer, "steer"), ...take(r.queue, "queue")];
}

/** The agent the task last used: the newest agent switch or agent reply (the task may never have chosen one). */
export function lastAgent(messages: SessionMessageInfo[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.type === "agent-switched" || m.type === "assistant") return m.agent;
  }
  return undefined;
}

export function createSessionView(engine: Engine, machineId: string, sessionID: string) {
  const [stored, setMessages] = createSignal<SessionMessageInfo[]>([]);
  const [streaming, setStreaming] = createSignal<StreamingReply | null>(null);
  const [inbox, setInbox] = createSignal<WaitingMessage[]>([]);
  const [later, setLater] = createSignal<WaitingMessage[]>([]);
  const withReply = createMemo(() => {
    const list = stored();
    const s = streaming();
    if (!s || (!s.text && !s.reasoning)) return list;
    const last = list[list.length - 1];
    // Its finished message is stored (the timeline re-read it): show that one instead.
    if (list.some((m) => m.type === "assistant" && m.time.created >= s.started)) return list;
    // Always after what is stored, even if this computer's clock and the engine's disagree.
    const at = Math.max(s.started, last ? last.time.created + 1 : 0);
    return [...list, streamingMessage({ ...s, started: at }, lastAgent(list))];
  });
  // Messages the agent has not read yet come last, so what was sent shows at once (marked as waiting).
  const messages = createMemo(() => {
    const list = withReply();
    const waiting = [...inbox().filter((w) => !w.started), ...later()];
    if (waiting.length === 0) return list;
    const last = list[list.length - 1];
    let at = last ? last.time.created + 1 : 0;
    return [...list, ...waiting.map((w) => waitingMessage(w, (at = Math.max(at + 1, w.at))))];
  });
  const [loading, setLoading] = createSignal(true);
  const [error, setError] = createSignal("");
  const [earlierCursor, setEarlierCursor] = createSignal<string | null>(null);
  const [diff, setDiff] = createSignal<FileDiffInfo[] | null>(null);
  let older: SessionMessageInfo[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight = false;
  let again = false;
  let disposed = false;

  const loadLatest = async () => {
    if (inFlight) {
      again = true;
      return;
    }
    inFlight = true;
    try {
      const page = await engine.client(machineId).message.list({ sessionID, limit: PAGE, order: "desc" });
      if (disposed) return;
      // A short page is the whole history: only offer "earlier" when this page was full.
      if (older.length === 0 && earlierCursor() === null)
        setEarlierCursor(page.data.length >= PAGE ? (page.cursor.next ?? null) : null);
      setMessages((prev) => keepUnchanged(prev, mergeMessages(older, page.data)));
      // What the engine stored before this read is in the timeline now.
      setInbox((cur) => (cur.some((w) => w.started) ? cur.filter((w) => !w.started) : cur));
      setError("");
    } catch (e) {
      if (!disposed) setError(e instanceof Error ? e.message : "The session could not be loaded.");
    } finally {
      inFlight = false;
      setLoading(false);
      if (again) {
        again = false;
        void loadLatest();
      }
    }
  };

  const schedule = () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      void loadLatest();
    }, REFRESH_MS);
  };

  const inboxApi = () =>
    (engine.client(machineId).session as { inbox?: { list(input: { sessionID: string }): Promise<unknown> } }).inbox;
  const loadInbox = async () => {
    const api = inboxApi();
    if (!api) return;
    try {
      const raw = await api.list({ sessionID });
      if (!disposed) setInbox((cur) => inboxFromEngine(raw, cur));
    } catch {
      /* the engine is restarting: the next event reads it again */
    }
  };

  const loadDiff = async () => {
    try {
      setDiff(await engine.client(machineId).session.diff({ sessionID }));
    } catch {
      setDiff([]);
    }
  };

  const off = engine.onSession(machineId, sessionID, (e) => {
    const type = e.type as string;
    if (type === "message.delta") {
      setStreaming((cur) => applyDelta(cur, dataOf(e)));
      return;
    }
    if (type === "session.inbox.added") {
      const d = dataOf(e);
      const id = typeof d.id === "string" ? d.id : "";
      if (id && typeof d.text === "string") {
        const w: WaitingMessage = {
          id,
          text: d.text,
          kind: d.delivery === "queue" ? "queue" : "steer",
          at: Date.now(),
        };
        setInbox((cur) => (cur.some((x) => x.id === id) ? cur : [...cur, w]));
      }
      return;
    }
    if (type === "session.inbox.started") {
      const id = dataOf(e).id;
      setInbox((cur) => cur.map((w) => (w.id === id ? { ...w, started: true } : w)));
    }
    if (type === "session.inbox.cancelled") {
      const id = dataOf(e).id;
      setInbox((cur) => cur.filter((w) => w.id !== id));
      return;
    }
    if (
      e.type === "session.idle" ||
      e.type === "session.execution.failed" ||
      e.type === "session.execution.interrupted"
    ) {
      setStreaming(null);
      void loadInbox();
    }
    schedule();
    if (e.type === "session.idle" || e.type === "session.tool.success" || e.type === "session.revert.committed")
      void loadDiff();
  });
  onCleanup(() => {
    disposed = true;
    off();
    clearTimeout(timer);
  });
  // Initial load once; events and the reload actions refresh it afterwards.
  untrack(() => {
    void loadLatest();
    void loadDiff();
    void loadInbox();
  });

  return {
    messages,
    loading,
    error,
    diff,
    hasEarlier: () => earlierCursor() !== null,
    reload: () => void loadLatest(),
    /** This window's own queue (Enter while the agent works, follow-up "queue"): shown in the chat as waiting. */
    setLaterQueue(items: Array<{ id: string; text: string }>) {
      setLater((cur) =>
        items
          .filter((i) => i.text.trim())
          .map((i) => ({
            id: `later-${i.id}`,
            text: i.text,
            kind: "later" as const,
            at: cur.find((c) => c.id === `later-${i.id}`)?.at ?? Date.now(),
          })),
      );
    },
    reloadDiff: () => void loadDiff(),
    async loadEarlier() {
      const cursor = earlierCursor();
      if (!cursor) return;
      const page = await engine.client(machineId).message.list({ sessionID, limit: PAGE, cursor });
      older = mergeMessages(older, page.data);
      setEarlierCursor(page.data.length >= PAGE ? (page.cursor.next ?? null) : null);
      setMessages((prev) => keepUnchanged(prev, mergeMessages(older, prev)));
    },
  };
}

export type SessionView = ReturnType<typeof createSessionView>;
