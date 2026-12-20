// Curated library of free, open-source MCP connectors, skills, and plugins (D42).

export interface LibraryItem {
  id: string;
  kind: "connector" | "plugin" | "skill";
  name: string;
  summary: string;
  sourceUrl: string;
  auth: "none" | "free-key";
  mcpConfig?: {
    command: string[];
    disabled?: boolean;
  };
  pluginSpec?: string;
  skillMarkdown?: string;
}

export const EXTENSION_LIBRARY: readonly LibraryItem[] = [
  // Connectors (MCP)
  {
    id: "context7",
    kind: "connector",
    name: "Context7",
    summary: "Up-to-date library and framework documentation lookup.",
    sourceUrl: "https://github.com/upstash/context7",
    auth: "none",
    mcpConfig: { command: ["npx", "-y", "@upstash/context7-mcp"] },
  },
  {
    id: "playwright",
    kind: "connector",
    name: "Playwright",
    summary: "Browser automation, screenshots, and DOM inspection.",
    sourceUrl: "https://github.com/microsoft/playwright-mcp",
    auth: "none",
    mcpConfig: { command: ["npx", "-y", "@playwright/mcp"] },
  },
  {
    id: "sequential-thinking",
    kind: "connector",
    name: "Sequential Thinking",
    summary: "Structured step-by-step reasoning tool for complex problems.",
    sourceUrl: "https://github.com/modelcontextprotocol/servers",
    auth: "none",
    mcpConfig: { command: ["npx", "-y", "@modelcontextprotocol/server-sequential-thinking"] },
  },
  {
    id: "memory",
    kind: "connector",
    name: "Knowledge Graph Memory",
    summary: "Persistent local entity and relation memory across sessions.",
    sourceUrl: "https://github.com/modelcontextprotocol/servers",
    auth: "none",
    mcpConfig: { command: ["npx", "-y", "@modelcontextprotocol/server-memory"] },
  },
  {
    id: "fetch",
    kind: "connector",
    name: "Fetch",
    summary: "Fetch web pages and convert HTML to clean Markdown.",
    sourceUrl: "https://github.com/modelcontextprotocol/servers",
    auth: "none",
    mcpConfig: { command: ["npx", "-y", "@modelcontextprotocol/server-fetch"] },
  },
  {
    id: "sqlite",
    kind: "connector",
    name: "SQLite",
    summary: "Query and inspect local SQLite databases safely.",
    sourceUrl: "https://github.com/modelcontextprotocol/servers",
    auth: "none",
    mcpConfig: { command: ["npx", "-y", "@modelcontextprotocol/server-sqlite"] },
  },
  {
    id: "github",
    kind: "connector",
    name: "GitHub",
    summary: "Issues, pull requests, repositories, and workflow runs.",
    sourceUrl: "https://github.com/modelcontextprotocol/servers",
    auth: "free-key",
    mcpConfig: { command: ["npx", "-y", "@modelcontextprotocol/server-github"] },
  },
  {
    id: "exa",
    kind: "connector",
    name: "Exa Search",
    summary: "Neural web and code search for current docs and examples.",
    sourceUrl: "https://github.com/exa-labs/exa-mcp-server",
    auth: "free-key",
    mcpConfig: { command: ["npx", "-y", "exa-mcp-server"] },
  },
  {
    id: "firecrawl",
    kind: "connector",
    name: "Firecrawl",
    summary: "Crawl and extract structured content from documentation sites.",
    sourceUrl: "https://github.com/mendableai/firecrawl-mcp-server",
    auth: "free-key",
    mcpConfig: { command: ["npx", "-y", "firecrawl-mcp"] },
  },

  // Skills
  {
    id: "code-review",
    kind: "skill",
    name: "Code Review",
    summary: "Structured diff review for bugs, edge cases, and security.",
    sourceUrl: "https://github.com/anthropics/skills",
    auth: "none",
    skillMarkdown: `---
name: code-review
description: Structured diff review for bugs, edge cases, and security
---
# Code Review
1. Read the full diff before commenting.
2. Check boundary conditions, error handling, and resource cleanup.
3. Verify tests cover both happy paths and failure modes.
4. Report findings worst-first with concrete file and line references.
`,
  },
  {
    id: "test-driven-dev",
    kind: "skill",
    name: "Test-Driven Development",
    summary: "Write failing tests first, then minimal passing implementation.",
    sourceUrl: "https://github.com/anthropics/skills",
    auth: "none",
    skillMarkdown: `---
name: test-driven-dev
description: Write failing tests first, then minimal passing implementation
---
# Test-Driven Development
1. Write a focused unit test that reproduces the requirement or bug.
2. Run the test suite and confirm it fails for the expected reason.
3. Implement the smallest clean change that makes the test pass.
4. Refactor without changing behaviour and re-run all gates.
`,
  },
  {
    id: "security-audit",
    kind: "skill",
    name: "Security Audit",
    summary: "Check auth boundaries, injection, path traversal, and secrets.",
    sourceUrl: "https://github.com/anthropics/skills",
    auth: "none",
    skillMarkdown: `---
name: security-audit
description: Check auth boundaries, injection, path traversal, and secrets
---
# Security Audit
- Validate all external inputs, paths, and URLs at system boundaries.
- Never log, echo, or commit API keys or tokens.
- Verify permission checks and tenant/project isolation on every mutation.
`,
  },
  {
    id: "api-design",
    kind: "skill",
    name: "API Design",
    summary: "Consistent REST/RPC naming, typed errors, and pagination.",
    sourceUrl: "https://github.com/anthropics/skills",
    auth: "none",
    skillMarkdown: `---
name: api-design
description: Consistent REST/RPC naming, typed errors, and pagination
---
# API Design
- Use predictable resource nouns, explicit status codes, and typed error envelopes.
- Keep breaking changes versioned and document request/response schemas.
`,
  },
  {
    id: "refactoring-guide",
    kind: "skill",
    name: "Clean Refactoring",
    summary: "Extract shared helpers and simplify nesting without behaviour drift.",
    sourceUrl: "https://github.com/anthropics/skills",
    auth: "none",
    skillMarkdown: `---
name: refactoring-guide
description: Extract shared helpers and simplify nesting without behaviour drift
---
# Clean Refactoring
- Ensure existing tests pass before refactoring.
- Extract duplicated logic into small, single-purpose helpers with early returns.
- Re-run tests after each step to guarantee identical external behaviour.
`,
  },

  // Plugins
  {
    id: "opencode-notify",
    kind: "plugin",
    name: "Desktop Notify Hook",
    summary: "Send OS notifications when long tasks finish or need approval.",
    sourceUrl: "https://github.com/sst/opencode",
    auth: "none",
    pluginSpec: "opencode-notify",
  },
  {
    id: "opencode-git-guard",
    kind: "plugin",
    name: "Git Guard",
    summary: "Warn before force pushes, hard resets, or dirty-tree checkouts.",
    sourceUrl: "https://github.com/sst/opencode",
    auth: "none",
    pluginSpec: "opencode-git-guard",
  },
];

/** What the old OpenCode plugins did, now part of RANDOM's own engine (no plugin to install). */
export const BUILT_IN_CAPABILITIES: readonly { id: string; name: string; summary: string; tools: string[] }[] = [
  {
    id: "artifacts",
    name: "Artifacts",
    summary: "Agents save pages, diagrams and documents as versions you preview, compare and apply to a file.",
    tools: ["artifact_write", "artifact_patch"],
  },
  {
    id: "design-shots",
    name: "Design screenshots",
    summary:
      "Phone, tablet and desktop screenshots with layout checks the agent looks at (needs Node.js; Chromium is fetched on first use).",
    tools: ["design_shots"],
  },
  {
    id: "symbols",
    name: "Symbol search",
    summary: "Finds where code is defined without reading whole files.",
    tools: ["symbols"],
  },
  {
    id: "peers",
    name: "Sessions talking to each other",
    summary: "Sessions in the same project folder send instructions and reports that really reach the other agent.",
    tools: ["session_peers", "session_message", "session_report"],
  },
  {
    id: "pointers",
    name: "On-screen pointers",
    summary: "The agent points at or boxes something on your screen (a code to type, a button to press).",
    tools: ["highlight_region", "point_to_coordinate"],
  },
  {
    id: "memory",
    name: "Memory",
    summary: "Facts kept between sessions, one per entry, for the project and everywhere.",
    tools: ["memory"],
  },
  {
    id: "questions",
    name: "Questions with choices",
    summary: "The agent asks you a decision with options, the recommended one first.",
    tools: ["ask_user"],
  },
  {
    id: "web",
    name: "Web pages",
    summary: "Reads web pages and APIs through the network gateway (only allowed sites).",
    tools: ["web_fetch"],
  },
  {
    id: "notify",
    name: "Notifications",
    summary: "A notification when a session finishes or needs you (Settings → Notifications).",
    tools: [],
  },
  {
    id: "git-guard",
    name: "Git guard",
    summary: "Push, hard reset, clean and force operations ask first (agent permission rules).",
    tools: [],
  },
];

const RUNTIME_PLUGIN_IDS = new Set(["eg-harness", "design-shots", "opencode-eg"]);

/** True when a plugin is a built-in/bundled/runtime plugin that should stay hidden from user plugin lists. */
export function isRuntimePlugin(plugin: unknown): boolean {
  const rec = (plugin && typeof plugin === "object" ? plugin : {}) as {
    id?: string;
    source?: { path?: string; type?: string } | string;
  };
  const id = (rec.id ?? "").toLowerCase();
  const srcType = typeof rec.source === "string" ? rec.source.toLowerCase() : (rec.source?.type ?? "").toLowerCase();
  const srcPath = typeof rec.source === "object" && rec.source?.path ? rec.source.path.toLowerCase() : "";
  if (srcType === "bundled" || srcType === "builtin" || srcType === "runtime") return true;
  // The engine's own parts ("opencode.tool.input.repair", "opencode.config.mcp", …) load with it at run time.
  if (
    RUNTIME_PLUGIN_IDS.has(id) ||
    id.startsWith("builtin:") ||
    id.startsWith("internal:") ||
    id.startsWith("opencode.")
  )
    return true;
  for (const rId of RUNTIME_PLUGIN_IDS) {
    if (srcPath.includes(`/${rId}`) || srcPath.includes(`\\${rId}`)) return true;
  }
  return false;
}

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** Return a copy of `configData` with `mcp.servers[id]` set (pure). */
export function withMcpServer(
  configData: Record<string, unknown>,
  id: string,
  serverConfig: Record<string, unknown>,
): Record<string, unknown> {
  const mcp = { ...rec(configData.mcp) };
  const servers = { ...rec(mcp.servers), [id]: serverConfig };
  return { ...configData, mcp: { ...mcp, servers } };
}

/** Return a copy of `configData` with `mcp.servers[id]` removed (pure). */
export function withoutMcpServer(configData: Record<string, unknown>, id: string): Record<string, unknown> {
  const mcp = { ...rec(configData.mcp) };
  const servers = { ...rec(mcp.servers) };
  delete servers[id];
  return { ...configData, mcp: { ...mcp, servers } };
}
