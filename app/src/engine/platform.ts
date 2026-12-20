// What only the desktop shell can do for the engine: find (or start) the local engine, keep machine passwords in
// the system keychain, and make web requests without browser limits. In a plain browser (web build) these fall
// back to what a browser can do.

import { isTauri } from "@tauri-apps/api/core";
import { invoke } from "../platform/ipc";
import { remoteMode } from "./bridge";
import { fetch as tauriFetch } from "@tauri-apps/plugin-http";

export interface LocalEndpoint {
  url: string;
  password: string | null;
  version: string | null;
  pid: number | null;
}

export const desktop = (): boolean => isTauri();

/** Web build on the dev server (`vite`): it can reach this computer's engine through dev/localEngine.ts. */
export const devLocal = (): boolean => !desktop() && import.meta.env.DEV && import.meta.env.MODE !== "test";

/** Whether this computer's engine can be used from here (desktop app, or the web build while developing). */
export const hasLocalEngine = (): boolean => desktop() || devLocal() || remoteMode();

/** The registered local engine; with start = true, starts one if none is registered (then poll again). */
export async function localEndpoint(start: boolean): Promise<LocalEndpoint | null> {
  if (desktop()) return invoke<LocalEndpoint | null>("engine_local", { start });
  // import.meta.env.DEV is false in builds, so the bundler drops the dev-server request below.
  if (!import.meta.env.DEV || !devLocal()) return null;
  if (start) throw new Error("Start the engine from the desktop app or with: opencode serve --service");
  const res = await globalThis.fetch("/__random/local-engine", { cache: "no-store" });
  return res.ok ? ((await res.json()) as LocalEndpoint | null) : null;
}

const memorySecrets = new Map<string, string>();

export async function getSecret(machineId: string): Promise<string | null> {
  if (!desktop()) return memorySecrets.get(machineId) ?? null;
  return invoke<string | null>("machine_secret_get", { machineId });
}

export async function setSecret(machineId: string, password: string): Promise<void> {
  if (!desktop()) {
    memorySecrets.set(machineId, password);
    return;
  }
  await invoke("machine_secret_set", { machineId, password });
}

export async function deleteSecret(machineId: string): Promise<void> {
  memorySecrets.delete(machineId);
  if (desktop()) await invoke("machine_secret_delete", { machineId });
}

/** Desktop: requests go through the shell (no browser mixed-content or CORS limits for LAN machines). */
export function engineFetch(): typeof globalThis.fetch {
  return desktop() ? (tauriFetch as typeof globalThis.fetch) : globalThis.fetch.bind(globalThis);
}

/** One model call from your proxy's usage log on this computer (counts only). */
export interface ProxyCall {
  at: number;
  model: string;
  alias: string | null;
  provider: string | null;
  ok: boolean;
  input: number;
  output: number;
  requestsLeft: number | null;
  tokensLeft: number | null;
}

/** Proxy calls since a time (ms). Empty `dir` auto-detects the proxy's usage log folder. */
export async function proxyUsage(sinceMs: number, dir: string): Promise<ProxyCall[] | null> {
  const clean = dir.trim();
  if (desktop()) return invoke<ProxyCall[]>("proxy_usage", { sinceMs, dir: clean });
  if (!import.meta.env.DEV || !devLocal()) return null;
  const res = await globalThis.fetch(
    `/__random/proxy-usage?since=${Math.floor(sinceMs)}&dir=${encodeURIComponent(clean)}`,
    { cache: "no-store" },
  );
  return res.ok ? ((await res.json()) as ProxyCall[]) : null;
}

/** Auto-detected proxy usage log folder on this computer, if any. */
export async function detectProxyLogDir(): Promise<string | null> {
  if (desktop()) return invoke<string | null>("proxy_usage_detected_dir");
  if (!import.meta.env.DEV || !devLocal()) return null;
  const res = await globalThis.fetch("/__random/proxy-usage?detect=1", { cache: "no-store" });
  if (!res.ok) return null;
  const data = (await res.json()) as { dir?: string | null };
  return data.dir ?? null;
}
