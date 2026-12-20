// Messages written while the agent works (Claude-style queue).
//
// Enter while the agent works puts the message in this queue instead of interrupting. Each queued message can be
// sent right away into the running turn ("steer": it is read at the agent's next step), pulled back into the
// box to edit (Up arrow on an empty box takes the newest), or removed. When the agent finishes, the queue sends
// itself one message per turn, in order. After the person presses Stop the queue pauses until they resume.
//
// The queue is kept per session (survives switching chats and restarting the app); pasted pictures and files
// stay in memory only (they can be large), workspace file references are kept.

import { createSignal, type Accessor } from "solid-js";

export interface QueuedAttachment {
  id: string;
  kind: string;
  name: string;
  path?: string;
  mime?: string;
  dataUrl?: string;
  previewUrl?: string;
  size?: number;
}

export interface QueuedPrompt {
  id: string;
  text: string;
  attachments: QueuedAttachment[];
  at: number;
}

export interface PromptQueue {
  items: Accessor<QueuedPrompt[]>;
  paused: Accessor<boolean>;
  add(text: string, attachments?: QueuedAttachment[]): QueuedPrompt | null;
  remove(id: string): void;
  /** Remove and return one item (to send it now or edit it). */
  take(id: string): QueuedPrompt | null;
  /** Remove and return the newest item (Up arrow on an empty box). */
  takeLast(): QueuedPrompt | null;
  /** Remove and return the oldest item (auto-send when the agent finishes). */
  shift(): QueuedPrompt | null;
  /** Put an item back at the front (sending failed). */
  unshift(item: QueuedPrompt): void;
  clear(): void;
  setPaused(v: boolean): void;
}

const PREFIX = "random.promptQueue.";
const MAX_ITEMS = 50;

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function storageOrNull(): StorageLike | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function load(store: StorageLike | null, key: string): QueuedPrompt[] {
  if (!store) return [];
  try {
    const raw = JSON.parse(store.getItem(PREFIX + key) ?? "[]") as unknown;
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((x): x is QueuedPrompt => !!x && typeof (x as QueuedPrompt).text === "string")
      .map((x) => ({
        id: String(x.id || `q-${Math.random().toString(36).slice(2)}`),
        text: x.text,
        attachments: Array.isArray(x.attachments) ? x.attachments : [],
        at: Number(x.at) || Date.now(),
      }))
      .slice(0, MAX_ITEMS);
  } catch {
    return [];
  }
}

function persistable(items: QueuedPrompt[]): QueuedPrompt[] {
  return items.map((i) => ({ ...i, attachments: i.attachments.filter((a) => !a.dataUrl) }));
}

let seq = 0;

export function createPromptQueue(key: string, store: StorageLike | null = storageOrNull()): PromptQueue {
  const [items, setItemsRaw] = createSignal<QueuedPrompt[]>(load(store, key));
  const [paused, setPaused] = createSignal(false);
  const setItems = (next: QueuedPrompt[]) => {
    setItemsRaw(next);
    if (!store) return;
    try {
      if (next.length === 0) store.removeItem(PREFIX + key);
      else store.setItem(PREFIX + key, JSON.stringify(persistable(next)));
    } catch {
      // Storage full or blocked: the queue still works for this run.
    }
  };
  const take = (id: string) => {
    const found = items().find((i) => i.id === id) ?? null;
    if (found) setItems(items().filter((i) => i.id !== id));
    return found;
  };
  return {
    items,
    paused,
    add(text, attachments = []) {
      const t = text.trim();
      if (!t && attachments.length === 0) return null;
      const item: QueuedPrompt = { id: `q-${Date.now()}-${++seq}`, text: t, attachments, at: Date.now() };
      setItems([...items(), item].slice(-MAX_ITEMS));
      return item;
    },
    remove(id) {
      setItems(items().filter((i) => i.id !== id));
    },
    take,
    takeLast() {
      const list = items();
      return list.length ? take(list[list.length - 1].id) : null;
    },
    shift() {
      const list = items();
      return list.length ? take(list[0].id) : null;
    },
    unshift(item) {
      setItems([item, ...items().filter((i) => i.id !== item.id)]);
    },
    clear() {
      setItems([]);
      setPaused(false);
    },
    setPaused,
  };
}

/** What Enter does in the composer. */
export type EnterAction = "send" | "queue" | "steer-now" | "send-queued-now" | "nothing";

export function enterAction(input: {
  busy: boolean;
  hasText: boolean;
  queued: number;
  /** "queue" (default): Enter queues while busy. "steer": Enter steers at once. */
  followUp: "steer" | "queue";
  /** Alt/Option+Enter: steer now regardless of the setting. */
  alt: boolean;
}): EnterAction {
  if (!input.busy) return input.hasText ? "send" : input.queued > 0 ? "send-queued-now" : "nothing";
  if (!input.hasText) return input.queued > 0 ? "send-queued-now" : "nothing";
  if (input.alt) return "steer-now";
  return input.followUp === "steer" ? "steer-now" : "queue";
}
