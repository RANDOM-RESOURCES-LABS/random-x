// One live connection to one machine's OpenCode engine: finds it, checks it, keeps the event stream open and
// reconnects after drops (sleep, restarts, power cuts on a home server) with growing waits.

import { OpenCode } from "@opencode/client";
import { createSignal, untrack, type Accessor } from "solid-js";
import { LOCAL_ID, type Machine } from "./machines";
import { engineFetch, getSecret, localEndpoint } from "./platform";
import type { OpenCodeClient, OpenCodeEvent } from "./types";

/** The engine version this app is built and tested against (package.json pins @opencode/client to it). */
export const ENGINE_VERSION = "2.5.1";

export type ConnState =
  | { kind: "connecting" }
  | { kind: "online"; version: string; versionWarning: boolean }
  | { kind: "stopped" } // local engine not running
  | { kind: "starting" }
  | { kind: "needs-password" }
  | { kind: "unreachable"; retryIn: number }
  | { kind: "error"; message: string };

export interface Connection {
  machine: Machine;
  state: Accessor<ConnState>;
  client: Accessor<OpenCodeClient | null>;
  /** Start this computer's engine (local machine, state "stopped"). */
  start: () => Promise<void>;
  /** Try again now (after a password was saved, or by hand). */
  retry: () => void;
  dispose: () => void;
}

export function sameMinor(a: string, b: string): boolean {
  const [am, an] = a.split(".");
  const [bm, bn] = b.split(".");
  return am === bm && an === bn;
}

/** Waits between reconnect attempts: 1, 2, 4, 8, 16, 30, 30 ... seconds. */
export function backoff(attempt: number): number {
  return Math.min(30, 2 ** Math.max(0, attempt));
}

export function basicAuth(password: string): string {
  return "Basic " + btoa(`opencode:${password}`);
}

interface Endpoint {
  url: string;
  password: string | null;
}

export function createConnection(
  machine: Machine,
  handlers: { onEvent: (e: OpenCodeEvent) => void; onOnline: () => void },
): Connection {
  const [state, setState] = createSignal<ConnState>({ kind: "connecting" });
  const [client, setClient] = createSignal<OpenCodeClient | null>(null);
  const fetchImpl = engineFetch();
  let disposed = false;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stream: AbortController | undefined;

  const endpoint = async (): Promise<Endpoint | null> => {
    if (machine.kind === "local") {
      const e = await localEndpoint(false);
      return e ? { url: e.url, password: e.password } : null;
    }
    return { url: machine.url!, password: await getSecret(machine.id) };
  };

  const schedule = (seconds: number) => {
    clearTimeout(timer);
    if (!disposed) timer = setTimeout(() => void connect(), seconds * 1000);
  };

  const connect = async (): Promise<void> => {
    if (disposed) return;
    stream?.abort();
    setClient(null);
    if (state().kind !== "starting") setState({ kind: "connecting" });
    let ep: Endpoint | null;
    try {
      ep = await endpoint();
    } catch (e) {
      setState({ kind: "error", message: e instanceof Error ? e.message : String(e) });
      return;
    }
    if (!ep) {
      if (state().kind === "starting" && attempt < 30) {
        attempt++;
        return schedule(1);
      }
      setState({ kind: "stopped" });
      return;
    }
    const headers: Record<string, string> = ep.password ? { Authorization: basicAuth(ep.password) } : {};
    let version: string;
    try {
      const res = await fetchImpl(new URL("/api/info", ep.url), { headers });
      if (res.status === 401) {
        setState({ kind: "needs-password" });
        return;
      }
      if (!res.ok) throw new Error(String(res.status));
      version = ((await res.json()) as { version?: string }).version ?? "unknown";
    } catch {
      if (state().kind === "starting" && attempt < 30) {
        attempt++;
        return schedule(1);
      }
      const wait = backoff(attempt++);
      setState({ kind: "unreachable", retryIn: wait });
      return schedule(wait);
    }
    attempt = 0;
    const c = OpenCode.make({ baseUrl: ep.url, headers, fetch: fetchImpl });
    setClient(c);
    setState({ kind: "online", version, versionWarning: !sameMinor(version, ENGINE_VERSION) });
    handlers.onOnline();
    void listen(c);
  };

  const listen = async (c: OpenCodeClient) => {
    const ctrl = new AbortController();
    stream = ctrl;
    try {
      for await (const ev of c.event.subscribe({ signal: ctrl.signal })) {
        if (ctrl.signal.aborted) return;
        handlers.onEvent(ev as OpenCodeEvent);
      }
    } catch {
      // Stream dropped: fall through to reconnect.
    }
    if (ctrl.signal.aborted || disposed) return;
    const wait = backoff(attempt++);
    setClient(null);
    setState({ kind: "unreachable", retryIn: wait });
    schedule(wait);
  };

  // First connection attempt at creation; later attempts come from the reconnect timer.
  untrack(() => void connect());

  return {
    machine,
    state,
    client,
    start: async () => {
      if (machine.id !== LOCAL_ID) return;
      setState({ kind: "starting" });
      attempt = 0;
      try {
        await localEndpoint(true);
      } catch (e) {
        setState({ kind: "error", message: e instanceof Error ? e.message : String(e) });
        return;
      }
      schedule(1);
    },
    retry: () => {
      attempt = 0;
      clearTimeout(timer);
      void connect();
    },
    dispose: () => {
      disposed = true;
      clearTimeout(timer);
      stream?.abort();
    },
  };
}
