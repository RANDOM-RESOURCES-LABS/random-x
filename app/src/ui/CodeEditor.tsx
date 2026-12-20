// The file editor in a session's workspace: syntax highlighting for the file's language, unsaved-changes
// tracking, Save that first shows exactly what changes (accept or undo each change), protection against
// overwriting what an agent wrote meanwhile, and the agent at hand: explain / fix / improve / test the
// selection, review unsaved edits, or ask for a change. Optional AI completions (grey text, Tab accepts) use
// the helper model from Settings → Engine & safety.

import { invoke } from "../platform/ipc";
import { indentWithTab } from "@codemirror/commands";
import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { unifiedMergeView } from "@codemirror/merge";
import { Compartment, EditorState, Prec, StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, keymap, ViewPlugin, WidgetType, type ViewUpdate } from "@codemirror/view";
import { basicSetup } from "codemirror";
import { createSignal, onCleanup, onMount, Show, type JSX } from "solid-js";
import type { Engine } from "../engine/store";
import { Dialog } from "./Dialog";
import { Glyph } from "./glyphs";

// ---------- theme from the app's tokens ----------

const appTheme = EditorView.theme({
  "&": { height: "100%", fontSize: "var(--text-sm)", background: "var(--color-surface)", color: "var(--color-text)" },
  ".cm-scroller": { fontFamily: "var(--font-mono)", lineHeight: "1.55" },
  ".cm-gutters": {
    background: "var(--color-surface-raised)",
    color: "var(--color-text-muted)",
    borderRight: "1px solid var(--color-border)",
  },
  ".cm-activeLine, .cm-activeLineGutter": { background: "color-mix(in srgb, var(--color-accent) 6%, transparent)" },
  "&.cm-focused .cm-cursor": { borderLeftColor: "var(--color-accent)" },
  ".cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection": {
    background: "color-mix(in srgb, var(--color-accent) 25%, transparent) !important",
  },
  ".cm-ghost": { color: "var(--color-text-muted)", opacity: "0.65", fontStyle: "italic" },
  ".cm-panels": { background: "var(--color-surface-raised)", color: "var(--color-text)" },
});

// ---------- AI completion as grey text ----------

const setGhost = StateEffect.define<{ pos: number; text: string } | null>();

class GhostWidget extends WidgetType {
  constructor(readonly text: string) {
    super();
  }
  toDOM(): HTMLElement {
    const s = document.createElement("span");
    s.className = "cm-ghost";
    s.textContent = this.text;
    return s;
  }
  eq(o: GhostWidget): boolean {
    return o.text === this.text;
  }
}

const ghostField = StateField.define<{ pos: number; text: string } | null>({
  create: () => null,
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setGhost)) return e.value;
    return tr.docChanged || tr.selection ? null : v;
  },
  provide: (f) =>
    EditorView.decorations.from(f, (g) =>
      g
        ? Decoration.set([Decoration.widget({ widget: new GhostWidget(g.text), side: 1 }).range(g.pos)])
        : Decoration.none,
    ),
});

function ghostCompletion(path: () => string, enabled: () => boolean): Extension {
  const accept = keymap.of([
    {
      key: "Tab",
      run: (view) => {
        const g = view.state.field(ghostField);
        if (!g) return false;
        view.dispatch({ changes: { from: g.pos, insert: g.text }, selection: { anchor: g.pos + g.text.length } });
        return true;
      },
    },
    {
      key: "Escape",
      run: (view) => {
        if (!view.state.field(ghostField)) return false;
        view.dispatch({ effects: setGhost.of(null) });
        return true;
      },
    },
  ]);
  const plugin = ViewPlugin.fromClass(
    class {
      timer: ReturnType<typeof setTimeout> | undefined;
      seq = 0;
      update(u: ViewUpdate) {
        if (!u.docChanged || !enabled()) return;
        clearTimeout(this.timer);
        const view = u.view;
        this.timer = setTimeout(() => void this.ask(view), 700);
      }
      async ask(view: EditorView) {
        const sel = view.state.selection.main;
        if (!sel.empty) return;
        const line = view.state.doc.lineAt(sel.head);
        // Only at the end of a line (or before closing brackets/whitespace), like other editors.
        if (!/^[\s)\]}"'`;,]*$/.test(line.text.slice(sel.head - line.from))) return;
        const doc = view.state.doc.toString();
        const before = doc.slice(Math.max(0, sel.head - 3000), sel.head);
        if (!before.trim()) return;
        const after = doc.slice(sel.head, sel.head + 1000);
        const my = ++this.seq;
        try {
          const text = await invoke<string>("native_engine_quick", {
            kind: "complete",
            input: `File: ${path()}\n<before>${before}</before>\n<after>${after}</after>`,
          });
          const clean = text.replace(/^```[a-z]*\n?|\n?```$/g, "");
          if (my !== this.seq || !clean.trim() || view.state.selection.main.head !== sel.head) return;
          view.dispatch({ effects: setGhost.of({ pos: sel.head, text: clean }) });
        } catch {
          // No helper model or offline: no grey text.
        }
      }
      destroy() {
        clearTimeout(this.timer);
      }
    },
  );
  return [ghostField, Prec.highest(accept), plugin];
}

// ---------- helpers ----------

async function languageFor(path: string): Promise<Extension> {
  const desc = LanguageDescription.matchFilename(languages, path.split("/").pop() ?? path);
  if (!desc) return [];
  try {
    return await desc.load();
  } catch {
    return [];
  }
}

const enc = new TextEncoder();
const dec = new TextDecoder();

export interface CodeEditorProps {
  engine: Engine;
  machineId: string;
  directory: string;
  path: string;
  /** Whether this machine runs the built-in engine (hash checks, AI completions). */
  native: boolean;
  busy: boolean;
  onClose: () => void;
  /** Send a request to this session's agent (steered into the running turn when busy). */
  onAsk: (text: string) => Promise<void> | void;
  onQuote: (text: string) => void;
  /** Ask the parent to call `reloadIfChanged` when the agent changes files. */
  registerReload?: (fn: (changedPath: string) => void) => () => void;
}

export function CodeEditor(props: CodeEditorProps): JSX.Element {
  let host: HTMLDivElement | undefined;
  let reviewHost: HTMLDivElement | undefined;
  let view: EditorView | undefined;
  let reviewView: EditorView | undefined;
  const language = new Compartment();
  const wrap = new Compartment();
  const [original, setOriginal] = createSignal<string | null>(null);
  const [hash, setHash] = createSignal<string | null>(null);
  const [dirty, setDirty] = createSignal(false);
  const [loading, setLoading] = createSignal(true);
  const [err, setErr] = createSignal("");
  const [msg, setMsg] = createSignal("");
  const [reviewing, setReviewing] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [changedOnDisk, setChangedOnDisk] = createSignal(false);
  const [confirmClose, setConfirmClose] = createSignal(false);
  const [aiComplete, setAiComplete] = createSignal(false);
  const [wrapOn, setWrapOn] = createSignal(false);
  const [askOpen, setAskOpen] = createSignal(false);
  const [askText, setAskText] = createSignal("");

  const client = () => props.engine.client(props.machineId);
  const text = () => view?.state.doc.toString() ?? "";

  const readDisk = async (): Promise<{ text: string; hash: string | null }> => {
    const bytes = await client().file.read({ location: { directory: props.directory }, path: props.path });
    const h = props.native
      ? await invoke<string>("native_engine_file_hash", { directory: props.directory, path: props.path }).catch(
          () => null,
        )
      : null;
    return { text: dec.decode(bytes), hash: h };
  };

  const setDoc = (t: string) => {
    if (!view) return;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: t } });
  };

  const load = async () => {
    setLoading(true);
    setErr("");
    try {
      const disk = await readDisk();
      setOriginal(disk.text);
      setHash(disk.hash);
      setDoc(disk.text);
      setDirty(false);
      setChangedOnDisk(false);
    } catch (e) {
      setErr(e instanceof Error ? e.message : `Could not open ${props.path}.`);
    } finally {
      setLoading(false);
    }
  };

  onMount(() => {
    view = new EditorView({
      parent: host!,
      state: EditorState.create({
        doc: "",
        extensions: [
          basicSetup,
          keymap.of([indentWithTab]),
          appTheme,
          language.of([]),
          wrap.of([]),
          ghostCompletion(
            () => props.path,
            () => aiComplete() && props.native,
          ),
          Prec.high(
            keymap.of([
              {
                key: "Mod-s",
                preventDefault: true,
                run: () => {
                  openReview();
                  return true;
                },
              },
            ]),
          ),
          // eslint-disable-next-line solid/reactivity -- runs in CodeMirror / event callbacks, read when called
          EditorView.updateListener.of((u) => {
            if (u.docChanged && original() !== null) setDirty(u.state.doc.toString() !== original());
          }),
        ],
      }),
    });
    void languageFor(props.path).then((ext) => view?.dispatch({ effects: language.reconfigure(ext) }));
    void load();
    // eslint-disable-next-line solid/reactivity -- runs in CodeMirror / event callbacks, read when called
    const off = props.registerReload?.((changed) => {
      if (changed !== props.path) return;
      if (!dirty()) void load().then(() => setMsg("The agent changed this file; showing its version."));
      else setChangedOnDisk(true);
    });
    onCleanup(() => off?.());
  });
  onCleanup(() => {
    view?.destroy();
    reviewView?.destroy();
  });

  const selection = (): { text: string; from: number; to: number } | null => {
    if (!view) return null;
    const s = view.state.selection.main;
    if (s.empty) return null;
    const from = view.state.doc.lineAt(s.from).number;
    const to = view.state.doc.lineAt(s.to).number;
    return { text: view.state.sliceDoc(s.from, s.to), from, to };
  };

  const ask = async (action: "explain" | "fix" | "improve" | "tests" | "review" | "custom", custom?: string) => {
    setErr("");
    const sel = selection();
    const where = sel ? `${props.path} lines ${sel.from}-${sel.to}` : props.path;
    const block = sel ? `\n\n\`\`\`\n${sel.text.slice(0, 8000)}\n\`\`\`` : "";
    let prompt: string;
    if (action === "explain")
      prompt = `Explain what this code in ${where} does, briefly, and anything risky in it.${block}`;
    else if (action === "fix")
      prompt = `Find and fix the bugs in ${where}. Change the file, then say what was wrong.${block}`;
    else if (action === "improve")
      prompt = `Improve ${where} (clarity, edge cases, performance) without changing behaviour. Change the file and list what you changed.${block}`;
    else if (action === "tests")
      prompt = `Write tests for ${where} that cover normal use, edge cases and failures, following the project's test setup. Run them.${block}`;
    else if (action === "review") {
      const before = original() ?? "";
      const after = text();
      if (before === after) {
        setMsg("There are no unsaved changes to review.");
        return;
      }
      prompt = `Review my unsaved edits to ${props.path} before I save them. Point out bugs, missed cases and style problems; do not change the file.\n\nBefore:\n\`\`\`\n${before.slice(0, 12000)}\n\`\`\`\n\nAfter:\n\`\`\`\n${after.slice(0, 12000)}\n\`\`\``;
    } else prompt = `In ${where}: ${custom ?? ""}${block}`;
    if (dirty() && action !== "review" && action !== "explain") {
      setErr("Save or undo your unsaved edits first, so the agent works on the same version you see.");
      return;
    }
    await props.onAsk(prompt);
    setMsg(props.busy ? "Sent to the agent; it reads it at its next step." : "Sent to the agent.");
  };

  const openReview = () => {
    if (!dirty()) {
      setMsg("Nothing to save.");
      return;
    }
    setReviewing(true);
    // eslint-disable-next-line solid/reactivity -- runs in CodeMirror / event callbacks, read when called
    queueMicrotask(() => {
      reviewView?.destroy();
      reviewView = new EditorView({
        parent: reviewHost!,
        state: EditorState.create({
          doc: text(),
          extensions: [
            basicSetup,
            appTheme,
            EditorView.editable.of(true),
            unifiedMergeView({ original: original() ?? "", mergeControls: true, collapseUnchanged: { margin: 3 } }),
          ],
        }),
      });
      void languageFor(props.path).then((ext) => reviewView?.dispatch({ effects: StateEffect.appendConfig.of(ext) }));
    });
  };

  const save = async (content: string, force = false) => {
    setSaving(true);
    setErr("");
    try {
      if (props.native) {
        const h = await invoke<string>("native_engine_file_write", {
          directory: props.directory,
          path: props.path,
          payload: Array.from(enc.encode(content)),
          expectedHash: force ? null : hash(),
        });
        setHash(h);
      } else {
        await client().experimental.file.write({
          location: { directory: props.directory },
          path: props.path,
          payload: enc.encode(content),
        });
      }
      setOriginal(content);
      if (text() !== content) setDoc(content);
      setDirty(false);
      setChangedOnDisk(false);
      setReviewing(false);
      setMsg(`Saved ${props.path.split("/").pop()}.`);
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      if (m.includes("CHANGED_ON_DISK")) {
        setChangedOnDisk(true);
        setReviewing(false);
        setErr("The file changed on disk since you opened it (an agent or another app). Compare before saving.");
      } else setErr(m);
    } finally {
      setSaving(false);
    }
  };

  const compareWithDisk = async () => {
    try {
      const disk = await readDisk();
      setOriginal(disk.text);
      setHash(disk.hash);
      setChangedOnDisk(false);
      setDirty(text() !== disk.text);
      openReview();
      setMsg("Comparing your version with the one on disk now. Undo the changes you do not want, then save.");
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  const close = () => {
    if (dirty()) setConfirmClose(true);
    else props.onClose();
  };

  return (
    <div class="code-editor">
      <div class="file-editor-bar code-editor-bar">
        <button type="button" class="btn btn-small" onClick={close}>
          Back
        </button>
        <span class="inspector-row-label" title={props.path}>
          {props.path.split("/").pop()}
          <Show when={dirty()}>
            <span class="code-dirty" title="Unsaved changes" aria-label="Unsaved changes">
              {" "}
              ●
            </span>
          </Show>
        </span>
        <button
          type="button"
          class="icon-btn"
          title={wrapOn() ? "Stop wrapping long lines" : "Wrap long lines"}
          aria-pressed={wrapOn()}
          onClick={() => {
            const next = !wrapOn();
            setWrapOn(next);
            view?.dispatch({ effects: wrap.reconfigure(next ? EditorView.lineWrapping : []) });
          }}
        >
          <Glyph name="menu" size={14} />
        </button>
        <Show when={props.native}>
          <button
            type="button"
            class="icon-btn"
            classList={{ "icon-btn-on": aiComplete() }}
            aria-pressed={aiComplete()}
            title={
              aiComplete()
                ? "AI completions on (grey text; Tab accepts, Esc dismisses)"
                : "Turn on AI completions (uses the helper model)"
            }
            onClick={() => setAiComplete((v) => !v)}
          >
            <Glyph name="spark" size={14} />
          </button>
        </Show>
        <button type="button" class="btn btn-small" onClick={() => props.onQuote(`\`${props.path}\``)}>
          Quote
        </button>
        <button type="button" class="btn btn-small btn-primary" disabled={!dirty() || saving()} onClick={openReview}>
          {saving() ? "Saving…" : "Save…"}
        </button>
      </div>

      <div class="code-ai-bar" role="toolbar" aria-label="Ask the agent about this file">
        <span class="muted">Agent:</span>
        <button type="button" class="btn btn-small btn-ghost" onClick={() => void ask("explain")}>
          Explain
        </button>
        <button type="button" class="btn btn-small btn-ghost" onClick={() => void ask("fix")}>
          Fix
        </button>
        <button type="button" class="btn btn-small btn-ghost" onClick={() => void ask("improve")}>
          Improve
        </button>
        <button type="button" class="btn btn-small btn-ghost" onClick={() => void ask("tests")}>
          Write tests
        </button>
        <button type="button" class="btn btn-small btn-ghost" disabled={!dirty()} onClick={() => void ask("review")}>
          Review my edits
        </button>
        <button type="button" class="btn btn-small btn-ghost" onClick={() => setAskOpen((v) => !v)}>
          Ask for a change…
        </button>
        <span class="muted code-ai-hint">Select code first to ask about just that part.</span>
      </div>
      <Show when={askOpen()}>
        <form
          class="host-add code-ask"
          onSubmit={(e) => {
            e.preventDefault();
            const t = askText().trim();
            if (!t) return;
            void ask("custom", t).then(() => {
              setAskText("");
              setAskOpen(false);
            });
          }}
        >
          <input
            class="input"
            value={askText()}
            placeholder="e.g. rename this to fetchUser and update the callers"
            aria-label="What should the agent change?"
            onInput={(e) => setAskText(e.currentTarget.value)}
          />
          <button type="submit" class="btn btn-small btn-primary" disabled={!askText().trim()}>
            Send
          </button>
        </form>
      </Show>

      <Show when={changedOnDisk()}>
        <div class="gateway-notice" role="alert">
          <Glyph name="file" size={16} />
          <div class="gateway-notice-body">
            <p>This file changed on disk while you have unsaved edits.</p>
          </div>
          <button type="button" class="btn btn-small" onClick={() => void compareWithDisk()}>
            Compare
          </button>
          <button type="button" class="btn btn-small btn-ghost" onClick={() => void load()}>
            Use the disk version
          </button>
        </div>
      </Show>
      <Show when={err()}>
        <p class="form-error" role="alert">
          {err()}
        </p>
      </Show>
      <Show when={msg() && !err()}>
        <p class="muted code-msg" role="status">
          {msg()}
        </p>
      </Show>
      <Show when={loading()}>
        <p class="muted">Opening…</p>
      </Show>
      <div class="code-editor-host" ref={host} />

      <Show when={reviewing()}>
        <Dialog title={`Save ${props.path.split("/").pop()}?`} wide onClose={() => setReviewing(false)}>
          <p class="muted">
            These are your changes against the file on disk. Undo any change you do not want (the arrow beside it), then
            save.
          </p>
          <div class="code-review-host" ref={reviewHost} />
          <div class="dialog-actions">
            <button type="button" class="btn" onClick={() => setReviewing(false)}>
              Keep editing
            </button>
            <button
              type="button"
              class="btn btn-primary"
              disabled={saving()}
              onClick={() => {
                const content = reviewView?.state.doc.toString() ?? text();
                void save(content);
              }}
            >
              {saving() ? "Saving…" : "Save"}
            </button>
          </div>
        </Dialog>
      </Show>

      <Show when={confirmClose()}>
        <Dialog title="Unsaved changes" onClose={() => setConfirmClose(false)}>
          <p>{props.path.split("/").pop()} has changes that are not saved.</p>
          <div class="dialog-actions">
            <button type="button" class="btn" onClick={() => setConfirmClose(false)}>
              Keep editing
            </button>
            <button
              type="button"
              class="btn btn-danger"
              onClick={() => {
                setConfirmClose(false);
                props.onClose();
              }}
            >
              Discard changes
            </button>
            <button
              type="button"
              class="btn btn-primary"
              onClick={() => {
                setConfirmClose(false);
                openReview();
              }}
            >
              Review and save
            </button>
          </div>
        </Dialog>
      </Show>
    </div>
  );
}
