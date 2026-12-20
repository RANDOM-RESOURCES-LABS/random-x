// Antigravity-style composer attachments: upload files/images, paste from clipboard, drag-and-drop,
// and searchable workspace file context picker.

import { createResource, createSignal, For, Show, type JSX } from "solid-js";
import type { Engine } from "../engine/store";
import type { OpenCodeClient } from "../engine/types";
import { Glyph } from "./glyphs";
import { createMenu, PopupMenu, type MenuEntry } from "./Menu";

export interface ComposerAttachment {
  id: string;
  kind: "workspace" | "file" | "image";
  name: string;
  path?: string;
  mime?: string;
  dataUrl?: string;
  previewUrl?: string;
  size?: number;
}

export interface PromptInlineFile {
  uri: string;
  source: { type: "inline" };
  name?: string;
}

const MAX_ATTACH_BYTES = 10 * 1024 * 1024;

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.onerror = () => reject(new Error(`Could not read ${file.name}.`));
    reader.readAsDataURL(file);
  });
}

function formatBytes(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Convert FileList / File[] (upload, drop, or clipboard) into ComposerAttachment items. */
export async function filesToAttachments(files: FileList | File[]): Promise<ComposerAttachment[]> {
  const out: ComposerAttachment[] = [];
  for (const file of Array.from(files)) {
    if (file.size > MAX_ATTACH_BYTES) {
      throw new Error(`${file.name} is larger than 10 MB.`);
    }
    const dataUrl = await readFileAsDataUrl(file);
    const mime = file.type || "application/octet-stream";
    const isImage = mime.startsWith("image/");
    out.push({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}-${file.name}`,
      kind: isImage ? "image" : "file",
      name: file.name || (isImage ? "pasted-image.png" : "file"),
      mime,
      dataUrl,
      previewUrl: isImage ? dataUrl : undefined,
      size: file.size,
    });
  }
  return out;
}

/** Extract pasted image files from a ClipboardEvent, if any. */
export function extractPastedImages(e: ClipboardEvent): File[] {
  const items = e.clipboardData?.items;
  if (!items) return [];
  const files: File[] = [];
  for (const item of Array.from(items)) {
    if (item.kind === "file" && item.type.startsWith("image/")) {
      const f = item.getAsFile();
      if (f) files.push(f);
    }
  }
  return files;
}

/** Prepare attachments for `session.prompt`: workspace files become `<context>` blocks; uploads become `files`. */
export async function prepareAttachmentsForPrompt(
  attachments: ComposerAttachment[],
  client: OpenCodeClient,
  directory: string | undefined,
): Promise<{ prefixText: string; files: PromptInlineFile[] }> {
  const dec = new TextDecoder();
  const blocks: string[] = [];
  const files: PromptInlineFile[] = [];

  for (const item of attachments) {
    if (item.kind === "workspace" && item.path) {
      if (directory) {
        const bytes = await client.file.read({ location: { directory }, path: item.path }).catch(() => null);
        if (bytes) {
          const snippet = dec.decode(bytes).split(/\r?\n/).slice(0, 120).join("\n");
          blocks.push(`<context path="${item.path}">\n${snippet}\n</context>`);
        } else {
          blocks.push(`<context path="${item.path}" />`);
        }
      } else {
        blocks.push(`<context path="${item.path}" />`);
      }
    } else if (item.dataUrl) {
      files.push({
        uri: item.dataUrl,
        source: { type: "inline" },
        name: item.name,
      });
    }
  }

  return { prefixText: blocks.join("\n\n"), files };
}

export function AttachButton(props: {
  hasDirectory?: boolean;
  onFiles: (files: FileList | File[]) => void;
  onToggleWorkspacePicker?: () => void;
  onPasteText?: (text: string) => void;
  onError?: (msg: string) => void;
}): JSX.Element {
  const menu = createMenu();
  let fileInputEl: HTMLInputElement | undefined;

  const pasteFromClipboard = async () => {
    try {
      if (navigator.clipboard?.read) {
        const items = await navigator.clipboard.read();
        const files: File[] = [];
        for (const item of items) {
          const imgType = item.types.find((t) => t.startsWith("image/"));
          if (imgType) {
            const blob = await item.getType(imgType);
            const ext = imgType.split("/")[1] || "png";
            files.push(new File([blob], `clipboard.${ext}`, { type: imgType }));
          }
        }
        if (files.length > 0) {
          props.onFiles(files);
          return;
        }
      }
      if (navigator.clipboard?.readText) {
        const text = await navigator.clipboard.readText();
        if (text) {
          props.onPasteText?.(text);
          return;
        }
      }
      props.onError?.("Nothing to paste from clipboard.");
    } catch {
      props.onError?.("Clipboard access was blocked. Use Cmd/Ctrl+V inside the message box.");
    }
  };

  const entries = (): MenuEntry[] => {
    const list: MenuEntry[] = [
      { kind: "label", label: "Add to message" },
      {
        label: "Upload files or images…",
        icon: "file",
        onSelect: () => fileInputEl?.click(),
      },
    ];
    if (props.hasDirectory && props.onToggleWorkspacePicker) {
      list.push({
        label: "Attach workspace file…",
        icon: "folder",
        onSelect: () => props.onToggleWorkspacePicker?.(),
      });
    }
    list.push({
      label: "Paste from clipboard",
      icon: "copy",
      onSelect: () => void pasteFromClipboard(),
    });
    return list;
  };

  return (
    <>
      <input
        ref={fileInputEl}
        type="file"
        multiple
        class="visually-hidden"
        aria-hidden="true"
        tabIndex={-1}
        onChange={(e) => {
          const fl = e.currentTarget.files;
          if (fl?.length) props.onFiles(fl);
          e.currentTarget.value = "";
        }}
      />
      <button
        type="button"
        class="icon-btn"
        aria-label="Add files, images, or context"
        title="Add files, images, or context"
        aria-haspopup="menu"
        aria-expanded={menu.isOpen()}
        onClick={(e) => (menu.isOpen() ? menu.close() : menu.openAt({ el: e.currentTarget }))}
      >
        <Glyph name="plus" size={16} />
      </button>
      <Show when={menu.anchor()}>
        {(a) => <PopupMenu label="Add to message" anchor={a()} entries={entries()} onClose={menu.close} />}
      </Show>
    </>
  );
}

export function WorkspaceAttachPicker(props: {
  engine: Engine;
  machineId: string;
  directory: string;
  onPick: (path: string) => void;
  onClose: () => void;
}): JSX.Element {
  const [query, setQuery] = createSignal("");
  const [entries] = createResource(
    () => ({ machineId: props.machineId, dir: props.directory }),
    async ({ machineId, dir }) => {
      if (!dir) return [] as string[];
      const c = props.engine.client(machineId);
      const list = async (subpath?: string) => {
        const res = await c.file
          .list({ location: { directory: dir }, ...(subpath ? { path: subpath } : {}) })
          .catch(() => null);
        return (res?.data ?? []) as Array<{ path?: string; name?: string; type?: string }>;
      };
      const norm = (raw: string | undefined, name: string | undefined, parent?: string) => {
        let p = raw || (parent ? `${parent}/${name ?? ""}` : (name ?? ""));
        const prefix = dir.endsWith("/") ? dir : `${dir}/`;
        if (p.startsWith(prefix)) p = p.slice(prefix.length);
        return p.replace(/^\.\//, "");
      };
      const out: string[] = [];
      for (const item of await list()) {
        const p = norm(item.path, item.name);
        const base = p.split("/").pop() ?? p;
        if (!base || base.startsWith(".") || base === "node_modules" || base === "target" || base === "dist") continue;
        if (item.type === "directory") {
          for (const sub of await list(p)) {
            const sp = norm(sub.path, sub.name, p);
            const sb = sp.split("/").pop() ?? sp;
            if (!sb || sb.startsWith(".")) continue;
            if (sub.type !== "directory") out.push(sp);
          }
        } else {
          out.push(p);
        }
        if (out.length >= 120) break;
      }
      return [...new Set(out)].sort();
    },
  );

  const filtered = () => {
    const q = query().trim().toLowerCase();
    const list = entries() ?? [];
    return q ? list.filter((p) => p.toLowerCase().includes(q)).slice(0, 12) : list.slice(0, 12);
  };

  return (
    <div class="attach-picker">
      <div class="git-commit-box">
        <input
          class="search-input"
          aria-label="Search or enter workspace file path"
          placeholder="Search files or type path (e.g. src/App.tsx)…"
          value={query()}
          autofocus
          onInput={(e) => setQuery(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              const p = query().trim();
              if (p) props.onPick(p);
            } else if (e.key === "Escape") {
              e.preventDefault();
              props.onClose();
            }
          }}
        />
        <button
          type="button"
          class="btn btn-small btn-primary"
          disabled={!query().trim()}
          onClick={() => props.onPick(query().trim())}
        >
          Attach
        </button>
        <button type="button" class="btn btn-small" onClick={() => props.onClose()}>
          Cancel
        </button>
      </div>
      <Show when={filtered().length > 0}>
        <ul class="attach-picker-list" role="listbox" aria-label="Workspace files">
          <For each={filtered()}>
            {(path) => (
              <li>
                <button type="button" class="attach-picker-item" onClick={() => props.onPick(path)}>
                  <Glyph name="file" size={13} />
                  <span>{path}</span>
                </button>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </div>
  );
}

export function AttachmentChips(props: { items: ComposerAttachment[]; onRemove: (id: string) => void }): JSX.Element {
  return (
    <Show when={props.items.length > 0}>
      <div class="attach-chips" role="list" aria-label="Attached files and context">
        <For each={props.items}>
          {(item) => (
            <span class="attach-chip" role="listitem">
              <Show when={item.previewUrl} fallback={<Glyph name="file" size={13} />}>
                <img class="attach-thumb" src={item.previewUrl} alt="" />
              </Show>
              <span class="attach-chip-name" title={item.path || item.name}>
                {item.path || item.name}
              </span>
              <Show when={formatBytes(item.size)}>
                <span class="attach-chip-size">{formatBytes(item.size)}</span>
              </Show>
              <button
                type="button"
                class="icon-button"
                aria-label={`Remove ${item.path || item.name}`}
                onClick={() => props.onRemove(item.id)}
              >
                <Glyph name="close" size={11} />
              </button>
            </span>
          )}
        </For>
      </div>
    </Show>
  );
}
