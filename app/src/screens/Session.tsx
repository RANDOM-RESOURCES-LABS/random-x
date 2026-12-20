// One session: its conversation as a timeline (thinking folded, tool steps as one-line rows that open, shell
// output with exit code), a composer with agent and model pickers, Stop, and a Changes tab with the diff.
// Commands in the agent's text get Run (G16): the person confirms, then the engine runs it in the session's folder
// and the output appears in the timeline.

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
  Switch,
  untrack,
  type Accessor,
  type JSX,
} from "solid-js";
import { createChoices, modelValue, parseModelValue } from "../engine/choices";
import { lastAssistantId, quickAvailable, suggestNextPrompts } from "../engine/quick";
import { createContextMeter } from "../engine/context";
import { detectTaskType, pickModelForTask, shouldSwitch, parseModelId } from "../engine/autoRouting";
import { allSessionRows, machineName, onlineMachines } from "../engine/selectors";
import { MODE_RULES, sessionMode } from "../engine/permissionModes";
import { FolderPicker } from "../ui/FolderPicker";
import { createSessionView, lastAgent, type SessionView } from "../engine/sessionView";
import { sessionKey, type Engine, type InboxForm, type InboxPermission } from "../engine/store";
import { FormCard, PermissionCard } from "./Inbox";
import {
  folderName,
  lastActivity,
  pinnedPlan,
  sessionDirectory,
  sessionDot,
  sessionMarks,
  sessionSettings,
  sessionState,
  sessionTitle,
  shellOutcome,
  shortNumber,
  STATE_LABEL,
  timeAgo,
  toolSummary,
  totalTokens,
  type PlanStatus,
} from "../engine/sessions";
import { engineMemoryFiles, fileMemoryStore, nativeMemoryStore } from "../engine/memory";
import { MemoryPanel } from "../ui/MemoryPanel";
import { SessionActivity } from "../ui/SessionActivity";
import { CodeEditor } from "../ui/CodeEditor";
import { formatCost } from "../engine/usage";
import type {
  SessionMessageAssistant,
  SessionMessageAssistantTool,
  SessionMessageInfo,
  SessionMessageShell,
  SessionMessageUser,
} from "../engine/types";
import type { Nav, OpenSession } from "../nav";
import {
  AUTO_COMPACT_PERCENTS,
  cleanOverviewCollapsed,
  cleanOverviewOrder,
  moveInOrder,
  THINKING_DISPLAY,
  type OverviewGroup,
  type OverviewRow,
  type Settings,
  type ThinkingDisplay,
} from "../settings/settings";
import { resolveScopedConfig, setScopePatch } from "../engine/scopes";
import { Avatar } from "../ui/Avatar";
import { Dialog } from "../ui/Dialog";
import { Glyph } from "../ui/glyphs";
import { Markdown } from "../ui/Markdown";
import { createMenu, PopupMenu, type MenuEntry } from "../ui/Menu";
import { createArtifactStore } from "../engine/artifacts";
import { isRuntimePlugin } from "../engine/library";
import { createGoalPipeline } from "../engine/goals";
import { applyMcpProfile, MCP_PROFILES, type McpProfileId } from "../engine/mcpProfiles";
import { autoConnectSkillsForPrompt, isSkillAutoConnected } from "../engine/skillRouter";
import { parseWakeWordCommand } from "../engine/wakeWord";
import { ArtifactPanel } from "../ui/ArtifactPanel";
import { AstPanel } from "../ui/AstPanel";
import { BrowserPanel } from "../ui/BrowserPanel";
import { DevicePanel } from "../ui/DevicePanel";
import { PeerSessionsPanel } from "../ui/PeerSessionsPanel";
import { GitReviewPanel } from "../ui/GitReviewPanel";
import { GoalChecklist } from "../ui/GoalChecklist";
import { InspectorToolsPanel } from "../ui/InspectorToolsPanel";
import { runInKeptTerminal, terminalScope } from "../engine/terminalSessions";
import { SecretText } from "../ui/SecretText";
import { TerminalPanel } from "../ui/TerminalPanel";
import type { SpatialHighlight } from "../ui/SpatialAnnotationLayer";
import {
  computeToolOpenState,
  createSessionOverrides,
  formatAssistantStream,
  inferUiTaskDefault,
  type SessionOverridesApi,
  type ToolStreamMode,
} from "../engine/streamPipeline";
import { ComposerCard } from "../ui/ComposerCard";
import {
  commandItems,
  expandSavedCommand,
  fileItems,
  parseSlash,
  savedCommands,
  searchFiles,
  type ActiveToken,
  type SavedCommand,
  type SuggestItem,
} from "../engine/composerSuggest";
import {
  AttachButton,
  AttachmentChips,
  extractPastedImages,
  filesToAttachments,
  prepareAttachmentsForPrompt,
  WorkspaceAttachPicker,
  type ComposerAttachment,
} from "../ui/ComposerAttach";
import { arrivedJustNow } from "../ui/motion";
import { VirtualList } from "../ui/VirtualTimeline";
import { AgentPicker, EffortPicker, ModelPicker } from "../ui/Pickers";
import { createDictation, dictationSupported } from "../ui/dictation";
import { isSendKey, sendHint } from "../ui/keys";
import { createVoiceMode, voiceSupported, type VoiceControls, type VoiceState } from "../ui/voice";
import { VoiceMode } from "../ui/VoiceMode";
import { invoke } from "../platform/ipc";
import { createDevServers, isLive, startServer } from "../engine/devServers";
import { ServersPanel } from "../ui/ServersPanel";
import { perfNote, SLOW_CALL_MS } from "../ui/perfLog";
import type { RemoteStatus } from "./RemoteControl";
import { desktop } from "../engine/platform";
import { createPromptQueue, enterAction, type QueuedAttachment, type QueuedPrompt } from "../ui/promptQueue";
import { GeminiLiveProvider, realtimeSupported } from "../engine/voiceRealtime";
import type { SessionActions } from "../ui/SessionActions";
import { SessionHeader } from "../ui/SessionHeader";
import { SaveFileButton } from "../ui/SaveFile";

const OUTPUT_PREVIEW = 4000;

interface PinnedNote {
  id: string;
  text: string;
  from: string;
  createdAt: number;
}

function loadNotes(key: string): PinnedNote[] {
  try {
    const raw = globalThis.localStorage?.getItem(`random-x.notes.${key}`);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveNotes(key: string, notes: PinnedNote[]) {
  try {
    globalThis.localStorage?.setItem(`random-x.notes.${key}`, JSON.stringify(notes));
  } catch {
    // Storage full or blocked.
  }
}

function messageExcerpt(m: SessionMessageInfo): string {
  if (m.type === "user") return (m as SessionMessageUser).text.trim();
  if (m.type === "assistant") {
    return (m as SessionMessageAssistant).content
      .filter((p) => p.type === "text")
      .map((p) => (p as { text: string }).text)
      .join("\n")
      .trim();
  }
  return "";
}

function selectedOrExcerpt(container: HTMLElement | null, fallback: string): string {
  const sel = globalThis.getSelection?.();
  if (sel && !sel.isCollapsed && container && sel.anchorNode && container.contains(sel.anchorNode)) {
    const picked = sel.toString().trim();
    if (picked) return picked.slice(0, 1200);
  }
  return fallback.slice(0, 600);
}

function messageMenuEntries(
  text: string,
  from: string,
  hooks: {
    onQuote: (t: string) => void;
    onPin: (t: string, f: string) => void;
    onSideQuestion: (t: string) => void;
  },
): MenuEntry[] {
  return [
    { label: "Quote in reply", icon: "chat", onSelect: () => hooks.onQuote(text) },
    { label: "Pin as note", icon: "pin", onSelect: () => hooks.onPin(text, from) },
    { label: "Start side question…", icon: "spark", onSelect: () => hooks.onSideQuestion(text) },
    { kind: "separator" },
    {
      label: "Copy",
      icon: "file",
      onSelect: () => void globalThis.navigator?.clipboard?.writeText(text).catch(() => undefined),
    },
  ];
}

function mcpStatusLabel(status: unknown): string {
  if (typeof status === "string") return status;
  if (status && typeof status === "object" && "status" in status) return String((status as { status: unknown }).status);
  return "unknown";
}

type SessionWorkspaceTabKind =
  | "launcher"
  | "browser"
  | "terminal"
  | "simulator"
  | "sidechat"
  | "tasks"
  | "changes"
  | "artifacts"
  | "inspectors"
  | "files"
  | "peers"
  | "ast";

interface SessionWorkspaceTab {
  id: string;
  kind: SessionWorkspaceTabKind;
  title: string;
  url?: string;
}

interface PersistedPanelLayout {
  overviewOpen: boolean;
  wsTabs: SessionWorkspaceTab[];
  wsActiveId: string | null;
  wsExpanded: boolean;
}

function loadPanelLayout(key: string): PersistedPanelLayout {
  const fallback: PersistedPanelLayout = {
    overviewOpen: true,
    wsTabs: [],
    wsActiveId: null,
    wsExpanded: false,
  };
  try {
    const raw = globalThis.localStorage?.getItem(`random-x.panelLayout.${key}`);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<PersistedPanelLayout>;
    const tabs = Array.isArray(parsed.wsTabs)
      ? parsed.wsTabs.filter((t): t is SessionWorkspaceTab => Boolean(t && typeof t.id === "string" && t.kind))
      : [];
    return {
      overviewOpen: typeof parsed.overviewOpen === "boolean" ? parsed.overviewOpen : true,
      wsTabs: tabs,
      wsActiveId: typeof parsed.wsActiveId === "string" ? parsed.wsActiveId : (tabs[0]?.id ?? null),
      wsExpanded: parsed.wsExpanded === true && tabs.length > 0,
    };
  } catch {
    return fallback;
  }
}

function savePanelLayout(key: string, layout: PersistedPanelLayout): void {
  try {
    globalThis.localStorage?.setItem(`random-x.panelLayout.${key}`, JSON.stringify(layout));
  } catch {
    // Storage full or blocked.
  }
}

export function Session(props: {
  engine: Engine;
  nav: Nav;
  settings: Settings;
  /** Change a setting (the overview's row order). */
  onSettings?: (fn: (d: Settings) => Settings) => void;
  onToggleSkill?: (id: string) => void;
  overrides?: SessionOverridesApi;
  onSpatialAnnotate?: (item: SpatialHighlight) => void;
  actions: SessionActions;
  open: OpenSession;
}): JSX.Element {
  // The view is made once per opened session (App keys this screen on the session).
  // eslint-disable-next-line solid/reactivity -- fixed for this screen's life
  const { machineId, sessionID } = props.open;
  // eslint-disable-next-line solid/reactivity -- the engine lives as long as the app
  const view = createSessionView(props.engine, machineId, sessionID);
  // How long a chat takes to show its conversation (to the app log when slow), so a slow open says how slow.
  {
    const opened = performance.now();
    let noted = false;
    createEffect(() => {
      if (noted || view.loading() || view.messages().length === 0) return;
      noted = true;
      const count = view.messages().length;
      requestAnimationFrame(() => {
        const ms = performance.now() - opened;
        if (ms > SLOW_CALL_MS) perfNote(`opened chat (${count} messages) in ${Math.round(ms)} ms`);
      });
    });
  }
  // eslint-disable-next-line solid/reactivity -- fallback ephemeral override pipeline
  const overrides = props.overrides ?? createSessionOverrides();
  const draftKey = `${machineId}:${sessionID}`;
  const [tab, setTab] = createSignal<"talk" | "changes">("talk");
  const [voiceEnabled, setVoiceEnabled] = createSignal(false);
  const [voice, setVoice] = createSignal<VoiceControls | null>(null);
  const [voiceTranscript, setVoiceTranscript] = createSignal("");
  const [voiceErr, setVoiceErr] = createSignal("");
  /** Last assistant-turn index spoken back by TTS, so replies aren't read twice. */
  const [lastSpokenIndex, setLastSpokenIndex] = createSignal(-1);
  const [voiceState, setVoiceState] = createSignal<VoiceState>("off");
  /** Reactive view of the voice controller for the overlay (the controller itself is a plain object). */
  const voiceView = {
    get state(): VoiceState {
      return voiceState();
    },
    get transcript(): string {
      return voiceTranscript();
    },
    get error(): string | undefined {
      return voiceErr() || undefined;
    },
    interrupt: () => voice()?.interrupt(),
  };
  const initialLayout = loadPanelLayout(draftKey);
  const [overviewOpen, setOverviewOpen] = createSignal(initialLayout.overviewOpen);
  const [notesOpen, setNotesOpen] = createSignal(false);
  type WorkspaceTabKind = SessionWorkspaceTabKind;
  type WorkspaceTab = SessionWorkspaceTab;
  const [wsTabs, setWsTabs] = createSignal<WorkspaceTab[]>(initialLayout.wsTabs);
  const [wsActiveId, setWsActiveId] = createSignal<string | null>(initialLayout.wsActiveId);
  const [wsExpanded, setWsExpanded] = createSignal(initialLayout.wsExpanded);
  const loadSavedWidth = (key: string): number | null => {
    try {
      const raw = globalThis.localStorage?.getItem(key);
      const n = raw ? Number(raw) : NaN;
      return Number.isFinite(n) && n >= 240 ? n : null;
    } catch {
      return null;
    }
  };
  const [wsWidth, setWsWidth] = createSignal<number | null>(loadSavedWidth("random-x.ws-width"));
  const [inspectorWidth, setInspectorWidth] = createSignal<number | null>(loadSavedWidth("random-x.inspector-width"));
  const [resizing, setResizing] = createSignal(false);
  let gridEl: HTMLDivElement | undefined;
  const saveWidth = (kind: "workspace" | "inspector", px: number | null) => {
    const key = kind === "workspace" ? "random-x.ws-width" : "random-x.inspector-width";
    if (kind === "workspace") setWsWidth(px);
    else setInspectorWidth(px);
    try {
      if (px === null) globalThis.localStorage?.removeItem(key);
      else globalThis.localStorage?.setItem(key, String(Math.round(px)));
    } catch {
      // Ignore storage errors
    }
  };
  const clampPaneWidth = (px: number) => {
    const total = gridEl?.getBoundingClientRect().width || 1200;
    const max = Math.max(320, Math.round(total * 0.75));
    return Math.min(max, Math.max(280, Math.round(px)));
  };
  const startResize = (kind: "workspace" | "inspector", e: PointerEvent) => {
    if (e.button !== 0 || !gridEl) return;
    e.preventDefault();
    const handle = e.currentTarget as HTMLElement;
    handle.setPointerCapture?.(e.pointerId);
    setResizing(true);
    const onMove = (mv: PointerEvent) => {
      if (!gridEl) return;
      const rect = gridEl.getBoundingClientRect();
      saveWidth(kind, clampPaneWidth(rect.right - mv.clientX));
    };
    const onEnd = () => {
      setResizing(false);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
  };
  const onResizeKey = (kind: "workspace" | "inspector", e: KeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const cur = (kind === "workspace" ? wsWidth() : inspectorWidth()) ?? (kind === "workspace" ? 560 : 352);
    const delta = e.key === "ArrowLeft" ? 24 : -24;
    saveWidth(kind, clampPaneWidth(cur + delta));
  };
  // ---------- Voice Mode (G13 / D27 Tier 1) ----------
  // Hands-free STT + VAD silence auto-send + TTS read-back + barge-in interrupt.
  const promptByVoice = async (t: string) => {
    setVoiceErr("");
    const client = props.engine.client(machineId);
    const currentModel = session()?.model ? modelValue(session()!.model!) : "";
    if (props.settings.autoRouting.enabled) {
      const picked = pickModelForTask(detectTaskType(t, []), props.settings.autoRouting.tiers);
      if (shouldSwitch(currentModel, picked) && picked) {
        const parsed = parseModelId(picked);
        if (parsed) {
          try {
            await client.session.switchModel({ sessionID, model: parsed });
          } catch {
            // Keep the current model and send anyway.
          }
        }
      }
    }
    await client.session.prompt({ sessionID, text: t });
    view.reload();
  };

  const interruptAgent = async () => {
    // Barge-in: stop the agent and drop any realtime voice connection.
    rtProvider()?.close();
    try {
      await props.engine.client(machineId).session.interrupt({ sessionID });
    } catch (e) {
      setVoiceErr(e instanceof Error ? e.message : "Could not interrupt the agent.");
    }
  };

  createEffect(() => {
    savePanelLayout(draftKey, {
      overviewOpen: overviewOpen(),
      wsTabs: wsTabs(),
      wsActiveId: wsActiveId(),
      wsExpanded: wsExpanded(),
    });
  });

  // Create/dispose the voice controller with the persistent master switch.
  createEffect(() => {
    const on = props.settings.voice.enabled && voiceSupported();
    const v = voice();
    if (on && !v) {
      const next = createVoiceMode(
        {
          onStateChange: (s) => setVoiceState(s),
          onTranscript: (t) => setVoiceTranscript(t),
          onSend: (t) => {
            setVoiceTranscript("");
            void promptByVoice(t);
          },
          onInterrupt: () => void interruptAgent(),
          onError: (m) => setVoiceErr(m),
        },
        { silenceMs: props.settings.voice.silenceMs, language: props.settings.voice.language },
      );
      setVoice(next);
      if (voiceEnabled()) {
        void next.start().catch((e) => setVoiceErr(e instanceof Error ? e.message : "Voice mode could not start."));
      }
    } else if (!on && v) {
      v.dispose();
      setVoice(null);
      setVoiceEnabled(false);
    } else if (on && v) {
      // Apply setting changes to the running controller.
      v.setSilenceMs(props.settings.voice.silenceMs);
      v.setLanguage(props.settings.voice.language);
    }
  });

  // The composer's voice toggle starts and stops listening on the existing controller.
  createEffect(
    on(
      voiceEnabled,
      (on) => {
        const v = voice();
        if (!v) return;
        if (on) {
          // Do not read back replies that arrived before voice mode was turned on.
          setLastSpokenIndex(view.messages().length - 1);
          void v.start().catch((e) => setVoiceErr(e instanceof Error ? e.message : "Voice mode could not start."));
        } else {
          v.stop();
          setVoiceTranscript("");
        }
      },
      { defer: true },
    ),
  );

  // Barge-in awareness: anything the person says while the agent works interrupts it.
  createEffect(() => {
    const v = voice();
    if (v) v.setAgentBusy(busy());
  });

  // Read new agent replies back with TTS while voice mode is on.
  createEffect(() => {
    if (!voiceEnabled() || !props.settings.voice.readBack || !voice()) return;
    const msgs = view.messages();
    let idx = -1;
    let text = "";
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m.type === "assistant") {
        const parts = (m as SessionMessageAssistant).content.filter((p) => p.type === "text");
        text = parts
          .map((p) => (p as { text: string }).text)
          .join("\n")
          .trim();
        idx = i;
        break;
      }
    }
    if (idx > lastSpokenIndex() && text) {
      setLastSpokenIndex(idx);
      voice()!.speak(text);
    }
  });

  // ---------- Voice Mode Tier 2 (realtime: Gemini Live / home server) ----------
  const [rtProvider, setRtProvider] = createSignal<GeminiLiveProvider | null>(null);
  const [rtStatus, setRtStatus] = createSignal<{
    connected: boolean;
    connecting: boolean;
    error: string | undefined;
  } | null>(null);

  const connectRealtime = async (apiKey: string) => {
    const p = rtProvider();
    if (!p) return;
    setRtStatus({ connected: false, connecting: true, error: undefined });
    try {
      await p.connect(apiKey, "gemini-2.0-flash-live", props.settings.voice.language, {
        onOpen: () => setRtStatus({ connected: true, connecting: false, error: undefined }),
        onClose: () => setRtStatus({ connected: false, connecting: false, error: undefined }),
        onTranscript: (t) => setVoiceTranscript(t),
        onError: (e) => setRtStatus({ connected: false, connecting: false, error: e.message }),
      });
    } catch (e) {
      setRtStatus({ connected: false, connecting: false, error: e instanceof Error ? e.message : "Connect failed." });
    }
  };

  const disconnectRealtime = () => {
    rtProvider()?.close();
    setRtProvider(null);
    setRtStatus(null);
  };

  createEffect(() => {
    const on = voiceEnabled() && props.settings.voice.realtime;
    if (on && !rtProvider() && realtimeSupported()) setRtProvider(new GeminiLiveProvider());
    if (!on && rtProvider()) disconnectRealtime();
  });
  const workspaceOpen = () => wsTabs().length > 0;
  const activeWsTab = () => wsTabs().find((t) => t.id === wsActiveId()) ?? wsTabs()[0] ?? null;
  const anyPanelOpen = () => overviewOpen() || workspaceOpen();
  const wsAddMenu = createMenu();
  const [sideChatInput, setSideChatInput] = createSignal("");
  const [editEnvDialog, setEditEnvDialog] = createSignal(false);
  // Remote control: whether paired phones see this session (its own switch, else "Share new sessions").
  const [remoteStatus, { refetch: refetchRemote }] = createResource(() =>
    desktop() ? invoke<RemoteStatus>("remote_status").catch(() => null) : Promise.resolve(null),
  );
  const [remoteErr, setRemoteErr] = createSignal("");
  const remoteShared = () => {
    const own = (session()?.metadata as Record<string, unknown> | undefined)?.remoteControl;
    return typeof own === "boolean" ? own : (remoteStatus()?.shareNew ?? true);
  };
  const [contextOpen, setContextOpen] = createSignal(false);
  const [thinkingOpen, setThinkingOpen] = createSignal(false);
  const [instructionsDialog, setInstructionsDialog] = createSignal(false);
  const [instrScope, setInstrScope] = createSignal<"project" | "local" | "personal">("project");
  const [instrFileName, setInstrFileName] = createSignal("CLAUDE.md");
  const [instrText, setInstrText] = createSignal("");
  const [instrSavedText, setInstrSavedText] = createSignal("");
  const [instrLoading, setInstrLoading] = createSignal(false);
  const [instrSaving, setInstrSaving] = createSignal(false);
  const [instrMsg, setInstrMsg] = createSignal("");
  const [memoryDialog, setMemoryDialog] = createSignal(false);
  // The side panel keeps what people use most in view (as in Claude's app); the rest is one click away.
  const [detailsMore, setDetailsMore] = createSignal(false);
  // The overview's rows in the person's order (Arrange), kept in Settings → Sessions.
  const [arranging, setArranging] = createSignal(false);
  const overviewOrder = () => cleanOverviewOrder(props.settings.sessions.overviewOrder);
  const overviewOrderOf = (id: OverviewRow) => overviewOrder().indexOf(id);
  const groupOpen = (g: OverviewGroup) => !props.settings.sessions.overviewCollapsed.includes(g);
  const toggleGroup = (g: OverviewGroup) =>
    props.onSettings?.((d) => {
      const cur = cleanOverviewCollapsed(d.sessions.overviewCollapsed);
      const next = cur.includes(g) ? cur.filter((x) => x !== g) : [...cur, g];
      return { ...d, sessions: { ...d.sessions, overviewCollapsed: next } };
    });
  const moveOverviewRow = (id: OverviewRow, dir: -1 | 1) =>
    props.onSettings?.((d) => ({
      ...d,
      sessions: { ...d.sessions, overviewOrder: moveInOrder(cleanOverviewOrder(d.sessions.overviewOrder), id, dir) },
    }));
  /** Settings → General → Interface layout: the coding panels show only in the software engineering layout. */
  const coding = () => props.settings.general.layout !== "knowledge";
  const [connectorsOpen, setConnectorsOpen] = createSignal(false);
  const [pluginsOpen, setPluginsOpen] = createSignal(false);
  const [skillsOpen, setSkillsOpen] = createSignal(false);
  const [serversOpen, setServersOpen] = createSignal(false);
  const [folderDialog, setFolderDialog] = createSignal<"move" | "add" | null>(null);
  const [envDialog, setEnvDialog] = createSignal(false);
  const [envKey, setEnvKey] = createSignal("");
  const [envVal, setEnvVal] = createSignal("");
  const envMenu = createMenu();
  const [astQuery, setAstQuery] = createSignal("");
  const [devicePreviewUrl, setDevicePreviewUrl] = createSignal("");
  const [browserSrc, setBrowserSrc] = createSignal("");
  const [notes, setNotes] = createSignal<PinnedNote[]>(loadNotes(draftKey));
  const [sideQuote, setSideQuote] = createSignal<string | null>(null);
  const [runCmd, setRunCmd] = createSignal<string | null>(null);
  const [actionError, setActionError] = createSignal("");
  let composerBox: HTMLTextAreaElement | undefined;

  const session = () => props.engine.state.sessions[machineId]?.[sessionID];
  const directory = () => (session() ? sessionDirectory(session()!) : undefined);
  // Get session-specific settings (persists per session)
  // The session can be gone for a moment (deleted while open) before the screen closes: no settings then.
  const sessSettings = () => sessionSettings(session());
  // eslint-disable-next-line solid/reactivity -- fixed per opened session
  const artifactStore = createArtifactStore(props.engine, machineId, directory);
  // Artifacts the agent saves (artifact_write / artifact_patch) and on-screen pointers it draws.
  createEffect(on(directory, () => void artifactStore.load()));
  // eslint-disable-next-line solid/reactivity -- the engine and this session's ids are fixed for the screen
  const offArtifacts = props.engine.onSession(machineId, sessionID, (e) => {
    const t = e.type as string;
    if (t === "artifact.updated") {
      void artifactStore.load().then(() => {
        const id = (e as unknown as { data: { id?: string } }).data?.id;
        if (id) artifactStore.setSelectedId(id);
      });
    } else if (t === "spatial.annotation") {
      const d = (e as unknown as { data: Record<string, unknown> }).data;
      props.onSpatialAnnotate?.({
        id: `agent-${Date.now()}`,
        kind: d.kind === "region" ? "region" : "point",
        x: Number(d.x) || 0,
        y: Number(d.y) || 0,
        width: Number(d.width) || undefined,
        height: Number(d.height) || undefined,
        label: String(d.label ?? ""),
        step: typeof d.step === "number" ? d.step : undefined,
      });
    }
  });
  onCleanup(offArtifacts);
  // eslint-disable-next-line solid/reactivity -- fixed per opened session
  const goalPipeline = createGoalPipeline(props.engine, machineId, sessionID);
  const resolvedOverrides = createMemo(() =>
    overrides.resolve(draftKey, {
      thinking: sessSettings().thinking ?? props.settings.sessions.thinking,
      verboseTools: sessSettings().verboseTools ?? props.settings.sessions.verboseTools,
      uiTaskDefault: inferUiTaskDefault({
        directory: directory(),
        title: session()?.title ?? "",
        changedFiles: (view.diff() ?? []).map((f) => f.file),
      }),
    }),
  );
  const thinkingMode = () => resolvedOverrides().thinking;
  const toolStreamMode = () => resolvedOverrides().toolStream;
  const visualBreadcrumbs = () => resolvedOverrides().visual_breadcrumbs;
  const sessionInboxItems = createMemo(() =>
    Object.values(props.engine.state.inbox)
      .filter(
        (i) =>
          i.machineId === machineId && (i.kind === "permission" ? i.request.sessionID : i.form.sessionID) === sessionID,
      )
      .sort((a, b) => a.at - b.at),
  );
  const waiting = () => sessionInboxItems().length > 0;
  const state = createMemo(() =>
    session()
      ? sessionState(session()!, props.engine.state.status[sessionKey(machineId, sessionID)], waiting())
      : "new",
  );
  const busy = createMemo(() => state() === "working" || state() === "retrying");
  const changes = () => view.diff() ?? [];
  const allRows = createMemo(() => allSessionRows(props.engine));
  const childSessions = createMemo(() =>
    allRows().filter(
      (r) => r.machineId === machineId && (r.session as { parentID?: string | null }).parentID === sessionID,
    ),
  );
  const bgTasks = createMemo(() =>
    allRows().filter(
      (r) =>
        !(r.machineId === machineId && r.session.id === sessionID) &&
        (r.state === "working" || r.state === "retrying" || r.state === "waiting"),
    ),
  );
  const diffTotals = createMemo(() =>
    changes().reduce((t, f) => ({ add: t.add + f.additions, del: t.del + f.deletions }), { add: 0, del: 0 }),
  );
  const extraFolders = createMemo(() => (session() ? sessionMarks(session()!).extraFolders : []));
  const allFolders = createMemo(() => [
    ...(directory() ? [directory()!] : []),
    ...extraFolders().filter((d) => d !== directory()),
  ]);
  const [activeFolder, setActiveFolder] = createSignal<string>("");
  const effectiveDir = () => activeFolder() || directory() || "";

  const syncFolderPerms = async (folders: string[]) => {
    const s = session();
    if (!s) return;
    const m = sessionMode(s);
    const base = m === "custom" ? [] : MODE_RULES[m];
    const extras = folders.map((d) => ({
      action: "external_directory",
      resource: `${d.replace(/[\\/]+$/, "")}/*`,
      effect: "allow" as const,
    }));
    await props.engine.setPermissions(machineId, sessionID, [...base, ...extras]);
  };

  const addExtraFolder = async (dir: string) => {
    const cur = extraFolders();
    if (!dir || dir === directory() || cur.includes(dir) || cur.length >= 5) return;
    const next = [...cur, dir];
    try {
      await props.engine.setMarks(machineId, sessionID, { extraFolders: next });
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Could not add that folder.");
      return;
    }
    await syncFolderPerms(next).catch(() => undefined);
  };

  const removeExtraFolder = async (dir: string) => {
    const next = extraFolders().filter((d) => d !== dir);
    await props.engine.setMarks(machineId, sessionID, { extraFolders: next });
    if (activeFolder() === dir) setActiveFolder("");
    await syncFolderPerms(next).catch(() => undefined);
  };

  const movePrimaryFolder = async (dir: string) => {
    if (!dir || dir === directory()) return;
    try {
      await props.engine.moveSession(machineId, sessionID, dir);
      setActiveFolder("");
      setFilePath("");
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Could not move session to that folder.");
    }
  };
  // eslint-disable-next-line solid/reactivity -- the engine lives as long as the app
  const context = createContextMeter(props.engine, machineId, sessionID);
  const scopedCfg = createMemo(() =>
    resolveScopedConfig({
      projectDir: effectiveDir() || undefined,
      sessionKey: draftKey,
      globalAutoCompactPercent: props.settings.desktop.autoCompactPercent,
    }),
  );
  // Auto-compact once per stretch of new conversation: a compaction adds a message of its own, so counting all
  // messages would start another one right after (a loop while the summary keeps the context above the line).
  // When the engine compacts by itself at or below this line, it is left to do so.
  let turnsAtLastAutoCompact = -1;
  createEffect(() => {
    const threshold = scopedCfg().autoCompactPercent;
    // The native engine compacts by itself (a summary prepared in the background, adopted at its own limit).
    if (props.engine.driver(machineId).kind === "native") return;
    const sum = context.summary();
    const pct = sum?.percent ?? 0;
    const turns = view.messages().filter((m) => m.type === "user" || m.type === "assistant").length;
    if (threshold <= 0 || busy() || context.compacting() || pct < threshold) return;
    if (sum?.autoAt != null && sum.autoAt <= threshold) return;
    if (turns <= turnsAtLastAutoCompact) return;
    turnsAtLastAutoCompact = turns;
    void context.compact();
  });

  // Live Connectors (MCP), Plugins, Project Shells, and Files from the engine.
  const loc = () => (directory() ? { directory: directory() } : undefined);
  const [mcps, { refetch: refetchMcps }] = createResource(
    () => (anyPanelOpen() ? (directory() ?? "") : null),
    (dir) =>
      dir !== null
        ? props.engine
            .client(machineId)
            .mcp.list(dir ? { location: { directory: dir } } : undefined)
            .then((r) => r.data)
            .catch(() => [])
        : [],
  );
  const [plugins] = createResource(
    () => (anyPanelOpen() ? (directory() ?? "") : null),
    (dir) =>
      dir !== null
        ? props.engine
            .client(machineId)
            .plugin.list(dir ? { location: { directory: dir } } : undefined)
            .then((r) => r.data)
            .catch(() => [])
        : [],
  );
  const [skills] = createResource(
    () => (anyPanelOpen() ? (directory() ?? "") : null),
    (dir) =>
      dir !== null
        ? props.engine
            .client(machineId)
            .skill.list(dir ? { location: { directory: dir } } : undefined)
            .then((r) => r.data)
            .catch(() => [])
        : [],
  );

  // The project's dev servers (run by the app, saved in .claude/launch.json): the Servers panel, the browser's
  // launcher and the running count share this one list.
  const devServers = createDevServers(() => directory() || undefined);
  const runningServers = createMemo(() => (devServers.view()?.servers ?? []).filter((s) => isLive(s)));
  const [filePath, setFilePath] = createSignal("");
  const [editingFile, setEditingFile] = createSignal<string | null>(null);
  const [files] = createResource(
    () =>
      workspaceOpen() && activeWsTab()?.kind === "files" && effectiveDir()
        ? { dir: effectiveDir(), path: filePath() }
        : null,
    (k) =>
      props.engine
        .client(machineId)
        .file.list({ location: { directory: k.dir }, ...(k.path ? { path: k.path } : {}) })
        .then((r) => r.data)
        .catch(() => []),
  );

  // The editor reloads a file the agent changed (or offers to compare when there are unsaved edits).
  const fileChangeListeners = new Set<(path: string) => void>();
  // eslint-disable-next-line solid/reactivity -- the engine and this session's ids are fixed for the screen
  const offFileChanges = props.engine.onSession(machineId, sessionID, (e) => {
    if ((e.type as string) !== "session.file.changed") return;
    const p = (e as unknown as { data: { path?: string } }).data?.path;
    if (p) fileChangeListeners.forEach((fn) => fn(p));
  });
  onCleanup(offFileChanges);

  const openFileForEdit = (path: string) => {
    if (effectiveDir()) setEditingFile(path);
  };

  const toggleMcp = async (name: string, connected: boolean) => {
    try {
      const c = props.engine.client(machineId);
      if (connected) await c.experimental.mcp.disconnect({ server: name, location: loc() });
      else await c.experimental.mcp.connect({ server: name, location: loc() });
      void refetchMcps();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Could not update connector.");
    }
  };

  const readFirstFile = async (dir: string, paths: readonly string[]) => {
    const c = props.engine.client(machineId);
    const dec = new TextDecoder();
    for (const path of paths) {
      try {
        const bytes = await c.file.read({ location: { directory: dir }, path });
        return { path, text: dec.decode(bytes) };
      } catch {
        // try next candidate
      }
    }
    return null;
  };

  const loadInstructionsScope = async (scope: "project" | "local" | "personal") => {
    setInstrScope(scope);
    setInstrLoading(true);
    setInstrMsg("");
    try {
      if (scope === "personal") {
        const home = await props.engine.homeDir(machineId).catch(() => "");
        const hit = home
          ? await readFirstFile(home, [".random/INSTRUCTIONS.md", ".claude/CLAUDE.md", ".config/opencode/AGENTS.md"])
          : null;
        const rel = hit?.path ?? ".random/INSTRUCTIONS.md";
        setInstrFileName(`~/${rel}`);
        setInstrText(hit?.text ?? "");
        setInstrSavedText(hit?.text ?? "");
        return;
      }
      const dir = effectiveDir();
      const candidates =
        scope === "local"
          ? ["CLAUDE.local.md", "AGENTS.local.md", ".random/instructions.local.md"]
          : ["CLAUDE.md", "AGENTS.md", "RANDOM.md"];
      const hit = dir ? await readFirstFile(dir, candidates) : null;
      setInstrFileName(hit?.path ?? candidates[0]);
      setInstrText(hit?.text ?? "");
      setInstrSavedText(hit?.text ?? "");
    } finally {
      setInstrLoading(false);
    }
  };

  const saveInstructionsScope = async () => {
    if (instrSaving()) return;
    setInstrSaving(true);
    setInstrMsg("");
    const c = props.engine.client(machineId);
    const enc = new TextEncoder();
    const scope = instrScope();
    try {
      let targetDir = effectiveDir();
      let relPath = instrFileName();
      if (scope === "personal") {
        targetDir = await props.engine.homeDir(machineId);
        relPath = relPath.startsWith("~/") ? relPath.slice(2) : relPath;
      }
      if (!targetDir) throw new Error("No folder available.");
      await c.experimental.file.write({
        location: { directory: targetDir },
        path: relPath,
        payload: enc.encode(instrText()),
      });
      // Persist instructions text to the project scope so it resolves per D21 precedence.
      const projectDir = effectiveDir();
      if (projectDir) {
        await setScopePatch("project", projectDir, { instructions: instrText() });
      }
      setInstrSavedText(instrText());
      setInstrMsg(`Saved ${instrFileName()}.`);
    } catch (e) {
      setInstrMsg(e instanceof Error ? e.message : "Could not save instructions.");
    } finally {
      setInstrSaving(false);
    }
  };

  const [memoryHome] = createResource(
    () => (memoryDialog() ? machineId : null),
    (id) => props.engine.homeDir(id).catch(() => null),
  );
  /** Memory for this session's machine: the native engine's own commands, or plain files elsewhere. */
  const memoryStore = createMemo(() => {
    const dir = effectiveDir() || null;
    if (props.engine.driver(machineId).kind === "native") return nativeMemoryStore(dir);
    return fileMemoryStore(
      engineMemoryFiles(props.engine.client(machineId) as unknown as Parameters<typeof engineMemoryFiles>[0]),
      memoryHome() ?? null,
      dir,
    );
  });
  const [memoryLoaded, { refetch: refetchMemoryLoaded }] = createResource(
    () => (memoryDialog() && props.engine.driver(machineId).kind === "native" ? sessionID : null),
    async (sid) => {
      const rows = await invoke<Array<{ kind: string; path: string }>>("native_engine_context_loaded", {
        sessionId: sid,
      }).catch(() => []);
      const dir = effectiveDir();
      const mem = rows.filter((r) => r.kind === "memory").map((r) => r.path);
      return {
        project: !!dir && mem.some((p) => p.startsWith(`${dir}/`)),
        global: mem.some((p) => !dir || !p.startsWith(`${dir}/`)),
      };
    },
  );

  // When the person last saw this session, taken once as it opens, so what arrived since is marked New.
  const seenBefore = untrack(() => {
    const s = session();
    return s && s.time.viewed && lastActivity(s) > s.time.viewed ? s.time.viewed : 0;
  });

  // Opening a session, or a turn ending while it is open, counts as seeing it (clears its unread dot).
  createEffect(
    on(
      () => [session()?.time.idle, busy()] as const,
      ([idle, working]) => {
        const s = session();
        if (!s || working) return;
        const marked = sessionMarks(s).unread;
        if (marked || (idle ?? 0) > (s.time.viewed ?? 0))
          void props.engine.markViewed(machineId, sessionID).catch(() => undefined);
      },
      { defer: false },
    ),
  );

  const act = async (fn: () => Promise<unknown>) => {
    setActionError("");
    try {
      await fn();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "That did not work. Try again.");
    }
  };

  const quoteIntoComposer = (raw: string) => {
    const clean = raw.trim();
    if (!clean) return;
    const quoted = clean
      .split("\n")
      .map((l) => `> ${l}`)
      .join("\n");
    const cur = props.nav.draft(draftKey);
    const next = cur.trim() ? `${cur.trimEnd()}\n\n${quoted}\n\n` : `${quoted}\n\n`;
    props.nav.setDraft(draftKey, next);
    setTab("talk");
    queueMicrotask(() => {
      composerBox?.focus();
      composerBox?.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  const [launchServers] = createResource(
    () => (workspaceOpen() && effectiveDir() ? effectiveDir() : null),
    async (dir): Promise<{ name: string; port: string; url: string }[]> => {
      const hit = await readFirstFile(dir, [".random/launch.json", ".claude/launch.json"]);
      if (!hit) return [];
      try {
        const parsed = JSON.parse(hit.text) as { configurations?: Array<{ name?: string; port?: number | string }> };
        return (parsed.configurations ?? [])
          .filter((c) => c.name && c.port)
          .map((c) => ({
            name: String(c.name),
            port: `:${c.port}`,
            url: `http://localhost:${c.port}`,
          }));
      } catch {
        return [];
      }
    },
  );

  const toggleRemoteControl = async () => {
    setRemoteErr("");
    try {
      await props.engine.setRemoteShared(machineId, sessionID, !remoteShared());
      void refetchRemote();
    } catch (e) {
      setRemoteErr(e instanceof Error ? e.message : "That did not work. Try again.");
    }
  };

  const DEFAULT_WS_TITLE: Record<WorkspaceTabKind, string> = {
    launcher: "New tab",
    browser: "Browser",
    terminal: "Terminal",
    simulator: "Simulators",
    sidechat: "Side chat",
    tasks: "Background tasks",
    changes: "Review",
    artifacts: "Artifacts",
    inspectors: "DB & HTTP",
    files: "Files",
    peers: "Peer Sessions",
    ast: "Symbols & AST",
  };
  const WS_ICON: Record<
    WorkspaceTabKind,
    "plus" | "globe" | "terminal" | "smartphone" | "chat" | "list" | "file" | "folder" | "cube" | "sliders" | "spark"
  > = {
    launcher: "plus",
    browser: "globe",
    terminal: "terminal",
    simulator: "smartphone",
    sidechat: "chat",
    tasks: "list",
    changes: "file",
    artifacts: "cube",
    inspectors: "sliders",
    files: "folder",
    peers: "chat",
    ast: "spark",
  };

  const openWorkspaceTab = (kind: WorkspaceTabKind, opts?: { title?: string; url?: string; forceNew?: boolean }) => {
    if (!opts?.forceNew) {
      const existing = wsTabs().find((t) => t.kind === kind);
      if (existing) {
        setWsActiveId(existing.id);
        if (kind === "browser" && opts?.url) setBrowserSrc(opts.url);
        if (kind === "simulator" && opts?.url) setDevicePreviewUrl(opts.url);
        if (kind === "changes") view.reloadDiff();
        return;
      }
    }
    const id = `${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const nextTab: WorkspaceTab = {
      id,
      kind,
      title: opts?.title ?? DEFAULT_WS_TITLE[kind],
      url: opts?.url,
    };
    setWsTabs((prev) => [...prev, nextTab]);
    setWsActiveId(id);
    if (kind === "browser") {
      setBrowserSrc(opts?.url ?? "");
    }
    if (kind === "simulator" && opts?.url) {
      setDevicePreviewUrl(opts.url);
    }
    if (kind === "changes") view.reloadDiff();
  };

  // Network requests the gateway blocked in this session: shown once per host, with "Allow for this project".
  const [blockedHosts, setBlockedHosts] = createSignal<{ host: string; reason: string }[]>([]);
  const [gatewayMsg, setGatewayMsg] = createSignal("");
  // eslint-disable-next-line solid/reactivity -- the engine and this session's ids are fixed for the screen
  const offGateway = props.engine.onSession(machineId, sessionID, (e) => {
    if (e.type !== ("gateway.blocked" as string)) return;
    const d = (e as unknown as { data: { host?: string; reason?: string } }).data;
    if (!d?.host) return;
    setBlockedHosts((prev) =>
      prev.some((b) => b.host === d.host) ? prev : [...prev, { host: d.host!, reason: d.reason ?? "" }],
    );
  });
  onCleanup(offGateway);
  const allowHost = async (host: string) => {
    setGatewayMsg("");
    try {
      await invoke("native_engine_gateway_allow_host", { directory: effectiveDir(), host });
      setBlockedHosts((prev) => prev.filter((b) => b.host !== host));
      setGatewayMsg(`${host} is now allowed for this project. Ask the agent to try again.`);
    } catch (e) {
      setGatewayMsg(e instanceof Error ? e.message : String(e));
    }
  };

  // Keyboard shortcuts that belong to the session in front (App dispatches them; split view: the focused one).
  let sessionRoot: HTMLElement | undefined;
  const isFront = () => {
    if (!sessionRoot?.isConnected) return false;
    const a = document.activeElement;
    if (!a || a === document.body)
      return !document.querySelector(".split-pane") || !!sessionRoot.closest(".split-pane-left");
    return sessionRoot.contains(a);
  };
  const onAppShortcut = (e: Event) => {
    const id = (e as CustomEvent<string>).detail;
    if (!isFront()) return;
    if (id === "focusInput") composerBox?.focus();
    else if (id === "closeTab" && activeWsTab()) closeWorkspaceTab(activeWsTab()!.id);
  };
  document.addEventListener("random:shortcut", onAppShortcut);
  onCleanup(() => document.removeEventListener("random:shortcut", onAppShortcut));

  const closeWorkspaceTab = (id: string) => {
    const next = wsTabs().filter((t) => t.id !== id);
    setWsTabs(next);
    if (wsActiveId() === id) setWsActiveId(next[next.length - 1]?.id ?? null);
    if (next.length === 0) setWsExpanded(false);
  };

  const pinNote = (text: string, from: string) => {
    const clean = text.trim();
    if (!clean) return;
    const next = [{ id: `${Date.now()}`, text: clean, from, createdAt: Date.now() }, ...notes()];
    setNotes(next);
    saveNotes(draftKey, next);
    setNotesOpen(true);
    setOverviewOpen(true);
  };

  const removeNote = (id: string) => {
    const next = notes().filter((n) => n.id !== id);
    setNotes(next);
    saveNotes(draftKey, next);
  };

  const onShortcut = (e: KeyboardEvent) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === "i" && !e.shiftKey) {
      e.preventDefault();
      setOverviewOpen((v) => !v);
    } else if (k === "d" && e.shiftKey) {
      e.preventDefault();
      openWorkspaceTab("changes");
    } else if (k === "b" && e.shiftKey) {
      e.preventDefault();
      openWorkspaceTab("browser");
    } else if (k === "f" && e.shiftKey) {
      e.preventDefault();
      openWorkspaceTab("files");
    } else if (k === "j" && !e.shiftKey) {
      e.preventDefault();
      openWorkspaceTab("terminal");
    } else if (e.key === ";" && !e.shiftKey) {
      e.preventDefault();
      openWorkspaceTab("sidechat");
    }
  };
  document.addEventListener("keydown", onShortcut);
  onCleanup(() => document.removeEventListener("keydown", onShortcut));

  return (
    <section
      ref={sessionRoot}
      class="screen session-screen"
      data-panel={overviewOpen() && !workspaceOpen() ? "open" : undefined}
      data-workspace={workspaceOpen() ? "open" : undefined}
      aria-labelledby="session-title"
    >
      <SessionHeader
        engine={props.engine}
        machineId={machineId}
        session={session()}
        state={state}
        directory={directory()}
        tab={tab()}
        onTab={(t) => {
          if (t === "changes") {
            setTab("talk");
            openWorkspaceTab("changes");
          } else {
            setTab("talk");
          }
        }}
        changes={changes().length}
        meter={context}
        actions={props.actions}
        panelOpen={overviewOpen() && !workspaceOpen()}
        onTogglePanel={() => {
          if (workspaceOpen()) {
            setWsTabs([]);
            setWsActiveId(null);
            setWsExpanded(false);
            setOverviewOpen(true);
            return;
          }
          setOverviewOpen((v) => !v);
        }}
        browserOpen={workspaceOpen() && activeWsTab()?.kind === "browser"}
        onOpenBrowser={() => {
          if (workspaceOpen() && activeWsTab()?.kind === "browser") {
            setWsTabs([]);
            setWsActiveId(null);
            setWsExpanded(false);
          } else {
            openWorkspaceTab("browser");
          }
        }}
        onError={setActionError}
      />

      <Show when={actionError()}>
        <p class="form-error" role="alert">
          {actionError()}
        </p>
      </Show>

      <div
        ref={gridEl}
        class="session-body-grid"
        data-panel={overviewOpen() && !workspaceOpen() ? "open" : undefined}
        data-workspace={workspaceOpen() ? "open" : undefined}
        data-ws-expanded={workspaceOpen() && wsExpanded() ? "true" : undefined}
        data-resizing={resizing() ? "true" : undefined}
        style={{
          ...(wsWidth() !== null ? { "--ws-width": `${wsWidth()}px` } : {}),
          ...(inspectorWidth() !== null ? { "--inspector-width": `${inspectorWidth()}px` } : {}),
        }}
      >
        <div class="session-main-col">
          <Show when={voiceEnabled() && voice()}>
            <VoiceMode
              voice={voiceView}
              onClose={() => {
                voice()?.stop();
                disconnectRealtime();
                setVoiceEnabled(false);
                setVoiceErr("");
              }}
              onSend={(t) => {
                setVoiceEnabled(false);
                disconnectRealtime();
                setVoiceErr("");
                void promptByVoice(t);
              }}
              realtime={{
                enabled: props.settings.voice.realtime,
                connected: rtStatus()?.connected ?? false,
                connecting: rtStatus()?.connecting ?? false,
                error: rtStatus()?.error,
                onConnect: connectRealtime,
                onDisconnect: disconnectRealtime,
              }}
            />
          </Show>
          <Show when={blockedHosts().length > 0 || gatewayMsg()}>
            <div class="gateway-notice" role="status">
              <Glyph name="shield" size={16} />
              <div class="gateway-notice-body">
                <For each={blockedHosts()}>
                  {(b) => (
                    <p>
                      Blocked a network request to <strong>{b.host}</strong>
                      {b.reason ? ` — ${b.reason}` : "."}{" "}
                      <button type="button" class="btn btn-small" onClick={() => void allowHost(b.host)}>
                        Allow for this project
                      </button>
                    </p>
                  )}
                </For>
                <Show when={gatewayMsg()}>
                  <p class="muted">{gatewayMsg()}</p>
                </Show>
              </div>
              <button
                type="button"
                class="icon-btn"
                aria-label="Dismiss"
                onClick={() => {
                  setBlockedHosts([]);
                  setGatewayMsg("");
                }}
              >
                <Glyph name="close" size={14} />
              </button>
            </div>
          </Show>
          <Show when={voiceErr()}>
            <p class="form-error" role="alert">
              {voiceErr()}
            </p>
          </Show>
          <Switch>
            <Match when={tab() === "talk"}>
              <Timeline
                seenBefore={seenBefore}
                sessionKey={draftKey}
                view={view}
                settings={props.settings}
                busy={busy}
                thinkingMode={thinkingMode()}
                toolStreamMode={toolStreamMode()}
                visualBreadcrumbs={visualBreadcrumbs()}
                onRun={setRunCmd}
                onQuote={quoteIntoComposer}
                onPin={pinNote}
                onSideQuestion={setSideQuote}
              />
              <div class="dock">
                <Show when={sessionInboxItems().length > 0}>
                  <div class="inline-inbox-stack" role="region" aria-label="Action needed in this chat">
                    <For each={sessionInboxItems()}>
                      {(item) => (
                        <div class="inline-inbox-card" classList={{ "is-perm": item.kind === "permission" }}>
                          <Show when={item.kind === "form"}>
                            <div class="inline-inbox-head">
                              <span class="badge-soft">Question from agent</span>
                              <button type="button" class="link" onClick={() => props.nav.go("inbox")}>
                                View all in Inbox
                              </button>
                            </div>
                          </Show>
                          <Switch>
                            <Match when={item.kind === "permission"}>
                              <PermissionCard engine={props.engine} item={item as InboxPermission} />
                            </Match>
                            <Match when={item.kind === "form"}>
                              <FormCard engine={props.engine} item={item as InboxForm} />
                            </Match>
                          </Switch>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>
                <Show when={!busy() && changes().length > 0}>
                  <div class="changes-review-bar" role="region" aria-label="Changed files summary">
                    <button type="button" class="changes-review-meta" onClick={() => openWorkspaceTab("changes")}>
                      <span>
                        {changes().length} {changes().length === 1 ? "file" : "files"} changed
                      </span>
                      <span class="diffstat">
                        <span class="add">+{shortNumber(diffTotals().add)}</span>
                        <span class="del">−{shortNumber(diffTotals().del)}</span>
                      </span>
                      <Glyph name="chevron" size={13} />
                    </button>
                    <button type="button" class="btn btn-small" onClick={() => openWorkspaceTab("changes")}>
                      <Glyph name="file" size={13} /> Review
                    </button>
                  </div>
                </Show>
                <GoalChecklist pipeline={goalPipeline} />
                <PlanPanel messages={view.messages()} />
                <Composer
                  onQueueChange={(items) => view.setLaterQueue(items)}
                  engine={props.engine}
                  nav={props.nav}
                  machineId={machineId}
                  sessionID={sessionID}
                  directory={directory()}
                  busy={busy}
                  messages={view.messages}
                  agent={session()?.agent ?? lastAgent(view.messages()) ?? "auto"}
                  model={session()?.model ? modelValue(session()!.model!) : ""}
                  variant={session()?.model?.variant ?? ""}
                  settings={props.settings}
                  overrides={overrides}
                  onWakeCommand={(raw) => {
                    const hit = parseWakeWordCommand(raw);
                    if (!hit) return false;
                    const a = hit.action;
                    if (a.kind === "thinking") overrides.setOverride(draftKey, { thinking: a.mode });
                    else if (a.kind === "tools") overrides.setOverride(draftKey, { toolStream: a.mode });
                    else if (a.kind === "breadcrumbs")
                      overrides.setOverride(draftKey, { visual_breadcrumbs: a.enabled });
                    else if (a.kind === "review") openWorkspaceTab("changes");
                    else if (a.kind === "artifact") openWorkspaceTab("artifacts");
                    else if (a.kind === "goal") {
                      goalPipeline.defineGoal(a.title, [{ title: a.title, requiredEvidence: "cli" }]);
                    } else if (a.kind === "point") {
                      props.onSpatialAnnotate?.({
                        id: `pt-${Date.now()}`,
                        kind: "point",
                        x: Math.round(window.innerWidth * 0.5),
                        y: Math.round(window.innerHeight * 0.35),
                        label: a.label,
                      });
                    } else if (a.kind === "borrow") openWorkspaceTab("browser", { url: a.url });
                    else if (a.kind === "ast") {
                      if (a.query) setAstQuery(a.query);
                      openWorkspaceTab("ast");
                    } else if (a.kind === "peers") {
                      openWorkspaceTab("peers");
                    } else return false;
                    return true;
                  }}
                  readDraft={(key) => props.nav.draft(key)}
                  writeDraft={(key, value) => props.nav.setDraft(key, value)}
                  onBoxRef={(el) => (composerBox = el)}
                  onSent={() => view.reload()}
                  voice={{
                    supported: voiceSupported(),
                    enabled: voiceEnabled(),
                    get listening() {
                      return voiceState() === "listening" || voiceState() === "hearing";
                    },
                    toggle: () => setVoiceEnabled((v) => !v),
                  }}
                />
              </div>
            </Match>
            <Match when={tab() === "changes"}>
              <GitReviewPanel
                engine={props.engine}
                machineId={machineId}
                directory={effectiveDir()}
                sessionDiff={view.diff()}
                onQuote={quoteIntoComposer}
              />
            </Match>
          </Switch>
        </div>

        <Show when={overviewOpen() && !workspaceOpen()}>
          <div
            class="pane-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize overview pane"
            tabIndex={0}
            title="Drag to resize (double-click to reset)"
            onPointerDown={(e) => startResize("inspector", e)}
            onDblClick={() => saveWidth("inspector", null)}
            onKeyDown={(e) => onResizeKey("inspector", e)}
          />
          <aside class="inspector-panel" aria-label="Session overview">
            <div class="inspector-head">
              <h2 class="inspector-group-title">Overview</h2>
              <button
                type="button"
                class="icon-button inspector-arrange"
                aria-pressed={arranging()}
                aria-label={arranging() ? "Done arranging" : "Arrange rows"}
                title={arranging() ? "Done" : "Change the order of the rows"}
                onClick={() => setArranging((v) => !v)}
              >
                <Glyph name={arranging() ? "check" : "arrange"} size={16} />
              </button>
              <button
                type="button"
                class="icon-button"
                aria-label="Close overview"
                onClick={() => setOverviewOpen(false)}
              >
                <Glyph name="close" size={16} />
              </button>
            </div>
            <div class="inspector-body">
              <div class="inspector-overview">
                <section class="inspector-group" aria-label="Environment">
                  <div class="inspector-group-head">
                    <h3 class="inspector-group-title">Environment</h3>
                    <button
                      type="button"
                      class="icon-button"
                      aria-label="Edit environment"
                      title="Edit environment"
                      onClick={() => setEditEnvDialog(true)}
                    >
                      <Glyph name="sliders" size={14} />
                    </button>
                  </div>
                  <button
                    type="button"
                    class="inspector-row-btn"
                    aria-haspopup="menu"
                    aria-expanded={envMenu.isOpen()}
                    onClick={(e) => (envMenu.isOpen() ? envMenu.close() : envMenu.openAt({ el: e.currentTarget }))}
                  >
                    <Glyph name="server" size={14} />
                    <span class="inspector-row-label">{machineName(props.engine, machineId)}</span>
                    <span class="inspector-badge">{STATE_LABEL[state()]}</span>
                    <Glyph name="chevron" size={13} />
                  </button>
                  <Show when={envMenu.anchor()}>
                    {(a) => {
                      const entries: MenuEntry[] = [
                        { kind: "label", label: `Machine: ${machineName(props.engine, machineId)}` },
                        ...onlineMachines(props.engine)
                          .filter((c) => c.machine.id !== machineId)
                          .map((c) => ({
                            label: `Start on ${c.machine.name}`,
                            icon: "server" as const,
                            onSelect: () =>
                              props.nav.newSession(
                                directory() ? { machineId: c.machine.id, directory: directory()! } : undefined,
                              ),
                          })),
                        {
                          label: "Environment variables…",
                          icon: "sliders",
                          onSelect: () => {
                            setEnvKey("");
                            setEnvVal("");
                            setEnvDialog(true);
                          },
                        },
                        { kind: "separator" },
                        {
                          label: "Manage machines…",
                          icon: "server",
                          onSelect: () => props.nav.openSettings("machines"),
                        },
                      ];
                      return <PopupMenu label="Environment" anchor={a()} entries={entries} onClose={envMenu.close} />;
                    }}
                  </Show>
                  <button
                    type="button"
                    class="inspector-row-btn"
                    title={directory() ? `Move session from ${directory()}` : "Choose folder"}
                    onClick={() => setFolderDialog("move")}
                  >
                    <Glyph name="folder" size={14} />
                    <span class="inspector-row-label">{folderName(directory())}</span>
                    <span class="inspector-row-meta">Change</span>
                  </button>
                  <For each={extraFolders()}>
                    {(dir) => (
                      <div class="extra-folder-row" title={dir}>
                        <Glyph name="folder" size={13} />
                        <span class="inspector-row-label">{folderName(dir)}</span>
                        <button
                          type="button"
                          class="icon-button"
                          aria-label={`Remove ${folderName(dir)}`}
                          onClick={() => void removeExtraFolder(dir)}
                        >
                          <Glyph name="close" size={12} />
                        </button>
                      </div>
                    )}
                  </For>
                  <button
                    type="button"
                    class="btn btn-small"
                    disabled={extraFolders().length >= 5}
                    onClick={() => setFolderDialog("add")}
                  >
                    + Add folder ({extraFolders().length}/5)
                  </button>
                  <div class="inspector-row-btn">
                    <Glyph name="server" size={14} />
                    <span class="inspector-row-label">Show on paired phones</span>
                    <button
                      type="button"
                      role="switch"
                      aria-label="Show on paired phones"
                      aria-checked={remoteShared()}
                      class="toggle-switch"
                      onClick={() => void toggleRemoteControl()}
                    >
                      <span class="toggle-switch-knob" />
                    </button>
                  </div>
                  <p class="inspector-empty">
                    {remoteErr() ||
                      (remoteStatus()?.running
                        ? remoteShared()
                          ? "Paired phones can see and continue this session."
                          : "Hidden from paired phones."
                        : "Remote control is off. Turn it on in Settings → Remote control.")}
                  </p>
                </section>

                <section class="inspector-group inspector-orderable" aria-label="Session details">
                  <div class="inspector-item" style={{ order: overviewOrderOf("instructions") }}>
                    <Show when={arranging()}>
                      <ArrangeButtons id="instructions" order={overviewOrder()} onMove={moveOverviewRow} />
                    </Show>
                    <button
                      type="button"
                      class="inspector-row-btn"
                      onClick={() => {
                        setInstructionsDialog(true);
                        void loadInstructionsScope("project");
                      }}
                    >
                      <Glyph name="list" size={15} />
                      <span class="inspector-row-label">Instructions</span>
                      <Glyph name="chevron" size={13} />
                    </button>
                  </div>
                  <div class="inspector-item" style={{ order: overviewOrderOf("memory") }}>
                    <Show when={arranging()}>
                      <ArrangeButtons id="memory" order={overviewOrder()} onMove={moveOverviewRow} />
                    </Show>
                    <button
                      type="button"
                      class="inspector-row-btn"
                      onClick={() => {
                        setMemoryDialog(true);
                        void refetchMemoryLoaded();
                      }}
                    >
                      <Glyph name="brain" size={15} />
                      <span class="inspector-row-label">Memory</span>
                      <Glyph name="chevron" size={13} />
                    </button>
                  </div>
                  <div class="inspector-item" style={{ order: overviewOrderOf("connectors") }}>
                    <Show when={arranging()}>
                      <ArrangeButtons id="connectors" order={overviewOrder()} onMove={moveOverviewRow} />
                    </Show>
                    <button
                      type="button"
                      class="inspector-row-btn"
                      aria-expanded={connectorsOpen()}
                      onClick={() => {
                        setConnectorsOpen((v) => !v);
                        void refetchMcps();
                      }}
                    >
                      <Glyph name="sliders" size={15} />
                      <span class="inspector-row-label">Connectors</span>
                      <span class="inspector-pill">{mcps()?.length ?? 0}</span>
                      <Glyph name="chevron" size={13} />
                    </button>
                    <Show when={connectorsOpen()}>
                      <div class="inspector-subpanel">
                        <div class="row-wrap" aria-label="On-demand connector profiles">
                          <For each={MCP_PROFILES}>
                            {(prof) => (
                              <button
                                type="button"
                                class="btn btn-small"
                                title={prof.description}
                                onClick={() => {
                                  const dir = effectiveDir();
                                  if (!dir) return;
                                  void act(async () => {
                                    await applyMcpProfile(props.engine, machineId, dir, prof.id as McpProfileId);
                                    void refetchMcps();
                                  });
                                }}
                              >
                                {prof.label}
                              </button>
                            )}
                          </For>
                        </div>
                        <Show
                          when={(mcps() ?? []).length > 0}
                          fallback={<p class="inspector-empty">No external connectors.</p>}
                        >
                          <For each={mcps() ?? []}>
                            {(m) => {
                              const st = () => mcpStatusLabel(m.status);
                              const isConn = () => st() === "connected";
                              return (
                                <div class="connector-row">
                                  <span class="connector-name">{m.title || m.name}</span>
                                  <span class="connector-state" data-ok={isConn() ? "" : undefined}>
                                    {st()}
                                  </span>
                                  <button
                                    type="button"
                                    class="btn btn-small"
                                    onClick={() => void toggleMcp(m.name, isConn())}
                                  >
                                    {isConn() ? "Disconnect" : "Connect"}
                                  </button>
                                </div>
                              );
                            }}
                          </For>
                        </Show>
                      </div>
                    </Show>
                  </div>
                  <div class="inspector-item" style={{ order: overviewOrderOf("changes") }}>
                    <Show when={arranging()}>
                      <ArrangeButtons id="changes" order={overviewOrder()} onMove={moveOverviewRow} />
                    </Show>
                    <Show when={coding()}>
                      <button type="button" class="inspector-row-btn" onClick={() => openWorkspaceTab("changes")}>
                        <Glyph name="file" size={15} />
                        <span class="inspector-row-label">Changes</span>
                        <Show
                          when={changes().length > 0}
                          fallback={<span class="inspector-row-meta">{changes().length}</span>}
                        >
                          <span class="diffstat">
                            <span class="add">+{shortNumber(diffTotals().add)}</span>
                            <span class="del">−{shortNumber(diffTotals().del)}</span>
                          </span>
                        </Show>
                        <Glyph name="chevron" size={13} />
                      </button>
                    </Show>
                  </div>
                  <div class="inspector-item" style={{ order: overviewOrderOf("servers") }}>
                    <Show when={arranging()}>
                      <ArrangeButtons id="servers" order={overviewOrder()} onMove={moveOverviewRow} />
                    </Show>
                    <Show when={coding()}>
                      <button
                        type="button"
                        class="inspector-row-btn"
                        aria-expanded={serversOpen()}
                        onClick={() => {
                          setServersOpen((v) => !v);
                          void devServers.refetch();
                        }}
                      >
                        <Glyph name="terminal" size={15} />
                        <span class="inspector-row-label">Servers &amp; Terminal</span>
                        <span class="inspector-pill" title="Servers running">
                          {runningServers().length}
                        </span>
                        <Glyph name="chevron" size={13} />
                      </button>
                      <Show when={serversOpen()}>
                        <ServersPanel
                          project={directory()}
                          store={devServers}
                          onOpen={(url) => openWorkspaceTab("browser", { url })}
                          onOpenTerminal={() => openWorkspaceTab("terminal")}
                        />
                      </Show>
                    </Show>
                  </div>
                  <div class="inspector-item" style={{ order: 99 }}>
                    <button
                      type="button"
                      class="inspector-row-btn inspector-more"
                      aria-expanded={detailsMore()}
                      onClick={() => setDetailsMore((v) => !v)}
                    >
                      <Glyph name="more" size={15} />
                      <span class="inspector-row-label">{detailsMore() ? "Fewer details" : "More details"}</span>
                      <span class="inspector-row-meta">
                        {detailsMore() ? "" : "Thinking, context, plugins, skills, servers…"}
                      </span>
                      <Glyph name="chevron" size={13} />
                    </button>
                    <Show when={detailsMore()}>
                      <button
                        type="button"
                        class="inspector-row-btn"
                        aria-expanded={thinkingOpen()}
                        onClick={() => setThinkingOpen((v) => !v)}
                      >
                        <Glyph name="spark" size={15} />
                        <span class="inspector-row-label">Thinking &amp; Stream</span>
                        <span class="inspector-row-meta">{thinkingMode()}</span>
                        <Glyph name="chevron" size={13} />
                      </button>
                      <Show when={thinkingOpen()}>
                        <div class="inspector-subpanel">
                          <div class="segmented" role="group" aria-label="Thinking display">
                            <For each={THINKING_DISPLAY}>
                              {(mode) => (
                                <button
                                  type="button"
                                  aria-selected={thinkingMode() === mode}
                                  onClick={async () => {
                                    await props.engine.setSessionSettings(machineId, sessionID, { thinking: mode });
                                  }}
                                >
                                  {mode}
                                </button>
                              )}
                            </For>
                          </div>
                          <div class="segmented" role="group" aria-label="Tool stream visibility">
                            <For each={["auto", "expanded", "collapsed"] as const}>
                              {(mode) => (
                                <button
                                  type="button"
                                  aria-selected={toolStreamMode() === mode}
                                  onClick={async () => {
                                    // Map toolStream mode to verboseTools baseline
                                    // "expanded" -> verboseTools=true, "auto"/"collapsed" -> verboseTools=false
                                    // But keep the ephemeral toolStream override for "collapsed" mode
                                    if (mode === "expanded") {
                                      await props.engine.setSessionSettings(machineId, sessionID, {
                                        verboseTools: true,
                                      });
                                    } else {
                                      await props.engine.setSessionSettings(machineId, sessionID, {
                                        verboseTools: false,
                                      });
                                      overrides.setOverride(draftKey, { toolStream: mode });
                                    }
                                  }}
                                >
                                  {mode === "auto" ? "Auto tools" : mode === "expanded" ? "Expand all" : "Compact"}
                                </button>
                              )}
                            </For>
                          </div>
                          <label class="inspector-check">
                            <input
                              type="checkbox"
                              checked={visualBreadcrumbs()}
                              onChange={(e) => {
                                // visual_breadcrumbs is ephemeral per the current design
                                overrides.setOverride(draftKey, { visual_breadcrumbs: e.currentTarget.checked });
                              }}
                            />
                            <span>Visual breadcrumbs beneath summaries</span>
                          </label>
                          <p class="inspector-empty">
                            Session setting overrides the global default.
                            <Show
                              when={sessSettings().thinking !== undefined || sessSettings().verboseTools !== undefined}
                            >
                              {" "}
                              <button
                                type="button"
                                class="btn btn-small"
                                onClick={async () => {
                                  await props.engine.setSessionSettings(machineId, sessionID, {});
                                }}
                              >
                                Reset to default
                              </button>
                            </Show>
                          </p>
                        </div>
                      </Show>
                      <button
                        type="button"
                        class="inspector-row-btn"
                        aria-expanded={contextOpen()}
                        onClick={() => setContextOpen((v) => !v)}
                      >
                        <Glyph name="gauge" size={15} />
                        <span class="inspector-row-label">Context</span>
                        <span class="inspector-row-meta">
                          {context.summary()?.percent != null ? `${context.summary()!.percent}%` : "—"}
                        </span>
                        <Glyph name="chevron" size={13} />
                      </button>
                      <Show when={contextOpen()}>
                        <div class="inspector-subpanel">
                          <Show
                            when={context.summary()}
                            fallback={<p class="inspector-empty">Context usage not loaded yet.</p>}
                          >
                            {(sum) => (
                              <>
                                <div class="ctx-head" data-level={sum().level}>
                                  <strong>{sum().percent}% used</strong>
                                  <span class="muted">
                                    {shortNumber(sum().used)} / {shortNumber(sum().limit)}
                                  </span>
                                </div>
                                {/* One stacked bar: each part of the window in its own colour, then free space. */}
                                <div
                                  class="ctx-stack"
                                  role="img"
                                  aria-label={`${sum().percent}% of the context window used`}
                                >
                                  <For each={sum().parts}>
                                    {(p, i) => (
                                      <span
                                        style={{
                                          width: `${Math.max(0, (p.tokens / Math.max(1, sum().limit)) * 100)}%`,
                                          background: CTX_COLORS[i() % CTX_COLORS.length],
                                        }}
                                        title={`${p.label}: ${shortNumber(p.tokens)}`}
                                      />
                                    )}
                                  </For>
                                </div>
                                <ul class="inspector-ctx-parts">
                                  <For each={sum().parts}>
                                    {(p, i) => (
                                      <li>
                                        <span
                                          class="ctx-swatch"
                                          style={{ background: CTX_COLORS[i() % CTX_COLORS.length] }}
                                        />
                                        <span class="ctx-label">{p.label}</span>
                                        <span class="muted">{shortNumber(p.tokens)}</span>
                                        <span>{p.percent}%</span>
                                      </li>
                                    )}
                                  </For>
                                  <li>
                                    <span class="ctx-swatch ctx-swatch-free" />
                                    <span class="ctx-label">Free space</span>
                                    <span class="muted">{shortNumber(Math.max(0, sum().limit - sum().used))}</span>
                                    <span>{Math.max(0, 100 - sum().percent)}%</span>
                                  </li>
                                </ul>
                                <Show when={scopedCfg().autoCompactPercent > 0}>
                                  <p class="inspector-empty">
                                    {(() => {
                                      const trigger = (sum().limit * scopedCfg().autoCompactPercent) / 100;
                                      const left = trigger - sum().used;
                                      return left > 0
                                        ? `${shortNumber(left)} until auto-compact`
                                        : "Compacts before the next reply";
                                    })()}
                                  </p>
                                </Show>
                                <button
                                  type="button"
                                  class="btn btn-small"
                                  disabled={context.compacting()}
                                  onClick={() => void context.compact()}
                                >
                                  {context.compacting() ? "Compacting…" : "Compact session"}
                                </button>
                                <label class="field field-inline">
                                  <span>Auto-compact ({scopedCfg().autoCompactSource})</span>
                                  <select
                                    value={String(scopedCfg().autoCompactPercent)}
                                    onChange={(e) =>
                                      setScopePatch("session", draftKey, {
                                        autoCompactPercent: Number(e.currentTarget.value),
                                      })
                                    }
                                  >
                                    <For each={AUTO_COMPACT_PERCENTS}>
                                      {(pct) => (
                                        <option value={String(pct)}>
                                          {pct === 0
                                            ? "Off"
                                            : `${pct}% (${shortNumber((sum().limit * pct) / 100)})${
                                                (sum().limit * pct) / 100 <= sum().used ? " · would compact now" : ""
                                              }`}
                                        </option>
                                      )}
                                    </For>
                                  </select>
                                </label>
                              </>
                            )}
                          </Show>
                        </div>
                      </Show>
                      <button
                        type="button"
                        class="inspector-row-btn"
                        aria-expanded={pluginsOpen()}
                        onClick={() => setPluginsOpen((v) => !v)}
                      >
                        <Glyph name="cube" size={15} />
                        <span class="inspector-row-label">Plugins</span>
                        <span class="inspector-pill">
                          {(plugins() ?? []).filter((p) => !isRuntimePlugin(p)).length}
                        </span>
                        <Glyph name="chevron" size={13} />
                      </button>
                      <Show when={pluginsOpen()}>
                        <div class="inspector-subpanel">
                          <Show when={(plugins() ?? []).some((p) => isRuntimePlugin(p))}>
                            <p class="inspector-empty">
                              {(plugins() ?? []).filter((p) => isRuntimePlugin(p)).length} built into the engine, loaded
                              at run time.
                            </p>
                          </Show>
                          <Show
                            when={(plugins() ?? []).some((p) => !isRuntimePlugin(p))}
                            fallback={<p class="inspector-empty">No add-on plugins. Add some in Plugins.</p>}
                          >
                            <For each={(plugins() ?? []).filter((p) => !isRuntimePlugin(p))}>
                              {(p) => {
                                const rec = p as {
                                  id?: string;
                                  source?: { path?: string } | string;
                                  state?: { status?: string };
                                };
                                return (
                                  <div class="connector-row">
                                    <span class="connector-name">
                                      {rec.id ||
                                        (typeof rec.source === "string" ? rec.source : (rec.source?.path ?? "plugin"))}
                                    </span>
                                    <span
                                      class="connector-state"
                                      data-ok={rec.state?.status === "active" ? "" : undefined}
                                    >
                                      {rec.state?.status ?? "loaded"}
                                    </span>
                                  </div>
                                );
                              }}
                            </For>
                          </Show>
                        </div>
                      </Show>
                      <button
                        type="button"
                        class="inspector-row-btn"
                        aria-expanded={skillsOpen()}
                        onClick={() => setSkillsOpen((v) => !v)}
                      >
                        <Glyph name="spark" size={15} />
                        <span class="inspector-row-label">Skills</span>
                        <span class="inspector-pill">{skills()?.length ?? 0}</span>
                        <Glyph name="chevron" size={13} />
                      </button>
                      <Show when={skillsOpen()}>
                        <div class="inspector-subpanel">
                          <p class="inspector-empty">
                            Enabled skills auto-connect to this session automatically when relevant.
                          </p>
                          <Show
                            when={(skills() ?? []).length > 0}
                            fallback={<p class="inspector-empty">No skills loaded.</p>}
                          >
                            <For each={skills() ?? []}>
                              {(sk) => {
                                const rec = sk as { id?: string; name?: string; description?: string };
                                const name = rec.name || rec.id || "skill";
                                const sid = rec.id || name;
                                const skillFallback = isSkillAutoConnected(sid, props.settings.skills);
                                const enabled = () => scopedCfg().isSkillEnabled(sid, skillFallback);
                                return (
                                  <div class="connector-row">
                                    <span class="connector-name" title={rec.description ?? name}>
                                      {name}
                                    </span>
                                    <span class="connector-state" data-ok={enabled() ? "" : undefined}>
                                      {enabled() ? "auto" : "off"}
                                    </span>
                                    <Show when={props.onToggleSkill}>
                                      <button
                                        type="button"
                                        class="btn btn-small"
                                        onClick={() => props.onToggleSkill?.(sid)}
                                      >
                                        {enabled() ? "Turn off" : "Enable"}
                                      </button>
                                    </Show>
                                  </div>
                                );
                              }}
                            </For>
                          </Show>
                        </div>
                      </Show>
                      <Show when={coding()}>
                        <button type="button" class="inspector-row-btn" onClick={() => openWorkspaceTab("ast")}>
                          <Glyph name="spark" size={15} />
                          <span class="inspector-row-label">Symbols &amp; AST</span>
                          <Glyph name="chevron" size={13} />
                        </button>
                      </Show>
                      <Show when={coding()}>
                        <button type="button" class="inspector-row-btn" onClick={() => openWorkspaceTab("peers")}>
                          <Glyph name="chat" size={15} />
                          <span class="inspector-row-label">Peer Sessions</span>
                          <Glyph name="chevron" size={13} />
                        </button>
                      </Show>
                      <button type="button" class="inspector-row-btn" onClick={() => openWorkspaceTab("files")}>
                        <Glyph name="folder" size={15} />
                        <span class="inspector-row-label">Files</span>
                        <Glyph name="chevron" size={13} />
                      </button>
                      <button
                        type="button"
                        class="inspector-row-btn"
                        aria-expanded={notesOpen()}
                        onClick={() => setNotesOpen((v) => !v)}
                      >
                        <Glyph name="pin" size={15} />
                        <span class="inspector-row-label">Pinned notes</span>
                        <span class="inspector-pill">{notes().length}</span>
                        <Glyph name="chevron" size={13} />
                      </button>
                      <Show when={notesOpen()}>
                        <div class="inspector-subpanel">
                          <Show
                            when={notes().length > 0}
                            fallback={
                              <p class="inspector-empty">
                                No pinned notes yet. Use <strong>Pin note</strong> on any chat message.
                              </p>
                            }
                          >
                            <ul class="pinned-notes">
                              <For each={notes()}>
                                {(n) => (
                                  <li class="pinned-note">
                                    <div class="pinned-note-head">
                                      <span class="muted">{n.from}</span>
                                      <div class="pinned-note-actions">
                                        <button
                                          type="button"
                                          class="btn btn-small"
                                          onClick={() => quoteIntoComposer(n.text)}
                                        >
                                          Quote
                                        </button>
                                        <button type="button" class="btn btn-small" onClick={() => removeNote(n.id)}>
                                          Unpin
                                        </button>
                                      </div>
                                    </div>
                                    <p class="pinned-note-text">{n.text}</p>
                                  </li>
                                )}
                              </For>
                            </ul>
                          </Show>
                        </div>
                      </Show>
                    </Show>
                  </div>
                </section>

                <section class="inspector-group" aria-label="Subagents">
                  <div class="inspector-group-head">
                    <h3 class="inspector-group-title">
                      <button
                        type="button"
                        class="inspector-group-toggle"
                        aria-expanded={groupOpen("subagents")}
                        aria-controls="overview-subagents"
                        onClick={() => toggleGroup("subagents")}
                      >
                        <Glyph name="chevron" size={12} />
                        Subagents
                      </button>
                    </h3>
                    <span class="inspector-pill">{childSessions().length}</span>
                  </div>
                  <div id="overview-subagents" hidden={!groupOpen("subagents")}>
                    <Show
                      when={childSessions().length > 0}
                      fallback={<p class="inspector-empty">No subagent chats in this session.</p>}
                    >
                      <ul class="inspector-sublist">
                        <For each={childSessions()}>
                          {(r) => (
                            <li>
                              <button
                                type="button"
                                class="inspector-row-btn"
                                onClick={() => props.nav.openSplit({ machineId: r.machineId, sessionID: r.session.id })}
                              >
                                <span class="stack-dot" data-dot={r.state} aria-hidden="true" />
                                <span class="inspector-row-label">{sessionTitle(r.session)}</span>
                                <span class="inspector-row-meta">{STATE_LABEL[r.state]}</span>
                              </button>
                            </li>
                          )}
                        </For>
                      </ul>
                    </Show>
                  </div>
                </section>

                <Show when={props.engine.driver(machineId).kind === "native"}>
                  <section class="inspector-group" aria-label="Activity">
                    <div class="inspector-group-head">
                      <h3 class="inspector-group-title">
                        <button
                          type="button"
                          class="inspector-group-toggle"
                          aria-expanded={groupOpen("activity")}
                          aria-controls="overview-activity"
                          onClick={() => toggleGroup("activity")}
                        >
                          <Glyph name="chevron" size={12} />
                          Activity
                        </button>
                      </h3>
                    </div>
                    <Show when={groupOpen("activity")}>
                      <div id="overview-activity">
                        <SessionActivity engine={props.engine} machineId={machineId} sessionID={sessionID} />
                      </div>
                    </Show>
                  </section>
                </Show>

                <section class="inspector-group" aria-label="Background tasks">
                  <div class="inspector-group-head">
                    <h3 class="inspector-group-title">Background Tasks</h3>
                    <button type="button" class="btn btn-small" onClick={() => openWorkspaceTab("tasks")}>
                      {bgTasks().length} · Open
                    </button>
                  </div>
                  <Show when={bgTasks().length > 0} fallback={<p class="inspector-empty">No other active sessions.</p>}>
                    <ul class="inspector-sublist">
                      <For each={bgTasks().slice(0, 6)}>
                        {(r) => (
                          <li>
                            <button
                              type="button"
                              class="inspector-row-btn"
                              onClick={() => props.nav.openSession({ machineId: r.machineId, sessionID: r.session.id })}
                            >
                              <span class="stack-dot" data-dot={r.state} aria-hidden="true" />
                              <span class="inspector-row-label">{sessionTitle(r.session)}</span>
                              <span class="inspector-row-meta">{STATE_LABEL[r.state]}</span>
                            </button>
                          </li>
                        )}
                      </For>
                    </ul>
                  </Show>
                </section>
              </div>
            </div>
          </aside>
        </Show>

        <Show when={workspaceOpen()}>
          <Show when={!wsExpanded()}>
            <div
              class="pane-resizer"
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize workspace pane"
              tabIndex={0}
              title="Drag to resize (double-click to reset)"
              onPointerDown={(e) => startResize("workspace", e)}
              onDblClick={() => saveWidth("workspace", null)}
              onKeyDown={(e) => onResizeKey("workspace", e)}
            />
          </Show>
          <aside class="workspace-pane" aria-label="Workspace">
            <div class="ws-head">
              <div class="ws-tabs" role="tablist" aria-label="Workspace tabs">
                <For each={wsTabs()}>
                  {(wtab) => {
                    const isActive = () => activeWsTab()?.id === wtab.id;
                    return (
                      <div
                        class="ws-tab"
                        role="tab"
                        aria-selected={isActive()}
                        data-active={isActive() ? "true" : undefined}
                        onClick={() => {
                          setWsActiveId(wtab.id);
                          if (wtab.kind === "browser") {
                            setBrowserSrc(wtab.url ?? "");
                          }
                          if (wtab.kind === "changes") view.reloadDiff();
                        }}
                      >
                        <Glyph name={WS_ICON[wtab.kind]} size={14} />
                        <span>{wtab.title}</span>
                        <button
                          type="button"
                          class="ws-tab-close"
                          aria-label={`Close ${wtab.title}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            closeWorkspaceTab(wtab.id);
                          }}
                        >
                          <Glyph name="close" size={11} />
                        </button>
                      </div>
                    );
                  }}
                </For>
                <button
                  type="button"
                  class="icon-button"
                  aria-label="Add workspace tab"
                  title="Open tool in workspace"
                  aria-haspopup="menu"
                  aria-expanded={wsAddMenu.isOpen()}
                  onClick={(e) => (wsAddMenu.isOpen() ? wsAddMenu.close() : wsAddMenu.openAt({ el: e.currentTarget }))}
                >
                  <Glyph name="plus" size={15} />
                </button>
                <Show when={wsAddMenu.anchor()}>
                  {(a) => (
                    <PopupMenu
                      label="Workspace tools"
                      anchor={a()}
                      entries={[
                        {
                          label: "New tab launcher",
                          icon: "plus",
                          onSelect: () => openWorkspaceTab("launcher", { forceNew: true }),
                        },
                        { kind: "separator" },
                        { label: "Review & Git", icon: "file", onSelect: () => openWorkspaceTab("changes") },
                        { label: "Symbols & AST", icon: "spark", onSelect: () => openWorkspaceTab("ast") },
                        { label: "Peer Sessions", icon: "chat", onSelect: () => openWorkspaceTab("peers") },
                        { label: "Artifacts", icon: "cube", onSelect: () => openWorkspaceTab("artifacts") },
                        {
                          label: "Browser & Telemetry",
                          icon: "globe",
                          onSelect: () => openWorkspaceTab("browser", { forceNew: true }),
                        },
                        { label: "Files", icon: "folder", onSelect: () => openWorkspaceTab("files") },
                        { label: "Terminal", icon: "terminal", onSelect: () => openWorkspaceTab("terminal") },
                        {
                          label: "Simulators (iOS, Android)",
                          icon: "smartphone",
                          onSelect: () => openWorkspaceTab("simulator"),
                        },
                        {
                          label: "DB & HTTP Inspector",
                          icon: "sliders",
                          onSelect: () => openWorkspaceTab("inspectors"),
                        },
                        { kind: "separator" },
                        { label: "Side chat", icon: "chat", onSelect: () => openWorkspaceTab("sidechat") },
                        { label: "Background tasks", icon: "list", onSelect: () => openWorkspaceTab("tasks") },
                      ]}
                      onClose={wsAddMenu.close}
                    />
                  )}
                </Show>
              </div>
              <button
                type="button"
                class="icon-button"
                aria-label={wsExpanded() ? "Dock workspace" : "Expand workspace"}
                title={wsExpanded() ? "Dock beside chat" : "Expand full width"}
                onClick={() => setWsExpanded((v) => !v)}
              >
                <Glyph name="panel" size={15} />
              </button>
              <button
                type="button"
                class="icon-button"
                aria-label="Close workspace"
                title="Close workspace"
                onClick={() => {
                  setWsTabs([]);
                  setWsActiveId(null);
                  setWsExpanded(false);
                }}
              >
                <Glyph name="close" size={15} />
              </button>
            </div>
            <div class="ws-body">
              <Switch>
                <Match when={activeWsTab()?.kind === "launcher"}>
                  <div class="ws-launcher-list" role="menu" aria-label="Open tool">
                    <Show when={coding()}>
                      <button type="button" class="ws-launcher-item" onClick={() => openWorkspaceTab("changes")}>
                        <Glyph name="file" size={16} />
                        <span>Changes</span>
                        <span class="ws-launcher-key">⇧⌘D</span>
                      </button>
                    </Show>
                    <button
                      type="button"
                      class="ws-launcher-item"
                      onClick={() => openWorkspaceTab("browser", { forceNew: true })}
                    >
                      <Glyph name="globe" size={16} />
                      <span>Browser</span>
                      <span class="ws-launcher-key">⇧⌘B</span>
                    </button>
                    <button type="button" class="ws-launcher-item" onClick={() => openWorkspaceTab("files")}>
                      <Glyph name="folder" size={16} />
                      <span>Files</span>
                      <span class="ws-launcher-key">⇧⌘F</span>
                    </button>
                    <Show when={coding()}>
                      <button type="button" class="ws-launcher-item" onClick={() => openWorkspaceTab("terminal")}>
                        <Glyph name="terminal" size={16} />
                        <span>Terminal</span>
                        <span class="ws-launcher-key">⌘J</span>
                      </button>
                    </Show>
                    <button type="button" class="ws-launcher-item" onClick={() => openWorkspaceTab("sidechat")}>
                      <Glyph name="chat" size={16} />
                      <span>Side chat</span>
                      <span class="ws-launcher-key">⌘;</span>
                    </button>
                    <button type="button" class="ws-launcher-item" onClick={() => openWorkspaceTab("tasks")}>
                      <Glyph name="list" size={16} />
                      <span>Background tasks</span>
                    </button>
                    <Show when={coding()}>
                      <button type="button" class="ws-launcher-item" onClick={() => openWorkspaceTab("simulator")}>
                        <Glyph name="smartphone" size={16} />
                        <span>Simulators (iOS, Android)</span>
                      </button>
                    </Show>
                    <Show when={coding()}>
                      <button type="button" class="ws-launcher-item" onClick={() => openWorkspaceTab("ast")}>
                        <Glyph name="spark" size={16} />
                        <span>Symbols &amp; AST</span>
                      </button>
                    </Show>
                    <Show when={coding()}>
                      <button type="button" class="ws-launcher-item" onClick={() => openWorkspaceTab("peers")}>
                        <Glyph name="chat" size={16} />
                        <span>Peer Sessions</span>
                      </button>
                    </Show>
                  </div>
                </Match>
                <Match when={activeWsTab()?.kind === "changes"}>
                  <GitReviewPanel
                    engine={props.engine}
                    machineId={machineId}
                    directory={effectiveDir()}
                    sessionDiff={view.diff()}
                    onQuote={quoteIntoComposer}
                  />
                </Match>
                <Match when={activeWsTab()?.kind === "artifacts"}>
                  <ArtifactPanel
                    store={artifactStore}
                    onSteerComment={(comment) => {
                      const client = props.engine.client(machineId);
                      void act(() =>
                        client.session.prompt({
                          sessionID,
                          text: comment,
                          delivery: "steer",
                        }),
                      );
                    }}
                  />
                </Match>
                <Match when={activeWsTab()?.kind === "browser"}>
                  <BrowserPanel
                    initialUrl={activeWsTab()?.url || browserSrc()}
                    projectDir={directory()}
                    browserSettings={props.settings.browser}
                    launchServers={runningServers().map((srv) => ({
                      name: srv.name,
                      port: srv.port ? `:${srv.port}` : undefined,
                      url: srv.url ?? undefined,
                    }))}
                    customServers={(devServers.view()?.servers ?? [])
                      .filter((srv) => !isLive(srv))
                      .map((srv) => ({
                        name: srv.name,
                        command: srv.name,
                        url: srv.port ? `http://localhost:${srv.port}` : undefined,
                      }))}
                    onStartServer={(name) => {
                      const dir = directory();
                      if (dir) void startServer(dir, name).catch((e) => setActionError(String(e?.message ?? e)));
                    }}
                    onOpenTerminal={() => openWorkspaceTab("terminal")}
                    onOpenInDevices={(url) => openWorkspaceTab("simulator", { url })}
                    onQuote={quoteIntoComposer}
                    onUrlChange={(url) => {
                      setBrowserSrc(url);
                      const active = activeWsTab();
                      if (active && active.kind === "browser") {
                        let hostTitle = url;
                        try {
                          hostTitle = new URL(url).host || url;
                        } catch {
                          // keep raw url
                        }
                        setWsTabs((prev) =>
                          prev.map((t) => (t.id === active.id ? { ...t, title: hostTitle, url } : t)),
                        );
                      }
                    }}
                  />
                </Match>
                <Match when={activeWsTab()?.kind === "terminal"}>
                  <TerminalPanel
                    scope={terminalScope(machineId, sessionID)}
                    cwd={effectiveDir()}
                    folders={allFolders()}
                    onSelectFolder={setActiveFolder}
                  />
                </Match>
                <Match when={activeWsTab()?.kind === "files"}>
                  <div class="files-panel">
                    <Show when={allFolders().length > 1}>
                      <label class="field field-inline">
                        <span>Folder</span>
                        <select
                          value={effectiveDir()}
                          onChange={(e) => {
                            setActiveFolder(e.currentTarget.value);
                            setFilePath("");
                            setEditingFile(null);
                          }}
                        >
                          <For each={allFolders()}>{(d) => <option value={d}>{folderName(d)}</option>}</For>
                        </select>
                      </label>
                    </Show>
                    <Show
                      when={editingFile()}
                      fallback={
                        <>
                          <div class="inspector-group-head">
                            <span class="inspector-row-label">{filePath() || folderName(effectiveDir())}</span>
                            <Show when={filePath()}>
                              <button
                                type="button"
                                class="btn btn-small"
                                onClick={() => {
                                  const parts = filePath().split("/").filter(Boolean);
                                  parts.pop();
                                  setFilePath(parts.join("/"));
                                }}
                              >
                                Up
                              </button>
                            </Show>
                          </div>
                          <Show
                            when={(files() ?? []).length > 0}
                            fallback={<p class="inspector-empty">No files found in this folder.</p>}
                          >
                            <ul class="files-list">
                              <For each={files() ?? []}>
                                {(entry) => (
                                  <li class="file-row">
                                    <button
                                      type="button"
                                      class="inspector-row-btn"
                                      onClick={() => {
                                        if (entry.type === "directory") setFilePath(entry.path);
                                        else openFileForEdit(entry.path);
                                      }}
                                    >
                                      <Glyph name={entry.type === "directory" ? "folder" : "file"} size={14} />
                                      <span class="inspector-row-label">
                                        {entry.path.split("/").pop() || entry.path}
                                      </span>
                                    </button>
                                  </li>
                                )}
                              </For>
                            </ul>
                          </Show>
                        </>
                      }
                    >
                      {(path) => (
                        <CodeEditor
                          engine={props.engine}
                          machineId={machineId}
                          directory={effectiveDir()}
                          path={path()}
                          native={props.engine.driver(machineId).kind === "native"}
                          busy={busy()}
                          onClose={() => setEditingFile(null)}
                          onQuote={quoteIntoComposer}
                          onAsk={async (text) => {
                            await props.engine
                              .client(machineId)
                              .session.prompt({ sessionID, text, ...(busy() ? { delivery: "steer" as const } : {}) });
                            view.reload();
                          }}
                          registerReload={(fn) => {
                            fileChangeListeners.add(fn);
                            return () => fileChangeListeners.delete(fn);
                          }}
                        />
                      )}
                    </Show>
                  </div>
                </Match>
                <Match when={activeWsTab()?.kind === "simulator"}>
                  <DevicePanel
                    initialUrl={devicePreviewUrl() || browserSrc()}
                    quickUrls={(launchServers() ?? []).map((s) => ({ name: s.name, url: s.url }))}
                    onQuote={quoteIntoComposer}
                  />
                </Match>
                <Match when={activeWsTab()?.kind === "ast"}>
                  <AstPanel
                    engine={props.engine}
                    machineId={machineId}
                    directory={effectiveDir()}
                    initialQuery={astQuery()}
                    onOpenFile={(path) => {
                      openWorkspaceTab("files");
                      openFileForEdit(path);
                    }}
                    onQuote={quoteIntoComposer}
                  />
                </Match>
                <Match when={activeWsTab()?.kind === "peers"}>
                  <PeerSessionsPanel
                    engine={props.engine}
                    nav={props.nav}
                    machineId={machineId}
                    sessionID={sessionID}
                    directory={effectiveDir()}
                  />
                </Match>
                <Match when={activeWsTab()?.kind === "inspectors"}>
                  <InspectorToolsPanel directory={effectiveDir()} />
                </Match>
                <Match when={activeWsTab()?.kind === "sidechat"}>
                  <div class="sidechat-panel">
                    <div class="sidechat-messages">
                      <p class="sidechat-empty">Ask a quick question without cluttering the main conversation.</p>
                    </div>
                    <form
                      class="sidechat-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        const q = sideChatInput().trim();
                        if (!q) return;
                        setSideQuote(q);
                        setSideChatInput("");
                      }}
                    >
                      <input
                        placeholder="Ask a quick question"
                        value={sideChatInput()}
                        onInput={(e) => setSideChatInput(e.currentTarget.value)}
                      />
                      <button
                        type="submit"
                        class="icon-button"
                        aria-label="Send side question"
                        disabled={!sideChatInput().trim()}
                      >
                        <Glyph name="send" size={16} />
                      </button>
                    </form>
                  </div>
                </Match>
                <Match when={activeWsTab()?.kind === "tasks"}>
                  <div class="tasks-panel">
                    <div class="inspector-group-head">
                      <h3 class="inspector-group-title">Active &amp; Recent Tasks ({bgTasks().length})</h3>
                    </div>
                    <Show
                      when={bgTasks().length > 0}
                      fallback={<p class="empty-note">No background tasks or other active sessions right now.</p>}
                    >
                      <ul class="inspector-sublist">
                        <For each={bgTasks()}>
                          {(r) => (
                            <li>
                              <button
                                type="button"
                                class="inspector-row-btn"
                                onClick={() =>
                                  props.nav.openSession({ machineId: r.machineId, sessionID: r.session.id })
                                }
                              >
                                <span class="stack-dot" data-dot={r.state} aria-hidden="true" />
                                <span class="inspector-row-label">{sessionTitle(r.session)}</span>
                                <span class="inspector-row-meta">{STATE_LABEL[r.state]}</span>
                              </button>
                            </li>
                          )}
                        </For>
                      </ul>
                    </Show>
                  </div>
                </Match>
              </Switch>
            </div>
          </aside>
        </Show>
      </div>

      <Show when={folderDialog()}>
        {(kind) => (
          <FolderPicker
            engine={props.engine}
            machineId={machineId}
            machineName={machineName(props.engine, machineId)}
            start={directory()}
            onClose={() => setFolderDialog(null)}
            onPick={(dir) => {
              const mode = kind();
              setFolderDialog(null);
              if (mode === "move") void movePrimaryFolder(dir);
              else void addExtraFolder(dir);
            }}
          />
        )}
      </Show>

      <Show when={instructionsDialog()}>
        <Dialog
          title={
            instrScope() === "personal" ? "Personal instructions" : `Instructions for ${folderName(effectiveDir())}`
          }
          wide
          onClose={() => setInstructionsDialog(false)}
        >
          <div class="modal-doc-body">
            <Show
              when={instrScope() !== "personal"}
              fallback={
                <div class="modal-doc-meta">
                  <button type="button" class="btn btn-small" onClick={() => void loadInstructionsScope("project")}>
                    &lt; Project instructions
                  </button>
                  <span class="muted">Applies to all your projects on this machine.</span>
                </div>
              }
            >
              <div class="segmented" role="tablist" aria-label="Instructions scope">
                <button
                  type="button"
                  role="tab"
                  aria-selected={instrScope() === "project"}
                  onClick={() => void loadInstructionsScope("project")}
                >
                  Everyone on this project
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={instrScope() === "local"}
                  onClick={() => void loadInstructionsScope("local")}
                >
                  Only me
                </button>
              </div>
              <p class="muted">
                {instrScope() === "project"
                  ? "Shared with teammates once committed."
                  : "Private to your machine; not committed to git."}
              </p>
            </Show>
            <textarea
              class="modal-doc-editor"
              value={instrLoading() ? "Loading…" : instrText()}
              disabled={instrLoading()}
              placeholder="Write markdown instructions for agents working here…"
              onInput={(e) => {
                setInstrText(e.currentTarget.value);
                setInstrMsg("");
              }}
            />
            <div class="modal-doc-meta">
              <code class="muted">{instrFileName()}</code>
              <Show when={scopedCfg().instructions}>
                <p class="muted">
                  Scope-stored instructions from <strong>{scopedCfg().instructionsSource}</strong>.
                </p>
              </Show>
              <Show when={instrScope() !== "personal"}>
                <button type="button" class="link-btn" onClick={() => void loadInstructionsScope("personal")}>
                  Personal instructions &gt;
                </button>
              </Show>
            </div>
            <Show when={instrMsg()}>
              <p class="muted">{instrMsg()}</p>
            </Show>
            <div class="dialog-actions">
              <button type="button" class="btn" onClick={() => setInstructionsDialog(false)}>
                Close
              </button>
              <button
                type="button"
                class="btn btn-primary"
                disabled={instrSaving() || instrLoading() || instrText() === instrSavedText()}
                onClick={() => void saveInstructionsScope()}
              >
                {instrSaving() ? "Saving…" : "Save"}
              </button>
            </div>
          </div>
        </Dialog>
      </Show>

      <Show when={memoryDialog()}>
        <Dialog title="Memory" wide onClose={() => setMemoryDialog(false)}>
          <MemoryPanel store={memoryStore()} hasProject={!!effectiveDir()} loaded={memoryLoaded() ?? null} />
        </Dialog>
      </Show>

      <Show when={editEnvDialog()}>
        <Dialog title="Edit environment" wide onClose={() => setEditEnvDialog(false)}>
          <div class="modal-doc-body">
            <label class="field">
              <span>Name</span>
              <div class="env-name-pill">
                <Glyph name="server" size={14} />
                <span>
                  {machineName(props.engine, machineId)} · {folderName(directory())}
                </span>
              </div>
            </label>
            <div class="modal-doc-meta">
              <span class="muted">Folders</span>
              <button
                type="button"
                class="btn btn-small"
                disabled={extraFolders().length >= 5}
                onClick={() => {
                  setEditEnvDialog(false);
                  setFolderDialog("add");
                }}
              >
                + Add
              </button>
            </div>
            <div class="env-card">
              <div class="server-info">
                <span class="server-name">{folderName(directory())}</span>
                <button
                  type="button"
                  class="link-btn"
                  onClick={() => {
                    setEditEnvDialog(false);
                    setInstructionsDialog(true);
                    void loadInstructionsScope("project");
                  }}
                >
                  CLAUDE.md &gt;
                </button>
              </div>
              <span class="muted">Primary</span>
            </div>
            <For each={extraFolders()}>
              {(dir) => (
                <div class="env-card">
                  <span class="server-name">{folderName(dir)}</span>
                  <button type="button" class="btn btn-small" onClick={() => void removeExtraFolder(dir)}>
                    Remove
                  </button>
                </div>
              )}
            </For>
            <button
              type="button"
              class="env-card env-card-btn"
              onClick={() => {
                setEditEnvDialog(false);
                setMemoryDialog(true);
                void refetchMemoryLoaded();
              }}
            >
              <div class="server-info">
                <span class="server-name">Memory</span>
                <span class="muted">.random/memory/</span>
              </div>
              <Glyph name="chevron" size={14} />
            </button>
            <button
              type="button"
              class="env-card env-card-btn"
              onClick={() => {
                setEditEnvDialog(false);
                setEnvKey("");
                setEnvVal("");
                setEnvDialog(true);
              }}
            >
              <div class="server-info">
                <span class="server-name">Environment variables</span>
                <span class="muted">Manage variables for this session</span>
              </div>
              <Glyph name="chevron" size={14} />
            </button>
            <div class="dialog-actions">
              <button type="button" class="btn" onClick={() => setEditEnvDialog(false)}>
                Cancel
              </button>
              <button type="button" class="btn btn-primary" onClick={() => setEditEnvDialog(false)}>
                Save
              </button>
            </div>
          </div>
        </Dialog>
      </Show>

      <Show when={envDialog()}>
        <Dialog title="Session environment variables" onClose={() => setEnvDialog(false)}>
          <form
            class="form"
            onSubmit={(e) => {
              e.preventDefault();
              const k = envKey().trim();
              if (!k) return;
              void act(async () => {
                await props.engine.setSessionEnv(machineId, sessionID, { [k]: envVal() });
                setEnvDialog(false);
              });
            }}
          >
            <div class="env-var-row">
              <label class="field">
                <span>Variable name</span>
                <input
                  value={envKey()}
                  placeholder="NODE_ENV"
                  onInput={(e) => setEnvKey(e.currentTarget.value)}
                  autofocus
                />
              </label>
              <label class="field">
                <span>Value</span>
                <input value={envVal()} placeholder="development" onInput={(e) => setEnvVal(e.currentTarget.value)} />
              </label>
            </div>
            <div class="dialog-actions">
              <button type="button" class="btn" onClick={() => setEnvDialog(false)}>
                Cancel
              </button>
              <button type="submit" class="btn btn-primary" disabled={!envKey().trim()}>
                Apply
              </button>
            </div>
          </form>
        </Dialog>
      </Show>

      <Show when={sideQuote()}>
        {(q) => (
          <SideQuestionDialog
            quote={q()}
            engine={props.engine}
            nav={props.nav}
            machineId={machineId}
            directory={directory()}
            onClose={() => setSideQuote(null)}
            onError={setActionError}
          />
        )}
      </Show>

      <Show when={runCmd()}>
        {(cmd) => (
          <Dialog title="Run this command?" onClose={() => setRunCmd(null)}>
            <p>
              It runs in <strong>{directory() ?? "the session's folder"}</strong>
              {props.engine.machines().length > 1 ? ` on ${machineName(props.engine, machineId)}` : ""}. The output
              shows in the conversation.
            </p>
            <pre class="run-preview">
              <code>{cmd()}</code>
            </pre>
            <div class="dialog-actions">
              <button type="button" class="btn" onClick={() => setRunCmd(null)}>
                Cancel
              </button>
              <Show when={machineId === "local"}>
                <button
                  type="button"
                  class="btn"
                  title="Run it in a terminal tab beside the conversation, where you can see and type into it"
                  onClick={() =>
                    void act(async () => {
                      const command = cmd();
                      setRunCmd(null);
                      await runInKeptTerminal(terminalScope(machineId, sessionID), {
                        cwd: effectiveDir() || directory() || "",
                        command,
                      });
                      openWorkspaceTab("terminal");
                    })
                  }
                >
                  <Glyph name="terminal" size={16} /> Run in terminal
                </button>
              </Show>
              <button
                type="button"
                class="btn btn-primary"
                autofocus
                onClick={() =>
                  void act(async () => {
                    const command = cmd();
                    setRunCmd(null);
                    await props.engine.client(machineId).session.shell({ sessionID, command });
                    setTab("talk");
                  })
                }
              >
                <Glyph name="play" size={16} /> Run
              </button>
            </div>
          </Dialog>
        )}
      </Show>
    </section>
  );
}

// ---------- Timeline ----------

const timelineScrollState = new Map<string, { top: number; atBottom: boolean }>();

function streamFingerprint(messages: SessionMessageInfo[]): string {
  const len = messages.length;
  if (len === 0) return "0";
  const last = messages[len - 1];
  if (last.type === "assistant") {
    const a = last as SessionMessageAssistant;
    const parts = a.content ?? [];
    const tail = parts[parts.length - 1];
    let tailSize = 0;
    if (tail) {
      if (tail.type === "text" || tail.type === "reasoning") {
        tailSize = ((tail as { text?: string }).text ?? "").length;
      } else if (tail.type === "tool") {
        const t = tail as SessionMessageAssistantTool;
        const out = (t.state as { output?: string; error?: string }).output ?? "";
        tailSize = t.state.status.length + out.length;
      }
    }
    return `${len}:${a.id}:${parts.length}:${tailSize}:${a.error ? 1 : 0}`;
  }
  if (last.type === "shell") {
    const sh = last as SessionMessageShell & { output?: string; status?: string };
    return `${len}:shell:${sh.status ?? ""}:${(sh.output ?? "").length}`;
  }
  return `${len}:${last.type}:${(last as { id?: string }).id ?? ""}`;
}

/** Up / down buttons beside an overview row while arranging. */
function ArrangeButtons(props: {
  id: OverviewRow;
  order: OverviewRow[];
  onMove: (id: OverviewRow, dir: -1 | 1) => void;
}): JSX.Element {
  const at = () => props.order.indexOf(props.id);
  return (
    <span class="arrange-buttons">
      <button
        type="button"
        class="icon-button"
        aria-label={`Move ${props.id} up`}
        disabled={at() <= 0}
        onClick={() => props.onMove(props.id, -1)}
      >
        ↑
      </button>
      <button
        type="button"
        class="icon-button"
        aria-label={`Move ${props.id} down`}
        disabled={at() >= props.order.length - 1}
        onClick={() => props.onMove(props.id, 1)}
      >
        ↓
      </button>
    </span>
  );
}

/** Colours for the parts of the context window (stacked bar and swatches). */
const CTX_COLORS = ["#4f8cf7", "#f07b3f", "#1fb58f", "#9aa0a6", "#b48cf2", "#e8c547", "#f27a9b", "#4fd1c5"];

function Timeline(props: {
  sessionKey: string;
  view: SessionView;
  settings: Settings;
  busy: Accessor<boolean>;
  thinkingMode: ThinkingDisplay;
  toolStreamMode: ToolStreamMode;
  visualBreadcrumbs: boolean;
  onRun: (c: string) => void;
  onQuote: (text: string) => void;
  onPin: (text: string, from: string) => void;
  onSideQuestion: (text: string) => void;
  /** When the person last saw this session before opening it: what came after is marked New. 0 = nothing marked. */
  seenBefore?: number;
}): JSX.Element {
  let list: HTMLDivElement | undefined;
  // The first message that arrived after the person last looked (only replies and events, not their own messages).
  const firstNew = createMemo(() => {
    const since = props.seenBefore ?? 0;
    if (!since) return -1;
    return props.view.messages().findIndex((m) => m.type !== "user" && m.time.created > since);
  });
  let bottomAnchor: HTMLDivElement | undefined;
  let virtualJump: ((idx: number) => void) | undefined;
  const [loadingEarlier, setLoadingEarlier] = createSignal(false);
  const [elapsed, setElapsed] = createSignal(0);
  const [isAtBottom, setIsAtBottom] = createSignal(true);
  const [unreadCount, setUnreadCount] = createSignal(0);
  let restored = false;

  // Track elapsed working seconds when the session is busy.
  createEffect(() => {
    if (!props.busy()) {
      setElapsed(0);
      return;
    }
    const started = Date.now();
    const timer = setInterval(() => setElapsed(Math.max(1, Math.floor((Date.now() - started) / 1000))), 1000);
    onCleanup(() => clearInterval(timer));
  });

  // `.timeline` is always the dedicated scroll container so the header and composer dock stay pinned.
  const scroller = () => list ?? null;

  const persistScroll = (el: HTMLElement, nearBottom: boolean) => {
    timelineScrollState.set(props.sessionKey, { top: el.scrollTop, atBottom: nearBottom });
  };

  const scrollToLatest = (behavior: ScrollBehavior = "smooth") => {
    const el = scroller();
    if (!el) return;
    setUnreadCount(0);
    setIsAtBottom(true);
    el.scrollTo({ top: el.scrollHeight, behavior });
    persistScroll(el, true);
  };

  // Restore saved scroll position (or bottom) once initial messages finish loading.
  createEffect(
    on(
      () => [props.view.loading(), props.view.messages().length] as const,
      ([loading, count]) => {
        if (restored || loading) return;
        const el = scroller();
        if (!el) return;
        if (count === 0) return;
        restored = true;
        const saved = timelineScrollState.get(props.sessionKey);
        queueMicrotask(() => {
          if (saved && !saved.atBottom) {
            el.scrollTop = saved.top;
            const near = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
            setIsAtBottom(near);
            persistScroll(el, near);
          } else {
            el.scrollTo({ top: el.scrollHeight });
            setIsAtBottom(true);
            setUnreadCount(0);
            persistScroll(el, true);
          }
        });
      },
    ),
  );

  // Prevent scroll hijacking during streaming execution: follow bottom only when anchored;
  // otherwise suppress auto-scroll and increment the floating "Unread Stream / View Update" badge.
  const fingerprint = createMemo(() => streamFingerprint(props.view.messages()));
  createEffect(
    on(
      fingerprint,
      (_next, prev) => {
        if (prev === undefined || !restored) return;
        const el = scroller();
        if (!el) return;
        if (isAtBottom()) {
          queueMicrotask(() => {
            el.scrollTo({ top: el.scrollHeight });
            persistScroll(el, true);
          });
        } else {
          setUnreadCount((c) => c + 1);
        }
      },
      { defer: true },
    ),
  );

  onMount(() => {
    const el = scroller();
    if (!el) return;
    const syncFromScroll = () => {
      const near = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
      setIsAtBottom(near);
      if (near) setUnreadCount(0);
      persistScroll(el, near);
    };
    el.addEventListener("scroll", syncFromScroll, { passive: true });
    let observer: IntersectionObserver | undefined;
    if (typeof IntersectionObserver !== "undefined" && bottomAnchor) {
      observer = new IntersectionObserver(
        (entries) => {
          const entry = entries[entries.length - 1];
          if (!entry) return;
          const near = entry.isIntersecting || el.scrollHeight - el.scrollTop - el.clientHeight < 96;
          setIsAtBottom(near);
          if (near) setUnreadCount(0);
          persistScroll(el, near);
        },
        { root: el, rootMargin: "0px 0px 96px 0px", threshold: 0 },
      );
      observer.observe(bottomAnchor);
    }
    onCleanup(() => {
      el.removeEventListener("scroll", syncFromScroll);
      observer?.disconnect();
    });
  });
  const earlier = async () => {
    setLoadingEarlier(true);
    try {
      await props.view.loadEarlier();
    } finally {
      setLoadingEarlier(false);
    }
  };
  const userTurns = createMemo(() => {
    const out: { idx: number; text: string; created?: number }[] = [];
    const msgs = props.view.messages();
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (m.type === "user") {
        const u = m as SessionMessageUser & { time?: { created?: number } };
        out.push({ idx: i, text: u.text.trim(), created: u.time?.created });
      }
    }
    return out;
  });
  const [activeTurn, setActiveTurn] = createSignal<number | null>(null);
  const currentActiveIdx = () => activeTurn() ?? userTurns()[userTurns().length - 1]?.idx ?? null;
  const jumpToTurn = (idx: number) => {
    setActiveTurn(idx);
    if (virtualJump) {
      virtualJump(idx);
      return;
    }
    const target = list?.querySelector<HTMLElement>(`[data-turn-idx="${idx}"]`);
    target?.scrollIntoView({ behavior: "smooth", block: "center" });
  };

  return (
    <div class="timeline-wrap">
      <Show when={userTurns().length >= 2}>
        <nav class="timeline-rail" aria-label="Jump to message">
          <For each={userTurns()}>
            {(t, i) => (
              <div class="rail-item">
                <button
                  type="button"
                  class="rail-dot"
                  data-active={currentActiveIdx() === t.idx ? "" : undefined}
                  aria-label={`Jump to prompt ${i() + 1} of ${userTurns().length}`}
                  onClick={() => jumpToTurn(t.idx)}
                />
                <div class="rail-card" role="tooltip">
                  <p class="rail-card-text">{t.text || "Prompt"}</p>
                  <div class="rail-card-foot">
                    <span>
                      {i() + 1} of {userTurns().length}
                    </span>
                    <Show when={t.created}>
                      <span>{new Date(t.created!).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</span>
                    </Show>
                  </div>
                </div>
              </div>
            )}
          </For>
        </nav>
      </Show>
      <div class="timeline" ref={list} aria-live="polite" aria-busy={props.view.loading()}>
        <Show when={props.view.hasEarlier()}>
          <button
            type="button"
            class="btn btn-small load-earlier"
            disabled={loadingEarlier()}
            onClick={() => void earlier()}
          >
            {loadingEarlier() ? "Loading…" : "Show earlier messages"}
          </button>
        </Show>
        <Show when={props.view.error()}>
          <p class="form-error" role="alert">
            {props.view.error()}{" "}
            <button type="button" class="btn btn-small" onClick={() => props.view.reload()}>
              Try again
            </button>
          </p>
        </Show>
        <Show when={props.view.loading()}>
          <p class="muted">Loading the conversation…</p>
        </Show>
        <VirtualList
          items={props.view.messages()}
          scroller={scroller}
          class="chat-list"
          dataStyle={props.settings.messages}
          startAtBottom={(() => {
            const saved = timelineScrollState.get(props.sessionKey);
            return !saved || saved.atBottom;
          })()}
          onRegisterJump={(fn) => (virtualJump = fn)}
          renderItem={(m, idx) => (
            <>
              <Show when={idx() === firstNew()}>
                <div class="new-divider" role="separator" aria-label="New since you last looked">
                  <span>New</span>
                </div>
              </Show>
              <Entry
                message={m}
                turnIdx={idx()}
                settings={props.settings}
                activeRun={props.busy()}
                thinkingMode={props.thinkingMode}
                toolStreamMode={props.toolStreamMode}
                visualBreadcrumbs={props.visualBreadcrumbs}
                onRun={props.onRun}
                onQuote={props.onQuote}
                onPin={props.onPin}
                onSideQuestion={props.onSideQuestion}
              />
            </>
          )}
        />
        <Show when={props.busy()}>
          <div class="working-indicator" role="status">
            <span class="working-shimmer">Working</span>
            <Show when={elapsed() > 0}>
              <span class="muted"> · {elapsed()}s</span>
            </Show>
          </div>
        </Show>
        <div ref={bottomAnchor} class="timeline-bottom-anchor" aria-hidden="true" />
      </div>
      <Show when={unreadCount() > 0 || !isAtBottom()}>
        <div class="timeline-floating-nav">
          <Show
            when={unreadCount() > 0}
            fallback={
              <button
                type="button"
                class="timeline-scroll-bottom-btn"
                aria-label="Scroll to bottom"
                title="Scroll to bottom"
                onClick={() => scrollToLatest("smooth")}
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path
                    d="M8 3v10m0 0l-4-4m4 4l4-4"
                    stroke="currentColor"
                    stroke-width="1.8"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  />
                </svg>
              </button>
            }
          >
            <button
              type="button"
              class="timeline-unread-badge"
              aria-label="Unread Stream / View Update"
              onClick={() => scrollToLatest("smooth")}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M8 3v10m0 0l-4-4m4 4l4-4"
                  stroke="currentColor"
                  stroke-width="1.8"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                />
              </svg>
              <span>Unread Stream · View Update</span>
              <span class="timeline-unread-count">{unreadCount()}</span>
            </button>
          </Show>
        </div>
      </Show>
    </div>
  );
}

function Entry(props: {
  message: SessionMessageInfo;
  turnIdx: number;
  settings: Settings;
  activeRun: boolean;
  thinkingMode: ThinkingDisplay;
  toolStreamMode: ToolStreamMode;
  visualBreadcrumbs: boolean;
  onRun: (c: string) => void;
  onQuote: (text: string) => void;
  onPin: (text: string, from: string) => void;
  onSideQuestion: (text: string) => void;
}): JSX.Element {
  const m = () => props.message;
  let userEl: HTMLLIElement | undefined;
  // Decided once, as the row mounts: only a message that just arrived slides in.
  const enter = arrivedJustNow(props.message.time.created);
  const msgMenu = createMenu();
  const [pickedText, setPickedText] = createSignal("");
  return (
    <Switch fallback={null}>
      <Match when={m().type === "user"}>
        <li
          class="msg"
          data-from="user"
          data-turn-idx={props.turnIdx}
          data-enter={enter ? "" : undefined}
          ref={userEl}
          onContextMenu={(e) => {
            const text = selectedOrExcerpt(userEl ?? null, messageExcerpt(m()));
            if (!text) return;
            e.preventDefault();
            setPickedText(text);
            msgMenu.openAt({ x: e.clientX, y: e.clientY });
          }}
        >
          <Avatar kind="user" settings={props.settings} />
          <div class="msg-body">
            <span class="msg-name">
              {userDelivery(m()) === "tool-images" ? "Screenshots for the agent" : props.settings.user.name}
              <Show when={userDelivery(m()) === "steer"}>
                <span class="msg-badge" title="Sent while the agent was working; it read it at its next step">
                  sent during the turn
                </span>
              </Show>
              <Show when={userDelivery(m()) === "queue"}>
                <span class="msg-badge" title="Waited in the queue for the previous turn to finish">
                  from the queue
                </span>
              </Show>
              <Show when={userDelivery(m()) === "waiting-steer"}>
                <span class="msg-badge msg-badge-waiting" title="The agent reads it as soon as its current step ends">
                  waiting for the agent's next step
                </span>
              </Show>
              <Show when={userDelivery(m()) === "waiting-queue" || userDelivery(m()) === "waiting-later"}>
                <span class="msg-badge msg-badge-waiting" title="Sent when the agent finishes this turn">
                  queued: sends when the agent finishes
                </span>
              </Show>
            </span>
            <p class="msg-text msg-pre">
              <SecretText text={(m() as SessionMessageUser).text} />
            </p>
            <Show when={userImages(m()).length > 0}>
              <div class="msg-images">
                <For each={userImages(m())}>
                  {(f) => (
                    <figure class="msg-image" title={f.name ?? "picture"}>
                      <img src={f.uri} alt={f.name ?? "attached picture"} decoding="async" />
                      <figcaption>
                        <SaveFileButton uri={f.uri} name={f.name} />
                      </figcaption>
                    </figure>
                  )}
                </For>
              </div>
            </Show>
            <Show when={userOtherFiles(m()).length > 0}>
              <ul class="muted msg-files">
                <For each={userOtherFiles(m())}>
                  {(f) => (
                    <li>
                      <Glyph name="file" size={12} /> <span class="msg-file-name">{f.name ?? "file"}</span>
                      <SaveFileButton uri={f.uri} name={f.name} />
                    </li>
                  )}
                </For>
              </ul>
            </Show>
            <div class="msg-actions">
              <button
                type="button"
                class="msg-act"
                onClick={() => props.onQuote(selectedOrExcerpt(userEl ?? null, messageExcerpt(m())))}
              >
                Quote
              </button>
              <button
                type="button"
                class="msg-act"
                onClick={() =>
                  props.onPin(selectedOrExcerpt(userEl ?? null, messageExcerpt(m())), props.settings.user.name)
                }
              >
                Pin note
              </button>
              <button
                type="button"
                class="msg-act"
                onClick={() => props.onSideQuestion(selectedOrExcerpt(userEl ?? null, messageExcerpt(m())))}
              >
                Side question
              </button>
            </div>
          </div>
          <Show when={msgMenu.anchor()}>
            {(a) => (
              <PopupMenu
                label="Message actions"
                anchor={a()}
                entries={messageMenuEntries(pickedText(), props.settings.user.name, props)}
                onClose={msgMenu.close}
              />
            )}
          </Show>
        </li>
      </Match>
      <Match when={m().type === "assistant"}>
        <AssistantEntry
          message={m() as SessionMessageAssistant}
          settings={props.settings}
          activeRun={props.activeRun}
          thinkingMode={props.thinkingMode}
          toolStreamMode={props.toolStreamMode}
          visualBreadcrumbs={props.visualBreadcrumbs}
          onRun={props.onRun}
          onQuote={props.onQuote}
          onPin={props.onPin}
          onSideQuestion={props.onSideQuestion}
        />
      </Match>
      <Match when={m().type === "shell"}>
        <ShellEntry message={m() as SessionMessageShell} />
      </Match>
      <Match when={m().type === "synthetic" || m().type === "system" || m().type === "skill"}>
        <li class="note">{noteText(m())}</li>
      </Match>
      <Match when={m().type === "agent-switched"}>
        <li class="note">Agent: {(m() as { agent: string }).agent}</li>
      </Match>
      <Match when={m().type === "model-switched"}>
        <li class="note">Model: {(m() as { model: { id: string } }).model.id}</li>
      </Match>
      <Match when={m().type === "compaction"}>
        <CompactionEntry message={m() as CompactionMessage} />
      </Match>
      <Match when={m().type === "idle"}>
        <IdleEntry message={m() as { outcome: string; error?: { message: string } }} />
      </Match>
    </Switch>
  );
}

type UserFile = { uri: string; name?: string };
const userFiles = (m: SessionMessageInfo): UserFile[] =>
  ((m as { files?: UserFile[] }).files ?? []).filter((f) => typeof f?.uri === "string");
const userImages = (m: SessionMessageInfo) => userFiles(m).filter((f) => f.uri.startsWith("data:image/"));
const userOtherFiles = (m: SessionMessageInfo) => userFiles(m).filter((f) => !f.uri.startsWith("data:image/"));
const userDelivery = (m: SessionMessageInfo): string =>
  String(((m as { metadata?: Record<string, unknown> }).metadata ?? {}).delivery ?? "");

function noteText(m: SessionMessageInfo): string {
  const r = m as { description?: string; text?: string; name?: string; type: string };
  if (r.type === "skill") return `Skill used: ${r.name ?? ""}`;
  return r.description?.trim() || (r.text ?? "").split("\n")[0].slice(0, 160);
}

type CompactionMessage = {
  status: "running" | "completed" | "failed";
  reason: "auto" | "manual";
  summary?: string;
  error?: { message?: string };
};

/** A compaction in the timeline: a divider while it runs, then what happened, with the summary one click away. */
function CompactionEntry(props: { message: CompactionMessage }): JSX.Element {
  const who = () => (props.message.reason === "auto" ? "automatically" : "on request");
  return (
    <li class="compaction" data-status={props.message.status}>
      <Switch>
        <Match when={props.message.status === "running"}>
          <span class="compaction-line" role="status">
            Summarising earlier conversation…
          </span>
        </Match>
        <Match when={props.message.status === "failed"}>
          <span class="compaction-line" role="alert">
            Compacting did not work{props.message.error?.message ? `: ${props.message.error.message}` : "."} The
            conversation is unchanged.
          </span>
        </Match>
        <Match when={props.message.status === "completed"}>
          <details class="compaction-details">
            <summary class="compaction-line">
              Conversation compacted {who()}: earlier turns replaced by a summary
            </summary>
            <Show when={props.message.summary?.trim()} fallback={<p class="muted">The engine kept no summary text.</p>}>
              <div class="compaction-summary">
                <Markdown text={props.message.summary!} />
              </div>
            </Show>
          </details>
        </Match>
      </Switch>
    </li>
  );
}

function IdleEntry(props: { message: { outcome: string; error?: { message: string } } }): JSX.Element {
  return (
    <li class="note" data-outcome={props.message.outcome}>
      {props.message.outcome === "succeeded"
        ? "Finished."
        : props.message.outcome === "interrupted"
          ? "Stopped."
          : `Failed${props.message.error?.message ? `: ${props.message.error.message}` : "."}`}
    </li>
  );
}

export function AssistantEntry(props: {
  message: SessionMessageAssistant;
  settings: Settings;
  activeRun: boolean;
  thinkingMode: ThinkingDisplay;
  toolStreamMode: ToolStreamMode;
  visualBreadcrumbs: boolean;
  onRun: (c: string) => void;
  onQuote: (text: string) => void;
  onPin: (text: string, from: string) => void;
  onSideQuestion: (text: string) => void;
}): JSX.Element {
  let itemEl: HTMLLIElement | undefined;
  const enter = arrivedJustNow(props.message.time.created);
  const excerpt = () => messageExcerpt(props.message);
  const formattedParts = createMemo(() => formatAssistantStream(props.message.content, props.thinkingMode));
  const visualBreadcrumbChips = createMemo(() => {
    if (!props.visualBreadcrumbs) return [];
    const out: string[] = [];
    for (const part of props.message.content) {
      if (part.type !== "tool") continue;
      const t = part as SessionMessageAssistantTool;
      const name = t.name.toLowerCase();
      if (
        name === "computer" ||
        name.includes("design_shots") ||
        name.includes("artifact") ||
        name.includes("verify") ||
        name.includes("highlight") ||
        name.includes("point_to") ||
        name.includes("screenshot") ||
        name.includes("browser")
      ) {
        out.push(`${t.name} · ${t.state.status}`);
      }
    }
    return out.slice(0, 6);
  });
  const msgMenu = createMenu();
  const [pickedText, setPickedText] = createSignal("");
  return (
    <li
      class="msg"
      data-from="agent"
      data-enter={enter ? "" : undefined}
      ref={itemEl}
      onContextMenu={(e) => {
        const text = selectedOrExcerpt(itemEl ?? null, excerpt());
        if (!text) return;
        e.preventDefault();
        setPickedText(text);
        msgMenu.openAt({ x: e.clientX, y: e.clientY });
      }}
    >
      <Avatar kind="agent" agent={props.message.agent} settings={props.settings} />
      <div class="msg-body msg-body-wide">
        <span class="msg-name">
          {props.message.agent}
          {/* The desktop engine does not record a model per message. */}
          <Show when={(props.message as { model?: { id?: string } }).model?.id}>
            {(id) => <span class="msg-model"> · {id()}</span>}
          </Show>
        </span>
        <For each={formattedParts()}>
          {(part) => (
            <Switch>
              <Match when={part.kind === "text"}>
                <div class="msg-text">
                  <Markdown text={(part as { kind: "text"; text: string }).text} onRun={props.onRun} />
                </div>
              </Match>
              <Match when={part.kind === "reasoning"}>
                {(() => {
                  const r = part as {
                    kind: "reasoning";
                    mode: "Verbose" | "Folded";
                    preview: string;
                    fullText: string;
                    wordCount: number;
                  };
                  const [opened, setOpened] = createSignal(r.mode === "Verbose");
                  return (
                    <details
                      class="fold"
                      ref={(el) => {
                        createEffect(() => {
                          const want = props.thinkingMode === "Verbose";
                          el.open = want;
                          setOpened(want);
                        });
                      }}
                      onToggle={(e) => setOpened(e.currentTarget.open)}
                    >
                      <summary>
                        <span class="fold-title">Thinking</span>
                        <Show when={props.thinkingMode === "Folded"}>
                          <span class="fold-preview muted">
                            {" "}
                            · {r.preview} ({r.wordCount} words)
                          </span>
                        </Show>
                      </summary>
                      <Show when={opened() || props.thinkingMode === "Verbose"}>
                        <p class="msg-pre muted">{r.fullText}</p>
                      </Show>
                    </details>
                  );
                })()}
              </Match>
              <Match when={part.kind === "tool"}>
                <ToolRow
                  tool={(part as { kind: "tool"; tool: SessionMessageAssistantTool }).tool}
                  activeRun={props.activeRun}
                  toolStreamMode={props.toolStreamMode}
                />
              </Match>
            </Switch>
          )}
        </For>
        <Show when={props.visualBreadcrumbs && visualBreadcrumbChips().length > 0}>
          <div class="visual-breadcrumbs-strip" aria-label="Visual breadcrumbs">
            <For each={visualBreadcrumbChips()}>
              {(chip) => (
                <span class="visual-breadcrumb-chip">
                  <Glyph name="camera" size={12} /> {chip}
                </span>
              )}
            </For>
          </div>
        </Show>
        <Show when={excerpt()}>
          <div class="msg-actions">
            <button
              type="button"
              class="msg-act"
              onClick={() => props.onQuote(selectedOrExcerpt(itemEl ?? null, excerpt()))}
            >
              Quote
            </button>
            <button
              type="button"
              class="msg-act"
              onClick={() => props.onPin(selectedOrExcerpt(itemEl ?? null, excerpt()), props.message.agent)}
            >
              Pin note
            </button>
            <button
              type="button"
              class="msg-act"
              onClick={() => props.onSideQuestion(selectedOrExcerpt(itemEl ?? null, excerpt()))}
            >
              Side question
            </button>
          </div>
        </Show>
        <Show when={msgMenu.anchor()}>
          {(a) => (
            <PopupMenu
              label="Message actions"
              anchor={a()}
              entries={messageMenuEntries(pickedText(), props.message.agent, props)}
              onClose={msgMenu.close}
            />
          )}
        </Show>
        <Show when={props.message.error}>
          <p class="form-error">{props.message.error!.message}</p>
        </Show>
        <Show when={props.message.retry}>
          <p class="muted">
            Trying again (attempt {props.message.retry!.attempt}): {props.message.retry!.error.message}
          </p>
        </Show>
      </div>
    </li>
  );
}

function ToolRow(props: {
  tool: SessionMessageAssistantTool;
  activeRun: boolean;
  toolStreamMode: ToolStreamMode;
}): JSX.Element {
  const st = () => props.tool.state;
  const [all, setAll] = createSignal(false);
  const [userPinned, setUserPinned] = createSignal<boolean | null>(null);
  const wantOpen = createMemo(() =>
    computeToolOpenState({
      status: st().status,
      activeRun: props.activeRun,
      toolStream: props.toolStreamMode,
      userPinned: userPinned(),
    }),
  );
  const output = createMemo(() => {
    if (!wantOpen()) return "";
    const s = st() as { content?: { type: string; text?: string; name?: string | null; uri?: string }[] };
    return (s.content ?? [])
      .map((c) => (c.type === "text" ? (c.text ?? "") : `[file: ${c.name || c.uri || ""}]`))
      .join("\n")
      .trim();
  });
  let detailsEl: HTMLDetailsElement | undefined;
  let programmatic = false;

  createEffect(() => {
    const open = wantOpen();
    if (detailsEl && detailsEl.open !== open) {
      programmatic = true;
      detailsEl.open = open;
      programmatic = false;
    }
  });

  return (
    <details
      ref={detailsEl}
      class="tool-row"
      data-status={st().status}
      onToggle={(e) => {
        if (!programmatic) setUserPinned(e.currentTarget.open);
      }}
    >
      <summary>
        <Glyph name={st().status === "error" ? "stop" : st().status === "completed" ? "check" : "spark"} size={14} />
        <span class="tool-summary">{toolSummary(props.tool.name, (st() as { input?: unknown }).input)}</span>
        <span class="tool-status">
          {st().status === "completed"
            ? "Done"
            : st().status === "error"
              ? "Failed"
              : st().status === "running"
                ? "Running…"
                : "Preparing…"}
        </span>
      </summary>
      <Show when={wantOpen()}>
        <Show when={st().status === "error"}>
          <p class="form-error">{(st() as { error: { message: string } }).error.message}</p>
        </Show>
        <Show when={output()}>
          <pre class="tool-output">
            <code>{all() ? output() : output().slice(0, OUTPUT_PREVIEW)}</code>
          </pre>
          <Show when={!all() && output().length > OUTPUT_PREVIEW}>
            <button type="button" class="btn btn-small" onClick={() => setAll(true)}>
              Show all output
            </button>
          </Show>
        </Show>
      </Show>
    </details>
  );
}

function ShellEntry(props: { message: SessionMessageShell }): JSX.Element {
  const [all, setAll] = createSignal(false);
  const out = () => props.message.output?.output ?? "";
  return (
    <li class="shell-entry" data-status={props.message.status}>
      <div class="shell-head">
        <Glyph name="terminal" size={16} />
        <code class="shell-cmd">{props.message.command}</code>
        <span class="shell-outcome" data-ok={props.message.exit === 0 ? "" : undefined}>
          {shellOutcome(props.message.status, props.message.exit)}
        </span>
      </div>
      <Show when={out()}>
        <pre class="tool-output">
          <code>{all() ? out() : out().slice(-OUTPUT_PREVIEW)}</code>
        </pre>
        <Show when={!all() && out().length > OUTPUT_PREVIEW}>
          <button type="button" class="btn btn-small" onClick={() => setAll(true)}>
            Show all output
          </button>
        </Show>
        <Show when={props.message.output?.truncated}>
          <p class="muted">The engine kept only the end of a long output.</p>
        </Show>
      </Show>
    </li>
  );
}

// ---------- The agent's plan, pinned above the composer ----------

const PLAN_MARK: Record<PlanStatus, string> = {
  completed: "Done",
  in_progress: "Working on",
  pending: "To do",
  cancelled: "Dropped",
};

function PlanPanel(props: { messages: SessionMessageInfo[] }): JSX.Element {
  const plan = createMemo(() => pinnedPlan(props.messages as Parameters<typeof pinnedPlan>[0]));
  const [open, setOpen] = createSignal(true);
  const done = () => (plan() ?? []).filter((i) => i.status === "completed").length;
  const current = () => (plan() ?? []).find((i) => i.status === "in_progress");
  return (
    <Show when={plan()}>
      {(items) => (
        <section class="plan" aria-label="Plan">
          <button type="button" class="plan-head" aria-expanded={open()} onClick={() => setOpen((v) => !v)}>
            <Glyph name="list" size={16} />
            <span class="plan-title">
              Plan · {done()} of {items().length} done
            </span>
            <Show when={!open() && current()}>
              <span class="plan-now">{current()!.text}</span>
            </Show>
            <Glyph name="chevron" size={14} />
          </button>
          <div class="plan-progress" aria-hidden="true">
            <span style={{ width: `${items().length ? (done() / items().length) * 100 : 0}%` }} />
          </div>
          <Show when={open()}>
            <ol class="plan-list">
              <For each={items()}>
                {(i) => (
                  <li class="plan-item" data-status={i.status}>
                    <span class="plan-box" aria-hidden="true">
                      <Show when={i.status === "completed"}>
                        <Glyph name="check" size={12} />
                      </Show>
                      <Show when={i.status === "cancelled"}>
                        <Glyph name="close" size={10} />
                      </Show>
                    </span>
                    <span class="visually-hidden">{PLAN_MARK[i.status]}: </span>
                    <span class="plan-text">{i.text}</span>
                  </li>
                )}
              </For>
            </ol>
          </Show>
        </section>
      )}
    </Show>
  );
}

// ---------- Composer ----------

function Composer(props: {
  engine: Engine;
  nav: Nav;
  machineId: string;
  sessionID: string;
  directory: string | undefined;
  busy: Accessor<boolean>;
  /** The session's messages: the end of the conversation feeds next-prompt suggestions. */
  messages: Accessor<SessionMessageInfo[]>;
  agent: string;
  model: string;
  /** The model's effort level ("" = its default). */
  variant: string;
  settings: Settings;
  overrides: SessionOverridesApi;
  /** Intercept lexical `@random` / `/random` wake-word commands in-place without interrupting the primary stream. */
  onWakeCommand?: (text: string) => boolean;
  /** The unsent draft for this session, persisted so switching chats keeps it. */
  readDraft: (key: string) => string;
  writeDraft: (key: string, value: string) => void;
  onBoxRef?: (el: HTMLTextAreaElement) => void;
  onSent: () => void;
  /** This box's queue, so the chat can show queued messages at once. */
  onQueueChange?: (items: Array<{ id: string; text: string }>) => void;
  /** Voice Mode (Tier 1): hands-free speaking in this session. */
  voice?: {
    supported: boolean;
    enabled: boolean;
    listening: boolean;
    toggle: () => void;
  };
}): JSX.Element {
  // While the agent works, the main send follows the setting; the second button offers the other way.
  const followUp = () => props.settings.general.followUp;
  // eslint-disable-next-line solid/reactivity -- the draft key and initial draft are fixed for this screen's life
  const draftKey = `${props.machineId}:${props.sessionID}`;
  // eslint-disable-next-line solid/reactivity -- the draft key and initial draft are fixed for this screen's life
  const [text, setText] = createSignal(props.readDraft(draftKey));
  createEffect(() => {
    const external = props.readDraft(draftKey);
    if (external !== untrack(text)) {
      setText(external);
    }
  });
  const dictation = createDictation((phrase) => {
    setText((t) => (t && !/\s$/.test(t) ? `${t} ${phrase}` : `${t}${phrase}`));
  });
  const [micHelp, setMicHelp] = createSignal(false);
  const variants = () => choices.models()?.find((m) => m.value === props.model)?.variants ?? [];
  // The picker shows "Auto model" while the session runs on the engine's default model, even though
  // session.model resolves to the concrete default model once it has been selected.
  const [showingDefault, setShowingDefault] = createSignal(props.model === "");
  const [sending, setSending] = createSignal(false);
  const [error, setError] = createSignal("");
  const [attachOpen, setAttachOpen] = createSignal(false);
  const [attachments, setAttachments] = createSignal<ComposerAttachment[]>([]);
  const where = createMemo(() => (props.directory ? { machineId: props.machineId, directory: props.directory } : null));
  // eslint-disable-next-line solid/reactivity -- the engine lives as long as the app
  const choices = createChoices(props.engine, where);
  const client = () => props.engine.client(props.machineId);

  let box: HTMLTextAreaElement | undefined;

  // `/` commands: the app's own, saved prompts (.claude/commands, .random/commands, ...) and skills.
  const [savedCmds] = createResource(
    () => props.directory ?? "",
    (dir) => savedCommands(dir).catch(() => [] as SavedCommand[]),
  );
  const [skillList] = createResource(
    () => props.directory ?? "",
    async (dir) => {
      try {
        const res = await client().skill.list({ location: { directory: dir } });
        return (res.data ?? []) as Array<{ name: string; description?: string }>;
      } catch {
        return [];
      }
    },
  );
  interface BuiltinCommand {
    name: string;
    description: string;
    run: (args: string) => Promise<void> | void;
  }
  const builtinCommands = (): BuiltinCommand[] => [
    {
      name: "compact",
      description: "Summarize the conversation so far to free up room",
      run: async (args) => {
        await client().session.compact({ sessionID: props.sessionID, ...(args.trim() ? { focus: args.trim() } : {}) });
      },
    },
    {
      name: "new",
      description: "Start a new session in this folder",
      run: () => props.nav.newSession(where() ?? undefined),
    },
    ...(choices.agents() ?? []).map((a) => ({
      name: a.id,
      description: `Switch to the ${a.name} agent${a.description ? `: ${a.description}` : ""}`,
      run: () => switchAgent(a.id),
    })),
  ];
  /** A `/command` that the app runs itself; true when the text was one. */
  const runBuiltin = (t: string): boolean => {
    const slash = parseSlash(t);
    const cmd = slash && builtinCommands().find((c) => c.name === slash.name);
    if (!slash || !cmd) return false;
    clearBox();
    void Promise.resolve(cmd.run(slash.args)).catch((e: unknown) =>
      setError(e instanceof Error ? e.message : `/${cmd.name} did not work. Try again.`),
    );
    return true;
  };
  /** A saved `/command` becomes its prompt with what followed it filled in. */
  const expandSaved = (t: string): string => expandSavedCommand(t, savedCmds() ?? []);
  const suggestFor = async (tok: ActiveToken): Promise<SuggestItem[]> =>
    tok.trigger === "@"
      ? fileItems(await searchFiles(props.directory ?? "", tok.query))
      : commandItems(tok.query, builtinCommands(), savedCmds() ?? [], skillList() ?? []);

  // Next-prompt suggestions: asked of the helper model once per finished turn, never while the person is typing.
  const [suggestions, setSuggestions] = createSignal<string[]>([]);
  let suggestedFor: string | undefined;
  let suggestRun = 0;
  createEffect(
    on(
      () => props.busy(),
      (busy, wasBusy) => {
        if (busy) {
          suggestRun++;
          setSuggestions([]);
          return;
        }
        if (!wasBusy || !props.settings.sessions.suggestNext || !quickAvailable()) return;
        if (untrack(text).trim()) return;
        const list = untrack(props.messages);
        const id = lastAssistantId(list);
        if (!id || id === suggestedFor) return;
        suggestedFor = id;
        const run = ++suggestRun;
        suggestNextPrompts(list)
          .then((next) => {
            if (run === suggestRun) setSuggestions(next);
          })
          .catch(() => {
            // A missing or failing helper model only means no chips this turn.
          });
      },
    ),
  );
  const useSuggestion = (s: string) => {
    setText(s);
    props.writeDraft(draftKey, s);
    box?.focus();
  };

  const addWorkspaceAttachment = (p: string) => {
    const clean = p.trim();
    if (!clean) return;
    if (!attachments().some((a) => a.kind === "workspace" && a.path === clean)) {
      setAttachments((prev) => [
        ...prev,
        { id: `${Date.now()}-${clean}`, kind: "workspace", name: clean, path: clean },
      ]);
    }
    setAttachOpen(false);
  };

  const addUploadedFiles = async (files: FileList | File[]) => {
    try {
      const items = await filesToAttachments(files);
      if (items.length > 0) setAttachments((prev) => [...prev, ...items]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not attach file.");
    }
  };

  // Messages written while the agent works wait here (Claude-style); see ui/promptQueue.ts.
  const queue = createPromptQueue(draftKey);
  createEffect(() => props.onQueueChange?.(queue.items().map((q) => ({ id: q.id, text: q.text }))));
  const clearBox = () => {
    setText("");
    setAttachments([]);
    props.writeDraft(draftKey, "");
  };

  /** Send one message now. `delivery`: steer into the running turn, or queue it in the engine. */
  const deliver = async (raw: string, list: ComposerAttachment[], delivery?: "steer" | "queue"): Promise<boolean> => {
    let t = raw;
    setError("");
    try {
      const currentModel = props.model;
      t = expandSaved(t);
      const { prefixText, files } = await prepareAttachmentsForPrompt(list, client(), props.directory);
      const payload = prefixText ? `${prefixText}\n\n${t}` : t;
      await autoConnectSkillsForPrompt(props.engine, {
        machineId: props.machineId,
        sessionID: props.sessionID,
        directory: props.directory,
        prompt: t,
        skillsCfg: props.settings.skills,
      }).catch(() => undefined);

      // Per-step auto-routing by task type: switch to the model best suited for this
      // turn before sending it. Disabled by default; no "why" banner.
      if (props.settings.autoRouting.enabled) {
        const taskType = detectTaskType(t, list);
        const picked = pickModelForTask(taskType, props.settings.autoRouting.tiers);
        if (shouldSwitch(currentModel, picked) && picked) {
          await switchModel(picked, props.variant);
        }
      }

      await client().session.prompt({
        sessionID: props.sessionID,
        text: payload,
        ...(files.length > 0 ? { files } : {}),
        ...(delivery ? { delivery } : {}),
      });
      props.onSent();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "The message was not sent. Try again.");
      return false;
    }
  };

  const send = async (delivery?: "steer" | "queue") => {
    const t = text().trim();
    if (!t || sending()) return;
    if (props.onWakeCommand?.(t)) {
      clearBox();
      return;
    }
    if (runBuiltin(t)) return;
    setSending(true);
    try {
      if (await deliver(t, attachments(), delivery)) clearBox();
    } finally {
      setSending(false);
    }
  };

  /** Enter while the agent works: put the message in the queue and clear the box. */
  const queueCurrent = () => {
    const t = text().trim();
    if (!t) return;
    if (props.onWakeCommand?.(t)) {
      clearBox();
      return;
    }
    if (runBuiltin(t)) return;
    queue.add(t, attachments() as QueuedAttachment[]);
    queue.setPaused(false);
    clearBox();
  };

  /** Send queued messages into the running turn now (or as the next turn when the agent is idle). */
  const sendQueuedNow = async (id?: string) => {
    if (sending()) return;
    setSending(true);
    try {
      const picked = id ? [queue.take(id)].filter((x): x is QueuedPrompt => !!x) : queue.items().slice();
      if (!id) queue.clear();
      for (const [i, item] of picked.entries()) {
        const delivery = props.busy() || i > 0 ? (props.busy() ? "steer" : "queue") : undefined;
        if (!(await deliver(item.text, item.attachments as ComposerAttachment[], delivery))) {
          for (const back of picked.slice(i).reverse()) queue.unshift(back);
          break;
        }
      }
    } finally {
      setSending(false);
    }
  };

  const runEnter = (alt: boolean) => {
    const action = enterAction({
      busy: props.busy(),
      hasText: !!text().trim(),
      queued: queue.items().length,
      followUp: followUp(),
      alt,
    });
    if (action === "send") void send();
    else if (action === "queue") queueCurrent();
    else if (action === "steer-now") void send("steer");
    else if (action === "send-queued-now") void sendQueuedNow();
  };

  /** Pull a queued message back into the box to change it. */
  const editQueued = (id?: string) => {
    const item = id ? queue.take(id) : queue.takeLast();
    if (!item) return;
    const merged = text().trim() ? `${item.text}\n${text()}` : item.text;
    setText(merged);
    setAttachments((prev) => [...(item.attachments as ComposerAttachment[]), ...prev]);
    props.writeDraft(draftKey, merged);
    box?.focus();
  };

  // When the agent finishes, send the next queued message (one per turn), unless the person stopped it.
  createEffect(
    on(
      () => props.busy(),
      (busy, wasBusy) => {
        if (busy || !wasBusy || queue.paused() || sending()) return;
        const next = queue.shift();
        if (!next) return;
        setSending(true);
        void deliver(next.text, next.attachments as ComposerAttachment[])
          .then((ok) => {
            if (!ok) {
              queue.unshift(next);
              queue.setPaused(true);
            }
          })
          .finally(() => setSending(false));
      },
    ),
  );

  // Esc (or the person's own Stop shortcut) stops this session's turn when it is the one in front.
  const onStopShortcut = (e: Event) => {
    if ((e as CustomEvent<string>).detail !== "stop" || !props.busy() || !box?.isConnected) return;
    const root = box.closest(".session-screen");
    const a = document.activeElement;
    const front =
      a && a !== document.body
        ? !!root?.contains(a)
        : !document.querySelector(".split-pane") || !!root?.closest(".split-pane-left");
    if (front) void stop();
  };
  document.addEventListener("random:shortcut", onStopShortcut);
  onCleanup(() => document.removeEventListener("random:shortcut", onStopShortcut));

  const stop = async () => {
    setError("");
    // A stop means "change of plan": hold the queue until the person resumes it.
    if (queue.items().length > 0) queue.setPaused(true);
    try {
      await props.engine.client(props.machineId).session.interrupt({ sessionID: props.sessionID });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not stop. Try again.");
    }
  };

  const switchAgent = async (agent: string) => {
    if (!agent) return;
    try {
      await client().session.switchAgent({ sessionID: props.sessionID, agent });
    } catch (e) {
      setError(e instanceof Error ? e.message : "The agent was not changed.");
    }
  };
  const switchModel = async (v: string, variant?: string) => {
    try {
      let model = v ? parseModelValue(v) : undefined;
      if (!v) {
        const def = await client().model.default(props.directory ? { location: { directory: props.directory } } : {});
        if (!def.data) {
          setError("No default model is configured on this engine.");
          return;
        }
        model = { providerID: def.data.providerID, id: def.data.id };
      }
      if (!model) return;
      await client().session.switchModel({
        sessionID: props.sessionID,
        model: { ...model, ...(variant ? { variant } : {}) },
      });
      setShowingDefault(!v);
    } catch (e) {
      setError(e instanceof Error ? e.message : "The model was not changed.");
    }
  };

  return (
    <ComposerCard
      id="composer-text"
      label="Message"
      minRows={1}
      maxRows={13}
      value={text()}
      placeholder={
        props.busy()
          ? followUp() === "steer"
            ? "Steer the agent while it works… (Enter sends into this turn)"
            : "Write the next message… (Enter queues it, Alt+Enter sends it now)"
          : `Reply… (${sendHint(props.settings.general.enterSends)})`
      }
      onBoxRef={(el) => {
        box = el;
        props.onBoxRef?.(el);
      }}
      onInput={(v) => {
        setText(v);
        props.writeDraft(draftKey, v);
      }}
      onPaste={(e) => {
        const imgs = extractPastedImages(e);
        if (imgs.length > 0) {
          e.preventDefault();
          void addUploadedFiles(imgs);
        }
      }}
      onDropFiles={(files) => void addUploadedFiles(files)}
      suggest={suggestFor}
      onSuggestPick={(item) => {
        // A picked file goes with the message (its text is read and sent); folders stay as a mention.
        if (item.id.startsWith("f:") && !item.label.endsWith("/")) addWorkspaceAttachment(item.label);
      }}
      onKeyDown={(e) => {
        if (e.key === "Tab" && !e.shiftKey && !text() && !props.busy() && suggestions().length > 0) {
          e.preventDefault();
          useSuggestion(suggestions()[0]);
          return;
        }
        if (e.key === "ArrowUp" && !text() && queue.items().length > 0) {
          e.preventDefault();
          editQueued();
          return;
        }
        if (isSendKey(e, props.settings.general.enterSends)) {
          e.preventDefault();
          runEnter(e.altKey);
        }
      }}
      onSubmit={(e) => {
        e.preventDefault();
        runEnter(false);
      }}
      aboveBar={
        <>
          <Show
            when={props.settings.sessions.suggestNext && !props.busy() && !text().trim() && suggestions().length > 0}
          >
            <div class="suggest-next-row" role="group" aria-label="Suggested next prompts (Tab uses the first)">
              <For each={suggestions()}>
                {(s, i) => (
                  <button
                    type="button"
                    class="suggest-next-chip"
                    title={i() === 0 ? `${s} (Tab)` : s}
                    onClick={() => useSuggestion(s)}
                  >
                    <Glyph name="spark" size={12} />
                    <span>{s}</span>
                  </button>
                )}
              </For>
            </div>
          </Show>
          <QueuedMessages
            items={queue.items()}
            paused={queue.paused()}
            busy={props.busy()}
            onSendNow={(id) => void sendQueuedNow(id)}
            onEdit={editQueued}
            onRemove={(id) => queue.remove(id)}
            onResume={() => {
              queue.setPaused(false);
              if (!props.busy()) void sendQueuedNow(queue.items()[0]?.id);
            }}
            onClear={() => queue.clear()}
          />
          <AttachmentChips
            items={attachments()}
            onRemove={(id) => setAttachments((prev) => prev.filter((x) => x.id !== id))}
          />
          <Show when={attachOpen() && props.directory}>
            <WorkspaceAttachPicker
              engine={props.engine}
              machineId={props.machineId}
              directory={props.directory!}
              onPick={addWorkspaceAttachment}
              onClose={() => setAttachOpen(false)}
            />
          </Show>
          <Show when={error() || dictation.error()}>
            <p class="form-error" role="alert">
              {error() || dictation.error()}
            </p>
          </Show>
          <Show when={micHelp()}>
            <p class="composer-hint" role="status">
              This window has no built-in speech recognition. Use your system's dictation: the text box is ready, start
              dictation with its shortcut (on a Mac it is set in System Settings, Keyboard, Dictation).
            </p>
          </Show>
        </>
      }
      toolbar={
        <>
          <AttachButton
            hasDirectory={Boolean(props.directory)}
            onFiles={(fl) => void addUploadedFiles(fl)}
            onToggleWorkspacePicker={() => setAttachOpen((v) => !v)}
            onPasteText={(pasted) => {
              const next = text() ? `${text()}${pasted}` : pasted;
              setText(next);
              props.writeDraft(draftKey, next);
              box?.focus();
            }}
            onError={setError}
          />
          <ModelPicker
            compact
            models={choices.models()}
            providers={choices.providers()}
            value={showingDefault() ? "" : props.model}
            manage={{ label: "Model routing and providers…", onSelect: () => props.nav.openSettings("models") }}
            onChange={(v) => void switchModel(v)}
          />
          <EffortPicker
            variants={variants()}
            value={props.variant}
            onChange={(v) => void switchModel(props.model, v || undefined)}
          />
          <span class="composer-actions">
            <AgentPicker compact agents={choices.agents()} value={props.agent} onChange={(v) => void switchAgent(v)} />
            <button
              type="button"
              class="icon-btn"
              classList={{ "icon-btn-on": dictation.listening() }}
              aria-pressed={dictation.listening()}
              aria-label={dictation.listening() ? "Stop dictation" : "Dictate"}
              title={dictation.listening() ? "Stop dictation" : "Dictate"}
              onClick={() => {
                if (dictationSupported()) dictation.toggle();
                else {
                  setMicHelp((v) => !v);
                  box?.focus();
                }
              }}
            >
              <Glyph name="mic" size={18} />
            </button>
            {props.voice && props.voice.supported && (
              <button
                type="button"
                class="icon-btn voice-toggle"
                classList={{ "icon-btn-on": props.voice.enabled }}
                aria-pressed={props.voice.enabled}
                aria-label={props.voice.enabled ? "Stop voice mode" : "Start voice mode"}
                title={props.voice.enabled ? "Stop voice mode" : "Voice mode — hands-free speaking"}
                onClick={props.voice.toggle}
              >
                <span class="voice-bars" data-listening={props.voice.listening ? "" : undefined}>
                  <Glyph name="voice" size={18} />
                </span>
              </button>
            )}
            <Show when={props.busy() && text().trim()}>
              <button
                type="submit"
                class="send-btn send-btn-queue"
                disabled={sending()}
                aria-label={followUp() === "steer" ? "Send into the running turn" : "Queue"}
                title={
                  followUp() === "steer"
                    ? "Send into the running turn (Enter)"
                    : "Queue — sends when the agent finishes (Enter). Alt+Enter sends it now."
                }
              >
                <Glyph name={followUp() === "steer" ? "send" : "list"} size={18} />
              </button>
            </Show>
            {props.busy() ? (
              <button
                type="button"
                class="btn btn-danger btn-small"
                disabled={sending()}
                onClick={() => void stop()}
                title="Stop the agent (Esc)"
                aria-label="Stop"
              >
                <Glyph name="stop" size={18} />
              </button>
            ) : (
              <button
                type="submit"
                class="send-btn"
                disabled={sending() || !text().trim()}
                aria-label="Send"
                title={`Send (${sendHint(props.settings.general.enterSends)})`}
              >
                <Glyph name="send" size={18} />
              </button>
            )}
          </span>
        </>
      }
    />
  );
}

/** Messages waiting while the agent works: send now (into the running turn), edit, or remove. */
function QueuedMessages(props: {
  items: QueuedPrompt[];
  paused: boolean;
  busy: boolean;
  onSendNow: (id: string) => void;
  onEdit: (id: string) => void;
  onRemove: (id: string) => void;
  onResume: () => void;
  onClear: () => void;
}): JSX.Element {
  return (
    <Show when={props.items.length > 0}>
      <section class="queued" aria-label="Queued messages">
        <div class="queued-head">
          <Glyph name="list" size={14} />
          <span class="queued-title">
            {props.paused
              ? `Queue on hold after Stop (${props.items.length})`
              : props.busy
                ? `Queued (${props.items.length}) — sends when the agent finishes. Enter on an empty box sends them now.`
                : `Queued (${props.items.length})`}
          </span>
          <Show when={props.paused}>
            <button type="button" class="btn btn-small" onClick={() => props.onResume()}>
              Resume
            </button>
          </Show>
          <button type="button" class="btn btn-small btn-ghost" onClick={() => props.onClear()}>
            Clear
          </button>
        </div>
        <ol class="queued-list">
          <For each={props.items}>
            {(item) => (
              <li class="queued-item">
                <span class="queued-text" title={item.text}>
                  {item.text || `${item.attachments.length} file(s)`}
                </span>
                <Show when={item.attachments.length > 0}>
                  <span class="queued-files">
                    <Glyph name="file" size={12} /> {item.attachments.length}
                  </span>
                </Show>
                <button
                  type="button"
                  class="icon-btn"
                  title={props.busy ? "Send now, into the running turn" : "Send now"}
                  aria-label={`Send now: ${item.text.slice(0, 40)}`}
                  onClick={() => props.onSendNow(item.id)}
                >
                  <Glyph name="send" size={14} />
                </button>
                <button
                  type="button"
                  class="icon-btn"
                  title="Edit (back into the box)"
                  aria-label={`Edit: ${item.text.slice(0, 40)}`}
                  onClick={() => props.onEdit(item.id)}
                >
                  <Glyph name="pen" size={14} />
                </button>
                <button
                  type="button"
                  class="icon-btn"
                  title="Remove"
                  aria-label={`Remove: ${item.text.slice(0, 40)}`}
                  onClick={() => props.onRemove(item.id)}
                >
                  <Glyph name="close" size={14} />
                </button>
              </li>
            )}
          </For>
        </ol>
      </section>
    </Show>
  );
}

// ---------- Split view pane ----------

/** A session shown as one half of split view: a close button in the corner so the person can leave split view. */
export function SessionSplitPane(props: {
  engine: Engine;
  nav: Nav;
  settings: Settings;
  onToggleSkill?: (id: string) => void;
  overrides?: SessionOverridesApi;
  onSpatialAnnotate?: (item: SpatialHighlight) => void;
  actions: SessionActions;
  open: OpenSession;
  /** "left" or "right": which half of the split. */
  side: "left" | "right";
  onClose: () => void;
}): JSX.Element {
  return (
    <section class={`split-pane split-pane-${props.side}`}>
      <button
        type="button"
        class="split-close"
        aria-label="Close this pane and leave split view"
        title="Close pane"
        onClick={() => props.onClose()}
      >
        <Glyph name="close" size={16} />
      </button>
      <Session
        engine={props.engine}
        nav={props.nav}
        settings={props.settings}
        onToggleSkill={props.onToggleSkill}
        overrides={props.overrides}
        onSpatialAnnotate={props.onSpatialAnnotate}
        actions={props.actions}
        open={props.open}
      />
    </section>
  );
}

/** A session shown as one card in the stacked view's right sidebar. Clicking swaps it with the primary. */
export function SessionStackPane(props: {
  engine: Engine;
  nav: Nav;
  settings: Settings;
  actions: SessionActions;
  open: OpenSession;
  onSwap: () => void;
  onRemove: () => void;
}): JSX.Element {
  const session = () => props.engine.state.sessions[props.open.machineId]?.[props.open.sessionID];
  const waiting = () =>
    Object.values(props.engine.state.inbox).some(
      (i) =>
        i.machineId === props.open.machineId &&
        (i.kind === "permission" ? i.request.sessionID : i.form.sessionID) === props.open.sessionID,
    );
  const state = createMemo(() =>
    session()
      ? sessionState(
          session()!,
          props.engine.state.status[sessionKey(props.open.machineId, props.open.sessionID)],
          waiting(),
        )
      : "new",
  );
  const dot = () => (session() ? sessionDot({ session: session()!, state: state() }) : null);
  const dir = () => (session() ? sessionDirectory(session()!) : undefined);
  const summary = () => {
    const s = session();
    if (!s) return "";
    if (state() === "working" || state() === "retrying") return "Working on this session…";
    const tok = totalTokens(s);
    const parts = [
      state() === "done"
        ? "Completed"
        : state() === "failed"
          ? "Ended with an error"
          : state() === "stopped"
            ? "Stopped"
            : STATE_LABEL[state()],
      tok > 0 ? `${shortNumber(tok)} tokens` : "",
      s.cost ? formatCost(Math.round(s.cost * 1e6)) : "",
      timeAgo(lastActivity(s)),
    ];
    return parts.filter(Boolean).join(" · ");
  };
  return (
    <div class="stack-pane" data-dot={dot() ?? undefined}>
      <button type="button" class="stack-swap" onClick={() => props.onSwap()}>
        <span class="stack-dot" aria-hidden="true" />
        <span class="stack-preview">
          <span class="stack-name">{session() ? sessionTitle(session()!) : props.open.sessionID}</span>
          <span class="stack-meta">
            {folderName(dir())} · {STATE_LABEL[state()]}
          </span>
          <Show when={summary()}>
            <span class="stack-summary">{summary()}</span>
          </Show>
        </span>
      </button>
      <button
        type="button"
        class="stack-remove"
        aria-label="Remove this session from the stack"
        title="Remove from stack"
        onClick={(e) => {
          e.stopPropagation();
          props.onRemove();
        }}
      >
        <Glyph name="close" size={14} />
      </button>
    </div>
  );
}

// ---------- Side question dialog ----------

function SideQuestionDialog(props: {
  quote: string;
  engine: Engine;
  nav: Nav;
  machineId: string;
  directory: string | undefined;
  onClose: () => void;
  onError: (message: string) => void;
}): JSX.Element {
  const [question, setQuestion] = createSignal("");
  const [pinSide, setPinSide] = createSignal(true);
  const [layout, setLayout] = createSignal<"split" | "stack">("split");
  const [busy, setBusy] = createSignal(false);

  const ask = async (e: Event) => {
    e.preventDefault();
    const q = question().trim();
    if (!q || busy()) return;
    setBusy(true);
    try {
      const dir = props.directory ?? (await props.engine.makeScratch(props.machineId));
      const quoted = props.quote
        .trim()
        .split("\n")
        .map((l) => `> ${l}`)
        .join("\n");
      const created = await props.engine.createSession(props.machineId, {
        directory: dir,
        text: `${quoted}\n\n${q}`,
      });
      if (pinSide()) await props.engine.setMarks(props.machineId, created.id, { pinned: true });
      props.onClose();
      if (layout() === "split") props.nav.openSplit({ machineId: props.machineId, sessionID: created.id });
      else props.nav.addToStack({ machineId: props.machineId, sessionID: created.id });
    } catch (err) {
      props.onError(err instanceof Error && err.message ? err.message : "Could not start side question.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog title="Start a side question" onClose={() => props.onClose()}>
      <form class="form" onSubmit={(e) => void ask(e)}>
        <blockquote class="side-quote">{props.quote}</blockquote>
        <label class="field">
          <span>Your side question</span>
          <textarea
            rows={3}
            value={question()}
            onInput={(e) => setQuestion(e.currentTarget.value)}
            placeholder="Ask a focused question about this passage…"
            autofocus
          />
        </label>
        <label class="check">
          <input type="checkbox" checked={pinSide()} onChange={(e) => setPinSide(e.currentTarget.checked)} />
          Pin this side question in the sidebar
        </label>
        <div class="segmented-row">
          <span class="segmented-label">Open in</span>
          <div class="segmented" role="radiogroup" aria-label="Open side question in">
            <button type="button" role="radio" aria-checked={layout() === "split"} onClick={() => setLayout("split")}>
              Split view
            </button>
            <button type="button" role="radio" aria-checked={layout() === "stack"} onClick={() => setLayout("stack")}>
              Stacked view
            </button>
          </div>
        </div>
        <div class="dialog-actions">
          <button type="button" class="btn" onClick={() => props.onClose()}>
            Cancel
          </button>
          <button type="submit" class="btn btn-primary" disabled={busy() || !question().trim()}>
            {busy() ? "Starting…" : "Ask"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
