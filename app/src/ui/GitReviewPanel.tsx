// Stateful Git Diff & Commit Inspector panel bound to the "Review" lifecycle event.
// 1. Live git status counters (uncommitted + staged + +add/-del totals) and strict Staged / Modified / Untracked grouping.
// 2. Working Changes + Committed History views with auto-selection and vivid green/red line-numbered diffs.
// 3. Bi-directional editor sync: clicking any file dynamically loads its diff and working file state inline.
// 4. Inline per-file Stage / Unstage / Discard toggles + commit message box + Commit trigger.

import { createEffect, createResource, createSignal, For, Match, Show, Switch, type JSX } from "solid-js";
import {
  commitGitStaged,
  discardGitFile,
  fetchGitCommitDiff,
  fetchGitFileDiff,
  fetchGitLog,
  fetchGitStatus,
  parseNumberedPatchLines,
  stageGitFiles,
  unstageGitFiles,
  type GitCommitEntry,
  type GitFileEntry,
} from "../engine/git";
import { draftCommitMessage, quickAvailable } from "../engine/quick";
import { invoke } from "../platform/ipc";
import { desktop } from "../engine/platform";
import type { Engine } from "../engine/store";
import type { FileDiffInfo } from "../engine/types";
import { Glyph } from "./glyphs";

export function GitReviewPanel(props: {
  engine: Engine;
  machineId: string;
  directory: string | undefined;
  sessionDiff: FileDiffInfo[] | null;
  onQuote?: (text: string) => void;
}): JSX.Element {
  const [scope, setScope] = createSignal<"working" | "committed">("working");
  const [selected, setSelected] = createSignal<{ path: string; staged: boolean; untracked?: boolean } | null>(null);
  const [selectedCommit, setSelectedCommit] = createSignal<GitCommitEntry | null>(null);
  const [viewMode, setViewMode] = createSignal<"diff" | "edit">("diff");
  const [diffText, setDiffText] = createSignal("");
  const [commitDiffText, setCommitDiffText] = createSignal("");
  const [editorText, setEditorText] = createSignal("");
  const [loadingFile, setLoadingFile] = createSignal(false);
  const [savingFile, setSavingFile] = createSignal(false);
  const [commitMsg, setCommitMsg] = createSignal("");
  const [committing, setCommitting] = createSignal(false);
  const [drafting, setDrafting] = createSignal(false);
  const [notice, setNotice] = createSignal("");
  const [error, setError] = createSignal("");

  // Git errors are kept here, never thrown into the screen: a folder git does not track ("No folder" chats, plain
  // folders) made the whole panel fail, and Try again failed the same way.
  const [notRepo, setNotRepo] = createSignal(false);
  const [gitError, setGitError] = createSignal("");
  const [status, { refetch }] = createResource(
    () => {
      void props.engine.sync.gitRev();
      return props.directory ? { dir: props.directory } : null;
    },
    async (k) => {
      if (!k) return null;
      try {
        const snap = await fetchGitStatus(props.engine, props.machineId, k.dir);
        setNotRepo(false);
        setGitError("");
        return snap;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        setNotRepo(/not a git repository/i.test(msg));
        setGitError(/not a git repository/i.test(msg) ? "" : msg);
        return null;
      }
    },
  );

  const [commits, { refetch: refetchCommits }] = createResource(
    () => {
      void props.engine.sync.gitRev();
      return props.directory ? { dir: props.directory } : null;
    },
    (k) => (k ? fetchGitLog(props.engine, props.machineId, k.dir, 25).catch(() => []) : []),
  );

  // Not a git repository: the chat's own record of what it changed (from its roll-back snapshots), live.
  const [pickedChange, setPickedChange] = createSignal<string | null>(null);
  const chatChanges = () =>
    (props.sessionDiff ?? []) as Array<FileDiffInfo & { file: string; patch?: string; status?: string }>;
  const pickedPatch = () => chatChanges().find((c) => c.file === pickedChange())?.patch ?? "";
  createEffect(() => {
    const list = chatChanges();
    if (!notRepo() || list.length === 0) return;
    if (!list.some((c) => c.file === pickedChange())) setPickedChange(list[0].file);
  });
  const [tracking, setTracking] = createSignal(false);
  const trackWithGit = async () => {
    const dir = props.directory;
    if (!dir) return;
    setTracking(true);
    setError("");
    try {
      if (desktop() && props.machineId === "local") await invoke("git_init", { directory: dir });
      else throw new Error("Run `git init` in the folder to track it.");
      void refetch();
      void refetchCommits();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setTracking(false);
    }
  };

  const loadSelectedFile = async (entry: { path: string; staged: boolean; untracked?: boolean }) => {
    const dir = props.directory;
    if (!dir) return;
    setSelected(entry);
    setLoadingFile(true);
    setError("");
    setNotice("");
    try {
      const [patch, workingBytes] = await Promise.all([
        fetchGitFileDiff(props.engine, props.machineId, dir, entry.path, entry.staged).catch(() => ""),
        props.engine
          .client(props.machineId)
          .file.read({ location: { directory: dir }, path: entry.path })
          .catch(() => null),
      ]);
      const fallbackPatch = props.sessionDiff?.find((d) => d.file === entry.path)?.patch ?? "";
      setDiffText(patch || fallbackPatch);
      setEditorText(workingBytes ? new TextDecoder().decode(workingBytes) : "");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load file diff.");
    } finally {
      setLoadingFile(false);
    }
  };

  const loadCommit = async (commit: GitCommitEntry) => {
    const dir = props.directory;
    if (!dir) return;
    setSelectedCommit(commit);
    setLoadingFile(true);
    setError("");
    try {
      const patch = await fetchGitCommitDiff(props.engine, props.machineId, dir, commit.hash);
      setCommitDiffText(patch);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load commit diff.");
    } finally {
      setLoadingFile(false);
    }
  };

  // Auto-select first changed file when Working tree loads so the green/red diff renders immediately.
  createEffect(() => {
    const st = status();
    if (!st || st.clean || scope() !== "working") return;
    const cur = selected();
    const all = [...st.staged, ...st.modified, ...st.untracked];
    const stillPresent = cur && all.some((f) => f.path === cur.path && (f.bucket === "staged") === cur.staged);
    if (!stillPresent && all.length > 0) {
      const first = all[0];
      void loadSelectedFile({
        path: first.path,
        staged: first.bucket === "staged",
        untracked: first.bucket === "untracked",
      });
    }
  });

  // Auto-select latest commit when switching to Committed history tab.
  createEffect(() => {
    if (scope() !== "committed") return;
    const list = commits() ?? [];
    if (list.length > 0 && !selectedCommit()) {
      void loadCommit(list[0]);
    }
  });

  // Auto-refresh active file diff when workspace sync bumps gitRev or filesRev.
  createEffect(() => {
    void props.engine.sync.gitRev();
    void props.engine.sync.filesRev();
    const sel = selected();
    if (sel && props.directory && scope() === "working") void loadSelectedFile(sel);
  });

  const saveWorkingFile = async () => {
    const dir = props.directory;
    const sel = selected();
    if (!dir || !sel || savingFile()) return;
    setSavingFile(true);
    setError("");
    const text = editorText();
    const client = props.engine.client(props.machineId);
    try {
      await props.engine.hooks.runWithHooks(
        "file.edit",
        { machineId: props.machineId, directory: dir, target: sel.path },
        async () => {
          await client.experimental.file.write({
            location: { directory: dir },
            path: sel.path,
            payload: new TextEncoder().encode(text),
          });
          return { result: sel.path };
        },
      );
      setNotice(`Saved ${sel.path}.`);
      void refetch();
      void loadSelectedFile(sel);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save file.");
    } finally {
      setSavingFile(false);
    }
  };

  const toggleStage = async (entry: GitFileEntry) => {
    const dir = props.directory;
    if (!dir) return;
    setError("");
    setNotice("");
    try {
      if (entry.bucket === "staged") await unstageGitFiles(props.engine, props.machineId, dir, [entry.path]);
      else await stageGitFiles(props.engine, props.machineId, dir, [entry.path]);
      void refetch();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not update staging state.");
    }
  };

  const handleDiscard = async (entry: GitFileEntry) => {
    const dir = props.directory;
    if (!dir) return;
    setError("");
    setNotice("");
    try {
      await discardGitFile(props.engine, props.machineId, dir, entry.path, entry.bucket === "untracked");
      setNotice(`Discarded changes in ${entry.path}.`);
      if (selected()?.path === entry.path) setSelected(null);
      void refetch();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not discard file changes.");
    }
  };

  const stageAll = async () => {
    const dir = props.directory;
    const st = status();
    if (!dir || !st) return;
    const paths = [...st.modified.map((f) => f.path), ...st.untracked.map((f) => f.path)];
    if (paths.length === 0) return;
    try {
      await stageGitFiles(props.engine, props.machineId, dir, paths);
      void refetch();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not stage files.");
    }
  };

  const unstageAll = async () => {
    const dir = props.directory;
    const st = status();
    if (!dir || !st || st.staged.length === 0) return;
    try {
      await unstageGitFiles(
        props.engine,
        props.machineId,
        dir,
        st.staged.map((f) => f.path),
      );
      void refetch();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not unstage files.");
    }
  };

  const doCommit = async (e: Event) => {
    e.preventDefault();
    const dir = props.directory;
    if (!dir || !commitMsg().trim() || committing()) return;
    setCommitting(true);
    setError("");
    setNotice("");
    try {
      const out = await commitGitStaged(props.engine, props.machineId, dir, commitMsg());
      setCommitMsg("");
      setNotice(out.split("\n")[0] || "Committed staged changes.");
      void refetch();
      void refetchCommits();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Commit failed.");
    } finally {
      setCommitting(false);
    }
  };

  // Draft the message with the helper model from the staged diff (this computer's folders only).
  const canDraft = () => quickAvailable() && props.machineId === "local";
  const doDraft = async () => {
    const dir = props.directory;
    if (!dir || drafting()) return;
    setDrafting(true);
    setError("");
    setNotice("");
    try {
      setCommitMsg(await draftCommitMessage(dir));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDrafting(false);
    }
  };

  const renderDiffLines = (raw: string) => (
    <div class="git-diff-view" role="region" aria-label="Unified diff">
      <For each={parseNumberedPatchLines(raw)}>
        {(line) => (
          <div class="git-diff-row" data-kind={line.kind}>
            <span class="git-diff-ln" aria-hidden="true">
              {line.oldLine ?? ""}
            </span>
            <span class="git-diff-ln" aria-hidden="true">
              {line.newLine ?? ""}
            </span>
            <span class="git-diff-code">{line.text}</span>
          </div>
        )}
      </For>
    </div>
  );

  const renderGroup = (title: string, bucket: "staged" | "modified" | "untracked", items: GitFileEntry[]) => (
    <Show when={items.length > 0}>
      <div class="git-group" data-bucket={bucket}>
        <div class="inspector-group-head">
          <h4 class="inspector-group-title">
            {title} ({items.length})
          </h4>
        </div>
        <ul class="git-tree-list">
          <For each={items}>
            {(entry) => {
              const isSelected = () => selected()?.path === entry.path && selected()?.staged === (bucket === "staged");
              return (
                <li class="git-tree-row" data-selected={isSelected() ? "true" : undefined}>
                  <button
                    type="button"
                    class="git-file-pick"
                    onClick={() =>
                      void loadSelectedFile({
                        path: entry.path,
                        staged: bucket === "staged",
                        untracked: bucket === "untracked",
                      })
                    }
                  >
                    <span class="git-status-badge" data-status={entry.statusLabel}>
                      {entry.statusLabel}
                    </span>
                    <span class="git-file-path" title={entry.path}>
                      {entry.path}
                    </span>
                    <Show when={(entry.additions ?? 0) > 0 || (entry.deletions ?? 0) > 0}>
                      <span class="diffstat">
                        <Show when={(entry.additions ?? 0) > 0}>
                          <span class="add">+{entry.additions}</span>
                        </Show>
                        <Show when={(entry.deletions ?? 0) > 0}>
                          <span class="del">−{entry.deletions}</span>
                        </Show>
                      </span>
                    </Show>
                  </button>
                  <button
                    type="button"
                    class="btn btn-small"
                    title={bucket === "staged" ? "Unstage file" : "Stage file"}
                    onClick={() => void toggleStage(entry)}
                  >
                    {bucket === "staged" ? "Unstage" : "Stage"}
                  </button>
                  <Show when={bucket !== "staged"}>
                    <button
                      type="button"
                      class="btn btn-small"
                      title="Discard local changes"
                      onClick={() => void handleDiscard(entry)}
                    >
                      Discard
                    </button>
                  </Show>
                </li>
              );
            }}
          </For>
        </ul>
      </div>
    </Show>
  );

  return (
    <Show
      when={!notRepo()}
      fallback={
        <div class="git-review-panel">
          <div class="git-review-header">
            <p class="muted">
              This folder is not tracked by git. Below is what this chat changed with its edit tools, updated as it
              works.
            </p>
            <button type="button" class="btn btn-small" disabled={tracking()} onClick={() => void trackWithGit()}>
              {tracking() ? "Starting…" : "Track with git"}
            </button>
          </div>
          <Show when={error()}>
            <p class="form-error" role="alert">
              {error()}
            </p>
          </Show>
          <div class="git-review-split">
            <div class="git-tree-col">
              <Show
                when={chatChanges().length > 0}
                fallback={<p class="empty-note">This chat has not changed any files yet.</p>}
              >
                <ul class="git-tree-list">
                  <For each={chatChanges()}>
                    {(c) => (
                      <li class="git-tree-row" data-selected={pickedChange() === c.file ? "true" : undefined}>
                        <button type="button" class="git-file-pick" onClick={() => setPickedChange(c.file)}>
                          <span class="git-file-path" title={c.file}>
                            {c.file}
                          </span>
                          <span class="muted">
                            {c.status === "added" ? "new" : c.status === "deleted" ? "deleted" : ""}
                          </span>
                          <span class="add">+{c.additions ?? 0}</span>
                          <span class="del">−{c.deletions ?? 0}</span>
                        </button>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            </div>
            <div class="git-editor-col">
              <Show when={pickedPatch().trim()} fallback={<p class="muted">Select a file to see what changed.</p>}>
                {renderDiffLines(pickedPatch())}
              </Show>
            </div>
          </div>
        </div>
      }
    >
      <div class="git-review-panel">
        <Show when={gitError()}>
          <p class="form-error" role="alert">
            Git could not read this folder: {gitError()}
          </p>
        </Show>
        <div class="git-review-header">
          <div class="git-review-counters">
            <Show when={status()?.branch}>
              <span class="chip-static">
                <Glyph name="branch" size={13} /> {status()!.branch}
              </span>
            </Show>
            <span class="badge-soft">{status()?.uncommittedCount ?? 0} uncommitted</span>
            <span class="badge-soft">{status()?.stagedCount ?? 0} staged</span>
            <Show when={(status()?.totalAdditions ?? 0) > 0 || (status()?.totalDeletions ?? 0) > 0}>
              <span class="diffstat">
                <span class="add">+{status()?.totalAdditions ?? 0}</span>
                <span class="del">−{status()?.totalDeletions ?? 0}</span>
              </span>
            </Show>
          </div>
          <div class="row-wrap">
            <div class="segmented" role="tablist" aria-label="Git review scope">
              <button
                type="button"
                role="tab"
                aria-selected={scope() === "working"}
                onClick={() => setScope("working")}
              >
                Working
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={scope() === "committed"}
                onClick={() => {
                  setScope("committed");
                  void refetchCommits();
                }}
              >
                Committed ({(commits() ?? []).length})
              </button>
            </div>
            <Show when={scope() === "working"}>
              <button
                type="button"
                class="btn btn-small"
                onClick={() => void stageAll()}
                disabled={!status()?.modified.length && !status()?.untracked.length}
              >
                Stage all
              </button>
              <button
                type="button"
                class="btn btn-small"
                onClick={() => void unstageAll()}
                disabled={!status()?.staged.length}
              >
                Unstage all
              </button>
            </Show>
            <button
              type="button"
              class="btn btn-small"
              onClick={() => {
                void refetch();
                void refetchCommits();
              }}
            >
              Refresh
            </button>
          </div>
        </div>

        <Show when={error()}>
          <p class="form-error" role="alert">
            {error()}
          </p>
        </Show>
        <Show when={notice()}>
          <p class="muted" role="status">
            {notice()}
          </p>
        </Show>

        <Switch>
          <Match when={scope() === "working"}>
            <form class="git-commit-box" onSubmit={(e) => void doCommit(e)}>
              <textarea
                class="search-input git-commit-input"
                aria-label="Commit message"
                placeholder="Commit message for staged changes…"
                rows={commitMsg().includes("\n") ? 4 : 1}
                value={commitMsg()}
                onInput={(e) => setCommitMsg(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    e.currentTarget.form?.requestSubmit();
                  }
                }}
              />
              <Show when={canDraft()}>
                <button
                  type="button"
                  class="btn btn-small"
                  title="Write a message for the staged changes with the helper model"
                  disabled={drafting() || committing() || !(status()?.stagedCount ?? 0)}
                  onClick={() => void doDraft()}
                >
                  <Glyph name="spark" size={12} /> {drafting() ? "Writing…" : "Write message"}
                </button>
              </Show>
              <button
                type="submit"
                class="btn btn-small btn-primary"
                disabled={committing() || !commitMsg().trim() || !(status()?.stagedCount ?? 0)}
              >
                {committing() ? "Committing…" : "Commit"}
              </button>
            </form>

            <div class="git-review-split">
              <div class="git-tree-col">
                <Show
                  when={status() && !status()!.clean}
                  fallback={<p class="empty-note">Working tree is clean. No uncommitted changes.</p>}
                >
                  {renderGroup("Staged", "staged", status()!.staged)}
                  {renderGroup("Unstaged (Modified)", "modified", status()!.modified)}
                  {renderGroup("Untracked", "untracked", status()!.untracked)}
                </Show>
              </div>

              <div class="git-editor-col">
                <Show
                  when={selected()}
                  fallback={<p class="muted">Select any file to inspect its live diff or edit its working state.</p>}
                >
                  {(sel) => (
                    <div class="git-file-inspector">
                      <div class="file-editor-bar">
                        <span class="inspector-row-label" title={sel().path}>
                          {sel().path} {sel().staged ? "(staged)" : sel().untracked ? "(untracked)" : "(unstaged)"}
                        </span>
                        <div class="segmented" role="tablist" aria-label="File view">
                          <button
                            type="button"
                            role="tab"
                            aria-selected={viewMode() === "diff"}
                            onClick={() => setViewMode("diff")}
                          >
                            Diff
                          </button>
                          <button
                            type="button"
                            role="tab"
                            aria-selected={viewMode() === "edit"}
                            onClick={() => setViewMode("edit")}
                          >
                            Working file
                          </button>
                        </div>
                        <Show when={viewMode() === "edit"}>
                          <button
                            type="button"
                            class="btn btn-small btn-primary"
                            disabled={savingFile()}
                            onClick={() => void saveWorkingFile()}
                          >
                            {savingFile() ? "Saving…" : "Save"}
                          </button>
                        </Show>
                        <Show when={props.onQuote}>
                          <button
                            type="button"
                            class="btn btn-small"
                            onClick={() => props.onQuote?.(`Review \`${sel().path}\``)}
                          >
                            Quote
                          </button>
                        </Show>
                      </div>
                      <Show when={!loadingFile()} fallback={<p class="muted">Loading diff…</p>}>
                        <Show
                          when={viewMode() === "diff"}
                          fallback={
                            <textarea
                              class="file-editor"
                              value={editorText()}
                              onInput={(e) => setEditorText(e.currentTarget.value)}
                              spellcheck={false}
                            />
                          }
                        >
                          <Show
                            when={diffText().trim()}
                            fallback={<p class="muted">No diff hunks available for this file.</p>}
                          >
                            {renderDiffLines(diffText())}
                          </Show>
                        </Show>
                      </Show>
                    </div>
                  )}
                </Show>
              </div>
            </div>
          </Match>

          <Match when={scope() === "committed"}>
            <div class="git-review-split">
              <div class="git-tree-col">
                <Show
                  when={(commits() ?? []).length > 0}
                  fallback={<p class="empty-note">No commit history available for this folder.</p>}
                >
                  <ul class="git-tree-list">
                    <For each={commits() ?? []}>
                      {(c) => (
                        <li class="git-tree-row" data-selected={selectedCommit()?.hash === c.hash ? "true" : undefined}>
                          <button type="button" class="git-file-pick" onClick={() => void loadCommit(c)}>
                            <code class="badge-soft">{c.shortHash}</code>
                            <span class="git-file-path" title={c.subject}>
                              {c.subject}
                            </span>
                            <span class="muted">{c.relativeTime}</span>
                          </button>
                        </li>
                      )}
                    </For>
                  </ul>
                </Show>
              </div>

              <div class="git-editor-col">
                <Show
                  when={selectedCommit()}
                  fallback={<p class="muted">Select a commit to inspect its full green/red patch.</p>}
                >
                  {(commit) => (
                    <div class="git-file-inspector">
                      <div class="file-editor-bar">
                        <span class="inspector-row-label" title={commit().subject}>
                          <code>{commit().shortHash}</code> · {commit().subject}
                        </span>
                        <span class="muted">{commit().author}</span>
                      </div>
                      <Show when={!loadingFile()} fallback={<p class="muted">Loading commit patch…</p>}>
                        <Show when={commitDiffText().trim()} fallback={<p class="muted">Empty commit patch.</p>}>
                          {renderDiffLines(commitDiffText())}
                        </Show>
                      </Show>
                    </div>
                  )}
                </Show>
              </div>
            </div>
          </Match>
        </Switch>
      </div>
    </Show>
  );
}
