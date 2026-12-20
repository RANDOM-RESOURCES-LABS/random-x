// Usage: what the models did today and this week (the engine's own stats, every connected machine), OpenCode's
// plan meters when signed in, and your proxy's calls today per provider with the "left" figures the
// providers themselves report. No limits are typed in here: a number shows only when a source reports it.

import { createEffect, createSignal, on, onCleanup, type Accessor } from "solid-js";
import { proxyUsage, type ProxyCall } from "./platform";
import { onlineMachines } from "./selectors";
import type { Engine } from "./store";

const DAY = 24 * 3600 * 1000;
const REFRESH_MS = 60_000;

export interface TokenCounts {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}
export interface UsageTotals {
  sessions: number;
  steps: number;
  tokens: TokenCounts;
  /** Cost reported by the engine, in millionths of a US dollar (summed as whole numbers). */
  costMicros: number;
}
export interface ModelUse {
  key: string;
  providerID: string;
  model: string;
  steps: number;
  tokens: number;
  costMicros: number;
}
export interface ProviderUse {
  id: string;
  label: string;
  requests: number;
  failed: number;
  input: number;
  output: number;
  requestsLeft: number | null;
  tokensLeft: number | null;
  last: number;
}
export interface PlanMeter {
  machineId: string;
  label: string;
  percent: number;
  limited: boolean;
  resetsAt: number;
}

export const emptyTotals = (): UsageTotals => ({
  sessions: 0,
  steps: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
  costMicros: 0,
});

export function startOfDay(now = Date.now()): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

const micros = (usd: unknown) =>
  typeof usd === "number" && Number.isFinite(usd) && usd > 0 ? Math.round(usd * 1e6) : 0;
const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

type StatsLike = {
  sessions?: number;
  steps?: number;
  tokens?: { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } };
  cost?: number;
  models?: { model: { id: string; providerID: string }; steps?: number; tokens?: StatsLike["tokens"]; cost?: number }[];
};

/** Adds one machine's engine stats to a running total. */
export function addStats(total: UsageTotals, s: StatsLike | null | undefined): UsageTotals {
  if (!s) return total;
  return {
    sessions: total.sessions + count(s.sessions),
    steps: total.steps + count(s.steps),
    tokens: {
      input: total.tokens.input + count(s.tokens?.input),
      output: total.tokens.output + count(s.tokens?.output),
      reasoning: total.tokens.reasoning + count(s.tokens?.reasoning),
      cacheRead: total.tokens.cacheRead + count(s.tokens?.cache?.read),
      cacheWrite: total.tokens.cacheWrite + count(s.tokens?.cache?.write),
    },
    costMicros: total.costMicros + micros(s.cost),
  };
}

export const tokenSum = (t: TokenCounts) => t.input + t.output + t.reasoning;

/** Per provider/model across machines, most steps first. */
export function modelUse(stats: (StatsLike | null | undefined)[]): ModelUse[] {
  const by = new Map<string, ModelUse>();
  for (const s of stats)
    for (const m of s?.models ?? []) {
      const key = `${m.model.providerID}/${m.model.id}`;
      const prev = by.get(key) ?? {
        key,
        providerID: m.model.providerID,
        model: m.model.id,
        steps: 0,
        tokens: 0,
        costMicros: 0,
      };
      by.set(key, {
        ...prev,
        steps: prev.steps + count(m.steps),
        tokens: prev.tokens + count(m.tokens?.input) + count(m.tokens?.output) + count(m.tokens?.reasoning),
        costMicros: prev.costMicros + micros(m.cost),
      });
    }
  return [...by.values()].sort((a, b) => b.steps - a.steps || b.tokens - a.tokens);
}

const PROVIDER_LABELS: Record<string, string> = {
  nvidia: "NVIDIA",
  nvidia_nim: "NVIDIA",
  groq: "Groq",
  cerebras: "Cerebras",
  gemini: "Gemini",
  google: "Gemini",
  vertex_ai: "Gemini",
  cohere: "Cohere",
  openai: "OpenAI",
  mistral: "Mistral",
  deepseek: "DeepSeek",
  openrouter: "OpenRouter",
  anthropic: "Anthropic",
  cloudflare: "Cloudflare",
};

/** Which provider served a call: the log's own field, else the model's prefix ("nvidia/x" -> nvidia). */
export function providerOf(c: Pick<ProxyCall, "provider" | "model" | "alias">): string {
  const raw = (c.provider || (c.model.includes("/") ? c.model.split("/")[0] : "") || c.alias || "other").toLowerCase();
  return raw === "nvidia_nim" ? "nvidia" : raw === "google" || raw === "vertex_ai" ? "gemini" : raw;
}

export function providerLabel(id: string): string {
  return PROVIDER_LABELS[id] ?? id.charAt(0).toUpperCase() + id.slice(1);
}

/** Proxy calls grouped by provider; "left" figures are the newest the provider reported. Most used first. */
export function summarizeProxy(calls: ProxyCall[]): ProviderUse[] {
  const by = new Map<string, ProviderUse>();
  for (const c of [...calls].sort((a, b) => a.at - b.at)) {
    const id = providerOf(c);
    const p = by.get(id) ?? {
      id,
      label: providerLabel(id),
      requests: 0,
      failed: 0,
      input: 0,
      output: 0,
      requestsLeft: null,
      tokensLeft: null,
      last: 0,
    };
    p.requests++;
    if (!c.ok) p.failed++;
    p.input += count(c.input);
    p.output += count(c.output);
    if (c.requestsLeft !== null) p.requestsLeft = c.requestsLeft;
    if (c.tokensLeft !== null) p.tokensLeft = c.tokensLeft;
    p.last = c.at;
    by.set(id, p);
  }
  return [...by.values()].sort((a, b) => b.requests - a.requests);
}

/** "$0.42", "under $0.01", or "" for nothing spent. */
export function formatCost(costMicros: number): string {
  if (costMicros <= 0) return "";
  if (costMicros < 10_000) return "under $0.01";
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(costMicros / 1e6);
}

type LimitsLike = {
  go?: Record<string, { percent: number; limited: boolean; resetsAt: number }>;
  budgets?: { id: string; limit: number; spent: number; resetsAt: number }[];
} | null;

/** OpenCode's own plan meters (only when signed in to OpenCode's service). */
export function planMeters(machineId: string, data: LimitsLike): PlanMeter[] {
  if (!data) return [];
  const out: PlanMeter[] = [];
  const names: Record<string, string> = {
    rolling: "OpenCode plan, now",
    weekly: "OpenCode plan, this week",
    monthly: "OpenCode plan, this month",
  };
  for (const [k, m] of Object.entries(data.go ?? {}))
    if (m && typeof m.percent === "number")
      out.push({
        machineId,
        label: names[k] ?? `OpenCode plan, ${k}`,
        percent: m.percent,
        limited: !!m.limited,
        resetsAt: m.resetsAt,
      });
  for (const b of data.budgets ?? [])
    if (b.limit > 0)
      out.push({
        machineId,
        label: "OpenCode budget",
        percent: Math.min(100, (b.spent / b.limit) * 100),
        limited: b.spent >= b.limit,
        resetsAt: b.resetsAt,
      });
  return out;
}

/** Loads usage for Home: now, then every minute while shown. */
export function createUsage(engine: Engine, proxyLogDir?: Accessor<string>) {
  const [today, setToday] = createSignal<UsageTotals>(emptyTotals());
  const [week, setWeek] = createSignal<ModelUse[]>([]);
  const [proxy, setProxy] = createSignal<ProviderUse[] | null>(null);
  const [meters, setMeters] = createSignal<PlanMeter[]>([]);
  const [loaded, setLoaded] = createSignal(false);
  let busy = false;
  let again = false;

  const refresh = async (): Promise<void> => {
    if (busy) {
      again = true;
      return;
    }
    busy = true;
    try {
      const from = startOfDay();
      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const conns = onlineMachines(engine);
      const per = await Promise.all(
        conns.map(async (c) => {
          const cl = c.client();
          if (!cl) return null;
          const [d, w, l] = await Promise.all([
            cl.experimental.session.stats({ from, timezone, tools: "none" }).catch(() => null),
            cl.experimental.session.stats({ from: from - 6 * DAY, timezone, tools: "none" }).catch(() => null),
            cl.experimental.usage.limits({}).catch(() => null),
          ]);
          return { id: c.machine.id, d, w, l };
        }),
      );
      setToday(per.reduce((t, p) => addStats(t, p?.d as StatsLike), emptyTotals()));
      setWeek(modelUse(per.map((p) => p?.w as StatsLike)));
      setMeters(per.flatMap((p) => (p ? planMeters(p.id, (p.l as { data?: LimitsLike } | null)?.data ?? null) : [])));
      const dir = proxyLogDir?.().trim() ?? "";
      const calls = dir ? await proxyUsage(from, dir).catch(() => null) : null;
      setProxy(calls ? summarizeProxy(calls) : null);
    } finally {
      busy = false;
      setLoaded(onlineMachines(engine).length > 0);
      if (again) {
        again = false;
        void refresh();
      }
    }
  };

  // Load again whenever a machine connects or drops, or when the proxy log folder changes.
  createEffect(
    on(
      () =>
        `${onlineMachines(engine)
          .map((c) => c.machine.id)
          .join(",")}\n${proxyLogDir?.() ?? ""}`,
      () => void refresh(),
    ),
  );
  const timer = setInterval(() => void refresh(), REFRESH_MS);
  onCleanup(() => clearInterval(timer));
  return { today, week, proxy, meters, loaded, refresh };
}
