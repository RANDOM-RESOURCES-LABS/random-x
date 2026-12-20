import { describe, expect, it } from "vitest";
import { agentId, agentMarkdown, agentSourceKind, agentSourceLabel, permissionSummary } from "./Agents";

describe("agents", () => {
  it("names files safely and labels where agents come from", () => {
    expect(agentId("  Release notes!! ")).toBe("release-notes");
    expect(agentSourceKind("project: /x/.random/agents/a.md")).toBe("project");
    expect(agentSourceLabel("personal: /h/.random/agents/a.md")).toBe("Yours");
    expect(agentSourceLabel("built-in")).toBe("Built in");
    expect(agentSourceLabel("installed: /c/agents/a.md")).toBe("Installed");
  });

  it("writes front matter the engine reads, per access level", () => {
    const md = agentMarkdown({
      id: "rev",
      description: "Reviews\n changes",
      mode: "subagent",
      model: "deepseek/deepseek-chat",
      access: "read",
      instructions: "  Look for bugs. ",
    });
    expect(md).toBe(
      '---\ndescription: "Reviews changes"\nmode: subagent\nmodel: deepseek/deepseek-chat\npermission:\n  edit: deny\n  bash: deny\n  webfetch: allow\n---\n\nLook for bugs.\n',
    );
    const auto = agentMarkdown({
      id: "a",
      description: "d",
      mode: "primary",
      model: "",
      access: "auto",
      instructions: "x",
    });
    expect(auto).not.toContain("model:");
    expect(auto).toContain('    "git push*": ask');
  });

  it("sums up permissions in plain words", () => {
    expect(permissionSummary({ readOnly: true })).toMatch(/Reads only/);
    expect(
      permissionSummary({
        permissions: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "shell", resource: "rm *", effect: "deny" },
        ],
      }),
    ).toBe("May do anything without asking · Never: shell");
  });
});
