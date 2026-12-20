// Typed JSON contracts for agent roles, permissions, tool allowlists, escalation paths, and short-lived runtime tokens.
// Replaces scattered hardcoded prompt primitives with a single validated source of truth.

import rolesJson from "../../../config/contracts/roles.json";

export type RoleVisibility = "user" | "internal" | "orchestrator" | "helper";
export type RoleMode = "primary" | "subagent" | "all";
export type PermissionEffect = "allow" | "ask" | "deny";
export type EscalationMode = "delegate" | "approve" | "halt";

export const TOKEN_SCOPES = [
  "fs:read",
  "fs:write",
  "shell:safe",
  "shell:exec",
  "browser:cdp",
  "db:readonly",
  "hitl:annotate",
  "proxy:llm",
  "git:write",
] as const;

export type TokenScope = (typeof TOKEN_SCOPES)[number];

export interface RolePermissionRule {
  action: string;
  resource: string;
  effect: PermissionEffect;
}

export interface EscalationPath {
  trigger: string;
  target: string;
  mode: EscalationMode;
}

export interface AgentContract {
  id: string;
  name: string;
  description?: string;
  visibility: RoleVisibility;
  mode: RoleMode;
  allowedTools: string[];
  deniedTools: string[];
  permissions: RolePermissionRule[];
  modelDefault: string;
  effortDefault: string;
  escalationPaths: EscalationPath[];
  tokenScopes: TokenScope[];
  instructions?: string;
}

export interface AgentContractRegistry {
  version: number;
  roles: AgentContract[];
}

export interface RuntimeTokenDescriptor {
  tokenId: string;
  sessionID: string;
  roleId: string;
  workspaceRoot: string;
  scopes: TokenScope[];
  issuedAt: number;
  expiresAt: number;
}

export interface ContractValidationResult {
  valid: boolean;
  errors: string[];
}

const VALID_VISIBILITIES = new Set<string>(["user", "internal", "orchestrator", "helper"]);
const VALID_MODES = new Set<string>(["primary", "subagent", "all"]);
const VALID_EFFECTS = new Set<string>(["allow", "ask", "deny"]);
const VALID_ESCALATION = new Set<string>(["delegate", "approve", "halt"]);
const VALID_SCOPES = new Set<string>(TOKEN_SCOPES);

function matchesPattern(pattern: string, value: string): boolean {
  if (pattern === "*") return true;
  if (pattern.endsWith("*")) return value.startsWith(pattern.slice(0, -1));
  return pattern === value;
}

/** Validate a single typed agent contract. */
export function validateAgentContract(raw: unknown): ContractValidationResult {
  const errors: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { valid: false, errors: ["Contract must be an object."] };
  }
  const c = raw as Record<string, unknown>;
  if (typeof c.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(c.id)) {
    errors.push(`Invalid role id: ${String(c.id)}`);
  }
  if (typeof c.name !== "string" || !c.name.trim()) {
    errors.push(`Role ${String(c.id)} must have a non-empty name.`);
  }
  if (typeof c.visibility !== "string" || !VALID_VISIBILITIES.has(c.visibility)) {
    errors.push(`Role ${String(c.id)} has invalid visibility.`);
  }
  if (typeof c.mode !== "string" || !VALID_MODES.has(c.mode)) {
    errors.push(`Role ${String(c.id)} has invalid mode.`);
  }
  if (!Array.isArray(c.allowedTools) || !c.allowedTools.every((x) => typeof x === "string")) {
    errors.push(`Role ${String(c.id)} allowedTools must be a string array.`);
  }
  if (!Array.isArray(c.deniedTools) || !c.deniedTools.every((x) => typeof x === "string")) {
    errors.push(`Role ${String(c.id)} deniedTools must be a string array.`);
  }
  if (!Array.isArray(c.permissions)) {
    errors.push(`Role ${String(c.id)} permissions must be an array.`);
  } else {
    for (const p of c.permissions) {
      const r = p as Record<string, unknown>;
      if (
        !r ||
        typeof r.action !== "string" ||
        typeof r.resource !== "string" ||
        typeof r.effect !== "string" ||
        !VALID_EFFECTS.has(r.effect)
      ) {
        errors.push(`Role ${String(c.id)} contains an invalid permission rule.`);
      }
    }
  }
  if (!Array.isArray(c.escalationPaths)) {
    errors.push(`Role ${String(c.id)} escalationPaths must be an array.`);
  } else {
    for (const ep of c.escalationPaths) {
      const e = ep as Record<string, unknown>;
      if (
        !e ||
        typeof e.trigger !== "string" ||
        typeof e.target !== "string" ||
        typeof e.mode !== "string" ||
        !VALID_ESCALATION.has(e.mode)
      ) {
        errors.push(`Role ${String(c.id)} contains an invalid escalation path.`);
      }
    }
  }
  if (!Array.isArray(c.tokenScopes) || !c.tokenScopes.every((s) => typeof s === "string" && VALID_SCOPES.has(s))) {
    errors.push(`Role ${String(c.id)} contains invalid tokenScopes.`);
  }
  return { valid: errors.length === 0, errors };
}

/** Load and validate the bundled typed role contracts. */
export function loadRoleContracts(): AgentContract[] {
  const registry = rolesJson as unknown as AgentContractRegistry;
  return (registry.roles ?? []).filter((r) => validateAgentContract(r).valid);
}

/** Find one contract by role id. */
export function findRoleContract(roleId: string): AgentContract | undefined {
  return loadRoleContracts().find((r) => r.id === roleId);
}

/** User-selectable primary agents, with Auto guaranteed first. */
export function userVisibleRoles(): AgentContract[] {
  const list = loadRoleContracts().filter((r) => r.visibility === "user");
  return list.sort((a, b) => (a.id === "auto" ? -1 : b.id === "auto" ? 1 : a.name.localeCompare(b.name)));
}

/** The 3-in-1 Orchestrator role contracts (Planner, Builder, Reviewer). */
export function orchestratorRoleContracts(): AgentContract[] {
  return loadRoleContracts().filter((r) => r.visibility === "orchestrator");
}

/** Internal engine helper contracts (kept out of user-facing settings). */
export function internalRoleContracts(): AgentContract[] {
  return loadRoleContracts().filter((r) => r.visibility === "internal");
}

/** Helper contracts called by other agents, never chosen directly in pickers. */
export function helperRoleContracts(): AgentContract[] {
  return loadRoleContracts().filter((r) => r.visibility === "helper");
}

/** Check whether a tool name is permitted by the role contract (deniedTools always win). */
export function isToolAllowedByContract(contract: AgentContract, toolName: string): boolean {
  if (contract.deniedTools.some((pat) => matchesPattern(pat, toolName))) return false;
  return contract.allowedTools.some((pat) => matchesPattern(pat, toolName));
}

/** Resolve the escalation path for a given trigger on a role contract. */
export function resolveEscalation(contract: AgentContract, trigger: string): EscalationPath | null {
  return contract.escalationPaths.find((e) => e.trigger === trigger) ?? null;
}

/** Mint a short-lived capability token descriptor (default TTL 5 minutes) bounded by the role contract. */
export function mintRuntimeTokenDescriptor(input: {
  sessionID: string;
  roleId: string;
  workspaceRoot: string;
  requestedScopes?: TokenScope[];
  ttlMs?: number;
  now?: number;
}): RuntimeTokenDescriptor {
  const contract = findRoleContract(input.roleId);
  if (!contract) throw new Error(`Unknown role contract: ${input.roleId}`);
  const allowed = new Set<TokenScope>(contract.tokenScopes);
  const scopes = (input.requestedScopes ?? contract.tokenScopes).filter((s) => allowed.has(s));
  const issuedAt = input.now ?? Date.now();
  const ttlMs = Math.max(5_000, Math.min(input.ttlMs ?? 300_000, 900_000));
  return {
    tokenId: `rtk_${issuedAt.toString(36)}_${Math.random().toString(36).slice(2, 10)}`,
    sessionID: input.sessionID,
    roleId: contract.id,
    workspaceRoot: input.workspaceRoot,
    scopes,
    issuedAt,
    expiresAt: issuedAt + ttlMs,
  };
}

/** Validate a short-lived runtime token against its role contract, expiry, workspace boundary, and required scope. */
export function validateTokenAgainstContract(
  token: RuntimeTokenDescriptor,
  requiredScope: TokenScope,
  targetPath?: string,
  now = Date.now(),
): { ok: boolean; reason?: string } {
  if (now >= token.expiresAt) return { ok: false, reason: "Runtime token expired." };
  const contract = findRoleContract(token.roleId);
  if (!contract) return { ok: false, reason: `Unknown role contract: ${token.roleId}` };
  if (!contract.tokenScopes.includes(requiredScope) || !token.scopes.includes(requiredScope)) {
    return { ok: false, reason: `Scope ${requiredScope} denied by contract ${contract.id}.` };
  }
  if (targetPath && token.workspaceRoot) {
    const normRoot = token.workspaceRoot.replace(/[\\/]+$/, "");
    const normTarget = targetPath.replace(/[\\/]+$/, "");
    if (normTarget !== normRoot && !normTarget.startsWith(`${normRoot}/`) && !normTarget.startsWith(`${normRoot}\\`)) {
      return { ok: false, reason: `Path ${targetPath} escapes scoped workspace root ${token.workspaceRoot}.` };
    }
  }
  return { ok: true };
}
