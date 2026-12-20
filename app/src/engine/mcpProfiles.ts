// Task-Driven On-Demand MCP Connector Profiles:
// Keeps cold-start overhead near zero (avoiding 18 simultaneous MCP handshakes & ~3,500+ unused tool-schema tokens)
// while allowing 1-click or prompt-inferred activation of Docs, Browser UI, or Cloud Ops connectors.

import type { Engine } from "./store";

export type McpProfileId = "lean" | "docs" | "browser-ui" | "cloud-ops";

export interface McpProfileSpec {
  id: McpProfileId;
  label: string;
  description: string;
  servers: readonly string[];
}

export const MCP_PROFILES: readonly McpProfileSpec[] = [
  {
    id: "lean",
    label: "Lean",
    description: "Zero extra MCP connectors — fastest startup & lowest token footprint",
    servers: [],
  },
  {
    id: "docs",
    label: "Docs",
    description: "Up-to-date library docs & web search (context7, exa)",
    servers: ["context7", "exa"],
  },
  {
    id: "browser-ui",
    label: "Browser UI",
    description: "Headless browser automation & DevTools telemetry (playwright, chrome-devtools)",
    servers: ["context7", "playwright", "chrome-devtools"],
  },
  {
    id: "cloud-ops",
    label: "Cloud",
    description: "GitHub, Supabase, Vercel, Cloudflare & Sentry connectors",
    servers: ["github", "supabase", "vercel", "cloudflare", "sentry"],
  },
];

const ALL_MANAGED_SERVERS = [...new Set(MCP_PROFILES.flatMap((p) => p.servers))];

/** Infer the leanest connector profile needed for a prompt without loading unnecessary tool schemas. */
export function inferMcpProfile(prompt: string): McpProfileId {
  const low = prompt.toLowerCase();
  if (/\b(playwright|devtools|browser|screenshot|dom|viewport|css|ui|layout|figma|canva)\b/.test(low)) {
    return "browser-ui";
  }
  if (/\b(github|pull request|issue|supabase|vercel|cloudflare|sentry|stripe|deploy)\b/.test(low)) {
    return "cloud-ops";
  }
  if (/\b(docs|documentation|api reference|search web|latest version|library)\b/.test(low)) {
    return "docs";
  }
  return "lean";
}

/** Connect only the MCP servers required by `profileId` and disconnect idle managed connectors outside that profile. */
export async function applyMcpProfile(
  engine: Engine,
  machineId: string,
  directory: string,
  profileId: McpProfileId,
): Promise<{ connected: string[]; disconnected: string[] }> {
  const spec = MCP_PROFILES.find((p) => p.id === profileId) ?? MCP_PROFILES[0];
  const want = new Set(spec.servers);
  const c = engine.client(machineId);
  const location = { directory };
  const connected: string[] = [];
  const disconnected: string[] = [];

  for (const name of ALL_MANAGED_SERVERS) {
    if (want.has(name)) {
      await c.experimental.mcp.connect({ server: name, location }).catch(() => undefined);
      connected.push(name);
    } else {
      await c.experimental.mcp.disconnect({ server: name, location }).catch(() => undefined);
      disconnected.push(name);
    }
  }
  engine.sync.bump("extensions");
  return { connected, disconnected };
}
