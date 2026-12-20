// Full interactive PTY terminal panel powered by xterm.js + FitAddon + WebLinksAddon + SearchAddon. The shells
// belong to the session (engine/terminalSessions.ts): they keep running while this panel is hidden and show their
// output again when it comes back.

import { ClipboardAddon } from "@xterm/addon-clipboard";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { createEffect, createSignal, For, onCleanup, onMount, Show, untrack } from "solid-js";
import { folderName } from "../engine/sessions";
import { openExternalTerminal, resizeTerminal, writeTerminal } from "../engine/terminal";
import {
  closeKeptTerminal,
  keptTerminals,
  openKeptTerminal,
  restartKeptTerminal,
  watchKeptTerminals,
  type KeptTerminal,
} from "../engine/terminalSessions";
import { Glyph } from "./glyphs";

export interface TerminalServerItem {
  id: string;
  name: string;
  command: string;
}

export interface TerminalPanelProps {
  /** The session the shells belong to (terminalScope(machineId, sessionID)). */
  scope: string;
  cwd: string;
  folders: string[];
  onSelectFolder?: (dir: string) => void;
  servers?: TerminalServerItem[];
  onRemoveServer?: (id: string) => void;
}

interface TermTab {
  /** The kept shell's key. */
  key: string;
  title: string;
  cwd: string;
  status: "starting" | "running" | "exited";
  exitCode: number | null;
  error: string;
  term: Terminal;
  fit: FitAddon;
  search: SearchAddon;
  observer: ResizeObserver | null;
}

const FONT_STORAGE_KEY = "random-x.terminal.fontSize";

function loadFontSize(): number {
  try {
    const n = Number(globalThis.localStorage?.getItem(FONT_STORAGE_KEY) ?? "13");
    return Number.isFinite(n) ? Math.max(11, Math.min(20, Math.round(n))) : 13;
  } catch {
    return 13;
  }
}

function readThemePalette() {
  try {
    const cs = getComputedStyle(document.documentElement);
    const val = (name: string, fallback: string) => cs.getPropertyValue(name).trim() || fallback;
    return {
      background: val("--color-surface-sunken", "#121318"),
      foreground: val("--color-text", "#e6e8ef"),
      cursor: val("--color-accent", "#7aa2f7"),
      selectionBackground: val("--color-accent-soft", "rgba(122, 162, 247, 0.28)"),
    };
  } catch {
    return {
      background: "#121318",
      foreground: "#e6e8ef",
      cursor: "#7aa2f7",
      selectionBackground: "rgba(122, 162, 247, 0.28)",
    };
  }
}

/** Why a shell did not start, in the person's words: the desktop shell rejects with plain strings, not Errors. */
export function startFailure(e: unknown): string {
  const why = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  return why ? `Could not start the terminal: ${why}` : "Could not start the terminal.";
}

export function TerminalPanel(props: TerminalPanelProps) {
  const [tabs, setTabs] = createSignal<TermTab[]>([]);
  const [activeKey, setActiveKey] = createSignal<string>("");
  const [fontSize, setFontSize] = createSignal<number>(loadFontSize());
  const [searchOpen, setSearchOpen] = createSignal(false);
  const [searchQuery, setSearchQuery] = createSignal("");
  const [serversOpen, setServersOpen] = createSignal(false);
  const [extError, setExtError] = createSignal("");
  const [startError, setStartError] = createSignal("");

  // eslint-disable-next-line solid/reactivity -- a panel belongs to one session for its whole life
  const scope = props.scope;
  let hostEl: HTMLDivElement | undefined;
  let searchInputEl: HTMLInputElement | undefined;
  let alive = true;

  const activeTab = () => tabs().find((t) => t.key === activeKey()) ?? tabs()[0];
  const keptOf = (key: string) => keptTerminals(scope).find((k) => k.key === key);

  const updateTab = (key: string, patch: Partial<TermTab>) => {
    setTabs((prev) => prev.map((t) => (t.key === key ? { ...t, ...patch } : t)));
  };

  /** Drop the view only; the shell keeps running in the session. */
  const detachView = (tab: TermTab) => {
    tab.observer?.disconnect();
    const kept = keptOf(tab.key);
    if (kept) kept.sink = null;
    try {
      tab.term.dispose();
    } catch {
      // ignore
    }
  };

  const syncSize = (tab: TermTab) => {
    try {
      tab.fit.fit();
      const kept = keptOf(tab.key);
      if (kept && kept.status === "running") {
        void resizeTerminal(kept.ptyId, tab.term.cols, tab.term.rows).catch(() => undefined);
      }
    } catch {
      // ignore
    }
  };

  /** Show a kept shell: replay what it printed so far, then follow it live. */
  const bindKept = (tab: TermTab, kept: KeptTerminal) => {
    tab.term.reset();
    if (kept.output) tab.term.write(kept.output);
    kept.sink = {
      onData: (chunk) => tab.term.write(chunk),
      onExit: (code) => {
        updateTab(tab.key, { status: "exited", exitCode: code });
        tab.term.writeln(`\r\n\x1b[90m[process exited with code ${code}]\x1b[0m`);
      },
    };
    updateTab(tab.key, {
      title: kept.title,
      cwd: kept.cwd,
      status: kept.status,
      exitCode: kept.exitCode,
      error: "",
    });
    if (kept.status === "exited") {
      tab.term.writeln(`\r\n\x1b[90m[process exited with code ${kept.exitCode ?? 0}]\x1b[0m`);
    }
  };

  const mountTabPane = (tab: TermTab, pane: HTMLDivElement) => {
    tab.term.open(pane);
    try {
      tab.fit.fit();
    } catch {
      // ignore
    }
    tab.term.onData((data) => {
      const kept = keptOf(tab.key);
      if (kept && kept.status === "running") {
        void writeTerminal(kept.ptyId, data).catch(() => undefined);
      }
    });
    tab.term.attachCustomKeyEventHandler((ev) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "k" && ev.type === "keydown") {
        tab.term.clear();
        return false;
      }
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "f" && ev.type === "keydown") {
        setSearchOpen(true);
        setTimeout(() => searchInputEl?.focus(), 0);
        return false;
      }
      return true;
    });

    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const ro = new ResizeObserver(() => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (untrack(() => activeKey()) !== tab.key) return;
        syncSize(tab);
      }, 50);
    });
    ro.observe(pane);
    tab.observer = ro;
  };

  const makeView = (kept: KeptTerminal): TermTab => {
    const term = new Terminal({
      allowProposedApi: true,
      cursorBlink: true,
      fontSize: fontSize(),
      fontFamily: "var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)",
      scrollback: 5000,
      theme: readThemePalette(),
    });
    const fit = new FitAddon();
    const search = new SearchAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    term.loadAddon(search);
    term.loadAddon(new ClipboardAddon());
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = "11";
    return {
      key: kept.key,
      title: kept.title,
      cwd: kept.cwd,
      status: kept.status,
      exitCode: kept.exitCode,
      error: "",
      term,
      fit,
      search,
      observer: null,
    };
  };

  /** Match the views to the session's shells: add views for new ones, drop views of closed ones. */
  const reconcile = () => {
    if (!alive) return;
    const kept = keptTerminals(scope);
    const have = untrack(tabs);
    const gone = have.filter((t) => !kept.some((k) => k.key === t.key));
    for (const t of gone) detachView(t);
    const added = kept.filter((k) => !have.some((t) => t.key === k.key)).map(makeView);
    const next = kept.map((k) => have.find((t) => t.key === k.key) ?? added.find((t) => t.key === k.key)!);
    setTabs(next);
    for (const view of added) {
      // Wait a tick for Solid's <For> to create the pane div, then mount and replay.
      queueMicrotask(() => {
        const pane = hostEl?.querySelector<HTMLDivElement>(`[data-term-key="${view.key}"]`);
        const k = keptOf(view.key);
        if (!pane || !k) return;
        mountTabPane(view, pane);
        bindKept(view, k);
        syncSize(view);
      });
    }
    const cur = untrack(activeKey);
    if (added.length > 0) setActiveKey(added[added.length - 1].key);
    else if (!next.some((t) => t.key === cur)) setActiveKey(next[next.length - 1]?.key ?? "");
  };

  const sizeGuess = () => {
    const t = activeTab();
    return { cols: Math.max(20, t?.term.cols || 100), rows: Math.max(5, t?.term.rows || 30) };
  };

  const createTab = async (command?: string) => {
    setStartError("");
    try {
      await openKeptTerminal(scope, {
        cwd: props.cwd || props.folders[0] || "",
        ...sizeGuess(),
        ...(command ? { command } : {}),
      });
    } catch (e) {
      setStartError(startFailure(e));
    }
  };

  const closeTab = (key: string) => {
    void closeKeptTerminal(scope, key);
  };

  const restartTab = async (tab: TermTab) => {
    updateTab(tab.key, { status: "starting", exitCode: null, error: "" });
    try {
      const kept = await restartKeptTerminal(scope, tab.key, {
        cwd: tab.cwd || props.cwd || props.folders[0] || "",
        cols: Math.max(20, tab.term.cols || 80),
        rows: Math.max(5, tab.term.rows || 24),
      });
      bindKept(tab, kept);
      syncSize(tab);
    } catch (e) {
      const msg = startFailure(e);
      updateTab(tab.key, { status: "exited", exitCode: 1, error: msg });
      tab.term.writeln(`\x1b[31m${msg}\x1b[0m`);
    }
  };

  const adjustFontSize = (delta: number) => {
    const next = Math.max(11, Math.min(20, fontSize() + delta));
    setFontSize(next);
    try {
      globalThis.localStorage?.setItem(FONT_STORAGE_KEY, String(next));
    } catch {
      // ignore
    }
    for (const tab of tabs()) {
      tab.term.options.fontSize = next;
      syncSize(tab);
    }
  };

  createEffect(() => {
    const key = activeKey();
    const tab = tabs().find((t) => t.key === key);
    if (!tab) return;
    queueMicrotask(() => {
      syncSize(tab);
      try {
        tab.term.focus();
      } catch {
        // ignore
      }
    });
  });

  onMount(() => {
    const off = watchKeptTerminals(scope, reconcile);
    onCleanup(off);
    reconcile();
    if (keptTerminals(scope).length === 0) void createTab();
  });

  onCleanup(() => {
    alive = false;
    for (const tab of tabs()) detachView(tab);
  });

  const handleOpenExternal = async () => {
    setExtError("");
    const dir = activeTab()?.cwd || props.cwd || props.folders[0] || "";
    try {
      await openExternalTerminal(dir);
    } catch (e) {
      setExtError(e instanceof Error ? e.message : "Could not open system Terminal.");
    }
  };

  return (
    <div class="term-shell">
      <div class="term-header">
        <div class="term-tabs" role="tablist" aria-label="Terminal tabs">
          <For each={tabs()}>
            {(tab, i) => (
              <div class={`term-tab ${activeKey() === tab.key ? "active" : ""}`}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeKey() === tab.key}
                  class="term-tab-btn"
                  onClick={() => setActiveKey(tab.key)}
                >
                  <span class={`term-dot term-dot-${tab.status}`} />
                  <span>
                    {tab.title} {tabs().length > 1 ? `#${i() + 1}` : ""}
                  </span>
                  <Show when={tab.status === "exited" && tab.exitCode !== null}>
                    <span class="term-exit">({tab.exitCode})</span>
                  </Show>
                </button>
                <Show when={tabs().length > 1}>
                  <button
                    type="button"
                    class="term-tab-close"
                    title="Close terminal tab"
                    onClick={() => closeTab(tab.key)}
                  >
                    <Glyph name="close" size={11} />
                  </button>
                </Show>
              </div>
            )}
          </For>
          <button type="button" class="btn btn-small" title="New terminal tab" onClick={() => void createTab()}>
            <Glyph name="plus" size={12} />
          </button>
        </div>

        <div class="term-toolbar">
          <Show when={props.folders.length > 1 && props.onSelectFolder}>
            <select
              class="term-folder-select"
              aria-label="Working folder"
              value={props.cwd}
              onChange={(e) => props.onSelectFolder?.(e.currentTarget.value)}
            >
              <For each={props.folders}>{(d) => <option value={d}>{folderName(d)}</option>}</For>
            </select>
          </Show>
          <Show when={(props.servers ?? []).length > 0}>
            <button
              type="button"
              class={`btn btn-small ${serversOpen() ? "active" : ""}`}
              title="Project servers"
              onClick={() => setServersOpen((v) => !v)}
            >
              Servers ({props.servers?.length ?? 0})
            </button>
          </Show>
          <button
            type="button"
            class={`btn btn-small ${searchOpen() ? "active" : ""}`}
            title="Find in terminal (Cmd+F)"
            onClick={() => {
              setSearchOpen((v) => !v);
              if (!searchOpen()) setTimeout(() => searchInputEl?.focus(), 0);
            }}
          >
            <Glyph name="search" size={12} />
          </button>
          <button type="button" class="btn btn-small" title="Decrease font size" onClick={() => adjustFontSize(-1)}>
            A−
          </button>
          <button type="button" class="btn btn-small" title="Increase font size" onClick={() => adjustFontSize(1)}>
            A+
          </button>
          <button
            type="button"
            class="btn btn-small"
            title="Clear terminal (Cmd+K)"
            onClick={() => activeTab()?.term.clear()}
          >
            Clear
          </button>
          <button
            type="button"
            class="btn btn-small"
            title="Restart shell"
            onClick={() => {
              const t = activeTab();
              if (t) void restartTab(t);
              else void createTab();
            }}
          >
            Restart
          </button>
          <button
            type="button"
            class="btn btn-small"
            title="Open in system Terminal"
            onClick={() => void handleOpenExternal()}
          >
            System Terminal
          </button>
        </div>
      </div>

      <Show when={serversOpen() && (props.servers ?? []).length > 0}>
        <div class="term-servers-strip">
          <For each={props.servers ?? []}>
            {(srv) => (
              <div class="term-server-chip">
                <button
                  type="button"
                  class="btn btn-small"
                  title={`Run ${srv.command} in new tab`}
                  onClick={() => void createTab(srv.command)}
                >
                  <Glyph name="play" size={11} />
                  <span>{srv.name}</span>
                </button>
                <Show when={props.onRemoveServer}>
                  <button
                    type="button"
                    class="term-tab-close"
                    title="Remove server"
                    onClick={() => props.onRemoveServer?.(srv.id)}
                  >
                    <Glyph name="trash" size={11} />
                  </button>
                </Show>
              </div>
            )}
          </For>
        </div>
      </Show>

      <Show when={searchOpen()}>
        <div class="term-search-bar">
          <input
            ref={searchInputEl}
            class="search-input"
            placeholder="Find in terminal…"
            value={searchQuery()}
            onInput={(e) => {
              const q = e.currentTarget.value;
              setSearchQuery(q);
              if (q) activeTab()?.search.findNext(q);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                const q = searchQuery();
                if (q) {
                  if (e.shiftKey) activeTab()?.search.findPrevious(q);
                  else activeTab()?.search.findNext(q);
                }
              } else if (e.key === "Escape") {
                setSearchOpen(false);
                activeTab()?.term.focus();
              }
            }}
          />
          <button
            type="button"
            class="btn btn-small"
            onClick={() => {
              const q = searchQuery();
              if (q) activeTab()?.search.findPrevious(q);
            }}
          >
            Prev
          </button>
          <button
            type="button"
            class="btn btn-small"
            onClick={() => {
              const q = searchQuery();
              if (q) activeTab()?.search.findNext(q);
            }}
          >
            Next
          </button>
          <button
            type="button"
            class="btn btn-small"
            onClick={() => {
              setSearchOpen(false);
              activeTab()?.term.focus();
            }}
          >
            Close
          </button>
        </div>
      </Show>

      <Show when={extError()}>
        <p class="term-error">{extError()}</p>
      </Show>
      <Show when={startError()}>
        <p class="term-error" role="alert">
          {startError()}
        </p>
      </Show>

      <div class="term-viewport" ref={hostEl} onClick={() => activeTab()?.term.focus()}>
        {/* Keyed by the shell's key (a string): tab objects are replaced on every status change, and a pane
            re-created for them would lose its xterm. */}
        <For each={tabs().map((t) => t.key)}>
          {(key) => (
            <div class="term-pane" data-term-key={key} style={{ display: activeKey() === key ? "block" : "none" }} />
          )}
        </For>
      </div>
    </div>
  );
}
