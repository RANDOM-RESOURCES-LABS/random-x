// Settings → Engine & safety: how the built-in engine keeps long sessions in its window (compaction), which
// network hosts and folders agent commands may touch (the egress gateway and its sandbox), files agents
// currently hold, and where activity traces go. All of it lives on this computer (`~/.random/*.json`).

import { invoke } from "../platform/ipc";
import { createMemo, createResource, createSignal, For, onCleanup, Show, type JSX } from "solid-js";
import { createChoices } from "../engine/choices";
import { desktop } from "../engine/platform";
import { onlineMachines } from "../engine/selectors";
import type { Engine } from "../engine/store";
import { ModelPicker } from "../ui/ModelSelect";
import { Glyph } from "../ui/glyphs";
import { SettingGroup, SettingRow, Switch } from "../ui/SettingRow";

interface EngineSettingsDto {
  autoCompact: boolean;
  backgroundCompact: boolean;
  precompactAtPercent: number;
  compactAtPercent: number;
  maxSteps: number;
  defaultContext: number;
  /** "provider/model" for quick helper calls; "" = the default model. */
  helperModel: string;
}

type NetMode = "deny" | "allowlist" | "open";

interface GatewayConfigDto {
  version: number;
  network: { mode: NetMode; allow: string[]; deny: string[] };
  subagentNetwork: NetMode;
  filesystem: { denyRead: string[]; extraWritable: string[] };
  exec: { sandbox: "os" | "container" | "off"; timeoutSecs: number; maxOutputBytes: number; containerImage?: string };
  projects: Record<string, { allow: string[] }>;
}

interface GatewayInfo {
  config: GatewayConfigDto;
  enforcement: "seatbelt" | "bubblewrap" | "container" | "advisory";
  defaults: { allow: string[]; denyRead: string[] };
}

interface EgressRecord {
  at: number;
  sessionId: string;
  host: string;
  port: number;
  allowed: boolean;
  reason: string;
}

interface LeaseInfo {
  path: string;
  owner: string;
  pid: number;
  expiresAt: number;
}

const ENFORCEMENT_TEXT: Record<GatewayInfo["enforcement"], string> = {
  seatbelt:
    "On: macOS sandbox. Commands can only reach the network through the gateway and only write inside the project, temp and package caches.",
  bubblewrap:
    "On: Linux sandbox (bubblewrap). Commands have no network of their own; the gateway is their only way out.",
  container:
    "On: a throwaway Docker container per command. It has no network of its own (only the gateway) and sees only the project folder.",
  advisory:
    "Limited: this computer has no sandbox tool (on Linux install bubblewrap and socat). Commands get the gateway as their proxy, but a command could ignore it.",
};

function HostList(props: {
  id: string;
  title: string;
  description: string;
  items: string[];
  placeholder: string;
  onChange: (next: string[]) => void;
  onReset?: () => void;
}): JSX.Element {
  const [value, setValue] = createSignal("");
  const add = () => {
    const v = value().trim().toLowerCase();
    if (!v || props.items.includes(v)) return;
    props.onChange([...props.items, v]);
    setValue("");
  };
  return (
    <SettingRow
      id={props.id}
      title={props.title}
      description={props.description}
      below={
        <div class="host-list">
          <ul class="host-chips">
            <For each={props.items}>
              {(h) => (
                <li class="host-chip">
                  <span>{h}</span>
                  <button
                    type="button"
                    class="icon-btn"
                    aria-label={`Remove ${h}`}
                    onClick={() => props.onChange(props.items.filter((x) => x !== h))}
                  >
                    <Glyph name="close" size={12} />
                  </button>
                </li>
              )}
            </For>
          </ul>
          <form
            class="host-add"
            onSubmit={(e) => {
              e.preventDefault();
              add();
            }}
          >
            <input
              class="input"
              value={value()}
              placeholder={props.placeholder}
              aria-label={`Add to ${props.title}`}
              onInput={(e) => setValue(e.currentTarget.value)}
            />
            <button type="submit" class="btn btn-small" disabled={!value().trim()}>
              Add
            </button>
            <Show when={props.onReset}>
              <button type="button" class="btn btn-small btn-ghost" onClick={() => props.onReset?.()}>
                Reset to the usual list
              </button>
            </Show>
          </form>
        </div>
      }
    >
      <span class="muted">{props.items.length}</span>
    </SettingRow>
  );
}

export function EngineSettingsSection(props: { engine: Engine }): JSX.Element {
  const available = desktop();
  const first = () => onlineMachines(props.engine)[0]?.machine.id ?? "";
  const [home] = createResource(first, (id) => (id ? props.engine.homeDir(id).catch(() => "") : ""));
  const where = createMemo(() => (first() && home() ? { machineId: first(), directory: home()! } : null));
  // eslint-disable-next-line solid/reactivity -- the engine lives as long as the app
  const choices = createChoices(props.engine, where);
  const [msg, setMsg] = createSignal("");
  const [err, setErr] = createSignal("");
  const [engine, { mutate: setEngine }] = createResource(() =>
    available ? invoke<EngineSettingsDto>("native_engine_settings_get") : Promise.resolve(null),
  );
  const [gw, { refetch: refetchGw }] = createResource(() =>
    available ? invoke<GatewayInfo>("native_engine_gateway_get", { directory: null }) : Promise.resolve(null),
  );
  const [recent, { refetch: refetchRecent }] = createResource(() =>
    available ? invoke<EgressRecord[]>("native_engine_gateway_recent") : Promise.resolve([] as EgressRecord[]),
  );
  const [locks, { refetch: refetchLocks }] = createResource(() =>
    available ? invoke<LeaseInfo[]>("native_engine_locks") : Promise.resolve([] as LeaseInfo[]),
  );
  const [telemetry, { mutate: setTelemetry }] = createResource(() =>
    available
      ? invoke<{ otlpEndpoint?: string | null; headers: Record<string, string> }>("native_engine_telemetry_get")
      : Promise.resolve(null),
  );
  const timer = setInterval(() => {
    if (!available) return;
    void refetchRecent();
    void refetchLocks();
  }, 4000);
  onCleanup(() => clearInterval(timer));

  const saveEngine = async (patch: Partial<EngineSettingsDto>) => {
    const cur = engine();
    if (!cur) return;
    setErr("");
    try {
      setEngine(await invoke<EngineSettingsDto>("native_engine_settings_set", { settings: { ...cur, ...patch } }));
    } catch (e) {
      setErr(String(e));
    }
  };
  const saveGateway = async (fn: (c: GatewayConfigDto) => GatewayConfigDto) => {
    const cur = gw()?.config;
    if (!cur) return;
    setErr("");
    setMsg("");
    try {
      await invoke("native_engine_gateway_set", { config: fn(structuredClone(cur)) });
      await refetchGw();
      setMsg("Saved. Commands that start from now on use the new rules.");
    } catch (e) {
      setErr(String(e));
    }
  };
  const [endpoint, setEndpoint] = createSignal<string | null>(null);

  return (
    <div class="settings-section">
      <h1 class="settings-title">Engine &amp; safety</h1>
      <Show when={!available}>
        <p class="muted">These settings belong to the built-in engine on the desktop app.</p>
      </Show>
      <Show when={err()}>
        <p class="form-error" role="alert">
          {err()}
        </p>
      </Show>
      <Show when={msg()}>
        <p class="muted" role="status">
          {msg()}
        </p>
      </Show>

      <SettingGroup title="Helper model">
        <SettingRow
          id="engine-helper-model"
          title="Helper model"
          description="A fast, cheap model for small jobs: next-prompt suggestions, commit messages and code completions in the editor."
        >
          <ModelPicker
            models={choices.models()}
            providers={choices.providers()}
            value={engine()?.helperModel ?? ""}
            autoLabel="Same as the default model"
            disabled={!engine()}
            onChange={(helperModel) => void saveEngine({ helperModel })}
          />
        </SettingRow>
      </SettingGroup>

      <SettingGroup title="Long sessions">
        <SettingRow
          id="engine-auto-compact"
          title="Compact long sessions by themselves"
          description="When the conversation nears the model's limit, earlier turns are replaced by a written checkpoint (objective, decisions, done, next steps, files). The full history stays on screen."
        >
          <Switch
            checked={engine()?.autoCompact ?? true}
            onChange={(autoCompact) => void saveEngine({ autoCompact })}
            label="Compact long sessions by themselves"
            disabled={!engine()}
          />
        </SettingRow>
        <SettingRow
          id="engine-background-compact"
          title="Prepare the checkpoint early"
          description="Writes the checkpoint in the background while the agent keeps working, so compacting is instant when it is due. Uses a little more of your model allowance."
        >
          <Switch
            checked={engine()?.backgroundCompact ?? true}
            onChange={(backgroundCompact) => void saveEngine({ backgroundCompact })}
            label="Prepare the checkpoint early"
            disabled={!engine()}
          />
        </SettingRow>
        <SettingRow id="engine-compact-at" title="Compact at" description="How full the model's window gets first.">
          <select
            class="select-pill"
            aria-label="Compact at"
            disabled={!engine()}
            value={String(engine()?.compactAtPercent ?? 85)}
            onChange={(e) => void saveEngine({ compactAtPercent: Number(e.currentTarget.value) })}
          >
            <For each={[70, 75, 80, 85, 90, 95]}>{(n) => <option value={String(n)}>{n} %</option>}</For>
          </select>
        </SettingRow>
        <SettingRow
          id="engine-prepare-at"
          title="Start preparing at"
          description="When the early checkpoint is written."
        >
          <select
            class="select-pill"
            aria-label="Start preparing at"
            disabled={!engine()}
            value={String(engine()?.precompactAtPercent ?? 65)}
            onChange={(e) => void saveEngine({ precompactAtPercent: Number(e.currentTarget.value) })}
          >
            <For each={[50, 55, 60, 65, 70, 75, 80]}>{(n) => <option value={String(n)}>{n} %</option>}</For>
          </select>
        </SettingRow>
        <SettingRow
          id="engine-max-steps"
          title="Steps per turn"
          description="The most tool steps one turn may take before it stops and asks you to continue."
        >
          <select
            class="select-pill"
            aria-label="Steps per turn"
            disabled={!engine()}
            value={String(engine()?.maxSteps ?? 200)}
            onChange={(e) => void saveEngine({ maxSteps: Number(e.currentTarget.value) })}
          >
            <For each={[50, 100, 200, 400, 1000]}>{(n) => <option value={String(n)}>{n}</option>}</For>
          </select>
        </SettingRow>
      </SettingGroup>

      <SettingGroup title="Network and sandbox">
        <SettingRow
          id="gateway-status"
          title="Sandbox on this computer"
          description={gw() ? ENFORCEMENT_TEXT[gw()!.enforcement] : ""}
        >
          <span class="chip" data-tone={gw()?.enforcement === "advisory" ? "warning" : "success"}>
            {gw()?.enforcement === "advisory" ? "Limited" : gw() ? "On" : "…"}
          </span>
        </SettingRow>
        <SettingRow
          id="gateway-network"
          title="Network for agent commands"
          description="Only allowed sites (recommended): package registries and git hosts below, plus sites you allow per project. Every request is checked and logged."
        >
          <div class="segmented" role="radiogroup" aria-label="Network for agent commands">
            <For
              each={
                [
                  ["allowlist", "Allowed sites"],
                  ["deny", "None"],
                  ["open", "Any site"],
                ] as const
              }
            >
              {([v, label]) => (
                <button
                  type="button"
                  role="radio"
                  aria-checked={gw()?.config.network.mode === v}
                  disabled={!gw()}
                  onClick={() => void saveGateway((c) => ({ ...c, network: { ...c.network, mode: v } }))}
                >
                  {label}
                </button>
              )}
            </For>
          </div>
        </SettingRow>
        <SettingRow
          id="gateway-subagents"
          title="Network for helper agents"
          description="Helpers work from a short brief; they usually need no network."
        >
          <div class="segmented" role="radiogroup" aria-label="Network for helper agents">
            <For
              each={
                [
                  ["deny", "None"],
                  ["allowlist", "Allowed sites"],
                ] as const
              }
            >
              {([v, label]) => (
                <button
                  type="button"
                  role="radio"
                  aria-checked={gw()?.config.subagentNetwork === v}
                  disabled={!gw()}
                  onClick={() => void saveGateway((c) => ({ ...c, subagentNetwork: v }))}
                >
                  {label}
                </button>
              )}
            </For>
          </div>
        </SettingRow>
        <HostList
          id="gateway-allow"
          title="Allowed sites"
          description="Exact names (github.com) or every subdomain (*.example.com). Add :port to limit a port."
          items={gw()?.config.network.allow ?? []}
          placeholder="api.example.com"
          onChange={(allow) => void saveGateway((c) => ({ ...c, network: { ...c.network, allow } }))}
          onReset={() =>
            void saveGateway((c) => ({ ...c, network: { ...c.network, allow: [...(gw()?.defaults.allow ?? [])] } }))
          }
        />
        <HostList
          id="gateway-deny"
          title="Always blocked"
          description="Blocked even when the network is open."
          items={gw()?.config.network.deny ?? []}
          placeholder="tracker.example.com"
          onChange={(deny) => void saveGateway((c) => ({ ...c, network: { ...c.network, deny } }))}
        />
        <HostList
          id="gateway-secret-folders"
          title="Folders commands can never read"
          description="Keys and sign-ins. ~ means your home folder."
          items={gw()?.config.filesystem.denyRead ?? []}
          placeholder="~/.config/my-cloud"
          onChange={(denyRead) => void saveGateway((c) => ({ ...c, filesystem: { ...c.filesystem, denyRead } }))}
        />
        <SettingRow
          id="gateway-sandbox"
          title="Where agent commands run"
          description="Container needs Docker on this computer (without it, commands use this computer's sandbox). Off is only for debugging a tool that cannot run sandboxed; the network gateway still applies."
        >
          <select
            class="select-pill"
            aria-label="Where agent commands run"
            disabled={!gw()}
            value={gw()?.config.exec.sandbox ?? "os"}
            onChange={(e) => {
              const sandbox = e.currentTarget.value as GatewayConfigDto["exec"]["sandbox"];
              void saveGateway((c) => ({ ...c, exec: { ...c.exec, sandbox } }));
            }}
          >
            <option value="os">This computer's sandbox</option>
            <option value="container">Container (Docker)</option>
            <option value="off">Off</option>
          </select>
        </SettingRow>
        <SettingRow
          id="gateway-timeout"
          title="Time limit per command"
          description="A command is stopped after this long."
        >
          <select
            class="select-pill"
            aria-label="Time limit per command"
            disabled={!gw()}
            value={String(gw()?.config.exec.timeoutSecs ?? 120)}
            onChange={(e) => {
              const timeoutSecs = Number(e.currentTarget.value);
              void saveGateway((c) => ({ ...c, exec: { ...c.exec, timeoutSecs } }));
            }}
          >
            <For each={[30, 60, 120, 300, 600, 1800]}>
              {(n) => <option value={String(n)}>{n < 60 ? `${n} seconds` : `${n / 60} minutes`}</option>}
            </For>
          </select>
        </SettingRow>
        <SettingRow
          id="gateway-projects"
          title="Sites allowed for one project"
          description="Added from a blocked-request notice in a session."
          below={
            <Show when={Object.keys(gw()?.config.projects ?? {}).length > 0} fallback={<p class="muted">None yet.</p>}>
              <ul class="project-grants">
                <For each={Object.entries(gw()?.config.projects ?? {})}>
                  {([dir, grant]) => (
                    <li>
                      <strong>{dir.split("/").pop()}</strong> <span class="muted">{dir}</span>
                      <ul class="host-chips">
                        <For each={grant.allow}>
                          {(h) => (
                            <li class="host-chip">
                              <span>{h}</span>
                              <button
                                type="button"
                                class="icon-btn"
                                aria-label={`Remove ${h} from ${dir}`}
                                onClick={() =>
                                  void saveGateway((c) => {
                                    const left = (c.projects[dir]?.allow ?? []).filter((x) => x !== h);
                                    if (left.length) c.projects[dir] = { allow: left };
                                    else delete c.projects[dir];
                                    return c;
                                  })
                                }
                              >
                                <Glyph name="close" size={12} />
                              </button>
                            </li>
                          )}
                        </For>
                      </ul>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          }
        >
          <span />
        </SettingRow>
        <SettingRow
          id="gateway-recent"
          title="Recent network requests"
          description="What agent commands tried to reach, newest first."
          below={
            <Show when={(recent() ?? []).length > 0} fallback={<p class="muted">Nothing yet.</p>}>
              <ul class="egress-list">
                <For each={[...(recent() ?? [])].reverse().slice(0, 25)}>
                  {(r) => (
                    <li data-allowed={r.allowed ? "true" : "false"}>
                      <Glyph name={r.allowed ? "check" : "stop"} size={12} />
                      <span class="egress-host">
                        {r.host}:{r.port}
                      </span>
                      <span class="muted">{r.allowed ? "allowed" : r.reason}</span>
                      <span class="muted">{new Date(r.at).toLocaleTimeString()}</span>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          }
        >
          <button type="button" class="btn btn-small" onClick={() => void refetchRecent()}>
            Refresh
          </button>
        </SettingRow>
      </SettingGroup>

      <SettingGroup title="Agents working at the same time">
        <SettingRow
          id="engine-locks"
          title="Files being changed now"
          description="An agent holds a file while it changes it, so two agents (or you and an agent) never write the same file at once. Saving from the editor waits for it."
          below={
            <Show when={(locks() ?? []).length > 0} fallback={<p class="muted">No file is held right now.</p>}>
              <ul class="egress-list">
                <For each={locks()}>
                  {(l) => (
                    <li>
                      <Glyph name="file" size={12} />
                      <span class="egress-host">{l.path}</span>
                      <span class="muted">{l.owner}</span>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          }
        >
          <span />
        </SettingRow>
      </SettingGroup>

      <SettingGroup title="Activity traces">
        <SettingRow
          id="engine-otlp"
          title="Send traces to a collector"
          description="Every turn, model call and tool step is recorded (time and token counts, never your text) in ~/.random/traces. Give an OpenTelemetry collector address (for example http://localhost:4318) to also send them there."
          below={
            <form
              class="host-add"
              onSubmit={(e) => {
                e.preventDefault();
                const value = (endpoint() ?? telemetry()?.otlpEndpoint ?? "").trim();
                const next = { otlpEndpoint: value || null, headers: telemetry()?.headers ?? {} };
                void invoke("native_engine_telemetry_set", { config: next })
                  .then(() => {
                    setTelemetry(next);
                    setMsg(value ? `Traces also go to ${value}.` : "Traces stay on this computer.");
                  })
                  .catch((e2) => setErr(String(e2)));
              }}
            >
              <input
                class="input"
                aria-label="Collector address"
                placeholder="http://localhost:4318"
                value={endpoint() ?? telemetry()?.otlpEndpoint ?? ""}
                onInput={(e) => setEndpoint(e.currentTarget.value)}
              />
              <button type="submit" class="btn btn-small" disabled={!telemetry()}>
                Save
              </button>
            </form>
          }
        >
          <span class="chip">{telemetry()?.otlpEndpoint ? "Sending" : "On this computer"}</span>
        </SettingRow>
      </SettingGroup>
    </div>
  );
}
