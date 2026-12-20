// Search (sidebar Search, Cmd/Ctrl+K), laid out like Claude's: the box at the top, type tabs (All, Sessions, Projects,
// Automations, Agents, Settings), Recents and Actions when nothing is typed, and the keys at the bottom. Loaded sessions
// match at once (name, folder, machine); each engine's own search adds older sessions a moment after typing stops.
// Arrow keys move, Enter opens, Left/Right change type, Tab starts a new session with what was typed.

import { createEffect, createMemo, createSignal, For, on, onCleanup, Show, type JSX } from "solid-js";
import { listedSessionRows, machineName, onlineMachines, sessionRow } from "../engine/selectors";
import {
  folderName,
  isScratch,
  lastActivity,
  searchRows,
  sessionDot,
  sessionTitle,
  timeAgo,
  type SessionRow,
} from "../engine/sessions";
import { sessionKey, type Engine } from "../engine/store";
import type { Nav } from "../nav";
import { SECTION_LABELS, SETTINGS_INDEX } from "../screens/settingsIndex";
import type { Schedule } from "../settings/settings";
import { Glyph, type GlyphName } from "./glyphs";

export type SearchType = "all" | "sessions" | "projects" | "automations" | "settings";

export const SEARCH_TABS: readonly { id: SearchType; label: string }[] = [
  { id: "all", label: "All" },
  { id: "sessions", label: "Sessions" },
  { id: "projects", label: "Projects" },
  { id: "automations", label: "Automations" },
  { id: "settings", label: "Settings" },
];

export interface SearchItem {
  id: string;
  type: Exclude<SearchType, "all"> | "actions";
  label: string;
  meta?: string;
  icon: GlyphName;
  /** Something new happened here (unread session). */
  dot?: boolean;
  run: () => void;
}

const MAX = 30;
const DEBOUNCE_MS = 250;

/** Items of one type that match the words typed (every word somewhere in the label or meta). */
export function matchItems(items: readonly SearchItem[], query: string): SearchItem[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...items];
  return items.filter((i) => {
    const hay = `${i.label} ${i.meta ?? ""}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

export function CommandPalette(props: {
  engine: Engine;
  nav: Nav;
  schedules?: readonly Schedule[];
  onClose: () => void;
}): JSX.Element {
  const [query, setQuery] = createSignal("");
  const [tab, setTab] = createSignal<SearchType>("all");
  const [active, setActive] = createSignal(0);
  const [remote, setRemote] = createSignal<SessionRow[]>([]);
  const [searching, setSearching] = createSignal(false);
  let input: HTMLInputElement | undefined;
  let listEl: HTMLUListElement | undefined;

  const machine = (id: string) => machineName(props.engine, id);
  const many = () => props.engine.machines().length > 1;

  // Ask each engine too, a moment after typing stops; a newer query cancels an older answer.
  let seq = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  createEffect(
    on(query, (q) => {
      clearTimeout(timer);
      const text = q.trim();
      const mine = ++seq;
      if (text.length < 2) {
        setRemote([]);
        setSearching(false);
        return;
      }
      setSearching(true);
      timer = setTimeout(() => {
        void Promise.all(
          onlineMachines(props.engine).map((c) =>
            props.engine
              .searchSessions(c.machine.id, text)
              .then((list) => list.map((s) => sessionRow(props.engine, c.machine.id, s)))
              .catch(() => [] as SessionRow[]),
          ),
        ).then((lists) => {
          if (mine !== seq) return;
          setRemote(lists.flat());
          setSearching(false);
        });
      }, DEBOUNCE_MS);
    }),
  );
  onCleanup(() => clearTimeout(timer));

  const sessionItem = (r: SessionRow): SearchItem => ({
    id: `ses-${sessionKey(r.machineId, r.session.id)}`,
    type: "sessions",
    label: sessionTitle(r.session),
    meta: [folderName(r.directory) || "No folder", many() ? machine(r.machineId) : "", timeAgo(lastActivity(r.session))]
      .filter(Boolean)
      .join(" · "),
    icon: "chat",
    dot: sessionDot(r) !== null,
    run: () => props.nav.openSession({ machineId: r.machineId, sessionID: r.session.id }),
  });

  const sessions = createMemo((): SearchItem[] => {
    const rows = listedSessionRows(props.engine);
    const seen = new Set<string>();
    const out: SearchItem[] = [];
    const found = query().trim() ? [...searchRows(rows, query(), machine), ...remote()] : rows;
    for (const r of found) {
      const k = sessionKey(r.machineId, r.session.id);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(sessionItem(r));
      if (out.length >= MAX) break;
    }
    return out;
  });

  const projects = createMemo((): SearchItem[] => {
    const out: SearchItem[] = [];
    const seen = new Set<string>();
    for (const [mid, list] of Object.entries(props.engine.state.projects)) {
      for (const p of list ?? []) {
        if (
          !p.canonical ||
          seen.has(`${mid}\n${p.canonical}`) ||
          props.engine.isHiddenFolder(p.canonical) ||
          isScratch(p.canonical)
        )
          continue;
        seen.add(`${mid}\n${p.canonical}`);
        out.push({
          id: `proj-${mid}:${p.canonical}`,
          type: "projects",
          label: p.name || folderName(p.canonical),
          meta: many() ? `${p.canonical} · ${machine(mid)}` : p.canonical,
          icon: "folder",
          run: () => props.nav.newSession({ machineId: mid, directory: p.canonical }),
        });
      }
    }
    return matchItems(out, query());
  });

  const automations = createMemo((): SearchItem[] =>
    matchItems(
      (props.schedules ?? []).map((s) => ({
        id: `auto-${s.id}`,
        type: "automations" as const,
        label: s.name || s.prompt.slice(0, 60),
        meta: `${s.enabled ? s.cron : "Paused"} · ${folderName(s.directory) || "No folder"}`,
        icon: "bell" as const,
        run: () => props.nav.go("schedules"),
      })),
      query(),
    ),
  );

  const settings = createMemo((): SearchItem[] =>
    matchItems(
      SETTINGS_INDEX.map((e) => ({
        id: `set-${e.section}-${e.id}`,
        type: "settings" as const,
        label: e.title,
        meta: `${SECTION_LABELS[e.section]} ${e.keywords.join(" ")}`,
        icon: "sliders" as const,
        run: () => props.nav.openSettings(e.section),
      })),
      query(),
    ).map((i) => ({ ...i, meta: i.meta?.split(" ")[0] })),
  );

  const actions = createMemo((): SearchItem[] =>
    matchItems(
      [
        {
          id: "act-new",
          type: "actions",
          label: "New session",
          icon: "plus",
          run: () => props.nav.newSession(props.nav.project() ?? undefined),
        },
        { id: "act-agents", type: "actions", label: "Agents", icon: "spark", run: () => props.nav.go("agents") },
        { id: "act-plugins", type: "actions", label: "Plugins", icon: "cube", run: () => props.nav.go("plugins") },
        { id: "act-inbox", type: "actions", label: "Inbox", icon: "inbox", run: () => props.nav.go("inbox") },
        {
          id: "act-settings",
          type: "actions",
          label: "Settings",
          icon: "sliders",
          run: () => props.nav.openSettings("general"),
        },
      ],
      query(),
    ),
  );

  /** Grouped results for the chosen type; on All with nothing typed: Recents, then Actions. */
  const groups = createMemo((): { label: string; items: SearchItem[] }[] => {
    const q = query().trim();
    const t = tab();
    const g = (label: string, items: SearchItem[], n = 8) => ({ label, items: items.slice(0, n) });
    if (t === "sessions") return [g("Sessions", sessions(), MAX)];
    if (t === "projects") return [g("Projects", projects(), MAX)];
    if (t === "automations") return [g("Automations", automations(), MAX)];
    if (t === "settings") return [g("Settings", settings(), MAX)];
    if (!q) return [g("Recents", sessions()), g("Actions", actions().slice(0, 1))];
    return [
      g("Sessions", sessions()),
      g("Projects", projects(), 5),
      g("Automations", automations(), 5),
      g("Settings", settings(), 5),
      g("Actions", actions(), 5),
    ].filter((x) => x.items.length > 0);
  });
  const flat = createMemo(() => groups().flatMap((x) => x.items));
  createEffect(on([query, tab], () => setActive(0)));

  const run = (item: SearchItem | undefined) => {
    if (!item) return;
    props.onClose();
    item.run();
  };
  const cycle = (dir: -1 | 1) => {
    const i = SEARCH_TABS.findIndex((t) => t.id === tab());
    setTab(SEARCH_TABS[(i + dir + SEARCH_TABS.length) % SEARCH_TABS.length].id);
  };
  const compose = () => {
    const text = query().trim();
    props.onClose();
    props.nav.newSession(props.nav.project() ?? undefined);
    if (text) props.nav.setDraft("home", text);
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      props.onClose();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => Math.min(flat().length - 1, i + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => Math.max(0, i - 1));
    } else if (e.key === "ArrowLeft" && !query()) {
      e.preventDefault();
      cycle(-1);
    } else if (e.key === "ArrowRight" && !query()) {
      e.preventDefault();
      cycle(1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      run(flat()[active()]);
    } else if (e.key === "Tab" && !e.shiftKey) {
      e.preventDefault();
      compose();
    }
  };
  createEffect(() => {
    const i = active();
    listEl?.querySelector<HTMLElement>(`[data-index="${i}"]`)?.scrollIntoView?.({ block: "nearest" });
  });

  return (
    <div class="search-overlay" role="presentation" onClick={(e) => e.target === e.currentTarget && props.onClose()}>
      <div class="search-panel" role="dialog" aria-modal="true" aria-label="Search">
        <div class="search-panel-head">
          <input
            ref={(el) => {
              input = el;
              queueMicrotask(() => input?.focus());
            }}
            class="search-panel-input"
            type="search"
            role="combobox"
            aria-expanded="true"
            aria-controls="search-results"
            aria-activedescendant={flat()[active()] ? `search-item-${active()}` : undefined}
            aria-label="Search"
            placeholder="Search"
            value={query()}
            onInput={(e) => setQuery(e.currentTarget.value)}
            onKeyDown={onKey}
          />
          <button type="button" class="icon-button" aria-label="Close search" onClick={() => props.onClose()}>
            <Glyph name="close" size={18} />
          </button>
        </div>
        <div class="search-panel-tabs" role="tablist" aria-label="Search type">
          <For each={SEARCH_TABS}>
            {(t) => (
              <button
                type="button"
                role="tab"
                aria-selected={tab() === t.id}
                onClick={() => {
                  setTab(t.id);
                  input?.focus();
                }}
              >
                {t.label}
              </button>
            )}
          </For>
        </div>
        <div class="search-panel-body">
          <p class="sr-only" role="status">
            {searching() ? "Searching…" : flat().length === 0 ? "No results" : `${flat().length} results`}
          </p>
          <Show
            when={flat().length > 0}
            fallback={<p class="muted search-empty">{searching() ? "Searching…" : "Nothing matches."}</p>}
          >
            <ul id="search-results" ref={listEl} class="search-groups" role="listbox" aria-label="Results">
              <For each={groups()}>
                {(grp) => (
                  <li role="presentation">
                    <p class="search-group-label">{grp.label}</p>
                    <ul role="presentation">
                      <For each={grp.items}>
                        {(item) => {
                          const i = () => flat().indexOf(item);
                          return (
                            <li
                              id={`search-item-${i()}`}
                              role="option"
                              data-index={i()}
                              aria-selected={active() === i()}
                              class="search-item"
                              onMouseMove={() => setActive(i())}
                              onClick={() => run(item)}
                            >
                              <span class="search-item-icon">
                                <Glyph name={item.icon} size={16} />
                                <Show when={item.dot}>
                                  <span class="search-item-dot" aria-label="New activity" />
                                </Show>
                              </span>
                              <span class="search-item-label">{item.label}</span>
                              <Show when={item.meta}>
                                <span class="search-item-meta">· {item.meta}</span>
                              </Show>
                            </li>
                          );
                        }}
                      </For>
                    </ul>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </div>
        <div class="search-panel-foot" aria-hidden="true">
          <span>
            Close <kbd>Esc</kbd>
          </span>
          <span>
            Change type <kbd>←</kbd> <kbd>→</kbd>
          </span>
          <span>
            Open <kbd>↵</kbd>
          </span>
          <span class="search-foot-end">
            New session with this <kbd>Tab</kbd>
          </span>
        </div>
      </div>
    </div>
  );
}
