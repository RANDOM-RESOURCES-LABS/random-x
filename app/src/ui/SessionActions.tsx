// What can be done to a session from its menu (sidebar row, Sessions page, session header): Pin, Star, Rename,
// Mark as read / unread, Mark as completed, Archive, Unarchive, Delete. Rename and Delete ask in a dialog first;
// anything the engine refuses is said in a plain sentence at the bottom of the window.

import { createSignal, For, Show, type JSX } from "solid-js";
import { isScratch, isUnread, sessionDirectory, sessionDot, sessionMarks, sessionTitle } from "../engine/sessions";
import type { Engine } from "../engine/store";
import type { OpenSession } from "../nav";
import type { SessionInfo } from "../engine/types";
import { Dialog } from "./Dialog";
import type { MenuEntry } from "./Menu";

export interface SessionRef {
  machineId: string;
  session: SessionInfo;
}

export function createSessionActions(
  engine: Engine,
  hooks: {
    onRemoved: (machineId: string, sessionID: string) => void;
    onRestored?: () => void;
    /** The person's own sidebar sections, in order. */
    sections: () => { id: string; label: string }[];
    /** Split view: open a session beside the current one. */
    openSplit: (t: OpenSession) => void;
    /** Close one pane of split view. */
    closeSplit: (side: "left" | "right") => void;
    /** Stacked view: open a session as the primary chat. */
    openStack: (t: OpenSession) => void;
    /** Add a session to the stacked secondary (max 5). */
    addToStack: (t: OpenSession) => void;
  },
) {
  const [renaming, setRenaming] = createSignal<SessionRef | null>(null);
  const [nesting, setNesting] = createSignal<SessionRef | null>(null);
  const [deleting, setDeleting] = createSignal<{ ref: SessionRef; after?: () => void } | null>(null);
  const [error, setError] = createSignal("");
  let errorTimer: ReturnType<typeof setTimeout> | undefined;

  const run = async (fn: () => Promise<unknown>): Promise<boolean> => {
    setError("");
    try {
      await fn();
      return true;
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : "That did not work. Try again.");
      clearTimeout(errorTimer);
      errorTimer = setTimeout(() => setError(""), 8000);
      return false;
    }
  };

  /** Menu entries for assigning the session to (or removing it from) a person's section. */
  const sectionEntries = (
    marks: ReturnType<typeof sessionMarks>,
    sections: { id: string; label: string }[],
    set: (patch: Parameters<Engine["setMarks"]>[2]) => void,
  ): MenuEntry[] => {
    const inSection = sections.find((s) => s.id === marks.section);
    if (!sections.length) return [];
    const list: MenuEntry[] = [];
    if (inSection)
      list.push({ label: `Remove from ${inSection.label}`, icon: "trash", onSelect: () => set({ section: "" }) });
    else {
      list.push({ kind: "label", label: "Add to section" });
      for (const s of sections) list.push({ label: s.label, icon: "folder", onSelect: () => set({ section: s.id }) });
    }
    return list;
  };

  /** Menu entries for a live (not archived) session.
   * `currentKey` is "machineId:sessionID" of the session being viewed; "Open in split view"
   * is omitted for it. */
  const entries = (
    ref: SessionRef,
    state: Parameters<typeof sessionDot>[0]["state"],
    currentKey: string | null,
  ): MenuEntry[] => {
    const { machineId, session: s } = ref;
    const marks = sessionMarks(s);
    const dot = sessionDot({ session: s, state });
    const set = (patch: Parameters<Engine["setMarks"]>[2]) => void run(() => engine.setMarks(machineId, s.id, patch));
    const isCurrent = currentKey && currentKey === `${machineId}:${s.id}`;
    const list: MenuEntry[] = [
      { label: marks.pinned ? "Unpin" : "Pin", icon: "pin", onSelect: () => set({ pinned: !marks.pinned }) },
      { label: marks.starred ? "Unstar" : "Star", icon: "star", onSelect: () => set({ starred: !marks.starred }) },
      ...sectionEntries(marks, hooks.sections(), set),
    ];
    if (!isCurrent)
      list.push({
        label: "Open in split view",
        icon: "panel",
        onSelect: () => void hooks.openSplit({ machineId, sessionID: s.id }),
      });
    if (!isCurrent) {
      list.push({
        label: "Open in stacked view",
        icon: "list",
        onSelect: () => void hooks.openStack({ machineId, sessionID: s.id }),
      });
      list.push({
        label: "Add to stack",
        icon: "list",
        onSelect: () => void hooks.addToStack({ machineId, sessionID: s.id }),
      });
    }
    const nativeParent = (s as { parentID?: string | null }).parentID;
    if (!nativeParent) {
      if (marks.parentId) {
        list.push({
          label: "Unnest session",
          icon: "folder",
          onSelect: () => set({ parentId: "" }),
        });
      } else {
        if (currentKey && !isCurrent) {
          const colon = currentKey.indexOf(":");
          const curMachine = colon > 0 ? currentKey.slice(0, colon) : "";
          const curSession = colon > 0 ? currentKey.slice(colon + 1) : "";
          if (curMachine === machineId && curSession && curSession !== s.id) {
            list.push({
              label: "Nest under current session",
              icon: "list",
              onSelect: () => set({ parentId: curSession }),
            });
          }
        }
        list.push({
          label: "Nest under…",
          icon: "list",
          onSelect: () => setNesting(ref),
        });
      }
    }
    list.push({ label: "Rename…", icon: "pen", onSelect: () => setRenaming(ref) });
    list.push(
      isUnread(s)
        ? { label: "Mark as read", icon: "mail", onSelect: () => void run(() => engine.markViewed(machineId, s.id)) }
        : { label: "Mark as unread", icon: "mail", onSelect: () => set({ unread: true }) },
    );
    if (dot === "failed" || dot === "unread")
      list.push({
        label: "Mark as completed",
        icon: "check",
        onSelect: () => set({ completedAt: Date.now(), unread: false }),
      });
    list.push(
      { kind: "separator" },
      {
        label: "Archive",
        icon: "archive",
        onSelect: () =>
          void run(async () => {
            await engine.setArchived(machineId, s.id, true);
            hooks.onRemoved(machineId, s.id);
          }),
      },
      { label: "Delete…", icon: "trash", danger: true, onSelect: () => setDeleting({ ref }) },
    );
    return list;
  };

  /** Menu entries for an archived session. */
  const archivedEntries = (ref: SessionRef, onChange: () => void): MenuEntry[] => [
    {
      label: "Unarchive",
      icon: "archive",
      onSelect: () =>
        void run(async () => {
          await engine.setArchived(ref.machineId, ref.session.id, false);
          onChange();
          hooks.onRestored?.();
        }),
    },
    { label: "Delete…", icon: "trash", danger: true, onSelect: () => setDeleting({ ref, after: onChange }) },
  ];

  function Dialogs(): JSX.Element {
    return (
      <>
        <Show when={renaming()}>
          {(r) => <RenameDialog target={r()} run={run} engine={engine} onClose={() => setRenaming(null)} />}
        </Show>
        <Show when={nesting()}>
          {(n) => <NestDialog target={n()} run={run} engine={engine} onClose={() => setNesting(null)} />}
        </Show>
        <Show when={deleting()}>
          {(d) => (
            <Dialog title="Delete this session?" onClose={() => setDeleting(null)}>
              <p>
                <strong>{sessionTitle(d().ref.session)}</strong> and its whole conversation will be removed from the
                engine. This cannot be undone.{" "}
                {isScratch(sessionDirectory(d().ref.session))
                  ? "It was started with No folder, so the files it made there are removed too."
                  : "Files the session changed stay as they are."}
              </p>
              <div class="dialog-actions">
                <button type="button" class="btn" onClick={() => setDeleting(null)} autofocus>
                  Cancel
                </button>
                <button
                  type="button"
                  class="btn btn-danger"
                  onClick={() => {
                    const { ref, after } = d();
                    setDeleting(null);
                    void run(async () => {
                      const done = await engine.deleteSession(ref.machineId, ref.session.id);
                      hooks.onRemoved(ref.machineId, ref.session.id);
                      after?.();
                      void done?.cleanup.catch((e: unknown) => void run(() => Promise.reject(e)));
                    });
                  }}
                >
                  Delete
                </button>
              </div>
            </Dialog>
          )}
        </Show>
        <Show when={error()}>
          <div class="toast" role="alert">
            {error()}
            <button type="button" class="btn btn-small" onClick={() => setError("")}>
              Close
            </button>
          </div>
        </Show>
      </>
    );
  }

  return { entries, archivedEntries, Dialogs, run };
}

export type SessionActions = ReturnType<typeof createSessionActions>;

function RenameDialog(props: {
  target: SessionRef;
  engine: Engine;
  run: (fn: () => Promise<unknown>) => Promise<boolean>;
  onClose: () => void;
}): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- the starting value only
  const [name, setName] = createSignal(props.target.session.title?.trim() ?? "");
  const [problem, setProblem] = createSignal("");
  const save = async (e: Event) => {
    e.preventDefault();
    if (!name().trim()) return setProblem("Give the session a name.");
    const { engine, target } = props;
    const value = name();
    const ok = await props.run(() => engine.renameSession(target.machineId, target.session.id, value));
    if (ok) props.onClose();
  };
  return (
    <Dialog title="Rename session" onClose={() => props.onClose()}>
      <form class="form" onSubmit={(e) => void save(e)}>
        <label class="field">
          <span>Name</span>
          <input
            value={name()}
            maxLength={200}
            onInput={(e) => {
              setName(e.currentTarget.value);
              setProblem("");
            }}
            autofocus
            onFocus={(e) => e.currentTarget.select()}
          />
        </label>
        <Show when={problem()}>
          <p class="form-error" role="alert">
            {problem()}
          </p>
        </Show>
        <div class="dialog-actions">
          <button type="button" class="btn" onClick={() => props.onClose()}>
            Cancel
          </button>
          <button type="submit" class="btn btn-primary">
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function NestDialog(props: {
  target: SessionRef;
  engine: Engine;
  run: (fn: () => Promise<unknown>) => Promise<boolean>;
  onClose: () => void;
}): JSX.Element {
  const candidates = () => {
    const map = props.engine.state.sessions[props.target.machineId] ?? {};
    return Object.values(map)
      .filter((s) => {
        if (s.id === props.target.session.id || s.time.archived) return false;
        if ((s as { parentID?: string | null }).parentID) return false;
        if (sessionMarks(s).parentId === props.target.session.id) return false;
        return !sessionMarks(s).parentId;
      })
      .sort((a, b) => (b.time.updated || b.time.created) - (a.time.updated || a.time.created));
  };
  const [parentId, setParentId] = createSignal(candidates()[0]?.id ?? "");
  const save = async (e: Event) => {
    e.preventDefault();
    const pid = parentId();
    if (!pid) return;
    const { engine, target } = props;
    const ok = await props.run(() => engine.setMarks(target.machineId, target.session.id, { parentId: pid }));
    if (ok) props.onClose();
  };
  return (
    <Dialog title="Nest session" onClose={() => props.onClose()}>
      <form class="form" onSubmit={(e) => void save(e)}>
        <p class="muted">
          Nest <strong>{sessionTitle(props.target.session)}</strong> under another session in the sidebar:
        </p>
        <Show when={candidates().length > 0} fallback={<p class="muted">No other top-level sessions available.</p>}>
          <label class="field">
            <span>Parent session</span>
            <select value={parentId()} onChange={(e) => setParentId(e.currentTarget.value)}>
              <For each={candidates()}>{(s) => <option value={s.id}>{sessionTitle(s)}</option>}</For>
            </select>
          </label>
        </Show>
        <div class="dialog-actions">
          <button type="button" class="btn" onClick={() => props.onClose()}>
            Cancel
          </button>
          <button type="submit" class="btn btn-primary" disabled={!parentId()}>
            Nest
          </button>
        </div>
      </form>
    </Dialog>
  );
}
