// The sidebar, as in Claude's apps and Antigravity: New session, Automations, Plugins, Agents (Inbox while something
// waits, Search beside the toggle); then the sessions themselves,
// pinned first, then starred, then grouped (by project unless the person picks another grouping), each with a dot
// for working / needs you / failed / unread and a menu (right-click or "..."). Settings sit behind your name at the
// bottom. On wide windows it folds to a rail of icons; on phones it is a drawer.

import { createMemo, createSignal, For, onCleanup, Show, type JSX } from "solid-js";
import { listedSessionRows, machineName } from "../engine/selectors";
import { sessionMarks } from "../engine/sessions";
import {
  DOT_LABEL,
  folderName,
  GROUP_BY,
  GROUP_LABEL,
  lastActivity,
  sessionDot,
  sessionTitle,
  sidebarSections,
  SORT_BY,
  SORT_LABEL,
  timeAgo,
  type SessionRow,
} from "../engine/sessions";
import { sessionKey, type Engine } from "../engine/store";
import type { Nav, OpenSession, Screen, SettingsSection } from "../nav";
import { RELEASE_NOTES, unreadNotes } from "../platform/releaseNotes";
import { SIDEBAR_NAV_ITEMS, type SettingsApi, type SidebarNavItem } from "../settings/settings";
import { Avatar } from "./Avatar";
import { BrandMark, Wordmark } from "./Brand";
import { Glyph, type GlyphName } from "./glyphs";
import { createMenu, PopupMenu, type MenuEntry } from "./Menu";
import { Dialog } from "./Dialog";
import type { SessionActions } from "./SessionActions";

export type { Screen };

export function Sidebar(props: {
  engine: Engine;
  /** Open Search (the same dialog as Cmd/Ctrl+K). */
  onSearch: () => void;
  api: SettingsApi;
  nav: Nav;
  actions: SessionActions;
  screen: Screen;
  open: OpenSession | null;
  version: string;
  /** Phones: the drawer is showing. */
  drawer: boolean;
  onCloseDrawer: () => void;
  onResizeWidth?: (width: number) => void;
  onResetWidth?: () => void;
  /** Called when deleting a section also deletes sessions, so open ones can close cleanly. */
  onRemovedSession?: (machineId: string, sessionID: string) => void;
}): JSX.Element {
  const settings = () => props.api.settings;
  const collapsed = () => settings().sidebar.collapsed && !props.drawer;
  // Search is one app-wide dialog (App's CommandPalette, Cmd/Ctrl+K).
  const openSearch = () => {
    props.onSearch();
    props.onCloseDrawer();
  };
  const [resizing, setResizing] = createSignal(false);
  const [now, setNow] = createSignal(Date.now());
  const tick = setInterval(() => setNow(Date.now()), 60_000);
  onCleanup(() => clearInterval(tick));

  // eslint-disable-next-line solid/reactivity -- stable app-level handles
  const { engine, actions, onRemovedSession } = props;
  const inboxCount = () => Object.keys(engine.state.inbox).length;
  const allRows = createMemo(() => listedSessionRows(engine, props.open));
  const rowKeys = createMemo(() => new Set(allRows().map((r) => sessionKey(r.machineId, r.session.id))));
  const effectiveParent = (r: SessionRow): string | null => {
    const pid = (r.session as { parentID?: string | null }).parentID || sessionMarks(r.session).parentId;
    if (!pid || pid === r.session.id) return null;
    return rowKeys().has(sessionKey(r.machineId, pid)) ? pid : null;
  };
  const rows = createMemo(() => allRows().filter((r) => !effectiveParent(r)));
  const childrenByParent = createMemo(() => {
    const map = new Map<string, SessionRow[]>();
    for (const r of allRows()) {
      const pid = effectiveParent(r);
      if (!pid) continue;
      const k = sessionKey(r.machineId, pid);
      const list = map.get(k);
      if (list) list.push(r);
      else map.set(k, [r]);
    }
    return map;
  });
  const manyMachines = () => props.engine.machines().length > 1;
  const sections = createMemo(() =>
    sidebarSections(rows(), {
      groupBy: settings().sidebar.groupBy,
      sortBy: settings().sidebar.sortBy,
      now: now(),
      machineName: (id) => machineName(props.engine, id),
      manyMachines: manyMachines(),
    }),
  );

  /** The person's own sections, each with the sessions assigned to it.
   * Pinned and starred sessions are not repeated here — they have their own spots at the top.
   * Sessions inside a section are ordered by their explicit drag order, then by last activity. */
  const userSections = createMemo(() =>
    settings().sidebar.sections.map((sec) => ({
      ...sec,
      rows: rows()
        .filter((r) => {
          const m = sessionMarks(r.session);
          return m.section === sec.id && !m.pinned && !m.starred;
        })
        .sort((a, b) => {
          const ma = sessionMarks(a.session);
          const mb = sessionMarks(b.session);
          if (ma.order !== mb.order) return ma.order - mb.order;
          return lastActivity(b.session) - lastActivity(a.session);
        }),
    })),
  );

  /** Session keys that live in a user section (kept out of the automatic groups). */
  const sectionedKeys = createMemo(
    () => new Set(userSections().flatMap((s) => s.rows.map((r) => sessionKey(r.machineId, r.session.id)))),
  );

  /** Rows not pinned, not starred and not in a user section: these drive the automatic groups. */
  const plainRows = createMemo(() =>
    rows().filter((r) => {
      const m = sessionMarks(r.session);
      return !m.pinned && !m.starred && !sectionedKeys().has(sessionKey(r.machineId, r.session.id));
    }),
  );

  /** Automatic groups built only from plain rows. */
  const autoSections = createMemo(() =>
    sidebarSections(plainRows(), {
      groupBy: settings().sidebar.groupBy,
      sortBy: settings().sidebar.sortBy,
      now: now(),
      machineName: (id) => machineName(props.engine, id),
      manyMachines: manyMachines(),
    }),
  );

  /** Dialogs for the person's own sections. */
  const [creating, setCreating] = createSignal(false);
  const [newSectionName, setNewSectionName] = createSignal("");
  const [renaming, setRenaming] = createSignal<string | null>(null);
  const [renameName, setRenameName] = createSignal("");
  /** Which section is being deleted and whether its sessions are kept or deleted too. */
  const [deleting, setDeleting] = createSignal<{ id: string | null; mode: "keep" | "delete" | null }>({
    id: null,
    mode: null,
  });
  /** What is being dragged: a session (with its current section) or a section head. */
  const [dragged, setDragged] = createSignal<DragState | null>(null);

  const go = (s: Screen) => {
    props.nav.go(s);
    props.onCloseDrawer();
  };
  const setPref = <K extends keyof ReturnType<typeof settings>["sidebar"]>(
    k: K,
    v: ReturnType<typeof settings>["sidebar"][K],
  ) => props.api.update((d) => ({ ...d, sidebar: { ...d.sidebar, [k]: v } }));

  /** Add a new section. */
  const createSection = async () => {
    const label = newSectionName().trim();
    if (!label) return;
    if (settings().sidebar.sections.some((s) => s.label === label)) return setNewSectionName("");
    const id = `${label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${Date.now()}`;
    props.api.update((d) => ({
      ...d,
      sidebar: { ...d.sidebar, sections: [...d.sidebar.sections, { id, label }] },
    }));
    setCreating(false);
    setNewSectionName("");
  };

  /** Rename a section. */
  const renameSection = async (id: string) => {
    const label = renameName().trim();
    const current = settings().sidebar.sections.find((s) => s.id === id);
    if (!label || !current || label === current.label) {
      setRenaming(null);
      return;
    }
    props.api.update((d) => ({
      ...d,
      sidebar: {
        ...d.sidebar,
        sections: d.sidebar.sections.map((s) => (s.id === id ? { ...s, label } : s)),
      },
    }));
    setRenaming(null);
    setRenameName("");
  };

  /** Delete a section. mode "keep" unassigns its sessions (they fall back to automatic groups);
   * mode "delete" removes the section and deletes every session in it. */
  const deleteSection = async (id: string, mode: "keep" | "delete") => {
    const sessionRows = rows().filter((r) => sessionMarks(r.session).section === id);
    props.api.update((d) => ({
      ...d,
      sidebar: {
        ...d.sidebar,
        sections: d.sidebar.sections.filter((s) => s.id !== id),
      },
    }));
    setDeleting({ id: null, mode: null });
    if (mode === "keep") {
      await actions.run(async () => {
        for (const r of sessionRows) await engine.setMarks(r.machineId, r.session.id, { section: "" });
      });
    } else {
      await actions.run(async () => {
        const cleanups: Promise<void>[] = [];
        for (const r of sessionRows) {
          const done = await engine.deleteSession(r.machineId, r.session.id);
          onRemovedSession?.(r.machineId, r.session.id);
          if (done) cleanups.push(done.cleanup);
        }
        void Promise.all(cleanups).catch((e: unknown) => void actions.run(() => Promise.reject(e)));
      });
    }
  };

  /** Swap the drag order of two sessions (dragging one onto another). */
  const swapSessionOrder = async (aMachineId: string, aSessionID: string, bMachineId: string, bSessionID: string) => {
    const a = sessionMarks(engine.state.sessions[aMachineId]?.[aSessionID]);
    const b = sessionMarks(engine.state.sessions[bMachineId]?.[bSessionID]);
    const ao = a.order > 0 ? a.order : 0;
    const bo = b.order > 0 ? b.order : 0;
    await actions.run(async () => {
      if (ao === bo && ao === 0) {
        await engine.setMarks(aMachineId, aSessionID, { order: 1 });
        await engine.setMarks(bMachineId, bSessionID, { order: 2 });
      } else if (ao === bo) {
        await engine.setMarks(aMachineId, aSessionID, { order: ao + 1 });
      } else {
        await engine.setMarks(aMachineId, aSessionID, { order: bo });
        await engine.setMarks(bMachineId, bSessionID, { order: ao });
      }
    });
  };

  // Move session up / down (Alt+Shift+Arrow by default): reorders the open session inside its own section.
  const onAppShortcut = (e: Event) => {
    const id = (e as CustomEvent<string>).detail;
    if (id !== "moveSessionUp" && id !== "moveSessionDown") return;
    const open = props.open;
    if (!open) return;
    const sec = userSections().find((s) =>
      s.rows.some((r) => r.machineId === open.machineId && r.session.id === open.sessionID),
    );
    // Automatic groups are ordered by activity; only the person's own sections have a hand-made order.
    if (!sec) return;
    const idx = sec.rows.findIndex((r) => r.machineId === open.machineId && r.session.id === open.sessionID);
    const other = sec.rows[id === "moveSessionUp" ? idx - 1 : idx + 1];
    if (!other) return;
    // Give every row an explicit order first so a swap always moves exactly one place.
    void (async () => {
      for (const [i, r] of sec.rows.entries()) {
        if (sessionMarks(r.session).order !== i + 1) await engine.setMarks(r.machineId, r.session.id, { order: i + 1 });
      }
      await swapSessionOrder(open.machineId, open.sessionID, other.machineId, other.session.id);
    })();
  };
  document.addEventListener("random:shortcut", onAppShortcut);
  onCleanup(() => document.removeEventListener("random:shortcut", onAppShortcut));

  /** Move a session to a section (or back to automatic groups when sectionId is null), placing it at the end. */
  const moveSessionToSection = async (machineId: string, sessionID: string, sectionId: string | null) => {
    let order = 0;
    if (sectionId) {
      const inSection = rows().filter(
        (r) =>
          sessionMarks(r.session).section === sectionId &&
          !sessionMarks(r.session).pinned &&
          !sessionMarks(r.session).starred,
      );
      order = Math.max(0, ...inSection.map((r) => sessionMarks(r.session).order)) + 1;
    }
    await actions.run(() => engine.setMarks(machineId, sessionID, { section: sectionId ?? "", order }));
  };

  /** Swap two sections in the settings list. */
  const swapSections = async (aId: string, bId: string) => {
    const secs = settings().sidebar.sections;
    const ai = secs.findIndex((s) => s.id === aId);
    const bi = secs.findIndex((s) => s.id === bId);
    if (ai < 0 || bi < 0 || ai === bi) return;
    const next = [...secs];
    [next[ai], next[bi]] = [next[bi], next[ai]];
    props.api.update((d) => ({
      ...d,
      sidebar: { ...d.sidebar, sections: next },
    }));
  };

  const current = (): Screen => props.screen;
  // The links above the session list are the person's choice (Settings → Sessions → Sidebar); New session is always
  // first, the rest sit under More. Inbox also shows by itself while something waits. Search folds into the rail.
  const NAV_META: Record<SidebarNavItem, { label: string; icon: GlyphName }> = {
    search: { label: "Search", icon: "search" },
    sessions: { label: "All sessions", icon: "chat" },
    projects: { label: "Projects", icon: "folder" },
    inbox: { label: "Inbox", icon: "inbox" },
    schedules: { label: "Automations", icon: "bell" },
    artifacts: { label: "Artifacts", icon: "file" },
    plugins: { label: "Plugins", icon: "cube" },
    agents: { label: "Agents", icon: "spark" },
  };
  const NAV = createMemo((): { id: Screen | "new" | "search"; label: string; icon: GlyphName }[] => {
    const chosen = settings().sidebar.navItems;
    const list: { id: Screen | "new" | "search"; label: string; icon: GlyphName }[] = [
      { id: "new", label: "New session", icon: "plus" },
    ];
    for (const id of chosen) list.push({ id, ...NAV_META[id] });
    if (!chosen.includes("inbox") && inboxCount() > 0) list.splice(1, 0, { id: "inbox", ...NAV_META.inbox });
    return list;
  });
  const moreEntries = createMemo((): MenuEntry[] => {
    const chosen = settings().sidebar.navItems;
    const rest = SIDEBAR_NAV_ITEMS.filter((id) => !chosen.includes(id));
    const list: MenuEntry[] = rest.map((id) => ({
      label: NAV_META[id].label,
      icon: NAV_META[id].icon,
      onSelect: () => (id === "search" ? openSearch() : go(id)),
    }));
    if (list.length) list.push({ kind: "separator" });
    list.push({ label: "Customize sidebar…", icon: "sliders", onSelect: () => props.nav.openSettings("sessions") });
    return list;
  });
  const more = createMenu();

  const options = createMenu();
  const overviewMenu = createMenu();
  const overviewEntries = createMemo((): MenuEntry[] => {
    const list: MenuEntry[] = [];
    const currentRows = rows();
    const pinned = sections().pinned;
    const open = props.open;
    const addGroup = (title: string, items: SessionRow[]) => {
      if (!items.length) return;
      if (list.length) list.push({ kind: "separator" });
      list.push({ kind: "label", label: title });
      for (const r of items.slice(0, 8)) {
        list.push({
          label: sessionTitle(r.session),
          icon: "chat",
          checked: open?.machineId === r.machineId && open?.sessionID === r.session.id,
          onSelect: () => {
            props.nav.openSession({ machineId: r.machineId, sessionID: r.session.id });
            props.onCloseDrawer();
          },
        });
      }
    };
    addGroup("Pinned", pinned);
    addGroup(
      "Needs you",
      currentRows.filter((r) => r.state === "waiting"),
    );
    addGroup(
      "Working",
      currentRows.filter((r) => r.state === "working" || r.state === "retrying"),
    );
    addGroup(
      "Recent",
      currentRows.filter((r) => !sessionMarks(r.session).pinned && r.state !== "waiting" && r.state !== "working"),
    );
    return list.length ? list : [{ kind: "label", label: "No sessions yet" }];
  });
  const optionEntries = (): MenuEntry[] => [
    { kind: "label", label: "Group by" },
    ...GROUP_BY.map((g) => ({
      label: GROUP_LABEL[g],
      checked: settings().sidebar.groupBy === g,
      onSelect: () => setPref("groupBy", g),
    })),
    { kind: "separator" },
    { kind: "label", label: "Sort by" },
    ...SORT_BY.map((s) => ({
      label: SORT_LABEL[s],
      checked: settings().sidebar.sortBy === s,
      onSelect: () => setPref("sortBy", s),
    })),
    { kind: "separator" },
    {
      label: "Show details",
      checked: settings().sidebar.details,
      onSelect: () => setPref("details", !settings().sidebar.details),
    },
    {
      label: "Show empty groups",
      checked: settings().sidebar.showEmptyGroups,
      onSelect: () => setPref("showEmptyGroups", !settings().sidebar.showEmptyGroups),
    },
    { kind: "separator" },
    { label: "All sessions", icon: "chat", onSelect: () => go("sessions") },
    { label: "Projects", icon: "folder", onSelect: () => go("projects") },
    { label: "Archived sessions", icon: "archive", onSelect: () => go("sessions") },
  ];

  return (
    <nav
      class="sidebar"
      aria-label="Main"
      data-collapsed={collapsed() ? "" : undefined}
      data-drawer={props.drawer ? "" : undefined}
    >
      <Show when={!collapsed() && !props.drawer && props.onResizeWidth}>
        <div
          class="sidebar-resizer"
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label="Resize sidebar"
          title="Drag to resize sidebar (double-click to reset)"
          data-resizing={resizing() ? "" : undefined}
          onDblClick={() => props.onResetWidth?.()}
          onKeyDown={(e) => {
            if (e.key === "ArrowRight") {
              e.preventDefault();
              const cur = (e.currentTarget.parentElement?.getBoundingClientRect().width ?? 264) + 16;
              props.onResizeWidth?.(cur);
            } else if (e.key === "ArrowLeft") {
              e.preventDefault();
              const cur = (e.currentTarget.parentElement?.getBoundingClientRect().width ?? 264) - 16;
              props.onResizeWidth?.(cur);
            } else if (e.key === "Home") {
              e.preventDefault();
              props.onResetWidth?.();
            }
          }}
          onMouseDown={(e) => {
            e.preventDefault();
            setResizing(true);
            const prevSelect = document.body.style.userSelect;
            document.body.style.userSelect = "none";
            const onMove = (ev: MouseEvent) => props.onResizeWidth?.(ev.clientX);
            const onUp = () => {
              setResizing(false);
              document.body.style.userSelect = prevSelect;
              window.removeEventListener("mousemove", onMove);
              window.removeEventListener("mouseup", onUp);
            };
            window.addEventListener("mousemove", onMove);
            window.addEventListener("mouseup", onUp);
          }}
        />
      </Show>
      <div class="sidebar-top">
        <Show when={!collapsed()}>
          <div class="brand">
            <BrandMark />
            <Wordmark class="brand-name" height={13} />
          </div>
        </Show>
        <button
          type="button"
          class="icon-button sidebar-toggle"
          aria-label={props.drawer ? "Close menu" : collapsed() ? "Open sidebar" : "Close sidebar"}
          aria-expanded={!collapsed()}
          onClick={() => (props.drawer ? props.onCloseDrawer() : setPref("collapsed", !settings().sidebar.collapsed))}
        >
          <Glyph name={props.drawer ? "close" : "panel"} size={18} />
        </button>
      </div>

      <ul class="nav">
        <For each={NAV()}>
          {(item) => {
            const count = () => (item.id === "inbox" ? inboxCount() : 0);
            return (
              <li>
                <button
                  type="button"
                  class="nav-item"
                  data-kind={item.id === "new" ? "new" : undefined}
                  aria-current={current() === item.id ? "page" : undefined}
                  aria-label={count() > 0 ? `${item.label}, ${count()} waiting` : item.label}
                  title={collapsed() ? item.label : undefined}
                  onClick={() => {
                    if (item.id === "new") {
                      props.nav.newSession(props.nav.project() ?? undefined);
                      props.onCloseDrawer();
                    } else if (item.id === "search") openSearch();
                    else go(item.id);
                  }}
                >
                  <Glyph name={item.icon} size={18} />
                  <span class="nav-label">{item.label}</span>
                  <Show when={count() > 0}>
                    <span class="nav-count" aria-hidden="true">
                      {count()}
                    </span>
                  </Show>
                </button>
              </li>
            );
          }}
        </For>
        <li>
          <button
            type="button"
            class="nav-item"
            aria-label="More"
            title={collapsed() ? "More" : undefined}
            aria-haspopup="menu"
            aria-expanded={more.isOpen()}
            onClick={(e) => (more.isOpen() ? more.close() : more.openAt({ el: e.currentTarget }))}
          >
            <Glyph name="more" size={18} />
            <span class="nav-label">More</span>
          </button>
          <Show when={more.anchor()}>
            {(a) => <PopupMenu label="More" anchor={a()} entries={moreEntries()} onClose={more.close} />}
          </Show>
        </li>
      </ul>

      <Show when={collapsed()}>
        <div class="sidebar-collapsed-overview">
          <button
            type="button"
            class="nav-item"
            aria-label="Sessions overview"
            title="Sessions overview"
            aria-haspopup="menu"
            aria-expanded={overviewMenu.isOpen()}
            onClick={(e) =>
              overviewMenu.isOpen() ? overviewMenu.close() : overviewMenu.openAt({ el: e.currentTarget })
            }
          >
            <Glyph name="list" size={18} />
          </button>
          <Show when={overviewMenu.anchor()}>
            {(a) => (
              <PopupMenu
                label="Sessions overview"
                anchor={a()}
                entries={overviewEntries()}
                onClose={overviewMenu.close}
              />
            )}
          </Show>
        </div>
      </Show>

      <Show when={!collapsed()}>
        <div class="sidebar-list">
          <div class="sidebar-list-head">
            <span>Recent</span>
            <button
              type="button"
              class="icon-button"
              aria-label="Sidebar options: group, sort, details"
              aria-haspopup="menu"
              aria-expanded={options.isOpen()}
              onClick={(e) => (options.isOpen() ? options.close() : options.openAt({ el: e.currentTarget }))}
            >
              <Glyph name="sliders" size={16} />
            </button>
            <Show when={options.anchor()}>
              {(a) => (
                <PopupMenu label="Sidebar options" anchor={a()} entries={optionEntries()} onClose={options.close} />
              )}
            </Show>
            <button
              type="button"
              class="icon-button new-section"
              aria-label="New section"
              title="New section"
              onClick={() => {
                setNewSectionName("");
                setCreating(true);
              }}
            >
              <Glyph name="plus" size={16} />
            </button>
          </div>
          <Show
            when={rows().length > 0 || userSections().length > 0}
            fallback={<p class="sidebar-empty">No sessions yet. Start one with New session.</p>}
          >
            <Show when={sections().pinned.length > 0}>
              <SessionGroup label="Pinned" icon="pin" rows={sections().pinned} {...rowProps()} />
            </Show>
            <Show when={sections().starred.length > 0}>
              <SessionGroup label="Starred" icon="star" rows={sections().starred} {...rowProps()} />
            </Show>
            {/* The person's own sections (empty ones stay visible when Show empty groups is on or during drag). */}
            <For
              each={userSections().filter(
                (sec) => settings().sidebar.showEmptyGroups || sec.rows.length > 0 || Boolean(dragged()),
              )}
            >
              {(sec) => (
                <SessionGroup
                  label={sec.label}
                  icon="list"
                  rows={sec.rows}
                  {...rowProps()}
                  section={sec.id}
                  onRename={() => {
                    setRenameName(sec.label);
                    setRenaming(sec.id);
                  }}
                  onDelete={() => setDeleting({ id: sec.id, mode: null })}
                />
              )}
            </For>
            {/* Automatic groups: only sessions not in a user section (and not pinned/starred). */}
            <For each={autoSections().groups}>
              {(g) => (
                <SessionGroup
                  label={settings().sidebar.groupBy === "none" ? "" : g.label}
                  rows={g.rows}
                  {...rowProps()}
                />
              )}
            </For>
          </Show>
        </div>
      </Show>

      <AccountMenu
        api={props.api}
        version={props.version}
        current={current()}
        collapsed={collapsed()}
        onPick={(id) => {
          props.nav.openSettings(id);
          props.onCloseDrawer();
        }}
      />

      {/* Create a section. */}
      <Show when={creating()}>
        <Dialog title="New section" onClose={() => setCreating(false)}>
          <form
            class="form"
            onSubmit={(e) => {
              e.preventDefault();
              void createSection();
            }}
          >
            <label class="field">
              <span>Section name</span>
              <input
                value={newSectionName()}
                onInput={(e) => setNewSectionName(e.currentTarget.value)}
                autofocus
                onFocus={(e) => e.currentTarget.select()}
              />
            </label>
            <div class="dialog-actions">
              <button type="button" class="btn" onClick={() => setCreating(false)}>
                Cancel
              </button>
              <button type="submit" class="btn btn-primary">
                Create
              </button>
            </div>
          </form>
        </Dialog>
      </Show>

      {/* Rename a section. */}
      <Show when={renaming() !== null}>
        <Dialog title="Rename section" onClose={() => setRenaming(null)}>
          <form
            class="form"
            onSubmit={(e) => {
              e.preventDefault();
              const id = renaming();
              if (!id) return;
              void renameSection(id);
            }}
          >
            <label class="field">
              <span>Name</span>
              <input
                value={renameName()}
                onInput={(e) => setRenameName(e.currentTarget.value)}
                autofocus
                onFocus={(e) => e.currentTarget.select()}
              />
            </label>
            <div class="dialog-actions">
              <button type="button" class="btn" onClick={() => setRenaming(null)}>
                Cancel
              </button>
              <button type="submit" class="btn btn-primary">
                Save
              </button>
            </div>
          </form>
        </Dialog>
      </Show>

      {/* Delete a section. */}
      <Show when={deleting().id !== null}>
        <Dialog title="Delete section?" onClose={() => setDeleting({ id: null, mode: null })}>
          <p>
            Sessions in{" "}
            <strong>{settings().sidebar.sections.find((s) => s.id === deleting().id)?.label ?? "this section"}</strong>{" "}
            will be affected. What should happen to them?
          </p>
          <div class="dialog-actions">
            <button type="button" class="btn" onClick={() => setDeleting({ id: null, mode: null })}>
              Cancel
            </button>
            <button
              type="button"
              class="btn"
              onClick={() => {
                const id = deleting().id;
                if (!id) return;
                void deleteSection(id, "keep");
              }}
            >
              Delete section, keep sessions
            </button>
            <button
              type="button"
              class="btn btn-danger"
              onClick={() => {
                const id = deleting().id;
                if (!id) return;
                void deleteSection(id, "delete");
              }}
            >
              Delete section and sessions
            </button>
          </div>
        </Dialog>
      </Show>
    </nav>
  );

  function rowProps() {
    return {
      engine: props.engine,
      actions: props.actions,
      open: props.open,
      details: settings().sidebar.details,
      statusLabels: settings().sidebar.statusLabels,
      manyMachines: manyMachines(),
      now: now(),
      childrenByParent: childrenByParent(),
      dragged: dragged(),
      setDragged,
      swapSessionOrder,
      moveSessionToSection,
      swapSections,
      onOpen: (t: OpenSession) => {
        props.nav.openSession(t);
        props.onCloseDrawer();
      },
    };
  }
}

interface RowProps {
  engine: Engine;
  actions: SessionActions;
  open: OpenSession | null;
  details: boolean;
  statusLabels: boolean;
  manyMachines: boolean;
  now: number;
  childrenByParent: Map<string, SessionRow[]>;
  dragged: DragState | null;
  setDragged: (s: DragState | null) => void;
  swapSessionOrder: (aMachineId: string, aSessionID: string, bMachineId: string, bSessionID: string) => void;
  moveSessionToSection: (machineId: string, sessionID: string, sectionId: string | null) => void;
  swapSections: (aId: string, bId: string) => void;
  onOpen: (t: OpenSession) => void;
}

type DragState =
  | { kind: "session"; machineId: string; sessionID: string; fromSectionId: string | null }
  | { kind: "section"; sectionId: string };

let groupSeq = 0;

function SessionGroup(
  props: RowProps & {
    label: string;
    icon?: GlyphName;
    rows: SessionRow[];
    /** The id of this person's section (undefined for automatic groups). */
    section?: string;
    onRename?: () => void;
    onDelete?: () => void;
  },
): JSX.Element {
  const [folded, setFolded] = createSignal(false);
  const [dragOver, setDragOver] = createSignal(false);
  const menu = createMenu();
  const id = `session-group-${++groupSeq}`;
  const isSection = () => !!props.section;
  const isDraggingSection = () =>
    props.dragged?.kind === "section" && !!props.section && props.dragged.sectionId === props.section;

  const onHeadDragStart = (e: DragEvent) => {
    if (!props.section) return;
    props.setDragged({ kind: "section", sectionId: props.section });
    if (e.dataTransfer) {
      e.dataTransfer.setData("random-x/drag", JSON.stringify({ kind: "section", sectionId: props.section }));
      e.dataTransfer.effectAllowed = "move";
    }
  };
  const onHeadDragEnd = () => {
    setDragOver(false);
    props.setDragged(null);
  };
  const onGroupDragOver = (e: DragEvent) => {
    const d = props.dragged;
    if (!d) return;
    if (d.kind === "section" && (!props.section || d.sectionId === props.section)) return;
    if (d.kind === "session" && d.fromSectionId === (props.section ?? null)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    setDragOver(true);
  };
  const onGroupDragLeave = (e: DragEvent) => {
    const cur = e.currentTarget as HTMLElement | null;
    if (cur && e.relatedTarget instanceof Node && cur.contains(e.relatedTarget)) return;
    setDragOver(false);
  };
  const onGroupDrop = (e: DragEvent) => {
    const d = props.dragged;
    setDragOver(false);
    if (!d) return;
    if (d.kind === "section") {
      if (!props.section || d.sectionId === props.section) {
        props.setDragged(null);
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      void props.swapSections(d.sectionId, props.section);
      props.setDragged(null);
      return;
    }
    if (d.kind === "session") {
      const targetSection = props.section ?? null;
      if (d.fromSectionId === targetSection) {
        props.setDragged(null);
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      void props.moveSessionToSection(d.machineId, d.sessionID, targetSection);
      props.setDragged(null);
    }
  };

  return (
    <section
      class="session-group"
      aria-labelledby={props.label ? id : undefined}
      data-drag-over={dragOver() ? "" : undefined}
      onDragOver={onGroupDragOver}
      onDragLeave={onGroupDragLeave}
      onDrop={onGroupDrop}
    >
      <Show when={props.label}>
        <div class="session-group-head-row">
          <button
            type="button"
            id={id}
            class="session-group-head"
            aria-expanded={!folded()}
            data-dragging={isDraggingSection() ? "" : undefined}
            onClick={() => setFolded(!folded())}
            onDragStart={onHeadDragStart}
            onDragEnd={onHeadDragEnd}
            draggable={isSection()}
          >
            <Show when={isSection()}>
              <span class="drag-handle" aria-hidden="true">
                <span class="drag-lines" />
              </span>
            </Show>
            <Show when={props.icon}>{(i) => <Glyph name={i()} size={13} />}</Show>
            <span class="session-group-label">{props.label}</span>
            <Glyph name="chevron" size={12} />
          </button>
          <Show when={isSection()}>
            <button
              type="button"
              class="icon-button session-more"
              aria-label={`Options for ${props.label}`}
              aria-haspopup="menu"
              aria-expanded={menu.isOpen()}
              onClick={(e) => (menu.isOpen() ? menu.close() : menu.openAt({ el: e.currentTarget }))}
            >
              <Glyph name="more" size={16} />
            </button>
            <Show when={menu.anchor()}>
              {(a) => {
                const onRename = props.onRename;
                const onDelete = props.onDelete;
                const entries: MenuEntry[] = [];
                if (onRename)
                  entries.push({
                    label: "Rename…",
                    icon: "pen",
                    onSelect: () => {
                      menu.close();
                      onRename();
                    },
                  });
                if (onDelete)
                  entries.push({
                    label: "Delete…",
                    icon: "trash",
                    danger: true,
                    onSelect: () => {
                      menu.close();
                      onDelete();
                    },
                  });
                return (
                  <PopupMenu label={`Options for ${props.label}`} anchor={a()} entries={entries} onClose={menu.close} />
                );
              }}
            </Show>
          </Show>
        </div>
      </Show>
      <Show when={!folded()}>
        <Show
          when={props.rows.length > 0}
          fallback={
            <Show when={isSection()}>
              <p class="section-empty">Drag a session here</p>
            </Show>
          }
        >
          <ul class="session-items">
            <For each={props.rows}>{(row) => <SessionItem {...props} row={row} />}</For>
          </ul>
        </Show>
      </Show>
    </section>
  );
}

function SessionItem(props: RowProps & { row: SessionRow }): JSX.Element {
  const menu = createMenu();
  const [dragOver, setDragOver] = createSignal(false);
  const [childrenCollapsed, setChildrenCollapsed] = createSignal(false);
  const dot = () => sessionDot(props.row);
  const isOpen = () => props.open?.machineId === props.row.machineId && props.open?.sessionID === props.row.session.id;
  const title = () => sessionTitle(props.row.session);
  const ref = () => ({ machineId: props.row.machineId, sessionID: props.row.session.id });
  const sectionId = () => sessionMarks(props.row.session).section || null;
  const isDragging = () =>
    props.dragged?.kind === "session" &&
    props.dragged.machineId === props.row.machineId &&
    props.dragged.sessionID === props.row.session.id;

  const onSessionDragStart = (e: DragEvent) => {
    const r = ref();
    const fromSectionId = sectionId();
    props.setDragged({ kind: "session", machineId: r.machineId, sessionID: r.sessionID, fromSectionId });
    if (e.dataTransfer) {
      e.dataTransfer.setData(
        "random-x/drag",
        JSON.stringify({ kind: "session", machineId: r.machineId, sessionID: r.sessionID, fromSectionId }),
      );
      e.dataTransfer.effectAllowed = "move";
    }
  };
  const onSessionDragEnd = () => {
    setDragOver(false);
    props.setDragged(null);
  };
  const onSessionDragOver = (e: DragEvent) => {
    const d = props.dragged;
    if (!d || d.kind !== "session") return;
    if (d.machineId === props.row.machineId && d.sessionID === props.row.session.id) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    setDragOver(true);
  };
  const onSessionDragLeave = (e: DragEvent) => {
    const cur = e.currentTarget as HTMLElement | null;
    if (cur && e.relatedTarget instanceof Node && cur.contains(e.relatedTarget)) return;
    setDragOver(false);
  };
  const onSessionDrop = (e: DragEvent) => {
    const d = props.dragged;
    setDragOver(false);
    if (!d || d.kind !== "session") return;
    e.preventDefault();
    e.stopPropagation();
    const r = ref();
    if (d.machineId === r.machineId && d.sessionID === r.sessionID) {
      props.setDragged(null);
      return;
    }
    const targetSection = sectionId();
    // Same section: swap order. Different section: move to this section.
    if (targetSection === d.fromSectionId) {
      void props.swapSessionOrder(d.machineId, d.sessionID, r.machineId, r.sessionID);
    } else {
      void props.moveSessionToSection(d.machineId, d.sessionID, targetSection);
    }
    props.setDragged(null);
  };
  const children = () => props.childrenByParent.get(sessionKey(props.row.machineId, props.row.session.id)) ?? [];
  return (
    <>
      <li
        class="session-item"
        aria-current={isOpen() ? "page" : undefined}
        data-dot={dot() ?? undefined}
        data-menu={menu.isOpen() ? "" : undefined}
        data-dragging={isDragging() ? "" : undefined}
        data-drag-over={dragOver() ? "" : undefined}
        onContextMenu={(e) => {
          e.preventDefault();
          menu.openAt({ x: e.clientX, y: e.clientY });
        }}
        onDragStart={onSessionDragStart}
        onDragEnd={onSessionDragEnd}
        onDragOver={onSessionDragOver}
        onDragLeave={onSessionDragLeave}
        onDrop={onSessionDrop}
        draggable
      >
        <span class="drag-handle" aria-hidden="true">
          <span class="drag-lines" />
        </span>
        <button
          type="button"
          class="session-open"
          aria-current={isOpen() ? "page" : undefined}
          aria-label={dot() ? `${title()}, ${DOT_LABEL[dot()!]}` : title()}
          onClick={() => props.onOpen(ref())}
        >
          <span class="session-dot" aria-hidden="true" />
          <span class="session-text">
            <span class="session-name">{title()}</span>
            <Show when={props.details}>
              <span class="session-sub">
                {folderName(props.row.directory)}
                {props.manyMachines ? ` · ${machineName(props.engine, props.row.machineId)}` : ""} ·{" "}
                {timeAgo(lastActivity(props.row.session), props.now)}
              </span>
            </Show>
          </span>
          <Show
            when={
              props.statusLabels &&
              (props.row.state === "waiting" ||
                (props.row.state === "done" &&
                  (sessionMarks(props.row.session).unread || sessionMarks(props.row.session).completedAt > 0)))
            }
          >
            <span class="session-status-chip" data-tone={props.row.state === "waiting" ? "blocked" : undefined}>
              {props.row.state === "waiting"
                ? "Blocked"
                : sessionMarks(props.row.session).unread
                  ? "Ready for review"
                  : "Done"}
            </span>
          </Show>
        </button>
        <Show when={children().length > 0}>
          <button
            type="button"
            class="session-fold-btn"
            aria-expanded={!childrenCollapsed()}
            aria-label={
              childrenCollapsed() ? `Expand ${children().length} nested` : `Collapse ${children().length} nested`
            }
            title={childrenCollapsed() ? `Show ${children().length} nested` : `Hide ${children().length} nested`}
            onClick={(e) => {
              e.stopPropagation();
              setChildrenCollapsed((v) => !v);
            }}
          >
            <span class="session-fold-count">{children().length}</span>
            <Glyph name="chevron" size={12} />
          </button>
        </Show>
        <button
          type="button"
          class="icon-button session-more"
          aria-label={`More for ${title()}`}
          aria-haspopup="menu"
          aria-expanded={menu.isOpen()}
          onClick={(e) => (menu.isOpen() ? menu.close() : menu.openAt({ el: e.currentTarget }))}
        >
          <Glyph name="more" size={16} />
        </button>
        <Show when={menu.anchor()}>
          {(a) => (
            <PopupMenu
              label={`Actions for ${title()}`}
              anchor={a()}
              entries={props.actions.entries(
                { machineId: props.row.machineId, session: props.row.session },
                props.row.state,
                props.open ? `${props.open.machineId}:${props.open.sessionID}` : null,
              )}
              onClose={menu.close}
            />
          )}
        </Show>
      </li>
      <Show when={children().length > 0 && !childrenCollapsed()}>
        <ul class="session-children" aria-label={`Nested sessions of ${title()}`}>
          <For each={children()}>
            {(child) => {
              const childDot = () => sessionDot(child);
              const childOpen = () =>
                props.open?.machineId === child.machineId && props.open?.sessionID === child.session.id;
              const childMenu = createMenu();
              const childTitle = () => sessionTitle(child.session);
              return (
                <li
                  class="session-child"
                  aria-current={childOpen() ? "page" : undefined}
                  data-dot={childDot() ?? undefined}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    childMenu.openAt({ x: e.clientX, y: e.clientY });
                  }}
                >
                  <button
                    type="button"
                    class="session-child-btn"
                    onClick={() => props.onOpen({ machineId: child.machineId, sessionID: child.session.id })}
                  >
                    <span class="session-dot" aria-hidden="true" />
                    <span class="session-name">{childTitle()}</span>
                  </button>
                  <Show when={childMenu.anchor()}>
                    {(a) => (
                      <PopupMenu
                        label={`Actions for ${childTitle()}`}
                        anchor={a()}
                        entries={props.actions.entries(
                          { machineId: child.machineId, session: child.session },
                          child.state,
                          props.open ? `${props.open.machineId}:${props.open.sessionID}` : null,
                        )}
                        onClose={childMenu.close}
                      />
                    )}
                  </Show>
                </li>
              );
            }}
          </For>
        </ul>
      </Show>
    </>
  );
}

/** Your name at the bottom of the sidebar; opens Settings, Machines, What's new (with a dot after an update). */
function AccountMenu(props: {
  api: SettingsApi;
  version: string;
  current: Screen;
  collapsed: boolean;
  onPick: (id: SettingsSection) => void;
}): JSX.Element {
  const menu = createMenu();
  const settings = () => props.api.settings;
  const news = () => unreadNotes(RELEASE_NOTES, settings().seenWhatsNew).length > 0;
  return (
    <div class="sidebar-foot">
      <button
        type="button"
        class="account-button"
        aria-haspopup="menu"
        aria-expanded={menu.isOpen()}
        aria-label={`${settings().user.name}: settings, machines, what's new${news() ? " (new release notes)" : ""}`}
        data-active={props.current === "settings" ? "" : undefined}
        data-news={news() ? "" : undefined}
        onClick={(e) => (menu.isOpen() ? menu.close() : menu.openAt({ el: e.currentTarget }))}
        onKeyDown={(e) => {
          if (e.key === "ArrowUp" || e.key === "ArrowDown") {
            e.preventDefault();
            menu.openAt({ el: e.currentTarget });
          }
        }}
      >
        <Avatar kind="user" settings={settings()} size={28} />
        <Show when={!props.collapsed}>
          <span class="sidebar-user">{settings().user.name}</span>
          <Glyph name="chevron" size={14} />
        </Show>
      </button>
      <Show when={menu.anchor()}>
        {(a) => (
          <PopupMenu
            label="Settings, machines, what's new"
            anchor={a()}
            onClose={menu.close}
            entries={[
              { label: "Settings", icon: "sliders", onSelect: () => props.onPick("general") },
              { label: "Usage", icon: "cube", onSelect: () => props.onPick("models") },
              {
                label: "What's new",
                icon: "spark",
                onSelect: () => props.onPick("about"),
              },
              {
                label: "Help",
                icon: "external",
                onSelect: () =>
                  window.open("https://github.com/RANDOM-RESOURCES-LABS/random-x#readme", "_blank", "noopener"),
              },
              {
                label: "Send feedback",
                icon: "chat",
                onSelect: () =>
                  window.open(
                    `https://github.com/RANDOM-RESOURCES-LABS/random-x/issues/new?title=${encodeURIComponent(
                      `Feedback (random v${props.version || "0.2.0"})`,
                    )}`,
                    "_blank",
                    "noopener",
                  ),
              },
              { kind: "separator" as const },
              { label: "Keyboard shortcuts", icon: "menu", onSelect: () => props.onPick("shortcuts") },
              { kind: "label" as const, label: props.version ? `random v${props.version}` : "random" },
            ]}
          />
        )}
      </Show>
    </div>
  );
}
