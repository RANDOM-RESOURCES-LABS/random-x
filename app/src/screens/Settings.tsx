// Settings: left-hand menu with search, grouped rows with one-line descriptions, and controls on the right.
// Internal runtime loops (rule extraction, self-healing) and internal engine helper agents live in native code
// (engine/runtimeLoops.ts + config/contracts/roles.json), never cluttering user settings.

import type { BackdropState } from "../theme/backgrounds";
import { invoke } from "../platform/ipc";
import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  For,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Switch as SolidSwitch,
  type JSX,
} from "solid-js";
import { deleteSecret, desktop, getSecret, setSecret } from "../engine/platform";
import { checkForAppUpdate, UPDATE_SECRET_ID } from "../platform/updater";
import { askNotifyPermission, notifyPermission, showNotification } from "../platform/notify";
import { createChoices } from "../engine/choices";
import { MODE_DETAIL, MODE_LABEL, PERMISSION_MODES, type PermissionMode } from "../engine/permissionModes";
import { machineName, onlineMachines } from "../engine/selectors";
import { GROUP_BY, GROUP_LABEL, SORT_BY, SORT_LABEL } from "../engine/sessions";
import type { Engine } from "../engine/store";
import type { Nav, PluginsTab, SettingsSection } from "../nav";
import type { AppInfo } from "../platform/appInfo";
import { RELEASE_NOTES, unreadNotes } from "../platform/releaseNotes";
import {
  AUTO_ARCHIVE_DAYS,
  cleanFolderList,
  HIDDEN_FOLDERS_MAX,
  MAX_STACK_OPTIONS,
  THINKING_DISPLAY,
  DEFAULT_NAV_ITEMS,
  SIDEBAR_NAV_ITEMS,
  type SettingsApi,
  type SidebarNavItem,
  type ThinkingDisplay,
} from "../settings/settings";
import { voiceSupported } from "../ui/voice";
import { createKeyStore, splitPath, type ConfigDoc } from "../engine/keys";
import { searchRegistry, type RegistryEntry } from "../engine/mcpRegistry";
import {
  BUILT_IN_CAPABILITIES,
  EXTENSION_LIBRARY,
  isRuntimePlugin,
  withMcpServer,
  type LibraryItem,
} from "../engine/library";
import { CONFIG_SCOPES, getScopeRecord, setScopePatch, type ConfigScope } from "../engine/scopes";
import { withoutTrusted } from "../engine/trust";
import { Avatar } from "../ui/Avatar";
import { Dialog } from "../ui/Dialog";
import { FolderPicker } from "../ui/FolderPicker";
import { Glyph, type GlyphName } from "../ui/glyphs";
import { sendHint } from "../ui/keys";
import { Markdown } from "../ui/Markdown";
import { createMenu, PopupMenu } from "../ui/Menu";
import { AgentPicker, ModelPicker } from "../ui/Pickers";
import { SettingGroup, SettingRow, Switch } from "../ui/SettingRow";
import { RemoteControl } from "./RemoteControl";
import { WorkspacesDialog } from "../ui/WorkspacesDialog";
import {
  comboFromEvent,
  effectiveShortcut,
  findConflict,
  SHORTCUT_ACTIONS,
  shortcutChips,
  type ShortcutGroup,
} from "../ui/shortcuts";
import { Appearance } from "./Appearance";
import { Machines } from "./Machines";
import { ModelsSettings } from "./ModelsSettings";
import { searchSettings, SECTION_LABELS, type SettingsIndexEntry } from "./settingsIndex";
import { EngineSettingsSection } from "./EngineSettings";
import { Plugins } from "./Plugins";

const MENU_GROUPS: readonly {
  title: string;
  items: readonly { id: SettingsSection; label: string; icon: GlyphName }[];
}[] = [
  {
    title: "App",
    items: [
      { id: "general", label: "General", icon: "sliders" },
      { id: "appearance", label: "Appearance", icon: "palette" },
      { id: "shortcuts", label: "Shortcuts", icon: "menu" },
      { id: "notifications", label: "Notifications", icon: "bell" },
      { id: "data", label: "Data", icon: "download" },
    ],
  },
  {
    title: "Agents",
    items: [
      { id: "models", label: "Models", icon: "cube" },
      { id: "sessions", label: "Sessions", icon: "chat" },
      { id: "environment", label: "Environment", icon: "terminal" },
      { id: "permissions", label: "Permissions", icon: "shield" },
      { id: "engine", label: "Engine & safety", icon: "gauge" },
    ],
  },
  {
    title: "Tools",
    items: [
      // Connectors, plugins and skills open the Plugins screen (one place for all three).
      { id: "plugins", label: "Plugins", icon: "cube" },
      { id: "browser", label: "Browser", icon: "globe" },
    ],
  },
  {
    title: "Machines",
    items: [
      { id: "machines", label: "Machines", icon: "server" },
      { id: "remote", label: "Remote control", icon: "smartphone" },
    ],
  },
];

export function Settings(props: {
  api: SettingsApi;
  engine: Engine;
  nav: Nav;
  info: AppInfo | undefined;
  section: SettingsSection;
  /** The theme in use now (the light or dark one when following the system). */
  themeId: string;
  backdrop: BackdropState;
  pluginsTab: PluginsTab;
  onPluginsTab: (t: PluginsTab) => void;
}): JSX.Element {
  const [query, setQuery] = createSignal("");
  const [activeIdx, setActiveIdx] = createSignal(0);
  const [sheetOpen, setSheetOpen] = createSignal(false);
  let searchInputEl: HTMLInputElement | undefined;
  let mainEl: HTMLDivElement | undefined;
  let highlightTimer: ReturnType<typeof setTimeout> | undefined;

  const results = createMemo(() => searchSettings(query()));

  const focusRow = (entry: SettingsIndexEntry) => {
    setQuery("");
    setSheetOpen(false);
    props.nav.openSettings(entry.section);
    requestAnimationFrame(() => {
      const row = mainEl?.querySelector<HTMLElement>(`#setting-${entry.id}`);
      if (!row) return;
      row.scrollIntoView?.({ block: "center", behavior: "smooth" });
      const target = row.querySelector<HTMLElement>("button, input, select, [tabindex]");
      target?.focus();
      row.dataset.highlight = "true";
      if (highlightTimer) clearTimeout(highlightTimer);
      highlightTimer = setTimeout(() => {
        delete row.dataset.highlight;
      }, 1200);
    });
  };

  onMount(() => {
    // "Search settings" (Cmd/Ctrl+F by default, changeable in Shortcuts) arrives from the app's keymap.
    const onAppShortcut = (e: Event) => {
      if ((e as CustomEvent<string>).detail !== "searchSettings") return;
      searchInputEl?.focus();
      searchInputEl?.select();
    };
    document.addEventListener("random:shortcut", onAppShortcut);
    onCleanup(() => document.removeEventListener("random:shortcut", onAppShortcut));
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (query()) {
          e.preventDefault();
          setQuery("");
        } else if (sheetOpen()) {
          e.preventDefault();
          setSheetOpen(false);
        }
      }
    };
    document.addEventListener("keydown", onKey);
    onCleanup(() => {
      document.removeEventListener("keydown", onKey);
      if (highlightTimer) clearTimeout(highlightTimer);
    });
  });

  const onSearchKey = (e: KeyboardEvent) => {
    const list = results();
    if (e.key === "ArrowDown" && list.length > 0) {
      e.preventDefault();
      setActiveIdx((i) => (i + 1) % list.length);
    } else if (e.key === "ArrowUp" && list.length > 0) {
      e.preventDefault();
      setActiveIdx((i) => (i - 1 + list.length) % list.length);
    } else if (e.key === "Enter" && list.length > 0) {
      e.preventDefault();
      focusRow(list[Math.min(activeIdx(), list.length - 1)]);
    }
  };

  const renderMenuItems = (onPick?: () => void) => (
    <>
      <For each={MENU_GROUPS}>
        {(group) => (
          <div class="settings-nav-group">
            <div class="settings-nav-heading">{group.title}</div>
            <For each={group.items}>
              {(item) => (
                <button
                  type="button"
                  class="settings-nav-item"
                  aria-current={props.section === item.id ? "page" : undefined}
                  onClick={() => {
                    props.nav.openSettings(item.id);
                    onPick?.();
                  }}
                >
                  <Glyph name={item.icon} size={16} />
                  <span>{item.label}</span>
                </button>
              )}
            </For>
          </div>
        )}
      </For>
      <div class="settings-nav-bottom">
        <button
          type="button"
          class="settings-nav-item"
          aria-current={props.section === "about" ? "page" : undefined}
          onClick={() => {
            props.nav.openSettings("about");
            onPick?.();
          }}
        >
          <Glyph name="more" size={16} />
          <span>About</span>
          <Show when={props.info?.version}>
            <span class="settings-nav-version">v{props.info!.version}</span>
          </Show>
        </button>
        <button
          type="button"
          class="settings-nav-user"
          onClick={() => {
            props.nav.openSettings("appearance");
            onPick?.();
          }}
        >
          <Avatar kind="user" settings={props.api.settings} size={28} />
          <span class="settings-nav-user-name">{props.api.settings.user.name}</span>
        </button>
      </div>
    </>
  );

  const renderSearchResults = () => (
    <div class="settings-search-results" role="listbox" aria-label="Settings search results">
      <Show when={results().length > 0} fallback={<p class="muted settings-search-empty">No matching settings.</p>}>
        <For each={results()}>
          {(entry, idx) => (
            <button
              type="button"
              role="option"
              aria-selected={idx() === activeIdx()}
              class="settings-search-result"
              data-active={idx() === activeIdx() ? "true" : undefined}
              onClick={() => focusRow(entry)}
            >
              <span class="settings-search-result-title">{entry.title}</span>
              <span class="settings-search-result-section">{SECTION_LABELS[entry.section]}</span>
            </button>
          )}
        </For>
      </Show>
    </div>
  );

  return (
    <div class="settings-layout">
      <nav class="settings-nav" aria-label="Settings">
        <div class="settings-nav-top">
          <div class="settings-search-wrap">
            <Glyph name="search" size={14} />
            <input
              ref={searchInputEl}
              type="search"
              class="settings-search"
              placeholder="Search settings"
              aria-label="Search settings"
              value={query()}
              onInput={(e) => {
                setQuery(e.currentTarget.value);
                setActiveIdx(0);
              }}
              onKeyDown={onSearchKey}
            />
          </div>
          <button
            type="button"
            class="settings-section-btn"
            aria-expanded={sheetOpen()}
            onClick={() => setSheetOpen(true)}
          >
            <span>{SECTION_LABELS[props.section]}</span>
            <Glyph name="chevron" size={14} />
          </button>
        </div>

        <div class="settings-nav-desktop">
          <Show when={query().trim()} fallback={renderMenuItems()}>
            {renderSearchResults()}
          </Show>
        </div>
      </nav>

      <Show when={sheetOpen()}>
        <div class="settings-sheet" role="dialog" aria-label="Settings sections">
          <div class="settings-sheet-head">
            <span class="settings-sheet-title">Settings</span>
            <button type="button" class="icon-button" aria-label="Close sections" onClick={() => setSheetOpen(false)}>
              <Glyph name="close" size={18} />
            </button>
          </div>
          <div class="settings-sheet-body">{renderMenuItems(() => setSheetOpen(false))}</div>
        </div>
      </Show>

      <div ref={mainEl} class="settings-main">
        <Show when={query().trim() && sheetOpen() === false}>
          <div class="settings-mobile-results">{renderSearchResults()}</div>
        </Show>
        <SolidSwitch>
          <Match when={props.section === "general"}>
            <GeneralSection api={props.api} info={props.info} />
          </Match>
          <Match when={props.section === "appearance"}>
            <Appearance api={props.api} themeId={props.themeId} backdrop={props.backdrop} />
          </Match>
          <Match when={props.section === "shortcuts"}>
            <ShortcutsSection api={props.api} />
          </Match>
          <Match when={props.section === "data"}>
            <DataSection api={props.api} engine={props.engine} />
          </Match>
          <Match when={props.section === "models"}>
            <ModelsSettings api={props.api} engine={props.engine} />
          </Match>
          <Match when={props.section === "sessions"}>
            <SessionsSection api={props.api} nav={props.nav} engine={props.engine} />
          </Match>
          <Match when={props.section === "environment"}>
            <EnvironmentSection api={props.api} engine={props.engine} nav={props.nav} />
          </Match>
          <Match when={props.section === "permissions"}>
            <PermissionsSection api={props.api} engine={props.engine} />
          </Match>
          <Match when={props.section === "engine"}>
            <EngineSettingsSection engine={props.engine} />
          </Match>
          <Match when={props.section === "connectors" || props.section === "plugins" || props.section === "skills"}>
            {/* The same Plugins page as the sidebar's, inside Settings (as in Claude's app). */}
            <Plugins
              api={props.api}
              engine={props.engine}
              tab={props.section === "plugins" ? props.pluginsTab : (props.section as PluginsTab)}
              onTab={props.onPluginsTab}
            />
          </Match>
          <Match when={props.section === "browser"}>
            <BrowserSection api={props.api} engine={props.engine} />
          </Match>
          <Match when={props.section === "machines"}>
            <Machines engine={props.engine} api={props.api} />
          </Match>
          <Match when={props.section === "remote"}>
            <RemoteControl />
          </Match>
          <Match when={props.section === "notifications"}>
            <NotificationsSection api={props.api} />
          </Match>
          <Match when={props.section === "about"}>
            <About api={props.api} engine={props.engine} info={props.info} />
          </Match>
        </SolidSwitch>
      </div>
    </div>
  );
}

function GeneralSection(props: { api: SettingsApi; info: AppInfo | undefined }): JSX.Element {
  const g = () => props.api.settings.general;
  const dk = () => props.api.settings.desktop;
  const set = (patch: Partial<ReturnType<typeof g>>) =>
    props.api.update((d) => ({ ...d, general: { ...d.general, ...patch } }));
  const setDesk = (patch: Partial<ReturnType<typeof dk>>) =>
    props.api.update((d) => ({ ...d, desktop: { ...d.desktop, ...patch } }));
  const [checkingUpdate, setCheckingUpdate] = createSignal(false);
  const [updateMsg, setUpdateMsg] = createSignal("");
  const [updateLink, setUpdateLink] = createSignal<string | null>(null);
  const [tokenInput, setTokenInput] = createSignal("");
  const [hasToken, setHasToken] = createSignal(false);
  const [tokenMsg, setTokenMsg] = createSignal("");

  onMount(() => {
    void getSecret(UPDATE_SECRET_ID)
      .then((t) => setHasToken(Boolean(t)))
      .catch(() => undefined);
  });

  const checkForUpdates = async () => {
    setCheckingUpdate(true);
    setUpdateMsg("");
    setUpdateLink(null);
    try {
      const res = await checkForAppUpdate();
      setUpdateMsg(res.statusText);
      setUpdateLink(res.updateAvailable ? res.releaseUrl : null);
    } catch (e) {
      setUpdateMsg(e instanceof Error ? e.message : "Could not check update status.");
    } finally {
      setCheckingUpdate(false);
    }
  };

  const saveUpdateToken = async (e: Event) => {
    e.preventDefault();
    const val = tokenInput().trim();
    if (!val) return;
    await setSecret(UPDATE_SECRET_ID, val);
    setTokenInput("");
    setHasToken(true);
    setTokenMsg("Saved token in system keychain.");
  };

  const removeUpdateToken = async () => {
    await deleteSecret(UPDATE_SECRET_ID);
    setHasToken(false);
    setTokenMsg("Removed token.");
  };

  return (
    <section class="screen" aria-labelledby="settings-general-title">
      <header class="screen-head">
        <div>
          <h1 id="settings-general-title" class="screen-title">
            General
          </h1>
          <p class="settings-lead">How you send messages and how the app behaves.</p>
        </div>
      </header>
      <SettingGroup title="Layout">
        <SettingRow
          id="layout-preset"
          title="Interface layout"
          description="Software engineering shows the full workbench: changes, terminal and code tools beside each session. Knowledge work keeps a plain layout for writing and research and hides the coding panels."
        >
          <div class="segmented" role="radiogroup" aria-label="Interface layout">
            <button
              type="button"
              role="radio"
              aria-checked={g().layout === "software"}
              onClick={() => set({ layout: "software" })}
            >
              Software engineering
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={g().layout === "knowledge"}
              onClick={() => set({ layout: "knowledge" })}
            >
              Knowledge work
            </button>
          </div>
        </SettingRow>
      </SettingGroup>
      <SettingGroup title="Messages">
        <SettingRow id="send-key" title="Sending a message" description={sendHint(g().enterSends)}>
          <div class="segmented" role="radiogroup" aria-label="Sending a message">
            <button
              type="button"
              role="radio"
              aria-label={sendHint(true)}
              aria-checked={g().enterSends}
              onClick={() => set({ enterSends: true })}
            >
              Enter sends
            </button>
            <button
              type="button"
              role="radio"
              aria-label={sendHint(false)}
              aria-checked={!g().enterSends}
              onClick={() => set({ enterSends: false })}
            >
              Cmd/Ctrl+Enter
            </button>
          </div>
        </SettingRow>
        <SettingRow
          id="follow-up"
          title="A message sent while the agent works"
          description="Queue: Enter keeps it in a queue above the box that sends when the agent finishes; you can still send it now, edit it or remove it. Steer: Enter sends it into the running turn at once. Alt+Enter always sends now."
        >
          <div class="segmented" role="radiogroup" aria-label="A message sent while the agent works">
            <button
              type="button"
              role="radio"
              aria-checked={g().followUp === "steer"}
              onClick={() => set({ followUp: "steer" })}
            >
              Steer
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={g().followUp === "queue"}
              onClick={() => set({ followUp: "queue" })}
            >
              Queue
            </button>
          </div>
        </SettingRow>
      </SettingGroup>
      <SettingGroup title="Power & updates">
        <SettingRow
          id="keep-awake"
          title="Keep this computer awake while a session works"
          description="Prevents sleep while an active session is running."
        >
          <Switch
            checked={dk().keepAwake}
            onChange={(keepAwake) => setDesk({ keepAwake })}
            label="Keep this computer awake while a session works"
          />
        </SettingRow>
        <SettingRow
          id="keep-in-tray"
          title="Keep RANDOM in the menu bar"
          description="Hide the window instead of quitting when closed (menu bar / system tray)."
        >
          <Switch
            checked={dk().tray}
            onChange={(tray) => {
              setDesk({ tray });
              if (desktop()) void invoke("power_set_tray_enabled", { enabled: tray }).catch(() => undefined);
            }}
            label="Keep RANDOM in the menu bar"
          />
        </SettingRow>
        <SettingRow
          id="check-updates"
          title="Updates"
          description="Check GitHub releases at start and every 6 hours."
          below={
            <Show when={updateMsg()}>
              <p class="muted" role="status">
                {updateMsg()}{" "}
                <Show when={updateLink()}>
                  {(href) => (
                    <a href={href()} target="_blank" rel="noopener noreferrer">
                      View release
                    </a>
                  )}
                </Show>
              </p>
            </Show>
          }
        >
          <div class="row-wrap">
            <div class="segmented" role="radiogroup" aria-label="Updates">
              <For
                each={
                  [
                    ["off", "Off"],
                    ["notify", "Tell me"],
                    ["auto", "Install automatically"],
                  ] as const
                }
              >
                {([mode, label]) => (
                  <button
                    type="button"
                    role="radio"
                    aria-checked={dk().updateMode === mode}
                    onClick={() => setDesk({ updateMode: mode, checkUpdates: mode !== "off" })}
                  >
                    {label}
                  </button>
                )}
              </For>
            </div>
            <button
              type="button"
              class="btn btn-small"
              disabled={checkingUpdate()}
              onClick={() => void checkForUpdates()}
            >
              {checkingUpdate() ? "Checking…" : "Check now"}
            </button>
          </div>
        </SettingRow>
        <SettingRow
          id="updates-github-token"
          title="GitHub access for updates"
          description="Optional read-only token stored in the system keychain for private release downloads."
          below={
            <Show when={tokenMsg()}>
              <p class="muted" role="status">
                {tokenMsg()}
              </p>
            </Show>
          }
        >
          <div class="row-wrap">
            <Show when={hasToken()}>
              <span class="badge-soft">Saved in keychain</span>
              <button type="button" class="btn btn-small" onClick={() => void removeUpdateToken()}>
                Remove
              </button>
            </Show>
            <form class="row-wrap" onSubmit={(e) => void saveUpdateToken(e)}>
              <input
                class="search-input"
                type="password"
                autocomplete="off"
                placeholder={hasToken() ? "Replace token…" : "Add GitHub token…"}
                value={tokenInput()}
                onInput={(e) => setTokenInput(e.currentTarget.value)}
              />
              <button type="submit" class="btn btn-small" disabled={!tokenInput().trim()}>
                Save token
              </button>
            </form>
          </div>
        </SettingRow>
      </SettingGroup>
    </section>
  );
}

function useFirstMachineLoc(engine: Engine) {
  const first = () => onlineMachines(engine)[0]?.machine.id ?? "";
  const [home] = createResource(first, (id) => (id ? engine.homeDir(id).catch(() => "") : ""));
  return createMemo(() => (first() && home() ? { machineId: first(), directory: home()! } : null));
}

function ConfigJsonDialog(props: {
  engine: Engine;
  machineId: string;
  onSaved?: () => void;
  onClose: () => void;
}): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- engine lives as long as app
  const keys = createKeyStore(props.engine);
  const [doc, setDoc] = createSignal<ConfigDoc | null>(null);
  const [text, setText] = createSignal("");
  const [loading, setLoading] = createSignal(true);
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal("");

  onMount(() => {
    void keys
      .loadConfig(props.machineId)
      .then((d) => {
        setDoc(d);
        if (d?.data) setText(JSON.stringify(d.data, null, 2));
        else setError(d?.error ?? "Could not read opencode.json.");
      })
      .catch((e) => setError(e instanceof Error ? e.message : "Could not read opencode.json."))
      .finally(() => setLoading(false));
  });

  const save = async (e: Event) => {
    e.preventDefault();
    const d = doc();
    if (!d) return;
    setError("");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text());
    } catch (err) {
      setError(err instanceof Error ? `Invalid JSON: ${err.message}` : "Invalid JSON.");
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      setError("Config must be a JSON object.");
      return;
    }
    setSaving(true);
    try {
      await keys.saveConfig(props.machineId, d, parsed as Record<string, unknown>);
      props.onSaved?.();
      props.onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save opencode.json.");
      setSaving(false);
    }
  };

  return (
    <Dialog title="Configure opencode.json" onClose={() => props.onClose()} wide>
      <form class="form" onSubmit={(e) => void save(e)}>
        <Show when={doc()?.path}>
          <p class="muted">
            <code>{doc()!.path}</code>
          </p>
        </Show>
        <Show
          when={loading()}
          fallback={
            <textarea
              class="json-editor"
              rows={16}
              spellcheck={false}
              aria-label="opencode.json contents"
              value={text()}
              onInput={(e) => setText(e.currentTarget.value)}
            />
          }
        >
          <p class="muted">Loading config…</p>
        </Show>
        <Show when={error()}>
          <p class="form-error" role="alert">
            {error()}
          </p>
        </Show>
        <div class="dialog-actions">
          <button type="button" class="btn" disabled={saving()} onClick={() => props.onClose()}>
            Cancel
          </button>
          <button type="submit" class="btn btn-primary" disabled={loading() || saving() || !doc()}>
            {saving() ? "Saving…" : "Save & reload"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** Dedicated Connectors settings section: external MCP services and live connection controls. */
const SIDEBAR_LINK_LABELS: Record<SidebarNavItem, string> = {
  search: "Search",
  sessions: "All sessions",
  projects: "Projects",
  inbox: "Inbox",
  schedules: "Automations",
  artifacts: "Artifacts",
  plugins: "Plugins",
  agents: "Agents",
};

/** Shown links first (in order, with up/down), then the hidden ones; a checkbox moves a link between the two. */
export function SidebarLinksEditor(props: {
  items: SidebarNavItem[];
  onChange: (next: SidebarNavItem[]) => void;
}): JSX.Element {
  const hidden = () => SIDEBAR_NAV_ITEMS.filter((id) => !props.items.includes(id));
  const move = (i: number, d: -1 | 1) => {
    const next = [...props.items];
    const j = i + d;
    if (j < 0 || j >= next.length) return;
    [next[i], next[j]] = [next[j], next[i]];
    props.onChange(next);
  };
  return (
    <div class="sidebar-links-editor">
      <ul aria-label="Shown in the sidebar">
        <For each={props.items}>
          {(id, i) => (
            <li>
              <label>
                <input type="checkbox" checked onChange={() => props.onChange(props.items.filter((x) => x !== id))} />
                {SIDEBAR_LINK_LABELS[id]}
              </label>
              <span class="sidebar-links-move">
                <button
                  type="button"
                  class="icon-button"
                  aria-label={`Move ${SIDEBAR_LINK_LABELS[id]} up`}
                  disabled={i() === 0}
                  onClick={() => move(i(), -1)}
                >
                  ↑
                </button>
                <button
                  type="button"
                  class="icon-button"
                  aria-label={`Move ${SIDEBAR_LINK_LABELS[id]} down`}
                  disabled={i() === props.items.length - 1}
                  onClick={() => move(i(), 1)}
                >
                  ↓
                </button>
              </span>
            </li>
          )}
        </For>
      </ul>
      <Show when={hidden().length > 0}>
        <p class="muted sidebar-links-more">Under More</p>
        <ul aria-label="Under More">
          <For each={hidden()}>
            {(id) => (
              <li>
                <label>
                  <input type="checkbox" onChange={() => props.onChange([...props.items, id])} />
                  {SIDEBAR_LINK_LABELS[id]}
                </label>
              </li>
            )}
          </For>
        </ul>
      </Show>
      <button type="button" class="link-button" onClick={() => props.onChange([...DEFAULT_NAV_ITEMS])}>
        Reset to default
      </button>
    </div>
  );
}

export function ConnectorsSection(props: { engine: Engine }): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- engine lives as long as app
  const loc = useFirstMachineLoc(props.engine);
  // eslint-disable-next-line solid/reactivity -- engine lives as long as app
  const keys = createKeyStore(props.engine);
  const [activeScope, setActiveScope] = createSignal<ConfigScope>("global");
  const [status, setStatus] = createSignal("");
  const [error, setError] = createSignal("");
  const [jsonOpen, setJsonOpen] = createSignal(false);
  const [busyLib, setBusyLib] = createSignal<string | null>(null);

  const [connectors, { refetch: refetchConnectors }] = createResource(
    () => {
      void props.engine.sync.extensionsRev();
      return loc();
    },
    (l) =>
      l
        ? props.engine
            .client(l.machineId)
            .mcp.list({ location: { directory: l.directory } })
            .then((r) => r.data)
            .catch(() => [])
        : [],
  );

  const installedIds = createMemo(() => new Set((connectors() ?? []).map((m) => m.name)));
  const libraryItems = createMemo(() => EXTENSION_LIBRARY.filter((i) => i.kind === "connector"));

  const addFromLibrary = async (item: LibraryItem) => {
    const l = loc();
    if (!l || !item.mcpConfig) return;
    setBusyLib(item.id);
    setError("");
    setStatus("");
    try {
      const doc = await keys.loadConfig(l.machineId);
      if (!doc?.data) throw new Error(doc?.error ?? "Could not read opencode.json.");
      const next = withMcpServer(doc.data, item.id, { ...item.mcpConfig, disabled: false });
      await keys.saveConfig(l.machineId, doc, next);
      await props.engine
        .client(l.machineId)
        .experimental.mcp.connect({ server: item.id, location: { directory: l.directory } })
        .catch(() => undefined);
      void refetchConnectors();
      setStatus(`Added ${item.name} to opencode.json.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : `Could not add ${item.name}.`);
    } finally {
      setBusyLib(null);
    }
  };

  const toggleConnector = async (name: string, connected: boolean) => {
    const l = loc();
    if (!l) return;
    setError("");
    setStatus("");
    try {
      const c = props.engine.client(l.machineId);
      if (connected) await c.experimental.mcp.disconnect({ server: name, location: { directory: l.directory } });
      else await c.experimental.mcp.connect({ server: name, location: { directory: l.directory } });
      setScopePatch(activeScope(), activeScope() === "project" ? l.directory : undefined, {
        connectors: { [name]: !connected },
      });
      void refetchConnectors();
      setStatus(`${connected ? "Disconnected" : "Connected"} ${name}.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : `Could not update connector ${name}.`);
    }
  };

  // Online connectors that need an account: sign in through the browser (the token stays in the system keychain).
  type SignInApi = {
    signIn?: (i: { server: string }) => Promise<unknown>;
    signOut?: (i: { server: string }) => Promise<unknown>;
  };
  const signInApi = (): SignInApi | null => {
    const l = loc();
    return l ? (props.engine.client(l.machineId).mcp as unknown as SignInApi) : null;
  };
  const canSignIn = () => typeof signInApi()?.signIn === "function";
  const [signingIn, setSigningIn] = createSignal<string | null>(null);
  const signInConnector = async (name: string) => {
    const api = signInApi();
    if (!api?.signIn) return;
    setError("");
    setStatus(`Finish signing in to ${name} in your browser…`);
    setSigningIn(name);
    try {
      await api.signIn({ server: name });
      setStatus(`Signed in to ${name}.`);
    } catch (e) {
      setStatus("");
      setError(typeof e === "string" ? e : e instanceof Error ? e.message : `Could not sign in to ${name}.`);
    } finally {
      setSigningIn(null);
      void refetchConnectors();
    }
  };
  const signOutConnector = async (name: string) => {
    const api = signInApi();
    if (!api?.signOut) return;
    setError("");
    try {
      await api.signOut({ server: name });
      setStatus(`Signed out of ${name}.`);
    } catch (e) {
      setError(typeof e === "string" ? e : e instanceof Error ? e.message : `Could not sign out of ${name}.`);
    } finally {
      void refetchConnectors();
    }
  };

  const connectorStatus = (m: { status?: unknown }) =>
    typeof m.status === "string" ? m.status : String((m.status as { status?: unknown })?.status ?? "unknown");
  const attentionConnectors = createMemo(() =>
    (connectors() ?? []).filter((m) => {
      const st = connectorStatus(m).toLowerCase();
      return st !== "connected" && st !== "disabled" && st !== "unknown";
    }),
  );
  const rowMenu = createMenu();
  const [menuTarget, setMenuTarget] = createSignal<{ name: string; connected: boolean; signedIn?: boolean } | null>(
    null,
  );

  /** Re-read the config and connect again (failed and sign-in-needed ones included), then show the result. */
  const reloadConnectors = async (machineId: string) => {
    const mcp = props.engine.client(machineId).mcp as { reload?: () => Promise<unknown> };
    try {
      await mcp.reload?.();
    } finally {
      void refetchConnectors();
    }
  };

  const removeConnectorFromConfig = async (name: string) => {
    const l = loc();
    if (!l) return;
    setError("");
    setStatus("");
    try {
      const doc = await keys.loadConfig(l.machineId);
      if (!doc?.data) throw new Error(doc?.error ?? "Could not read opencode.json.");
      const next = structuredClone(doc.data);
      const mcp = next.mcp as { servers?: Record<string, unknown> } | undefined;
      if (mcp?.servers && name in mcp.servers) {
        delete mcp.servers[name];
        await keys.saveConfig(l.machineId, doc, next);
      }
      // Stop it too: otherwise its tools stay offered to the model until the app restarts.
      await reloadConnectors(l.machineId);
      setStatus(`Removed ${name} from opencode.json.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : `Could not remove ${name}.`);
    }
  };

  // Laid out like Claude's Plugins page: one filter box, then Needs attention, Active, Turned off and Add more, each
  // connector a row with its mark, kind and source, a status where it matters, one main button and a ⋯ menu.
  const [filter, setFilter] = createSignal("");
  const libraryById = createMemo(() => new Map(EXTENSION_LIBRARY.map((i) => [i.id, i])));
  const kindOf = (m: { type?: unknown }) =>
    m.type === "local" ? "Runs on this computer" : m.type === "remote" ? "Online service" : "Connector";
  const sourceOf = (name: string) => {
    const lib = libraryById().get(name);
    if (!lib) return "";
    const gh = /github\.com\/([^/]+\/[^/#?]+)/.exec(lib.sourceUrl)?.[1];
    return gh ? gh : new URL(lib.sourceUrl).host;
  };
  const toolsOf = (m: { tools?: unknown }) => (typeof m.tools === "number" && m.tools > 0 ? m.tools : 0);
  const errorOf = (m: { error?: unknown; status?: unknown }) =>
    typeof m.error === "string"
      ? m.error
      : typeof (m.status as { error?: unknown })?.error === "string"
        ? ((m.status as { error: string }).error as string)
        : "";
  const STATUS_TEXT: Record<string, string> = {
    needs_auth: "Sign-in needed",
    failed: "Could not connect",
    pending: "Connecting…",
    connecting: "Connecting…",
  };
  const matchesFilter = (name: string, title?: string) => {
    const q = filter().trim().toLowerCase();
    return !q || `${name} ${title ?? ""} ${libraryById().get(name)?.summary ?? ""}`.toLowerCase().includes(q);
  };
  const shown = createMemo(() => (connectors() ?? []).filter((m) => matchesFilter(m.name, m.title)));
  const attention = createMemo(() => {
    const ids = new Set(attentionConnectors().map((m) => m.name));
    return shown().filter((m) => ids.has(m.name));
  });
  const active = createMemo(() => shown().filter((m) => connectorStatus(m) === "connected"));
  const off = createMemo(() =>
    shown().filter((m) => connectorStatus(m) === "disabled" || connectorStatus(m) === "unknown"),
  );
  const addable = createMemo(() =>
    libraryItems().filter((i) => !installedIds().has(i.id) && matchesFilter(i.id, i.name)),
  );
  const [offOpen, setOffOpen] = createSignal(false);
  const topMenu = createMenu();

  // The official MCP Registry, searched as you type (two letters or more), for anything the short list lacks.
  const [registry, setRegistry] = createSignal<RegistryEntry[]>([]);
  const [registryState, setRegistryState] = createSignal<"idle" | "searching" | "error">("idle");
  let registryTimer: ReturnType<typeof setTimeout> | undefined;
  let registryAbort: AbortController | undefined;
  createEffect(
    on(filter, (q) => {
      clearTimeout(registryTimer);
      registryAbort?.abort();
      if (q.trim().length < 2) {
        setRegistry([]);
        setRegistryState("idle");
        return;
      }
      setRegistryState("searching");
      registryTimer = setTimeout(() => {
        registryAbort = new AbortController();
        searchRegistry(q, { signal: registryAbort.signal })
          .then((list) => {
            setRegistry(list.filter((e) => !installedIds().has(e.id)));
            setRegistryState("idle");
          })
          .catch((e: unknown) => {
            if ((e as { name?: string })?.name !== "AbortError") setRegistryState("error");
          });
      }, 350);
    }),
  );
  onCleanup(() => {
    clearTimeout(registryTimer);
    registryAbort?.abort();
  });
  const addFromRegistry = async (entry: RegistryEntry) => {
    const l = loc();
    if (!l) return;
    setBusyLib(entry.id);
    setError("");
    setStatus("");
    try {
      const doc = await keys.loadConfig(l.machineId);
      if (!doc?.data) throw new Error(doc?.error ?? "Could not read the settings file.");
      await keys.saveConfig(l.machineId, doc, withMcpServer(doc.data, entry.id, entry.config));
      if (!entry.needs.length)
        await props.engine
          .client(l.machineId)
          .experimental.mcp.connect({ server: entry.id, location: { directory: l.directory } })
          .catch(() => undefined);
      void refetchConnectors();
      setRegistry((list) => list.filter((e) => e.id !== entry.id));
      setStatus(
        entry.needs.length
          ? `Added ${entry.title}, turned off: it needs ${entry.needs.map((n) => n.name).join(", ")}. Add them in Settings → Environment, then turn it on.`
          : `Added ${entry.title}.`,
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : `Could not add ${entry.title}.`);
    } finally {
      setBusyLib(null);
    }
  };

  const Mark = (p: { name: string }) => (
    <span class="conn-mark" aria-hidden="true">
      {(p.name.replace(/[^a-z0-9]/gi, "")[0] ?? "?").toUpperCase()}
    </span>
  );

  const row = (m: {
    name: string;
    title?: string;
    type?: unknown;
    tools?: unknown;
    error?: unknown;
    status?: unknown;
    signedIn?: unknown;
  }) => {
    const st = () => connectorStatus(m);
    const isConn = () => st() === "connected";
    const needsSignIn = () => st() === "needs_auth" && canSignIn();
    const sub = () =>
      [kindOf(m), sourceOf(m.name), toolsOf(m) ? `${toolsOf(m)} tools` : ""].filter(Boolean).join(" · ");
    return (
      <li class="conn-row">
        <Mark name={m.name} />
        <div class="conn-meta">
          <span class="conn-name">{m.title || libraryById().get(m.name)?.name || m.name}</span>
          <span class="conn-sub muted">{sub()}</span>
          <Show when={STATUS_TEXT[st()] && errorOf(m)}>
            <span class="conn-error muted" title={errorOf(m)}>
              {errorOf(m)}
            </span>
          </Show>
        </div>
        <Show when={STATUS_TEXT[st()]}>
          <span class="conn-status" data-state={st()}>
            {STATUS_TEXT[st()]}
          </span>
        </Show>
        <Show
          when={isConn()}
          fallback={
            <Show
              when={needsSignIn()}
              fallback={
                <button type="button" class="btn btn-small" onClick={() => void toggleConnector(m.name, false)}>
                  {STATUS_TEXT[st()] ? "Reconnect" : "Turn on"}
                </button>
              }
            >
              <button
                type="button"
                class="btn btn-small btn-primary"
                disabled={signingIn() !== null}
                title="Opens the service's sign-in page in your browser"
                onClick={() => void signInConnector(m.name)}
              >
                {signingIn() === m.name ? "Waiting for the browser…" : "Sign in"}
              </button>
            </Show>
          }
        >
          <span class="conn-on" aria-label="Connected">
            <Glyph name="check" size={14} />
          </span>
        </Show>
        <button
          type="button"
          class="icon-button"
          aria-label={`More for ${m.name}`}
          onClick={(e) => {
            setMenuTarget({ name: m.name, connected: isConn(), signedIn: m.signedIn === true });
            rowMenu.openAt({ el: e.currentTarget });
          }}
        >
          <Glyph name="more" size={16} />
        </button>
      </li>
    );
  };

  return (
    <section class="screen connectors-screen" aria-labelledby="settings-connectors-title">
      <header class="screen-head">
        <div>
          <h1 id="settings-connectors-title" class="screen-title">
            Connectors
          </h1>
          <p class="settings-lead">Outside services and tools agents can use.</p>
        </div>
      </header>
      <div class="conn-toolbar">
        <input
          class="search-input"
          type="search"
          placeholder="Filter your connectors"
          aria-label="Filter your connectors"
          value={filter()}
          onInput={(e) => setFilter(e.currentTarget.value)}
        />
        <div class="segmented" role="tablist" aria-label="Where the choice applies">
          <For each={CONFIG_SCOPES.slice(0, 3)}>
            {(sc) => (
              <button type="button" role="tab" aria-selected={activeScope() === sc} onClick={() => setActiveScope(sc)}>
                {sc === "global" ? "Everywhere" : sc[0].toUpperCase() + sc.slice(1)}
              </button>
            )}
          </For>
        </div>
        <button
          type="button"
          class="icon-button"
          aria-label="Connector options"
          aria-haspopup="menu"
          onClick={(e) => (topMenu.isOpen() ? topMenu.close() : topMenu.openAt({ el: e.currentTarget }))}
        >
          <Glyph name="sliders" size={16} />
        </button>
        <Show when={topMenu.anchor()}>
          {(a) => (
            <PopupMenu
              label="Connector options"
              anchor={a()}
              onClose={topMenu.close}
              entries={[
                {
                  label: "Refresh",
                  icon: "download",
                  onSelect: () => {
                    const l = loc();
                    if (l) void reloadConnectors(l.machineId).catch((e: unknown) => setError(String(e)));
                    else void refetchConnectors();
                  },
                },
                ...(loc() ? [{ label: "Edit JSON", icon: "file" as const, onSelect: () => setJsonOpen(true) }] : []),
              ]}
            />
          )}
        </Show>
      </div>
      <Show when={error()}>
        <p class="form-error" role="alert">
          {error()}
        </p>
      </Show>
      <Show when={status()}>
        <p class="muted" role="status">
          {status()}
        </p>
      </Show>

      <Show when={attention().length > 0}>
        <h2 class="conn-group-title">Needs attention</h2>
        <ul class="conn-list">
          <For each={attention()}>{row}</For>
        </ul>
      </Show>

      <h2 class="conn-group-title" id="setting-connectors-list">
        Active
      </h2>
      <Show
        when={active().length > 0}
        fallback={
          <p class="muted conn-empty">
            {connectors.loading ? "Loading…" : "Nothing connected yet. Turn one on below or add one from the list."}
          </p>
        }
      >
        <ul class="conn-list">
          <For each={active()}>{row}</For>
        </ul>
      </Show>

      <Show when={off().length > 0}>
        <button
          type="button"
          class="conn-group-toggle"
          aria-expanded={offOpen() || !!filter().trim()}
          onClick={() => setOffOpen((v) => !v)}
        >
          <Glyph name="chevron" size={13} />
          <span>Turned off ({off().length})</span>
        </button>
        <Show when={offOpen() || !!filter().trim()}>
          <ul class="conn-list">
            <For each={off()}>{row}</For>
          </ul>
        </Show>
      </Show>

      <h2 class="conn-group-title" id="setting-connectors-library">
        Add more
      </h2>
      <p class="muted conn-hint">Free and open-source connectors, added to your settings in one click.</p>
      <Show when={addable().length > 0} fallback={<p class="muted conn-empty">Nothing else matches.</p>}>
        <ul class="conn-list">
          <For each={addable()}>
            {(item) => (
              <li class="conn-row">
                <Mark name={item.id} />
                <div class="conn-meta">
                  <span class="conn-name">
                    {item.name}
                    <Show when={item.auth === "free-key"}>
                      <span class="badge-soft">Free key</span>
                    </Show>
                  </span>
                  <span class="conn-sub muted" title={item.summary}>
                    {item.summary}
                  </span>
                </div>
                <button
                  type="button"
                  class="btn btn-small"
                  disabled={!loc() || busyLib() === item.id}
                  onClick={() => (item.auth === "free-key" ? setJsonOpen(true) : void addFromLibrary(item))}
                >
                  {busyLib() === item.id ? "Adding…" : item.auth === "free-key" ? "Set up" : "Add"}
                </button>
              </li>
            )}
          </For>
        </ul>
      </Show>

      <Show when={filter().trim().length >= 2}>
        <h2 class="conn-group-title">From the MCP Registry</h2>
        <p class="muted conn-hint">
          Connectors published to the official registry. Ones that need keys are added turned off until you set them.
        </p>
        <Show
          when={registryState() !== "error"}
          fallback={<p class="muted conn-empty">The registry could not be reached.</p>}
        >
          <Show
            when={registry().length > 0}
            fallback={
              <p class="muted conn-empty">
                {registryState() === "searching" ? "Searching…" : "Nothing in the registry matches."}
              </p>
            }
          >
            <ul class="conn-list">
              <For each={registry()}>
                {(entry) => (
                  <li class="conn-row">
                    <Mark name={entry.id} />
                    <div class="conn-meta">
                      <span class="conn-name">
                        {entry.title}
                        <Show when={entry.needs.length > 0}>
                          <span class="badge-soft">Needs a key</span>
                        </Show>
                      </span>
                      <span class="conn-sub muted" title={entry.description}>
                        {[
                          entry.kind === "remote" ? "Online service" : `Runs on this computer (${entry.kind})`,
                          entry.name,
                          entry.description,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    </div>
                    <button
                      type="button"
                      class="btn btn-small"
                      disabled={!loc() || busyLib() === entry.id}
                      onClick={() => void addFromRegistry(entry)}
                    >
                      {busyLib() === entry.id ? "Adding…" : "Add"}
                    </button>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </Show>
      </Show>

      <Show when={rowMenu.anchor() && menuTarget()}>
        <PopupMenu
          label="Connector actions"
          anchor={rowMenu.anchor()!}
          onClose={rowMenu.close}
          entries={[
            {
              label: menuTarget()!.connected ? "Turn off" : "Turn on",
              onSelect: () => void toggleConnector(menuTarget()!.name, menuTarget()!.connected),
            },
            ...(menuTarget()!.signedIn && canSignIn()
              ? [{ label: "Sign out", onSelect: () => void signOutConnector(menuTarget()!.name) }]
              : []),
            ...(libraryById().get(menuTarget()!.name)
              ? [
                  {
                    label: "Source",
                    icon: "external" as const,
                    onSelect: () => window.open(libraryById().get(menuTarget()!.name)!.sourceUrl, "_blank"),
                  },
                ]
              : []),
            { kind: "separator" },
            {
              label: "Remove from settings",
              danger: true,
              onSelect: () => void removeConnectorFromConfig(menuTarget()!.name),
            },
          ]}
        />
      </Show>
      <Show when={jsonOpen() && loc()}>
        {(l) => (
          <ConfigJsonDialog
            engine={props.engine}
            machineId={l().machineId}
            onSaved={() => void refetchConnectors()}
            onClose={() => setJsonOpen(false)}
          />
        )}
      </Show>
    </section>
  );
}

/** Dedicated Plugins settings section: user-connected extensions and tool packs. */
export function PluginsSection(props: { engine: Engine }): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- engine lives as long as app
  const loc = useFirstMachineLoc(props.engine);
  const [jsonOpen, setJsonOpen] = createSignal(false);
  const [plugins, { refetch: refetchPlugins }] = createResource(
    () => {
      void props.engine.sync.extensionsRev();
      return loc();
    },
    (l) =>
      l
        ? props.engine
            .client(l.machineId)
            .plugin.list({ location: { directory: l.directory } })
            .then((r) => r.data)
            .catch(() => [])
        : [],
  );

  const userPlugins = createMemo(() => (plugins() ?? []).filter((p) => !isRuntimePlugin(p)));
  const pluginLibrary = EXTENSION_LIBRARY.filter((i) => i.kind === "plugin");

  return (
    <section class="screen" aria-labelledby="settings-plugins-title">
      <header class="screen-head">
        <div>
          <h1 id="settings-plugins-title" class="screen-title">
            Plugins
          </h1>
          <p class="settings-lead">Add-ons that change how the engine works.</p>
        </div>
      </header>
      <SettingGroup>
        <SettingRow
          id="plugins-list"
          title="Connected plugins"
          description="Plugins you have connected to your workspace."
          below={
            <Show when={userPlugins().length > 0} fallback={<p class="muted">No user plugins connected yet.</p>}>
              <ul class="perm-saved-list">
                <For each={userPlugins()}>
                  {(p) => {
                    const rec = p as { id?: string; source?: { path?: string } | string; state?: { status?: string } };
                    const sourceText = typeof rec.source === "string" ? rec.source : (rec.source?.path ?? "connected");
                    return (
                      <li class="perm-saved-row">
                        <div class="perm-saved-meta">
                          <strong>{rec.id || sourceText}</strong>
                          <span class="badge-soft">{rec.state?.status ?? "connected"}</span>
                          <code>{sourceText}</code>
                        </div>
                      </li>
                    );
                  }}
                </For>
              </ul>
            </Show>
          }
        >
          <div class="row-wrap">
            <button type="button" class="btn btn-small" onClick={() => void refetchPlugins()}>
              Refresh
            </button>
            <Show when={loc()}>
              <button type="button" class="btn btn-small" onClick={() => setJsonOpen(true)}>
                Edit JSON
              </button>
            </Show>
          </div>
        </SettingRow>
      </SettingGroup>
      <SettingGroup title="Built into RANDOM">
        <SettingRow
          id="plugins-built-in"
          title="Included with the app"
          description="These used to be plugins. RANDOM's own engine has them on every computer; nothing to install."
          below={
            <ul class="perm-saved-list">
              <For each={BUILT_IN_CAPABILITIES}>
                {(c) => (
                  <li class="perm-saved-row">
                    <div class="perm-saved-meta">
                      <strong>{c.name}</strong>
                      <span class="badge-soft">Included</span>
                      <span class="muted skill-desc" title={c.summary}>
                        {c.summary}
                      </span>
                    </div>
                  </li>
                )}
              </For>
            </ul>
          }
        >
          <span class="muted">{BUILT_IN_CAPABILITIES.length}</span>
        </SettingRow>
      </SettingGroup>
      <SettingGroup title="Library">
        <SettingRow
          id="plugins-library"
          title="Plugin library"
          description="Plugins for machines that run the OpenCode engine (servers). On this computer the built-in engine already covers them."
          below={
            <ul class="perm-saved-list">
              <For each={pluginLibrary}>
                {(item) => (
                  <li class="perm-saved-row">
                    <div class="perm-saved-meta">
                      <strong>{item.name}</strong>
                      <span class="muted skill-desc" title={item.summary}>
                        {item.summary}
                      </span>
                    </div>
                    <Show when={loc()}>
                      <button type="button" class="btn btn-small" onClick={() => setJsonOpen(true)}>
                        Configure JSON
                      </button>
                    </Show>
                  </li>
                )}
              </For>
            </ul>
          }
        >
          <span class="muted">{pluginLibrary.length} available</span>
        </SettingRow>
      </SettingGroup>
      <Show when={jsonOpen() && loc()}>
        {(l) => (
          <ConfigJsonDialog
            engine={props.engine}
            machineId={l().machineId}
            onSaved={() => void refetchPlugins()}
            onClose={() => setJsonOpen(false)}
          />
        )}
      </Show>
    </section>
  );
}

function shortSkillDesc(raw: string): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const first = clean.split(/(?:\.\s+|\s+—\s+|;\s+)/)[0] ?? clean;
  const text = first.endsWith(".") ? first.slice(0, -1) : first;
  return text.length > 90 ? `${text.slice(0, 89).trimEnd()}…` : text;
}

/** Dedicated Skills settings section: reusable SKILL.md workflow instructions (auto-connected by default). */
export function SkillsSection(props: { api: SettingsApi; engine: Engine }): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- engine lives as long as app
  const loc = useFirstMachineLoc(props.engine);
  // eslint-disable-next-line solid/reactivity -- engine lives as long as app
  const keys = createKeyStore(props.engine);
  const [filter, setFilter] = createSignal("");
  const [busySkill, setBusySkill] = createSignal<string | null>(null);
  const [skillMsg, setSkillMsg] = createSignal("");
  const cfg = () => props.api.settings.skills;
  const [activeSkillScope, setActiveSkillScope] = createSignal<ConfigScope>("global");
  const setAutoConnect = (autoConnect: boolean) =>
    props.api.update((d) => ({ ...d, skills: { ...d.skills, autoConnect } }));
  const toggleSkill = async (id: string) => {
    const l = loc();
    const rec = getScopeRecord(activeSkillScope(), l ? l.directory : undefined);
    const enabled = !!(rec.skills && rec.skills[id] === true) || (cfg().autoConnect && !cfg().disabledIds.includes(id));
    await setScopePatch(activeSkillScope(), l ? l.directory : undefined, {
      skills: { ...(rec.skills ?? {}), [id]: !enabled },
    });
    void refetchSkills();
  };

  const [skills, { refetch: refetchSkills }] = createResource(
    () => {
      void props.engine.sync.extensionsRev();
      return loc();
    },
    (l) =>
      l
        ? props.engine
            .client(l.machineId)
            .skill.list({ location: { directory: l.directory } })
            .then((r) => r.data)
            .catch(() => [])
        : [],
  );
  const filtered = createMemo(() => {
    const q = filter().trim().toLowerCase();
    const list = skills() ?? [];
    if (!q) return list;
    return list.filter((sk) => {
      const rec = sk as { id?: string; name?: string; description?: string };
      return `${rec.name ?? ""} ${rec.id ?? ""} ${rec.description ?? ""}`.toLowerCase().includes(q);
    });
  });

  const installedSkillNames = createMemo(
    () =>
      new Set(
        (skills() ?? []).map((sk) => (sk as { id?: string; name?: string }).name || (sk as { id?: string }).id || ""),
      ),
  );
  const skillLibrary = EXTENSION_LIBRARY.filter((i) => i.kind === "skill");

  const installSkill = async (item: LibraryItem) => {
    const l = loc();
    if (!l || !item.skillMarkdown) return;
    setBusySkill(item.id);
    setSkillMsg("");
    try {
      const doc = await keys.loadConfig(l.machineId);
      const cfgDir = doc?.path ? splitPath(doc.path).dir : `${l.directory}/.config/opencode`;
      await props.engine.client(l.machineId).experimental.file.write({
        location: { directory: cfgDir },
        path: `skills/${item.id}/SKILL.md`,
        payload: new TextEncoder().encode(item.skillMarkdown),
      });
      await props.engine.reloadSettings(l.machineId);
      void refetchSkills();
      setSkillMsg(`Installed ${item.name} skill.`);
    } catch (e) {
      setSkillMsg(e instanceof Error ? e.message : `Could not install ${item.name}.`);
    } finally {
      setBusySkill(null);
    }
  };

  return (
    <section class="screen" aria-labelledby="settings-skills-title">
      <header class="screen-head">
        <div>
          <h1 id="settings-skills-title" class="screen-title">
            Skills
          </h1>
          <p class="settings-lead">Workflows agents pick up by themselves.</p>
        </div>
      </header>
      <SettingGroup>
        <SettingRow
          id="skills-auto-connect"
          title="Auto-connect matching workflow skills"
          description="Agents apply matching skills automatically without manual activation."
        >
          <Switch
            checked={cfg().autoConnect}
            onChange={setAutoConnect}
            label="Auto-connect enabled skills to every session automatically"
          />
        </SettingRow>
        <SettingRow
          id="skills-list"
          title="Available skills"
          description={`${filtered().length} matching skills on the connected machine.`}
          below={
            <div class="setting-stack">
              <div class="segmented" role="tablist" aria-label="Skills scope">
                <For each={CONFIG_SCOPES.slice(0, 3)}>
                  {(sc) => (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeSkillScope() === sc}
                      onClick={() => setActiveSkillScope(sc)}
                    >
                      {sc[0].toUpperCase() + sc.slice(1)}
                    </button>
                  )}
                </For>
              </div>
              <input
                class="search-input"
                type="search"
                placeholder="Filter skills…"
                value={filter()}
                onInput={(e) => setFilter(e.currentTarget.value)}
              />
              <Show
                when={filtered().length > 0}
                fallback={<p class="muted">No matching skills found on the connected machine.</p>}
              >
                <ul class="perm-saved-list">
                  <For each={filtered()}>
                    {(sk) => {
                      const rec = sk as { id?: string; name?: string; description?: string };
                      const sid = rec.id || rec.name || "skill";
                      const l = loc();
                      const skillRec = getScopeRecord(activeSkillScope(), l ? l.directory : undefined);
                      const skillEnabled =
                        skillRec.skills && typeof skillRec.skills[sid] === "boolean"
                          ? skillRec.skills[sid]
                          : cfg().autoConnect && !cfg().disabledIds.includes(sid);
                      return (
                        <li class="perm-saved-row">
                          <div class="perm-saved-meta">
                            <strong>{rec.name || rec.id}</strong>
                            <span class="badge-soft">{skillEnabled ? "Auto-connected" : "Off"}</span>
                            <span class="muted">
                              {activeSkillScope()[0].toUpperCase() + activeSkillScope().slice(1)}
                            </span>
                            <Show when={rec.description}>
                              <span class="muted skill-desc" title={rec.description}>
                                {shortSkillDesc(rec.description!)}
                              </span>
                            </Show>
                          </div>
                          <button
                            type="button"
                            class="btn btn-small"
                            disabled={!cfg().autoConnect}
                            onClick={() => void toggleSkill(sid)}
                          >
                            {skillEnabled ? "Disable" : "Enable"}
                          </button>
                        </li>
                      );
                    }}
                  </For>
                </ul>
              </Show>
            </div>
          }
        >
          <button type="button" class="btn btn-small" onClick={() => void refetchSkills()}>
            Refresh
          </button>
        </SettingRow>
      </SettingGroup>
      <SettingGroup title="Library">
        <SettingRow
          id="skills-library"
          title="Skill library"
          description="Free workflow packs ready to install into your skills folder."
          below={
            <div class="setting-stack">
              <Show when={skillMsg()}>
                <p class="muted" role="status">
                  {skillMsg()}
                </p>
              </Show>
              <ul class="perm-saved-list">
                <For each={skillLibrary}>
                  {(item) => {
                    const installed = () => installedSkillNames().has(item.id);
                    return (
                      <li class="perm-saved-row">
                        <div class="perm-saved-meta">
                          <strong>{item.name}</strong>
                          <span class="muted skill-desc" title={item.summary}>
                            {item.summary}
                          </span>
                        </div>
                        <Show when={!installed()} fallback={<span class="badge-soft">Installed</span>}>
                          <button
                            type="button"
                            class="btn btn-small"
                            disabled={!loc() || busySkill() === item.id}
                            onClick={() => void installSkill(item)}
                          >
                            {busySkill() === item.id ? "Installing…" : "Install"}
                          </button>
                        </Show>
                      </li>
                    );
                  }}
                </For>
              </ul>
            </div>
          }
        >
          <span class="muted">{skillLibrary.length} available</span>
        </SettingRow>
      </SettingGroup>
    </section>
  );
}

function NotificationsSection(props: { api: SettingsApi }): JSX.Element {
  const n = () => props.api.settings.notifications;
  const set = (patch: Partial<ReturnType<typeof n>>) =>
    props.api.update((d) => ({ ...d, notifications: { ...d.notifications, ...patch } }));
  const [permission, { refetch }] = createResource(() => notifyPermission().catch(() => "unsupported" as const));
  const [tested, setTested] = createSignal("");
  const ask = async () => {
    await askNotifyPermission().catch(() => undefined);
    void refetch();
  };
  const test = async () => {
    setTested("");
    await showNotification("random", "Notifications work. This is how a session will tell you it needs you.", {
      sound: n().sound,
    }).catch(() => undefined);
    setTested("Sent. If nothing showed up, check this app in your system's notification settings.");
  };

  return (
    <section class="screen" aria-labelledby="settings-notifications-title">
      <header class="screen-head">
        <div>
          <h1 id="settings-notifications-title" class="screen-title">
            Notifications
          </h1>
          <p class="settings-lead">When and how RANDOM tells you something needs you.</p>
        </div>
      </header>
      <SettingGroup title="This computer">
        <SettingRow
          id="notify-permission"
          title="System notifications"
          description={
            permission() === "granted"
              ? "Notifications are allowed."
              : permission() === "denied"
                ? "Notifications are blocked for this app. Allow them in your system's notification settings."
                : permission() === "unsupported"
                  ? "This window cannot show notifications."
                  : "Notifications are not allowed yet."
          }
          below={
            <Show when={tested()}>
              <p class="muted">{tested()}</p>
            </Show>
          }
        >
          <div class="row-wrap">
            <Show when={permission() === "default"}>
              <button type="button" class="btn btn-small btn-primary" onClick={() => void ask()}>
                Allow notifications
              </button>
            </Show>
            <Show when={permission() === "granted"}>
              <button type="button" class="btn btn-small" onClick={() => void test()}>
                Send a test
              </button>
            </Show>
          </div>
        </SettingRow>
      </SettingGroup>
      <SettingGroup title="Tell me when a session">
        <SettingRow
          id="notify-approval"
          title="Ask for approval"
          description="Only while the app is in the background."
        >
          <Switch checked={n().approval} onChange={(approval) => set({ approval })} label="Ask for approval" />
        </SettingRow>
        <SettingRow id="notify-question" title="Ask a question" description="When an agent needs an answer from you.">
          <Switch checked={n().question} onChange={(question) => set({ question })} label="Ask a question" />
        </SettingRow>
        <SettingRow id="notify-done" title="Session finishes" description="When a session finishes or fails.">
          <Switch checked={n().done} onChange={(done) => set({ done })} label="Session finishes" />
        </SettingRow>
      </SettingGroup>
      <SettingGroup title="How">
        <SettingRow
          id="notify-sound"
          title="Sound"
          description="Play a sound when a notification arrives."
          below={
            <Show when={n().sound}>
              <div class="row-wrap">
                <label class="field field-inline">
                  <span>Volume</span>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    value={n().volume}
                    aria-label="Notification volume"
                    onInput={(e) => set({ volume: Number(e.currentTarget.value) })}
                  />
                  <span class="muted">{n().volume}%</span>
                </label>
                <button
                  type="button"
                  class="btn btn-small"
                  onClick={() => {
                    try {
                      const Ctx =
                        window.AudioContext ||
                        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
                      if (!Ctx) return;
                      const ctx = new Ctx();
                      const osc = ctx.createOscillator();
                      const gain = ctx.createGain();
                      gain.gain.value = Math.max(0.01, (n().volume / 100) * 0.25);
                      osc.frequency.value = 660;
                      osc.connect(gain);
                      gain.connect(ctx.destination);
                      osc.start();
                      osc.stop(ctx.currentTime + 0.14);
                    } catch {
                      // Ignore audio errors
                    }
                  }}
                >
                  Play sample
                </button>
              </div>
            </Show>
          }
        >
          <Switch checked={n().sound} onChange={(sound) => set({ sound })} label="Play a sound" />
        </SettingRow>
        <SettingRow id="notify-badge" title="Badge count" description="Show the number waiting on the app icon.">
          <Switch checked={n().badge} onChange={(badge) => set({ badge })} label="Show badge count" />
        </SettingRow>
        <SettingRow id="notify-bounce" title="Bounce icon" description="Bounce the Dock icon or flash the taskbar.">
          <Switch checked={n().bounce} onChange={(bounce) => set({ bounce })} label="Bounce icon" />
        </SettingRow>
        <Show when={desktop() && (navigator.platform.includes("Mac") || navigator.platform.includes("Win"))}>
          <SettingRow
            id="notify-system-settings"
            title="System settings"
            description="Open your OS notification preferences."
          >
            <a
              class="btn btn-small"
              href={
                navigator.platform.includes("Mac")
                  ? "x-apple.systempreferences:com.apple.preference.notifications"
                  : "ms-settings:notifications"
              }
            >
              Open
            </a>
          </SettingRow>
        </Show>
      </SettingGroup>
    </section>
  );
}

function SessionsSection(props: { api: SettingsApi; nav: Nav; engine: Engine }): JSX.Element {
  const sb = () => props.api.settings.sidebar;
  const ss = () => props.api.settings.sessions;
  const set = (patch: Partial<ReturnType<typeof sb>>) =>
    props.api.update((d) => ({ ...d, sidebar: { ...d.sidebar, ...patch } }));
  const setDefaults = (patch: Partial<ReturnType<typeof ss>>) =>
    props.api.update((d) => ({ ...d, sessions: { ...d.sessions, ...patch } }));
  const setVoice = (patch: Partial<ReturnType<typeof vv>>) =>
    props.api.update((d) => ({ ...d, voice: { ...d.voice, ...patch } }));
  const vv = () => props.api.settings.voice;
  const supported = voiceSupported();
  const first = () => onlineMachines(props.engine)[0]?.machine.id ?? "";
  const [home] = createResource(first, (id) => (id ? props.engine.homeDir(id).catch(() => "") : ""));
  const where = createMemo(() => (first() && home() ? { machineId: first(), directory: home()! } : null));
  // eslint-disable-next-line solid/reactivity -- the engine lives as long as the app
  const choices = createChoices(props.engine, where);
  const [workspacesOpen, setWorkspacesOpen] = createSignal(false);
  return (
    <section class="screen" aria-labelledby="settings-sessions-title">
      <header class="screen-head">
        <div>
          <h1 id="settings-sessions-title" class="screen-title">
            Sessions
          </h1>
          <p class="settings-lead">What new sessions start with, the sidebar and hidden folders.</p>
        </div>
      </header>
      <SettingGroup title="New sessions start with">
        <SettingRow id="default-agent" title="Default agent" description="You can still change this on Home.">
          <AgentPicker agents={choices.agents()} value={ss().agent} onChange={(v) => setDefaults({ agent: v })} />
        </SettingRow>
        <SettingRow
          id="default-model"
          title="Default model"
          description="Follows model routing unless overridden here."
        >
          <ModelPicker
            label="Model"
            models={choices.models()}
            providers={choices.providers()}
            value={ss().model}
            autoLabel="Default from model routing"
            onChange={(v) => setDefaults({ model: v })}
          />
        </SettingRow>
        <SettingRow
          id="branch-prefix"
          title="Worktree branch prefix"
          description="Prefix for branches of new parallel worktrees, e.g. random-."
        >
          <input
            class="input-pill"
            value={ss().branchPrefix}
            onInput={(e) => setDefaults({ branchPrefix: e.currentTarget.value })}
            aria-label="Worktree branch prefix"
            maxLength={40}
          />
        </SettingRow>
        <SettingRow
          id="sessions-suggest-next"
          title="Suggest a next prompt after the agent replies"
          description="Shows a one-click suggestion chip from the closing question or next step."
        >
          <Switch
            checked={ss().suggestNext}
            onChange={(suggestNext) => setDefaults({ suggestNext })}
            label="Suggest a next prompt after the agent replies"
          />
        </SettingRow>
      </SettingGroup>
      <SettingGroup title="Thinking & timeline">
        <SettingRow
          id="steps-detail"
          title="Steps in a conversation"
          description="Simple preset for thinking display and tool output detail."
        >
          <div class="segmented" role="radiogroup" aria-label="Steps in a conversation">
            <button
              type="button"
              role="radio"
              aria-checked={ss().thinking !== "Verbose" && !ss().verboseTools}
              onClick={() => setDefaults({ thinking: "Folded", verboseTools: false })}
            >
              Default
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={ss().thinking === "Verbose" && ss().verboseTools}
              onClick={() => setDefaults({ thinking: "Verbose", verboseTools: true })}
            >
              Verbose
            </button>
          </div>
        </SettingRow>
        <SettingRow
          id="thinking-display"
          title="Thinking display"
          description="How model reasoning is shown in timelines by default."
        >
          <select
            class="select-pill"
            aria-label="Thinking display"
            onChange={(e) => setDefaults({ thinking: e.currentTarget.value as ThinkingDisplay })}
          >
            <For each={THINKING_DISPLAY}>
              {(t) => (
                <option value={t} selected={ss().thinking === t}>
                  {t === "Verbose"
                    ? "Verbose (stream full trace)"
                    : t === "Folded"
                      ? "Folded (single-line accordion)"
                      : "Hidden (suppress inline)"}
                </option>
              )}
            </For>
          </select>
        </SettingRow>
        <SettingRow
          id="verbose-tools"
          title="Verbose tool output"
          description="Keep resolved tool outputs expanded by default."
        >
          <Switch
            checked={ss().verboseTools}
            onChange={(verboseTools) => setDefaults({ verboseTools })}
            label="Verbose tool output"
          />
        </SettingRow>
        <SettingRow id="max-stack" title="Stacked view limit" description="Maximum number of sessions in stacked view.">
          <select
            class="select-pill"
            aria-label="Stacked view limit"
            onChange={(e) => setDefaults({ maxStack: Number(e.currentTarget.value) })}
          >
            <For each={MAX_STACK_OPTIONS}>
              {(n) => (
                <option value={n} selected={ss().maxStack === n}>
                  {n === 0 ? "Unlimited" : `${n} sessions`}
                </option>
              )}
            </For>
          </select>
        </SettingRow>
      </SettingGroup>
      <SettingGroup title="Voice mode">
        <SettingRow
          id="voice-mode"
          title="Voice mode"
          description={
            !supported
              ? "This browser has no built-in speech recognition, so voice mode is unavailable here."
              : "Hands-free speaking in the session: an orb listens, sends your turn after a pause, and reads replies back."
          }
        >
          <Switch
            checked={vv().enabled}
            onChange={(enabled) => setVoice({ enabled })}
            label="Voice mode"
            disabled={!supported}
          />
        </SettingRow>
        <SettingRow
          id="voice-silence"
          title="Send after silence"
          description="A pause ends your turn and sends what you said."
        >
          <select
            class="select-pill"
            aria-label="Send after silence"
            disabled={!supported}
            value={String(vv().silenceMs)}
            onChange={(e) => setVoice({ silenceMs: Number(e.currentTarget.value) })}
          >
            <For each={[700, 1200, 1500, 2000, 3000, 5000] as const}>
              {(ms) => (
                <option value={String(ms)} selected={vv().silenceMs === ms}>
                  {ms === 1500 ? "1.5 seconds (default)" : `${ms / 1000} seconds`}
                </option>
              )}
            </For>
          </select>
        </SettingRow>
        <SettingRow
          id="voice-read-back"
          title="Read agent replies back"
          description="New replies are spoken to you while voice mode is on; anything you say interrupts them."
        >
          <Switch
            checked={vv().readBack}
            onChange={(readBack) => setVoice({ readBack })}
            label="Read agent replies back"
            disabled={!supported}
          />
        </SettingRow>
        <SettingRow id="voice-language" title="Language" description="Recognition and read-back language.">
          <select
            class="select-pill"
            aria-label="Language"
            disabled={!supported}
            value={vv().language}
            onChange={(e) => setVoice({ language: e.currentTarget.value })}
          >
            <option value="" selected={!vv().language}>
              Device default
            </option>
            <option value="en-US" selected={vv().language === "en-US"}>
              English (US)
            </option>
            <option value="en-GB" selected={vv().language === "en-GB"}>
              English (UK)
            </option>
            <option value="es" selected={vv().language === "es"}>
              Spanish
            </option>
            <option value="fr" selected={vv().language === "fr"}>
              French
            </option>
            <option value="de" selected={vv().language === "de"}>
              German
            </option>
            <option value="ja" selected={vv().language === "ja"}>
              Japanese
            </option>
            <option value="it" selected={vv().language === "it"}>
              Italian
            </option>
            <option value="nl" selected={vv().language === "nl"}>
              Dutch
            </option>
            <option value="pt" selected={vv().language === "pt"}>
              Portuguese
            </option>
            <option value="zh" selected={vv().language === "zh"}>
              Chinese (Mandarin)
            </option>
          </select>
        </SettingRow>
        <SettingRow
          id="voice-realtime"
          title="Realtime voice (Tier 2)"
          description="Low-latency two-way voice through Gemini Live. The voice overlay asks for a Gemini API key; it is kept for this session only and never saved."
        >
          <Switch
            checked={vv().realtime}
            onChange={(realtime) => setVoice({ realtime })}
            label="Realtime voice (Tier 2)"
            disabled={!supported}
          />
        </SettingRow>
      </SettingGroup>
      <SettingGroup title="Archive by itself">
        <SettingRow
          id="auto-archive"
          title="Archive idle sessions after"
          description="Pinned sessions and active or waiting sessions are never archived."
        >
          <select
            class="select-pill"
            aria-label="Archive idle sessions after"
            onChange={(e) => setDefaults({ autoArchiveDays: Number(e.currentTarget.value) })}
          >
            <For each={AUTO_ARCHIVE_DAYS}>
              {(n) => (
                <option value={n} selected={ss().autoArchiveDays === n}>
                  {n === 0 ? "Never" : n === 1 ? "1 day" : `${n} days`}
                </option>
              )}
            </For>
          </select>
        </SettingRow>
        <SettingRow
          id="archived-sessions"
          title="Archived sessions"
          description="Archived sessions are kept by the engine. Unarchive or delete them on the Sessions page."
        >
          <button type="button" class="btn btn-small" onClick={() => props.nav.go("sessions")}>
            Open Sessions
          </button>
        </SettingRow>
      </SettingGroup>
      <SettingGroup title="Sidebar">
        <SettingRow
          id="sidebar-links"
          title="Links at the top"
          description="Pick what shows above your sessions and in what order. New session is always first; the rest are under More. Inbox also shows by itself while something waits for you."
        >
          <SidebarLinksEditor items={sb().navItems} onChange={(navItems) => set({ navItems })} />
        </SettingRow>
        <SettingRow id="sidebar-group" title="Group sessions by" description="How the sidebar organises recent chats.">
          <select
            class="select-pill"
            aria-label="Group by"
            onChange={(e) => set({ groupBy: e.currentTarget.value as (typeof GROUP_BY)[number] })}
          >
            <For each={GROUP_BY}>
              {(g) => (
                <option value={g} selected={sb().groupBy === g}>
                  {GROUP_LABEL[g]}
                </option>
              )}
            </For>
          </select>
        </SettingRow>
        <SettingRow id="sidebar-sort" title="Sort sessions by" description="Order of sessions within each group.">
          <select
            class="select-pill"
            aria-label="Sort by"
            onChange={(e) => set({ sortBy: e.currentTarget.value as (typeof SORT_BY)[number] })}
          >
            <For each={SORT_BY}>
              {(s) => (
                <option value={s} selected={sb().sortBy === s}>
                  {SORT_LABEL[s]}
                </option>
              )}
            </For>
          </select>
        </SettingRow>
        <SettingRow
          id="sidebar-details"
          title="Show folder and time"
          description="Show the folder and time under each session."
        >
          <Switch checked={sb().details} onChange={(details) => set({ details })} label="Show folder and time" />
        </SettingRow>
        <SettingRow
          id="sidebar-empty"
          title="Show empty sections and groups"
          description="Keep empty custom sections and project groups visible."
        >
          <Switch
            checked={sb().showEmptyGroups}
            onChange={(showEmptyGroups) => set({ showEmptyGroups })}
            label="Show empty sections and groups"
          />
        </SettingRow>
        <SettingRow
          id="sidebar-hide-temp"
          title="Hide temporary folders"
          description="Keep sessions in the system's temporary folders out of lists."
        >
          <Switch
            checked={sb().hideTempFolders}
            onChange={(hideTempFolders) => set({ hideTempFolders })}
            label="Hide temporary folders"
          />
        </SettingRow>
        <SettingRow
          id="sidebar-status-labels"
          title="Label sessions by status"
          description="Show Blocked, Ready for review, or Done chips in the sidebar."
        >
          <Switch
            checked={sb().statusLabels}
            onChange={(statusLabels) => set({ statusLabels })}
            label="Label sessions by status"
          />
        </SettingRow>
        <SettingRow id="workspaces" title="Workspaces" description="Named groups of projects opened together.">
          <div class="setting-stack">
            <p class="muted">
              {props.api.settings.workspaces.length === 0
                ? "No workspaces yet."
                : `${props.api.settings.workspaces.length} workspace${
                    props.api.settings.workspaces.length === 1 ? "" : "s"
                  }`}
            </p>
            <button type="button" class="btn" onClick={() => setWorkspacesOpen(true)}>
              Manage workspaces…
            </button>
          </div>
        </SettingRow>
      </SettingGroup>
      <HiddenFoldersGroup api={props.api} />
      {workspacesOpen() && (
        <WorkspacesDialog
          workspaces={props.api.settings.workspaces}
          onChange={(next) => props.api.update((d) => ({ ...d, workspaces: next }))}
          onClose={() => setWorkspacesOpen(false)}
        />
      )}
    </section>
  );
}

/** Folders whose sessions stay out of the sidebar, Sessions, Projects and recent folders (test runs, temp folders). */
function HiddenFoldersGroup(props: { api: SettingsApi }): JSX.Element {
  const sb = () => props.api.settings.sidebar;
  const [draft, setDraft] = createSignal("");
  const [error, setError] = createSignal("");
  const save = (hiddenFolders: string[]) =>
    props.api.update((s) => ({ ...s, sidebar: { ...s.sidebar, hiddenFolders: cleanFolderList(hiddenFolders) } }));
  const add = (e: Event) => {
    e.preventDefault();
    const path = draft().trim();
    setError("");
    if (!path) return;
    if (!/^(~|\/|[a-z]:[\\/])/i.test(path)) {
      setError("Write the whole path, starting with / or ~/ (for example ~/test-runs).");
      return;
    }
    if (sb().hiddenFolders.length >= HIDDEN_FOLDERS_MAX) {
      setError(`You can hide up to ${HIDDEN_FOLDERS_MAX} folders. Remove one first.`);
      return;
    }
    save([...sb().hiddenFolders, path]);
    setDraft("");
  };
  return (
    <SettingGroup title="Hidden folders">
      <SettingRow
        id="hidden-folders"
        title="Hidden folders"
        description="Sessions in these folders stay out of the sidebar, Sessions, Projects and recent folders."
        below={
          <div class="setting-stack">
            <Show when={sb().hiddenFolders.length > 0}>
              <ul class="plain-list hidden-folders">
                <For each={sb().hiddenFolders}>
                  {(path) => (
                    <li>
                      <code>{path}</code>
                      <button
                        type="button"
                        class="btn btn-small"
                        onClick={() => save(sb().hiddenFolders.filter((p) => p !== path))}
                      >
                        Remove
                      </button>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
            <Show when={error()}>
              <p class="form-error" role="alert">
                {error()}
              </p>
            </Show>
          </div>
        }
      >
        <form class="hidden-folder-add" onSubmit={add}>
          <input
            value={draft()}
            placeholder="~/test-runs"
            aria-label="Folder to hide"
            onInput={(e) => setDraft(e.currentTarget.value)}
          />
          <button type="submit" class="btn btn-small" disabled={!draft().trim()}>
            Add
          </button>
        </form>
      </SettingRow>
    </SettingGroup>
  );
}

function PermissionsSection(props: { api: SettingsApi; engine: Engine }): JSX.Element {
  const ss = () => props.api.settings.sessions;
  const setDefaults = (patch: Partial<ReturnType<typeof ss>>) =>
    props.api.update((d) => ({ ...d, sessions: { ...d.sessions, ...patch } }));
  const first = () => onlineMachines(props.engine)[0]?.machine.id ?? "";
  const [savedPerms, { refetch: refetchPerms }] = createResource(first, (id) =>
    id
      ? props.engine
          .client(id)
          .permission.saved.list()
          .catch(() => [])
      : [],
  );
  const [configs, { refetch: refetchConfigs }] = createResource(first, (id) =>
    id
      ? props.engine
          .client(id)
          .config.get()
          .catch(() => [])
      : [],
  );
  const [status, setStatus] = createSignal("");
  const [error, setError] = createSignal("");

  const expFlags = createMemo(() => {
    let mcpApps = false;
    let envSecrets = false;
    for (const entry of configs() ?? []) {
      if (entry.type !== "document") continue;
      const exp = (entry.info as { experimental?: { mcp_apps?: boolean; env_secrets?: boolean } }).experimental;
      if (typeof exp?.mcp_apps === "boolean") mcpApps = exp.mcp_apps;
      if (typeof exp?.env_secrets === "boolean") envSecrets = exp.env_secrets;
    }
    return { mcpApps, envSecrets };
  });

  const removeSaved = async (id: string) => {
    const mid = first();
    if (!mid) return;
    setError("");
    setStatus("");
    try {
      await props.engine.client(mid).permission.saved.remove({ id });
      void refetchPerms();
      setStatus("Removed saved permission rule.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not remove saved permission.");
    }
  };

  const toggleExperimental = async (key: "mcp_apps" | "env_secrets", value: boolean) => {
    const mid = first();
    if (!mid) return;
    setError("");
    setStatus("");
    try {
      await props.engine.client(mid).experimental.config.update({ experimental: { [key]: value } });
      await props.engine.reloadSettings(mid);
      void refetchConfigs();
      setStatus("Updated engine capability setting.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not update engine config.");
    }
  };

  return (
    <section class="screen" aria-labelledby="settings-perms-title">
      <header class="screen-head">
        <div>
          <h1 id="settings-perms-title" class="screen-title">
            Permissions
          </h1>
          <p class="settings-lead">What agents may do without asking, and the folders you trust.</p>
        </div>
      </header>
      <Show when={error()}>
        <p class="form-error" role="alert">
          {error()}
        </p>
      </Show>
      <Show when={status()}>
        <p class="muted" role="status">
          {status()}
        </p>
      </Show>
      <SettingGroup>
        <SettingRow id="default-mode" title="Default permission mode" description={MODE_DETAIL[ss().mode]}>
          <select
            class="select-pill"
            aria-label="Default permission mode"
            onChange={(e) => setDefaults({ mode: e.currentTarget.value as PermissionMode })}
          >
            <For each={PERMISSION_MODES}>
              {(m) => (
                <option value={m} selected={ss().mode === m}>
                  {MODE_LABEL[m]}
                </option>
              )}
            </For>
          </select>
        </SettingRow>
        <SettingRow
          id="trusted-folders"
          title="Trusted folders"
          description="A new session in an untrusted folder asks first. Scratch folders are always trusted."
          below={
            <Show
              when={props.api.settings.trustedFolders.length > 0}
              fallback={
                <p class="muted">No trusted folders yet. You are asked the first time you start in a folder.</p>
              }
            >
              <ul class="perm-saved-list">
                <For each={props.api.settings.trustedFolders}>
                  {(t) => (
                    <li class="perm-saved-row">
                      <div class="perm-saved-meta">
                        <code title={t.directory}>{t.directory}</code>
                        <Show when={props.engine.machines().length > 1}>
                          <span class="muted">{machineName(props.engine, t.machineId)}</span>
                        </Show>
                      </div>
                      <button
                        type="button"
                        class="btn btn-small"
                        onClick={() =>
                          props.api.update((d) => ({
                            ...d,
                            trustedFolders: withoutTrusted(d.trustedFolders, t.machineId, t.directory),
                          }))
                        }
                      >
                        Remove
                      </button>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          }
        >
          <span class="muted">{props.api.settings.trustedFolders.length} trusted</span>
        </SettingRow>
        <SettingRow
          id="saved-rules"
          title="Saved approval rules"
          description="Always-allow or deny rules saved on the connected engine."
          below={
            <Show
              when={(savedPerms() ?? []).length > 0}
              fallback={<p class="muted">No saved approval rules on the connected engine yet.</p>}
            >
              <ul class="perm-saved-list">
                <For each={savedPerms() ?? []}>
                  {(rule) => (
                    <li class="perm-saved-row">
                      <div class="perm-saved-meta">
                        <strong>{rule.action}</strong>
                        <code title={rule.resource}>{rule.resource}</code>
                      </div>
                      <button type="button" class="btn btn-small" onClick={() => void removeSaved(rule.id)}>
                        Remove
                      </button>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          }
        >
          <button type="button" class="btn btn-small" onClick={() => void refetchPerms()}>
            Refresh rules
          </button>
        </SettingRow>
        <SettingRow
          id="engine-capabilities"
          title="Engine capabilities and safety"
          description="Experimental MCP Apps UI and encrypted environment secrets in the engine."
        >
          <div class="row-wrap">
            <label class="check">
              <input
                type="checkbox"
                checked={expFlags().mcpApps}
                disabled={!first()}
                onChange={(e) => void toggleExperimental("mcp_apps", e.currentTarget.checked)}
              />
              MCP Apps UI
            </label>
            <label class="check">
              <input
                type="checkbox"
                checked={expFlags().envSecrets}
                disabled={!first()}
                onChange={(e) => void toggleExperimental("env_secrets", e.currentTarget.checked)}
              />
              Env secrets
            </label>
          </div>
        </SettingRow>
      </SettingGroup>
    </section>
  );
}

function ShortcutsSection(props: { api: SettingsApi }): JSX.Element {
  const [filter, setFilter] = createSignal("");
  const [recording, setRecording] = createSignal<string | null>(null);
  const [conflict, setConflict] = createSignal("");
  const isMac = typeof navigator !== "undefined" && navigator.platform.includes("Mac");
  const groups: readonly ShortcutGroup[] = ["Navigation", "Session", "Composer"];

  const filtered = createMemo(() => {
    const q = filter().trim().toLowerCase();
    return SHORTCUT_ACTIONS.filter((a) => !q || `${a.label} ${a.group}`.toLowerCase().includes(q));
  });

  onMount(() => {
    const onKey = (e: KeyboardEvent) => {
      const id = recording();
      if (!id) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        setRecording(null);
        setConflict("");
        return;
      }
      const combo = comboFromEvent(e);
      if (!combo) return;
      const hit = findConflict(id, combo, props.api.settings.shortcuts);
      if (hit) {
        setConflict(`Already used by ${hit.label}`);
        return;
      }
      setConflict("");
      setRecording(null);
      props.api.update((d) => ({ ...d, shortcuts: { ...d.shortcuts, [id]: combo } }));
    };
    window.addEventListener("keydown", onKey, true);
    onCleanup(() => window.removeEventListener("keydown", onKey, true));
  });

  return (
    <section class="screen" aria-labelledby="settings-shortcuts-title">
      <header class="screen-head">
        <div>
          <h1 id="settings-shortcuts-title" class="screen-title">
            Shortcuts
          </h1>
          <p class="settings-lead">Keyboard shortcuts for navigation, sessions, and composing.</p>
        </div>
        <button type="button" class="btn btn-small" onClick={() => props.api.update((d) => ({ ...d, shortcuts: {} }))}>
          Reset all
        </button>
      </header>
      <input
        type="search"
        class="search-input"
        placeholder="Search shortcuts…"
        aria-label="Search shortcuts"
        value={filter()}
        onInput={(e) => setFilter(e.currentTarget.value)}
      />
      <Show when={conflict()}>
        <p class="form-error" role="alert">
          {conflict()}
        </p>
      </Show>
      <SettingGroup>
        <SettingRow
          id="shortcuts-list"
          title="Keyboard shortcuts"
          description="Click Change and press any key combination (Esc to cancel)."
          below={
            <div class="setting-stack">
              <For each={groups}>
                {(grp) => {
                  const items = () => filtered().filter((a) => a.group === grp);
                  return (
                    <Show when={items().length > 0}>
                      <h3 class="settings-group-title">{grp}</h3>
                      <ul class="perm-saved-list">
                        <For each={items()}>
                          {(act) => {
                            const combo = () => effectiveShortcut(act.id, props.api.settings.shortcuts);
                            const isCustom = () => Boolean(props.api.settings.shortcuts[act.id]);
                            return (
                              <li class="perm-saved-row">
                                <div class="perm-saved-meta">
                                  <strong>{act.label}</strong>
                                </div>
                                <div class="row-wrap">
                                  <span class="shortcut-keys">
                                    <For each={shortcutChips(combo(), isMac)}>{(chip) => <kbd>{chip}</kbd>}</For>
                                  </span>
                                  <button
                                    type="button"
                                    class="btn btn-small"
                                    onClick={() => {
                                      setConflict("");
                                      setRecording(recording() === act.id ? null : act.id);
                                    }}
                                  >
                                    {recording() === act.id ? "Press keys…" : "Change"}
                                  </button>
                                  <Show when={isCustom()}>
                                    <button
                                      type="button"
                                      class="btn btn-small"
                                      onClick={() =>
                                        props.api.update((d) => {
                                          const next = { ...d.shortcuts };
                                          delete next[act.id];
                                          return { ...d, shortcuts: next };
                                        })
                                      }
                                    >
                                      Reset
                                    </button>
                                  </Show>
                                </div>
                              </li>
                            );
                          }}
                        </For>
                      </ul>
                    </Show>
                  );
                }}
              </For>
            </div>
          }
        >
          <span class="muted">{filtered().length} shortcuts</span>
        </SettingRow>
      </SettingGroup>
    </section>
  );
}

function About(props: { api: SettingsApi; engine: Engine; info: AppInfo | undefined }): JSX.Element {
  const newest = RELEASE_NOTES[0]?.version ?? "";
  createEffect(() => {
    if (newest && props.api.settings.seenWhatsNew !== newest) {
      props.api.update((d) => ({ ...d, seenWhatsNew: newest }));
    }
  });
  const unread = () => unreadNotes(RELEASE_NOTES, props.api.settings.seenWhatsNew);
  // eslint-disable-next-line solid/reactivity -- engine lives as long as app
  const loc = useFirstMachineLoc(props.engine);
  // eslint-disable-next-line solid/reactivity -- engine lives as long as app
  const keys = createKeyStore(props.engine);
  const [setupBehind] = createResource(loc, async (l) => {
    if (!l) return false;
    try {
      const doc = await keys.loadConfig(l.machineId);
      if (!doc?.path) return false;
      const cfgDir = splitPath(doc.path).dir;
      const bytes = await props.engine
        .client(l.machineId)
        .file.read({ location: { directory: cfgDir }, path: ".random-setup.json" });
      const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { appVersion?: string };
      return Boolean(parsed.appVersion && newest && parsed.appVersion !== newest);
    } catch {
      return false;
    }
  });
  return (
    <section class="screen" aria-labelledby="settings-about-title">
      <header class="screen-head">
        <div>
          <h1 id="settings-about-title" class="screen-title">
            About
          </h1>
          <p class="settings-lead">Version, what's new and licences.</p>
        </div>
      </header>
      <SettingGroup>
        <SettingRow
          id="about-version"
          title="Version and engine"
          description={props.info ? `random ${props.info.version} on ${props.info.os}` : "random"}
          below={
            <div class="setting-stack">
              <Show when={setupBehind()}>
                <p class="form-error">
                  Setup is behind: run <code>node tools/eg-opencode.mjs install</code>
                </p>
              </Show>
              <Show when={onlineMachines(props.engine).length > 0}>
                <ul class="about-engines">
                  <For each={onlineMachines(props.engine)}>
                    {(c) => (
                      <li>
                        {machineName(props.engine, c.machine.id)}: engine{" "}
                        {c.state().kind === "online" ? (c.state() as { version?: string }).version || "connected" : ""}
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            </div>
          }
        >
          <span class="badge-soft">v{props.info?.version ?? "0.2.0"}</span>
        </SettingRow>
        <SettingRow
          id="about-whats-new"
          title="What's new"
          description="Release notes for this version and recent updates."
          below={
            <div class="setting-stack">
              <For each={RELEASE_NOTES}>
                {(note) => (
                  <article class="release-note">
                    <h2>random {note.version}</h2>
                    <Markdown text={note.text} />
                  </article>
                )}
              </For>
            </div>
          }
        >
          <Show when={unread().length > 0} fallback={<span class="muted">Up to date</span>}>
            <span class="badge-soft">{unread().length} new</span>
          </Show>
        </SettingRow>
      </SettingGroup>
    </section>
  );
}

/** S7 — Environment: secrets & session variables. */
function EnvironmentSection(props: { api: SettingsApi; engine: Engine; nav: Nav }): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- engine lives as long as app
  const loc = useFirstMachineLoc(props.engine);
  const [secName, setSecName] = createSignal("");
  const [secValue, setSecValue] = createSignal("");
  const [secHosts, setSecHosts] = createSignal("");
  const [varKey, setVarKey] = createSignal("");
  const [varVal, setVarVal] = createSignal("");
  const [msg, setMsg] = createSignal("");
  const [err, setErr] = createSignal("");

  interface SecretMeta {
    name: string;
    hosts?: string[];
    updatedAt?: number;
  }

  const [secrets, { refetch: refetchSecrets }] = createResource(loc, async (l) => {
    try {
      const c = props.engine.client(l.machineId) as unknown as {
        experimental?: {
          secret?: { list?: (i: { location: { directory: string } }) => Promise<{ data?: SecretMeta[] }> };
        };
      };
      if (!c.experimental?.secret?.list) return { supported: false, items: [] as SecretMeta[] };
      const res = await c.experimental.secret.list({ location: { directory: l.directory } });
      return { supported: true, items: res?.data ?? [] };
    } catch {
      return { supported: false, items: [] as SecretMeta[] };
    }
  });

  const addSecret = async (e: Event) => {
    e.preventDefault();
    const l = loc();
    const name = secName().trim();
    const value = secValue();
    if (!l || !name || !value) return;
    setErr("");
    setMsg("");
    try {
      const c = props.engine.client(l.machineId) as unknown as {
        experimental?: {
          secret?: {
            set?: (i: {
              location: { directory: string };
              name: string;
              value: string;
              hosts?: string[];
            }) => Promise<unknown>;
          };
        };
      };
      if (!c.experimental?.secret?.set) throw new Error("Secrets are not enabled on this engine.");
      const hosts = secHosts()
        .split(",")
        .map((h) => h.trim())
        .filter(Boolean);
      await c.experimental.secret.set({ location: { directory: l.directory }, name, value, hosts });
      setSecName("");
      setSecValue("");
      setSecHosts("");
      setMsg(`Saved secret ${name}.`);
      void refetchSecrets();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "Could not save secret.");
    }
  };

  const removeSecret = async (name: string) => {
    const l = loc();
    if (!l || (typeof globalThis.confirm === "function" && !globalThis.confirm(`Remove secret ${name}?`))) return;
    setErr("");
    setMsg("");
    try {
      const c = props.engine.client(l.machineId) as unknown as {
        experimental?: {
          secret?: { remove?: (i: { location: { directory: string }; name: string }) => Promise<unknown> };
        };
      };
      await c.experimental?.secret?.remove?.({ location: { directory: l.directory }, name });
      setMsg(`Removed secret ${name}.`);
      void refetchSecrets();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "Could not remove secret.");
    }
  };

  const addVar = (e: Event) => {
    e.preventDefault();
    const k = varKey().trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k)) {
      setErr("Variable names must start with a letter or underscore (letters, digits, _ only).");
      return;
    }
    setErr("");
    setMsg("");
    props.api.update((d) => ({
      ...d,
      environment: { variables: { ...d.environment.variables, [k]: varVal() } },
    }));
    setVarKey("");
    setVarVal("");
    setMsg(`Saved variable ${k}.`);
  };

  const removeVar = (k: string) => {
    if (typeof globalThis.confirm === "function" && !globalThis.confirm(`Remove variable ${k}?`)) return;
    props.api.update((d) => {
      const next = { ...d.environment.variables };
      delete next[k];
      return { ...d, environment: { variables: next } };
    });
    setMsg(`Removed variable ${k}.`);
  };

  const varEntries = createMemo(() => Object.entries(props.api.settings.environment.variables));

  return (
    <section class="screen" aria-labelledby="settings-env-title">
      <header class="screen-head">
        <div>
          <h1 id="settings-env-title" class="screen-title">
            Environment
          </h1>
          <p class="settings-lead">Secrets and variables passed to agent sessions.</p>
        </div>
      </header>
      <Show when={err()}>
        <p class="form-error" role="alert">
          {err()}
        </p>
      </Show>
      <Show when={msg()}>
        <p class="muted" role="status">
          {msg()}
        </p>
      </Show>
      <SettingGroup title="Secrets">
        <SettingRow
          id="env-secrets"
          title="Host-scoped secrets"
          description="Never shown inside sessions; the engine injects them only for the hosts you allow."
          below={
            <div class="setting-stack">
              <Show
                when={secrets()?.supported !== false}
                fallback={
                  <div class="row-wrap">
                    <span class="muted">
                      Secrets require the engine&apos;s <code>env_secrets</code> capability.
                    </span>
                    <button type="button" class="btn btn-small" onClick={() => props.nav.openSettings("permissions")}>
                      Open Permissions
                    </button>
                  </div>
                }
              >
                <Show when={(secrets()?.items.length ?? 0) > 0} fallback={<p class="muted">No secrets saved yet.</p>}>
                  <ul class="perm-saved-list">
                    <For each={secrets()?.items ?? []}>
                      {(s) => (
                        <li class="perm-saved-row">
                          <div class="perm-saved-meta">
                            <code>{s.name}</code>
                            <Show when={s.hosts?.length}>
                              <span class="muted">{s.hosts!.join(", ")}</span>
                            </Show>
                          </div>
                          <button type="button" class="btn btn-small" onClick={() => void removeSecret(s.name)}>
                            Remove
                          </button>
                        </li>
                      )}
                    </For>
                  </ul>
                </Show>
                <form class="row-wrap" onSubmit={(e) => void addSecret(e)}>
                  <input
                    class="search-input"
                    placeholder="Secret name (e.g. GITHUB_TOKEN)"
                    value={secName()}
                    onInput={(e) => setSecName(e.currentTarget.value)}
                  />
                  <input
                    class="search-input"
                    type="password"
                    placeholder="Value (write-only)"
                    value={secValue()}
                    onInput={(e) => setSecValue(e.currentTarget.value)}
                  />
                  <input
                    class="search-input"
                    placeholder="Allowed hosts (comma-separated)"
                    value={secHosts()}
                    onInput={(e) => setSecHosts(e.currentTarget.value)}
                  />
                  <button type="submit" class="btn btn-small" disabled={!secName().trim() || !secValue()}>
                    Add secret
                  </button>
                </form>
              </Show>
            </div>
          }
        >
          <span class="muted">{secrets()?.items.length ?? 0} saved</span>
        </SettingRow>
      </SettingGroup>
      <SettingGroup title="Variables">
        <SettingRow
          id="env-variables"
          title="Environment variables"
          description="Sessions can read these default variables."
          below={
            <div class="setting-stack">
              <Show when={varEntries().length > 0} fallback={<p class="muted">No variables saved yet.</p>}>
                <ul class="perm-saved-list">
                  <For each={varEntries()}>
                    {([k, v]) => (
                      <li class="perm-saved-row">
                        <div class="perm-saved-meta">
                          <code>{k}</code>
                          <span class="muted">{v}</span>
                        </div>
                        <button type="button" class="btn btn-small" onClick={() => removeVar(k)}>
                          Remove
                        </button>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
              <form class="row-wrap" onSubmit={addVar}>
                <input
                  class="search-input"
                  placeholder="KEY"
                  value={varKey()}
                  onInput={(e) => setVarKey(e.currentTarget.value)}
                />
                <input
                  class="search-input"
                  placeholder="Value"
                  value={varVal()}
                  onInput={(e) => setVarVal(e.currentTarget.value)}
                />
                <button type="submit" class="btn btn-small" disabled={!varKey().trim()}>
                  Add variable
                </button>
              </form>
            </div>
          }
        >
          <span class="muted">{varEntries().length} saved</span>
        </SettingRow>
      </SettingGroup>
    </section>
  );
}

/** S8 — Browser & link preferences. */
function BrowserSection(props: { api: SettingsApi; engine: Engine }): JSX.Element {
  const b = () => props.api.settings.browser;
  const setB = (patch: Partial<ReturnType<typeof b>>) =>
    props.api.update((d) => ({ ...d, browser: { ...d.browser, ...patch } }));
  const [pickingDir, setPickingDir] = createSignal(false);
  const [siteInput, setSiteInput] = createSignal("");
  const [siteKind, setSiteKind] = createSignal<"allowed" | "blocked">("allowed");
  const [status, setStatus] = createSignal("");
  const firstMachine = () => onlineMachines(props.engine)[0]?.machine.id ?? "local";
  const [home] = createResource(firstMachine, (id) => props.engine.homeDir(id).catch(() => ""));

  const addSite = (e: Event) => {
    e.preventDefault();
    const host = siteInput().trim().toLowerCase();
    if (!host) return;
    if (siteKind() === "allowed") {
      if (!b().allowedSites.includes(host)) setB({ allowedSites: [...b().allowedSites, host] });
    } else if (!b().blockedSites.includes(host)) {
      setB({ blockedSites: [...b().blockedSites, host] });
    }
    setSiteInput("");
  };

  return (
    <section class="screen" aria-labelledby="settings-browser-title">
      <header class="screen-head">
        <div>
          <h1 id="settings-browser-title" class="screen-title">
            Browser
          </h1>
          <p class="settings-lead">Link handling, downloads, and sites the browser agent may visit.</p>
        </div>
      </header>
      <Show when={status()}>
        <p class="muted" role="status">
          {status()}
        </p>
      </Show>
      <SettingGroup>
        <SettingRow
          id="browser-open-links"
          title="Open links in"
          description="Where links clicked from sessions should open."
        >
          <div class="segmented" role="radiogroup" aria-label="Open links in">
            <button
              type="button"
              role="radio"
              aria-checked={b().openLinks === "random"}
              onClick={() => setB({ openLinks: "random" })}
            >
              RANDOM&apos;s browser
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={b().openLinks === "default"}
              onClick={() => setB({ openLinks: "default" })}
            >
              Default browser
            </button>
          </div>
        </SettingRow>
        <SettingRow
          id="browser-downloads"
          title="Download folder"
          description="Where files saved from the built-in browser go (empty uses system Downloads)."
        >
          <div class="row-wrap">
            <input
              type="text"
              readOnly
              value={b().downloadDir}
              placeholder="System Downloads"
              aria-label="Download folder"
            />
            <button type="button" class="btn btn-small" onClick={() => setPickingDir(true)}>
              Choose…
            </button>
            <Show when={b().downloadDir}>
              <button type="button" class="btn btn-small" onClick={() => setB({ downloadDir: "" })}>
                Clear
              </button>
            </Show>
          </div>
        </SettingRow>
        <SettingRow
          id="browser-history"
          title="Browsing history"
          description="Clear saved preview URLs and site data from the built-in browser."
        >
          <button
            type="button"
            class="btn btn-small"
            onClick={() => {
              if (typeof globalThis.confirm === "function" && !globalThis.confirm("Clear built-in browser history?")) {
                return;
              }
              try {
                for (const key of Object.keys(globalThis.localStorage ?? {})) {
                  if (key.startsWith("random-x.browser.")) globalThis.localStorage.removeItem(key);
                }
              } catch {
                // ignore
              }
              setStatus("Cleared built-in browser history.");
            }}
          >
            Clear browsing history
          </button>
        </SettingRow>
        <SettingRow
          id="browser-sites"
          title="Sites the browser agent may use"
          description="Control which domains automated browser steps can open."
          below={
            <div class="setting-stack">
              <form class="row-wrap" onSubmit={addSite}>
                <select
                  class="select-pill"
                  aria-label="Site list kind"
                  value={siteKind()}
                  onChange={(e) => setSiteKind(e.currentTarget.value as "allowed" | "blocked")}
                >
                  <option value="allowed">Allowed site</option>
                  <option value="blocked">Blocked site</option>
                </select>
                <input
                  class="search-input"
                  placeholder="e.g. localhost or docs.example.com"
                  value={siteInput()}
                  onInput={(e) => setSiteInput(e.currentTarget.value)}
                />
                <button type="submit" class="btn btn-small" disabled={!siteInput().trim()}>
                  Add
                </button>
              </form>
              <Show when={b().allowedSites.length > 0}>
                <ul class="perm-saved-list">
                  <For each={b().allowedSites}>
                    {(site) => (
                      <li class="perm-saved-row">
                        <div class="perm-saved-meta">
                          <span class="badge-soft">Allowed</span>
                          <code>{site}</code>
                        </div>
                        <button
                          type="button"
                          class="btn btn-small"
                          onClick={() => setB({ allowedSites: b().allowedSites.filter((s) => s !== site) })}
                        >
                          Remove
                        </button>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
              <Show when={b().blockedSites.length > 0}>
                <ul class="perm-saved-list">
                  <For each={b().blockedSites}>
                    {(site) => (
                      <li class="perm-saved-row">
                        <div class="perm-saved-meta">
                          <span class="badge-soft">Blocked</span>
                          <code>{site}</code>
                        </div>
                        <button
                          type="button"
                          class="btn btn-small"
                          onClick={() => setB({ blockedSites: b().blockedSites.filter((s) => s !== site) })}
                        >
                          Remove
                        </button>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            </div>
          }
        >
          <select
            class="select-pill"
            aria-label="Sites the browser agent may use"
            value={b().sitePolicy}
            onChange={(e) => setB({ sitePolicy: e.currentTarget.value as "all" | "ask" | "listed" })}
          >
            <option value="all">Allow all</option>
            <option value="ask">Ask for new sites</option>
            <option value="listed">Only listed sites</option>
          </select>
        </SettingRow>
      </SettingGroup>
      <Show when={pickingDir()}>
        <FolderPicker
          engine={props.engine}
          machineId={firstMachine()}
          machineName={machineName(props.engine, firstMachine())}
          start={b().downloadDir || home() || ""}
          onPick={(dir) => {
            setPickingDir(false);
            setB({ downloadDir: dir });
          }}
          onClose={() => setPickingDir(false)}
        />
      </Show>
    </section>
  );
}

/** S9 — Data: export sessions, prune old archived sessions, and clear local app data. */
function DataSection(props: { api: SettingsApi; engine: Engine }): JSX.Element {
  const [scope, setScope] = createSignal<"all" | "archived">("all");
  const [pruneDays, setPruneDays] = createSignal<30 | 90 | 365>(90);
  const [busy, setBusy] = createSignal(false);
  const [status, setStatus] = createSignal("");
  const [err, setErr] = createSignal("");
  const firstId = () => onlineMachines(props.engine)[0]?.machine.id ?? "";

  const [archived] = createResource(firstId, (id) =>
    id && props.engine.listArchived ? props.engine.listArchived(id).catch(() => []) : [],
  );
  const oldArchived = createMemo(() => {
    const cutoff = Date.now() - pruneDays() * 24 * 3600 * 1000;
    return (archived() ?? []).filter((s) => (s.time.archived ?? s.time.updated) < cutoff);
  });

  const exportSessions = async () => {
    const id = firstId();
    if (!id) return;
    setBusy(true);
    setErr("");
    setStatus("");
    try {
      const list =
        scope() === "archived"
          ? await props.engine.listArchived(id)
          : Object.values(props.engine.state.sessions[id] ?? {});
      const bundle = {
        exportedAt: new Date().toISOString(),
        machine: machineName(props.engine, id),
        scope: scope(),
        readme: "Exported from RANDOM X. Contains session metadata and message transcripts.",
        sessions: await Promise.all(
          list.slice(0, 100).map(async (s) => ({
            session: s,
            messages: await props.engine
              .client(id)
              .message.list({ sessionID: s.id, limit: 200, order: "asc" })
              .then((r) => r.data)
              .catch(() => []),
          })),
        ),
      };
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `random-sessions-${scope()}-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      setStatus(`Exported ${bundle.sessions.length} sessions.`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not export sessions.");
    } finally {
      setBusy(false);
    }
  };

  const deleteOldArchived = async () => {
    const id = firstId();
    const list = oldArchived();
    if (!id || list.length === 0) return;
    if (
      typeof globalThis.confirm === "function" &&
      !globalThis.confirm(`Delete ${list.length} archived sessions older than ${pruneDays()} days?`)
    ) {
      return;
    }
    setBusy(true);
    setErr("");
    setStatus("");
    try {
      for (const s of list) await props.engine.deleteSession(id, s.id);
      setStatus(`Deleted ${list.length} archived sessions.`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not delete archived sessions.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section class="screen" aria-labelledby="settings-data-title">
      <header class="screen-head">
        <div>
          <h1 id="settings-data-title" class="screen-title">
            Data
          </h1>
          <p class="settings-lead">
            Export or clean up sessions
            {firstId() ? ` on ${machineName(props.engine, firstId())}` : ""}.
          </p>
        </div>
      </header>
      <Show when={err()}>
        <p class="form-error" role="alert">
          {err()}
        </p>
      </Show>
      <Show when={status()}>
        <p class="muted" role="status">
          {status()}
        </p>
      </Show>
      <SettingGroup>
        <SettingRow
          id="data-export"
          title="Export sessions"
          description="Download session transcripts and a README as JSON."
        >
          <div class="row-wrap">
            <select
              class="select-pill"
              aria-label="Export scope"
              value={scope()}
              onChange={(e) => setScope(e.currentTarget.value as "all" | "archived")}
            >
              <option value="all">Active sessions</option>
              <option value="archived">Archived sessions</option>
            </select>
            <button
              type="button"
              class="btn btn-small"
              disabled={busy() || !firstId()}
              onClick={() => void exportSessions()}
            >
              {busy() ? "Exporting…" : "Export"}
            </button>
          </div>
        </SettingRow>
        <SettingRow
          id="data-prune-archived"
          title="Delete old archived sessions"
          description={`${oldArchived().length} archived sessions older than ${pruneDays()} days.`}
        >
          <div class="row-wrap">
            <select
              class="select-pill"
              aria-label="Archive age"
              value={pruneDays()}
              onChange={(e) => setPruneDays(Number(e.currentTarget.value) as 30 | 90 | 365)}
            >
              <option value={30}>Older than 30 days</option>
              <option value={90}>Older than 90 days</option>
              <option value={365}>Older than 365 days</option>
            </select>
            <button
              type="button"
              class="btn btn-small"
              disabled={busy() || oldArchived().length === 0}
              onClick={() => void deleteOldArchived()}
            >
              Delete ({oldArchived().length})
            </button>
          </div>
        </SettingRow>
        <SettingRow
          id="data-clear-local"
          title="Delete local app data"
          description="Clears settings, trusted folders, and hidden folders on this device (keeps engine sessions)."
        >
          <button
            type="button"
            class="btn btn-small"
            onClick={() => {
              if (
                typeof globalThis.confirm === "function" &&
                !globalThis.confirm("Reset local RANDOM settings, trusted folders, and hidden folders?")
              ) {
                return;
              }
              props.api.update((d) => ({ ...d, trustedFolders: [], sidebar: { ...d.sidebar, hiddenFolders: [] } }));
              try {
                globalThis.localStorage?.removeItem("random-x.settings.v1");
              } catch {
                // ignore
              }
              setStatus("Cleared local app data.");
            }}
          >
            Delete local data
          </button>
        </SettingRow>
      </SettingGroup>
    </section>
  );
}
