// Home: the start page, as in Claude's apps. A message box, then where the session runs: the machine (this
// computer, a home server, ...), and a folder on it (recent ones, any folder chosen by browsing that machine, or No
// folder, which gives the session an empty scratch folder of its own), with agent and model. Today's usage and the
// sessions that need you sit below. When no engine is connected it says why and offers the one action that helps.

import { createEffect, createMemo, createResource, createSignal, For, on, Show, type JSX } from "solid-js";
import { createChoices, parseModelValue } from "../engine/choices";
import { allSessionRows, machineName, onlineMachines } from "../engine/selectors";
import { filterSessions, folderName, isScratch, projectTime, sessionTitle, uniqueProjects } from "../engine/sessions";
import { autoConnectSkillsForPrompt } from "../engine/skillRouter";
import type { Engine } from "../engine/store";
import { createUsage } from "../engine/usage";
import type { Nav } from "../nav";
import type { AppInfo } from "../platform/appInfo";
import { BrandMark, Wordmark } from "../ui/Brand";
import { FolderPicker } from "../ui/FolderPicker";
import { MODE_DETAIL, MODE_LABEL, MODE_RULES, PERMISSION_MODES, type PermissionMode } from "../engine/permissionModes";
import { isBroadFolder, isTrusted } from "../engine/trust";
import { Dialog } from "../ui/Dialog";
import { Glyph } from "../ui/glyphs";
import { ComposerCard } from "../ui/ComposerCard";
import {
  commandItems,
  expandSavedCommand,
  fileItems,
  savedCommands,
  searchFiles,
  type ActiveToken,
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
import { createMenu, PopupMenu, type MenuEntry } from "../ui/Menu";
import { AgentPicker, EffortPicker, ModelPicker } from "../ui/Pickers";
import { UsageStrip } from "../ui/UsageStrip";
import { createDictation, dictationSupported } from "../ui/dictation";
import { isSendKey, sendHint } from "../ui/keys";
import type { Settings } from "../settings/settings";

const RECENT_SHOWN = 8;
const WAITING_SHOWN = 5;

function timeGreeting(name: string): string {
  const h = new Date().getHours();
  const base = h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
  const clean = name.trim();
  return clean && clean !== "You" ? `${base}, ${clean}` : base;
}

export function Home(props: {
  engine: Engine;
  nav: Nav;
  info: AppInfo | undefined;
  settings: Settings;
  /** Remember that the person trusts this folder on this machine. */
  onTrustFolder: (machineId: string, directory: string) => void;
}): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- the engine lives as long as the app
  const usage = createUsage(props.engine, () => props.settings.usage.proxyLogDir);
  const online = createMemo(() => onlineMachines(props.engine));
  const many = () => props.engine.machines().length > 1;

  const [machineId, setMachineId] = createSignal("");
  /** The folder to work in; null = No folder (a scratch folder is made when the session starts). */
  const [folder, setFolder] = createSignal<string | null>(null);
  // Text typed in Search and sent here with Tab ("New session with this") arrives as the "home" draft.
  const [text, setText] = createSignal("");
  createEffect(() => {
    const handed = props.nav.draft("home");
    if (handed) {
      setText(handed);
      props.nav.setDraft("home", "");
    }
  });
  // New sessions start with the defaults from Settings -> Sessions; the person can change them here.
  // eslint-disable-next-line solid/reactivity -- starting values only
  const [agent, setAgent] = createSignal(props.nav.startAgent() ?? props.settings.sessions.agent);
  // An agent picked on the Agents screen ("Start a session") wins over the default.
  createEffect(() => {
    const picked = props.nav.startAgent();
    if (picked) setAgent(picked);
  });
  // eslint-disable-next-line solid/reactivity -- starting values only
  const [model, setModel] = createSignal(props.settings.sessions.model);
  // eslint-disable-next-line solid/reactivity -- starting value only
  const [mode, setMode] = createSignal<PermissionMode>(props.settings.sessions.mode);
  const modeMenu = createMenu();
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [browsing, setBrowsing] = createSignal(false);
  const [effort, setEffort] = createSignal("");
  const [micHelp, setMicHelp] = createSignal(false);
  const [attachOpen, setAttachOpen] = createSignal(false);
  const [attachments, setAttachments] = createSignal<ComposerAttachment[]>([]);
  let startBoxEl: HTMLTextAreaElement | undefined;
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
  const dictation = createDictation((phrase) => {
    setText((t) => (t && !/\s$/.test(t) ? `${t} ${phrase}` : `${t}${phrase}`));
  });
  const variants = () => choices.models()?.find((m) => m.value === model())?.variants ?? [];

  const recent = (id: string) =>
    uniqueProjects([...(props.engine.state.projects[id] ?? [])])
      // A "No folder" session's scratch folder is not a project to go back to.
      .filter((p) => !props.engine.isHiddenFolder(p.canonical) && !isScratch(p.canonical))
      .sort((a, b) => projectTime(b) - projectTime(a))
      .map((p) => ({ directory: p.canonical, name: p.name || folderName(p.canonical) }));

  // Start where the person was working (New session from a project, or the last session), else this computer's
  // most recent folder; a machine that goes offline is swapped for one that is online.
  createEffect(
    on([() => props.nav.project(), online], ([p, list]) => {
      const ids = list.map((c) => c.machine.id);
      if (p && ids.includes(p.machineId)) {
        setMachineId(p.machineId);
        setFolder(p.directory);
      } else if (!ids.includes(machineId())) {
        const id = ids[0] ?? "";
        setMachineId(id);
        setFolder(id ? (recent(id)[0]?.directory ?? null) : null);
      }
    }),
  );

  // Projects load a moment after the engine connects: until the person picks, follow the newest folder.
  let chosen = false;
  createEffect(() => {
    const first = recent(machineId())[0]?.directory;
    if (!chosen && folder() === null && first && !props.nav.project()) setFolder(first);
  });

  const [home] = createResource(machineId, (id) => (id ? props.engine.homeDir(id).catch(() => "") : ""));
  // Agents and models come from the folder's config; with No folder, from the machine's home.
  const where = createMemo(() => {
    const dir = folder() ?? home();
    return machineId() && dir ? { machineId: machineId(), directory: dir } : null;
  });
  // eslint-disable-next-line solid/reactivity -- the engine lives as long as the app
  const choices = createChoices(props.engine, where);

  const pickMachine = (id: string) => {
    chosen = true;
    if (id === machineId()) return;
    setMachineId(id);
    setFolder(recent(id)[0]?.directory ?? null);
    setError("");
  };
  const pickFolder = (dir: string | null) => {
    chosen = true;
    setFolder(dir);
    setError("");
    if (dir) props.nav.setProject({ machineId: machineId(), directory: dir });
  };

  const machineMenu = createMenu();
  const folderMenu = createMenu();
  const machineEntries = (): MenuEntry[] => [
    { kind: "label", label: "Run on" },
    ...props.engine
      .connections()
      .map((c) =>
        c.state().kind === "online"
          ? { label: c.machine.name, checked: c.machine.id === machineId(), onSelect: () => pickMachine(c.machine.id) }
          : { kind: "label" as const, label: `${c.machine.name} (not connected)` },
      ),
    { kind: "separator" },
    { label: "Manage machines…", icon: "server", onSelect: () => props.nav.openSettings("machines") },
  ];
  const folderEntries = (): MenuEntry[] => {
    const list = recent(machineId()).slice(0, RECENT_SHOWN);
    return [
      ...(list.length ? [{ kind: "label" as const, label: "Recent" }] : []),
      ...list.map((f) => ({
        label: f.name,
        checked: folder() === f.directory,
        onSelect: () => pickFolder(f.directory),
      })),
      { kind: "separator" },
      { label: "Choose a folder…", icon: "folder", onSelect: () => setBrowsing(true) },
      { label: "No folder", checked: folder() === null, onSelect: () => pickFolder(null) },
    ];
  };

  const waiting = createMemo(() => filterSessions(allSessionRows(props.engine), "waiting", null));

  /** A folder waiting for the person to say whether they trust it, before the session starts. */
  const [trustAsk, setTrustAsk] = createSignal<{ machineId: string; directory: string } | null>(null);

  // `@` files of the chosen folder and `/` saved commands and skills, like in a session.
  const [savedCmds] = createResource(
    () => folder() ?? "",
    (dir) => savedCommands(dir).catch(() => []),
  );
  const [skillList] = createResource(
    () => (machineId() ? { id: machineId(), dir: folder() ?? "" } : null),
    async (w) => {
      try {
        const res = await props.engine.client(w.id).skill.list({ location: { directory: w.dir } });
        return (res.data ?? []) as Array<{ name: string; description?: string }>;
      } catch {
        return [];
      }
    },
  );
  const suggestFor = async (tok: ActiveToken): Promise<SuggestItem[]> =>
    tok.trigger === "@"
      ? folder()
        ? fileItems(await searchFiles(folder()!, tok.query))
        : []
      : commandItems(tok.query, [], savedCmds() ?? [], skillList() ?? []);

  const start = async (trust?: "trusted" | "untrusted") => {
    const id = machineId();
    if (!id) return setError("No machine is connected.");
    if (!text().trim()) return setError("Say what the session should do.");
    const chosen = folder();
    if (!trust && chosen && !isTrusted(props.settings.trustedFolders, id, chosen)) {
      setTrustAsk({ machineId: id, directory: chosen });
      return;
    }
    // Without trust the session asks before every change (read only stays read only).
    const rules = trust === "untrusted" && mode() !== "readonly" ? MODE_RULES.ask : MODE_RULES[mode()];
    setBusy(true);
    setError("");
    try {
      const dir = folder() ?? (await props.engine.makeScratch(id));
      const { prefixText, files } = await prepareAttachmentsForPrompt(attachments(), props.engine.client(id), dir);
      const asked = expandSavedCommand(text().trim(), savedCmds() ?? []);
      const promptText = prefixText ? `${prefixText}\n\n${asked}` : asked;
      const parsedModel = parseModelValue(model());
      const modelOpt = parsedModel ? { ...parsedModel, ...(effort() ? { variant: effort() } : {}) } : undefined;
      const s = await props.engine.createSession(id, {
        directory: dir,
        text: promptText,
        ...(agent() ? { agent: agent() } : { agent: "auto" }),
        ...(modelOpt ? { model: modelOpt } : {}),
        permissions: rules,
        ...(files.length > 0 ? { files } : {}),
      });
      void autoConnectSkillsForPrompt(props.engine, {
        machineId: id,
        sessionID: s.id,
        directory: dir,
        prompt: text().trim(),
        skillsCfg: props.settings.skills,
      }).catch(() => undefined);
      setText("");
      setAttachments([]);
      if (folder()) props.nav.setProject({ machineId: id, directory: dir });
      props.nav.openSession({ machineId: id, sessionID: s.id });
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : "The session could not be started.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section class="screen home-start" aria-labelledby="home-title">
      <Show when={online().length > 0} fallback={<NoEngine engine={props.engine} nav={props.nav} info={props.info} />}>
        <div class="start">
          <div class="start-hero">
            <h1 id="home-title" class="start-title">
              <BrandMark size={28} />
              {timeGreeting(props.settings.user.name)}
            </h1>
            <p class="start-subtitle">What should we work on?</p>
          </div>
          <ComposerCard
            id="start-text"
            label="What should the session do?"
            class="start-box"
            minRows={3}
            maxRows={13}
            value={text()}
            placeholder={`Describe the work. ${sendHint(props.settings.general.enterSends).replace("sends", "starts")}.`}
            autofocus
            onBoxRef={(el) => (startBoxEl = el)}
            onInput={(v) => {
              setText(v);
              setError("");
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
              if (item.id.startsWith("f:") && !item.label.endsWith("/")) addWorkspaceAttachment(item.label);
            }}
            onKeyDown={(e) => {
              if (isSendKey(e, props.settings.general.enterSends)) {
                e.preventDefault();
                void start();
              }
            }}
            onSubmit={(e) => {
              e.preventDefault();
              void start();
            }}
            aboveBar={
              <>
                <AttachmentChips
                  items={attachments()}
                  onRemove={(id) => setAttachments((prev) => prev.filter((x) => x.id !== id))}
                />
                <Show when={attachOpen() && folder()}>
                  <WorkspaceAttachPicker
                    engine={props.engine}
                    machineId={machineId()}
                    directory={folder()!}
                    onPick={addWorkspaceAttachment}
                    onClose={() => setAttachOpen(false)}
                  />
                </Show>
                <Show when={micHelp() || dictation.error()}>
                  <p class="composer-hint" role="status">
                    {dictation.error() ||
                      "This window has no built-in speech recognition. Use your system's dictation shortcut while the text box is focused."}
                  </p>
                </Show>
                <Show when={browsing()}>
                  <FolderPicker
                    engine={props.engine}
                    machineId={machineId()}
                    machineName={machineName(props.engine, machineId())}
                    start={folder() ?? undefined}
                    onClose={() => setBrowsing(false)}
                    onPick={(dir) => {
                      setBrowsing(false);
                      pickFolder(dir);
                    }}
                  />
                </Show>
                <Show when={error()}>
                  <p class="form-error" role="alert">
                    {error()}
                  </p>
                </Show>
              </>
            }
            toolbar={
              <>
                <AttachButton
                  hasDirectory={Boolean(folder())}
                  onFiles={(fl) => void addUploadedFiles(fl)}
                  onToggleWorkspacePicker={() => setAttachOpen((v) => !v)}
                  onPasteText={(pasted) => {
                    setText(text() ? `${text()}${pasted}` : pasted);
                    startBoxEl?.focus();
                  }}
                  onError={setError}
                />
                <ModelPicker
                  models={choices.models()}
                  providers={choices.providers()}
                  value={model()}
                  manage={{ label: "Model routing and providers…", onSelect: () => props.nav.openSettings("models") }}
                  onChange={(v) => {
                    setModel(v);
                    setEffort("");
                  }}
                  compact
                />
                <EffortPicker variants={variants()} value={effort()} onChange={setEffort} />
                <span class="start-bar-actions">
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
                        startBoxEl?.focus();
                      }
                    }}
                  >
                    <Glyph name="mic" size={18} />
                  </button>
                  <button type="submit" class="btn btn-primary start-send" disabled={busy()}>
                    <Glyph name="send" size={16} /> {busy() ? "Starting…" : "Start"}
                  </button>
                </span>
              </>
            }
          />

          <div class="start-context-bar" aria-label="Session setup">
            <button
              type="button"
              class="start-pill"
              aria-haspopup="menu"
              aria-expanded={machineMenu.isOpen()}
              aria-label={`Machine: ${machineName(props.engine, machineId())}`}
              onClick={(e) =>
                machineMenu.isOpen() ? machineMenu.close() : machineMenu.openAt({ el: e.currentTarget })
              }
            >
              <Glyph name="server" size={14} />
              <span>{machineName(props.engine, machineId())}</span>
            </button>
            <button
              type="button"
              class="start-pill"
              aria-haspopup="menu"
              aria-expanded={folderMenu.isOpen()}
              aria-label={`Folder: ${folder() ? folderName(folder()!) : "No folder"}`}
              title={folder() ?? "A new empty folder of its own"}
              onClick={(e) => (folderMenu.isOpen() ? folderMenu.close() : folderMenu.openAt({ el: e.currentTarget }))}
            >
              <Glyph name="folder" size={14} />
              <span>{folder() ? folderName(folder()!) : "No folder"}</span>
            </button>
            <button
              type="button"
              class="start-pill"
              data-mode={mode()}
              aria-haspopup="menu"
              aria-expanded={modeMenu.isOpen()}
              aria-label={`Permission mode: ${MODE_LABEL[mode()]}`}
              title={MODE_DETAIL[mode()]}
              onClick={(e) => (modeMenu.isOpen() ? modeMenu.close() : modeMenu.openAt({ el: e.currentTarget }))}
            >
              <Glyph name="shield" size={14} />
              <span>{MODE_LABEL[mode()]}</span>
            </button>
            <AgentPicker agents={choices.agents()} value={agent()} onChange={setAgent} compact />
            <Show when={modeMenu.anchor()}>
              {(a) => (
                <PopupMenu
                  label="Permission mode"
                  anchor={a()}
                  onClose={modeMenu.close}
                  entries={[
                    { kind: "label", label: "What the agent may do without asking" },
                    ...PERMISSION_MODES.map((m) => ({
                      label: MODE_LABEL[m],
                      checked: mode() === m,
                      onSelect: () => setMode(m),
                    })),
                  ]}
                />
              )}
            </Show>
            <Show when={machineMenu.anchor()}>
              {(a) => <PopupMenu label="Machine" anchor={a()} entries={machineEntries()} onClose={machineMenu.close} />}
            </Show>
            <Show when={folderMenu.anchor()}>
              {(a) => <PopupMenu label="Folder" anchor={a()} entries={folderEntries()} onClose={folderMenu.close} />}
            </Show>
          </div>

          <UsageStrip usage={usage} />

          <Show when={waiting().length > 0}>
            <section class="start-waiting" aria-labelledby="waiting-title">
              <h2 id="waiting-title" class="group-title">
                Needs you <span class="count">{waiting().length}</span>
              </h2>
              <ul class="start-waiting-list">
                <For each={waiting().slice(0, WAITING_SHOWN)}>
                  {(r) => (
                    <li>
                      <button
                        type="button"
                        class="link-row"
                        onClick={() => props.nav.openSession({ machineId: r.machineId, sessionID: r.session.id })}
                      >
                        <span class="session-name">{sessionTitle(r.session)}</span>
                        <span class="muted">
                          {folderName(r.directory)}
                          {many() ? ` · ${machineName(props.engine, r.machineId)}` : ""}
                        </span>
                      </button>
                    </li>
                  )}
                </For>
              </ul>
              <Show when={waiting().length > WAITING_SHOWN}>
                <button type="button" class="btn btn-small" onClick={() => props.nav.go("inbox")}>
                  Open Inbox
                </button>
              </Show>
            </section>
          </Show>
        </div>
      </Show>
      <Show when={trustAsk()}>
        {(ask) => (
          <TrustFolderDialog
            directory={ask().directory}
            machine={many() ? machineName(props.engine, ask().machineId) : ""}
            onTrust={() => {
              props.onTrustFolder(ask().machineId, ask().directory);
              setTrustAsk(null);
              void start("trusted");
            }}
            onWithoutTrust={() => {
              setTrustAsk(null);
              void start("untrusted");
            }}
            onClose={() => setTrustAsk(null)}
          />
        )}
      </Show>
    </section>
  );
}

/** No engine connected: say what is going on with each machine and offer the one action that helps. */
function NoEngine(props: { engine: Engine; nav: Nav; info: AppInfo | undefined }): JSX.Element {
  const local = () => props.engine.connection("local");
  const localState = () => local()?.state().kind;
  return (
    <div class="home">
      <div class="empty">
        <BrandMark size={64} />
        <h2 class="wordmark">
          <Wordmark height={26} />
        </h2>
        <p class="muted" data-testid="app-info">
          {props.info ? `Version ${props.info.version} on ${props.info.os}` : "Starting…"}
        </p>
        <Show
          when={local()}
          fallback={
            <>
              <p>Add a machine running the OpenCode engine to see and start sessions.</p>
              <button type="button" class="btn btn-primary" onClick={() => props.nav.openSettings("machines")}>
                Add a machine
              </button>
            </>
          }
        >
          <Show when={localState() === "stopped"}>
            <p>The engine on this computer is not running.</p>
            <button type="button" class="btn btn-primary" onClick={() => void local()!.start()}>
              <Glyph name="play" size={18} /> Start engine
            </button>
          </Show>
          <Show when={localState() === "starting" || localState() === "connecting"}>
            <p>Connecting to the engine on this computer…</p>
          </Show>
          <Show when={localState() === "unreachable" || localState() === "error" || localState() === "needs-password"}>
            <p>The engine on this computer does not answer.</p>
            <button type="button" class="btn" onClick={() => props.nav.openSettings("machines")}>
              See machines
            </button>
          </Show>
        </Show>
      </div>
    </div>
  );
}

/** Asked once per folder before its first session, as Claude's apps do. */
function TrustFolderDialog(props: {
  directory: string;
  /** Machine name when there are several, else "". */
  machine: string;
  onTrust: () => void;
  onWithoutTrust: () => void;
  onClose: () => void;
}): JSX.Element {
  const broad = () => isBroadFolder(props.directory);
  return (
    <Dialog title="Do you trust this folder?" wide onClose={() => props.onClose()}>
      <div class="trust-dialog">
        <p class="trust-path">
          <code>{props.directory}</code>
          <Show when={props.machine}>
            <span class="muted"> on {props.machine}</span>
          </Show>
        </p>
        <p>
          Agents will read, change and run code in this folder. Files in it, such as <code>AGENTS.md</code> or{" "}
          <code>.random/INSTRUCTIONS.md</code>, can tell the agent what to do, so only trust folders whose contents you
          know.
        </p>
        <Show
          when={broad()}
          fallback={<p class="muted">Trusting it also trusts the folders inside it. You can undo this in Settings.</p>}
        >
          <p class="muted">
            This is a top-level folder, so trusting it does not trust the folders inside it. Pick a project folder
            instead when you can.
          </p>
        </Show>
        <div class="dialog-actions trust-dialog-actions">
          <button type="button" class="btn" onClick={() => props.onClose()}>
            Cancel
          </button>
          <button type="button" class="btn" onClick={() => props.onWithoutTrust()}>
            Start without trusting
          </button>
          <button type="button" class="btn btn-primary" onClick={() => props.onTrust()} autofocus>
            Trust and start
          </button>
        </div>
        <p class="muted trust-note">Without trust, this session asks before every file change, command or web page.</p>
      </div>
    </Dialog>
  );
}
