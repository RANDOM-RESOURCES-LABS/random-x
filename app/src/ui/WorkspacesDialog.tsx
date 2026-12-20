// Workspaces manager (G17): create, rename and remove named workspaces, and add or
// remove the project folders in each one. A workspace is a set of projects opened
// together; switching workspace filters Home, Sessions and the sidebar.

import { createSignal, For, type JSX } from "solid-js";
import { Dialog } from "./Dialog";
import { Glyph } from "./glyphs";

export interface Workspace {
  id: string;
  label: string;
  projects: string[];
}

export function WorkspacesDialog(props: {
  workspaces: Workspace[];
  onChange: (workspaces: Workspace[]) => void;
  onClose: () => void;
}): JSX.Element {
  const list = () => props.workspaces;
  const [draftLabel, setDraftLabel] = createSignal("");
  const [editingId, setEditingId] = createSignal<string | null>(null);
  const [editLabel, setEditLabel] = createSignal("");
  const [projectDrafts, setProjectDrafts] = createSignal<Record<string, string>>({});
  const [error, setError] = createSignal("");

  const projectDraft = (id: string) => projectDrafts()[id] ?? "";
  const setProjectDraft = (id: string, value: string) => setProjectDrafts((prev) => ({ ...prev, [id]: value }));

  const add = () => {
    const label = draftLabel().trim();
    if (!label) return setError("Give the workspace a name.");
    if (list().some((w) => w.label.toLowerCase() === label.toLowerCase()))
      return setError("A workspace with that name already exists.");
    setError("");
    const id =
      label
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "") || "workspace";
    props.onChange([...list(), { id, label, projects: [] }]);
    setDraftLabel("");
  };

  const remove = (id: string) => {
    const label = list().find((w) => w.id === id)?.label;
    if (!label || !globalThis.confirm(`Remove workspace "${label}"?`)) return;
    setError("");
    props.onChange(list().filter((w) => w.id !== id));
    if (editingId() === id) setEditingId(null);
    setProjectDrafts({});
  };

  const startEdit = (w: Workspace) => {
    setEditingId(w.id);
    setEditLabel(w.label);
  };
  const saveEdit = () => {
    const label = editLabel().trim();
    if (!label) return setError("Give the workspace a name.");
    const id = editingId();
    if (!id) return;
    props.onChange(list().map((w) => (w.id === id ? { ...w, label } : w)));
    setEditingId(null);
    setError("");
  };

  const addProject = (id: string) => {
    const path = projectDraft(id).trim();
    if (!path) return;
    if (!/^(~|\/|[a-z]:[\\/])/i.test(path)) return setError("Write a full path, starting with / or ~/.");
    const w = list().find((w) => w.id === id);
    if (!w || w.projects.includes(path)) return;
    props.onChange(list().map((x) => (x.id === id ? { ...x, projects: [...x.projects, path] } : x)));
    setProjectDraft(id, "");
  };

  const removeProject = (id: string, path: string) => {
    props.onChange(list().map((x) => (x.id === id ? { ...x, projects: x.projects.filter((p) => p !== path) } : x)));
  };

  return (
    <Dialog title="Workspaces" onClose={props.onClose} wide>
      <div class="workspaces-dialog">
        <div class="workspaces-list">
          <For each={list()}>
            {(w) => (
              <div class={`workspace-row${editingId() === w.id ? " editing" : ""}`}>
                {editingId() === w.id ? (
                  <>
                    <input
                      class="workspace-name-input"
                      value={editLabel()}
                      onInput={(e) => setEditLabel(e.currentTarget.value)}
                      autofocus
                      onKeyDown={(e) => {
                        if (e.key === "Enter") saveEdit();
                        if (e.key === "Escape") setEditingId(null);
                      }}
                    />
                    <button type="button" class="btn btn-small" onClick={saveEdit}>
                      Save
                    </button>
                    <button type="button" class="btn btn-small" onClick={() => setEditingId(null)}>
                      Cancel
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      class="workspace-name"
                      onClick={() => startEdit(w)}
                      aria-label={`Edit ${w.label}`}
                    >
                      <Glyph name="pen" size={14} /> {w.label}
                    </button>
                    <span class="workspace-count">
                      {w.projects.length} {w.projects.length === 1 ? "project" : "projects"}
                    </span>
                    <button type="button" class="btn btn-small" onClick={() => remove(w.id)}>
                      Remove
                    </button>
                  </>
                )}
                <div class="workspace-projects">
                  <For each={w.projects}>
                    {(p) => (
                      <div class="workspace-project">
                        <code>{p}</code>
                        <button type="button" class="btn btn-small" onClick={() => removeProject(w.id, p)}>
                          Remove
                        </button>
                      </div>
                    )}
                  </For>
                  <div class="workspace-add-project">
                    <input
                      class="workspace-project-input"
                      value={projectDraft(w.id)}
                      onInput={(e) => setProjectDraft(w.id, e.currentTarget.value)}
                      placeholder="/path/to/a/project"
                      aria-label="Add a project folder"
                    />
                    <button type="button" class="btn btn-small" onClick={() => addProject(w.id)}>
                      Add
                    </button>
                  </div>
                </div>
              </div>
            )}
          </For>
          {list().length === 0 && <p class="empty-note">No workspaces yet. Add one below.</p>}
        </div>
        <div class="workspaces-add">
          <label class="field">
            <span>New workspace</span>
            <input
              value={draftLabel()}
              onInput={(e) => setDraftLabel(e.currentTarget.value)}
              placeholder="for example Main projects"
              aria-label="Workspace name"
            />
          </label>
          <div class="dialog-actions">
            <button type="button" class="btn" onClick={() => props.onClose()}>
              Close
            </button>
            <button type="button" class="btn btn-primary" onClick={add} disabled={!draftLabel().trim()}>
              Add workspace
            </button>
          </div>
        </div>
        {error() && (
          <p class="form-error" role="alert">
            {error()}
          </p>
        )}
      </div>
    </Dialog>
  );
}
