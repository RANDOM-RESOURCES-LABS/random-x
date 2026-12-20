// Model routing, as in Antigravity: an Orchestrator model plans, decides and reviews; an Executor model carries the
// work out (and is the default for new sessions); screen work and quick housekeeping get their own models. Each
// route is a group of the engine's agents, and choosing a model writes it where the engine reads it:
//  - the default model: "model" in the engine's config file;
//  - agents defined in the config file (or built in): "agents.<id>.model" there;
//  - agents defined as Markdown files (<config dir>/agents/*.md): the "model:" line of their front matter, which
//    the engine prefers over the config file (checked against the engine, 2026-12-13).
// "Same as Executor" removes an agent's own model so it follows the default.

import type { AgentRouteRole } from "../settings/settings";
import type { ConfigDoc, KeyStore } from "./keys";
import { splitPath } from "./keys";
import type { Engine } from "./store";

export interface Route {
  id: "orchestrator" | "executor" | "visual" | "quick";
  label: string;
  detail: string;
  /** Agent ids in this route (those the engine does not have are skipped). */
  agents: string[];
  /** Also sets the engine's default model (the Executor). */
  setsDefault?: boolean;
  /** Only models that read images make sense here. */
  vision?: boolean;
}

export const ROUTES: readonly Route[] = [
  {
    id: "orchestrator",
    label: "Orchestrator",
    detail: "Plans the work, makes design decisions and reviews the result. Pick your strongest model.",
    agents: ["plan"],
  },
  {
    id: "executor",
    label: "Executor",
    detail:
      "Carries out the plan: searches, edits, runs commands and tests. New sessions use it unless you pick another.",
    agents: ["build", "general", "explore"],
    setsDefault: true,
  },
  {
    id: "visual",
    label: "Screens and images",
    detail: "Designs and checks screens. Needs a model that reads images.",
    agents: [],
    vision: true,
  },
  {
    id: "quick",
    label: "Quick tasks",
    detail: "Names sessions, writes summaries and compacts long conversations. A small, fast model is enough.",
    agents: ["title", "summary", "compaction"],
  },
];

// One-time seed for existing setups so custom agent names keep their route without hardcoding them in ROUTES.
export const LEGACY_ROUTES: Readonly<Record<string, AgentRouteRole>> = {
  auto: "executor",
  reviewer: "orchestrator",
  designer: "visual",
  "design-critic": "visual",
  "Planner & Architect": "orchestrator",
  "Reviewer & Security": "orchestrator",
  "Builder (Multi-file)": "executor",
};

/** Seed agentRoutes once when empty and the engine has matching legacy agents. */
export function seedLegacyRoutes(
  agentIds: string[],
  current: Record<string, AgentRouteRole>,
): Record<string, AgentRouteRole> | null {
  if (Object.keys(current).length > 0) return null;
  const seeded: Record<string, AgentRouteRole> = {};
  for (const id of agentIds) {
    const role = LEGACY_ROUTES[id];
    if (role) seeded[id] = role;
  }
  return Object.keys(seeded).length > 0 ? seeded : null;
}

/** Effective route role for an agent, combining settings overrides with built-in defaults. */
export function agentRoleFor(agentId: string, agentRoutes: Record<string, AgentRouteRole>): AgentRouteRole {
  if (Object.prototype.hasOwnProperty.call(agentRoutes, agentId)) return agentRoutes[agentId];
  return ROUTES.find((r) => r.agents.includes(agentId))?.id ?? "none";
}

/** Merge built-in route defaults with per-agent roles from settings. */
export function resolveRoutes(agentRoutes: Record<string, AgentRouteRole>): Route[] {
  return ROUTES.map((route) => {
    const kept = route.agents.filter((id) => agentRoutes[id] === undefined || agentRoutes[id] === route.id);
    const added = Object.entries(agentRoutes)
      .filter(([id, role]) => role === route.id && !kept.includes(id))
      .map(([id]) => id);
    return { ...route, agents: [...kept, ...added] };
  });
}

export interface AgentRoute {
  id: string;
  name: string;
  /** "providerID/modelID" the agent sets for itself; "" = follows the default model. */
  own: string;
  /** The Markdown file that defines it, when it is one. */
  file?: string;
  hidden: boolean;
}

export interface RoutingState {
  /** The engine's default model ("" when the config sets none). */
  defaultModel: string;
  agents: AgentRoute[];
  config: ConfigDoc | null;
}

/** A route's model as shown: one value, "" (follows the default), or null when its agents differ. */
export function routeValue(route: Route, state: RoutingState): string | null {
  if (route.setsDefault) return state.defaultModel;
  const members = state.agents.filter((a) => route.agents.includes(a.id));
  if (members.length === 0) return "";
  const values = new Set(members.map((a) => a.own));
  return values.size === 1 ? [...values][0] : null;
}

/** Agents no route covers, for the per-agent list. */
export function otherAgents(state: RoutingState, agentRoutes: Record<string, AgentRouteRole> = {}): AgentRoute[] {
  const covered = new Set(resolveRoutes(agentRoutes).flatMap((r) => r.agents));
  return state.agents.filter((a) => !covered.has(a.id));
}

// ---------- front matter ----------

const FRONT = /^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/;

/** A plain `key: value` from a Markdown file's front matter (quotes removed); "" when absent. */
export function frontmatterField(text: string, key: string): string {
  const m = FRONT.exec(text);
  if (!m) return "";
  const line = new RegExp(`^${key}:\\s*(.*)$`, "m").exec(m[1]);
  if (!line) return "";
  return line[1].trim().replace(/^(["'])(.*)\1$/, "$2");
}

const yamlValue = (v: string) => (/^[A-Za-z0-9._/@+-]+$/.test(v) ? v : JSON.stringify(v));

/** The file with its front matter's model set to `model`, or the line removed when `model` is "". */
export function setFrontmatterModel(text: string, model: string): string {
  const m = FRONT.exec(text);
  if (!m) return model ? `---\nmodel: ${yamlValue(model)}\n---\n${text}` : text;
  const lines = m[1].split(/\r?\n/);
  const at = lines.findIndex((l) => /^model:/.test(l));
  if (model) {
    if (at >= 0) lines[at] = `model: ${yamlValue(model)}`;
    else lines.push(`model: ${yamlValue(model)}`);
  } else if (at >= 0) lines.splice(at, 1);
  return `---\n${lines.join("\n")}\n---${m[2]}${text.slice(m[0].length)}`;
}

// ---------- config ----------

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** Config with these agents' own models set ("" removes it) and, when given, the default model (pure). */
export function withAgentModels(
  data: Record<string, unknown>,
  models: Record<string, string>,
  defaultModel?: string,
): Record<string, unknown> {
  const agents = { ...rec(data.agents) };
  for (const [id, model] of Object.entries(models)) {
    const entry = { ...rec(agents[id]) };
    if (model) entry.model = model;
    else delete entry.model;
    if (Object.keys(entry).length > 0) agents[id] = entry;
    else delete agents[id];
  }
  const next: Record<string, unknown> = { ...data, agents };
  if (defaultModel !== undefined) {
    if (defaultModel) next.model = defaultModel;
    else delete next.model;
  }
  return next;
}

export function createRouting(engine: Engine, keys: KeyStore) {
  const client = (id: string) => engine.client(id);

  const readText = async (id: string, path: string) => {
    const { dir, name } = splitPath(path);
    return new TextDecoder().decode(await client(id).file.read({ location: { directory: dir }, path: name }));
  };
  const writeText = async (id: string, path: string, text: string) => {
    const { dir, name } = splitPath(path);
    await client(id).experimental.file.write({
      location: { directory: dir },
      path: name,
      payload: new TextEncoder().encode(text),
    });
  };

  /** Agent id -> its Markdown file in <config dir>/agents (name from front matter, else the file name). */
  const agentFiles = async (id: string, configPath: string): Promise<Map<string, string>> => {
    const dir = `${splitPath(configPath).dir}/agents`;
    const out = new Map<string, string>();
    const list = await client(id)
      .file.list({ location: { directory: dir } })
      .catch(() => null);
    for (const e of list?.data ?? []) {
      const name = e.path.replace(/^.*[\\/]/, "");
      if (e.type === "directory" || !name.endsWith(".md")) continue;
      const path = `${dir}/${name}`;
      const text = await readText(id, path).catch(() => "");
      out.set(frontmatterField(text, "name") || name.slice(0, -3), path);
    }
    return out;
  };

  const load = async (id: string): Promise<RoutingState> => {
    const home = await engine.homeDir(id);
    const [config, agentRes] = await Promise.all([
      keys.loadConfig(id).catch(() => null),
      client(id).agent.list({ location: { directory: home } }),
    ]);
    const files = config ? await agentFiles(id, config.path) : new Map<string, string>();
    const agents = agentRes.data.map((a) => ({
      id: a.id,
      name: a.name || a.id,
      own: a.model ? `${a.model.providerID}/${a.model.id}` : "",
      file: files.get(a.id),
      hidden: a.hidden,
    }));
    const raw = rec(config?.data).model;
    return { defaultModel: typeof raw === "string" ? raw : "", agents, config };
  };

  /** Wait until the engine lists these agents with these models after a reload. */
  const settle = async (id: string, want: Record<string, string>, defaultModel: string) => {
    const home = await engine.homeDir(id);
    const until = Date.now() + 20_000;
    while (Date.now() < until) {
      const res = await client(id)
        .agent.list({ location: { directory: home } })
        .catch(() => ({ data: [] }));
      const byId = new Map(res.data.map((a) => [a.id, a]));
      const ok = Object.entries(want).every(([agent, model]) => {
        const a = byId.get(agent);
        if (!a) return false;
        const got = a.model ? `${a.model.providerID}/${a.model.id}` : "";
        return got === (model || defaultModel) || (!model && !a.model);
      });
      if (ok) return;
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error("The engine is still reloading. The new models show in a moment.");
  };

  /**
   * Point agents at a model ("" = follow the default). For the Executor the default model changes too, and agents
   * that follow the default keep doing so.
   */
  const assign = async (id: string, agentIds: string[], model: string, opts: { setsDefault?: boolean } = {}) => {
    const state = await load(id);
    const doc = state.config;
    if (!doc?.data) throw new Error(doc?.error ?? "The engine's config file could not be read.");
    const jsonModels: Record<string, string> = {};
    const want: Record<string, string> = {};
    for (const agentId of agentIds) {
      const a = state.agents.find((x) => x.id === agentId);
      if (!a) continue;
      // Following the default already means following the Executor.
      if (opts.setsDefault && !a.own) continue;
      want[agentId] = model;
      if (a.file) {
        const text = await readText(id, a.file);
        const next = setFrontmatterModel(text, model);
        if (next !== text) await writeText(id, a.file, next);
      } else jsonModels[agentId] = model;
    }
    const nextConfig = withAgentModels(doc.data, jsonModels, opts.setsDefault ? model : undefined);
    if (JSON.stringify(nextConfig) !== JSON.stringify(doc.data)) await keys.saveConfig(id, doc, nextConfig);
    else await engine.reloadSettings(id);
    await settle(id, want, opts.setsDefault ? model : state.defaultModel);
  };

  const setRoute = (id: string, route: Route, model: string) =>
    assign(id, route.agents, model, { setsDefault: route.setsDefault });

  return { load, setRoute, assign };
}
