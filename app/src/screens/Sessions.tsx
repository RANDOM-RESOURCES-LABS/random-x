// Sessions: every session on every connected machine, most urgent and newest first, filtered by This project / All
// / Needs you, each with its menu (right-click or "..."). The Archived tab lists archived sessions with Unarchive
// and Delete.

import { createMemo, createResource, createSignal, For, onCleanup, Show, type JSX } from "solid-js";
import { listedSessionRows, machineName, onlineMachines } from "../engine/selectors";
import {
  filterSessions,
  folderName,
  lastActivity,
  sessionDirectory,
  sessionDot,
  sessionTitle,
  shortNumber,
  timeAgo,
  totalTokens,
  type SessionFilter,
  type SessionRow,
} from "../engine/sessions";
import type { Engine } from "../engine/store";
import type { SessionInfo } from "../engine/types";
import type { Nav, OpenSession } from "../nav";
import { Glyph } from "../ui/glyphs";
import { createMenu, PopupMenu, type MenuEntry } from "../ui/Menu";
import type { SessionActions } from "../ui/SessionActions";
import { StateBadge } from "../ui/StateBadge";

export function Sessions(props: {
  engine: Engine;
  nav: Nav;
  actions: SessionActions;
  open: OpenSession | null;
}): JSX.Element {
  const [tab, setTab] = createSignal<"active" | "archived">("active");
  const [now, setNow] = createSignal(Date.now());
  const tick = setInterval(() => setNow(Date.now()), 30_000);
  onCleanup(() => clearInterval(tick));

  const rows = createMemo(() => listedSessionRows(props.engine, props.open));
  const filter = () => props.nav.filter();
  const setFilter = (f: SessionFilter) => props.nav.setFilter(f);
  const shown = createMemo(() => {
    const f = filter() === "project" && !props.nav.project() ? "all" : filter();
    return filterSessions(rows(), f, props.nav.project());
  });
  const waitingCount = createMemo(() => rows().filter((r) => r.state === "waiting").length);
  const online = createMemo(() => onlineMachines(props.engine));
  const many = createMemo(() => props.engine.machines().length > 1);

  return (
    <section class="screen" aria-labelledby="sessions-title">
      <header class="screen-head">
        <h1 id="sessions-title" class="screen-title">
          Sessions
        </h1>
        <button
          type="button"
          class="btn btn-primary"
          disabled={online().length === 0}
          onClick={() => props.nav.newSession(props.nav.project() ?? undefined)}
        >
          <Glyph name="plus" size={18} /> New session
        </button>
      </header>

      <div class="tabs" role="tablist" aria-label="Sessions">
        <button
          type="button"
          role="tab"
          class="tab"
          aria-selected={tab() === "active"}
          onClick={() => setTab("active")}
        >
          Active
        </button>
        <button
          type="button"
          role="tab"
          class="tab"
          aria-selected={tab() === "archived"}
          onClick={() => setTab("archived")}
        >
          Archived
        </button>
      </div>

      <Show when={online().length > 0} fallback={<p class="empty-note">Connect a machine to see its sessions.</p>}>
        <Show when={tab() === "active"} fallback={<Archived engine={props.engine} actions={props.actions} />}>
          <div class="chips" role="radiogroup" aria-label="Show">
            <Show when={props.nav.project()}>
              {(p) => (
                <Chip checked={filter() === "project"} onPick={() => setFilter("project")}>
                  This project: {folderName(p().directory)}
                </Chip>
              )}
            </Show>
            <Chip
              checked={filter() === "all" || (filter() === "project" && !props.nav.project())}
              onPick={() => setFilter("all")}
            >
              All
            </Chip>
            <Chip checked={filter() === "waiting"} onPick={() => setFilter("waiting")}>
              Needs you
              <Show when={waitingCount() > 0}>
                <span class="count">{waitingCount()}</span>
              </Show>
            </Chip>
          </div>

          <Show
            when={shown().length > 0}
            fallback={
              <div class="empty-note">
                <p>
                  {filter() === "waiting"
                    ? "Nothing needs you right now."
                    : filter() === "project"
                      ? "No sessions in this project yet."
                      : "No sessions yet. Start one with New session."}
                </p>
              </div>
            }
          >
            <ul class="session-list" aria-label="Sessions">
              <For each={shown()}>
                {(row) => (
                  <SessionListRow
                    engine={props.engine}
                    nav={props.nav}
                    row={row}
                    many={many()}
                    now={now()}
                    entries={() =>
                      props.actions.entries(
                        { machineId: row.machineId, session: row.session },
                        row.state,
                        props.open ? `${props.open.machineId}:${props.open.sessionID}` : null,
                      )
                    }
                  />
                )}
              </For>
            </ul>
          </Show>
        </Show>
      </Show>
    </section>
  );
}

function SessionListRow(props: {
  engine: Engine;
  nav: Nav;
  row: SessionRow;
  many: boolean;
  now: number;
  entries: () => MenuEntry[];
}): JSX.Element {
  const menu = createMenu();
  const title = () => sessionTitle(props.row.session);
  return (
    <li
      class="session-list-item"
      onContextMenu={(e) => {
        e.preventDefault();
        menu.openAt({ x: e.clientX, y: e.clientY });
      }}
    >
      <button
        type="button"
        class="session-row"
        data-state={props.row.state}
        data-dot={sessionDot(props.row) ?? undefined}
        onClick={() => props.nav.openSession({ machineId: props.row.machineId, sessionID: props.row.session.id })}
      >
        <span class="session-main">
          <span class="session-title">{title()}</span>
          <span class="session-meta">
            <span>
              <Glyph name="folder" size={14} /> {folderName(props.row.directory)}
            </span>
            <Show when={props.many}>
              <span>
                <Glyph name="server" size={14} /> {machineName(props.engine, props.row.machineId)}
              </span>
            </Show>
            <Show when={props.row.session.model?.id}>
              <span>{props.row.session.model!.id}</span>
            </Show>
            <Show when={totalTokens(props.row.session) > 0}>
              <span>{shortNumber(totalTokens(props.row.session))} tokens</span>
            </Show>
          </span>
        </span>
        <span class="session-side">
          <StateBadge state={props.row.state} />
          <span class="session-time">{timeAgo(lastActivity(props.row.session), props.now)}</span>
        </span>
      </button>
      <button
        type="button"
        class="icon-button session-row-more"
        aria-label={`More for ${title()}`}
        aria-haspopup="menu"
        aria-expanded={menu.isOpen()}
        onClick={(e) => (menu.isOpen() ? menu.close() : menu.openAt({ el: e.currentTarget }))}
      >
        <Glyph name="more" size={18} />
      </button>
      <Show when={menu.anchor()}>
        {(a) => (
          <PopupMenu label={`Actions for ${title()}`} anchor={a()} entries={props.entries()} onClose={menu.close} />
        )}
      </Show>
    </li>
  );
}

/** Archived sessions of every connected machine, loaded when the tab opens. */
function Archived(props: { engine: Engine; actions: SessionActions }): JSX.Element {
  const ids = () => onlineMachines(props.engine).map((c) => c.machine.id);
  const [list, { refetch }] = createResource(ids, async (machineIds) => {
    const lists = await Promise.all(
      machineIds.map((id) =>
        props.engine
          .listArchived(id)
          .then((l) => l.map((s) => ({ machineId: id, session: s })))
          .catch(() => [] as { machineId: string; session: SessionInfo }[]),
      ),
    );
    return lists.flat().sort((a, b) => (b.session.time.archived ?? 0) - (a.session.time.archived ?? 0));
  });
  const many = () => props.engine.machines().length > 1;
  return (
    <Show when={!list.loading || list()} fallback={<p class="empty-note">Loading archived sessions…</p>}>
      <Show when={(list() ?? []).length > 0} fallback={<p class="empty-note">No archived sessions.</p>}>
        <ul class="session-list" aria-label="Archived sessions">
          <For each={list()}>
            {(item) => {
              const menu = createMenu();
              const title = () => sessionTitle(item.session);
              return (
                <li
                  class="session-list-item"
                  onContextMenu={(e) => {
                    e.preventDefault();
                    menu.openAt({ x: e.clientX, y: e.clientY });
                  }}
                >
                  <div class="session-row" data-archived="">
                    <span class="session-main">
                      <span class="session-title">{title()}</span>
                      <span class="session-meta">
                        <span>
                          <Glyph name="folder" size={14} /> {folderName(sessionDirectory(item.session))}
                        </span>
                        <Show when={many()}>
                          <span>
                            <Glyph name="server" size={14} /> {machineName(props.engine, item.machineId)}
                          </span>
                        </Show>
                        <span>archived {timeAgo(item.session.time.archived ?? item.session.time.updated)}</span>
                      </span>
                    </span>
                  </div>
                  <button
                    type="button"
                    class="icon-button session-row-more"
                    aria-label={`More for ${title()}`}
                    aria-haspopup="menu"
                    aria-expanded={menu.isOpen()}
                    onClick={(e) => (menu.isOpen() ? menu.close() : menu.openAt({ el: e.currentTarget }))}
                  >
                    <Glyph name="more" size={18} />
                  </button>
                  <Show when={menu.anchor()}>
                    {(a) => (
                      <PopupMenu
                        label={`Actions for ${title()}`}
                        anchor={a()}
                        entries={props.actions.archivedEntries(item, () => void refetch())}
                        onClose={menu.close}
                      />
                    )}
                  </Show>
                </li>
              );
            }}
          </For>
        </ul>
      </Show>
    </Show>
  );
}

function Chip(props: { checked: boolean; onPick: () => void; children: JSX.Element }): JSX.Element {
  return (
    <button type="button" class="chip" role="radio" aria-checked={props.checked} onClick={() => props.onPick()}>
      {props.children}
    </button>
  );
}
