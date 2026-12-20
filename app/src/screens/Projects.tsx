// Projects: the folders each connected machine has worked in, as cards (as in Claude's app): most recently used first
// or by name, with a search box and New project. A card opens the project's sessions; its menu starts a session,
// manages worktrees or forgets the project's browser.

import { createMemo, createSignal, For, Show, type JSX } from "solid-js";
import { forgetProjectBrowser } from "../engine/browserProfiles";
import { listedSessionRows, onlineMachines } from "../engine/selectors";
import type { Engine } from "../engine/store";
import { folderName, isScratch, lastActivity, timeAgo, uniqueProjects } from "../engine/sessions";
import type { Project } from "../engine/types";
import type { Nav } from "../nav";
import { Glyph } from "../ui/glyphs";
import { createMenu, PopupMenu, type MenuEntry } from "../ui/Menu";
import { WorktreesDialog } from "../ui/WorktreesDialog";

export function Projects(props: { engine: Engine; nav: Nav }): JSX.Element {
  const online = createMemo(() => onlineMachines(props.engine));
  // Session count and newest session time per folder (the engine's own project times move whenever it reloads).
  const stats = createMemo(() => {
    const out: Stats = new Map();
    for (const r of listedSessionRows(props.engine)) {
      if (!r.directory) continue;
      const k = `${r.machineId}\n${r.directory}`;
      const prev = out.get(k) ?? { count: 0, last: 0 };
      out.set(k, { count: prev.count + 1, last: Math.max(prev.last, lastActivity(r.session)) });
    }
    return out;
  });

  const many = () => props.engine.machines().length > 1;
  const [query, setQuery] = createSignal("");
  const [searchOpen, setSearchOpen] = createSignal(false);
  const [byName, setByName] = createSignal(false);
  const matches = (p: Project, raw: string) => {
    const q = raw.trim().toLowerCase();
    return !q || `${p.name ?? ""} ${p.canonical}`.toLowerCase().includes(q);
  };

  return (
    <section class="screen" aria-labelledby="projects-title">
      <header class="screen-head">
        <h1 id="projects-title" class="screen-title">
          Projects
        </h1>
        <div class="screen-head-actions">
          <Show when={searchOpen()}>
            <input
              class="search-input"
              type="search"
              placeholder="Find a project"
              aria-label="Find a project"
              value={query()}
              ref={(el) => queueMicrotask(() => el.focus())}
              onInput={(e) => setQuery(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setQuery("");
                  setSearchOpen(false);
                }
              }}
            />
          </Show>
          <button
            type="button"
            class="icon-button"
            aria-label="Search projects"
            aria-pressed={searchOpen()}
            onClick={() => setSearchOpen((v) => !v)}
          >
            <Glyph name="search" size={17} />
          </button>
          <button
            type="button"
            class="icon-button"
            aria-label={byName() ? "Sort by last used" : "Sort by name"}
            title={byName() ? "Sorted by name" : "Sorted by last used"}
            onClick={() => setByName((v) => !v)}
          >
            <Glyph name="sliders" size={17} />
          </button>
          <button type="button" class="btn btn-primary" onClick={() => props.nav.newSession()}>
            New project
          </button>
        </div>
      </header>
      <Show when={online().length > 0} fallback={<p class="empty-note">Connect a machine to see its projects.</p>}>
        <For each={online()}>
          {(conn) => {
            const list = createMemo(() => {
              const st = stats();
              const nameOrder = byName();
              const q = query();
              const when = (p: ProjectLike) => lastOf(st, conn.machine.id, p);
              return uniqueProjects([...(props.engine.state.projects[conn.machine.id] ?? [])])
                .filter((p) => !props.engine.isHiddenFolder(p.canonical) && !isScratch(p.canonical) && matches(p, q))
                .sort((a, b) =>
                  nameOrder
                    ? (a.name || folderName(a.canonical)).localeCompare(b.name || folderName(b.canonical))
                    : when(b) - when(a),
                );
            });
            const count = (p: ProjectLike) => countOf(stats(), conn.machine.id, p);
            const used = createMemo(() => list().filter((p) => count(p) > 0));
            const unused = createMemo(() => list().filter((p) => count(p) === 0));
            return (
              <section class="project-group" aria-label={conn.machine.name}>
                <Show when={many()}>
                  <h2 class="group-title">
                    <Glyph name="server" size={16} /> {conn.machine.name}
                  </h2>
                </Show>
                <Show when={list().length > 0} fallback={<p class="empty-note">No projects yet on this machine.</p>}>
                  <Show when={used().length > 0}>
                    <ul class="project-grid">
                      <For each={used()}>
                        {(p) => (
                          <ProjectRow
                            nav={props.nav}
                            engine={props.engine}
                            machineId={conn.machine.id}
                            project={p}
                            stats={stats()}
                          />
                        )}
                      </For>
                    </ul>
                  </Show>
                  <Show when={unused().length > 0}>
                    <details class="fold" open={used().length === 0}>
                      <summary>Other folders without sessions ({unused().length})</summary>
                      <ul class="project-grid">
                        <For each={unused()}>
                          {(p) => (
                            <ProjectRow
                              nav={props.nav}
                              engine={props.engine}
                              machineId={conn.machine.id}
                              project={p}
                              stats={stats()}
                            />
                          )}
                        </For>
                      </ul>
                    </details>
                  </Show>
                </Show>
              </section>
            );
          }}
        </For>
      </Show>
    </section>
  );
}

type ProjectLike = { canonical: string; time: { created: number } };
type Stats = Map<string, { count: number; last: number }>;

/** Newest task time in a project folder, else when the project was first seen. */
function lastOf(stats: Stats, machineId: string, p: ProjectLike): number {
  return stats.get(`${machineId}\n${p.canonical}`)?.last || p.time.created;
}

function countOf(stats: Stats, machineId: string, p: ProjectLike): number {
  return stats.get(`${machineId}\n${p.canonical}`)?.count ?? 0;
}

function ProjectRow(props: {
  nav: Nav;
  engine: Engine;
  machineId: string;
  project: Project;
  stats: Stats;
}): JSX.Element {
  const ref = () => ({ machineId: props.machineId, directory: props.project.canonical });
  const n = () => countOf(props.stats, props.machineId, props.project);
  const name = () => props.project.name || folderName(props.project.canonical);
  const [wtOpen, setWtOpen] = createSignal(false);
  const menu = createMenu();
  const current = () =>
    props.nav.project()?.machineId === props.machineId && props.nav.project()?.directory === props.project.canonical;
  const openSessions = () => {
    props.nav.setProject(ref());
    props.nav.setFilter("project");
    props.nav.go("sessions");
  };
  const entries = (): MenuEntry[] => [
    { label: "New session here", icon: "plus", onSelect: () => props.nav.newSession(ref()) },
    ...(n() > 0 ? [{ label: "Show sessions", icon: "chat" as const, onSelect: openSessions }] : []),
    ...(props.project.vcs ? [{ label: "Worktrees", icon: "branch" as const, onSelect: () => setWtOpen(true) }] : []),
    { kind: "separator" },
    {
      label: "Forget this project's browser",
      icon: "globe",
      onSelect: () => {
        if (
          typeof globalThis.confirm === "function" &&
          !globalThis.confirm(`Clear cookies, cache and sign-ins of ${name()}'s browser?`)
        )
          return;
        void forgetProjectBrowser(props.project.canonical);
      },
    },
  ];
  return (
    <li class="project-card" aria-current={current() ? "true" : undefined}>
      <button
        type="button"
        class="project-card-main"
        title={props.project.canonical}
        onClick={() => (n() > 0 ? openSessions() : props.nav.newSession(ref()))}
      >
        <span class="project-icon" aria-hidden="true">
          <Glyph name={props.project.vcs ? "branch" : "folder"} size={18} />
        </span>
        <span class="project-main">
          <span class="project-name">{name()}</span>
          <span class="muted">
            {n() > 0
              ? `${timeAgo(lastOf(props.stats, props.machineId, props.project))} · ${n()} ${n() === 1 ? "session" : "sessions"}`
              : "No sessions yet"}
          </span>
        </span>
      </button>
      <button
        type="button"
        class="icon-button project-card-more"
        aria-label={`More for ${name()}`}
        aria-haspopup="menu"
        onClick={(e) => (menu.isOpen() ? menu.close() : menu.openAt({ el: e.currentTarget }))}
      >
        <Glyph name="more" size={16} />
      </button>
      <Show when={menu.anchor()}>
        {(a) => <PopupMenu label={`Actions for ${name()}`} anchor={a()} entries={entries()} onClose={menu.close} />}
      </Show>
      <Show when={wtOpen()}>
        <WorktreesDialog
          engine={props.engine}
          machineId={props.machineId}
          directory={props.project.canonical}
          onClose={() => setWtOpen(false)}
          onOpen={(dir) => {
            setWtOpen(false);
            props.nav.newSession({ machineId: props.machineId, directory: dir });
          }}
        />
      </Show>
    </li>
  );
}
