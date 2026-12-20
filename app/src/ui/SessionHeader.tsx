// The open session's header, as in Claude's apps: the name (click to rename) with its state, then where it runs
// (machine, folder, git branch with the changes so far) and how (permission mode, tokens and cost); on the right
// Conversation / Changes, the context ring, and the session's menu. Stays at the top while
// the conversation scrolls.

import { createResource, createSignal, Show, type Accessor, type JSX } from "solid-js";
import type { createContextMeter } from "../engine/context";
import {
  MODE_DETAIL,
  MODE_LABEL,
  MODE_RULES,
  PERMISSION_MODES,
  sessionMode,
  type PermissionMode,
} from "../engine/permissionModes";
import { machineName } from "../engine/selectors";
import {
  DOT_LABEL,
  folderName,
  isScratch,
  sessionDot,
  sessionTitle,
  shortNumber,
  STATE_LABEL,
  tokenDetail,
  totalTokens,
  type SessionState,
} from "../engine/sessions";
import type { Engine } from "../engine/store";
import type { SessionInfo } from "../engine/types";
import { formatCost } from "../engine/usage";
import { ContextMeter } from "./ContextMeter";
import { Glyph } from "./glyphs";
import { createMenu, PopupMenu, type MenuEntry } from "./Menu";
import type { SessionActions } from "./SessionActions";

export function SessionHeader(props: {
  engine: Engine;
  machineId: string;
  session: SessionInfo | undefined;
  state: Accessor<SessionState>;
  directory: string | undefined;
  tab: "talk" | "changes";
  onTab: (t: "talk" | "changes") => void;
  changes: number;
  meter: ReturnType<typeof createContextMeter>;
  actions: SessionActions;
  panelOpen?: boolean;
  onTogglePanel?: () => void;
  browserOpen?: boolean;
  onOpenBrowser?: () => void;
  onError: (message: string) => void;
}): JSX.Element {
  const [editing, setEditing] = createSignal(false);
  const menu = createMenu();
  const modeMenu = createMenu();

  // The branch and the changes so far; looked at again whenever a turn ends.
  const [git] = createResource(
    () =>
      props.directory && !isScratch(props.directory)
        ? { dir: props.directory, turn: props.session?.time.idle ?? 0, n: props.changes }
        : null,
    (k) => props.engine.gitInfo(props.machineId, k.dir).catch(() => null),
  );

  const title = () => (props.session ? sessionTitle(props.session) : "Session");
  const dot = () => (props.session ? sessionDot({ session: props.session, state: props.state() }) : null);
  const stateWords = () => (dot() ? DOT_LABEL[dot()!] : STATE_LABEL[props.state()]);
  const mode = () => sessionMode(props.session);
  const cost = () => (props.session ? formatCost(Math.round((props.session.cost || 0) * 1e6)) : "");

  const rename = async (value: string) => {
    // Enter, then the blur as the box goes away: only the first counts.
    if (!editing()) return;
    setEditing(false);
    const s = props.session;
    if (!s || !value.trim() || value.trim() === (s.title ?? "").trim()) return;
    try {
      await props.engine.renameSession(props.machineId, s.id, value);
    } catch (e) {
      props.onError(e instanceof Error && e.message ? e.message : "The name was not changed.");
    }
  };

  const setMode = async (m: PermissionMode) => {
    const s = props.session;
    if (!s) return;
    try {
      await props.engine.setPermissions(props.machineId, s.id, MODE_RULES[m]);
    } catch (e) {
      props.onError(e instanceof Error && e.message ? e.message : "The permission mode was not changed.");
    }
  };
  const modeEntries = (): MenuEntry[] => [
    { kind: "label", label: "What the agent may do without asking" },
    ...PERMISSION_MODES.map((m) => ({ label: MODE_LABEL[m], checked: mode() === m, onSelect: () => void setMode(m) })),
    ...(mode() === "custom" ? [{ kind: "label" as const, label: "Now: custom rules set elsewhere" }] : []),
  ];

  return (
    <header class="session-head">
      <div class="session-head-top">
        <div class="session-head-name" data-dot={dot() ?? undefined}>
          <span class="session-dot" aria-hidden="true" />
          <Show
            when={editing()}
            fallback={
              <h1 id="session-title" class="session-head-title">
                <button
                  type="button"
                  class="title-button"
                  title="Rename"
                  disabled={!props.session}
                  onClick={() => setEditing(true)}
                >
                  {title()}
                </button>
              </h1>
            }
          >
            <input
              class="title-input"
              aria-label="Session name"
              value={props.session?.title ?? ""}
              maxLength={200}
              ref={(el) => queueMicrotask(() => el.select())}
              onKeyDown={(e) => {
                if (e.key === "Enter") void rename(e.currentTarget.value);
                if (e.key === "Escape") setEditing(false);
              }}
              onBlur={(e) => void rename(e.currentTarget.value)}
            />
          </Show>
          <span class="session-state">{stateWords()}</span>
        </div>
        <div class="session-head-actions">
          <div class="segmented" role="tablist" aria-label="Session">
            <button type="button" role="tab" aria-selected={props.tab === "talk"} onClick={() => props.onTab("talk")}>
              Conversation
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={props.tab === "changes"}
              onClick={() => props.onTab("changes")}
            >
              Changes
              <Show when={props.changes > 0}>
                <span class="count">{props.changes}</span>
              </Show>
            </button>
          </div>
          <ContextMeter meter={props.meter} />
          <Show when={props.onOpenBrowser}>
            <button
              type="button"
              class="icon-button"
              aria-label="Open browser preview"
              aria-pressed={props.browserOpen}
              title="Open live browser preview"
              onClick={() => props.onOpenBrowser?.()}
            >
              <Glyph name="globe" size={18} />
            </button>
          </Show>
          <Show when={props.onTogglePanel}>
            <button
              type="button"
              class="icon-button"
              aria-label="Toggle inspector panel"
              aria-pressed={props.panelOpen}
              title="Toggle inspector panel (Cmd/Ctrl+I)"
              onClick={() => props.onTogglePanel?.()}
            >
              <Glyph name="panel" size={18} />
            </button>
          </Show>
          <Show when={props.session}>
            {(s) => (
              <>
                <button
                  type="button"
                  class="icon-button"
                  aria-label="Session actions"
                  aria-haspopup="menu"
                  aria-expanded={menu.isOpen()}
                  onClick={(e) => (menu.isOpen() ? menu.close() : menu.openAt({ el: e.currentTarget }))}
                >
                  <Glyph name="more" size={18} />
                </button>
                <Show when={menu.anchor()}>
                  {(a) => (
                    <PopupMenu
                      label="Session actions"
                      anchor={a()}
                      entries={props.actions.entries(
                        { machineId: props.machineId, session: s() },
                        props.state(),
                        `${props.machineId}:${s().id}`,
                      )}
                      onClose={menu.close}
                    />
                  )}
                </Show>
              </>
            )}
          </Show>
        </div>
      </div>

      <div class="session-chips">
        <span class="chip-static" title="Machine">
          <Glyph name="server" size={14} /> {machineName(props.engine, props.machineId)}
        </span>
        <span class="chip-static" title={props.directory ?? ""}>
          <Glyph name="folder" size={14} /> {folderName(props.directory)}
        </span>
        <Show when={git()}>
          {(g) => (
            <button
              type="button"
              class="chip-static chip-button"
              title={`${g().files} changed ${g().files === 1 ? "file" : "files"} in the folder; open Changes`}
              onClick={() => props.onTab("changes")}
            >
              <Glyph name="branch" size={14} /> {g().branch || "git"}
              <Show when={g().files > 0}>
                <span class="diffstat">
                  <span class="add">+{shortNumber(g().additions)}</span>
                  <span class="del">−{shortNumber(g().deletions)}</span>
                </span>
              </Show>
            </button>
          )}
        </Show>
        <Show when={props.session}>
          <button
            type="button"
            class="chip-static chip-button"
            data-mode={mode()}
            aria-haspopup="menu"
            aria-expanded={modeMenu.isOpen()}
            title={mode() === "custom" ? "Custom rules" : MODE_DETAIL[mode() as PermissionMode]}
            onClick={(e) => (modeMenu.isOpen() ? modeMenu.close() : modeMenu.openAt({ el: e.currentTarget }))}
          >
            <Glyph name="shield" size={14} />{" "}
            {mode() === "custom" ? "Custom rules" : MODE_LABEL[mode() as PermissionMode]}
          </button>
          <Show when={modeMenu.anchor()}>
            {(a) => <PopupMenu label="Permission mode" anchor={a()} entries={modeEntries()} onClose={modeMenu.close} />}
          </Show>
        </Show>
        <Show when={props.session && totalTokens(props.session) > 0}>
          <span class="chip-static" title={tokenDetail(props.session!)}>
            {shortNumber(totalTokens(props.session!))} tokens
            <Show when={cost()}> · {cost()}</Show>
          </span>
        </Show>
      </div>
    </header>
  );
}
