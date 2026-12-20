// The official MCP Registry (registry.modelcontextprotocol.io): thousands of connectors, searched live from Plugins →
// Connectors → Add more. An entry becomes an `mcp.servers` config: an online one by its URL, an npm / PyPI / Docker
// package by the command that runs it. Entries that need keys say so; those are added turned off until set up.

import { engineFetch } from "./platform";

export const MCP_REGISTRY_URL = "https://registry.modelcontextprotocol.io/v0/servers";

export interface RegistryEnvVar {
  name: string;
  description?: string;
  isRequired?: boolean;
  isSecret?: boolean;
}

export interface RegistryEntry {
  /** Reverse-DNS registry name, e.g. "io.github.owner/server". */
  name: string;
  /** Short id for the config (last path part, lower-case, safe characters). */
  id: string;
  title: string;
  description: string;
  version: string;
  website?: string;
  kind: "remote" | "npm" | "pypi" | "docker";
  /** What goes into `mcp.servers.<id>`. */
  config: Record<string, unknown>;
  /** Keys or settings the person must fill in before it works. */
  needs: RegistryEnvVar[];
}

interface RawPackage {
  registryType?: string;
  identifier?: string;
  version?: string;
  runtimeHint?: string;
  transport?: { type?: string };
  environmentVariables?: RegistryEnvVar[];
}
interface RawServer {
  server?: {
    name?: string;
    title?: string;
    description?: string;
    version?: string;
    websiteUrl?: string;
    remotes?: Array<{ type?: string; url?: string; headers?: Array<{ name: string; isRequired?: boolean }> }>;
    packages?: RawPackage[];
  };
  _meta?: Record<string, { status?: string; isLatest?: boolean } | undefined>;
}

const GENERIC = new Set(["mcp", "server", "mcp-server", "mcpserver", "api", "remote"]);

/** A short config id: the server's own name, or its publisher's when the name is generic ("com.stripe/mcp" → stripe). */
export function registryId(name: string): string {
  const [ns = "", last = name] = name.includes("/") ? name.split("/") : ["", name];
  const clean = (v: string) =>
    v
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48);
  const own = clean(last);
  if (own && !GENERIC.has(own)) return own;
  const publisher = clean(
    ns
      .split(".")
      .filter((p) => !["com", "io", "ai", "dev", "org", "net", "app", "github"].includes(p))
      .pop() ?? "",
  );
  return publisher || own || "connector";
}

/** Turn one registry entry into a config we can run, or null when it has no transport we support. */
export function toEntry(raw: RawServer): RegistryEntry | null {
  const s = raw.server;
  if (!s?.name) return null;
  const meta = raw._meta?.["io.modelcontextprotocol.registry/official"];
  if (meta && (meta.status === "deleted" || meta.isLatest === false)) return null;
  const base = {
    name: s.name,
    id: registryId(s.name),
    title: s.title || registryId(s.name),
    description: (s.description ?? "").trim(),
    version: s.version ?? "",
    website: s.websiteUrl,
  };
  const remote = (s.remotes ?? []).find((r) => r.url && (r.type === "streamable-http" || r.type === "sse"));
  if (remote?.url) {
    const needs = (remote.headers ?? [])
      .filter((h) => h.isRequired)
      .map((h) => ({ name: h.name, isRequired: true, isSecret: true }));
    return {
      ...base,
      kind: "remote",
      config: { type: "remote", url: remote.url, ...(needs.length ? { disabled: true } : {}) },
      needs,
    };
  }
  for (const p of s.packages ?? []) {
    if (!p.identifier || (p.transport?.type && p.transport.type !== "stdio")) continue;
    const needs = (p.environmentVariables ?? []).filter((e) => e.isRequired);
    const disabled = needs.length ? { disabled: true } : {};
    const env = Object.fromEntries(needs.map((e) => [e.name, `{env:${e.name}}`]));
    const withEnv = needs.length ? { environment: env } : {};
    const pinned = (sep: string) => (p.version ? `${p.identifier}${sep}${p.version}` : p.identifier!);
    if (p.registryType === "npm")
      return {
        ...base,
        kind: "npm",
        config: { type: "local", command: ["npx", "-y", pinned("@")], ...withEnv, ...disabled },
        needs,
      };
    if (p.registryType === "pypi")
      return {
        ...base,
        kind: "pypi",
        config: { type: "local", command: ["uvx", pinned("==")], ...withEnv, ...disabled },
        needs,
      };
    if (p.registryType === "oci" || p.registryType === "docker")
      return {
        ...base,
        kind: "docker",
        config: {
          type: "local",
          command: ["docker", "run", "-i", "--rm", ...needs.flatMap((e) => ["-e", e.name]), pinned(":")],
          ...withEnv,
          ...disabled,
        },
        needs,
      };
  }
  return null;
}

/** Search the registry; newest versions only, one entry per id. */
export async function searchRegistry(
  query: string,
  opts: { limit?: number; signal?: AbortSignal; fetch?: typeof globalThis.fetch } = {},
): Promise<RegistryEntry[]> {
  const q = query.trim();
  if (q.length < 2) return [];
  const url = `${MCP_REGISTRY_URL}?limit=${opts.limit ?? 30}&search=${encodeURIComponent(q)}`;
  const res = await (opts.fetch ?? engineFetch())(url, {
    signal: opts.signal,
    headers: { Accept: "application/json" },
  });
  if (!res.ok) throw new Error(`The MCP Registry answered ${res.status}.`);
  const data = (await res.json()) as { servers?: RawServer[] };
  const seen = new Set<string>();
  const out: RegistryEntry[] = [];
  for (const raw of data.servers ?? []) {
    const e = toEntry(raw);
    if (!e || seen.has(e.id)) continue;
    seen.add(e.id);
    out.push(e);
  }
  return out;
}
