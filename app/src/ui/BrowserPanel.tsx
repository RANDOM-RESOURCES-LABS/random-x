// Interactive Server Preview & Live Browser Telemetry Workbench:
// - Watches local dev server startup, polls health, and auto-attaches an isolated preview session with port/telemetry proxying.
// - Bi-directional event delegation: users click, type, and navigate directly inside the live preview while the workbench
//   concurrently captures live DOM snapshots, console logs, and network telemetry (and auto-yields on password/OTP/CAPTCHA).

import { createEffect, createSignal, For, Match, onCleanup, onMount, Show, Switch, type JSX } from "solid-js";
import {
  checkSitePolicy,
  forgetProjectBrowser,
  normalizeBrowserUrl,
  openIsolatedBrowser,
} from "../engine/browserProfiles";
import { runLiveVisualDiff, type VisualDiffViewportResult } from "../engine/visualDiff";
import type { Settings } from "../settings/settings";
import { invoke } from "../platform/ipc";
import { listen } from "@tauri-apps/api/event";
import { desktop } from "../engine/platform";
import { Glyph } from "./glyphs";
import { createMenu, PopupMenu, type MenuEntry } from "./Menu";

export interface PreviewServerEntry {
  name: string;
  port?: string;
  url?: string;
  command?: string;
}

interface DomNodeSummary {
  tag: string;
  selector: string;
  text: string;
  sensitive?: boolean;
}

interface ConsoleEntry {
  level: string;
  text: string;
  at: number;
}

interface NetworkEntry {
  url: string;
  method: string;
  status: number;
  ms: number;
  error?: string;
  at: number;
}

type ViewportPreset = "responsive" | "desktop" | "laptop" | "tablet" | "mobile";

const VIEWPORT_DIMS: Record<ViewportPreset, { label: string; width: number | null; height: number | null }> = {
  responsive: { label: "Responsive", width: null, height: null },
  desktop: { label: "Desktop 1440×900", width: 1440, height: 900 },
  laptop: { label: "Laptop 1280×800", width: 1280, height: 800 },
  tablet: { label: "Tablet 768×1024", width: 768, height: 1024 },
  mobile: { label: "Mobile 390×844", width: 390, height: 844 },
};

export function BrowserPanel(props: {
  initialUrl?: string;
  projectDir?: string;
  browserSettings?: Settings["browser"];
  launchServers: PreviewServerEntry[];
  customServers: PreviewServerEntry[];
  onStartServer: (command: string) => void;
  onOpenTerminal: () => void;
  onOpenInDevices?: (url: string) => void;
  onQuote: (text: string) => void;
  onUrlChange?: (url: string) => void;
}): JSX.Element {
  const [urlInput, setUrlInput] = createSignal(props.initialUrl ?? "");
  const [activeUrl, setActiveUrl] = createSignal(props.initialUrl ?? "");
  const [history, setHistory] = createSignal<string[]>(props.initialUrl ? [props.initialUrl] : []);
  const [histIdx, setHistIdx] = createSignal(props.initialUrl ? 0 : -1);
  const [useProxy, setUseProxy] = createSignal(false);
  const [viewport, setViewport] = createSignal<ViewportPreset>("responsive");
  const [rotated, setRotated] = createSignal(false);
  const [health, setHealth] = createSignal<{ ok: boolean; latencyMs?: number; status?: number; text: string }>({
    ok: false,
    text: "Idle",
  });
  const [drawerOpen, setDrawerOpen] = createSignal(false);
  const [drawerTab, setDrawerTab] = createSignal<"dom" | "console" | "network" | "visual">("dom");
  const [visualResults, setVisualResults] = createSignal<VisualDiffViewportResult[]>([]);
  const [visualBusy, setVisualBusy] = createSignal(false);
  const [domTitle, setDomTitle] = createSignal("");
  const [domNodes, setDomNodes] = createSignal<DomNodeSummary[]>([]);
  const [consoleLogs, setConsoleLogs] = createSignal<ConsoleEntry[]>([]);
  const [networkLogs, setNetworkLogs] = createSignal<NetworkEntry[]>([]);
  const [sensitiveNotice, setSensitiveNotice] = createSignal("");
  const [externalHintDismissed, setExternalHintDismissed] = createSignal(false);
  const [actionSelector, setActionSelector] = createSignal("");
  const [actionText, setActionText] = createSignal("");
  const [statusMsg, setStatusMsg] = createSignal("");
  const optionsMenu = createMenu();
  let frameEl: HTMLIFrameElement | undefined;
  let nativeHost: HTMLDivElement | undefined;

  const isLocalhost = (raw: string) => {
    try {
      const u = new URL(raw);
      return /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname);
    } catch {
      return false;
    }
  };

  // Outside sites in the desktop app: a real webview placed over the panel (most sites refuse to be framed), with
  // this project's own browser profile. Local dev servers stay in the frame, which also gives the telemetry.
  const nativePage = () => desktop() && !!activeUrl() && !isLocalhost(activeUrl());
  const projectKey = () => props.projectDir ?? "default";
  // The visible part of the panel only: clipped to the window and to the panel itself (its content can be wider
  // than what shows), so the page never draws over the rest of the app or past the window's edge.
  let panelEl: HTMLDivElement | undefined;
  const hostBounds = () => {
    const r = nativeHost?.getBoundingClientRect();
    if (!r) return null;
    const p = panelEl?.getBoundingClientRect();
    const left = Math.max(r.left, p?.left ?? 0, 0);
    const top = Math.max(r.top, p?.top ?? 0, 0);
    const right = Math.min(r.right, p?.right ?? Infinity, window.innerWidth);
    const bottom = Math.min(r.bottom, p?.bottom ?? Infinity, window.innerHeight);
    const width = right - left;
    const height = bottom - top;
    return width > 1 && height > 1 ? { x: left, y: top, width, height } : null;
  };
  // A native page draws above the app's own page, so it steps aside while any menu, dialog, list or tooltip of
  // the app overlaps it (the palette, pickers, Settings dialogs, this panel's menu, ...).
  const [overlayOverPage, setOverlayOverPage] = createSignal(false);
  onMount(() => {
    if (!desktop()) return;
    const check = () => {
      const host = nativeHost?.getBoundingClientRect();
      if (!host || host.width === 0) return setOverlayOverPage(false);
      const over = [
        ...document.querySelectorAll<HTMLElement>('[role="dialog"], [role="menu"], [role="listbox"], [role="tooltip"]'),
      ].some((el) => {
        if (el.closest(".browser-panel") && el.closest(".browser-native-host")) return false;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return false;
        return r.left < host.right && r.right > host.left && r.top < host.bottom && r.bottom > host.top;
      });
      setOverlayOverPage(over);
    };
    // At most once per frame (the chat streams many changes).
    let queued = false;
    const mo = new MutationObserver(() => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        check();
      });
    });
    mo.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["style", "class", "hidden"],
    });
    onCleanup(() => mo.disconnect());
  });

  createEffect(() => {
    if (!nativePage() || optionsMenu.anchor() || overlayOverPage()) {
      void invoke("browser_embed_hide", { projectDir: projectKey() }).catch(() => undefined);
      return;
    }
    const url = activeUrl();
    const place = () => {
      const b = hostBounds();
      if (!b) return void invoke("browser_embed_hide", { projectDir: projectKey() }).catch(() => undefined);
      void invoke("browser_embed_show", { projectDir: projectKey(), url, ...b }).catch((e) =>
        setStatusMsg(e instanceof Error ? e.message : String(e)),
      );
    };
    queueMicrotask(place);
    const follow = () => {
      const b = hostBounds();
      if (b) void invoke("browser_embed_bounds", { projectDir: projectKey(), ...b }).catch(() => undefined);
      else void invoke("browser_embed_hide", { projectDir: projectKey() }).catch(() => undefined);
    };
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(follow) : undefined;
    if (nativeHost) ro?.observe(nativeHost);
    if (panelEl) ro?.observe(panelEl);
    window.addEventListener("resize", follow);
    // A click in the app takes the keyboard back from the page (else typing in the chat goes to the page).
    const takeKeyboard = () => void invoke("browser_focus_app").catch(() => undefined);
    document.addEventListener("pointerdown", takeKeyboard, true);
    onCleanup(() => {
      ro?.disconnect();
      window.removeEventListener("resize", follow);
      document.removeEventListener("pointerdown", takeKeyboard, true);
    });
  });
  onCleanup(() => void invoke("browser_embed_hide", { projectDir: projectKey() }).catch(() => undefined));

  // The page reports where it went (links clicked inside it) and when it loads: the address bar follows.
  const [pageLoading, setPageLoading] = createSignal(false);
  onMount(() => {
    if (!desktop()) return;
    let off: (() => void) | undefined;
    void listen<{ projectDir: string; url: string; loading: boolean }>("browser-embed-page", (e) => {
      if (e.payload.projectDir !== projectKey()) return;
      setPageLoading(e.payload.loading);
      const url = e.payload.url;
      if (url && url !== "about:blank" && url !== activeUrl()) {
        setUrlInput(url);
        setActiveUrl(url);
        props.onUrlChange?.(url);
      }
    }).then((u) => (off = u));
    onCleanup(() => off?.());
  });
  const nativeGo = (action: "back" | "forward") =>
    void invoke("browser_embed_go", { projectDir: projectKey(), action }).catch(() => undefined);

  const iframeSrc = () => {
    const u = activeUrl();
    if (!u) return "";
    if (useProxy() && isLocalhost(u)) {
      return `/__random/browser/proxy?url=${encodeURIComponent(u)}`;
    }
    return u;
  };

  const probeServer = async (url: string) => {
    if (!isLocalhost(url)) {
      setHealth({ ok: true, text: "Connected" });
      return true;
    }
    try {
      const res = await fetch("/__random/browser", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "probe", url }),
      });
      if (!res.ok) {
        setHealth({ ok: true, text: "Connected" });
        return true;
      }
      const data = (await res.json()) as { healthy?: boolean; latencyMs?: number; status?: number; error?: string };
      if (data.healthy) {
        setHealth({
          ok: true,
          latencyMs: data.latencyMs,
          status: data.status,
          text: `Healthy · ${data.status ?? 200} · ${data.latencyMs ?? 1}ms`,
        });
        return true;
      }
      setHealth({ ok: false, text: data.error || "Waiting for dev server…" });
      return false;
    } catch {
      setHealth({ ok: true, text: "Connected" });
      return true;
    }
  };

  const navigate = (raw: string, pushHistory = true) => {
    const url = normalizeBrowserUrl(raw);
    if (!url) return;
    const policy = checkSitePolicy(url, props.browserSettings);
    if (!policy.allowed) {
      setStatusMsg(policy.reason ?? "Blocked by browser site policy.");
      return;
    }
    setUrlInput(url);
    setActiveUrl(url);
    setSensitiveNotice("");
    setExternalHintDismissed(false);
    setStatusMsg("");
    props.onUrlChange?.(url);
    if (pushHistory) {
      const next = [...history().slice(0, histIdx() + 1), url];
      setHistory(next);
      setHistIdx(next.length - 1);
    }
    void probeServer(url);
  };

  // Auto-watch when a local server is starting: poll up to 10 times until healthy, then refresh preview.
  const startAndAttach = (command: string, targetUrl = "http://localhost:3000") => {
    props.onStartServer(command);
    setUrlInput(targetUrl);
    setHealth({ ok: false, text: "Starting server & waiting for health check…" });
    let attempts = 0;
    const timer = setInterval(async () => {
      attempts++;
      const ok = await probeServer(targetUrl);
      if (ok) {
        clearInterval(timer);
        navigate(targetUrl);
        setStatusMsg(`Auto-attached isolated telemetry preview to ${targetUrl}.`);
      } else if (attempts >= 12) {
        clearInterval(timer);
        setHealth({ ok: false, text: "Server did not respond on :3000 yet — enter its URL above." });
      }
    }, 1500);
    onCleanup(() => clearInterval(timer));
  };

  const sendBridgeCmd = (payload: Record<string, unknown>) => {
    if (!frameEl?.contentWindow) return;
    frameEl.contentWindow.postMessage({ __randomCmd: true, ...payload }, "*");
  };

  onMount(() => {
    const onMessage = (ev: MessageEvent) => {
      const d = ev.data as { __randomBridge?: boolean; type?: string; payload?: unknown } | null;
      if (!d || !d.__randomBridge) return;
      if (d.type === "dom") {
        const p = d.payload as { title?: string; nodes?: DomNodeSummary[] };
        setDomTitle(p.title ?? "");
        setDomNodes(Array.isArray(p.nodes) ? p.nodes : []);
      } else if (d.type === "console") {
        const p = d.payload as ConsoleEntry;
        setConsoleLogs((prev) => [p, ...prev].slice(0, 80));
      } else if (d.type === "network") {
        const p = d.payload as NetworkEntry;
        setNetworkLogs((prev) => [p, ...prev].slice(0, 80));
      } else if (d.type === "sensitive") {
        const p = d.payload as { reason?: string };
        setSensitiveNotice(p.reason ?? "Sensitive auth/CAPTCHA input detected — automation paused for user control.");
      } else if (d.type === "action-ack") {
        const p = d.payload as { detail?: string };
        if (p.detail) setStatusMsg(p.detail);
      }
    };
    window.addEventListener("message", onMessage);
    onCleanup(() => window.removeEventListener("message", onMessage));
  });

  createEffect(() => {
    const next = props.initialUrl?.trim() ?? "";
    if (next && next !== activeUrl()) {
      setUrlInput(next);
      setActiveUrl(next);
    }
  });

  createEffect(() => {
    if (activeUrl()) void probeServer(activeUrl());
  });

  const frameStyle = () => {
    const dims = VIEWPORT_DIMS[viewport()];
    if (!dims.width || !dims.height) return undefined;
    const w = rotated() ? dims.height : dims.width;
    const h = rotated() ? dims.width : dims.height;
    return { width: `${w}px`, height: `${h}px`, "max-width": "100%" };
  };

  const quoteTelemetry = () => {
    const errs = consoleLogs()
      .filter((c) => c.level === "error")
      .slice(0, 5);
    const failedNet = networkLogs()
      .filter((n) => n.status === 0 || n.status >= 400)
      .slice(0, 5);
    const lines = [
      `Browser telemetry for ${activeUrl()} (${domTitle() || "Preview"}, viewport: ${viewport()}):`,
      `- DOM interactive nodes captured: ${domNodes().length}`,
      errs.length ? `- Console errors:\n${errs.map((e) => `  - ${e.text}`).join("\n")}` : "- Console errors: 0",
      failedNet.length
        ? `- Failed network requests:\n${failedNet.map((n) => `  - ${n.method} ${n.url} -> ${n.status || n.error}`).join("\n")}`
        : "- Failed network requests: 0",
    ];
    props.onQuote(lines.join("\n"));
    setStatusMsg("Added the page's errors and failed requests to your message.");
  };

  return (
    <div class="browser-panel" ref={panelEl}>
      <div class="browser-nav-bar browser-url-bar">
        <button
          type="button"
          class="icon-button"
          aria-label="Back"
          disabled={!nativePage() && histIdx() <= 0}
          onClick={() => {
            if (nativePage()) return nativeGo("back");
            const idx = histIdx() - 1;
            if (idx >= 0) {
              setHistIdx(idx);
              navigate(history()[idx], false);
            }
          }}
        >
          ←
        </button>
        <button
          type="button"
          class="icon-button"
          aria-label="Forward"
          disabled={!nativePage() && (histIdx() < 0 || histIdx() >= history().length - 1)}
          onClick={() => {
            if (nativePage()) return nativeGo("forward");
            const idx = histIdx() + 1;
            if (idx < history().length) {
              setHistIdx(idx);
              navigate(history()[idx], false);
            }
          }}
        >
          →
        </button>
        <button
          type="button"
          class="icon-button"
          aria-label="Reload preview"
          title="Reload"
          onClick={() => {
            if (nativePage()) {
              void invoke("browser_embed_go", { projectDir: projectKey(), action: "reload" }).catch(() => undefined);
              return;
            }
            const cur = activeUrl();
            if (cur) {
              setActiveUrl("");
              queueMicrotask(() => setActiveUrl(cur));
            }
          }}
        >
          <Glyph name="play" size={14} />
        </button>
        <button
          type="button"
          class="icon-button"
          aria-label="Server launcher"
          title="Server launcher"
          onClick={() => setActiveUrl("")}
        >
          <Glyph name="server" size={14} />
        </button>
        <form
          class="browser-url-form"
          onSubmit={(e) => {
            e.preventDefault();
            navigate(urlInput());
          }}
        >
          <input
            class="search-input"
            aria-label="Preview URL"
            placeholder="http://localhost:5173 or any dev server URL…"
            value={urlInput()}
            onInput={(e) => setUrlInput(e.currentTarget.value)}
          />
          <button type="submit" class="btn btn-small">
            Go
          </button>
        </form>
        {/* Outside sites: a loading note instead of the dev-server health check. */}
        <Show
          when={!nativePage()}
          fallback={
            <Show when={pageLoading()}>
              <span class="badge-soft" role="status">
                Loading…
              </span>
            </Show>
          }
        >
          <span class="badge-soft" title="Server health">
            {health().text}
          </span>
        </Show>
        <div class="browser-tool-icons" role="toolbar" aria-label="Browser actions">
          {/* A plain, labelled button: a camera icon here looked like "screenshot" and dropped text into the chat. */}
          {/* Console and network details exist for local dev servers (the frame); not for outside sites. */}
          <Show when={!nativePage()}>
            <button
              type="button"
              class="btn btn-small"
              title="Add this page's console errors and failed requests to your message"
              onClick={quoteTelemetry}
            >
              Add to message
            </button>
          </Show>
          <Show when={props.onOpenInDevices && activeUrl()}>
            <button
              type="button"
              class="icon-button"
              aria-label="Open in a simulator"
              title="Open this address in the iOS or Android simulator"
              onClick={() => props.onOpenInDevices?.(activeUrl())}
            >
              <Glyph name="smartphone" size={15} />
            </button>
          </Show>
          <button
            type="button"
            class="icon-button"
            aria-label="Open in external browser"
            title="Open in external browser"
            onClick={() => {
              if (activeUrl()) window.open(activeUrl(), "_blank", "noopener,noreferrer");
            }}
          >
            <Glyph name="external" size={15} />
          </button>
          <button
            type="button"
            class="icon-button"
            aria-label="Browser options"
            title="Browser options"
            aria-haspopup="menu"
            aria-expanded={optionsMenu.isOpen()}
            onClick={(e) => (optionsMenu.isOpen() ? optionsMenu.close() : optionsMenu.openAt({ el: e.currentTarget }))}
          >
            <Glyph name="more" size={16} />
          </button>
          <Show when={optionsMenu.anchor()}>
            {(a) => {
              const entries: MenuEntry[] = [
                {
                  label: "Copy link",
                  onSelect: () => {
                    if (activeUrl()) void navigator.clipboard?.writeText(activeUrl()).catch(() => undefined);
                    setStatusMsg(activeUrl() ? "Link copied." : "No URL loaded yet.");
                  },
                },
                ...(activeUrl()
                  ? [
                      {
                        label: "Open in isolated project window",
                        onSelect: () => {
                          void openIsolatedBrowser(props.projectDir ?? "default", activeUrl()).catch((e) =>
                            setStatusMsg(e instanceof Error ? e.message : "Could not open window."),
                          );
                        },
                      } as MenuEntry,
                    ]
                  : []),
                {
                  label: "Open in external browser",
                  onSelect: () => {
                    if (activeUrl()) window.open(activeUrl(), "_blank", "noopener,noreferrer");
                  },
                },
                {
                  label: "Show dev server logs",
                  onSelect: () => props.onOpenTerminal(),
                },
                { kind: "separator" },
                { kind: "label", label: "Viewport" },
                ...(Object.keys(VIEWPORT_DIMS) as ViewportPreset[]).map((key) => ({
                  label: VIEWPORT_DIMS[key].label,
                  checked: viewport() === key,
                  onSelect: () => setViewport(key),
                })),
                ...(viewport() !== "responsive"
                  ? [
                      {
                        label: rotated() ? "Orientation: Landscape" : "Orientation: Portrait",
                        onSelect: () => setRotated((r) => !r),
                      } as MenuEntry,
                    ]
                  : []),
                { kind: "separator" },
                {
                  label: `Telemetry drawer (${consoleLogs().length + networkLogs().length})`,
                  checked: drawerOpen(),
                  onSelect: () => setDrawerOpen((v) => !v),
                },
                {
                  label: "Telemetry proxy (dev only)",
                  checked: useProxy(),
                  onSelect: () => setUseProxy((v) => !v),
                },
                { kind: "separator" },
                {
                  label: "Forget this project's browser",
                  danger: true,
                  onSelect: () => {
                    if (
                      typeof globalThis.confirm === "function" &&
                      !globalThis.confirm("Forget cookies, cache, and sign-ins for this project's browser?")
                    ) {
                      return;
                    }
                    void forgetProjectBrowser(props.projectDir ?? "default")
                      .then(() => setStatusMsg("Cleared this project's browser profile."))
                      .catch((e) => setStatusMsg(e instanceof Error ? e.message : "Could not clear browser profile."));
                  },
                },
              ];
              return <PopupMenu label="Browser options" anchor={a()} entries={entries} onClose={optionsMenu.close} />;
            }}
          </Show>
        </div>
      </div>

      <Show when={!desktop() && activeUrl() && !isLocalhost(activeUrl()) && !externalHintDismissed()}>
        <div class="browser-external-hint" role="note">
          <span class="muted">
            External site? Open in this project&apos;s isolated browser window if embedded frame is blocked.
          </span>
          <div class="row-wrap">
            <button
              type="button"
              class="link"
              onClick={() =>
                void openIsolatedBrowser(props.projectDir ?? "default", activeUrl()).catch((e) =>
                  setStatusMsg(e instanceof Error ? e.message : "Could not open window."),
                )
              }
            >
              Open in isolated project window
            </button>
            <button
              type="button"
              class="link"
              onClick={() => window.open(activeUrl(), "_blank", "noopener,noreferrer")}
            >
              Open in system browser
            </button>
          </div>
          <button
            type="button"
            class="icon-button"
            aria-label="Dismiss hint"
            onClick={() => setExternalHintDismissed(true)}
          >
            <Glyph name="close" size={14} />
          </button>
        </div>
      </Show>

      <Show when={sensitiveNotice()}>
        <p class="form-error" role="alert">
          {sensitiveNotice()}
        </p>
      </Show>
      <Show when={statusMsg()}>
        <p class="inspector-empty" role="status">
          {statusMsg()}
        </p>
      </Show>

      <Show
        when={activeUrl()}
        fallback={
          <div class="browser-launcher">
            <div class="browser-server-table">
              <For each={props.launchServers}>
                {(srv) => (
                  <div class="browser-server-row">
                    <Glyph name="server" size={14} />
                    <span class="browser-server-name">{srv.name}</span>
                    <span class="browser-server-port">{srv.port ?? srv.url}</span>
                    <button
                      type="button"
                      class="btn btn-small btn-primary"
                      onClick={() => srv.url && navigate(srv.url)}
                    >
                      Preview
                    </button>
                  </div>
                )}
              </For>
              <For each={props.customServers}>
                {(srv) => (
                  <div class="browser-server-row">
                    <Glyph name="server" size={14} />
                    <span class="browser-server-name">{srv.name}</span>
                    <span class="browser-server-port">{srv.command}</span>
                    <button
                      type="button"
                      class="btn btn-small"
                      onClick={() => srv.command && startAndAttach(srv.command, srv.url ?? "http://localhost:3000")}
                    >
                      Start &amp; Attach
                    </button>
                  </div>
                )}
              </For>
            </div>
            <p class="muted">
              Start a dev server to auto-attach live DOM + network telemetry, or enter any URL above.
              <br />
              Configure presets in <code>.random/launch.json</code> or{" "}
              <button type="button" class="link" onClick={props.onOpenTerminal}>
                open Terminal
              </button>
              .
            </p>
          </div>
        }
      >
        <div class="browser-stage">
          <Show when={nativePage()}>
            <div
              ref={nativeHost}
              class="browser-native-host"
              aria-label={`Page: ${activeUrl()}`}
              style={frameStyle()}
            />
          </Show>
          <iframe
            hidden={nativePage()}
            ref={(el) => (frameEl = el)}
            class="browser-frame"
            data-viewport={viewport()}
            title="Live interactive server preview"
            src={iframeSrc()}
            style={frameStyle()}
            onLoad={() => sendBridgeCmd({ action: "snapshot" })}
          />
        </div>
      </Show>

      <Show when={drawerOpen() && activeUrl()}>
        <div class="browser-telemetry-drawer">
          <div class="browser-viewport-bar">
            <div class="segmented" role="tablist" aria-label="Telemetry view">
              <button
                type="button"
                role="tab"
                aria-selected={drawerTab() === "dom"}
                onClick={() => setDrawerTab("dom")}
              >
                Live DOM ({domNodes().length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={drawerTab() === "console"}
                onClick={() => setDrawerTab("console")}
              >
                Console ({consoleLogs().length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={drawerTab() === "network"}
                onClick={() => setDrawerTab("network")}
              >
                Network ({networkLogs().length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={drawerTab() === "visual"}
                onClick={() => setDrawerTab("visual")}
              >
                Visual Diff ({visualResults().length})
              </button>
            </div>
            <button type="button" class="btn btn-small" onClick={() => sendBridgeCmd({ action: "snapshot" })}>
              Refresh DOM
            </button>
          </div>

          <Switch>
            <Match when={drawerTab() === "dom"}>
              <div class="git-commit-box">
                <input
                  class="search-input"
                  placeholder="CSS selector (e.g. button.submit, #email)"
                  value={actionSelector()}
                  onInput={(e) => setActionSelector(e.currentTarget.value)}
                />
                <input
                  class="search-input"
                  placeholder="Text to type (optional)"
                  value={actionText()}
                  onInput={(e) => setActionText(e.currentTarget.value)}
                />
                <button
                  type="button"
                  class="btn btn-small"
                  disabled={!actionSelector().trim()}
                  onClick={() => sendBridgeCmd({ action: "click", selector: actionSelector().trim() })}
                >
                  Click
                </button>
                <button
                  type="button"
                  class="btn btn-small"
                  disabled={!actionSelector().trim()}
                  onClick={() =>
                    sendBridgeCmd({ action: "type", selector: actionSelector().trim(), text: actionText() })
                  }
                >
                  Type
                </button>
              </div>
              <ul class="git-tree-list">
                <For each={domNodes().slice(0, 30)}>
                  {(node) => (
                    <li class="git-tree-row">
                      <button type="button" class="git-file-pick" onClick={() => setActionSelector(node.selector)}>
                        <code class="badge-soft">{node.tag}</code>
                        <span class="git-file-path">{node.selector}</span>
                        <span class="muted">{node.text}</span>
                      </button>
                      <button
                        type="button"
                        class="btn btn-small"
                        onClick={() =>
                          props.onQuote(`Element \`${node.selector}\` (${node.text || node.tag}) on ${activeUrl()}`)
                        }
                      >
                        Quote
                      </button>
                    </li>
                  )}
                </For>
              </ul>
            </Match>
            <Match when={drawerTab() === "console"}>
              <Show when={consoleLogs().length > 0} fallback={<p class="muted">No console output captured yet.</p>}>
                <ul class="git-tree-list">
                  <For each={consoleLogs()}>
                    {(entry) => (
                      <li class="git-tree-row">
                        <span class="badge-soft">{entry.level}</span>
                        <code class="git-file-path">{entry.text}</code>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            </Match>
            <Match when={drawerTab() === "network"}>
              <Show when={networkLogs().length > 0} fallback={<p class="muted">No fetch/XHR requests captured yet.</p>}>
                <ul class="git-tree-list">
                  <For each={networkLogs()}>
                    {(req) => (
                      <li class="git-tree-row">
                        <span class="badge-soft">{req.method}</span>
                        <span class="badge-soft">{req.status || "ERR"}</span>
                        <span class="git-file-path">{req.url}</span>
                        <span class="muted">{req.ms}ms</span>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            </Match>
            <Match when={drawerTab() === "visual"}>
              <div class="row-wrap">
                <button
                  type="button"
                  class="btn btn-small btn-primary"
                  disabled={visualBusy() || !activeUrl()}
                  onClick={async () => {
                    setVisualBusy(true);
                    const res = await runLiveVisualDiff(activeUrl(), { updateBaseline: false });
                    if (res.error) setStatusMsg(res.error);
                    else {
                      setVisualResults(res.results);
                      setStatusMsg("Multi-viewport visual diff complete.");
                    }
                    setVisualBusy(false);
                  }}
                >
                  {visualBusy() ? "Diffing…" : "Run Multi-Viewport Diff"}
                </button>
                <button
                  type="button"
                  class="btn btn-small"
                  disabled={visualBusy() || !activeUrl()}
                  onClick={async () => {
                    setVisualBusy(true);
                    const res = await runLiveVisualDiff(activeUrl(), { updateBaseline: true });
                    if (res.error) setStatusMsg(res.error);
                    else {
                      setVisualResults(res.results);
                      setStatusMsg("Saved fresh visual baseline across mobile, tablet, and desktop.");
                    }
                    setVisualBusy(false);
                  }}
                >
                  Update Baseline
                </button>
                <Show when={visualResults().length > 0}>
                  <button
                    type="button"
                    class="btn btn-small"
                    onClick={() =>
                      props.onQuote(
                        `Visual diff report for ${activeUrl()}:\n` +
                          visualResults()
                            .map(
                              (r) =>
                                `- ${r.viewport} (${r.width}×${r.height}): ${r.passed ? "PASS" : "FAIL"} (${r.mismatchPct}% delta)`,
                            )
                            .join("\n"),
                      )
                    }
                  >
                    Quote report
                  </button>
                </Show>
              </div>
              <Show
                when={visualResults().length > 0}
                fallback={<p class="muted">Run a multi-viewport visual diff to capture or compare baselines.</p>}
              >
                <ul class="git-tree-list">
                  <For each={visualResults()}>
                    {(r) => (
                      <li class="git-tree-row">
                        <span class="badge-soft">{r.passed ? "PASS" : "FAIL"}</span>
                        <span class="git-file-path">
                          {r.viewport} ({r.width}×{r.height})
                        </span>
                        <span class="muted">{r.baselineSaved ? "baseline saved" : `${r.mismatchPct}% delta`}</span>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            </Match>
          </Switch>
        </div>
      </Show>
    </div>
  );
}
