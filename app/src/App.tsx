import {
  batch,
  createMemo,
  createEffect,
  createResource,
  createSignal,
  For,
  on,
  onCleanup,
  Show,
  type JSX,
} from "solid-js";
import { invoke } from "./platform/ipc";
import { desktop } from "./engine/platform";
import { ScreenBoundary } from "./ui/ScreenBoundary";
import { allSessionRows } from "./engine/selectors";
import { createBackgroundTasks } from "./engine/backgroundTasks";
import { createScheduleRunner, createScheduleTicker } from "./engine/schedules";
import {
  autoArchiveCandidates,
  isScratch,
  sessionDirectory,
  type ProjectRef,
  type SessionFilter,
} from "./engine/sessions";
import { createEngine } from "./engine/store";
import { withTrusted } from "./engine/trust";
import { createSessionOverrides } from "./engine/streamPipeline";
import type { Nav, OpenSession, PluginsTab, Screen, SettingsSection } from "./nav";
import { getAppInfo } from "./platform/appInfo";
import { Home } from "./screens/Home";
import { Inbox } from "./screens/Inbox";
import { Projects } from "./screens/Projects";
import { Agents } from "./screens/Agents";
import { Artifacts } from "./screens/Artifacts";
import { Plugins } from "./screens/Plugins";
import { Schedules } from "./screens/Schedules";
import { Session, SessionSplitPane, SessionStackPane } from "./screens/Session";
import { Sessions } from "./screens/Sessions";
import { Settings } from "./screens/Settings";
import { RELEASE_NOTES } from "./platform/releaseNotes";
import { activeThemeId, chatBackground, createSettings } from "./settings/settings";
import { backdropState } from "./theme/backgrounds";
import { findAccent, findTheme, themeVars } from "./theme/themes";
import { ChatBackdrop } from "./ui/ChatBackdrop";
import { BrandMark } from "./ui/Brand";
import { CommandPalette } from "./ui/CommandPalette";
import { SpatialAnnotationLayer, type SpatialHighlight } from "./ui/SpatialAnnotationLayer";
import { Glyph } from "./ui/glyphs";
import { createSessionActions } from "./ui/SessionActions";
import { createNotifier } from "./ui/notifier";
import { effectiveShortcut, matchesShortcut } from "./ui/shortcuts";
import { Sidebar } from "./ui/Sidebar";
import { CrashNotice } from "./ui/CrashNotice";
import { watchFreezes } from "./ui/perfLog";

export default function App(): JSX.Element {
  const api = createSettings();
  const engine = createEngine({
    hiddenFolders: () => ({
      temp: api.settings.sidebar.hideTempFolders,
      folders: api.settings.sidebar.hiddenFolders,
    }),
    engineMode: () => api.settings.desktop.engineMode,
  });
  const overrides = createSessionOverrides();
  // Scheduled sessions (G7): one background queue and one clock for the whole app.
  const backgroundTasks = createBackgroundTasks(engine, {
    maxConcurrent: api.settings.backgroundTasks.maxConcurrent || 2,
  });
  backgroundTasks.start();
  const scheduleRunner = createScheduleRunner(backgroundTasks);
  const scheduleTicker = createScheduleTicker({
    read: () => api.settings.schedules,
    write: (next) => api.update((d) => ({ ...d, schedules: next })),
    run: (s) => scheduleRunner.run(s),
  });
  onCleanup(() => {
    scheduleTicker.dispose();
    backgroundTasks.dispose();
  });
  onCleanup(() => {
    api.dispose();
    engine.dispose();
  });
  const [screen, setScreen] = createSignal<Screen>("home");
  const [open, setOpen] = createSignal<OpenSession | null>(null);
  const [project, setProject] = createSignal<ProjectRef | null>(null);
  const [filter, setFilter] = createSignal<SessionFilter>("all");
  const [drawer, setDrawer] = createSignal(false);
  const initialSidebarWidth = (() => {
    try {
      const n = Number(globalThis.localStorage?.getItem("random-x.sidebarWidth"));
      return Number.isFinite(n) && n >= 220 && n <= 480 ? n : 264;
    } catch {
      return 264;
    }
  })();
  const [sidebarWidth, setSidebarWidth] = createSignal<number>(initialSidebarWidth);
  /** Unsent composer drafts, one per open session, keyed "machineId:sessionID". Survives switching chats. */
  const [drafts, setDrafts] = createSignal<Record<string, string>>({});
  /** Split view: two sessions side by side. */
  const [splitLeft, setSplitLeft] = createSignal<OpenSession | null>(null);
  const [splitRight, setSplitRight] = createSignal<OpenSession | null>(null);
  /** Stacked view: primary chat on the left, up to 5 stacked sessions on the right. */
  const [stackPrimary, setStackPrimary] = createSignal<OpenSession | null>(null);
  const [stackSecondary, setStackSecondary] = createSignal<OpenSession[]>([]);
  const maxStack = () => api.settings.sessions.maxStack;
  const trimStack = (list: OpenSession[]) => (maxStack() > 0 ? list.slice(0, maxStack()) : list);
  const sameSession = (a: OpenSession | null, b: OpenSession | null) =>
    !!a && !!b && a.machineId === b.machineId && a.sessionID === b.sessionID;
  const hasAnySession = createMemo(
    () => !!(open() || splitLeft() || splitRight() || stackPrimary() || stackSecondary().length > 0),
  );
  const showSession = createMemo(() => screen() === "session" && hasAnySession());
  const [section, setSection] = createSignal<SettingsSection>("general");
  const [pluginsTab, setPluginsTab] = createSignal<PluginsTab>("connectors");
  const [startAgent, setStartAgent] = createSignal<string | null>(null);
  const toggleSkillAutoConnect = (skillId: string) =>
    api.update((d) => {
      const disabled = new Set(d.skills.disabledIds);
      if (disabled.has(skillId)) disabled.delete(skillId);
      else disabled.add(skillId);
      return { ...d, skills: { ...d.skills, disabledIds: [...disabled] } };
    });
  const [paletteOpen, setPaletteOpen] = createSignal(false);
  const [annotations, setAnnotations] = createSignal<SpatialHighlight[]>([]);
  // Navigation history for Go back / Go forward (screen + open session).
  type NavSnap = { screen: Screen; open: OpenSession | null };
  const past: NavSnap[] = [];
  const future: NavSnap[] = [];
  let restoring = false;
  let lastSnap: NavSnap | null = null;
  createEffect(() => {
    const snap: NavSnap = { screen: screen(), open: open() };
    if (restoring) {
      restoring = false;
    } else if (lastSnap && (lastSnap.screen !== snap.screen || !sameSession(lastSnap.open, snap.open))) {
      past.push(lastSnap);
      if (past.length > 50) past.shift();
      future.length = 0;
    }
    lastSnap = snap;
  });
  const restore = (snap: NavSnap | undefined, pushTo: NavSnap[]) => {
    if (!snap) return;
    if (lastSnap) pushTo.push(lastSnap);
    restoring = true;
    batch(() => {
      setOpen(snap.open);
      setScreen(snap.screen);
    });
  };
  /** Sessions in sidebar order (newest activity first), for previous / next. */
  const orderedSessions = () =>
    allSessionRows(engine)
      .filter((r) => !(r.session as { time: { archived?: number } }).time.archived)
      .sort((a, b) => (b.session.time.updated ?? 0) - (a.session.time.updated ?? 0))
      .map((r) => ({ machineId: r.machineId, sessionID: r.session.id }));
  const stepSession = (delta: number) => {
    const list = orderedSessions();
    if (list.length === 0) return;
    const cur = open();
    const idx = cur ? list.findIndex((s) => sameSession(s, cur)) : -1;
    const next = list[Math.min(list.length - 1, Math.max(0, idx < 0 ? 0 : idx + delta))];
    if (next) nav.openSession(next);
  };
  /** Session-level shortcuts go to whichever screen handles them (composer, workspace tabs, sidebar). */
  const dispatchShortcut = (id: string) => document.dispatchEvent(new CustomEvent("random:shortcut", { detail: id }));
  const onGlobalKey = (e: KeyboardEvent) => {
    const sc = api.settings.shortcuts;
    const hit = (id: string) => matchesShortcut(e, effectiveShortcut(id, sc));
    if (hit("palette")) {
      e.preventDefault();
      setPaletteOpen((v) => !v);
    } else if (hit("settings")) {
      e.preventDefault();
      nav.openSettings(section());
    } else if (hit("newSession")) {
      e.preventDefault();
      nav.newSession();
    } else if (hit("goBack")) {
      e.preventDefault();
      restore(past.pop(), future);
    } else if (hit("goForward")) {
      e.preventDefault();
      restore(future.pop(), past);
    } else if (hit("prevSession")) {
      e.preventDefault();
      stepSession(-1);
    } else if (hit("nextSession")) {
      e.preventDefault();
      stepSession(1);
    } else if (hit("searchSettings") && screen() === "settings") {
      e.preventDefault();
      dispatchShortcut("searchSettings");
    } else if (hit("moveSessionUp") || hit("moveSessionDown")) {
      e.preventDefault();
      dispatchShortcut(hit("moveSessionUp") ? "moveSessionUp" : "moveSessionDown");
    } else if (hit("closeTab") || hit("focusInput")) {
      e.preventDefault();
      dispatchShortcut(hit("closeTab") ? "closeTab" : "focusInput");
    } else if (
      hit("stop") &&
      !e.defaultPrevented &&
      !paletteOpen() &&
      !document.querySelector("dialog[open], [role=dialog]")
    ) {
      dispatchShortcut("stop");
    }
  };
  document.addEventListener("keydown", onGlobalKey);
  onCleanup(() => document.removeEventListener("keydown", onGlobalKey));

  // Apply theme, accent, typography and contrast CSS tokens to root (D13, S5).
  createEffect(() => {
    const ap = api.settings.appearance;
    const root = document.documentElement;
    root.dataset.font = ap.font;
    root.dataset.contrast = ap.contrast;
    root.style.fontSize = `${ap.fontSize}px`;
  });

  // Keep computer awake on desktop while any session is actively working (D19).
  createEffect(() => {
    if (!desktop()) return;
    const want =
      api.settings.desktop.keepAwake &&
      allSessionRows(engine).some((r) => r.state === "working" || r.state === "retrying");
    void invoke("power_set_keep_awake", { enabled: want }).catch(() => undefined);
  });
  onCleanup(() => {
    if (desktop()) void invoke("power_set_keep_awake", { enabled: false }).catch(() => undefined);
  });
  const addAnnotation = (item: SpatialHighlight) =>
    setAnnotations((prev) => [...prev.filter((x) => x.id !== item.id), item]);
  const [info] = createResource(getAppInfo);

  const nav: Nav = {
    go: setScreen,
    openSettings: (s) => {
      // Connectors, plugins and skills share one Plugins page (in Settings and from the sidebar), one tab each.
      if (s === "connectors" || s === "plugins" || s === "skills") {
        setPluginsTab(s);
        setSection("plugins");
        setScreen("settings");
        return;
      }
      setSection(s);
      setScreen("settings");
    },
    openPlugins: (t) => {
      setPluginsTab(t);
      setScreen("plugins");
    },
    openSession: (t) => {
      batch(() => {
        // Opening a session normally leaves split and stacked view.
        setOpen(t);
        setSplitLeft(null);
        setSplitRight(null);
        setStackPrimary(null);
        setStackSecondary([]);
        setScreen("session");
      });
      const s = engine.state.sessions[t.machineId]?.[t.sessionID];
      const dir = s ? sessionDirectory(s) : undefined;
      if (dir && !isScratch(dir)) setProject({ machineId: t.machineId, directory: dir });
    },
    newSession: (p, agent) => {
      if (p) setProject(p);
      setStartAgent(agent ?? null);
      setScreen("home");
    },
    startAgent,
    project,
    setProject,
    filter,
    setFilter,
    draft: (key: string) => drafts()[key] ?? "",
    setDraft: (key: string, value: string) => {
      setDrafts({ ...drafts(), [key]: value });
    },
    split: () => {
      const l = splitLeft();
      const r = splitRight();
      if (!l && !r) return null;
      return { left: l ?? null, right: r ?? null };
    },
    openSplit: (t) => {
      batch(() => {
        // Leaving stacked view if active; promote its primary as the left pane when different from t.
        const prevPrimary = stackPrimary();
        setStackPrimary(null);
        setStackSecondary([]);
        const current = open() ?? prevPrimary;
        if (current && !sameSession(current, t)) {
          setSplitLeft(current);
          setSplitRight(t);
          setOpen(null);
        } else if (splitLeft() && !sameSession(splitLeft(), t)) {
          setSplitRight(t);
          setOpen(null);
        } else if (!splitLeft()) {
          setSplitLeft(t);
          setOpen(null);
        }
        setScreen("session");
      });
    },
    closeSplit: (side) => {
      batch(() => {
        // Close this pane; the other pane becomes the single session.
        const other = side === "left" ? splitRight() : splitLeft();
        setOpen(other);
        setSplitLeft(null);
        setSplitRight(null);
        if (!other && screen() === "session") setScreen("home");
      });
    },
    /** Stacked view state: primary on the left, up to 5 stacked sessions on the right. */
    stack: () => {
      const p = stackPrimary();
      const s = stackSecondary();
      if (!p && s.length === 0) return null;
      return { primary: p ?? null, secondary: s };
    },
    /** Open a session as the primary chat in stacked view. */
    openStack: (t) => {
      batch(() => {
        const prevSingle = open();
        const prevLeft = splitLeft();
        const prevRight = splitRight();
        const prevPrimary = stackPrimary();
        // Remove t from secondary if it is already there, and carry over any previously open sessions.
        const next = stackSecondary().filter((x) => !sameSession(x, t));
        const pushSecondary = (item: OpenSession | null) => {
          if (!item || sameSession(item, t)) return;
          if (next.some((x) => sameSession(x, item))) return;
          if (maxStack() <= 0 || next.length < maxStack()) next.push(item);
        };
        pushSecondary(prevPrimary);
        pushSecondary(prevSingle);
        pushSecondary(prevLeft);
        pushSecondary(prevRight);
        setStackPrimary(t);
        setStackSecondary(trimStack(next));
        setSplitLeft(null);
        setSplitRight(null);
        setOpen(null);
        setScreen("session");
      });
    },
    /** Add a session to the stacked secondary (max 5). */
    addToStack: (t) => {
      batch(() => {
        const prevSingle = open();
        const prevLeft = splitLeft();
        const prevRight = splitRight();
        let primary = stackPrimary();
        const next = [...stackSecondary()];
        const pushSecondary = (item: OpenSession | null) => {
          if (!item || sameSession(item, primary)) return;
          if (next.some((x) => sameSession(x, item))) return;
          if (maxStack() <= 0 || next.length < maxStack()) next.push(item);
        };
        if (!primary) {
          if (prevSingle && !sameSession(prevSingle, t)) {
            primary = prevSingle;
            pushSecondary(t);
          } else if (prevLeft) {
            primary = prevLeft;
            pushSecondary(prevRight);
            pushSecondary(t);
          } else {
            primary = t;
          }
          setStackPrimary(primary);
          setStackSecondary(next);
          setSplitLeft(null);
          setSplitRight(null);
          setOpen(null);
        } else {
          pushSecondary(t);
          setStackSecondary(next);
        }
        setScreen("session");
      });
    },
    /** Remove a session from the stack. If it's the primary, promote the first secondary. */
    removeFromStack: (t) => {
      batch(() => {
        const p = stackPrimary();
        const s = stackSecondary();
        if (sameSession(p, t)) {
          if (s.length > 0) {
            const nextPrimary = s[0];
            const rest = s.slice(1);
            if (rest.length === 0) {
              setOpen(nextPrimary);
              setStackPrimary(null);
              setStackSecondary([]);
            } else {
              setStackPrimary(nextPrimary);
              setStackSecondary(rest);
            }
          } else {
            setStackPrimary(null);
            setStackSecondary([]);
            if (!open() && !splitLeft() && !splitRight()) setScreen("home");
          }
        } else {
          const rest = s.filter((x) => !sameSession(x, t));
          if (rest.length === 0 && p) {
            // Last secondary card removed: return cleanly to single session view.
            setOpen(p);
            setStackPrimary(null);
            setStackSecondary([]);
          } else {
            setStackSecondary(rest);
          }
        }
      });
    },
    /** Swap the primary with a stacked secondary session. */
    swapStack: (t) => {
      batch(() => {
        const p = stackPrimary();
        const s = stackSecondary();
        const idx = s.findIndex((x) => sameSession(x, t));
        if (idx < 0 || !p) return;
        const next = [...s];
        next[idx] = p;
        setStackPrimary(t);
        setStackSecondary(next);
      });
    },
    /** Close the stacked view, keeping the primary session open in single view. */
    closeStack: () => {
      batch(() => {
        const p = stackPrimary();
        if (p) setOpen(p);
        setStackPrimary(null);
        setStackSecondary([]);
        if (!p && !open() && !splitLeft() && !splitRight() && screen() === "session") setScreen("home");
      });
    },
  };

  /** A session left the list (archived or deleted): if it is open, update active view or go Home. */
  const closeIfOpen = (machineId: string, sessionID: string) => {
    const target = { machineId, sessionID };
    if (sameSession(open(), target)) setOpen(null);
    if (sameSession(splitLeft(), target)) {
      const r = splitRight();
      setSplitLeft(null);
      setSplitRight(null);
      if (r) setOpen(r);
    } else if (sameSession(splitRight(), target)) {
      const l = splitLeft();
      setSplitLeft(null);
      setSplitRight(null);
      if (l) setOpen(l);
    }
    if (sameSession(stackPrimary(), target) || stackSecondary().some((x) => sameSession(x, target))) {
      nav.removeFromStack(target);
    }
    if (!hasAnySession() && screen() === "session") setScreen("home");
  };
  const actions = createSessionActions(engine, {
    onRemoved: closeIfOpen,
    sections: () => api.settings.sidebar.sections,
    openSplit: (t) => nav.openSplit(t),
    closeSplit: (side: "left" | "right") => nav.closeSplit(side),
    openStack: (t) => nav.openStack(t),
    addToStack: (t) => nav.addToStack(t),
  });

  // A fresh install has read every note so far: the dot on your name is for releases after this one.
  if (!api.settings.seenWhatsNew && RELEASE_NOTES[0])
    api.update((d) => ({ ...d, seenWhatsNew: RELEASE_NOTES[0].version }));

  // Light/dark from the system, live (Settings → Appearance → Follow the system).
  const darkQuery = globalThis.matchMedia?.("(prefers-color-scheme: dark)");
  const [systemDark, setSystemDark] = createSignal(darkQuery?.matches ?? true);
  if (darkQuery) {
    const onScheme = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    darkQuery.addEventListener("change", onScheme);
    onCleanup(() => darkQuery.removeEventListener("change", onScheme));
  }
  const theme = () => findTheme(activeThemeId(api.settings, systemDark()));
  const accent = () => findAccent(theme(), api.settings.accentByTheme[theme().id]);
  const background = () => chatBackground(api.settings, theme());

  // Motion: less of it when the person asks (Settings → Appearance) or the system does; the background also pauses
  // while the window is hidden.
  const motionQuery = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
  const [systemReduce, setSystemReduce] = createSignal(motionQuery?.matches ?? false);
  if (motionQuery) {
    const onMotion = (e: MediaQueryListEvent) => setSystemReduce(e.matches);
    motionQuery.addEventListener("change", onMotion);
    onCleanup(() => motionQuery.removeEventListener("change", onMotion));
  }
  // Freezes and slow engine calls go to ~/.random/logs/app.log as "[perf]" lines (see ui/perfLog.ts).
  // eslint-disable-next-line solid/reactivity -- read when a freeze is noted, not tracked
  onCleanup(watchFreezes(() => screen()));
  const [pageHidden, setPageHidden] = createSignal(typeof document !== "undefined" && document.hidden);
  const onVisibility = () => setPageHidden(document.hidden);
  document.addEventListener("visibilitychange", onVisibility);
  onCleanup(() => document.removeEventListener("visibilitychange", onVisibility));
  const reducedMotion = () => api.settings.appearance.reduceMotion || systemReduce();
  const backdrop = () =>
    backdropState({ moving: api.settings.appearance.movingBackground, reduced: reducedMotion(), hidden: pageHidden() });

  // The whole window follows the chosen theme: set its roles on <html> so every screen and the scrollbars match.
  createEffect(() => {
    const root = document.documentElement;
    const vars = themeVars(theme(), accent());
    for (const [k, v] of Object.entries(vars)) root.style.setProperty(k, v);
    root.dataset.theme = theme().scheme;
    root.dataset.look = theme().id;
  });
  createEffect(() => {
    const root = document.documentElement;
    root.dataset.motion = reducedMotion() ? "reduced" : "full";
    // Moving layers under glass would be blurred again every frame: glass turns into a solid tint while they move.
    root.dataset.backdrop = backdrop();
  });

  // Non-session screens open at their top; session screens manage their own internal timeline scroll.
  let mainEl: HTMLElement | undefined;
  createEffect(
    on(
      [screen, open, section, splitLeft, splitRight, stackPrimary],
      () => {
        if (screen() !== "session") mainEl?.scrollTo({ top: 0 });
      },
      { defer: true },
    ),
  );

  // A removed machine takes its open session and project choice with it.
  createEffect(() => {
    const ids = new Set(engine.machines().map((m) => m.id));
    const t = open();
    if (t && !ids.has(t.machineId)) setOpen(null);
    const l = splitLeft();
    if (l && !ids.has(l.machineId)) {
      const r = splitRight();
      setSplitLeft(null);
      setSplitRight(null);
      if (r && ids.has(r.machineId)) setOpen(r);
    }
    const r = splitRight();
    if (r && !ids.has(r.machineId)) {
      const curL = splitLeft();
      setSplitRight(null);
      setSplitLeft(null);
      if (curL && ids.has(curL.machineId)) setOpen(curL);
    }
    const sp = stackPrimary();
    const ss = stackSecondary().filter((x) => ids.has(x.machineId));
    if (ss.length !== stackSecondary().length) setStackSecondary(ss);
    if (sp && !ids.has(sp.machineId)) {
      if (ss.length > 0) {
        setStackPrimary(ss[0]);
        setStackSecondary(ss.slice(1));
      } else {
        setStackPrimary(null);
      }
    }
    if (!open() && !splitLeft() && !splitRight() && !stackPrimary() && screen() === "session") setScreen("home");
    const p = project();
    if (p && !ids.has(p.machineId)) {
      setProject(null);
      if (filter() === "project") setFilter("all");
    }
  });

  // Settings -> Sessions -> "Archive after": soon after start, then twice an hour, archive sessions idle that long
  // (never pinned, working or waiting ones). Archived sessions stay on the Sessions page, Archived tab.
  let archiving = false;
  const autoArchive = async () => {
    const days = api.settings.sessions.autoArchiveDays;
    if (archiving || days <= 0) return;
    archiving = true;
    try {
      for (const r of autoArchiveCandidates(allSessionRows(engine), days)) {
        if (engine.connection(r.machineId)?.state().kind !== "online") continue;
        await engine.setArchived(r.machineId, r.session.id, true).catch(() => undefined);
        closeIfOpen(r.machineId, r.session.id);
      }
    } finally {
      archiving = false;
    }
  };
  const archiveStart = setTimeout(() => void autoArchive(), 60_000);
  const archiveTick = setInterval(() => void autoArchive(), 30 * 60_000);
  onCleanup(() => {
    clearTimeout(archiveStart);
    clearInterval(archiveTick);
  });

  // System notifications and the app icon's badge (Settings -> Notifications).
  createNotifier(engine, api.settings, (t) => nav.openSession(t));

  // Escape closes the phone drawer.
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape" && drawer()) setDrawer(false);
  };
  document.addEventListener("keydown", onKey);
  onCleanup(() => document.removeEventListener("keydown", onKey));

  return (
    <div
      class="shell"
      data-collapsed={api.settings.sidebar.collapsed ? "" : undefined}
      style={{ "--sidebar-w": `${sidebarWidth()}px` }}
    >
      <Sidebar
        engine={engine}
        onSearch={() => setPaletteOpen(true)}
        api={api}
        nav={nav}
        actions={actions}
        screen={screen()}
        open={screen() === "session" ? (open() ?? stackPrimary() ?? splitLeft()) : null}
        version={info()?.version ?? ""}
        drawer={drawer()}
        onCloseDrawer={() => setDrawer(false)}
        onResizeWidth={(w) => {
          const clamped = Math.max(220, Math.min(480, Math.round(w)));
          setSidebarWidth(clamped);
          try {
            globalThis.localStorage?.setItem("random-x.sidebarWidth", String(clamped));
          } catch {
            // ignore
          }
        }}
        onResetWidth={() => {
          setSidebarWidth(264);
          try {
            globalThis.localStorage?.removeItem("random-x.sidebarWidth");
          } catch {
            // ignore
          }
        }}
        onRemovedSession={closeIfOpen}
      />
      <Show when={drawer()}>
        <div class="drawer-backdrop" onClick={() => setDrawer(false)} />
      </Show>
      <div class="main-wrap">
        <header class="phone-bar">
          <button
            type="button"
            class="icon-button"
            aria-label="Open menu"
            aria-expanded={drawer()}
            onClick={() => setDrawer(true)}
          >
            <Glyph name="menu" size={20} />
          </button>
          <BrandMark size={22} />
          <button
            type="button"
            class="icon-button"
            aria-label="New session"
            onClick={() => nav.newSession(project() ?? undefined)}
          >
            <Glyph name="plus" size={20} />
          </button>
        </header>
        <ChatBackdrop background={background()} state={backdrop()} accent={accent().color} />
        <main ref={mainEl} class="main" data-screen={screen()}>
          <CrashNotice />
          <ScreenBoundary
            where={`${screen()}:${open()?.sessionID ?? ""}`}
            onHome={() => {
              setOpen(null);
              setScreen("home");
            }}
          >
            {screen() === "home" && (
              <Home
                engine={engine}
                nav={nav}
                info={info()}
                settings={api.settings}
                onTrustFolder={(machineId, directory) =>
                  api.update((d) => ({ ...d, trustedFolders: withTrusted(d.trustedFolders, machineId, directory) }))
                }
              />
            )}
            {showSession() ? (
              <>
                {stackPrimary() || stackSecondary().length > 0 ? (
                  <div class="stacked-view">
                    <div class="stack-primary">
                      <Show when={stackPrimary()} keyed>
                        {(primary) => (
                          <Session
                            engine={engine}
                            nav={nav}
                            settings={api.settings}
                            onSettings={api.update}
                            onToggleSkill={toggleSkillAutoConnect}
                            overrides={overrides}
                            onSpatialAnnotate={addAnnotation}
                            actions={actions}
                            open={primary}
                          />
                        )}
                      </Show>
                    </div>
                    <aside class="stack-sidebar" aria-label="Stacked sessions">
                      <div class="stack-sidebar-head">
                        <span class="stack-sidebar-title">
                          Stacked ({stackSecondary().length}
                          {maxStack() > 0 ? `/${maxStack()}` : ""})
                        </span>
                        <button
                          type="button"
                          class="icon-button"
                          aria-label="Close stacked view"
                          title="Close stacked view"
                          onClick={() => nav.closeStack()}
                        >
                          <Glyph name="close" size={16} />
                        </button>
                      </div>
                      <Show
                        when={stackSecondary().length > 0}
                        fallback={
                          <p class="stack-empty">
                            Use any session's menu → Add to stack to keep{" "}
                            {maxStack() > 0 ? `up to ${maxStack()}` : "more"} sessions here.
                          </p>
                        }
                      >
                        <div class="stack-cards">
                          <For each={stackSecondary()}>
                            {(s) => (
                              <SessionStackPane
                                engine={engine}
                                nav={nav}
                                settings={api.settings}
                                actions={actions}
                                open={s}
                                onSwap={() => nav.swapStack(s)}
                                onRemove={() => nav.removeFromStack(s)}
                              />
                            )}
                          </For>
                        </div>
                      </Show>
                    </aside>
                  </div>
                ) : splitLeft() && splitRight() ? (
                  <div class="split-view">
                    <Show when={splitLeft()} keyed>
                      {(left) => (
                        <SessionSplitPane
                          engine={engine}
                          nav={nav}
                          settings={api.settings}
                          onToggleSkill={toggleSkillAutoConnect}
                          overrides={overrides}
                          onSpatialAnnotate={addAnnotation}
                          actions={actions}
                          open={left}
                          side="left"
                          onClose={() => nav.closeSplit("left")}
                        />
                      )}
                    </Show>
                    <Show when={splitRight()} keyed>
                      {(right) => (
                        <SessionSplitPane
                          engine={engine}
                          nav={nav}
                          settings={api.settings}
                          onToggleSkill={toggleSkillAutoConnect}
                          overrides={overrides}
                          onSpatialAnnotate={addAnnotation}
                          actions={actions}
                          open={right}
                          side="right"
                          onClose={() => nav.closeSplit("right")}
                        />
                      )}
                    </Show>
                  </div>
                ) : (
                  <Show when={open() ?? splitLeft() ?? splitRight()} keyed>
                    {(single) => (
                      <Session
                        engine={engine}
                        nav={nav}
                        settings={api.settings}
                        onSettings={api.update}
                        onToggleSkill={toggleSkillAutoConnect}
                        overrides={overrides}
                        onSpatialAnnotate={addAnnotation}
                        actions={actions}
                        open={single}
                      />
                    )}
                  </Show>
                )}
              </>
            ) : null}
            {screen() === "sessions" && <Sessions engine={engine} nav={nav} actions={actions} open={open()} />}
            {screen() === "inbox" && <Inbox engine={engine} nav={nav} />}
            {screen() === "projects" && <Projects engine={engine} nav={nav} />}
            {screen() === "schedules" && <Schedules engine={engine} api={api} nav={nav} runner={scheduleRunner} />}
            {screen() === "plugins" && <Plugins api={api} engine={engine} tab={pluginsTab()} onTab={setPluginsTab} />}
            {screen() === "agents" && <Agents engine={engine} nav={nav} />}
            {screen() === "artifacts" && <Artifacts engine={engine} />}
            {screen() === "settings" && (
              <Settings
                api={api}
                engine={engine}
                nav={nav}
                info={info()}
                section={section()}
                themeId={theme().id}
                backdrop={backdrop()}
                pluginsTab={pluginsTab()}
                onPluginsTab={setPluginsTab}
              />
            )}
          </ScreenBoundary>
        </main>
      </div>
      <actions.Dialogs />
      <Show when={paletteOpen()}>
        <CommandPalette
          engine={engine}
          nav={nav}
          schedules={api.settings.schedules}
          onClose={() => setPaletteOpen(false)}
        />
      </Show>
      <SpatialAnnotationLayer
        annotations={annotations()}
        onClear={() => setAnnotations([])}
        onDispatchVoiceTask={({ transcript, screenshotPath, cursor }) => {
          const active = open() ?? stackPrimary() ?? splitLeft();
          if (!active) return;
          const spatialNote = screenshotPath
            ? `[Spatial context @ (${cursor.x},${cursor.y}), capture: ${screenshotPath}]\n${transcript}`
            : `[Spatial context @ (${cursor.x},${cursor.y})]\n${transcript}`;
          void engine
            .client(active.machineId)
            .session.prompt({ sessionID: active.sessionID, text: spatialNote, delivery: "steer" })
            .catch(() => undefined);
        }}
      />
    </div>
  );
}
