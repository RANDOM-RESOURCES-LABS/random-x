// Worktrees manager (G5): list a project's parallel worktrees, start a new one on a
// new branch, merge a finished one back, or discard it. Sessions run inside worktrees
// so several agents can work on one repo without stepping on each other.

import { createSignal, For, type JSX } from "solid-js";
import { createWorktree, discardWorktree, listWorktrees, mergeWorktree, type WorktreeRef } from "../engine/worktree";
import type { Engine } from "../engine/store";
import { Dialog } from "./Dialog";
import { Glyph } from "./glyphs";

export function WorktreesDialog(props: {
  engine: Engine;
  machineId: string;
  directory: string;
  onClose: () => void;
  /** Start a new session inside a worktree's folder. */
  onOpen: (worktreeDirectory: string) => void;
}): JSX.Element {
  const [worktrees, setWorktrees] = createSignal<WorktreeRef[]>([]);
  const [newBranch, setNewBranch] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");

  const refresh = async () => {
    setError("");
    try {
      setWorktrees(await listWorktrees(props.engine, props.machineId, props.directory));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not list worktrees.");
    }
  };

  const create = async () => {
    const branch = newBranch().trim();
    if (!branch) return setError("Give the new worktree a branch name.");
    if (worktrees().some((w) => w.branch === branch)) return setError("That branch already has a worktree.");
    setError("");
    setBusy(true);
    try {
      const made = await createWorktree(props.engine, props.machineId, props.directory, branch);
      setNewBranch("");
      await refresh();
      props.onOpen(made.path);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not create the worktree.");
    } finally {
      setBusy(false);
    }
  };

  const discard = async (w: WorktreeRef, forceBranch: boolean) => {
    if (!globalThis.confirm(`Discard worktree "${w.branch}"? Its files in ${w.path} will be removed.`)) return;
    setBusy(true);
    try {
      await discardWorktree(props.engine, props.machineId, props.directory, w, forceBranch);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not discard the worktree.");
    } finally {
      setBusy(false);
    }
  };

  const merge = async (w: WorktreeRef) => {
    if (!globalThis.confirm(`Merge "${w.branch}" into this project's current branch, then delete the worktree?`))
      return;
    setBusy(true);
    try {
      await mergeWorktree(props.engine, props.machineId, props.directory, w);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not merge the worktree.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog title="Worktrees" onClose={props.onClose} wide>
      <div class="worktrees-dialog">
        <div class="worktrees-toolbar">
          <input
            class="input-pill"
            value={newBranch()}
            onInput={(e) => setNewBranch(e.currentTarget.value)}
            placeholder="new branch name, e.g. fix-login"
            aria-label="New worktree branch"
          />
          <button type="button" class="btn btn-primary" onClick={create} disabled={busy() || !newBranch().trim()}>
            {busy() ? "Creating…" : "New worktree"}
          </button>
        </div>
        {error() && (
          <p class="form-error" role="alert">
            {error()}
          </p>
        )}
        <div class="worktrees-list">
          <For each={worktrees()}>
            {(w) => (
              <div class="worktree-row">
                <div class="worktree-main">
                  <button
                    type="button"
                    class="worktree-branch"
                    aria-label={`New session in ${w.branch}`}
                    title={`New session in ${w.path}`}
                    onClick={() => props.onOpen(w.path)}
                  >
                    <Glyph name="branch" size={14} /> {w.branch}
                  </button>
                  <span class="worktree-path">{w.path}</span>
                  {w.head && <span class="worktree-head">{w.head.slice(0, 7)}</span>}
                  {(w.changes ?? 0) > 0 && <span class="worktree-head">{w.changes} not committed</span>}
                  {(w.ahead ?? 0) > 0 && (
                    <span class="worktree-head">
                      {w.ahead} {w.ahead === 1 ? "commit" : "commits"} to merge
                    </span>
                  )}
                </div>
                <div class="worktree-actions">
                  <button type="button" class="btn btn-small" onClick={() => props.onOpen(w.path)} disabled={busy()}>
                    New session
                  </button>
                  <button type="button" class="btn btn-small" onClick={() => merge(w)} disabled={busy()}>
                    Merge
                  </button>
                  <button
                    type="button"
                    class="btn btn-small btn-danger"
                    onClick={() => discard(w, true)}
                    disabled={busy()}
                  >
                    Discard
                  </button>
                </div>
              </div>
            )}
          </For>
          {worktrees().length === 0 && <p class="empty-note">No parallel worktrees yet.</p>}
        </div>
      </div>
    </Dialog>
  );
}
