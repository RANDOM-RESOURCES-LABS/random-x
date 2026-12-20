// Agents and models a task can use, per machine and folder (the engine answers per folder). Only names and ids
// leave here: model settings carry provider keys and are never shown.

import { createResource, type Accessor } from "solid-js";
import { cleanModelName, type ModelFacts } from "./modelNames";
import type { Engine } from "./store";

export interface AgentChoice {
  id: string;
  name: string;
  description?: string;
}
/** A model a task can use: "providerID/id" as value, its engine name, context size, image input and effort levels. */
export type ModelChoice = ModelFacts;

export interface ProviderChoice {
  id: string;
  /** Display name without bracket notes. */
  name: string;
}

export const modelValue = (m: { id: string; providerID: string }) => `${m.providerID}/${m.id}`;

export function parseModelValue(v: string): { id: string; providerID: string } | undefined {
  const i = v.indexOf("/");
  if (i <= 0 || i === v.length - 1) return undefined;
  return { providerID: v.slice(0, i), id: v.slice(i + 1) };
}

export function createChoices(engine: Engine, where: Accessor<{ machineId: string; directory: string } | null>) {
  const key = () => {
    const w = where();
    return w && w.directory ? `${w.machineId}\n${w.directory}` : null;
  };
  const modelsKey = () => {
    const base = key();
    if (!base) return null;
    return `${base}\n${engine.sync.providersRev()}`;
  };
  const split = (k: string) => {
    const [machineId, directory] = k.split("\n");
    return { machineId, location: { directory } };
  };
  const [agents] = createResource(key, async (k): Promise<AgentChoice[]> => {
    const { machineId, location } = split(k);
    const res = await engine.client(machineId).agent.list({ location });
    return res.data
      .filter((a) => a.mode !== "subagent" && !a.hidden)
      .map((a) => ({ id: a.id, name: a.name || a.id, description: a.description }));
  });
  const [models] = createResource(modelsKey, async (k): Promise<ModelChoice[]> => {
    const { machineId, location } = split(k);
    const res = await engine.client(machineId).model.list({ location, types: ["chat"] });
    return res.data
      .filter((m) => m.enabled && m.status !== "deprecated")
      .map((m) => ({
        value: modelValue(m),
        id: m.id,
        providerID: m.providerID,
        name: m.name || m.id,
        context: m.limit?.context ?? 0,
        vision: (m.capabilities?.input ?? []).includes("image"),
        variants: (m.variants ?? []).map((v) => v.id).filter(Boolean),
      }))
      .sort((a, b) => a.providerID.localeCompare(b.providerID) || a.name.localeCompare(b.name));
  });
  const [providers] = createResource(modelsKey, async (k): Promise<ProviderChoice[]> => {
    const { machineId, location } = split(k);
    const res = await engine.client(machineId).provider.list({ location });
    // Only ids and names: provider settings carry resolved keys.
    return res.data.map((p) => ({ id: p.id, name: cleanModelName(p.name || p.id, p.id) }));
  });
  return { agents, models, providers };
}
