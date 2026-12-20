//! Remote control: carry on a session from the phone (or another computer) over Tailscale.
//!
//! When it is on, the app serves itself on this computer's Tailscale address only (100.64.0.0/10, never the LAN or
//! the internet) at port 4737. The phone opens `http://<tailscale address>:4737`, enters the 6-digit code the
//! desktop shows (valid 10 minutes, one use) and gets a device token; the desktop lists paired devices and can
//! remove them. The phone then works the same sessions through a fixed list of engine actions (sessions, messages,
//! prompts, answers, models, agents) and a live event stream. Work still runs on this computer.
//!
//! - Sessions: shared unless the person turned remote off for that session (`metadata.remoteControl == false`), or,
//!   with "Share new sessions" off, only those turned on (`== true`). Sessions started from the phone are shared.
//! - Tokens: 256 random bits, kept only as SHA-256 in `~/.random/remote.json` (owner-only), compared in constant
//!   time. Wrong codes are limited (5 per minute), and every request needs the token.

use crate::native_engine::{self as ne, SharedNativeEngine};
use axum::extract::{Path as AxPath, Query, State as AxState};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::Stream;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Listener, Manager, State};
use tokio::sync::{broadcast, oneshot};

pub const PORT: u16 = 4737;
const CODE_TTL_MS: u64 = 10 * 60 * 1000;
const MAX_WRONG_CODES_PER_MINUTE: usize = 5;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub id: String,
    pub name: String,
    pub token_hash: String,
    pub paired_at: u64,
    #[serde(default)]
    pub last_seen: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSettings {
    #[serde(default)]
    pub enabled: bool,
    /// New sessions are shared unless turned off one by one.
    #[serde(default = "yes")]
    pub share_new: bool,
    #[serde(default)]
    pub devices: Vec<Device>,
}

fn yes() -> bool {
    true
}

impl Default for RemoteSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            share_new: true,
            devices: Vec::new(),
        }
    }
}

/// What the desktop's Remote control screen shows (never a token).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteStatus {
    pub enabled: bool,
    pub running: bool,
    pub share_new: bool,
    /// `http://100.x.y.z:4737` while running.
    pub address: Option<String>,
    /// Why it is not running (no Tailscale, port taken), in plain words.
    pub problem: Option<String>,
    pub code: Option<String>,
    pub code_expires_at: Option<u64>,
    pub devices: Vec<DeviceInfo>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub id: String,
    pub name: String,
    pub paired_at: u64,
    pub last_seen: u64,
}

struct Pairing {
    code: String,
    expires_at: u64,
}

struct Running {
    address: String,
    stop: oneshot::Sender<()>,
}

pub struct RemoteState {
    file: PathBuf,
    settings: Mutex<RemoteSettings>,
    pairing: Mutex<Option<Pairing>>,
    wrong_codes: Mutex<VecDeque<u64>>,
    running: Mutex<Option<Running>>,
    problem: Mutex<Option<String>>,
    events: broadcast::Sender<String>,
}

pub type SharedRemote = Arc<RemoteState>;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn hash_token(token: &str) -> String {
    let d = Sha256::digest(token.as_bytes());
    d.iter().map(|b| format!("{b:02x}")).collect()
}

/// Same length and same bytes, without stopping at the first difference.
fn same(a: &str, b: &str) -> bool {
    a.len() == b.len()
        && a.bytes()
            .zip(b.bytes())
            .fold(0u8, |acc, (x, y)| acc | (x ^ y))
            == 0
}

fn random_hex(bytes: usize) -> String {
    let mut out = String::new();
    while out.len() < bytes * 2 {
        out.push_str(&uuid::Uuid::new_v4().simple().to_string());
    }
    out.truncate(bytes * 2);
    out
}

fn new_code() -> String {
    let n = u32::from_str_radix(&random_hex(4), 16).unwrap_or(0) % 1_000_000;
    format!("{n:06}")
}

/// Tailscale's address range, 100.64.0.0/10.
pub fn is_tailscale(ip: &IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            o[0] == 100 && (64..128).contains(&o[1])
        }
        IpAddr::V6(_) => false,
    }
}

fn tailscale_address() -> Option<Ipv4Addr> {
    if_addrs::get_if_addrs()
        .ok()?
        .into_iter()
        .find_map(|i| match i.ip() {
            IpAddr::V4(v4) if is_tailscale(&IpAddr::V4(v4)) => Some(v4),
            _ => None,
        })
}

impl RemoteState {
    pub fn load(file: PathBuf) -> Self {
        let settings = std::fs::read_to_string(&file)
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default();
        let (events, _) = broadcast::channel(512);
        Self {
            file,
            settings: Mutex::new(settings),
            pairing: Mutex::new(None),
            wrong_codes: Mutex::new(VecDeque::new()),
            running: Mutex::new(None),
            problem: Mutex::new(None),
            events,
        }
    }

    fn save(&self, s: &RemoteSettings) -> Result<(), String> {
        if let Some(dir) = self.file.parent() {
            std::fs::create_dir_all(dir)
                .map_err(|e| format!("Could not save remote control settings: {e}"))?;
        }
        let text = serde_json::to_string_pretty(s).map_err(|e| e.to_string())?;
        std::fs::write(&self.file, text)
            .map_err(|e| format!("Could not save remote control settings: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&self.file, std::fs::Permissions::from_mode(0o600));
        }
        Ok(())
    }

    fn update(&self, f: impl FnOnce(&mut RemoteSettings)) -> Result<RemoteSettings, String> {
        let mut s = self.settings.lock().unwrap_or_else(|p| p.into_inner());
        f(&mut s);
        self.save(&s)?;
        Ok(s.clone())
    }

    pub fn status(&self) -> RemoteStatus {
        let s = self
            .settings
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        let running = self.running.lock().unwrap_or_else(|p| p.into_inner());
        let pairing = self.pairing.lock().unwrap_or_else(|p| p.into_inner());
        let live_code = pairing.as_ref().filter(|p| p.expires_at > now_ms());
        RemoteStatus {
            enabled: s.enabled,
            running: running.is_some(),
            share_new: s.share_new,
            address: running.as_ref().map(|r| r.address.clone()),
            problem: self
                .problem
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .clone(),
            code: live_code.map(|p| p.code.clone()),
            code_expires_at: live_code.map(|p| p.expires_at),
            devices: s
                .devices
                .iter()
                .map(|d| DeviceInfo {
                    id: d.id.clone(),
                    name: d.name.clone(),
                    paired_at: d.paired_at,
                    last_seen: d.last_seen,
                })
                .collect(),
        }
    }

    /// A new one-use pairing code for the next 10 minutes (replaces the previous one).
    pub fn new_pairing_code(&self) -> String {
        let code = new_code();
        *self.pairing.lock().unwrap_or_else(|p| p.into_inner()) = Some(Pairing {
            code: code.clone(),
            expires_at: now_ms() + CODE_TTL_MS,
        });
        code
    }

    /// Trade a pairing code for a device token. Too many wrong codes in a minute are refused outright.
    pub fn pair(&self, code: &str, name: &str) -> Result<(String, String), String> {
        let now = now_ms();
        {
            let mut wrong = self.wrong_codes.lock().unwrap_or_else(|p| p.into_inner());
            while wrong.front().is_some_and(|t| now - *t > 60_000) {
                wrong.pop_front();
            }
            if wrong.len() >= MAX_WRONG_CODES_PER_MINUTE {
                return Err("Too many wrong codes. Wait a minute, then try again.".into());
            }
        }
        let mut pairing = self.pairing.lock().unwrap_or_else(|p| p.into_inner());
        let ok = pairing
            .as_ref()
            .is_some_and(|p| p.expires_at > now && same(&p.code, code.trim()));
        if !ok {
            self.wrong_codes
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .push_back(now);
            return Err(
                "That code is wrong or has expired. Show a new one on the computer.".into(),
            );
        }
        *pairing = None;
        drop(pairing);
        let token = random_hex(32);
        let id = format!("dev_{}", random_hex(6));
        let name = name.trim().chars().take(60).collect::<String>();
        let name = if name.is_empty() {
            "Phone".to_string()
        } else {
            name
        };
        let device = Device {
            id: id.clone(),
            name,
            token_hash: hash_token(&token),
            paired_at: now,
            last_seen: now,
        };
        self.update(|s| s.devices.push(device))?;
        Ok((id, token))
    }

    /// The device a bearer token belongs to (and note that it was seen).
    pub fn device_for(&self, token: &str) -> Option<String> {
        let h = hash_token(token);
        let mut s = self.settings.lock().unwrap_or_else(|p| p.into_inner());
        let d = s.devices.iter_mut().find(|d| same(&d.token_hash, &h))?;
        let now = now_ms();
        let stale = now.saturating_sub(d.last_seen) > 60_000;
        d.last_seen = now;
        let id = d.id.clone();
        if stale {
            let copy = s.clone();
            drop(s);
            let _ = self.save(&copy);
        }
        Some(id)
    }

    pub fn share_new(&self) -> bool {
        self.settings
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .share_new
    }
}

/// Whether a session can be seen from the phone.
pub fn shared(metadata: &Value, share_new: bool) -> bool {
    match metadata.get("remoteControl").and_then(Value::as_bool) {
        Some(on) => on,
        None => share_new,
    }
}

// ---------------------------------------------------------------- server

#[derive(Clone)]
struct Ctx {
    app: AppHandle,
    remote: SharedRemote,
}

fn bearer(headers: &HeaderMap) -> Option<String> {
    let v = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    v.strip_prefix("Bearer ").map(|t| t.trim().to_string())
}

fn refused(status: StatusCode, msg: &str) -> Response {
    (status, Json(json!({ "error": msg }))).into_response()
}

async fn serve_asset(AxState(ctx): AxState<Ctx>, uri: axum::http::Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    let path = if path.is_empty() || !path.contains('.') {
        "index.html"
    } else {
        path
    };
    let Some(asset) = ctx.app.asset_resolver().get(path.to_string()) else {
        return refused(StatusCode::NOT_FOUND, "Not found.");
    };
    let mut bytes = asset.bytes;
    if path == "index.html" {
        // Tell the app it runs as a remote: it then talks to this server instead of the desktop shell.
        let text = String::from_utf8_lossy(&bytes).replacen(
            "<head>",
            "<head><meta name=\"random-remote\" content=\"1\">",
            1,
        );
        bytes = text.into_bytes();
    }
    let mut res = bytes.into_response();
    if let Ok(v) = HeaderValue::from_str(&asset.mime_type) {
        res.headers_mut().insert(header::CONTENT_TYPE, v);
    }
    res.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    res
}

#[derive(Deserialize)]
struct PairBody {
    code: String,
    #[serde(default)]
    name: String,
}

async fn pair(AxState(ctx): AxState<Ctx>, Json(body): Json<PairBody>) -> Response {
    match ctx.remote.pair(&body.code, &body.name) {
        Ok((id, token)) => Json(json!({ "deviceId": id, "token": token })).into_response(),
        Err(e) => refused(StatusCode::UNAUTHORIZED, &e),
    }
}

async fn invoke(
    AxState(ctx): AxState<Ctx>,
    AxPath(cmd): AxPath<String>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> Response {
    let Some(token) = bearer(&headers) else {
        return refused(StatusCode::UNAUTHORIZED, "Pair this device first.");
    };
    if ctx.remote.device_for(&token).is_none() {
        return refused(
            StatusCode::UNAUTHORIZED,
            "This device was removed. Pair it again.",
        );
    }
    let args = body.map(|Json(v)| v).unwrap_or_else(|| json!({}));
    match dispatch(&ctx.app, &ctx.remote, &cmd, args).await {
        Ok(v) => Json(v).into_response(),
        Err(e) if e == FORBIDDEN => refused(
            StatusCode::FORBIDDEN,
            "That is not available from a remote device.",
        ),
        Err(e) if e == NOT_SHARED => refused(
            StatusCode::FORBIDDEN,
            "This session is not shared with remote devices.",
        ),
        Err(e) => refused(StatusCode::BAD_REQUEST, &e),
    }
}

#[derive(Deserialize)]
struct EventQuery {
    token: Option<String>,
}

async fn events(
    AxState(ctx): AxState<Ctx>,
    headers: HeaderMap,
    Query(q): Query<EventQuery>,
) -> Result<Sse<impl Stream<Item = Result<Event, std::convert::Infallible>>>, Response> {
    let token = bearer(&headers).or(q.token).unwrap_or_default();
    if ctx.remote.device_for(&token).is_none() {
        return Err(refused(StatusCode::UNAUTHORIZED, "Pair this device first."));
    }
    let rx = ctx.remote.events.subscribe();
    let remote = ctx.remote.clone();
    let app = ctx.app.clone();
    let stream =
        futures_util::stream::unfold((rx, remote, app), |(mut rx, remote, app)| async move {
            loop {
                match rx.recv().await {
                    Ok(payload) => {
                        if !event_is_shared(&app, &remote, &payload) {
                            continue;
                        }
                        return Some((Ok(Event::default().data(payload)), (rx, remote, app)));
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => return None,
                }
            }
        });
    Ok(Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(15))))
}

fn event_is_shared(app: &AppHandle, remote: &SharedRemote, payload: &str) -> bool {
    let sid = serde_json::from_str::<Value>(payload)
        .ok()
        .and_then(|v| {
            v.get("sessionId")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_default();
    if sid.is_empty() {
        return true;
    }
    let state = app.state::<SharedNativeEngine>();
    state
        .store
        .get_session(&sid)
        .is_some_and(|s| shared(&s.metadata, remote.share_new()))
}

const FORBIDDEN: &str = "__forbidden";
const NOT_SHARED: &str = "__not_shared";

fn arg<T: serde::de::DeserializeOwned>(args: &Value, key: &str) -> Result<T, String> {
    serde_json::from_value(args.get(key).cloned().unwrap_or(Value::Null))
        .map_err(|e| format!("Missing or wrong `{key}`: {e}"))
}

fn to_value<T: Serialize>(v: T) -> Result<Value, String> {
    serde_json::to_value(v).map_err(|e| e.to_string())
}

/// The engine actions a remote device may use, with the same arguments as the desktop's own commands.
async fn dispatch(
    app: &AppHandle,
    remote: &SharedRemote,
    cmd: &str,
    args: Value,
) -> Result<Value, String> {
    let state: State<'_, SharedNativeEngine> = app.state();
    let share_new = remote.share_new();
    // Session-scoped actions only on shared sessions.
    if let Some(sid) = args.get("sessionId").and_then(Value::as_str) {
        let s = state.store.get_session(sid).ok_or("Session not found.")?;
        if !shared(&s.metadata, share_new) {
            return Err(NOT_SHARED.into());
        }
    }
    let a = &args;
    match cmd {
        "native_engine_status" => to_value(ne::native_engine_status(state)),
        "native_engine_session_list" => {
            let list = ne::native_engine_session_list(
                state,
                arg(a, "archived")?,
                arg(a, "includeSubagents")?,
            );
            to_value(
                list.into_iter()
                    .filter(|s| shared(&s.metadata, share_new))
                    .collect::<Vec<_>>(),
            )
        }
        "native_engine_subagent_list" => to_value(ne::native_engine_subagent_list(
            state,
            arg(a, "parentSessionId")?,
        )),
        "native_engine_session_create" => {
            let s = ne::native_engine_session_create(
                app.clone(),
                state.clone(),
                arg(a, "directory")?,
                arg(a, "agent")?,
                arg(a, "model")?,
                arg(a, "permissions")?,
            )?;
            // Started from the phone: shared with it.
            let mut meta = s.metadata.clone();
            if !meta.is_object() {
                meta = json!({});
            }
            meta["remoteControl"] = json!(true);
            to_value(ne::native_engine_session_update(
                app.clone(),
                state,
                s.id,
                None,
                None,
                Some(meta),
            )?)
        }
        "native_engine_session_get" => {
            to_value(ne::native_engine_session_get(state, arg(a, "sessionId")?)?)
        }
        "native_engine_session_update" => {
            // Title and archive only; the sharing switch stays on the computer.
            let mut meta: Option<Value> = arg(a, "metadata")?;
            if let Some(m) = meta.as_mut().and_then(Value::as_object_mut) {
                m.remove("remoteControl");
            }
            if meta.is_some() {
                let sid: String = arg(a, "sessionId")?;
                let cur = state
                    .store
                    .get_session(&sid)
                    .map(|s| s.metadata)
                    .unwrap_or(Value::Null);
                if let (Some(m), Some(rc)) = (
                    meta.as_mut().and_then(Value::as_object_mut),
                    cur.get("remoteControl"),
                ) {
                    m.insert("remoteControl".into(), rc.clone());
                }
            }
            to_value(ne::native_engine_session_update(
                app.clone(),
                state,
                arg(a, "sessionId")?,
                arg(a, "title")?,
                arg(a, "archived")?,
                meta,
            )?)
        }
        "native_engine_messages" => {
            to_value(ne::native_engine_messages(state, arg(a, "sessionId")?))
        }
        "native_engine_messages_page" => to_value(ne::native_engine_messages_page(
            state,
            arg(a, "sessionId")?,
            arg(a, "limit")?,
            arg(a, "before")?,
        )),
        "native_engine_active" => {
            let ids = state.running_sessions();
            to_value(
                ids.into_iter()
                    .filter(|id| {
                        state
                            .store
                            .get_session(id)
                            .is_some_and(|s| shared(&s.metadata, share_new))
                    })
                    .collect::<Vec<_>>(),
            )
        }
        "native_engine_todos" => to_value(ne::native_engine_todos(state, arg(a, "sessionId")?)),
        "native_engine_prompt" => to_value(ne::native_engine_prompt(
            app.clone(),
            state,
            arg(a, "sessionId")?,
            arg(a, "text")?,
            arg(a, "delivery")?,
            arg(a, "files")?,
        )?),
        "native_engine_inbox" => to_value(ne::native_engine_inbox(state, arg(a, "sessionId")?)),
        "native_engine_inbox_withdraw" => to_value(ne::native_engine_inbox_withdraw(
            app.clone(),
            state,
            arg(a, "sessionId")?,
            arg(a, "id")?,
        )),
        "native_engine_interrupt" => to_value(ne::native_engine_interrupt(
            app.clone(),
            state,
            arg(a, "sessionId")?,
        )),
        "native_engine_switch_agent" => to_value(ne::native_engine_switch_agent(
            app.clone(),
            state,
            arg(a, "sessionId")?,
            arg(a, "agent")?,
        )?),
        "native_engine_switch_model" => to_value(ne::native_engine_switch_model(
            app.clone(),
            state,
            arg(a, "sessionId")?,
            arg(a, "model")?,
        )?),
        "native_engine_compact" => to_value(
            ne::native_engine_compact(app.clone(), state, arg(a, "sessionId")?, arg(a, "focus")?)
                .await?,
        ),
        "native_engine_context_usage" => {
            to_value(ne::native_engine_context_usage(state, arg(a, "sessionId")?).await?)
        }
        "native_engine_permission_list" => {
            let list = ne::native_engine_permission_list(state.clone());
            to_value(
                list.into_iter()
                    .filter(|p| {
                        state
                            .store
                            .get_session(&p.session_id)
                            .is_some_and(|s| shared(&s.metadata, share_new))
                    })
                    .collect::<Vec<_>>(),
            )
        }
        "native_engine_permission_reply" => to_value(ne::native_engine_permission_reply(
            app.clone(),
            state,
            arg(a, "requestId")?,
            arg(a, "decision")?,
            arg(a, "message")?,
        )),
        "native_engine_question_list" => {
            let list = ne::native_engine_question_list(state.clone());
            to_value(
                list.into_iter()
                    .filter(|q| {
                        state
                            .store
                            .get_session(&q.session_id)
                            .is_some_and(|s| shared(&s.metadata, share_new))
                    })
                    .collect::<Vec<_>>(),
            )
        }
        "native_engine_question_reply" => to_value(ne::native_engine_question_reply(
            state,
            arg(a, "id")?,
            arg(a, "answer")?,
        )),
        "native_engine_question_cancel" => to_value(ne::native_engine_question_cancel(
            state,
            arg(a, "id")?,
            arg(a, "message")?,
        )),
        "native_engine_agents" => to_value(ne::native_engine_agents(state, arg(a, "directory")?)),
        "native_engine_skills" => to_value(ne::native_engine_skills(state, arg(a, "directory")?)),
        "native_engine_commands" => {
            to_value(ne::native_engine_commands(state, arg(a, "directory")?))
        }
        "native_engine_providers" => to_value(ne::native_engine_providers()),
        "native_engine_models" => to_value(ne::native_engine_models()),
        "native_engine_model_default" => to_value(ne::native_engine_model_default()),
        "native_engine_projects" => to_value(ne::native_engine_projects(state)),
        "native_engine_file_search" => to_value(
            ne::native_engine_file_search(arg(a, "directory")?, arg(a, "query")?, arg(a, "limit")?)
                .await?,
        ),
        "native_engine_mcp_status" => to_value(ne::native_engine_mcp_status(state)),
        _ => Err(FORBIDDEN.into()),
    }
}

fn router(ctx: Ctx) -> Router {
    Router::new()
        .route("/api/pair", post(pair))
        .route("/api/invoke/{cmd}", post(invoke))
        .route("/api/events", get(events))
        .fallback(get(serve_asset))
        .with_state(ctx)
}

/// Start serving on the Tailscale address (no-op when already running).
pub async fn start(app: AppHandle, remote: SharedRemote) -> Result<String, String> {
    if let Some(r) = remote
        .running
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .as_ref()
    {
        return Ok(r.address.clone());
    }
    let ip = tailscale_address().ok_or(
        "Tailscale is not on for this computer. Turn it on, then try again (remote control only listens there).",
    )?;
    let addr = SocketAddr::new(IpAddr::V4(ip), PORT);
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .map_err(|e| format!("Port {PORT} on {ip} is busy: {e}"))?;
    let (stop, stopped) = oneshot::channel::<()>();
    let ctx = Ctx {
        app,
        remote: remote.clone(),
    };
    let address = format!("http://{ip}:{PORT}");
    *remote.running.lock().unwrap_or_else(|p| p.into_inner()) = Some(Running {
        address: address.clone(),
        stop,
    });
    *remote.problem.lock().unwrap_or_else(|p| p.into_inner()) = None;
    let r2 = remote.clone();
    tauri::async_runtime::spawn(async move {
        let served = axum::serve(listener, router(ctx))
            .with_graceful_shutdown(async {
                let _ = stopped.await;
            })
            .await;
        if let Err(e) = served {
            *r2.problem.lock().unwrap_or_else(|p| p.into_inner()) =
                Some(format!("Remote control stopped: {e}"));
        }
        *r2.running.lock().unwrap_or_else(|p| p.into_inner()) = None;
    });
    Ok(address)
}

pub fn stop(remote: &SharedRemote) {
    if let Some(r) = remote
        .running
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .take()
    {
        let _ = r.stop.send(());
    }
}

/// At launch: load settings, forward engine events to remote devices, start serving if it was on.
pub fn init(app: &AppHandle) -> SharedRemote {
    let home = crate::engine::home_dir().unwrap_or_else(std::env::temp_dir);
    let remote: SharedRemote =
        Arc::new(RemoteState::load(home.join(".random").join("remote.json")));
    let tx = remote.events.clone();
    app.listen_any("native-engine-event", move |e| {
        let _ = tx.send(e.payload().to_string());
    });
    // On while Tailscale is off (or after a power cut): keep trying every 20 s, so it starts by itself once the
    // Tailscale address is there.
    let (app2, r2) = (app.clone(), remote.clone());
    tauri::async_runtime::spawn(async move {
        loop {
            let enabled = r2
                .settings
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .enabled;
            let running = r2
                .running
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .is_some();
            if enabled && !running {
                match start(app2.clone(), r2.clone()).await {
                    Ok(_) => *r2.problem.lock().unwrap_or_else(|p| p.into_inner()) = None,
                    Err(e) => *r2.problem.lock().unwrap_or_else(|p| p.into_inner()) = Some(e),
                }
            }
            tokio::time::sleep(Duration::from_secs(20)).await;
        }
    });
    remote
}

// ---------------------------------------------------------------- desktop commands

#[tauri::command]
pub fn remote_status(remote: State<'_, SharedRemote>) -> RemoteStatus {
    remote.status()
}

/// Turn remote control on (starts serving, shows a pairing code) or off (stops; paired devices stay).
#[tauri::command]
pub async fn remote_set_enabled(
    app: AppHandle,
    remote: State<'_, SharedRemote>,
    enabled: bool,
) -> Result<RemoteStatus, String> {
    let r = remote.inner().clone();
    r.update(|s| s.enabled = enabled)?;
    if enabled {
        match start(app, r.clone()).await {
            Ok(_) => {
                r.new_pairing_code();
            }
            Err(e) => {
                *r.problem.lock().unwrap_or_else(|p| p.into_inner()) = Some(e);
            }
        }
    } else {
        stop(&r);
        *r.pairing.lock().unwrap_or_else(|p| p.into_inner()) = None;
        *r.problem.lock().unwrap_or_else(|p| p.into_inner()) = None;
    }
    Ok(r.status())
}

#[tauri::command]
pub fn remote_new_code(remote: State<'_, SharedRemote>) -> RemoteStatus {
    remote.new_pairing_code();
    remote.status()
}

#[tauri::command]
pub fn remote_set_share_new(
    remote: State<'_, SharedRemote>,
    share_new: bool,
) -> Result<RemoteStatus, String> {
    remote.update(|s| s.share_new = share_new)?;
    Ok(remote.status())
}

#[tauri::command]
pub fn remote_remove_device(
    remote: State<'_, SharedRemote>,
    id: String,
) -> Result<RemoteStatus, String> {
    remote.update(|s| s.devices.retain(|d| d.id != id))?;
    Ok(remote.status())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state(tag: &str) -> RemoteState {
        let f =
            std::env::temp_dir().join(format!("random-remote-{tag}-{}.json", std::process::id()));
        let _ = std::fs::remove_file(&f);
        RemoteState::load(f)
    }

    #[test]
    fn only_tailscale_addresses_count() {
        assert!(is_tailscale(&"100.100.1.2".parse().unwrap()));
        assert!(is_tailscale(&"100.64.0.1".parse().unwrap()));
        assert!(!is_tailscale(&"100.128.0.1".parse().unwrap()));
        assert!(!is_tailscale(&"192.168.1.5".parse().unwrap()));
        assert!(!is_tailscale(&"127.0.0.1".parse().unwrap()));
    }

    #[test]
    fn pairs_once_with_the_code_and_keeps_only_a_hash() {
        let r = state("pair");
        assert!(r.pair("123456", "Phone").is_err(), "no code shown yet");
        let code = r.new_pairing_code();
        assert_eq!(code.len(), 6);
        let (id, token) = r.pair(&code, "  My phone ").unwrap();
        assert_eq!(token.len(), 64);
        assert_eq!(r.device_for(&token).as_deref(), Some(id.as_str()));
        assert!(r.device_for("nope").is_none());
        // One use.
        assert!(r.pair(&code, "Again").is_err());
        let saved = std::fs::read_to_string(&r.file).unwrap();
        assert!(!saved.contains(&token), "the token itself is never stored");
        assert!(saved.contains(&hash_token(&token)));
        assert_eq!(r.status().devices[0].name, "My phone");
        // Reloaded from disk, the device still works; removed, it does not.
        let again = RemoteState::load(r.file.clone());
        assert!(again.device_for(&token).is_some());
        again.update(|s| s.devices.retain(|d| d.id != id)).unwrap();
        assert!(again.device_for(&token).is_none());
        let _ = std::fs::remove_file(&r.file);
    }

    #[test]
    fn wrong_codes_are_limited_and_expired_codes_refused() {
        let r = state("limit");
        let code = r.new_pairing_code();
        let wrong = if code == "000000" { "111111" } else { "000000" };
        for _ in 0..MAX_WRONG_CODES_PER_MINUTE {
            assert!(r.pair(wrong, "x").is_err());
        }
        let err = r.pair(&code, "x").unwrap_err();
        assert!(err.contains("Too many"), "{err}");
        let r = state("expired");
        r.new_pairing_code();
        let code = {
            let mut p = r.pairing.lock().unwrap();
            let p = p.as_mut().unwrap();
            p.expires_at = 1;
            p.code.clone()
        };
        assert!(r.pair(&code, "x").is_err());
        let _ = std::fs::remove_file(&r.file);
    }

    #[test]
    fn sharing_follows_the_session_switch_then_the_default() {
        assert!(shared(&json!({}), true));
        assert!(!shared(&json!({}), false));
        assert!(!shared(&json!({ "remoteControl": false }), true));
        assert!(shared(&json!({ "remoteControl": true }), false));
    }

    #[test]
    fn same_compares_whole_strings() {
        assert!(same("abc", "abc"));
        assert!(!same("abc", "abd"));
        assert!(!same("abc", "abcd"));
    }
}
