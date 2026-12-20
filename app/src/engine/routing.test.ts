import { describe, expect, it } from "vitest";
import { cleanModelName, contextLabel, filterRows, mergeModels, thinkingLabel } from "./modelNames";
import {
  agentRoleFor,
  frontmatterField,
  otherAgents,
  resolveRoutes,
  ROUTES,
  routeValue,
  seedLegacyRoutes,
  setFrontmatterModel,
  withAgentModels,
  type RoutingState,
} from "./routing";

const facts = (providerID: string, id: string, name: string) => ({
  value: `${providerID}/${id}`,
  providerID,
  id,
  name,
  context: 0,
  vision: false,
  variants: [],
});

describe("model names", () => {
  it("drops bracket notes and makes bare ids readable", () => {
    expect(cleanModelName("DeepSeek Flash (paid, cheaper)", "deepseek-flash")).toBe("DeepSeek Flash");
    expect(cleanModelName("Cheap first (Cerebras, then Groq) [beta]", "cheap-first")).toBe("Cheap first");
    expect(cleanModelName("nvidia-minimax", "nvidia-minimax")).toBe("Nvidia Minimax");
    expect(cleanModelName("deepseek-v4-pro", "deepseek-v4-pro")).toBe("Deepseek v4 Pro");
    expect(cleanModelName("", "ergo")).toBe("Ergo");
    expect(cleanModelName("(odd)", "x")).toBe("(odd)");
  });

  it("writes context sizes short", () => {
    expect(contextLabel(400000)).toBe("400K");
    expect(contextLabel(131072)).toBe("128K");
    expect(contextLabel(868928)).toBe("869K");
    expect(contextLabel(1048576)).toBe("1M");
    expect(contextLabel(0)).toBe("");
  });

  it("maps thinking/effort variants to human labels", () => {
    expect(thinkingLabel("minimal")).toBe("Minimal");
    expect(thinkingLabel("low")).toBe("Low");
    expect(thinkingLabel("medium")).toBe("Medium");
    expect(thinkingLabel("high")).toBe("High");
    expect(thinkingLabel("xhigh")).toBe("Extra");
    expect(thinkingLabel("max")).toBe("Max");
    expect(thinkingLabel("reversed")).toBe("Reversed");
  });

  it("merges one model offered by two providers, provider order first", () => {
    const rows = mergeModels(
      [facts("gateway", "groq-fast", "groq-fast"), facts("local", "groq-fast", "groq-fast"), facts("x", "a", "Alpha")],
      ["local", "gateway"],
    );
    expect(rows.map((r) => r.label)).toEqual(["Alpha", "Groq Fast"]);
    expect(rows[1].options.map((o) => o.providerID)).toEqual(["local", "gateway"]);
    expect(filterRows(rows, "local", (p) => p).map((r) => r.label)).toEqual(["Groq Fast"]);
    expect(filterRows(rows, "  ", (p) => p)).toHaveLength(2);
  });
});

describe("model routing", () => {
  const state: RoutingState = {
    defaultModel: "gateway/coder",
    config: null,
    agents: [
      { id: "plan", name: "Plan", own: "", hidden: false },
      { id: "reviewer", name: "reviewer", own: "gateway/coder", file: "/c/agents/reviewer.md", hidden: false },
      { id: "designer", name: "designer", own: "gateway/vl", hidden: false },
      { id: "design-critic", name: "design-critic", own: "gateway/vl", hidden: false },
      { id: "github", name: "github", own: "", hidden: false },
    ],
  };
  const route = (id: string, agentRoutes: Parameters<typeof resolveRoutes>[0] = {}) =>
    resolveRoutes(agentRoutes).find((r) => r.id === id)!;

  it("shows one model per route, or none when its agents differ", () => {
    const customRoutes = { reviewer: "orchestrator", designer: "visual", "design-critic": "visual" } as const;
    expect(routeValue(route("executor", customRoutes), state)).toBe("gateway/coder");
    expect(routeValue(route("visual", customRoutes), state)).toBe("gateway/vl");
    expect(routeValue(route("orchestrator", customRoutes), state)).toBeNull();
    expect(routeValue(route("quick", customRoutes), state)).toBe("");
    expect(otherAgents(state, customRoutes).map((a) => a.id)).toEqual(["github"]);
  });

  it("keeps ROUTES to built-in engine agents and merges custom routes from settings", () => {
    expect(ROUTES.find((r) => r.id === "orchestrator")?.agents).toEqual(["plan"]);
    expect(ROUTES.find((r) => r.id === "executor")?.agents).toEqual(["build", "general", "explore"]);
    expect(ROUTES.find((r) => r.id === "visual")?.agents).toEqual([]);
    expect(ROUTES.find((r) => r.id === "quick")?.agents).toEqual(["title", "summary", "compaction"]);

    const merged = resolveRoutes({ plan: "none", github: "quick" });
    expect(merged.find((r) => r.id === "orchestrator")?.agents).toEqual([]);
    expect(merged.find((r) => r.id === "quick")?.agents).toEqual(["title", "summary", "compaction", "github"]);
    expect(agentRoleFor("plan", { plan: "none" })).toBe("none");
    expect(agentRoleFor("build", {})).toBe("executor");
    expect(agentRoleFor("github", {})).toBe("none");
  });

  it("seeds legacy routes once when agentRoutes is empty", () => {
    expect(seedLegacyRoutes(["auto", "designer", "github"], {})).toEqual({
      auto: "executor",
      designer: "visual",
    });
    expect(seedLegacyRoutes(["auto", "designer"], { auto: "orchestrator" })).toBeNull();
    expect(seedLegacyRoutes(["plan", "build"], {})).toBeNull();
  });

  it("sets or removes the model line in an agent file's front matter", () => {
    const md = '---\nname: "Builder"\nmode: subagent\nmodel: a/b\n---\n\nBody';
    expect(frontmatterField(md, "name")).toBe("Builder");
    expect(setFrontmatterModel(md, "c/d")).toBe('---\nname: "Builder"\nmode: subagent\nmodel: c/d\n---\n\nBody');
    expect(setFrontmatterModel(md, "")).toBe('---\nname: "Builder"\nmode: subagent\n---\n\nBody');
    expect(setFrontmatterModel("---\nmode: all\n---\nX", "e/f")).toBe("---\nmode: all\nmodel: e/f\n---\nX");
    expect(setFrontmatterModel("Body only", "e/f")).toBe("---\nmodel: e/f\n---\nBody only");
    expect(setFrontmatterModel("---\nmode: all\n---\nX", "odd value:x")).toContain('model: "odd value:x"');
  });

  it("sets agent models and the default in the config, removing empty entries", () => {
    const data = { model: "a/b", agents: { title: { model: "a/t" }, plan: { model: "a/p", steps: 5 } } };
    expect(withAgentModels(data, { title: "", plan: "c/d", explore: "c/e" }, "c/x")).toEqual({
      model: "c/x",
      agents: { plan: { model: "c/d", steps: 5 }, explore: { model: "c/e" } },
    });
    expect(withAgentModels(data, {})).toEqual(data);
  });
});
