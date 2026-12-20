// Settings → Models: model routing (Orchestrator, Executor, screens, quick tasks, and each agent), the providers with
// their keys, and context use. Everything here reads and writes the engine of the first connected machine.

import { createEffect, createMemo, createResource, createSignal, For, Show, type JSX } from "solid-js";
import { createChoices } from "../engine/choices";
import { keySourceLabel, type KeyCheck, type KeyStore, type ProviderKeyInfo } from "../engine/keys";
import { cleanModelName } from "../engine/modelNames";
import { detectProxyLogDir } from "../engine/platform";
import {
  createProviderRegistry,
  discoverEndpointModels,
  PROVIDER_PRESETS,
  type ProviderRegistryEntry,
  type ProviderSetupMode,
} from "../engine/providers";
import {
  agentRoleFor,
  createRouting,
  otherAgents,
  resolveRoutes,
  routeValue,
  seedLegacyRoutes,
  type Route,
  type RoutingState,
} from "../engine/routing";
import { machineName, onlineMachines } from "../engine/selectors";
import type { Engine } from "../engine/store";
import { createUsage } from "../engine/usage";
import { AUTO_COMPACT_PERCENTS, type AgentRouteRole, type SettingsApi } from "../settings/settings";
import { Dialog } from "../ui/Dialog";
import { FolderPicker } from "../ui/FolderPicker";
import { ModelPicker } from "../ui/ModelSelect";
import { SettingGroup, SettingRow } from "../ui/SettingRow";

export function ModelsSettings(props: { api: SettingsApi; engine: Engine }): JSX.Element {
  const first = () => onlineMachines(props.engine)[0]?.machine.id ?? "";
  const [home] = createResource(first, (id) => (id ? props.engine.homeDir(id).catch(() => "") : ""));
  const where = createMemo(() => (first() && home() ? { machineId: first(), directory: home()! } : null));
  // eslint-disable-next-line solid/reactivity -- the engine lives as long as the app
  const choices = createChoices(props.engine, where);
  // eslint-disable-next-line solid/reactivity -- the engine lives as long as the app
  const registry = createProviderRegistry(props.engine);
  // eslint-disable-next-line solid/reactivity -- the engine lives as long as the app
  const routing = createRouting(props.engine, registry.keys);
  // eslint-disable-next-line solid/reactivity -- the engine lives as long as the app
  const usage = createUsage(props.engine, () => props.api.settings.usage.proxyLogDir);
  const [status, setStatus] = createSignal("");
  const [error, setError] = createSignal("");
  const [pickingLogDir, setPickingLogDir] = createSignal(false);

  const routingKey = () => {
    const w = where();
    return w ? `${w.machineId}\n${props.engine.sync.providersRev()}` : null;
  };
  const [state, { refetch: reloadRouting }] = createResource(routingKey, (k) => routing.load(k.split("\n")[0]));
  createEffect(() => {
    const st = state();
    if (!st) return;
    const seeded = seedLegacyRoutes(
      st.agents.map((a) => a.id),
      props.api.settings.routing.agentRoutes,
    );
    if (seeded) {
      props.api.update((d) => ({ ...d, routing: { ...d.routing, agentRoutes: seeded } }));
    }
  });
  const routes = createMemo(() => resolveRoutes(props.api.settings.routing.agentRoutes));
  const [localHome] = createResource(
    () => (props.api.settings.usage.proxyLogDir ? props.engine.machines().some((m) => m.id === "local") : false),
    (hasLocal) => (hasLocal ? props.engine.homeDir("local").catch(() => "") : ""),
  );
  const [detectedLogDir] = createResource(
    () => !props.api.settings.usage.proxyLogDir.trim(),
    (auto) => (auto ? detectProxyLogDir().catch(() => null) : null),
  );
  const effectiveLogDir = () => props.api.settings.usage.proxyLogDir.trim() || detectedLogDir() || "";
  const [logCount] = createResource(
    () => {
      const dir = effectiveLogDir();
      if (!dir) return null;
      const h = localHome();
      if (/^~[\\/]/.test(dir) && !h) return null;
      return /^~[\\/]/.test(dir) ? `${h}/${dir.slice(2)}` : dir;
    },
    async (directory) => {
      try {
        const res = await props.engine.client("local").file.list({ location: { directory } });
        return res.data.filter((e) => {
          if (e.type === "directory") return false;
          const name = e.path.replace(/^.*[\\/]/, "");
          return name === "usage.jsonl" || (name.startsWith("usage-") && name.endsWith(".jsonl"));
        }).length;
      } catch {
        return 0;
      }
    },
  );
  const providersKey = () => {
    const w = where();
    return w ? { ...w, rev: props.engine.sync.providersRev() } : null;
  };
  createResource(providersKey, (w) => registry.refresh(w.machineId, w.directory));

  const changed = (message: string) => {
    setError("");
    setStatus(message);
    props.engine.sync.bump("providers");
  };
  const failed = (e: unknown) => {
    setStatus("");
    setError(e instanceof Error && e.message ? e.message : "That did not work. Try again.");
  };
  /** Point a route (or single agents) at a model, then show the result. */
  async function applyModel(label: string, target: [Route] | string[], model: string): Promise<void> {
    const w = where();
    if (!w) return;
    try {
      const [head] = target;
      if (typeof head === "object") await routing.setRoute(w.machineId, head, model);
      else await routing.assign(w.machineId, target as string[], model);
      await reloadRouting();
      changed(`${label}: ${model ? modelName(choices.models(), model) : "same as Executor"}.`);
    } catch (e) {
      failed(e);
    }
  }

  return (
    <section class="screen models-settings" aria-labelledby="settings-models-title">
      <header class="screen-head models-head">
        <div>
          <h1 id="settings-models-title" class="screen-title">
            Models
          </h1>
          <p class="settings-lead">Which models do the work and which providers they come from.</p>
          <p class="muted models-where">
            <span class="status-dot" data-on={where() ? "" : undefined} aria-hidden="true" />
            {where() ? `${machineName(props.engine, where()!.machineId)} · connected` : "No machine connected"}
          </p>
        </div>
      </header>
      <Show when={error() || registry.error()}>
        <p class="form-error" role="alert">
          {error() || registry.error()}
        </p>
      </Show>
      <Show when={status()}>
        <p class="muted" role="status">
          {status()}
        </p>
      </Show>

      <Show when={where()} fallback={<p class="empty-note">Connect a machine to set up models.</p>}>
        <SettingGroup title="Model routing">
          <SettingRow
            id="model-routing"
            title="Model routing"
            description="A strong Orchestrator plans and reviews; a fast Executor does the work. Changes apply to new turns on this machine."
            below={
              <Show
                when={state()}
                fallback={<p class="muted">{state.loading ? "Loading…" : "Could not read routing."}</p>}
              >
                {(st) => (
                  <div class="setting-stack">
                    <For
                      each={routes().filter((r) => r.setsDefault || st().agents.some((a) => r.agents.includes(a.id)))}
                    >
                      {(route) => (
                        <RouteRow
                          route={route}
                          state={st()}
                          choices={choices}
                          onSet={(model) => applyModel(route.label, [route], model)}
                        />
                      )}
                    </For>
                    <details class="route-agents">
                      <summary>Each agent ({st().agents.filter((a) => !a.hidden).length})</summary>
                      <p class="muted panel-note">
                        Agents not set here follow the Executor. Agents defined in files keep their model in their file.
                      </p>
                      <For
                        each={[
                          ...st().agents.filter((a) => !a.hidden),
                          ...otherAgents(st(), props.api.settings.routing.agentRoutes).filter((a) => a.hidden),
                        ]}
                      >
                        {(agent) => (
                          <AgentRow
                            name={agent.name}
                            value={agent.own}
                            role={agentRoleFor(agent.id, props.api.settings.routing.agentRoutes)}
                            choices={choices}
                            onSet={(model) => applyModel(agent.name, [agent.id], model)}
                            onRoleChange={(role) =>
                              props.api.update((d) => ({
                                ...d,
                                routing: {
                                  ...d.routing,
                                  agentRoutes: { ...d.routing.agentRoutes, [agent.id]: role },
                                },
                              }))
                            }
                          />
                        )}
                      </For>
                    </details>
                  </div>
                )}
              </Show>
            }
          >
            <span class="muted">{state()?.agents.length ?? 0} agents</span>
          </SettingRow>
        </SettingGroup>

        <SettingGroup title="Providers and keys">
          <SettingRow
            id="providers"
            title="Providers and keys"
            description="Keys stay where they are kept (a key file or the engine) and are never shown again after saving."
            below={
              <div class="setting-stack">
                <Show when={registry.entries().length > 0} fallback={<p class="muted">No providers yet.</p>}>
                  <ul class="provider-list">
                    <For each={registry.entries()}>
                      {(p) => (
                        <ProviderRow
                          entry={p}
                          keys={registry.keys}
                          machineId={where()!.machineId}
                          directory={where()!.directory}
                          onChanged={changed}
                          onError={failed}
                        />
                      )}
                    </For>
                  </ul>
                </Show>
                <AddProvider registry={registry} where={where()!} onSaved={changed} />
              </div>
            }
          >
            <span class="muted">{registry.entries().length} configured</span>
          </SettingRow>
        </SettingGroup>

        <SettingGroup title="Context and usage">
          <SettingRow
            id="auto-compact"
            title="Compact conversations at"
            description="Automatically summarise older messages before reaching the context limit."
            below={<UsageFacts usage={usage} />}
          >
            <select
              class="select-pill"
              aria-label="Compact conversations at"
              onChange={(e) =>
                props.api.update((d) => ({
                  ...d,
                  desktop: { ...d.desktop, autoCompactPercent: Number(e.currentTarget.value) },
                }))
              }
            >
              <For each={AUTO_COMPACT_PERCENTS}>
                {(pct) => (
                  <option value={pct} selected={props.api.settings.desktop.autoCompactPercent === pct}>
                    {pct === 0 ? "Off (only when you ask)" : `${pct}% of the context`}
                  </option>
                )}
              </For>
            </select>
          </SettingRow>
          <SettingRow
            id="proxy-usage-log"
            title="Proxy usage log"
            description="Detected automatically from your model proxy's usage*.jsonl logs, or choose a folder to override."
            below={
              <Show when={effectiveLogDir()}>
                <span class="muted">
                  {props.api.settings.usage.proxyLogDir.trim() ? "" : "Auto-detected · "}
                  {logCount.loading
                    ? "Checking folder…"
                    : logCount() && logCount()! > 0
                      ? `Found ${logCount()} log ${logCount() === 1 ? "file" : "files"}`
                      : "No usage files in this folder"}
                </span>
              </Show>
            }
          >
            <div class="row-wrap">
              <input
                type="text"
                readOnly
                value={props.api.settings.usage.proxyLogDir}
                placeholder={detectedLogDir() ? `Auto-detected: ${detectedLogDir()}` : "Auto-detect (none found)"}
                aria-label="Proxy usage log folder"
              />
              <button type="button" class="btn btn-small" onClick={() => setPickingLogDir(true)}>
                Choose…
              </button>
              <Show when={props.api.settings.usage.proxyLogDir}>
                <button
                  type="button"
                  class="btn btn-small"
                  onClick={() => props.api.update((d) => ({ ...d, usage: { ...d.usage, proxyLogDir: "" } }))}
                >
                  Use auto-detect
                </button>
              </Show>
            </div>
          </SettingRow>
        </SettingGroup>
      </Show>
      <Show when={pickingLogDir()}>
        <FolderPicker
          engine={props.engine}
          machineId="local"
          machineName={machineName(props.engine, "local")}
          start={props.api.settings.usage.proxyLogDir || home() || ""}
          onPick={(dir) => {
            props.api.update((d) => ({ ...d, usage: { ...d.usage, proxyLogDir: dir } }));
            setPickingLogDir(false);
          }}
          onClose={() => setPickingLogDir(false)}
        />
      </Show>
    </section>
  );
}

const modelName = (models: { value: string; name: string; id: string }[] | undefined, value: string) => {
  const m = models?.find((x) => x.value === value);
  return m ? cleanModelName(m.name, m.id) : value;
};

type Choices = ReturnType<typeof createChoices>;

function RouteRow(props: {
  route: Route;
  state: RoutingState;
  choices: Choices;
  onSet: (model: string) => Promise<void>;
}): JSX.Element {
  const [busy, setBusy] = createSignal(false);
  const value = () => routeValue(props.route, props.state);
  // When the agents differ, say which uses what ("Title: Nemotron Lightning"), else just who is in the route.
  const members = () =>
    props.state.agents
      .filter((a) => props.route.agents.includes(a.id))
      .map((a) =>
        value() === null
          ? `${a.name}: ${a.own ? modelName(props.choices.models(), a.own) : "same as Executor"}`
          : a.name,
      );
  return (
    <div class="route-row" aria-busy={busy()}>
      <div class="route-text">
        <strong>{props.route.label}</strong>
        <span class="muted">{props.route.detail}</span>
        <Show when={value() === null}>
          <span class="route-mixed">Its agents use different models; choosing one sets them all.</span>
        </Show>
        <Show when={members().length > 0}>
          <span class="route-members">{members().join(" · ")}</span>
        </Show>
      </div>
      <ModelPicker
        models={props.choices.models()}
        providers={props.choices.providers()}
        value={value() ?? ""}
        autoLabel={props.route.setsDefault ? null : value() === null ? "Different models" : "Same as Executor"}
        filter={props.route.vision ? (m) => m.vision : undefined}
        disabled={busy()}
        label={props.route.label}
        onChange={(v) => {
          setBusy(true);
          void props.onSet(v).finally(() => setBusy(false));
        }}
      />
    </div>
  );
}

const ROLE_OPTIONS: { value: AgentRouteRole; label: string }[] = [
  { value: "orchestrator", label: "Orchestrator" },
  { value: "executor", label: "Executor" },
  { value: "visual", label: "Screens and images" },
  { value: "quick", label: "Quick tasks" },
  { value: "none", label: "None" },
];

function AgentRow(props: {
  name: string;
  value: string;
  role: AgentRouteRole;
  choices: Choices;
  onSet: (model: string) => Promise<void>;
  onRoleChange: (role: AgentRouteRole) => void;
}): JSX.Element {
  const [busy, setBusy] = createSignal(false);
  return (
    <div class="route-row route-row-small" aria-busy={busy()}>
      <span class="route-text">{props.name}</span>
      <div class="row-wrap">
        <select
          class="select-pill"
          aria-label={`Role for ${props.name}`}
          value={props.role}
          onChange={(e) => props.onRoleChange(e.currentTarget.value as AgentRouteRole)}
        >
          <For each={ROLE_OPTIONS}>{(opt) => <option value={opt.value}>{opt.label}</option>}</For>
        </select>
        <ModelPicker
          models={props.choices.models()}
          providers={props.choices.providers()}
          value={props.value}
          autoLabel="Same as Executor"
          disabled={busy()}
          label={props.name}
          onChange={(v) => {
            setBusy(true);
            void props.onSet(v).finally(() => setBusy(false));
          }}
        />
      </div>
    </div>
  );
}

const CHECK_LABEL: Record<KeyCheck, string> = {
  ok: "Key works",
  refused: "Key refused",
  unreachable: "Could not reach it",
};

function ProviderRow(props: {
  entry: ProviderRegistryEntry;
  keys: KeyStore;
  machineId: string;
  directory: string;
  onChanged: (message: string) => void;
  onError: (e: unknown) => void;
}): JSX.Element {
  const [editing, setEditing] = createSignal(false);
  const [value, setValue] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [checked, setChecked] = createSignal<KeyCheck | "checking" | null>(null);
  const [confirmRemove, setConfirmRemove] = createSignal(false);
  const info = (): ProviderKeyInfo | undefined => props.entry.key;
  const src = () => info()?.source;
  const name = () => cleanModelName(props.entry.name, props.entry.id);

  const act = async (fn: () => Promise<string>) => {
    setBusy(true);
    try {
      const msg = await fn();
      setValue("");
      setEditing(false);
      setChecked(null);
      props.onChanged(msg);
    } catch (e) {
      props.onError(e);
    } finally {
      setBusy(false);
    }
  };
  const check = async () => {
    setChecked("checking");
    try {
      setChecked(await props.keys.checkKey(props.machineId, props.directory, props.entry.id));
    } catch (e) {
      setChecked(null);
      props.onError(e);
    }
  };
  const paste = async () => {
    try {
      const clip = await navigator.clipboard?.readText();
      if (clip?.trim()) setValue(clip.trim());
    } catch {
      props.onError(new Error("Clipboard access was blocked. Paste into the key box instead."));
    }
  };
  const badge = () => {
    const c = checked();
    if (c === "checking") return { text: "Checking…", tone: "busy" };
    if (c) return { text: CHECK_LABEL[c], tone: c === "ok" ? "ok" : "bad" };
    const h = props.entry.health;
    if (h === "verifying") return { text: "Checking…", tone: "busy" };
    if (h === "offline") return { text: "Offline", tone: "bad" };
    if (h === "auth-needed") return { text: "Needs a key", tone: "bad" };
    return { text: `${props.entry.modelCount} ${props.entry.modelCount === 1 ? "model" : "models"}`, tone: "ok" };
  };

  return (
    <li class="provider-row">
      <div class="provider-main">
        <span class="status-dot" data-tone={badge().tone} aria-hidden="true" />
        <span class="provider-name" title={props.entry.name}>
          {name()}
        </span>
        <span class="provider-badge" data-tone={badge().tone}>
          {badge().text}
        </span>
        <Show when={info()?.hint}>
          <code class="provider-hint" title="Last characters of the key in use">
            {info()!.hint}
          </code>
        </Show>
        <span class="provider-actions">
          <Show when={props.machineId === "local" && props.entry.baseURL}>
            <button
              type="button"
              class="btn btn-small"
              disabled={busy() || checked() === "checking"}
              onClick={() => void check()}
            >
              Check
            </button>
          </Show>
          <Show when={info()?.takesKey && src()?.kind !== "env"}>
            <button type="button" class="btn btn-small" disabled={busy()} onClick={() => setEditing(!editing())}>
              {src()?.kind === "none" ? "Add key" : "Replace key"}
            </button>
          </Show>
          <Show when={src()?.kind === "engine"}>
            <button
              type="button"
              class="btn btn-small"
              disabled={busy()}
              onClick={() =>
                void act(async () => {
                  await props.keys.removeKey(props.machineId, info()!);
                  return `Removed the key for ${name()}.`;
                })
              }
            >
              Remove key
            </button>
          </Show>
          <Show when={info()?.inConfig}>
            <button type="button" class="btn btn-small" disabled={busy()} onClick={() => setConfirmRemove(true)}>
              Remove…
            </button>
          </Show>
        </span>
      </div>
      <div class="provider-sub">
        <Show when={src()}>
          <span class="provider-key-source" data-kind={src()!.kind}>
            {keySourceLabel(src()!, info()!.takesKey)}
          </span>
        </Show>
        <Show when={props.entry.baseURL}>
          <code class="provider-url">{props.entry.baseURL}</code>
        </Show>
        <Show when={src()?.kind === "inline"}>
          <span class="muted">Replace it to move the key into a private key file.</span>
        </Show>
      </div>
      <Show when={editing()}>
        <form
          class="provider-key-form"
          onSubmit={(e) => {
            e.preventDefault();
            void act(() => props.keys.replaceKey(props.machineId, info()!, value()));
          }}
        >
          <input
            type="password"
            autocomplete="off"
            value={value()}
            placeholder="New key (not shown again)"
            aria-label={`New key for ${name()}`}
            onInput={(e) => setValue(e.currentTarget.value)}
            autofocus
          />
          <button type="button" class="btn btn-small" disabled={busy()} onClick={() => void paste()}>
            Paste
          </button>
          <button
            type="button"
            class="btn btn-small"
            disabled={busy()}
            onClick={() => {
              setValue("");
              setEditing(false);
            }}
          >
            Cancel
          </button>
          <button type="submit" class="btn btn-small btn-primary" disabled={busy() || !value().trim()}>
            {busy() ? "Saving…" : "Save key"}
          </button>
        </form>
      </Show>
      <Show when={confirmRemove()}>
        <Dialog title={`Remove ${name()}?`} onClose={() => setConfirmRemove(false)}>
          <p>
            Its models disappear from every model list on this machine.{" "}
            {src()?.kind === "file"
              ? "Its key file stays where it is."
              : src()?.kind === "engine"
                ? "Its key saved in the engine is removed too."
                : ""}{" "}
            The engine's config file is saved first as a backup next to it.
          </p>
          <div class="dialog-actions">
            <button type="button" class="btn" onClick={() => setConfirmRemove(false)} autofocus>
              Cancel
            </button>
            <button
              type="button"
              class="btn btn-danger"
              disabled={busy()}
              onClick={() => {
                setConfirmRemove(false);
                void act(() => props.keys.removeProvider(props.machineId, info()!));
              }}
            >
              Remove
            </button>
          </div>
        </Dialog>
      </Show>
    </li>
  );
}

function AddProvider(props: {
  registry: ReturnType<typeof createProviderRegistry>;
  where: { machineId: string; directory: string };
  onSaved: (message: string) => void;
}): JSX.Element {
  const [mode, setMode] = createSignal<ProviderSetupMode>("api-key");
  const [provId, setProvId] = createSignal("");
  const [provName, setProvName] = createSignal("");
  const [baseURL, setBaseURL] = createSignal("");
  const [apiKey, setApiKey] = createSignal("");
  const [modelIds, setModelIds] = createSignal("");
  const [found, setFound] = createSignal<string[]>([]);
  const [busy, setBusy] = createSignal(false);
  const [note, setNote] = createSignal("");
  const [error, setError] = createSignal("");
  const endpoint = () => mode() !== "api-key";

  const applyPreset = (p: (typeof PROVIDER_PRESETS)[number]) => {
    setMode(p.mode);
    setProvId(p.id);
    setProvName(p.name);
    setBaseURL(p.baseURL ?? "");
    setFound([]);
    setError("");
    setNote(p.hint);
  };
  const discover = async () => {
    setBusy(true);
    setError("");
    setNote("");
    try {
      const res = await discoverEndpointModels(baseURL(), apiKey());
      if (!res.ok) setError(res.error ?? "The address did not answer.");
      else {
        setFound(res.models);
        if (res.models.length > 0 && !modelIds().trim()) setModelIds(res.models.slice(0, 12).join(", "));
        setNote(
          `Answered in ${res.latencyMs} ms with ${res.models.length} ${res.models.length === 1 ? "model" : "models"}.`,
        );
      }
    } finally {
      setBusy(false);
    }
  };
  const save = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const models = modelIds()
        .split(/[,\n]/)
        .map((m) => m.trim())
        .filter(Boolean);
      const res = await props.registry.configureProvider(props.where.machineId, props.where.directory, {
        id: provId(),
        name: provName(),
        mode: mode(),
        baseURL: endpoint() ? baseURL() : "",
        proxyURL: "",
        apiKey: apiKey(),
        modelIds: models.length > 0 ? models : found(),
      });
      if (!res.ok) setError(res.error ?? "The provider was not saved.");
      else {
        setApiKey("");
        props.onSaved(`Added ${provName().trim() || provId().trim()}.`);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <details class="add-provider">
      <summary>Add a provider</summary>
      <div class="segmented" role="tablist" aria-label="Kind of provider">
        <button type="button" role="tab" aria-selected={mode() === "api-key"} onClick={() => setMode("api-key")}>
          With an API key
        </button>
        <button type="button" role="tab" aria-selected={mode() === "proxy"} onClick={() => setMode("proxy")}>
          Gateway
        </button>
        <button type="button" role="tab" aria-selected={mode() === "custom"} onClick={() => setMode("custom")}>
          Local or custom
        </button>
      </div>
      <div class="row-wrap" aria-label="Quick choices">
        <For each={PROVIDER_PRESETS.filter((p) => p.mode === mode())}>
          {(p) => (
            <button type="button" class="btn btn-small" onClick={() => applyPreset(p)}>
              {p.name}
            </button>
          )}
        </For>
      </div>
      <form class="form" onSubmit={(e) => void save(e)}>
        <label class="field field-inline">
          <span>Provider id</span>
          <input value={provId()} placeholder="e.g. openrouter" onInput={(e) => setProvId(e.currentTarget.value)} />
        </label>
        <label class="field field-inline">
          <span>Name</span>
          <input
            value={provName()}
            placeholder="Shown in model lists"
            onInput={(e) => setProvName(e.currentTarget.value)}
          />
        </label>
        <Show when={endpoint()}>
          <label class="field field-inline">
            <span>Address (OpenAI-compatible)</span>
            <input
              value={baseURL()}
              placeholder="http://127.0.0.1:11434/v1"
              onInput={(e) => setBaseURL(e.currentTarget.value)}
            />
          </label>
        </Show>
        <label class="field field-inline">
          <span>API key{endpoint() ? " (if it needs one)" : ""}</span>
          <input
            type="password"
            autocomplete="off"
            value={apiKey()}
            placeholder="Not shown again after saving"
            onInput={(e) => setApiKey(e.currentTarget.value)}
          />
        </label>
        <Show when={endpoint()}>
          <label class="field field-inline">
            <span>Models (comma separated)</span>
            <input
              value={modelIds()}
              placeholder="Filled in by Find models"
              onInput={(e) => setModelIds(e.currentTarget.value)}
            />
          </label>
        </Show>
        <Show when={error()}>
          <p class="form-error" role="alert">
            {error()}
          </p>
        </Show>
        <Show when={note()}>
          <p class="muted">{note()}</p>
        </Show>
        <div class="row-wrap">
          <Show when={endpoint()}>
            <button type="button" class="btn" disabled={busy() || !baseURL().trim()} onClick={() => void discover()}>
              Find models
            </button>
          </Show>
          <button type="submit" class="btn btn-primary" disabled={busy() || !provId().trim()}>
            {busy() ? "Saving…" : "Add provider"}
          </button>
        </div>
      </form>
    </details>
  );
}

function LimitRing(props: { percent: number }): JSX.Element {
  const pct = () => Math.max(0, Math.min(100, props.percent));
  const r = 9;
  const c = 2 * Math.PI * r;
  const offset = () => c * (1 - pct() / 100);
  const tone = () =>
    pct() > 50 ? "var(--color-success)" : pct() >= 15 ? "var(--color-warning)" : "var(--color-danger)";
  return (
    <svg class="limit-ring" width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r={r} fill="none" stroke="var(--color-border)" stroke-width="2.5" />
      <circle
        cx="12"
        cy="12"
        r={r}
        fill="none"
        stroke={tone()}
        stroke-width="2.5"
        stroke-dasharray={`${c}`}
        stroke-dashoffset={`${offset()}`}
        stroke-linecap="round"
        transform="rotate(-90 12 12)"
      />
    </svg>
  );
}

function UsageFacts(props: { usage: ReturnType<typeof createUsage> }): JSX.Element {
  const t = () => props.usage.today();
  const total = () => t().tokens.input + t().tokens.cacheRead;
  const reuse = () => (total() > 0 ? Math.round((t().tokens.cacheRead / total()) * 100) : null);
  const short = (n: number) =>
    n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}K` : `${n}`;
  const meters = () => props.usage.meters().filter((m) => Number.isFinite(m.percent));
  const proxyLimits = () => (props.usage.proxy() ?? []).filter((p) => p.requestsLeft !== null || p.tokensLeft !== null);
  return (
    <div class="setting-stack">
      <dl class="usage-facts">
        <div>
          <dt>Tokens today</dt>
          <dd>{short(total() + t().tokens.output)}</dd>
        </div>
        <div>
          <dt>Reused from the prompt cache</dt>
          <dd>{reuse() === null ? "No turns yet" : `${reuse()}% of input`}</dd>
        </div>
        <div>
          <dt>Steps today</dt>
          <dd>{t().steps}</dd>
        </div>
      </dl>
      <Show when={meters().length > 0 || proxyLimits().length > 0}>
        <ul class="limit-list">
          <For each={meters()}>
            {(m) => {
              const leftPct = Math.max(0, 100 - m.percent);
              const hrs = m.resetsAt > Date.now() ? Math.ceil((m.resetsAt - Date.now()) / 3_600_000) : 0;
              return (
                <li class="limit-row">
                  <LimitRing percent={leftPct} />
                  <span>{m.label}</span>
                  <span class="muted">
                    {Math.round(leftPct)}% left{hrs > 0 ? ` · refreshes in ${hrs}h` : ""}
                  </span>
                </li>
              );
            }}
          </For>
          <For each={proxyLimits()}>
            {(p) => (
              <li class="limit-row">
                <LimitRing percent={p.requestsLeft !== null && p.requestsLeft <= 10 ? 10 : 75} />
                <span>{p.label}</span>
                <span class="muted">
                  {p.requestsLeft !== null ? `${p.requestsLeft} requests left` : ""}
                  {p.requestsLeft !== null && p.tokensLeft !== null ? " · " : ""}
                  {p.tokensLeft !== null ? `${short(p.tokensLeft)} tokens left` : ""}
                </span>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </div>
  );
}
