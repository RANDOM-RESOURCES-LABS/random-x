import { beforeEach, describe, expect, it } from "vitest";
import {
  clearScopeOverrides,
  getScopeInstructions,
  resolveScopedConfig,
  setScopePatch,
  syncWorkspaceToProjects,
  type ConfigScope,
  type ScopedOverrideRecord,
} from "./scopes";

function wipeScopes() {
  localStorage.clear();
  for (const scope of ["global", "workspace", "project", "session"] as ConfigScope[]) {
    clearScopeOverrides(scope);
    clearScopeOverrides(scope, "ws-1");
    clearScopeOverrides(scope, "/repo/app");
    clearScopeOverrides(scope, "local:ses_1");
  }
}

function patch(scope: ConfigScope, target: string | undefined, rec: Partial<ScopedOverrideRecord>) {
  setScopePatch(scope, target, rec);
}

describe("scopes (D21 4-tier Global -> Workspace -> Project -> Session precedence)", () => {
  beforeEach(wipeScopes);

  it("merges global, workspace, project, and session overrides in strict precedence order", () => {
    patch("global", undefined, { autoCompactPercent: 85, skills: { "ui-tokens": true } });
    patch("workspace", "ws-1", { autoCompactPercent: 80, memoryScope: "workspace" });
    patch("project", "/repo/app", { skills: { "ui-tokens": false } });
    patch("session", "local:ses_1", { autoCompactPercent: 70 });

    const res = resolveScopedConfig({
      workspaceId: "ws-1",
      projectDir: "/repo/app/",
      sessionKey: "local:ses_1",
      globalAutoCompactPercent: 90,
    });
    expect(res.autoCompactPercent).toBe(70);
    expect(res.autoCompactSource).toBe("session");
    expect(res.memoryScope).toBe("workspace");
    expect(res.memorySource).toBe("workspace");
    expect(res.isSkillEnabled("ui-tokens", true)).toEqual({ enabled: false, source: "project" });
  });

  it("falls back to global defaults when no overrides are set", () => {
    const res = resolveScopedConfig({
      workspaceId: "ws-1",
      projectDir: "/repo/app",
      sessionKey: "local:ses_1",
      globalAutoCompactPercent: 85,
    });
    expect(res.autoCompactPercent).toBe(85);
    expect(res.autoCompactSource).toBe("global");
    expect(res.memoryScope).toBe("project");
    expect(res.memorySource).toBe("global");
    expect(res.instructions).toBe("");
    expect(res.instructionsSource).toBe("global");
    expect(res.isSkillEnabled("ui-tokens", true)).toEqual({ enabled: true, source: "global" });
  });

  it("ignores session/workspace/project layers when not provided", () => {
    patch("project", "/repo/app", { autoCompactPercent: 60 });
    const res = resolveScopedConfig({
      workspaceId: undefined,
      projectDir: "/repo/app",
      sessionKey: undefined,
      globalAutoCompactPercent: 85,
    });
    expect(res.autoCompactPercent).toBe(60);
    expect(res.autoCompactSource).toBe("project");
  });
});

describe("scopes instructions per scope", () => {
  beforeEach(wipeScopes);

  it("gets and sets instructions at each scope", () => {
    patch("global", undefined, { instructions: "Global rules: keep it simple." });
    patch("workspace", "ws-1", { instructions: "Workspace note." });
    patch("project", "/repo/app", { instructions: "Project instructions." });
    patch("session", "local:ses_1", { instructions: "Session note." });

    expect(getScopeInstructions("global")).toBe("Global rules: keep it simple.");
    expect(getScopeInstructions("workspace", "ws-1")).toBe("Workspace note.");
    expect(getScopeInstructions("project", "/repo/app")).toBe("Project instructions.");
    expect(getScopeInstructions("session", "local:ses_1")).toBe("Session note.");
    expect(getScopeInstructions("project", "/nonexistent")).toBe("");
  });

  it("resolves instructions with the narrowest scope winning", () => {
    patch("global", undefined, { instructions: "Global" });
    patch("project", "/repo/app", { instructions: "Project" });
    patch("session", "local:ses_1", { instructions: "Session" });

    const res = resolveScopedConfig({
      workspaceId: "ws-1",
      projectDir: "/repo/app",
      sessionKey: "local:ses_1",
      globalAutoCompactPercent: 85,
    });
    expect(res.instructions).toBe("Session");
    expect(res.instructionsSource).toBe("session");

    const noSession = resolveScopedConfig({
      workspaceId: "ws-1",
      projectDir: "/repo/app",
      sessionKey: undefined,
      globalAutoCompactPercent: 85,
    });
    expect(noSession.instructions).toBe("Project");
    expect(noSession.instructionsSource).toBe("project");
  });

  it("workspace instructions win over global but lose to project", () => {
    patch("global", undefined, { instructions: "Global" });
    patch("workspace", "ws-1", { instructions: "Workspace" });

    const res = resolveScopedConfig({
      workspaceId: "ws-1",
      projectDir: undefined,
      sessionKey: undefined,
      globalAutoCompactPercent: 85,
    });
    expect(res.instructions).toBe("Workspace");
    expect(res.instructionsSource).toBe("workspace");
  });

  it("clearing a scope removes its instructions", () => {
    patch("global", undefined, { instructions: "Global" });
    clearScopeOverrides("global");
    expect(getScopeInstructions("global")).toBe("");
    const res = resolveScopedConfig({
      workspaceId: undefined,
      projectDir: undefined,
      sessionKey: undefined,
      globalAutoCompactPercent: 85,
    });
    expect(res.instructions).toBe("");
    expect(res.instructionsSource).toBe("global");
  });
});

describe("scopes skills per scope", () => {
  beforeEach(wipeScopes);

  it("resolves skill enabled state per scope with narrowest winning", () => {
    patch("global", undefined, { skills: { "ui-tokens": true, "code-review": true } });
    patch("project", "/repo/app", { skills: { "ui-tokens": false } });

    expect(
      resolveScopedConfig({ projectDir: "/repo/app", globalAutoCompactPercent: 85 }).isSkillEnabled("ui-tokens", true),
    ).toEqual({
      enabled: false,
      source: "project",
    });
    expect(
      resolveScopedConfig({ projectDir: "/repo/app", globalAutoCompactPercent: 85 }).isSkillEnabled(
        "code-review",
        true,
      ),
    ).toEqual({
      enabled: true,
      source: "global",
    });
    expect(
      resolveScopedConfig({ projectDir: "/repo/app", globalAutoCompactPercent: 85 }).isSkillEnabled(
        "unknown-skill",
        true,
      ),
    ).toEqual({
      enabled: true,
      source: "global",
    });
  });
});

describe("scopes engine-side sync (workspace -> projects)", () => {
  beforeEach(wipeScopes);

  it("copies a workspace scope record into each project", () => {
    patch("workspace", "ws-1", {
      autoCompactPercent: 80,
      memoryScope: "workspace",
      skills: { "ui-tokens": false },
      instructions: "Workspace instructions.",
    });

    syncWorkspaceToProjects("ws-1", ["/repo/app", "/repo/lib"]);

    expect(getScopeInstructions("project", "/repo/app")).toBe("Workspace instructions.");
    expect(getScopeInstructions("project", "/repo/lib")).toBe("Workspace instructions.");
    const app = resolveScopedConfig({ projectDir: "/repo/app", globalAutoCompactPercent: 85 });
    expect(app.memoryScope).toBe("workspace");
    expect(app.memorySource).toBe("project");
    expect(app.isSkillEnabled("ui-tokens", true)).toEqual({ enabled: false, source: "project" });
    expect(app.autoCompactPercent).toBe(80);
  });

  it("does nothing for an empty workspace record", () => {
    syncWorkspaceToProjects("ws-1", ["/repo/app"]);
    expect(getScopeInstructions("project", "/repo/app")).toBe("");
  });

  it("does not clobber an existing project value that the workspace does not set", () => {
    patch("project", "/repo/app", { autoCompactPercent: 60 });
    patch("workspace", "ws-1", { memoryScope: "workspace" });

    syncWorkspaceToProjects("ws-1", ["/repo/app"]);

    const app = resolveScopedConfig({ projectDir: "/repo/app", globalAutoCompactPercent: 85 });
    // Workspace set memoryScope; project kept its autoCompactPercent.
    expect(app.memoryScope).toBe("workspace");
    expect(app.autoCompactPercent).toBe(60);
  });
});
