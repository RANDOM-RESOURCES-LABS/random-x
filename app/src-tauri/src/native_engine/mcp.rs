//! MCP client for the native engine: connectors from the config become tools the agent can call.
//!
//! Transports: **stdio** (`type: "local"`, `command: [...]`, newline-delimited JSON-RPC) and **Streamable HTTP**
//! (`type: "remote"`, `url`, optional `headers`; JSON or SSE replies, `Mcp-Session-Id` kept). Both run the MCP
//! handshake (`initialize` → `notifications/initialized`), list tools (`tools/list`, following `nextCursor`)
//! and call them (`tools/call`). Config: V2 `mcp.servers.<name>` or V1 `mcp.<name>` (`enabled`/`disabled`,
//! `environment`, `timeout.startup`). `{env:NAME}` / `{file:path}` in headers and environment are resolved,
//! never logged. Remote servers that answer 401 are reported as needing sign-in.
//!
//! Tools are exposed as `mcp__<server>__<tool>`; every call asks permission unless a rule allows it.

use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::oneshot;

pub const PROTOCOL_VERSION: &str = "2025-06-18";
const DEFAULT_STARTUP_MS: u64 = 60_000;
const CALL_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Transport {
    Stdio {
        command: Vec<String>,
        env: Vec<(String, String)>,
    },
    Http {
        url: String,
        headers: Vec<(String, String)>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpServerConfig {
    pub id: String,
    pub transport: Transport,
    pub enabled: bool,
    pub startup_ms: u64,
    /// `oauth.clientId` from the config: a client registered with the service, for sign-in servers that do not
    /// register apps themselves.
    pub oauth_client_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpToolInfo {
    pub server: String,
    pub name: String,
    pub description: String,
    pub input_schema: Value,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpServerStatus {
    pub name: String,
    /// "local" | "remote"
    pub kind: String,
    /// "disabled" | "connecting" | "connected" | "failed" | "needs_auth"
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub tool_count: usize,
    /// A remote connector with a saved sign-in (its token is in the system keychain).
    pub signed_in: bool,
}

fn resolve_ref(raw: &str, home: &Path) -> String {
    let t = raw.trim();
    let mut out = String::new();
    let mut rest = t;
    // Replace every `{env:X}` / `{file:path}` inside the string.
    while let Some(start) = rest.find('{') {
        out.push_str(&rest[..start]);
        let after = &rest[start..];
        let Some(end) = after.find('}') else {
            out.push_str(after);
            rest = "";
            break;
        };
        let token = &after[1..end];
        if let Some(var) = token.strip_prefix("env:") {
            out.push_str(&std::env::var(var.trim()).unwrap_or_default());
        } else if let Some(p) = token.strip_prefix("file:") {
            let path = p
                .strip_prefix("~/")
                .map(|r| home.join(r))
                .unwrap_or_else(|| p.into());
            out.push_str(std::fs::read_to_string(path).unwrap_or_default().trim());
        } else {
            out.push_str(&after[..=end]);
        }
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    out
}

/// Read MCP server definitions from the shared config (V2 `mcp.servers` or V1 `mcp`).
pub fn parse_config(config: &Value, home: &Path) -> Vec<McpServerConfig> {
    let Some(mcp) = config.get("mcp").and_then(|m| m.as_object()) else {
        return Vec::new();
    };
    let servers = mcp
        .get("servers")
        .and_then(|s| s.as_object())
        .unwrap_or(mcp);
    let mut out = Vec::new();
    for (id, entry) in servers {
        let Some(obj) = entry.as_object() else {
            continue;
        };
        let enabled = match (
            obj.get("disabled").and_then(|v| v.as_bool()),
            obj.get("enabled").and_then(|v| v.as_bool()),
        ) {
            (Some(d), _) => !d,
            (None, Some(e)) => e,
            _ => true,
        };
        let startup_ms = obj
            .get("timeout")
            .and_then(|t| {
                t.get("startup")
                    .and_then(|v| v.as_u64())
                    .or_else(|| t.as_u64())
            })
            .unwrap_or(DEFAULT_STARTUP_MS);
        let kind = obj
            .get("type")
            .and_then(|v| v.as_str())
            .unwrap_or(if obj.contains_key("url") {
                "remote"
            } else {
                "local"
            });
        let transport = if kind == "remote" {
            let Some(url) = obj.get("url").and_then(|v| v.as_str()) else {
                continue;
            };
            let headers = obj
                .get("headers")
                .and_then(|h| h.as_object())
                .map(|h| {
                    h.iter()
                        .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), resolve_ref(s, home))))
                        .collect()
                })
                .unwrap_or_default();
            Transport::Http {
                url: url.into(),
                headers,
            }
        } else {
            let command: Vec<String> = match obj.get("command") {
                Some(Value::Array(a)) => a
                    .iter()
                    .filter_map(|v| v.as_str().map(String::from))
                    .collect(),
                Some(Value::String(s)) => {
                    let mut c = vec![s.clone()];
                    if let Some(args) = obj.get("args").and_then(|a| a.as_array()) {
                        c.extend(args.iter().filter_map(|v| v.as_str().map(String::from)));
                    }
                    c
                }
                _ => Vec::new(),
            };
            if command.is_empty() {
                continue;
            }
            let env = obj
                .get("environment")
                .or_else(|| obj.get("env"))
                .and_then(|e| e.as_object())
                .map(|e| {
                    e.iter()
                        .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), resolve_ref(s, home))))
                        .collect()
                })
                .unwrap_or_default();
            Transport::Stdio { command, env }
        };
        let oauth_client_id = obj
            .get("oauth")
            .and_then(|o| o.get("clientId").or_else(|| o.get("client_id")))
            .and_then(|v| v.as_str())
            .map(|v| resolve_ref(v, home))
            .filter(|v| !v.is_empty());
        out.push(McpServerConfig {
            id: id.clone(),
            transport,
            enabled,
            startup_ms,
            oauth_client_id,
        });
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}

/// `mcp__<server>__<tool>` limited to the characters and length tool names allow.
pub fn exposed_name(server: &str, tool: &str) -> String {
    let clean = |s: &str| -> String {
        s.chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                    c
                } else {
                    '_'
                }
            })
            .collect()
    };
    let name = format!("mcp__{}__{}", clean(server), clean(tool));
    name.chars().take(64).collect()
}

type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>;

#[allow(clippy::large_enum_variant)]
enum Conn {
    Stdio {
        stdin: tokio::sync::Mutex<tokio::process::ChildStdin>,
        pending: Pending,
        child: tokio::sync::Mutex<tokio::process::Child>,
    },
    Http {
        url: String,
        headers: Vec<(String, String)>,
        session: Mutex<Option<String>>,
        client: reqwest::Client,
        /// The signed-in access token (from the keychain), sent as `Authorization: Bearer` on every request.
        bearer: Mutex<Option<String>>,
        /// The last `WWW-Authenticate` challenge, for the sign-in to find the authorization server.
        challenge: Mutex<Option<String>>,
    },
}

struct Server {
    cfg: McpServerConfig,
    conn: Option<Arc<Conn>>,
    status: String,
    error: Option<String>,
    tools: Vec<McpToolInfo>,
    /// The 401 challenge from the last connect attempt (sign-in starts from it).
    challenge: Option<String>,
}

/// Told whenever a connector's state changes on its own (a local connector stopped), so the window can update.
pub type McpChanged = Arc<dyn Fn() + Send + Sync>;

pub struct McpHost {
    servers: Mutex<HashMap<String, Server>>,
    next_id: AtomicU64,
    on_change: Mutex<Option<McpChanged>>,
}

/// Lines of a local connector's error output kept to explain why it stopped.
const STDERR_TAIL: usize = 12;

impl Default for McpHost {
    fn default() -> Self {
        Self::new()
    }
}

fn parse_sse_or_json(body: &str) -> Vec<Value> {
    let t = body.trim();
    if t.starts_with('{') || t.starts_with('[') {
        return match serde_json::from_str::<Value>(t) {
            Ok(Value::Array(a)) => a,
            Ok(v) => vec![v],
            Err(_) => Vec::new(),
        };
    }
    let mut out = Vec::new();
    let mut data = String::new();
    for line in body.lines() {
        if let Some(d) = line.strip_prefix("data:") {
            data.push_str(d.trim_start());
        } else if line.trim().is_empty() && !data.is_empty() {
            if let Ok(v) = serde_json::from_str::<Value>(&data) {
                out.push(v);
            }
            data.clear();
        }
    }
    if !data.is_empty()
        && let Ok(v) = serde_json::from_str::<Value>(&data)
    {
        out.push(v);
    }
    out
}

impl Conn {
    async fn request(
        &self,
        id: u64,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        let msg = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        match self {
            Conn::Stdio { stdin, pending, .. } => {
                let (tx, rx) = oneshot::channel();
                pending.lock().unwrap().insert(id, tx);
                {
                    let mut w = stdin.lock().await;
                    let line = format!("{msg}\n");
                    w.write_all(line.as_bytes())
                        .await
                        .map_err(|e| format!("Connector stopped: {e}"))?;
                    w.flush().await.map_err(|e| e.to_string())?;
                }
                match tokio::time::timeout(timeout, rx).await {
                    Ok(Ok(r)) => r,
                    Ok(Err(_)) => Err("Connector closed the connection.".into()),
                    Err(_) => {
                        pending.lock().unwrap().remove(&id);
                        Err(format!("Connector did not answer `{method}` in time."))
                    }
                }
            }
            Conn::Http {
                url,
                headers,
                session,
                client,
                bearer,
                challenge,
            } => {
                let mut req = client
                    .post(url)
                    .timeout(timeout)
                    .header("Accept", "application/json, text/event-stream")
                    .header("MCP-Protocol-Version", PROTOCOL_VERSION)
                    .json(&msg);
                for (k, v) in headers {
                    req = req.header(k, v);
                }
                if let Some(t) = bearer.lock().unwrap().clone() {
                    req = req.bearer_auth(t);
                }
                if let Some(sid) = session.lock().unwrap().clone() {
                    req = req.header("Mcp-Session-Id", sid);
                }
                let resp = req
                    .send()
                    .await
                    .map_err(|e| format!("Connector unreachable: {e}"))?;
                if resp.status().as_u16() == 401 || resp.status().as_u16() == 403 {
                    *challenge.lock().unwrap() = resp
                        .headers()
                        .get("www-authenticate")
                        .and_then(|v| v.to_str().ok())
                        .map(String::from);
                    return Err("NEEDS_AUTH".into());
                }
                if !resp.status().is_success() {
                    return Err(format!("Connector answered {}", resp.status()));
                }
                if let Some(sid) = resp
                    .headers()
                    .get("mcp-session-id")
                    .and_then(|v| v.to_str().ok())
                {
                    *session.lock().unwrap() = Some(sid.to_string());
                }
                let body = resp.text().await.map_err(|e| e.to_string())?;
                let replies = parse_sse_or_json(&body);
                let reply = replies
                    .into_iter()
                    .find(|r| r.get("id").and_then(|v| v.as_u64()) == Some(id))
                    .ok_or("Connector sent no reply.")?;
                rpc_result(reply)
            }
        }
    }

    async fn notify(&self, method: &str) {
        let msg = json!({ "jsonrpc": "2.0", "method": method });
        match self {
            Conn::Stdio { stdin, .. } => {
                let mut w = stdin.lock().await;
                let _ = w.write_all(format!("{msg}\n").as_bytes()).await;
                let _ = w.flush().await;
            }
            Conn::Http {
                url,
                headers,
                session,
                client,
                bearer,
                ..
            } => {
                let mut req = client
                    .post(url)
                    .header("Accept", "application/json, text/event-stream")
                    .header("MCP-Protocol-Version", PROTOCOL_VERSION)
                    .json(&msg);
                if let Some(t) = bearer.lock().unwrap().clone() {
                    req = req.bearer_auth(t);
                }
                for (k, v) in headers {
                    req = req.header(k, v);
                }
                if let Some(sid) = session.lock().unwrap().clone() {
                    req = req.header("Mcp-Session-Id", sid);
                }
                let _ = req.send().await;
            }
        }
    }

    fn challenge(&self) -> Option<String> {
        match self {
            Conn::Http { challenge, .. } => challenge.lock().unwrap().clone(),
            Conn::Stdio { .. } => None,
        }
    }

    fn set_bearer(&self, token: Option<String>) {
        if let Conn::Http { bearer, .. } = self {
            *bearer.lock().unwrap() = token;
        }
    }

    async fn shutdown(&self) {
        if let Conn::Stdio { child, .. } = self {
            let _ = child.lock().await.kill().await;
        }
    }
}

fn rpc_result(reply: Value) -> Result<Value, String> {
    if let Some(err) = reply.get("error") {
        return Err(err
            .get("message")
            .and_then(|m| m.as_str())
            .unwrap_or("Connector returned an error.")
            .to_string());
    }
    Ok(reply.get("result").cloned().unwrap_or(Value::Null))
}

/// Text of a `tools/call` result (text items joined; other content described).
pub fn result_text(result: &Value) -> (String, bool) {
    let is_error = result
        .get("isError")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let mut out = Vec::new();
    if let Some(items) = result.get("content").and_then(|c| c.as_array()) {
        for item in items {
            match item.get("type").and_then(|t| t.as_str()) {
                Some("text") => out.push(
                    item.get("text")
                        .and_then(|t| t.as_str())
                        .unwrap_or("")
                        .to_string(),
                ),
                Some("image") => out.push(format!(
                    "[image: {}]",
                    item.get("mimeType")
                        .and_then(|m| m.as_str())
                        .unwrap_or("image")
                )),
                Some("resource") => out.push(
                    item.pointer("/resource/text")
                        .and_then(|t| t.as_str())
                        .map(String::from)
                        .unwrap_or_else(|| {
                            format!(
                                "[resource {}]",
                                item.pointer("/resource/uri")
                                    .and_then(|u| u.as_str())
                                    .unwrap_or("")
                            )
                        }),
                ),
                Some(other) => out.push(format!("[{other} content]")),
                None => {}
            }
        }
    }
    if out.is_empty()
        && let Some(sc) = result.get("structuredContent")
    {
        out.push(sc.to_string());
    }
    (out.join("\n"), is_error)
}

impl McpHost {
    pub fn new() -> Self {
        Self {
            servers: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            on_change: Mutex::new(None),
        }
    }

    pub fn set_on_change(&self, f: McpChanged) {
        *self.on_change.lock().unwrap() = Some(f);
    }

    fn changed(&self) {
        let f = self.on_change.lock().unwrap().clone();
        if let Some(f) = f {
            f();
        }
    }

    /// Try failed and sign-in-needed connectors again on the next `connect_all` (Reconnect, Refresh).
    pub fn retry_failed(&self) {
        for s in self.servers.lock().unwrap().values_mut() {
            if s.cfg.enabled
                && s.conn.is_none()
                && matches!(s.status.as_str(), "failed" | "needs_auth")
            {
                s.status = "connecting".into();
                s.error = None;
            }
        }
    }

    /// A local connector's process ended: mark it failed (with the end of its error output) unless it was already
    /// replaced or shut down on purpose.
    fn stdio_ended(
        &self,
        id: &str,
        pending: &Pending,
        stderr: &Mutex<std::collections::VecDeque<String>>,
    ) {
        let tail: Vec<String> = stderr.lock().unwrap().iter().cloned().collect();
        let mut hit = false;
        if let Some(s) = self.servers.lock().unwrap().get_mut(id)
            && let Some(conn) = &s.conn
            && let Conn::Stdio { pending: p, .. } = conn.as_ref()
            && Arc::ptr_eq(p, pending)
        {
            s.conn = None;
            s.tools.clear();
            s.status = "failed".into();
            s.error = Some(if tail.is_empty() {
                "The connector stopped. Reconnect to start it again.".into()
            } else {
                format!("The connector stopped: {}", tail.join(" | "))
            });
            hit = true;
        }
        if hit {
            self.changed();
        }
    }

    fn id(&self) -> u64 {
        self.next_id.fetch_add(1, Ordering::SeqCst)
    }

    /// Replace the known servers with `configs` (stopping removed or changed ones).
    pub async fn configure(&self, configs: Vec<McpServerConfig>) {
        let stale: Vec<Arc<Conn>> = {
            let mut map = self.servers.lock().unwrap();
            let mut stale = Vec::new();
            let keep: HashMap<String, McpServerConfig> =
                configs.iter().map(|c| (c.id.clone(), c.clone())).collect();
            map.retain(|id, s| match keep.get(id) {
                Some(c) if *c == s.cfg => true,
                _ => {
                    if let Some(c) = s.conn.take() {
                        stale.push(c);
                    }
                    false
                }
            });
            for c in configs {
                map.entry(c.id.clone()).or_insert_with(|| Server {
                    status: if c.enabled {
                        "connecting".into()
                    } else {
                        "disabled".into()
                    },
                    cfg: c,
                    conn: None,
                    error: None,
                    challenge: None,
                    tools: Vec::new(),
                });
            }
            stale
        };
        for c in stale {
            c.shutdown().await;
        }
    }

    /// Connect every enabled server that is not connected yet (in parallel).
    pub async fn connect_all(self: &Arc<Self>, home: &Path) {
        let todo: Vec<McpServerConfig> = self
            .servers
            .lock()
            .unwrap()
            .values()
            .filter(|s| s.cfg.enabled && s.conn.is_none() && s.status != "needs_auth")
            .map(|s| s.cfg.clone())
            .collect();
        let mut handles = Vec::new();
        for cfg in todo {
            let me = self.clone();
            let home = home.to_path_buf();
            handles.push(tokio::spawn(
                async move { me.connect_one(cfg, &home).await },
            ));
        }
        for h in handles {
            let _ = h.await;
        }
    }

    fn set_status(&self, id: &str, status: &str, error: Option<String>) {
        if let Some(s) = self.servers.lock().unwrap().get_mut(id) {
            s.status = status.into();
            s.error = error;
        }
    }

    async fn connect_one(self: &Arc<Self>, cfg: McpServerConfig, _home: &Path) {
        self.set_status(&cfg.id, "connecting", None);
        let startup = Duration::from_millis(cfg.startup_ms.clamp(1_000, 600_000));
        let conn = match &cfg.transport {
            Transport::Stdio { command, env } => {
                let mut cmd = tokio::process::Command::new(&command[0]);
                cmd.args(&command[1..])
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::piped())
                    .kill_on_drop(true)
                    .env("PATH", super::augmented_path());
                for (k, v) in env {
                    cmd.env(k, v);
                }
                let mut child = match cmd.spawn() {
                    Ok(c) => c,
                    Err(e) => {
                        self.set_status(
                            &cfg.id,
                            "failed",
                            Some(format!("Could not start `{}`: {e}", command[0])),
                        );
                        return;
                    }
                };
                let stdin = child.stdin.take().expect("piped stdin");
                let stdout = child.stdout.take().expect("piped stdout");
                let stderr = child.stderr.take();
                let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
                let reader_pending = pending.clone();
                let tail: Arc<Mutex<std::collections::VecDeque<String>>> = Arc::default();
                if let Some(err) = stderr {
                    let tail = tail.clone();
                    tokio::spawn(async move {
                        let mut lines = BufReader::new(err).lines();
                        while let Ok(Some(line)) = lines.next_line().await {
                            let line = line.trim().to_string();
                            if line.is_empty() {
                                continue;
                            }
                            let mut t = tail.lock().unwrap();
                            if t.len() == STDERR_TAIL {
                                t.pop_front();
                            }
                            t.push_back(line.chars().take(300).collect());
                        }
                    });
                }
                let host = Arc::downgrade(self);
                let server_id = cfg.id.clone();
                tokio::spawn(async move {
                    let mut lines = BufReader::new(stdout).lines();
                    while let Ok(Some(line)) = lines.next_line().await {
                        let Ok(v) = serde_json::from_str::<Value>(&line) else {
                            continue;
                        };
                        if let Some(id) = v.get("id").and_then(|i| i.as_u64())
                            && (v.get("result").is_some() || v.get("error").is_some())
                            && let Some(tx) = reader_pending.lock().unwrap().remove(&id)
                        {
                            let _ = tx.send(rpc_result(v));
                        }
                    }
                    // Process ended: fail everything still waiting, and say so on its row.
                    for (_, tx) in reader_pending.lock().unwrap().drain() {
                        let _ = tx.send(Err("Connector stopped.".into()));
                    }
                    // Let the error output reader catch the last lines.
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    if let Some(h) = host.upgrade() {
                        h.stdio_ended(&server_id, &reader_pending, &tail);
                    }
                });
                Arc::new(Conn::Stdio {
                    stdin: tokio::sync::Mutex::new(stdin),
                    pending,
                    child: tokio::sync::Mutex::new(child),
                })
            }
            Transport::Http { url, headers } => {
                let client = reqwest::Client::builder()
                    .timeout(CALL_TIMEOUT)
                    .build()
                    .unwrap_or_default();
                // A hand-written Authorization header wins; otherwise the saved sign-in (refreshed if due).
                let own_auth = headers
                    .iter()
                    .any(|(k, _)| k.eq_ignore_ascii_case("authorization"));
                let token = if own_auth {
                    None
                } else {
                    super::mcp_oauth::bearer(&client, &cfg.id, url).await
                };
                Arc::new(Conn::Http {
                    url: url.clone(),
                    headers: headers.clone(),
                    session: Mutex::new(None),
                    client,
                    bearer: Mutex::new(token),
                    challenge: Mutex::new(None),
                })
            }
        };
        let init = conn
            .request(
                self.id(),
                "initialize",
                json!({
                    "protocolVersion": PROTOCOL_VERSION,
                    "capabilities": {},
                    "clientInfo": { "name": "random", "version": env!("CARGO_PKG_VERSION") }
                }),
                startup,
            )
            .await;
        if let Err(e) = init {
            conn.shutdown().await;
            if e == "NEEDS_AUTH" {
                let ch = conn.challenge();
                let signed_in = matches!(&cfg.transport, Transport::Http { url, .. } if super::mcp_oauth::is_signed_in(&cfg.id, url));
                if let Some(s) = self.servers.lock().unwrap().get_mut(&cfg.id) {
                    s.challenge = ch;
                }
                self.set_status(
                    &cfg.id,
                    "needs_auth",
                    Some(if signed_in {
                        "The sign-in has run out or was refused. Sign in again.".into()
                    } else {
                        "This connector needs you to sign in.".into()
                    }),
                );
            } else {
                self.set_status(&cfg.id, "failed", Some(e));
            }
            return;
        }
        conn.notify("notifications/initialized").await;
        let mut tools = Vec::new();
        let mut cursor: Option<String> = None;
        for _ in 0..20 {
            let params = match &cursor {
                Some(c) => json!({ "cursor": c }),
                None => json!({}),
            };
            match conn.request(self.id(), "tools/list", params, startup).await {
                Ok(res) => {
                    for t in res
                        .get("tools")
                        .and_then(|t| t.as_array())
                        .cloned()
                        .unwrap_or_default()
                    {
                        let Some(name) = t.get("name").and_then(|n| n.as_str()) else {
                            continue;
                        };
                        tools.push(McpToolInfo {
                            server: cfg.id.clone(),
                            name: name.into(),
                            description: t
                                .get("description")
                                .and_then(|d| d.as_str())
                                .unwrap_or("")
                                .chars()
                                .take(1000)
                                .collect(),
                            input_schema: t
                                .get("inputSchema")
                                .cloned()
                                .unwrap_or_else(|| json!({ "type": "object", "properties": {} })),
                        });
                    }
                    cursor = res
                        .get("nextCursor")
                        .and_then(|c| c.as_str())
                        .map(String::from);
                    if cursor.is_none() {
                        break;
                    }
                }
                Err(e) => {
                    conn.shutdown().await;
                    self.set_status(
                        &cfg.id,
                        "failed",
                        Some(format!("Could not list tools: {e}")),
                    );
                    return;
                }
            }
        }
        let mut map = self.servers.lock().unwrap();
        if let Some(s) = map.get_mut(&cfg.id) {
            s.conn = Some(conn);
            s.tools = tools;
            s.status = "connected".into();
            s.error = None;
        }
    }

    /// Drop one connector's connection and connect it again (after signing in or out).
    pub async fn reconnect(self: &Arc<Self>, id: &str, home: &Path) {
        let (old, cfg) = {
            let mut map = self.servers.lock().unwrap();
            let Some(s) = map.get_mut(id) else {
                return;
            };
            s.tools.clear();
            (s.conn.take(), s.cfg.clone())
        };
        if let Some(c) = old {
            c.shutdown().await;
        }
        if cfg.enabled {
            self.connect_one(cfg, home).await;
        }
    }

    /// What a sign-in needs for one remote connector: its address, its last 401 challenge and a configured client id.
    pub fn sign_in_target(&self, id: &str) -> Option<(String, Option<String>, Option<String>)> {
        let map = self.servers.lock().unwrap();
        let s = map.get(id)?;
        match &s.cfg.transport {
            Transport::Http { url, .. } => Some((
                url.clone(),
                s.challenge.clone(),
                s.cfg.oauth_client_id.clone(),
            )),
            Transport::Stdio { .. } => None,
        }
    }

    pub fn status(&self) -> Vec<McpServerStatus> {
        let mut out: Vec<McpServerStatus> = self
            .servers
            .lock()
            .unwrap()
            .values()
            .map(|s| McpServerStatus {
                name: s.cfg.id.clone(),
                kind: match s.cfg.transport {
                    Transport::Stdio { .. } => "local".into(),
                    Transport::Http { .. } => "remote".into(),
                },
                status: s.status.clone(),
                error: s.error.clone(),
                tool_count: s.tools.len(),
                signed_in: match &s.cfg.transport {
                    Transport::Http { url, .. } => super::mcp_oauth::is_signed_in(&s.cfg.id, url),
                    Transport::Stdio { .. } => false,
                },
            })
            .collect();
        out.sort_by(|a, b| a.name.cmp(&b.name));
        out
    }

    pub fn running_count(&self) -> usize {
        self.servers
            .lock()
            .unwrap()
            .values()
            .filter(|s| s.conn.is_some())
            .count()
    }

    /// OpenAI function schemas for every connected server's tools.
    pub fn tool_schemas(&self) -> Vec<Value> {
        let map = self.servers.lock().unwrap();
        let mut out = Vec::new();
        let mut names: Vec<&String> = map.keys().collect();
        names.sort();
        for id in names {
            let s = &map[id];
            if s.conn.is_none() {
                continue;
            }
            for t in &s.tools {
                let mut params = t.input_schema.clone();
                if params.get("type").is_none() {
                    params["type"] = json!("object");
                }
                out.push(json!({
                    "type": "function",
                    "function": {
                        "name": exposed_name(&t.server, &t.name),
                        "description": format!("[{} connector] {}", t.server, t.description),
                        "parameters": params,
                    }
                }));
            }
        }
        out
    }

    /// Resolve an exposed name back to (server, tool).
    pub fn resolve(&self, exposed: &str) -> Option<(String, String)> {
        let map = self.servers.lock().unwrap();
        for s in map.values() {
            for t in &s.tools {
                if exposed_name(&t.server, &t.name) == exposed {
                    return Some((t.server.clone(), t.name.clone()));
                }
            }
        }
        None
    }

    pub async fn call(&self, server: &str, tool: &str, args: Value) -> Result<String, String> {
        let conn = self
            .servers
            .lock()
            .unwrap()
            .get(server)
            .and_then(|s| s.conn.clone())
            .ok_or_else(|| format!("The {server} connector is not connected."))?;
        let params = json!({ "name": tool, "arguments": args });
        let res = match conn
            .request(self.id(), "tools/call", params.clone(), CALL_TIMEOUT)
            .await
        {
            // The sign-in ran out during the session: refresh it once and try again.
            Err(e) if e == "NEEDS_AUTH" => {
                let target = self.sign_in_target(server);
                let fresh = match &target {
                    Some((url, _, _)) => {
                        super::mcp_oauth::refresh(&reqwest::Client::new(), server, url)
                            .await
                            .ok()
                    }
                    None => None,
                };
                let Some(t) = fresh else {
                    self.set_status(
                        server,
                        "needs_auth",
                        Some("The sign-in has run out. Sign in again.".into()),
                    );
                    self.changed();
                    return Err(format!(
                        "The {server} connector needs you to sign in again (Settings → Connectors)."
                    ));
                };
                conn.set_bearer(Some(t.access_token));
                conn.request(self.id(), "tools/call", params, CALL_TIMEOUT)
                    .await?
            }
            other => other?,
        };
        let (text, is_error) = result_text(&res);
        if is_error { Err(text) } else { Ok(text) }
    }

    pub async fn shutdown_all(&self) {
        let conns: Vec<Arc<Conn>> = self
            .servers
            .lock()
            .unwrap()
            .values_mut()
            .filter_map(|s| s.conn.take())
            .collect();
        for c in conns {
            c.shutdown().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_v2_and_v1_configs_and_resolves_refs() {
        let home = std::env::temp_dir();
        unsafe { std::env::set_var("RANDOM_MCP_TEST_TOKEN", "tok123") };
        let cfg = json!({ "mcp": { "servers": {
            "github": { "type": "remote", "url": "https://api.example.test/mcp/", "headers": { "Authorization": "Bearer {env:RANDOM_MCP_TEST_TOKEN}" }, "disabled": false },
            "playwright": { "type": "local", "command": ["npx", "-y", "@playwright/mcp@latest"], "disabled": true, "timeout": { "startup": 120000 } }
        }}});
        let list = parse_config(&cfg, &home);
        assert_eq!(list.len(), 2);
        let gh = list.iter().find(|s| s.id == "github").unwrap();
        assert!(gh.enabled);
        assert_eq!(
            gh.transport,
            Transport::Http {
                url: "https://api.example.test/mcp/".into(),
                headers: vec![("Authorization".into(), "Bearer tok123".into())]
            }
        );
        let pw = list.iter().find(|s| s.id == "playwright").unwrap();
        assert!(!pw.enabled);
        assert_eq!(pw.startup_ms, 120_000);
        let v1 = json!({ "mcp": { "fs": { "type": "local", "command": ["mcp-fs"], "enabled": true, "environment": { "ROOT": "/x" } } } });
        let l1 = parse_config(&v1, &home);
        assert_eq!(
            l1[0].transport,
            Transport::Stdio {
                command: vec!["mcp-fs".into()],
                env: vec![("ROOT".into(), "/x".into())]
            }
        );
    }

    #[test]
    fn names_results_and_sse() {
        assert_eq!(
            exposed_name("context7", "get-library-docs"),
            "mcp__context7__get-library-docs"
        );
        assert_eq!(exposed_name("my server", "a.b"), "mcp__my_server__a_b");
        let (t, err) = result_text(
            &json!({ "content": [{ "type": "text", "text": "hi" }, { "type": "image", "mimeType": "image/png" }] }),
        );
        assert_eq!(t, "hi\n[image: image/png]");
        assert!(!err);
        let replies = parse_sse_or_json(
            "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":3,\"result\":{}}\n\n",
        );
        assert_eq!(replies[0]["id"], 3);
    }

    /// A local connector that dies after starting shows as failed with its last error line, the window is told,
    /// and Reconnect (retry_failed + connect_all) tries it again.
    #[tokio::test]
    async fn a_crashed_connector_shows_why_and_can_be_retried() {
        let script = r#"
import sys, json
for line in sys.stdin:
    m = json.loads(line)
    if "id" not in m: continue
    if m["method"] == "initialize":
        r = {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}}, "serverInfo": {"name": "t", "version": "1"}}
    elif m["method"] == "tools/list":
        r = {"tools": []}
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": r}) + "\n"); sys.stdout.flush()
        sys.stderr.write("token expired for api.example\n"); sys.stderr.flush()
        sys.exit(3)
    sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": r}) + "\n"); sys.stdout.flush()
"#;
        let dir = std::env::temp_dir().join(format!("random-mcp-crash-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("server.py");
        std::fs::write(&path, script).unwrap();
        let host = Arc::new(McpHost::new());
        let told = Arc::new(AtomicU64::new(0));
        let t = told.clone();
        host.set_on_change(Arc::new(move || {
            t.fetch_add(1, Ordering::SeqCst);
        }));
        host.configure(vec![McpServerConfig {
            id: "flaky".into(),
            transport: Transport::Stdio {
                command: vec!["python3".into(), path.to_string_lossy().into()],
                env: vec![],
            },
            enabled: true,
            startup_ms: 10_000,
            oauth_client_id: None,
        }])
        .await;
        host.connect_all(&dir).await;
        let mut st = host.status();
        for _ in 0..50 {
            if st[0].status == "failed" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
            st = host.status();
        }
        assert_eq!(st[0].status, "failed");
        assert!(
            st[0]
                .error
                .as_deref()
                .unwrap_or("")
                .contains("token expired"),
            "{:?}",
            st[0].error
        );
        assert!(told.load(Ordering::SeqCst) >= 1);
        // Reconnect: tried again (it connects, then dies the same way).
        host.retry_failed();
        assert_eq!(host.status()[0].status, "connecting");
        std::fs::remove_dir_all(&dir).ok();
    }

    /// A tiny stdio MCP server written in shell+python proves the handshake, listing and calling.
    #[tokio::test]
    async fn talks_to_a_real_stdio_server() {
        let script = r#"
import sys, json
for line in sys.stdin:
    m = json.loads(line)
    if "id" not in m: continue
    if m["method"] == "initialize":
        r = {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}}, "serverInfo": {"name": "t", "version": "1"}}
    elif m["method"] == "tools/list":
        r = {"tools": [{"name": "echo", "description": "Echo text", "inputSchema": {"type": "object", "properties": {"text": {"type": "string"}}}}]}
    elif m["method"] == "tools/call":
        r = {"content": [{"type": "text", "text": "echo: " + m["params"]["arguments"]["text"]}]}
    else:
        r = {}
    sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": r}) + "\n"); sys.stdout.flush()
"#;
        let dir = std::env::temp_dir().join(format!("random-mcp-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("server.py");
        std::fs::write(&path, script).unwrap();
        let host = Arc::new(McpHost::new());
        host.configure(vec![McpServerConfig {
            id: "echo".into(),
            transport: Transport::Stdio {
                command: vec!["python3".into(), path.to_string_lossy().into()],
                env: vec![],
            },
            enabled: true,
            startup_ms: 10_000,
            oauth_client_id: None,
        }])
        .await;
        host.connect_all(&dir).await;
        let st = host.status();
        assert_eq!(st[0].status, "connected", "{:?}", st[0].error);
        assert_eq!(st[0].tool_count, 1);
        let schemas = host.tool_schemas();
        assert_eq!(schemas[0]["function"]["name"], "mcp__echo__echo");
        let (srv, tool) = host.resolve("mcp__echo__echo").unwrap();
        let out = host
            .call(&srv, &tool, json!({ "text": "hello" }))
            .await
            .unwrap();
        assert_eq!(out, "echo: hello");
        host.shutdown_all().await;
        let _ = std::fs::remove_dir_all(&dir);
    }
}
