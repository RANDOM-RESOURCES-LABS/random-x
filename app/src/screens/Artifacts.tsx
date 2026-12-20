// Artifacts: everything agents made as an artifact (pages, diagrams, documents, code), from every project on every
// connected machine, newest first; as in Claude's library. Open one to see it with its versions and apply it to a file.
// Artifacts live in each project's `.random/artifacts/*.json`, so this reads them from the projects themselves.

import { createMemo, createSignal, For, Show, type JSX } from "solid-js";
import { createArtifactStore, type ArtifactItem, type ArtifactKind } from "../engine/artifacts";
import { machineName, onlineMachines } from "../engine/selectors";
import { folderName, timeAgo } from "../engine/sessions";
import type { Engine } from "../engine/store";
import { ArtifactPanel } from "../ui/ArtifactPanel";
import { Glyph, type GlyphName } from "../ui/glyphs";

const KIND: Record<ArtifactKind, { label: string; icon: GlyphName }> = {
  html: { label: "Page", icon: "globe" },
  svg: { label: "Picture", icon: "palette" },
  markdown: { label: "Document", icon: "file" },
  code: { label: "Code", icon: "terminal" },
  diff: { label: "Changes", icon: "branch" },
  screenshot: { label: "Screenshot", icon: "camera" },
};

const LOAD_LIMIT_MS = 6000;

type ProjectStore = ReturnType<typeof createArtifactStore> & { machineId: string; directory: string };

export function Artifacts(props: { engine: Engine }): JSX.Element {
  const [query, setQuery] = createSignal("");
  const [open, setOpen] = createSignal<{ store: ProjectStore; id: string } | null>(null);
  const many = () => props.engine.machines().length > 1;

  const projects = createMemo(() => {
    const out: { machineId: string; directory: string }[] = [];
    for (const c of onlineMachines(props.engine)) {
      for (const p of props.engine.state.projects[c.machine.id] ?? []) {
        if (p.canonical && !props.engine.isHiddenFolder(p.canonical))
          out.push({ machineId: c.machine.id, directory: p.canonical });
      }
    }
    return out;
  });

  // One store per project; each loads on its own (a slow or offline project only holds back its own artifacts, at
  // most LOAD_LIMIT_MS) and rows appear as soon as they arrive.
  const [pending, setPending] = createSignal(0);
  const stores = createMemo(() => {
    const list = projects().map((p) => {
      const s = createArtifactStore(props.engine, p.machineId, () => p.directory);
      return Object.assign(s, p) as ProjectStore;
    });
    setPending(list.length);
    for (const s of list) {
      void Promise.race([s.load(), new Promise((r) => setTimeout(r, LOAD_LIMIT_MS))])
        .catch(() => undefined)
        .finally(() => setPending((n) => Math.max(0, n - 1)));
    }
    return list;
  });
  const rows = createMemo(() => {
    const q = query().trim().toLowerCase();
    const out: { store: ProjectStore; item: ArtifactItem }[] = [];
    for (const s of stores()) for (const item of s.artifacts()) out.push({ store: s, item });
    return out
      .filter(({ store, item }) => !q || `${item.title} ${item.kind} ${store.directory}`.toLowerCase().includes(q))
      .sort((a, b) => b.item.updatedAt - a.item.updatedAt);
  });

  return (
    <section class="screen artifacts-screen" aria-labelledby="artifacts-title">
      <Show
        when={open()}
        fallback={
          <>
            <header class="screen-head">
              <div>
                <h1 id="artifacts-title" class="screen-title">
                  Artifacts
                </h1>
                <p class="settings-lead">Pages, pictures, documents and code your agents made, newest first.</p>
              </div>
              <div class="screen-head-actions">
                <input
                  class="search-input"
                  type="search"
                  placeholder="Find an artifact"
                  aria-label="Find an artifact"
                  value={query()}
                  onInput={(e) => setQuery(e.currentTarget.value)}
                />
              </div>
            </header>
            <Show
              when={rows().length > 0 || pending() === 0}
              fallback={<p class="muted">Looking through your projects…</p>}
            >
              <Show
                when={rows().length > 0}
                fallback={
                  <p class="empty-note">
                    {query().trim()
                      ? "No artifacts match."
                      : "No artifacts yet. Ask an agent to make a page, diagram or document and it shows up here."}
                  </p>
                }
              >
                <ul class="project-grid artifact-grid">
                  <For each={rows()}>
                    {({ store, item }) => (
                      <li class="project-card">
                        <button
                          type="button"
                          class="project-card-main"
                          onClick={() => {
                            store.setSelectedId(item.id);
                            setOpen({ store, id: item.id });
                          }}
                        >
                          <span class="project-icon" aria-hidden="true">
                            <Glyph name={KIND[item.kind]?.icon ?? "file"} size={18} />
                          </span>
                          <span class="project-main">
                            <span class="project-name">{item.title}</span>
                            <span class="muted">
                              {KIND[item.kind]?.label ?? item.kind} · {folderName(store.directory)}
                              {many() ? ` · ${machineName(props.engine, store.machineId)}` : ""} ·{" "}
                              {timeAgo(item.updatedAt)}
                              {item.versions.length > 1 ? ` · ${item.versions.length} versions` : ""}
                            </span>
                          </span>
                        </button>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            </Show>
          </>
        }
      >
        {(o) => (
          <>
            <header class="screen-head">
              <button type="button" class="btn btn-small" onClick={() => setOpen(null)}>
                <Glyph name="back" size={14} /> All artifacts
              </button>
              <span class="muted">{folderName(o().store.directory)}</span>
            </header>
            <div class="artifact-open">
              <ArtifactPanel store={o().store} />
            </div>
          </>
        )}
      </Show>
    </section>
  );
}
