// Choose a folder on any connected machine: the engine on that machine lists its folders, so this works the same
// for this computer, a home server or any other machine (a system file dialog could only show this computer).

import { createResource, createSignal, For, Show, type JSX } from "solid-js";
import type { Engine } from "../engine/store";
import { folderName } from "../engine/sessions";
import { Dialog } from "./Dialog";
import { Glyph } from "./glyphs";

/** The folder above this one ("/a/b" -> "/a", "C:\\a" -> "C:\\"); null at the top. */
export function parentFolder(path: string): string | null {
  const clean = path.replace(/[\\/]+$/, "");
  if (!clean || /^[A-Za-z]:$/.test(clean)) return null;
  const i = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  if (i < 0) return null;
  if (i === 0) return clean === "/" ? null : "/";
  const up = clean.slice(0, i);
  return /^[A-Za-z]:$/.test(up) ? `${up}\\` : up;
}

export function FolderPicker(props: {
  engine: Engine;
  machineId: string;
  machineName: string;
  start?: string;
  onPick: (dir: string) => void;
  onClose: () => void;
}): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- the starting folder only
  const [dir, setDir] = createSignal(props.start ?? "");
  const [typed, setTyped] = createSignal("");
  const [where] = createResource(
    () => ({ id: props.machineId, dir: dir() }),
    async ({ id, dir: d }) => {
      try {
        const at = d || (await props.engine.homeDir(id));
        setTyped(at);
        return { at, folders: await props.engine.listFolders(id, at), failed: false };
      } catch {
        // Stay usable: say so and let the person type another path or go up.
        return { at: d, folders: [] as string[], failed: true };
      }
    },
  );
  const go = (d: string) => {
    const clean = d.trim();
    if (clean) setDir(clean);
  };
  const up = () => (where()?.at ? parentFolder(where()!.at) : null);
  // "New folder": a name, made inside the folder shown, then opened.
  const [naming, setNaming] = createSignal(false);
  const [newName, setNewName] = createSignal("");
  const [makeErr, setMakeErr] = createSignal("");
  const [making, setMaking] = createSignal(false);
  const makeFolder = async () => {
    const name = newName().trim();
    const at = where()?.at;
    if (!name || !at) return;
    if (/[\\/]/.test(name) || name === "." || name === "..") {
      setMakeErr("Use a plain name, without slashes.");
      return;
    }
    setMaking(true);
    setMakeErr("");
    try {
      const sep = at.includes("\\") && !at.includes("/") ? "\\" : "/";
      const made = await props.engine.makeFolder(props.machineId, `${at.replace(/[\\/]+$/, "")}${sep}${name}`);
      setNaming(false);
      setNewName("");
      go(made);
    } catch (e) {
      setMakeErr(e instanceof Error ? e.message : String(e));
    } finally {
      setMaking(false);
    }
  };

  return (
    <Dialog title={`Choose a folder on ${props.machineName}`} onClose={() => props.onClose()} wide>
      <div class="folder-picker">
        <form
          class="folder-path"
          onSubmit={(e) => {
            e.preventDefault();
            go(typed());
          }}
        >
          <button
            type="button"
            class="btn btn-icon"
            aria-label="Up one folder"
            disabled={!up()}
            onClick={() => up() && go(up()!)}
          >
            <Glyph name="back" size={18} />
          </button>
          <label class="visually-hidden" for="folder-path-input">
            Folder path
          </label>
          <input
            id="folder-path-input"
            class="search-input"
            value={typed()}
            onInput={(e) => setTyped(e.currentTarget.value)}
            spellcheck={false}
            autocomplete="off"
          />
          <button type="submit" class="btn">
            Go
          </button>
        </form>
        <Show when={where()?.failed}>
          <p class="form-error" role="alert">
            That folder cannot be opened on {props.machineName}. Check the path, or go up a folder.
          </p>
        </Show>
        <Show when={!where.loading || where()} fallback={<p class="muted">Loading folders…</p>}>
          <Show
            when={(where()?.folders.length ?? 0) > 0}
            fallback={<p class="muted folder-empty">No folders inside. You can still use this one.</p>}
          >
            <ul class="folder-list" aria-label="Folders">
              <For each={where()?.folders}>
                {(f) => (
                  <li>
                    <button type="button" class="folder-row" onClick={() => go(f)}>
                      <Glyph name="folder" size={16} />
                      <span>{folderName(f)}</span>
                    </button>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </Show>
        <Show when={props.engine.canMakeFolder(props.machineId) && where()?.at && !where()?.failed}>
          <Show
            when={naming()}
            fallback={
              <button type="button" class="btn btn-small" onClick={() => setNaming(true)}>
                <Glyph name="plus" size={14} /> New folder
              </button>
            }
          >
            <form
              class="folder-path"
              onSubmit={(e) => {
                e.preventDefault();
                void makeFolder();
              }}
            >
              <label class="visually-hidden" for="folder-new-name">
                New folder name
              </label>
              <input
                id="folder-new-name"
                class="search-input"
                placeholder={`New folder in ${folderName(where()!.at)}`}
                value={newName()}
                onInput={(e) => setNewName(e.currentTarget.value)}
                spellcheck={false}
                autocomplete="off"
                ref={(el) => queueMicrotask(() => el.focus())}
              />
              <button type="submit" class="btn btn-primary" disabled={!newName().trim() || making()}>
                Create
              </button>
              <button
                type="button"
                class="btn"
                onClick={() => {
                  setNaming(false);
                  setMakeErr("");
                }}
              >
                Cancel
              </button>
            </form>
          </Show>
          <Show when={makeErr()}>
            <p class="form-error" role="alert">
              {makeErr()}
            </p>
          </Show>
        </Show>
        <div class="dialog-actions">
          <button type="button" class="btn" onClick={() => props.onClose()}>
            Cancel
          </button>
          <button
            type="button"
            class="btn btn-primary"
            disabled={!where()?.at || where()?.failed !== false}
            onClick={() => props.onPick(where()!.at)}
          >
            Use {where()?.at ? `“${folderName(where()!.at)}”` : "this folder"}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
