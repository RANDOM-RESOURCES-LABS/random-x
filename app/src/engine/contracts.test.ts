import { describe, expect, it } from "vitest";
import {
  findRoleContract,
  helperRoleContracts,
  internalRoleContracts,
  isToolAllowedByContract,
  loadRoleContracts,
  mintRuntimeTokenDescriptor,
  orchestratorRoleContracts,
  resolveEscalation,
  userVisibleRoles,
  validateAgentContract,
  validateTokenAgainstContract,
} from "./contracts";

describe("typed agent contracts", () => {
  it("loads valid bundled role contracts with Auto first for user-visible roles", () => {
    const roles = loadRoleContracts();
    expect(roles.length).toBeGreaterThanOrEqual(8);
    const userRoles = userVisibleRoles();
    expect(userRoles[0].id).toBe("auto");
    expect(userRoles.every((r) => r.visibility === "user")).toBe(true);
    expect(orchestratorRoleContracts().map((r) => r.id)).toEqual(
      expect.arrayContaining(["planner", "builder", "reviewer"]),
    );
    expect(internalRoleContracts().map((r) => r.id)).toEqual(
      expect.arrayContaining(["title", "design-critic", "github"]),
    );
    expect(helperRoleContracts().map((r) => r.id)).toEqual(["designer"]);
    expect(userRoles.map((r) => r.id)).not.toContain("designer");
  });

  it("enforces deniedTools over allowedTools and resolves escalation paths", () => {
    const auto = findRoleContract("auto")!;
    expect(isToolAllowedByContract(auto, "edit")).toBe(true);
    expect(isToolAllowedByContract(auto, "github_create_issue")).toBe(false);
    expect(resolveEscalation(auto, "ui_surface_change")).toEqual({
      trigger: "ui_surface_change",
      target: "designer",
      mode: "delegate",
    });
  });

  it("rejects malformed contracts", () => {
    const res = validateAgentContract({ id: "BAD ID!", name: "", visibility: "bogus" });
    expect(res.valid).toBe(false);
    expect(res.errors.length).toBeGreaterThan(0);
  });

  it("mints and validates short-lived runtime tokens against scope, expiry, and workspace root", () => {
    const now = 1_700_000_000_000;
    const token = mintRuntimeTokenDescriptor({
      sessionID: "s1",
      roleId: "plan",
      workspaceRoot: "/repo/app",
      requestedScopes: ["fs:read", "fs:write"],
      ttlMs: 60_000,
      now,
    });
    expect(token.scopes).toEqual(["fs:read"]);
    expect(validateTokenAgainstContract(token, "fs:read", "/repo/app/src/index.ts", now + 1000)).toEqual({ ok: true });
    expect(validateTokenAgainstContract(token, "fs:write", "/repo/app/src/index.ts", now + 1000).ok).toBe(false);
    expect(validateTokenAgainstContract(token, "fs:read", "/etc/passwd", now + 1000).ok).toBe(false);
    expect(validateTokenAgainstContract(token, "fs:read", "/repo/app/src/index.ts", now + 61_000).ok).toBe(false);
  });
});
