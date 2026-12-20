// Native internal runtime loops and engine helper agent management.
// Conditional activation keeps Turn-1 token footprint lean on clean/one-shot tasks while preserving
// persistent rule extraction whenever the user states a correction or recurring preference.

import { helperRoleContracts, internalRoleContracts } from "./contracts";
import type { DiagnosticPayload } from "./hooks";
import { formatSelfHealDirective } from "./hooks";
import type { Engine } from "./store";

export const RULE_LOOP_INSTRUCTION_KEY = "random.native.rule-extraction-loop";

/** Compact persistent rule extraction directive (only injected when triggered or enabled). */
export const NATIVE_RULE_EXTRACTION_DIRECTIVE =
  "Rule Loop: When corrected or given a recurring preference/constraint, save a concise rule to .random/memory.md (deduped) and confirm briefly.";

const CORRECTION_RE = /\b(always|never|from now on|remember to|rule:|don't ever|stop doing|prefer)\b/i;

/** Returns true only when a user message expresses a standing rule/preference worth persisting. */
export function shouldActivateRuleLoop(userText: string): boolean {
  return CORRECTION_RE.test(userText.trim());
}

/** Ensure the native rule extraction loop is registered on a session without cluttering user settings. */
export async function ensureNativeRuleLoop(engine: Engine, machineId: string, sessionID: string): Promise<void> {
  const api = engine.client(machineId).experimental.session.instructions.entry;
  const entries = await api.list({ sessionID }).catch(() => []);
  if (entries.some((e) => e.key === RULE_LOOP_INSTRUCTION_KEY)) return;
  await api.put({ sessionID, key: RULE_LOOP_INSTRUCTION_KEY, value: NATIVE_RULE_EXTRACTION_DIRECTIVE });
}

/** Remove the native rule extraction loop entry from a session to keep prompt budget strictly lean. */
export async function removeNativeRuleLoop(engine: Engine, machineId: string, sessionID: string): Promise<void> {
  const api = engine.client(machineId).experimental.session.instructions.entry;
  await api.remove({ sessionID, key: RULE_LOOP_INSTRUCTION_KEY }).catch(() => undefined);
}

/** Pipe an observable failed DiagnosticPayload into the session's self-healing solver sub-loop. */
export async function dispatchSelfHealDiagnostic(
  engine: Engine,
  machineId: string,
  sessionID: string,
  payload: DiagnosticPayload,
): Promise<void> {
  if (payload.status === "passed") return;
  const directive = formatSelfHealDirective(payload);
  await engine.client(machineId).session.prompt({
    sessionID,
    text: directive,
    delivery: "steer",
  });
}

/** Return the IDs of internal and helper-only agents (hidden from AgentPicker). */
export function internalEngineAgentIds(): Set<string> {
  return new Set([...internalRoleContracts(), ...helperRoleContracts()].map((r) => r.id));
}
