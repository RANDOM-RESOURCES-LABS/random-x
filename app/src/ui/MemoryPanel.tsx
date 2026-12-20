// Memory: the facts the agent keeps between sessions (one per entry), for this project and everywhere.
// The person can read, add, change and delete them; the agent saves them with its memory tool.

import { createResource, createSignal, For, Show, type JSX } from "solid-js";
import { Glyph } from "./glyphs";
import { Markdown } from "./Markdown";
import {
  KIND_LABEL,
  MEMORY_KINDS,
  titleOf,
  validateEntry,
  type MemoryEntry,
  type MemoryKind,
  type MemoryScope,
  type MemoryStore,
} from "../engine/memory";

type Filter = "all" | MemoryScope;

interface Draft {
  original?: { scope: MemoryScope; name: string };
  scope: MemoryScope;
  name: string;
  description: string;
  type: MemoryKind;
  body: string;
}

const EMPTY: Draft = { scope: "project", name: "", description: "", type: "project", body: "" };

export function MemoryPanel(props: {
  store: MemoryStore;
  /** False when the session has no project folder: only memory "everywhere" can be kept. */
  hasProject: boolean;
  /** Which memory lists the agent read in this session's latest turn (null: not known for this engine). */
  loaded: { project: boolean; global: boolean } | null;
}): JSX.Element {
  const [filter, setFilter] = createSignal<Filter>("all");
  const [draft, setDraft] = createSignal<Draft | null>(null);
  const [confirmDelete, setConfirmDelete] = createSignal<MemoryEntry | null>(null);
  const [error, setError] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const [entries, { refetch }] = createResource(() => props.store.list());

  const shown = () => (entries() ?? []).filter((e) => filter() === "all" || e.scope === filter());
  const loadedText = () => {
    const l = props.loaded;
    if (!l) return "";
    const parts = [l.project ? "this project's list" : "", l.global ? "the everywhere list" : ""].filter(Boolean);
    return parts.length
      ? `Read by the agent in this session's last turn: ${parts.join(" and ")}.`
      : "Not read yet in this session — it is read when the next turn starts.";
  };

  const save = async () => {
    const d = draft();
    if (!d) return;
    const problem = validateEntry(d);
    if (problem) {
      setError(problem);
      return;
    }
    setSaving(true);
    setError("");
    try {
      if (d.original && (d.original.scope !== d.scope || d.original.name !== d.name)) {
        await props.store.remove(d.original.scope, d.original.name);
      }
      await props.store.save(d);
      setDraft(null);
      void refetch();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const remove = async (e: MemoryEntry) => {
    setError("");
    try {
      await props.store.remove(e.scope, e.name);
      setConfirmDelete(null);
      void refetch();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const patch = (p: Partial<Draft>) => setDraft((d) => (d ? { ...d, ...p } : d));

  return (
    <div class="memory-panel">
      <p class="muted">
        Facts the agent keeps between sessions, one per entry. Each folder's list is read at the start of every turn;
        the agent opens an entry when it is relevant. Secrets are never kept.
      </p>
      <div class="memory-toolbar">
        <div class="segmented" role="radiogroup" aria-label="Which memory">
          <For
            each={
              [
                ["all", "All"],
                ["project", "This project"],
                ["global", "Everywhere"],
              ] as const
            }
          >
            {([v, label]) => (
              <button type="button" role="radio" aria-checked={filter() === v} onClick={() => setFilter(v)}>
                {label}
              </button>
            )}
          </For>
        </div>
        <button
          type="button"
          class="btn btn-small btn-primary"
          onClick={() => {
            setError("");
            setDraft({ ...EMPTY, scope: props.hasProject ? "project" : "global" });
          }}
        >
          <Glyph name="plus" size={14} /> Add
        </button>
      </div>

      <Show when={draft()}>
        {(d) => (
          <form
            class="memory-form"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <label class="field">
              <span>Name</span>
              <input
                class="input"
                value={d().name}
                placeholder="prefers-small-commits"
                onInput={(e) => patch({ name: e.currentTarget.value })}
              />
            </label>
            <label class="field">
              <span>What it is about (one line)</span>
              <input
                class="input"
                value={d().description}
                placeholder="Keep commits small and focused"
                onInput={(e) => patch({ description: e.currentTarget.value })}
              />
            </label>
            <div class="memory-form-row">
              <label class="field">
                <span>Kind</span>
                <select
                  class="select-pill"
                  value={d().type}
                  onChange={(e) => patch({ type: e.currentTarget.value as MemoryKind })}
                >
                  <For each={MEMORY_KINDS}>{(k) => <option value={k}>{KIND_LABEL[k]}</option>}</For>
                </select>
              </label>
              <label class="field">
                <span>Where</span>
                <select
                  class="select-pill"
                  value={d().scope}
                  onChange={(e) => patch({ scope: e.currentTarget.value as MemoryScope })}
                >
                  <Show when={props.hasProject}>
                    <option value="project">This project</option>
                  </Show>
                  <option value="global">Everywhere</option>
                </select>
              </label>
            </div>
            <label class="field">
              <span>The fact</span>
              <textarea
                class="modal-doc-editor memory-body-input"
                value={d().body}
                placeholder={
                  "One change per commit.\n**Why:** easier to review.\n**How to apply:** split unrelated edits."
                }
                onInput={(e) => patch({ body: e.currentTarget.value })}
              />
            </label>
            <div class="dialog-actions">
              <button type="button" class="btn" onClick={() => setDraft(null)}>
                Cancel
              </button>
              <button type="submit" class="btn btn-primary" disabled={saving()}>
                {saving() ? "Saving…" : "Save"}
              </button>
            </div>
          </form>
        )}
      </Show>

      <Show when={error()}>
        <p class="form-error" role="alert">
          {error()}
        </p>
      </Show>

      <Show when={entries.loading}>
        <p class="muted">Loading…</p>
      </Show>
      <Show when={!entries.loading && shown().length === 0 && !draft()}>
        <p class="muted">Nothing kept yet. Add a fact, or tell the agent "remember that…" and it will save one.</p>
      </Show>
      <ul class="memory-list">
        <For each={shown()}>
          {(e) => (
            <li class="memory-item">
              <details>
                <summary>
                  <span class="memory-item-title">{titleOf(e.name)}</span>
                  <span class="chip">{KIND_LABEL[e.type]}</span>
                  <span class="chip chip-muted">{e.scope === "global" ? "Everywhere" : "This project"}</span>
                  <span class="memory-item-desc muted">{e.description}</span>
                </summary>
                <div class="memory-item-body">
                  <Markdown text={e.body} />
                  <div class="dialog-actions">
                    <button
                      type="button"
                      class="btn btn-small"
                      onClick={() => {
                        setError("");
                        setDraft({
                          original: { scope: e.scope, name: e.name },
                          scope: e.scope,
                          name: e.name,
                          description: e.description,
                          type: e.type,
                          body: e.body,
                        });
                      }}
                    >
                      Edit
                    </button>
                    <Show
                      when={confirmDelete() === e}
                      fallback={
                        <button type="button" class="btn btn-small btn-ghost" onClick={() => setConfirmDelete(e)}>
                          Delete
                        </button>
                      }
                    >
                      <span class="muted">Delete “{titleOf(e.name)}”?</span>
                      <button type="button" class="btn btn-small btn-danger" onClick={() => void remove(e)}>
                        Delete
                      </button>
                      <button type="button" class="btn btn-small" onClick={() => setConfirmDelete(null)}>
                        Keep
                      </button>
                    </Show>
                  </div>
                </div>
              </details>
            </li>
          )}
        </For>
      </ul>
      <Show when={loadedText()}>
        <p class="muted memory-loaded">
          <Glyph name="brain" size={13} /> {loadedText()}
        </p>
      </Show>
    </div>
  );
}
