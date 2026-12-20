// Live provider registry: lists the engine's providers with their health and models, verifies connectivity, and adds
// API keys, proxies and custom OpenAI-compatible endpoints. Keys are write-only and live where engine/keys.ts puts
// them (the engine's key store, or the key file the config names); they are never kept or shown here.

import { createSignal } from "solid-js";
import { createKeyStore, type ProviderKeyInfo } from "./keys";
import type { Engine } from "./store";

export type ProviderHealth = "connected" | "verifying" | "auth-needed" | "offline" | "unknown";
export type ProviderSetupMode = "api-key" | "proxy" | "custom";

export interface ProviderPreset {
  id: string;
  name: string;
  mode: ProviderSetupMode;
  baseURL?: string;
  proxyURL?: string;
  hint: string;
  requiresKey: boolean;
}

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  { id: "openai", name: "OpenAI", mode: "api-key", hint: "Direct OpenAI API key", requiresKey: true },
  { id: "anthropic", name: "Direct API", mode: "api-key", hint: "Direct provider API key", requiresKey: true },
  { id: "google", name: "Google Gemini", mode: "api-key", hint: "Google AI Studio / Gemini key", requiresKey: true },
  { id: "deepseek", name: "DeepSeek", mode: "api-key", hint: "DeepSeek API key", requiresKey: true },
  { id: "groq", name: "Groq", mode: "api-key", hint: "Groq fast inference key", requiresKey: true },
  { id: "openrouter", name: "OpenRouter", mode: "api-key", hint: "OpenRouter unified key", requiresKey: true },
  {
    id: "litellm-proxy",
    name: "LiteLLM / AI Gateway",
    mode: "proxy",
    baseURL: "http://127.0.0.1:4000/v1",
    proxyURL: "http://127.0.0.1:4000/v1",
    hint: "Local or team LiteLLM / OpenAI-compatible gateway",
    requiresKey: false,
  },
  {
    id: "ollama",
    name: "Ollama (Local)",
    mode: "custom",
    baseURL: "http://127.0.0.1:11434/v1",
    hint: "Local Ollama OpenAI-compatible endpoint",
    requiresKey: false,
  },
  {
    id: "lmstudio",
    name: "LM Studio (Local)",
    mode: "custom",
    baseURL: "http://127.0.0.1:1234/v1",
    hint: "Local LM Studio server",
    requiresKey: false,
  },
  {
    id: "vllm",
    name: "vLLM Server",
    mode: "custom",
    baseURL: "http://127.0.0.1:8000/v1",
    hint: "Self-hosted vLLM OpenAI-compatible server",
    requiresKey: false,
  },
  {
    id: "llamacpp",
    name: "llama.cpp Server",
    mode: "custom",
    baseURL: "http://127.0.0.1:8080/v1",
    hint: "Local llama.cpp HTTP server",
    requiresKey: false,
  },
];

export interface EndpointDiscoveryResult {
  ok: boolean;
  models: string[];
  latencyMs: number;
  error?: string;
}

/** Probe an OpenAI-compatible `/models` endpoint (via dev bridge if available, else direct fetch). */
export async function discoverEndpointModels(baseURL: string, apiKey?: string): Promise<EndpointDiscoveryResult> {
  const checked = validateEndpointUrl(baseURL);
  if (!checked.ok || !checked.url) {
    return { ok: false, models: [], latencyMs: 0, error: checked.error ?? "Invalid URL" };
  }
  const started = Date.now();
  const modelsUrl = checked.url.endsWith("/models") ? checked.url : `${checked.url}/models`;
  const headers: Record<string, string> = { Accept: "application/json" };
  if (apiKey?.trim()) headers.Authorization = `Bearer ${apiKey.trim()}`;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    const res = await fetch(modelsUrl, { headers, signal: controller.signal });
    clearTimeout(timer);
    const latencyMs = Math.max(1, Date.now() - started);
    if (!res.ok) {
      return { ok: false, models: [], latencyMs, error: `Endpoint responded with HTTP ${res.status}.` };
    }
    const json = (await res.json()) as {
      data?: Array<{ id?: string }>;
      models?: Array<{ id?: string; name?: string }>;
    };
    const ids = [
      ...(json.data ?? []).map((m) => m.id ?? ""),
      ...(json.models ?? []).map((m) => m.id ?? m.name ?? ""),
    ].filter(Boolean);
    return { ok: true, models: [...new Set(ids)].slice(0, 80), latencyMs };
  } catch (e) {
    return {
      ok: false,
      models: [],
      latencyMs: Math.max(1, Date.now() - started),
      error: e instanceof Error ? e.message : "Could not reach endpoint.",
    };
  }
}

export interface ProviderRegistryEntry {
  id: string;
  name: string;
  baseURL?: string;
  proxyURL?: string;
  enabled: boolean;
  hasCredential: boolean;
  /** Where its key comes from (engine/keys.ts); undefined when that could not be read. */
  key?: ProviderKeyInfo;
  modelCount: number;
  health: ProviderHealth;
  latencyMs?: number;
  lastError?: string;
  lastCheckedAt?: number;
}

export interface CustomEndpointConfig {
  id: string;
  name: string;
  mode?: ProviderSetupMode;
  baseURL?: string;
  proxyURL?: string;
  apiKey?: string;
  modelIds?: string[];
}

/** Validate a custom provider base URL or proxy URL (http/https only, no credentials embedded in URL). */
export function validateEndpointUrl(raw: string): { ok: boolean; url?: string; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: "Enter a provider endpoint URL." };
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      return { ok: false, error: "Endpoint URL must start with http:// or https://." };
    }
    if (u.username || u.password) {
      return { ok: false, error: "Do not put keys or passwords inside the URL." };
    }
    return { ok: true, url: u.href.replace(/\/+$/, "") };
  } catch {
    return { ok: false, error: "That is not a valid URL." };
  }
}

export function createProviderRegistry(engine: Engine) {
  const keys = createKeyStore(engine);
  const [entries, setEntries] = createSignal<ProviderRegistryEntry[]>([]);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal("");

  const refresh = async (machineId: string, directory: string): Promise<ProviderRegistryEntry[]> => {
    if (!machineId || !directory) return [];
    setLoading(true);
    setError("");
    try {
      const c = engine.client(machineId);
      const location = { directory };
      const [provRes, modelRes, keyInfo] = await Promise.all([
        c.provider.list({ location }).catch(() => ({ data: [] })),
        c.model.list({ location, types: ["chat"] }).catch(() => ({ data: [] })),
        keys.describe(machineId, directory).catch(() => new Map<string, ProviderKeyInfo>()),
      ]);
      const modelsByProvider = new Map<string, number>();
      for (const m of modelRes.data ?? []) {
        if (!m.enabled || m.status === "deprecated") continue;
        modelsByProvider.set(m.providerID, (modelsByProvider.get(m.providerID) ?? 0) + 1);
      }
      const prevById = new Map(entries().map((e) => [e.id, e]));

      const next: ProviderRegistryEntry[] = (provRes.data ?? []).map((p) => {
        // Only the base URL is read from settings: the engine also returns the resolved key there, never touched.
        const baseURL = (p.settings as { baseURL?: unknown } | undefined)?.baseURL;
        const modelCount = modelsByProvider.get(p.id) ?? 0;
        const key = keyInfo.get(p.id);
        const hasCred = !!key && key.source.kind !== "none";
        const prev = prevById.get(p.id);
        return {
          id: p.id,
          name: p.name || p.id,
          baseURL: typeof baseURL === "string" ? baseURL : prev?.baseURL,
          proxyURL: prev?.proxyURL,
          enabled: p.activation !== "disabled",
          hasCredential: hasCred,
          key,
          modelCount,
          health:
            prev?.health ??
            (modelCount > 0 ? "connected" : hasCred || (key && !key.takesKey) ? "unknown" : "auth-needed"),
          latencyMs: prev?.latencyMs,
          lastError: prev?.lastError,
          lastCheckedAt: prev?.lastCheckedAt,
        };
      });
      setEntries(next);
      return next;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load providers.");
      return [];
    } finally {
      setLoading(false);
    }
  };

  /** Verify live connectivity for one provider by probing engine model/provider discovery and recording latency. */
  const verifyConnectivity = async (
    machineId: string,
    directory: string,
    providerId: string,
  ): Promise<ProviderRegistryEntry | null> => {
    setEntries((prev) =>
      prev.map((e) => (e.id === providerId ? { ...e, health: "verifying", lastError: undefined } : e)),
    );
    const started = Date.now();
    try {
      const c = engine.client(machineId);
      const location = { directory };
      const [prov, models] = await Promise.all([
        c.provider.get({ providerID: providerId, location }),
        c.model.list({ location, types: ["chat"] }),
      ]);
      const count = (models.data ?? []).filter((m) => m.providerID === providerId && m.enabled).length;
      const latencyMs = Math.max(1, Date.now() - started);
      const health: ProviderHealth = prov ? (count > 0 ? "connected" : "auth-needed") : "offline";
      let updated: ProviderRegistryEntry | null = null;
      setEntries((prev) =>
        prev.map((e) => {
          if (e.id !== providerId) return e;
          updated = { ...e, modelCount: count, health, latencyMs, lastError: undefined, lastCheckedAt: Date.now() };
          return updated;
        }),
      );
      engine.sync.bump("providers");
      return updated;
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Connectivity check failed.";
      setEntries((prev) =>
        prev.map((entry) =>
          entry.id === providerId ? { ...entry, health: "offline", lastError: msg, lastCheckedAt: Date.now() } : entry,
        ),
      );
      return null;
    }
  };

  /**
   * Register or update a provider's API key (write-only: sent directly to engine credential store, never stored in
   * localStorage or echoed back), custom endpoint baseURL, or proxy URL, then reload engine and verify connectivity.
   */
  const configureProvider = async (
    machineId: string,
    directory: string,
    cfg: CustomEndpointConfig,
  ): Promise<{ ok: boolean; error?: string }> => {
    const cleanId = cfg.id
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-");
    if (!cleanId) return { ok: false, error: "Provider ID is required." };
    const urlCheck = cfg.baseURL ? validateEndpointUrl(cfg.baseURL) : { ok: true, url: undefined };
    if (!urlCheck.ok) return { ok: false, error: urlCheck.error };
    const proxyCheck = cfg.proxyURL ? validateEndpointUrl(cfg.proxyURL) : { ok: true, url: undefined };
    if (!proxyCheck.ok) return { ok: false, error: `Proxy URL invalid: ${proxyCheck.error}` };

    try {
      const key = cfg.apiKey?.trim() ?? "";
      const effectiveBase = urlCheck.url ?? proxyCheck.url;
      if (cfg.mode === "custom" || cfg.mode === "proxy" || effectiveBase) {
        if (!effectiveBase) return { ok: false, error: "Enter the endpoint's base URL." };
        if (key) {
          const probe = await discoverEndpointModels(effectiveBase, key);
          if (!probe.ok && /HTTP (401|403)\b/.test(probe.error ?? ""))
            return { ok: false, error: "The endpoint refused this key. Check it and try again." };
        }
        await keys.saveCompatibleProvider(machineId, {
          providerID: cleanId,
          name: cfg.name.trim(),
          baseURL: effectiveBase,
          models: (cfg.modelIds ?? []).map((m) => m.trim()).filter(Boolean),
          key,
        });
      } else {
        if (!key) return { ok: false, error: "Paste the provider's API key." };
        await keys.saveBuiltInKey(machineId, cleanId, key);
      }
      await refresh(machineId, directory);
      await verifyConnectivity(machineId, directory, cleanId);
      engine.sync.bump("providers");
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : "Could not save provider configuration." };
    }
  };

  const statusMap = (): Record<string, ProviderHealth> => {
    const out: Record<string, ProviderHealth> = {};
    for (const e of entries()) out[e.id] = e.health;
    return out;
  };

  return {
    keys,
    entries,
    loading,
    error,
    refresh,
    verifyConnectivity,
    configureProvider,
    statusMap,
  };
}

export type ProviderRegistry = ReturnType<typeof createProviderRegistry>;
