//! The agent's `look` tool: it checks its own work the way a person would, by opening the page in a real browser.
//!
//! A headless Chrome, Edge, Chromium or Brave (found on the machine, or `RANDOM_CHROME`) is driven over the DevTools
//! protocol on a local WebSocket. For each look: a fresh tab at the asked width (phone, tablet, desktop), the page
//! loaded and left to settle (load event, then no network for half a second, at most 8 s), optional steps (click,
//! type, press, scroll, wait), then a screenshot, the visible text, an outline (headings, buttons, links, fields)
//! and everything that went wrong: console errors and warnings, uncaught exceptions, failed requests and HTTP
//! errors. The browser stays open between looks (fast) and closes with the app.
//!
//! Without a Chrome-family browser it says so plainly; the person can install one or point `RANDOM_CHROME` at it.

use super::tools::ToolOutcome;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::{Mutex, broadcast, mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;

pub fn schema() -> Value {
    json!({ "type": "function", "function": {
        "name": "look",
        "description": "Open a page in a real browser and see it as the person would: a screenshot, its visible text, an outline (headings, buttons, links, fields) and what went wrong (console errors, uncaught exceptions, failed requests, HTTP errors). Use it to check your work after changing anything people see: a running dev server's address (from the `server` tool), any http(s) address, or an HTML file in the workspace. Check at phone and desktop width. `steps` act on the page first (click a button, fill a field, press Enter) to check that it works, not only that it renders.",
        "parameters": {
            "type": "object",
            "properties": {
                "url": { "type": "string", "description": "http(s) address, or a workspace file path such as `index.html`." },
                "widths": {
                    "type": "array",
                    "items": { "type": "string", "enum": ["phone", "tablet", "desktop"] },
                    "description": "Screen sizes to look at (default: desktop). Each gives its own screenshot."
                },
                "steps": {
                    "type": "array",
                    "description": "Done in order before looking: {\"click\": \"css selector\"}, {\"type\": {\"selector\": \"…\", \"text\": \"…\"}}, {\"press\": \"Enter\"}, {\"scroll\": 800}, {\"wait\": 500}.",
                    "items": { "type": "object" }
                },
                "full_page": { "type": "boolean", "description": "Screenshot the whole page, not only the first screen (default false)." }
            },
            "required": ["url"]
        }
    }})
}

/// A width the page is looked at.
fn viewport(name: &str) -> (u32, u32, bool) {
    match name {
        "phone" => (390, 844, true),
        "tablet" => (820, 1180, true),
        _ => (1280, 800, false),
    }
}

/// The address to open: http(s) as given; a workspace file as file://. Anything else is refused.
pub fn resolve_url(raw: &str, workspace: &Path) -> Result<String, String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err("Give the `url` to look at.".into());
    }
    let lower = raw.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return Ok(raw.to_string());
    }
    if lower.starts_with("localhost:") || lower.starts_with("127.0.0.1:") {
        return Ok(format!("http://{raw}"));
    }
    if lower.contains("://") {
        return Err("Only http(s) addresses and files in the workspace can be looked at.".into());
    }
    let path = super::tools::safe_workspace_path(workspace, raw.trim_start_matches("file:"))?;
    if !path.is_file() {
        return Err(format!("{raw} is not a file in the workspace."));
    }
    let abs = std::fs::canonicalize(&path).map_err(|e| e.to_string())?;
    let mut s = abs.to_string_lossy().replace('\\', "/");
    if !s.starts_with('/') {
        s = format!("/{s}");
    }
    Ok(format!("file://{}", s.replace(' ', "%20")))
}

/// Looking at this computer's own pages (and workspace files) changes nothing; other sites ask first.
pub fn is_local(url: &str) -> bool {
    let u = url.trim().to_ascii_lowercase();
    if u.starts_with("file://") {
        return true;
    }
    let Some((_, rest)) = u.split_once("://") else {
        // A workspace file, or `localhost:5173` without a scheme.
        return !u.contains('.')
            || u.starts_with("localhost")
            || u.starts_with("127.0.0.1")
            || u.ends_with(".html");
    };
    let host_port = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = if host_port.starts_with('[') {
        host_port
            .split(']')
            .next()
            .unwrap_or("")
            .trim_start_matches('[')
    } else {
        host_port.split(':').next().unwrap_or("")
    };
    matches!(host, "localhost" | "127.0.0.1" | "::1" | "0.0.0.0")
}

/// A Chrome-family browser on this machine.
pub fn find_browser() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("RANDOM_CHROME").map(PathBuf::from)
        && p.is_file()
    {
        return Some(p);
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    #[cfg(target_os = "macos")]
    {
        let apps = [
            "Google Chrome.app/Contents/MacOS/Google Chrome",
            "Chromium.app/Contents/MacOS/Chromium",
            "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "Brave Browser.app/Contents/MacOS/Brave Browser",
            "Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
        ];
        for root in [
            PathBuf::from("/Applications"),
            crate::engine::home_dir()
                .unwrap_or_default()
                .join("Applications"),
        ] {
            candidates.extend(apps.iter().map(|a| root.join(a)));
        }
    }
    #[cfg(target_os = "windows")]
    {
        for var in ["PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"] {
            if let Some(base) = std::env::var_os(var).map(PathBuf::from) {
                candidates.push(base.join("Google/Chrome/Application/chrome.exe"));
                candidates.push(base.join("Microsoft/Edge/Application/msedge.exe"));
                candidates.push(base.join("BraveSoftware/Brave-Browser/Application/brave.exe"));
                candidates.push(base.join("Chromium/Application/chrome.exe"));
            }
        }
    }
    #[cfg(target_os = "linux")]
    {
        let path = std::env::var_os("PATH").unwrap_or_default();
        for dir in std::env::split_paths(&path) {
            for name in [
                "google-chrome",
                "google-chrome-stable",
                "chromium",
                "chromium-browser",
                "microsoft-edge",
                "brave-browser",
            ] {
                candidates.push(dir.join(name));
            }
        }
    }
    candidates.into_iter().find(|p| p.is_file())
}

// ------------------------------------------------------------------------------------------------ DevTools client

type Pending = Arc<std::sync::Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>;

/// One connection to the browser: commands with replies, and every event to whoever listens.
struct Cdp {
    out: mpsc::UnboundedSender<String>,
    pending: Pending,
    events: broadcast::Sender<Value>,
    next: AtomicU64,
}

impl Cdp {
    async fn connect(ws_url: &str) -> Result<Self, String> {
        let (ws, _) = tokio_tungstenite::connect_async(ws_url)
            .await
            .map_err(|e| format!("Could not reach the browser: {e}"))?;
        let (mut sink, mut stream) = ws.split();
        let (out, mut rx) = mpsc::unbounded_channel::<String>();
        let pending: Pending = Arc::default();
        let (events, _) = broadcast::channel(4096);
        tauri::async_runtime::spawn(async move {
            while let Some(text) = rx.recv().await {
                if sink.send(Message::text(text)).await.is_err() {
                    break;
                }
            }
        });
        {
            let pending = pending.clone();
            let events = events.clone();
            tauri::async_runtime::spawn(async move {
                while let Some(Ok(msg)) = stream.next().await {
                    let Ok(text) = msg.to_text() else { continue };
                    let Ok(v) = serde_json::from_str::<Value>(text) else {
                        continue;
                    };
                    if let Some(id) = v.get("id").and_then(Value::as_u64) {
                        if let Some(tx) = pending
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .remove(&id)
                        {
                            let res = match v.get("error") {
                                Some(e) => Err(e
                                    .get("message")
                                    .and_then(Value::as_str)
                                    .unwrap_or("The browser refused that.")
                                    .to_string()),
                                None => Ok(v.get("result").cloned().unwrap_or(Value::Null)),
                            };
                            let _ = tx.send(res);
                        }
                    } else {
                        let _ = events.send(v);
                    }
                }
                // The browser went away: fail whatever still waits.
                for (_, tx) in pending.lock().unwrap_or_else(|p| p.into_inner()).drain() {
                    let _ = tx.send(Err("The browser closed.".into()));
                }
            });
        }
        Ok(Self {
            out,
            pending,
            events,
            next: AtomicU64::new(1),
        })
    }

    async fn send(
        &self,
        session: Option<&str>,
        method: &str,
        params: Value,
    ) -> Result<Value, String> {
        let id = self.next.fetch_add(1, Ordering::SeqCst);
        let mut msg = json!({ "id": id, "method": method, "params": params });
        if let Some(s) = session {
            msg["sessionId"] = json!(s);
        }
        let (tx, rx) = oneshot::channel();
        self.pending
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(id, tx);
        self.out
            .send(msg.to_string())
            .map_err(|_| "The browser closed.".to_string())?;
        match tokio::time::timeout(Duration::from_secs(30), rx).await {
            Ok(Ok(r)) => r,
            Ok(Err(_)) => Err("The browser closed.".into()),
            Err(_) => {
                self.pending
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .remove(&id);
                Err(format!("The browser did not answer {method} in 30 s."))
            }
        }
    }
}

struct Browser {
    child: tokio::process::Child,
    cdp: Cdp,
    _profile: PathBuf,
}

static BROWSER: tokio::sync::OnceCell<Mutex<Option<Browser>>> = tokio::sync::OnceCell::const_new();

async fn browser_slot() -> &'static Mutex<Option<Browser>> {
    BROWSER.get_or_init(|| async { Mutex::new(None) }).await
}

async fn launch() -> Result<Browser, String> {
    let exe = find_browser().ok_or(
        "No Chrome, Edge, Chromium or Brave was found on this computer, so the page cannot be looked at. Install one, or set RANDOM_CHROME to its program file.",
    )?;
    let profile = std::env::temp_dir().join(format!("random-look-{}", std::process::id()));
    let _ = std::fs::create_dir_all(&profile);
    let mut child = tokio::process::Command::new(&exe)
        .args([
            "--headless=new",
            "--remote-debugging-port=0",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-extensions",
            "--disable-background-networking",
            "--disable-sync",
            "--hide-scrollbars",
            "--mute-audio",
            "--force-color-profile=srgb",
        ])
        .arg(format!("--user-data-dir={}", profile.display()))
        .arg("about:blank")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("Could not start {}: {e}", exe.display()))?;
    let stderr = child.stderr.take().ok_or("The browser gave no output.")?;
    let mut lines = BufReader::new(stderr).lines();
    let ws = tokio::time::timeout(Duration::from_secs(20), async {
        while let Ok(Some(l)) = lines.next_line().await {
            if let Some(i) = l.find("ws://") {
                return Some(l[i..].trim().to_string());
            }
        }
        None
    })
    .await
    .ok()
    .flatten()
    .ok_or("The browser started but did not open its DevTools port.")?;
    // Keep reading its output so it never blocks on a full pipe.
    tauri::async_runtime::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });
    let cdp = Cdp::connect(&ws).await?;
    Ok(Browser {
        child,
        cdp,
        _profile: profile,
    })
}

/// Close the browser (the app is quitting).
pub async fn shutdown() {
    if let Some(slot) = BROWSER.get()
        && let Some(mut b) = slot.lock().await.take()
    {
        let _ = b.child.kill().await;
    }
}

// ------------------------------------------------------------------------------------------------ one look

#[derive(Debug, Default)]
pub struct Findings {
    pub console: Vec<String>,
    pub exceptions: Vec<String>,
    pub failed: Vec<String>,
}

const OUTLINE_JS: &str = r#"(() => {
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const name = (el) => (el.getAttribute('aria-label') || el.innerText || el.value || el.getAttribute('placeholder')
    || el.getAttribute('title') || el.getAttribute('alt') || '').trim().replace(/\s+/g, ' ').slice(0, 80);
  const pick = (sel, max) => [...document.querySelectorAll(sel)].filter(vis).slice(0, max).map(name).filter(Boolean);
  const fields = [...document.querySelectorAll('input,select,textarea')].filter(vis).slice(0, 30).map((el) => {
    const id = el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
    return ((id && id.innerText) || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.name || el.type || '').trim().slice(0, 60);
  });
  const sw = document.documentElement.scrollWidth, cw = document.documentElement.clientWidth;
  return {
    title: document.title,
    headings: pick('h1,h2,h3', 25),
    buttons: pick('button,[role=button],input[type=submit],input[type=button]', 40),
    links: pick('a[href]', 40),
    fields,
    images_missing: [...document.images].filter((i) => i.complete && i.naturalWidth === 0).map((i) => i.src).slice(0, 10),
    overflow: sw > cw + 1 ? `the page is ${sw}px wide in a ${cw}px screen (sideways scrolling)` : null,
    text: (document.body ? document.body.innerText : '').replace(/\n{3,}/g, '\n\n').slice(0, 6000),
  };
})()"#;

fn js_string(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into())
}

/// One step on the page; returns what happened in words.
async fn step(cdp: &Cdp, sid: &str, st: &Value) -> Result<String, String> {
    let eval = |expr: String| async move {
        let r = cdp
            .send(
                Some(sid),
                "Runtime.evaluate",
                json!({ "expression": expr, "returnByValue": true, "awaitPromise": true }),
            )
            .await?;
        if let Some(ex) = r.get("exceptionDetails") {
            return Err(ex
                .pointer("/exception/description")
                .or_else(|| ex.get("text"))
                .and_then(Value::as_str)
                .unwrap_or("The page threw an error.")
                .to_string());
        }
        Ok(r.pointer("/result/value").cloned().unwrap_or(Value::Null))
    };
    if let Some(sel) = st.get("click").and_then(Value::as_str) {
        let found = eval(format!(
            "(() => {{ const el = document.querySelector({0}); if (!el) return false; el.scrollIntoView({{block:'center'}}); el.click(); return true; }})()",
            js_string(sel)
        ))
        .await?;
        return if found == Value::Bool(true) {
            Ok(format!("clicked {sel}"))
        } else {
            Err(format!("Nothing on the page matches `{sel}` to click."))
        };
    }
    if let Some(t) = st.get("type") {
        let sel = t
            .get("selector")
            .and_then(Value::as_str)
            .ok_or("`type` needs a `selector`.")?;
        let text = t.get("text").and_then(Value::as_str).unwrap_or("");
        let found = eval(format!(
            "(() => {{ const el = document.querySelector({0}); if (!el) return false; el.focus();
               const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
               const set = Object.getOwnPropertyDescriptor(proto, 'value');
               if (set && set.set && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) set.set.call(el, {1}); else el.textContent = {1};
               el.dispatchEvent(new Event('input', {{bubbles:true}})); el.dispatchEvent(new Event('change', {{bubbles:true}})); return true; }})()",
            js_string(sel),
            js_string(text)
        ))
        .await?;
        return if found == Value::Bool(true) {
            Ok(format!("typed into {sel}"))
        } else {
            Err(format!("Nothing on the page matches `{sel}` to type into."))
        };
    }
    if let Some(key) = st.get("press").and_then(Value::as_str) {
        let (code, text) = match key {
            "Enter" => ("Enter", "\r"),
            "Tab" => ("Tab", ""),
            "Escape" => ("Escape", ""),
            other => (other, ""),
        };
        for kind in ["keyDown", "keyUp"] {
            cdp.send(
                Some(sid),
                "Input.dispatchKeyEvent",
                json!({ "type": kind, "key": key, "code": code, "text": if kind == "keyDown" { text } else { "" },
                        "windowsVirtualKeyCode": match key { "Enter" => 13, "Tab" => 9, "Escape" => 27, _ => 0 } }),
            )
            .await?;
        }
        return Ok(format!("pressed {key}"));
    }
    if let Some(px) = st.get("scroll").and_then(Value::as_i64) {
        eval(format!("window.scrollBy(0, {px})")).await?;
        return Ok(format!("scrolled {px}px"));
    }
    if let Some(ms) = st.get("wait").and_then(Value::as_u64) {
        tokio::time::sleep(Duration::from_millis(ms.min(10_000))).await;
        return Ok(format!("waited {ms} ms"));
    }
    Err(format!(
        "Unknown step {st}: use click, type, press, scroll or wait."
    ))
}

fn note_event(
    ev: &Value,
    sid: &str,
    f: &mut Findings,
    inflight: &mut i64,
    last_net: &mut Instant,
    loaded: &mut bool,
) {
    if ev.get("sessionId").and_then(Value::as_str) != Some(sid) {
        return;
    }
    let p = &ev["params"];
    match ev.get("method").and_then(Value::as_str).unwrap_or("") {
        "Page.loadEventFired" => *loaded = true,
        "Network.requestWillBeSent" => {
            *inflight += 1;
            *last_net = Instant::now();
        }
        "Network.loadingFinished" => {
            *inflight -= 1;
            *last_net = Instant::now();
        }
        "Network.loadingFailed" => {
            *inflight -= 1;
            *last_net = Instant::now();
            if p.get("canceled").and_then(Value::as_bool) != Some(true) {
                f.failed.push(format!(
                    "{} ({})",
                    p.get("errorText")
                        .and_then(Value::as_str)
                        .unwrap_or("failed"),
                    p.get("type").and_then(Value::as_str).unwrap_or("request")
                ));
            }
        }
        "Network.responseReceived" => {
            let status = p
                .pointer("/response/status")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            if status >= 400 {
                f.failed.push(format!(
                    "HTTP {status} {}",
                    p.pointer("/response/url")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                ));
            }
        }
        "Runtime.consoleAPICalled" => {
            let kind = p.get("type").and_then(Value::as_str).unwrap_or("log");
            if matches!(kind, "error" | "warning" | "assert") {
                let text: Vec<String> = p
                    .get("args")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .map(|a| {
                        a.get("value")
                            .map(|v| {
                                v.as_str()
                                    .map(str::to_string)
                                    .unwrap_or_else(|| v.to_string())
                            })
                            .or_else(|| {
                                a.get("description")
                                    .and_then(Value::as_str)
                                    .map(str::to_string)
                            })
                            .unwrap_or_default()
                    })
                    .collect();
                f.console.push(format!(
                    "{kind}: {}",
                    text.join(" ").chars().take(400).collect::<String>()
                ));
            }
        }
        "Runtime.exceptionThrown" => {
            let d = &p["exceptionDetails"];
            f.exceptions.push(
                d.pointer("/exception/description")
                    .or_else(|| d.get("text"))
                    .and_then(Value::as_str)
                    .unwrap_or("Uncaught error")
                    .chars()
                    .take(600)
                    .collect(),
            );
        }
        "Log.entryAdded" => {
            let e = &p["entry"];
            if e.get("level").and_then(Value::as_str) == Some("error") {
                f.console.push(format!(
                    "error: {}",
                    e.get("text")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .chars()
                        .take(400)
                        .collect::<String>()
                ));
            }
        }
        _ => {}
    }
}

/// Look at `url` at one width: (outline + findings text, screenshot data URL).
async fn look_once(
    cdp: &Cdp,
    url: &str,
    width: &str,
    steps: &[Value],
    full_page: bool,
) -> Result<(String, String), String> {
    let (w, h, mobile) = viewport(width);
    let target = cdp
        .send(None, "Target.createTarget", json!({ "url": "about:blank" }))
        .await?;
    let target_id = target
        .get("targetId")
        .and_then(Value::as_str)
        .ok_or("The browser did not open a tab.")?
        .to_string();
    let result = async {
        let att = cdp
            .send(
                None,
                "Target.attachToTarget",
                json!({ "targetId": target_id, "flatten": true }),
            )
            .await?;
        let sid = att
            .get("sessionId")
            .and_then(Value::as_str)
            .ok_or("Could not attach to the tab.")?
            .to_string();
        let mut events = cdp.events.subscribe();
        for m in [
            "Page.enable",
            "Runtime.enable",
            "Network.enable",
            "Log.enable",
        ] {
            cdp.send(Some(&sid), m, json!({})).await?;
        }
        cdp.send(
            Some(&sid),
            "Emulation.setDeviceMetricsOverride",
            json!({ "width": w, "height": h, "deviceScaleFactor": 1, "mobile": mobile }),
        )
        .await?;
        if mobile {
            let _ = cdp
                .send(
                    Some(&sid),
                    "Emulation.setTouchEmulationEnabled",
                    json!({ "enabled": true }),
                )
                .await;
        }
        let nav = cdp
            .send(Some(&sid), "Page.navigate", json!({ "url": url }))
            .await?;
        if let Some(err) = nav.get("errorText").and_then(Value::as_str) {
            return Err(format!(
                "The page did not open: {err}. Is the server running at {url}?"
            ));
        }
        // Settle: the load event, then half a second without network, within 8 s.
        let mut f = Findings::default();
        let (mut inflight, mut last_net, mut loaded) = (0i64, Instant::now(), false);
        let started = Instant::now();
        loop {
            let quiet = loaded && inflight <= 0 && last_net.elapsed() > Duration::from_millis(500);
            if quiet || started.elapsed() > Duration::from_secs(8) {
                break;
            }
            match tokio::time::timeout(Duration::from_millis(100), events.recv()).await {
                Ok(Ok(ev)) => {
                    note_event(&ev, &sid, &mut f, &mut inflight, &mut last_net, &mut loaded)
                }
                Ok(Err(broadcast::error::RecvError::Lagged(_))) => {}
                Ok(Err(_)) => return Err("The browser closed.".into()),
                Err(_) => {}
            }
        }
        let mut did = Vec::new();
        for st in steps.iter().take(20) {
            match step(cdp, &sid, st).await {
                Ok(s) => did.push(s),
                Err(e) => {
                    did.push(format!("STOPPED: {e}"));
                    break;
                }
            }
            // Let the page react.
            let until = Instant::now() + Duration::from_millis(400);
            while Instant::now() < until {
                if let Ok(Ok(ev)) =
                    tokio::time::timeout(Duration::from_millis(50), events.recv()).await
                {
                    note_event(&ev, &sid, &mut f, &mut inflight, &mut last_net, &mut loaded);
                }
            }
        }
        while let Ok(ev) = events.try_recv() {
            note_event(&ev, &sid, &mut f, &mut inflight, &mut last_net, &mut loaded);
        }
        let outline = cdp
            .send(
                Some(&sid),
                "Runtime.evaluate",
                json!({ "expression": OUTLINE_JS, "returnByValue": true }),
            )
            .await?
            .pointer("/result/value")
            .cloned()
            .unwrap_or(Value::Null);
        let shot = cdp
            .send(
                Some(&sid),
                "Page.captureScreenshot",
                json!({ "format": "jpeg", "quality": 70, "captureBeyondViewport": full_page }),
            )
            .await?;
        let data = shot
            .get("data")
            .and_then(Value::as_str)
            .ok_or("The browser gave no screenshot.")?;
        Ok((
            report(width, w, h, &outline, &f, &did),
            format!("data:image/jpeg;base64,{data}"),
        ))
    }
    .await;
    let _ = cdp
        .send(None, "Target.closeTarget", json!({ "targetId": target_id }))
        .await;
    result
}

fn list(label: &str, v: &Value) -> String {
    let items: Vec<&str> = v
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    if items.is_empty() {
        String::new()
    } else {
        format!("{label}: {}\n", items.join(" · "))
    }
}

pub fn report(
    width: &str,
    w: u32,
    h: u32,
    outline: &Value,
    f: &Findings,
    did: &[String],
) -> String {
    let mut out = format!(
        "## {width} ({w}×{h}) — \"{}\"\n",
        outline.get("title").and_then(Value::as_str).unwrap_or("")
    );
    if !did.is_empty() {
        out.push_str(&format!("Steps: {}\n", did.join("; ")));
    }
    let problems = f.exceptions.len() + f.console.len() + f.failed.len();
    if problems == 0 && outline.get("overflow").is_none_or(Value::is_null) {
        out.push_str("Problems: none (no console errors, exceptions or failed requests).\n");
    } else {
        out.push_str("Problems:\n");
        for e in &f.exceptions {
            out.push_str(&format!("- uncaught: {e}\n"));
        }
        for c in f.console.iter().take(20) {
            out.push_str(&format!("- console {c}\n"));
        }
        for r in f.failed.iter().take(20) {
            out.push_str(&format!("- request {r}\n"));
        }
        if let Some(o) = outline.get("overflow").and_then(Value::as_str) {
            out.push_str(&format!("- layout: {o}\n"));
        }
    }
    let missing = list("Broken images", &outline["images_missing"]);
    out.push_str(&missing);
    out.push_str(&list("Headings", &outline["headings"]));
    out.push_str(&list("Buttons", &outline["buttons"]));
    out.push_str(&list("Links", &outline["links"]));
    out.push_str(&list("Fields", &outline["fields"]));
    let text = outline
        .get("text")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    out.push_str(&format!(
        "Visible text:\n{}\n",
        if text.is_empty() {
            "(none: the page shows no text)"
        } else {
            text
        }
    ));
    out
}

pub async fn run(args: &Value, workspace: &Path) -> ToolOutcome {
    let url = match args
        .get("url")
        .and_then(Value::as_str)
        .ok_or("Give the `url` to look at.".to_string())
        .and_then(|u| resolve_url(u, workspace))
    {
        Ok(u) => u,
        Err(e) => return ToolOutcome::err(e),
    };
    let widths: Vec<String> = args
        .get("widths")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .filter(|v: &Vec<String>| !v.is_empty())
        .unwrap_or_else(|| vec!["desktop".into()]);
    let steps: Vec<Value> = args
        .get("steps")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let full_page = args
        .get("full_page")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let slot = browser_slot().await;
    let mut guard = slot.lock().await;
    let mut text = format!("Looked at {url}\n");
    let mut images = Vec::new();
    for width in widths.iter().take(3) {
        // (Re)start the browser when it is not running.
        if guard
            .as_mut()
            .is_none_or(|b| b.child.try_wait().ok().flatten().is_some())
        {
            match launch().await {
                Ok(b) => *guard = Some(b),
                Err(e) => return ToolOutcome::err(e),
            }
        }
        let cdp = &guard.as_ref().expect("browser just started").cdp;
        match look_once(cdp, &url, width, &steps, full_page).await {
            Ok((t, img)) => {
                text.push_str(&t);
                images.push(img);
            }
            Err(e) => {
                if e.contains("browser closed") {
                    *guard = None;
                }
                return ToolOutcome::err(e);
            }
        }
    }
    text.push_str(
        "\nThe screenshots follow. Fix every problem listed before saying the work is done.",
    );
    let mut out = ToolOutcome::ok(text);
    out.images = images;
    out
}

#[cfg(test)]
mod tests;
