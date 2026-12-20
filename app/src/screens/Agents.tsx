// Agents: every agent this machine offers, as in Claude's and Antigravity's agent pages. Filter by kind (main agents
// you talk to, helpers they hand jobs to) and by where they come from (built in, yours, this project, installed).
// Each card shows its model, what it may do (and the exact rules on demand), and its recent sessions. New agent
// writes a Markdown agent file (front matter + instructions) for this project or for all your projects.

import { invoke } from "../platform/ipc";
import { createMemo, createResource, createSignal, For, Show, type JSX } from "solid-js";
import { desktop } from "../engine/platform";
import { onlineMachines } from "../engine/selectors";
import { folderName, lastActivity, sessionTitle, timeAgo } from "../engine/sessions";
import type { Engine } from "../engine/store";
import type { Nav } from "../nav";
import { Dialog } from "../ui/Dialog";
import { Glyph } from "../ui/glyphs";

export interface AgentRow {
  id: string;
  description: string;
  mode: string;
  model?: string;
  readOnly?: boolean;
  source?: string;
  permissions?: Array<{ action: string; resource: string; effect: string }>;
}

export type AgentSource = "builtin" | "personal" | "project" | "installed" | "settings";

export function agentSourceKind(source: string | undefined): AgentSource {
  const kind = (source ?? "").split(":")[0].trim();
  if (kind === "project") return "project";
  if (kind === "personal") return "personal";
  if (kind === "installed") return "installed";
  if (kind === "config") return "settings";
  return "builtin";
}

const SOURCE_LABEL: Record<AgentSource, string> = {
  builtin: "Built in",
  personal: "Yours",
  project: "This project",
  installed: "Installed",
  settings: "From settings",
};

/** Plain words for where an agent comes from. */
export function agentSourceLabel(source: string | undefined): string {
  return SOURCE_LABEL[agentSourceKind(source)];
}

/** One line on what an agent may do, from its permission rules. */
export function permissionSummary(a: Pick<AgentRow, "readOnly" | "permissions">): string {
  if (a.readOnly) return "Reads only: no edits or commands";
  const rules = a.permissions ?? [];
  if (rules.length === 0) return "Asks before acting, as set in Permissions";
  const allow = rules.filter((r) => r.effect === "allow").map((r) => r.action);
  const deny = rules.filter((r) => r.effect === "deny").map((r) => r.action);
  const parts: string[] = [];
  if (allow.includes("*")) parts.push("May do anything without asking");
  else if (allow.length) parts.push(`Without asking: ${[...new Set(allow)].join(", ")}`);
  if (deny.length) parts.push(`Never: ${[...new Set(deny)].join(", ")}`);
  return parts.join(" · ") || "Asks before acting";
}

export interface NewAgent {
  id: string;
  description: string;
  mode: "primary" | "subagent";
  model: string;
  /** read: look only; ask: asks before edits and commands; auto: edits and runs commands, asks before risky ones. */
  access: "read" | "ask" | "auto";
  instructions: string;
}

/** A safe file name for an agent ("Release notes!" → "release-notes"). */
export function agentId(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

const yamlString = (s: string) => JSON.stringify(s.replace(/\s+/g, " ").trim());

/** The agent file: front matter the engine reads (description, mode, model, permission) and the instructions. */
export function agentMarkdown(a: NewAgent): string {
  const lines = ["---", `description: ${yamlString(a.description)}`, `mode: ${a.mode}`];
  if (a.model.trim()) lines.push(`model: ${a.model.trim()}`);
  lines.push("permission:");
  if (a.access === "read") {
    lines.push("  edit: deny", "  bash: deny", "  webfetch: allow");
  } else if (a.access === "ask") {
    lines.push("  edit: ask", "  bash: ask", "  webfetch: ask");
  } else {
    lines.push(
      "  edit: allow",
      "  webfetch: allow",
      "  bash:",
      '    "*": allow',
      '    "git push*": ask',
      '    "rm -rf*": ask',
      '    "sudo *": ask',
      '    "*deploy*": ask',
    );
  }
  lines.push("---", "", a.instructions.trim(), "");
  return lines.join("\n");
}

const title = (id: string) => id.charAt(0).toUpperCase() + id.slice(1);
type KindFilter = "all" | "primary" | "subagent";

export function Agents(props: { engine: Engine; nav: Nav }): JSX.Element {
  const machineId = () => onlineMachines(props.engine)[0]?.machine.id ?? "";
  const directory = () => props.nav.project()?.directory ?? null;
  const [query, setQuery] = createSignal("");
  const [kind, setKind] = createSignal<KindFilter>("all");
  const [source, setSource] = createSignal<AgentSource | "any">("any");
  const [openRules, setOpenRules] = createSignal<string | null>(null);
  const [creating, setCreating] = createSignal(false);
  const [agents, { refetch }] = createResource(
    () => (machineId() ? { id: machineId(), dir: directory() } : null),
    async ({ id, dir }): Promise<AgentRow[]> => {
      if (desktop() && props.engine.driver(id).kind === "native") {
        return invoke<AgentRow[]>("native_engine_agents", { directory: dir });
      }
      const res = await props.engine.client(id).agent.list({ location: dir ? { directory: dir } : undefined });
      // Internal agents (compaction, titles, summaries) are hidden by the engine and stay out of this list.
      return res.data
        .filter((a) => !(a as { hidden?: boolean }).hidden)
        .map((a) => ({
          id: a.id,
          description: a.description ?? "",
          mode: (a as { mode?: string }).mode ?? "primary",
        }));
    },
  );
  const recent = createMemo(() => {
    const byAgent = new Map<string, Array<{ id: string; title: string; at: number }>>();
    const all = props.engine.state.sessions[machineId()] ?? {};
    for (const s of Object.values(all)) {
      if (!s.agent || s.parentID) continue;
      const list = byAgent.get(s.agent) ?? [];
      list.push({ id: s.id, title: sessionTitle(s), at: lastActivity(s) });
      byAgent.set(s.agent, list);
    }
    for (const list of byAgent.values()) list.sort((a, b) => b.at - a.at);
    return byAgent;
  });
  const sourcesPresent = createMemo(() => [...new Set((agents() ?? []).map((a) => agentSourceKind(a.source)))]);
  const shown = createMemo(() => {
    const q = query().trim().toLowerCase();
    return (agents() ?? []).filter((a) => {
      if (kind() === "primary" && a.mode === "subagent") return false;
      if (kind() === "subagent" && a.mode !== "subagent") return false;
      if (source() !== "any" && agentSourceKind(a.source) !== source()) return false;
      return !q || `${a.id} ${a.description} ${a.model ?? ""}`.toLowerCase().includes(q);
    });
  });
  const primary = () => shown().filter((a) => a.mode !== "subagent");
  const helpers = () => shown().filter((a) => a.mode === "subagent");
  const usage = (id: string) => recent().get(id)?.length ?? 0;

  const card = (a: AgentRow) => {
    const runs = () => recent().get(a.id) ?? [];
    return (
      <li class="agent-card">
        <div class="agent-card-head">
          <span class="project-icon" aria-hidden="true">
            <Glyph name={a.mode === "subagent" ? "branch" : "spark"} size={16} />
          </span>
          <div class="agent-card-titles">
            <h3 class="agent-name">{title(a.id)}</h3>
            <span class="muted agent-sub">
              {agentSourceLabel(a.source)}
              {a.mode === "subagent" ? " · helper" : a.mode === "all" ? " · main or helper" : ""}
              {usage(a.id) ? ` · ${usage(a.id)} ${usage(a.id) === 1 ? "session" : "sessions"}` : ""}
            </span>
          </div>
          <Show when={a.readOnly}>
            <span class="chip">Reads only</span>
          </Show>
        </div>
        <p class="agent-desc">{a.description || "No description."}</p>
        <dl class="agent-facts">
          <dt>Model</dt>
          <dd>{a.model || "Session's model"}</dd>
          <dt>May do</dt>
          <dd>{permissionSummary(a)}</dd>
        </dl>
        <Show when={(a.permissions ?? []).length > 0}>
          <button
            type="button"
            class="link-button"
            aria-expanded={openRules() === a.id}
            onClick={() => setOpenRules((v) => (v === a.id ? null : a.id))}
          >
            {openRules() === a.id ? "Hide the rules" : `See the ${(a.permissions ?? []).length} rules`}
          </button>
          <Show when={openRules() === a.id}>
            <table class="agent-rules">
              <thead>
                <tr>
                  <th>Action</th>
                  <th>On</th>
                  <th>Then</th>
                </tr>
              </thead>
              <tbody>
                <For each={a.permissions ?? []}>
                  {(r) => (
                    <tr>
                      <td>{r.action}</td>
                      <td>
                        <code>{r.resource}</code>
                      </td>
                      <td data-effect={r.effect}>
                        {r.effect === "allow" ? "Allowed" : r.effect === "deny" ? "Never" : "Asks"}
                      </td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </Show>
        </Show>
        <Show when={runs().length > 0}>
          <ul class="agent-runs" aria-label={`Recent sessions with ${title(a.id)}`}>
            <For each={runs().slice(0, 3)}>
              {(r) => (
                <li>
                  <button
                    type="button"
                    class="link-button"
                    onClick={() => props.nav.openSession({ machineId: machineId(), sessionID: r.id })}
                  >
                    {r.title}
                  </button>
                  <span class="muted"> · {timeAgo(r.at)}</span>
                </li>
              )}
            </For>
          </ul>
        </Show>
        <Show when={a.mode !== "subagent"}>
          <div class="agent-actions">
            <button
              type="button"
              class="btn btn-small"
              onClick={() => props.nav.newSession(props.nav.project() ?? undefined, a.id)}
            >
              <Glyph name="plus" size={13} /> Start a session
            </button>
          </div>
        </Show>
      </li>
    );
  };

  return (
    <section class="screen agents-screen" aria-labelledby="agents-title">
      <header class="screen-head">
        <div>
          <h1 id="agents-title" class="screen-title">
            Agents
          </h1>
          <p class="settings-lead">
            Who does the work: main agents you talk to, and helpers they hand jobs to.
            <Show when={directory()}> Includes {folderName(directory()!)}'s own agents.</Show>
          </p>
        </div>
        <div class="screen-head-actions">
          <button type="button" class="btn btn-primary" disabled={!machineId()} onClick={() => setCreating(true)}>
            New agent
          </button>
        </div>
      </header>
      <div class="conn-toolbar">
        <input
          class="search-input"
          type="search"
          placeholder="Find an agent"
          aria-label="Find an agent"
          value={query()}
          onInput={(e) => setQuery(e.currentTarget.value)}
        />
        <div class="segmented" role="radiogroup" aria-label="Kind of agent">
          <For
            each={
              [
                ["all", "All"],
                ["primary", "Main"],
                ["subagent", "Helpers"],
              ] as const
            }
          >
            {([id, label]) => (
              <button type="button" role="radio" aria-checked={kind() === id} onClick={() => setKind(id)}>
                {label}
              </button>
            )}
          </For>
        </div>
        <select
          class="select-pill"
          aria-label="Where agents come from"
          value={source()}
          onChange={(e) => setSource(e.currentTarget.value as AgentSource | "any")}
        >
          <option value="any">From anywhere</option>
          <For each={sourcesPresent()}>{(s) => <option value={s}>{SOURCE_LABEL[s]}</option>}</For>
        </select>
      </div>
      <Show when={machineId()} fallback={<p class="empty-note">Connect a machine to see its agents.</p>}>
        <Show when={!agents.loading} fallback={<p class="muted">Loading agents…</p>}>
          <Show
            when={!agents.error}
            fallback={
              <p class="form-error" role="alert">
                The agents could not be loaded. Check that the machine is connected, then try again.
              </p>
            }
          >
            <Show when={primary().length > 0}>
              <h2 class="settings-group-title">Main agents</h2>
              <ul class="agent-grid">
                <For each={primary()}>{card}</For>
              </ul>
            </Show>
            <Show when={helpers().length > 0}>
              <h2 class="settings-group-title">Helpers</h2>
              <ul class="agent-grid">
                <For each={helpers()}>{card}</For>
              </ul>
            </Show>
            <Show when={shown().length === 0}>
              <p class="empty-note">No agents match.</p>
            </Show>
          </Show>
        </Show>
      </Show>
      <Show when={creating()}>
        <NewAgentDialog
          engine={props.engine}
          machineId={machineId()}
          project={directory()}
          taken={(agents() ?? []).map((a) => a.id)}
          onClose={() => setCreating(false)}
          onSaved={() => {
            setCreating(false);
            void refetch();
          }}
        />
      </Show>
    </section>
  );
}

function NewAgentDialog(props: {
  engine: Engine;
  machineId: string;
  project: string | null;
  taken: string[];
  onClose: () => void;
  onSaved: () => void;
}): JSX.Element {
  const [name, setName] = createSignal("");
  const [description, setDescription] = createSignal("");
  const [mode, setMode] = createSignal<NewAgent["mode"]>("primary");
  const [model, setModel] = createSignal("");
  const [access, setAccess] = createSignal<NewAgent["access"]>("ask");
  const [instructions, setInstructions] = createSignal("");
  // eslint-disable-next-line solid/reactivity -- the starting place only
  const [where, setWhere] = createSignal<"project" | "personal">(props.project ? "project" : "personal");
  const [error, setError] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const id = () => agentId(name());

  const save = async (e: Event) => {
    e.preventDefault();
    setError("");
    if (!id()) return setError("Give the agent a name.");
    if (props.taken.includes(id())) return setError(`There is already an agent called "${id()}". Pick another name.`);
    if (!description().trim()) return setError("Say in one line what the agent is for; it helps pick the right one.");
    if (!instructions().trim()) return setError("Write the agent's instructions.");
    setSaving(true);
    try {
      const c = props.engine.client(props.machineId);
      const dir = where() === "project" && props.project ? props.project : await props.engine.homeDir(props.machineId);
      await c.experimental.file.write({
        location: { directory: dir },
        path: `.random/agents/${id()}.md`,
        payload: new TextEncoder().encode(
          agentMarkdown({
            id: id(),
            description: description(),
            mode: mode(),
            model: model(),
            access: access(),
            instructions: instructions(),
          }),
        ),
      });
      props.onSaved();
    } catch (err) {
      setError(`The agent could not be saved: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog title="New agent" wide onClose={() => props.onClose()}>
      <form class="form" onSubmit={(e) => void save(e)}>
        <label class="field">
          <span>Name</span>
          <input class="search-input" value={name()} onInput={(e) => setName(e.currentTarget.value)} autofocus />
          <Show when={id()}>
            <span class="muted">Saved as {id()}</span>
          </Show>
        </label>
        <label class="field">
          <span>What it is for (one line)</span>
          <input
            class="search-input"
            value={description()}
            placeholder="Reviews pull requests for security problems"
            onInput={(e) => setDescription(e.currentTarget.value)}
          />
        </label>
        <div class="field">
          <span>Kind</span>
          <div class="segmented" role="radiogroup" aria-label="Kind">
            <button type="button" role="radio" aria-checked={mode() === "primary"} onClick={() => setMode("primary")}>
              Main agent
            </button>
            <button type="button" role="radio" aria-checked={mode() === "subagent"} onClick={() => setMode("subagent")}>
              Helper
            </button>
          </div>
        </div>
        <div class="field">
          <span>What it may do</span>
          <div class="segmented" role="radiogroup" aria-label="What it may do">
            <button type="button" role="radio" aria-checked={access() === "read"} onClick={() => setAccess("read")}>
              Read only
            </button>
            <button type="button" role="radio" aria-checked={access() === "ask"} onClick={() => setAccess("ask")}>
              Ask first
            </button>
            <button type="button" role="radio" aria-checked={access() === "auto"} onClick={() => setAccess("auto")}>
              Work on its own
            </button>
          </div>
          <span class="muted">
            {access() === "read"
              ? "Looks at files and the web; never edits or runs commands."
              : access() === "ask"
                ? "Asks you before every edit and command."
                : "Edits and runs commands; still asks before push, delete, sudo and deploys."}
          </span>
        </div>
        <label class="field">
          <span>Model (optional)</span>
          <input
            class="search-input"
            value={model()}
            placeholder="provider/model, empty = the session's model"
            onInput={(e) => setModel(e.currentTarget.value)}
          />
        </label>
        <label class="field">
          <span>Instructions</span>
          <textarea
            class="search-input"
            rows={8}
            value={instructions()}
            placeholder="You review code changes for security problems. Look for…"
            onInput={(e) => setInstructions(e.currentTarget.value)}
          />
        </label>
        <div class="field">
          <span>Where</span>
          <div class="segmented" role="radiogroup" aria-label="Where">
            <button
              type="button"
              role="radio"
              aria-checked={where() === "project"}
              disabled={!props.project}
              onClick={() => setWhere("project")}
            >
              {props.project ? `This project (${folderName(props.project)})` : "This project"}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={where() === "personal"}
              onClick={() => setWhere("personal")}
            >
              All my projects
            </button>
          </div>
        </div>
        <Show when={error()}>
          <p class="form-error" role="alert">
            {error()}
          </p>
        </Show>
        <div class="dialog-actions">
          <button type="button" class="btn" onClick={() => props.onClose()}>
            Cancel
          </button>
          <button type="submit" class="btn btn-primary" disabled={saving()}>
            {saving() ? "Saving…" : "Create agent"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
