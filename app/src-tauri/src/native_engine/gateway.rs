//! Egress gateway: one standardized policy for everything the agent runs.
//!
//! - **Policy** (`GatewayConfig`): network mode + host allow/deny lists, secret paths that may never be read,
//!   extra writable paths, exec timeout and output caps, and a stricter network mode for subagents. Global file
//!   `~/.random/gateway.json`; a project file `<workspace>/.random/gateway.json` may only *tighten* it. Widening
//!   for one project (extra hosts) lives in the global file under `projects`, which only the person edits (the
//!   agent can never write either file: `is_protected_path`).
//! - **Proxy**: a per-session HTTP/HTTPS (CONNECT) proxy on 127.0.0.1 that checks every host against the policy,
//!   answers 403 for blocked hosts, and records each decision (audit log + `gateway.blocked` events).
//! - **OS sandbox**: shell commands run under Seatbelt (macOS) or bubblewrap + socat (Linux) so the only network
//!   path out is that proxy, writes are limited to the workspace and temp/cache folders, and secret folders can't
//!   be read. Where neither exists (Windows, Linux without bwrap) the proxy is still set in the environment and the
//!   status says enforcement is *advisory*.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use super::store::now_ms;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum NetMode {
    /// No network at all (strictest).
    Deny,
    /// Only listed hosts.
    Allowlist,
    /// Anything except the deny list.
    Open,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SandboxMode {
    /// Seatbelt / bubblewrap around each command (default).
    Os,
    /// No OS sandbox; the proxy is still set in the environment (advisory).
    Off,
    /// A throwaway Docker container per command: no network of its own (`--network none`), only the
    /// workspace mounted, the gateway proxy reached through a Unix socket. Falls back to `Os` without Docker.
    Container,
}

impl SandboxMode {
    /// Off < Os < Container.
    fn rank(self) -> u8 {
        match self {
            SandboxMode::Off => 0,
            SandboxMode::Os => 1,
            SandboxMode::Container => 2,
        }
    }
}

/// The image container mode uses unless the gateway file names another.
pub const DEFAULT_CONTAINER_IMAGE: &str = "random-x-sandbox:latest";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NetworkPolicy {
    pub mode: NetMode,
    pub allow: Vec<String>,
    pub deny: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FsPolicy {
    /// Paths (`~` allowed) the sandboxed command may never read.
    pub deny_read: Vec<String>,
    /// Paths besides the workspace and temp folders the command may write (package caches).
    pub extra_writable: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExecPolicy {
    pub sandbox: SandboxMode,
    pub timeout_secs: u64,
    pub max_output_bytes: usize,
    /// Docker image for container mode (`docker/sandbox/Dockerfile` builds the default).
    pub container_image: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectGrant {
    /// Extra hosts the person allowed for one project.
    pub allow: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GatewayConfig {
    pub version: u32,
    pub network: NetworkPolicy,
    /// Network mode for subagents; never looser than `network.mode`.
    pub subagent_network: NetMode,
    pub filesystem: FsPolicy,
    pub exec: ExecPolicy,
    /// Per-project widening, keyed by absolute project path. Global file only.
    pub projects: HashMap<String, ProjectGrant>,
}

/// Hosts the usual package managers and git need. Everything else is blocked until allowed.
pub const DEFAULT_ALLOW: &[&str] = &[
    "registry.npmjs.org",
    "registry.yarnpkg.com",
    "pypi.org",
    "files.pythonhosted.org",
    "crates.io",
    "index.crates.io",
    "static.crates.io",
    "static.rust-lang.org",
    "proxy.golang.org",
    "sum.golang.org",
    "github.com",
    "api.github.com",
    "codeload.github.com",
    "objects.githubusercontent.com",
    "raw.githubusercontent.com",
    "rubygems.org",
    "repo.maven.apache.org",
    "dl.google.com",
];

pub const DEFAULT_DENY_READ: &[&str] = &[
    "~/.ssh",
    "~/.aws",
    "~/.gnupg",
    "~/.config/gh",
    "~/.netrc",
    "~/.docker/config.json",
    "~/.kube",
    "~/Library/Keychains",
    "~/.config/gcloud",
    "~/.azure",
];

pub const DEFAULT_WRITABLE: &[&str] = &[
    "~/.npm",
    "~/.cache",
    "~/.cargo/registry",
    "~/.cargo/git",
    "~/Library/Caches",
    "~/.pnpm-store",
    "~/.local/share/pnpm",
    "~/go/pkg",
];

impl Default for NetworkPolicy {
    fn default() -> Self {
        Self {
            mode: NetMode::Allowlist,
            allow: DEFAULT_ALLOW.iter().map(ToString::to_string).collect(),
            deny: Vec::new(),
        }
    }
}

impl Default for FsPolicy {
    fn default() -> Self {
        Self {
            deny_read: DEFAULT_DENY_READ.iter().map(ToString::to_string).collect(),
            extra_writable: DEFAULT_WRITABLE.iter().map(ToString::to_string).collect(),
        }
    }
}

impl Default for ExecPolicy {
    fn default() -> Self {
        Self {
            sandbox: SandboxMode::Os,
            timeout_secs: 120,
            max_output_bytes: 64 * 1024,
            container_image: DEFAULT_CONTAINER_IMAGE.into(),
        }
    }
}

impl Default for GatewayConfig {
    fn default() -> Self {
        Self {
            version: 1,
            network: NetworkPolicy::default(),
            subagent_network: NetMode::Deny,
            filesystem: FsPolicy::default(),
            exec: ExecPolicy::default(),
            projects: HashMap::new(),
        }
    }
}

/// The policy that applies to one command: merged global + project + project grant, per caller kind.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectivePolicy {
    pub mode: NetMode,
    pub allow: Vec<String>,
    pub deny: Vec<String>,
    pub deny_read: Vec<String>,
    pub writable: Vec<String>,
    pub sandbox: SandboxMode,
    pub timeout_secs: u64,
    pub max_output_bytes: usize,
    pub container_image: String,
}

fn stricter(a: NetMode, b: NetMode) -> NetMode {
    a.min(b)
}

pub fn expand_home(p: &str, home: &Path) -> String {
    if p == "~" {
        return home.to_string_lossy().into_owned();
    }
    if let Some(rest) = p.strip_prefix("~/") {
        return home.join(rest).to_string_lossy().into_owned();
    }
    p.to_string()
}

impl GatewayConfig {
    pub fn global_path(home: &Path) -> PathBuf {
        home.join(".random").join("gateway.json")
    }

    pub fn project_path(workspace: &Path) -> PathBuf {
        workspace.join(".random").join("gateway.json")
    }

    /// Read a config file; a missing or broken file gives the defaults (never a looser policy).
    pub fn load(path: &Path) -> Option<Self> {
        let raw = std::fs::read_to_string(path).ok()?;
        serde_json::from_str::<Self>(&raw).ok()
    }

    pub fn save(&self, path: &Path) -> Result<(), String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let raw = serde_json::to_string_pretty(self).map_err(|e| e.to_string())?;
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, raw).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, path).map_err(|e| e.to_string())
    }

    /// Merge with a project file. The project may only tighten: stricter mode, fewer allowed hosts (intersection
    /// when it lists any), more denied hosts and secret paths, a shorter timeout. Its `projects` map is ignored.
    pub fn effective(
        &self,
        project: Option<&GatewayConfig>,
        workspace: &Path,
        home: &Path,
        subagent: bool,
    ) -> EffectivePolicy {
        let mut mode = self.network.mode;
        let mut allow: Vec<String> = self.network.allow.clone();
        let canon = std::fs::canonicalize(workspace).unwrap_or_else(|_| workspace.to_path_buf());
        for key in [workspace.to_string_lossy(), canon.to_string_lossy()] {
            if let Some(g) = self.projects.get(key.as_ref()) {
                for h in &g.allow {
                    if !allow.contains(h) {
                        allow.push(h.clone());
                    }
                }
            }
        }
        let mut deny = self.network.deny.clone();
        let mut deny_read = self.filesystem.deny_read.clone();
        let mut timeout = self.exec.timeout_secs.max(1);
        let mut sandbox = self.exec.sandbox;
        if let Some(p) = project {
            mode = stricter(mode, p.network.mode);
            let project_lists_hosts = p.network.allow != NetworkPolicy::default().allow;
            if project_lists_hosts {
                allow.retain(|h| p.network.allow.contains(h));
            }
            for h in &p.network.deny {
                if !deny.contains(h) {
                    deny.push(h.clone());
                }
            }
            for d in &p.filesystem.deny_read {
                if !deny_read.contains(d) {
                    deny_read.push(d.clone());
                }
            }
            timeout = timeout.min(p.exec.timeout_secs.max(1));
            // A project can ask for a stronger sandbox (OS, container) but never a weaker one.
            if p.exec.sandbox.rank() > sandbox.rank() {
                sandbox = p.exec.sandbox;
            }
        }
        if subagent {
            mode = stricter(mode, self.subagent_network);
        }
        let mut writable = vec![canon.to_string_lossy().into_owned()];
        if canon != workspace {
            writable.push(workspace.to_string_lossy().into_owned());
        }
        for w in &self.filesystem.extra_writable {
            for real in with_real_path(&expand_home(w, home)) {
                if !writable.contains(&real) {
                    writable.push(real);
                }
            }
        }
        let mut deny_read_abs: Vec<String> = Vec::new();
        for d in &deny_read {
            for real in with_real_path(&expand_home(d, home)) {
                if !deny_read_abs.contains(&real) {
                    deny_read_abs.push(real);
                }
            }
        }
        EffectivePolicy {
            mode,
            allow,
            deny,
            deny_read: deny_read_abs,
            writable,
            sandbox,
            timeout_secs: timeout,
            max_output_bytes: self.exec.max_output_bytes.clamp(4 * 1024, 4 * 1024 * 1024),
            container_image: if self.exec.container_image.trim().is_empty() {
                DEFAULT_CONTAINER_IMAGE.into()
            } else {
                self.exec.container_image.trim().to_string()
            },
        }
    }
}

/// The path as written plus its resolved form (macOS `/var` → `/private/var`): Seatbelt matches real paths.
fn with_real_path(p: &str) -> Vec<String> {
    let mut out = vec![p.to_string()];
    if let Ok(real) = std::fs::canonicalize(p) {
        let real = real.to_string_lossy().into_owned();
        if real != p {
            out.push(real);
        }
    }
    out
}

/// `*.example.com` matches subdomains only; `example.com` matches exactly; an optional `:port` must match too.
pub fn host_matches(pattern: &str, host: &str, port: u16) -> bool {
    let pattern = pattern.trim().to_ascii_lowercase();
    let host = host.trim().trim_end_matches('.').to_ascii_lowercase();
    let (pat_host, pat_port) = match pattern.rsplit_once(':') {
        Some((h, p)) if p.chars().all(|c| c.is_ascii_digit()) && !p.is_empty() => {
            (h.to_string(), p.parse::<u16>().ok())
        }
        _ => (pattern.clone(), None),
    };
    if let Some(pp) = pat_port
        && pp != port
    {
        return false;
    }
    if pat_host == "*" {
        return true;
    }
    if let Some(suffix) = pat_host.strip_prefix("*.") {
        return host.ends_with(&format!(".{suffix}"));
    }
    pat_host == host
}

fn is_loopback(host: &str) -> bool {
    let h = host.trim_matches(['[', ']']).to_ascii_lowercase();
    h == "localhost" || h == "127.0.0.1" || h == "::1" || h.ends_with(".localhost")
}

impl EffectivePolicy {
    /// Decide one connection. Loopback is always allowed (dev servers, test databases).
    pub fn decide(&self, host: &str, port: u16) -> Result<(), String> {
        if is_loopback(host) {
            return Ok(());
        }
        if self.deny.iter().any(|p| host_matches(p, host, port)) {
            return Err(format!("{host} is on the blocked list."));
        }
        match self.mode {
            NetMode::Deny => Err("Network access is turned off for this command.".into()),
            NetMode::Open => Ok(()),
            NetMode::Allowlist => {
                if self.allow.iter().any(|p| host_matches(p, host, port)) {
                    Ok(())
                } else {
                    Err(format!("{host} is not on the allowed list."))
                }
            }
        }
    }
}

/// Paths the agent may never write through its tools (the gateway policy itself and the engine's own state).
pub fn is_protected_path(workspace: &Path, abs: &Path) -> bool {
    let rel = abs.strip_prefix(workspace).unwrap_or(abs);
    let s = rel.to_string_lossy().replace('\\', "/");
    s == ".random/gateway.json"
        || s.starts_with(".random/checkpoints/")
        || s.starts_with(".random/locks/")
        || s.starts_with(".random/traces/")
        || s.starts_with(".git/hooks/")
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EgressRecord {
    pub at: u64,
    pub session_id: String,
    pub host: String,
    pub port: u16,
    pub allowed: bool,
    pub reason: String,
}

pub type EgressSink = Arc<dyn Fn(EgressRecord) + Send + Sync>;

struct SessionProxy {
    port: u16,
    policy: EffectivePolicy,
    task: tokio::task::JoinHandle<()>,
}

/// Owns the per-session proxies, the recent-decision ring and the audit log.
pub struct Gateway {
    home: PathBuf,
    proxies: Mutex<HashMap<String, SessionProxy>>,
    recent: Arc<Mutex<Vec<EgressRecord>>>,
    sink: Mutex<Option<EgressSink>>,
}

const RECENT_MAX: usize = 200;
const AUDIT_MAX_BYTES: u64 = 5 * 1024 * 1024;

impl Gateway {
    pub fn new(home: PathBuf) -> Self {
        Self {
            home,
            proxies: Mutex::new(HashMap::new()),
            recent: Arc::new(Mutex::new(Vec::new())),
            sink: Mutex::new(None),
        }
    }

    pub fn home(&self) -> &Path {
        &self.home
    }

    pub fn set_sink(&self, sink: EgressSink) {
        *self.sink.lock().unwrap() = Some(sink);
    }

    pub fn global_config(&self) -> GatewayConfig {
        GatewayConfig::load(&GatewayConfig::global_path(&self.home)).unwrap_or_default()
    }

    pub fn save_global_config(&self, cfg: &GatewayConfig) -> Result<(), String> {
        cfg.save(&GatewayConfig::global_path(&self.home))?;
        // Running proxies keep their old policy; drop them so the next command picks up the new one.
        self.stop_all();
        Ok(())
    }

    pub fn policy_for(&self, workspace: &Path, subagent: bool) -> EffectivePolicy {
        let global = self.global_config();
        let project = GatewayConfig::load(&GatewayConfig::project_path(workspace));
        global.effective(project.as_ref(), workspace, &self.home, subagent)
    }

    /// Allow one more host for one project (the person's choice from a blocked-request notice).
    pub fn allow_host_for_project(&self, workspace: &Path, host: &str) -> Result<(), String> {
        let host = host.trim().to_ascii_lowercase();
        if host.is_empty() || host.contains('/') || host.contains(' ') {
            return Err("Enter a host name like api.example.com.".into());
        }
        let mut cfg = self.global_config();
        let key = std::fs::canonicalize(workspace)
            .unwrap_or_else(|_| workspace.to_path_buf())
            .to_string_lossy()
            .into_owned();
        let grant = cfg.projects.entry(key).or_default();
        if !grant.allow.contains(&host) {
            grant.allow.push(host);
        }
        self.save_global_config(&cfg)
    }

    pub fn recent(&self) -> Vec<EgressRecord> {
        self.recent.lock().unwrap().clone()
    }

    fn record(&self) -> impl Fn(EgressRecord) + Send + Sync + 'static {
        let recent = self.recent.clone();
        let sink = self.sink.lock().unwrap().clone();
        let audit = self
            .home
            .join(".random")
            .join("gateway")
            .join("audit.jsonl");
        move |rec: EgressRecord| {
            {
                let mut r = recent.lock().unwrap();
                r.push(rec.clone());
                let excess = r.len().saturating_sub(RECENT_MAX);
                if excess > 0 {
                    r.drain(0..excess);
                }
            }
            append_audit(&audit, &rec);
            if let Some(s) = &sink {
                s(rec);
            }
        }
    }

    /// Start (or reuse) the proxy for this session with this policy; returns its port.
    pub async fn proxy_port(
        &self,
        session_id: &str,
        policy: &EffectivePolicy,
    ) -> Result<u16, String> {
        {
            let mut map = self.proxies.lock().unwrap();
            if let Some(p) = map.get(session_id) {
                if &p.policy == policy && !p.task.is_finished() {
                    return Ok(p.port);
                }
                p.task.abort();
                map.remove(session_id);
            }
        }
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .map_err(|e| format!("Could not start the network gateway: {e}"))?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let pol = Arc::new(policy.clone());
        let sid = session_id.to_string();
        let record = Arc::new(self.record());
        let task = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let pol = pol.clone();
                let sid = sid.clone();
                let record = record.clone();
                tokio::spawn(async move {
                    let _ = handle_proxy_conn(stream, &pol, &sid, &*record).await;
                });
            }
        });
        self.proxies.lock().unwrap().insert(
            session_id.to_string(),
            SessionProxy {
                port,
                policy: policy.clone(),
                task,
            },
        );
        Ok(port)
    }

    pub fn stop_session(&self, session_id: &str) {
        if let Some(p) = self.proxies.lock().unwrap().remove(session_id) {
            p.task.abort();
        }
    }

    pub fn stop_all(&self) {
        for (_, p) in self.proxies.lock().unwrap().drain() {
            p.task.abort();
        }
    }

    /// Check one URL fetched by the engine itself (`web_fetch`), recording the decision like the proxy does.
    pub fn check_url(
        &self,
        session_id: &str,
        policy: &EffectivePolicy,
        url: &str,
    ) -> Result<(), String> {
        let parsed =
            reqwest::Url::parse(url).map_err(|_| format!("Not a valid web address: {url}"))?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err("Only http and https addresses can be fetched.".into());
        }
        let host = parsed.host_str().unwrap_or_default().to_string();
        let port = parsed.port_or_known_default().unwrap_or(443);
        let decision = policy.decide(&host, port);
        (self.record())(EgressRecord {
            at: now_ms(),
            session_id: session_id.into(),
            host: host.clone(),
            port,
            allowed: decision.is_ok(),
            reason: decision.clone().err().unwrap_or_else(|| "allowed".into()),
        });
        decision
    }
}

impl Drop for Gateway {
    fn drop(&mut self) {
        self.stop_all();
    }
}

fn append_audit(path: &Path, rec: &EgressRecord) {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if std::fs::metadata(path).map(|m| m.len()).unwrap_or(0) > AUDIT_MAX_BYTES {
        let _ = std::fs::rename(path, path.with_extension("jsonl.1"));
    }
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        && let Ok(line) = serde_json::to_string(rec)
    {
        let _ = writeln!(f, "{line}");
    }
}

/// Parse `host:port` from a CONNECT target or an absolute-form request URI.
fn target_of(method: &str, uri: &str) -> Option<(String, u16)> {
    if method.eq_ignore_ascii_case("CONNECT") {
        let (h, p) = uri.rsplit_once(':')?;
        let host = h.trim_matches(['[', ']']).to_string();
        return Some((host, p.parse().ok()?));
    }
    let url = reqwest::Url::parse(uri).ok()?;
    Some((url.host_str()?.to_string(), url.port_or_known_default()?))
}

async fn handle_proxy_conn(
    mut client: TcpStream,
    policy: &EffectivePolicy,
    session_id: &str,
    record: &(dyn Fn(EgressRecord) + Send + Sync),
) -> std::io::Result<()> {
    // Read the request head (up to 16 KiB).
    let mut head = Vec::with_capacity(1024);
    let mut buf = [0u8; 2048];
    let header_end = loop {
        let n = tokio::time::timeout(Duration::from_secs(10), client.read(&mut buf))
            .await
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "slow client"))??;
        if n == 0 {
            return Ok(());
        }
        head.extend_from_slice(&buf[..n]);
        if let Some(pos) = head.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
        if head.len() > 16 * 1024 {
            client
                .write_all(
                    b"HTTP/1.1 431 Request Header Fields Too Large\r\nConnection: close\r\n\r\n",
                )
                .await?;
            return Ok(());
        }
    };
    let head_text = String::from_utf8_lossy(&head[..header_end]).to_string();
    let first = head_text.lines().next().unwrap_or_default();
    let mut parts = first.split_whitespace();
    let method = parts.next().unwrap_or_default().to_string();
    let uri = parts.next().unwrap_or_default().to_string();
    let Some((host, port)) = target_of(&method, &uri) else {
        client
            .write_all(b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
            .await?;
        return Ok(());
    };
    let decision = policy.decide(&host, port);
    record(EgressRecord {
        at: now_ms(),
        session_id: session_id.into(),
        host: host.clone(),
        port,
        allowed: decision.is_ok(),
        reason: decision.clone().err().unwrap_or_else(|| "allowed".into()),
    });
    if let Err(reason) = decision {
        let body = format!(
            "RANDOM network gateway blocked this request: {reason} Ask the person to allow {host} for this project.\n"
        );
        let resp = format!(
            "HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\nX-Random-Gateway: blocked\r\n\r\n{body}",
            body.len()
        );
        client.write_all(resp.as_bytes()).await?;
        return Ok(());
    }
    let mut upstream = match tokio::time::timeout(
        Duration::from_secs(15),
        TcpStream::connect((host.as_str(), port)),
    )
    .await
    {
        Ok(Ok(s)) => s,
        _ => {
            client
                .write_all(b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n")
                .await?;
            return Ok(());
        }
    };
    if method.eq_ignore_ascii_case("CONNECT") {
        client
            .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            .await?;
        // Anything the client already sent after the head belongs to the tunnel.
        if head.len() > header_end {
            upstream.write_all(&head[header_end..]).await?;
        }
    } else {
        // Plain HTTP: forward the request as-is (servers accept absolute-form) minus proxy headers.
        let mut forwarded = String::new();
        for line in head_text.split("\r\n") {
            if line.to_ascii_lowercase().starts_with("proxy-") {
                continue;
            }
            forwarded.push_str(line);
            forwarded.push_str("\r\n");
        }
        let forwarded = forwarded.trim_end_matches("\r\n").to_string() + "\r\n\r\n";
        upstream.write_all(forwarded.as_bytes()).await?;
        if head.len() > header_end {
            upstream.write_all(&head[header_end..]).await?;
        }
    }
    let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
    Ok(())
}

/// How a command will actually be isolated on this machine.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Enforcement {
    Seatbelt,
    Bubblewrap,
    Container,
    Advisory,
}

/// Whether this computer's Docker engine answers (checked at most every 30 s).
pub fn docker_ready() -> bool {
    use std::sync::Mutex;
    use std::time::Instant;
    static CACHE: Mutex<Option<(Instant, bool)>> = Mutex::new(None);
    let mut g = CACHE.lock().unwrap();
    if let Some((at, ok)) = *g
        && at.elapsed() < Duration::from_secs(30)
    {
        return ok;
    }
    let ok = std::process::Command::new("docker")
        .args(["info", "--format", "{{.ServerVersion}}"])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    *g = Some((Instant::now(), ok));
    ok
}

fn which(bin: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|d| d.join(bin))
        .find(|p| p.is_file())
}

pub fn enforcement_available(policy: &EffectivePolicy) -> Enforcement {
    if policy.sandbox == SandboxMode::Off {
        return Enforcement::Advisory;
    }
    if policy.sandbox == SandboxMode::Container && cfg!(unix) && docker_ready() {
        return Enforcement::Container;
    }
    if cfg!(target_os = "macos") && Path::new("/usr/bin/sandbox-exec").is_file() {
        return Enforcement::Seatbelt;
    }
    if cfg!(target_os = "linux") && which("bwrap").is_some() && which("socat").is_some() {
        return Enforcement::Bubblewrap;
    }
    Enforcement::Advisory
}

fn sb_quote(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

/// Seatbelt profile: everything allowed except network (only loopback, which is where the proxy listens), writes
/// outside the workspace/temp/caches, reads of secret paths, and writes to the gateway's own files.
pub fn seatbelt_profile(policy: &EffectivePolicy, workspace: &Path, tmp_dirs: &[String]) -> String {
    let mut p = String::from("(version 1)\n(allow default)\n");
    p.push_str("(deny network*)\n");
    p.push_str("(allow network-outbound (remote ip \"localhost:*\"))\n");
    p.push_str("(allow network-inbound (local ip \"localhost:*\"))\n");
    p.push_str("(allow network-bind (local ip \"localhost:*\"))\n");
    p.push_str("(allow network* (remote unix-socket))\n");
    // DNS goes through mDNSResponder; block it so nothing can tunnel data out over lookups.
    p.push_str(
        "(deny network-outbound (remote unix-socket (path-literal \"/private/var/run/mDNSResponder\")))\n",
    );
    p.push_str("(deny file-write*)\n(allow file-write*\n");
    for w in &policy.writable {
        p.push_str(&format!("  (subpath {})\n", sb_quote(w)));
    }
    for t in tmp_dirs {
        p.push_str(&format!("  (subpath {})\n", sb_quote(t)));
    }
    p.push_str(
        "  (literal \"/dev/null\") (literal \"/dev/zero\") (literal \"/dev/dtracehelper\")\n",
    );
    p.push_str("  (regex #\"^/dev/tty\") (regex #\"^/dev/fd/\") (regex #\"^/dev/ptmx\") (regex #\"^/dev/ttys\"))\n");
    let ws = std::fs::canonicalize(workspace).unwrap_or_else(|_| workspace.to_path_buf());
    for protected in [
        ".random/gateway.json",
        ".random/locks",
        ".random/checkpoints",
        ".git/hooks",
    ] {
        p.push_str(&format!(
            "(deny file-write* (subpath {}))\n",
            sb_quote(&ws.join(protected).to_string_lossy())
        ));
    }
    if !policy.deny_read.is_empty() {
        p.push_str("(deny file-read* file-write*\n");
        for d in &policy.deny_read {
            p.push_str(&format!("  (subpath {})\n", sb_quote(d)));
        }
        p.push_str(")\n");
    }
    p
}

fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// A command ready to run: program, args and the environment the gateway adds.
#[derive(Debug, Clone)]
pub struct SandboxedCommand {
    pub program: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub enforcement: Enforcement,
}

/// Wrap a shell command for this policy. `proxy_port` is the session proxy.
pub fn wrap_command(
    command: &str,
    workspace: &Path,
    policy: &EffectivePolicy,
    proxy_port: u16,
    path_env: &str,
) -> SandboxedCommand {
    wrap_for(
        enforcement_available(policy),
        command,
        workspace,
        policy,
        proxy_port,
        path_env,
    )
}

/// `wrap_command` for a given kind of isolation.
pub fn wrap_for(
    enforcement: Enforcement,
    command: &str,
    workspace: &Path,
    policy: &EffectivePolicy,
    proxy_port: u16,
    path_env: &str,
) -> SandboxedCommand {
    let proxy = format!("http://127.0.0.1:{proxy_port}");
    let mut env = vec![
        ("HTTP_PROXY".to_string(), proxy.clone()),
        ("HTTPS_PROXY".to_string(), proxy.clone()),
        ("http_proxy".to_string(), proxy.clone()),
        ("https_proxy".to_string(), proxy.clone()),
        ("ALL_PROXY".to_string(), proxy.clone()),
        ("npm_config_proxy".to_string(), proxy.clone()),
        ("npm_config_https_proxy".to_string(), proxy.clone()),
        (
            "NO_PROXY".to_string(),
            "localhost,127.0.0.1,::1".to_string(),
        ),
        (
            "no_proxy".to_string(),
            "localhost,127.0.0.1,::1".to_string(),
        ),
        ("PATH".to_string(), path_env.to_string()),
        ("RANDOM_SANDBOX".to_string(), "1".to_string()),
    ];
    match enforcement {
        Enforcement::Seatbelt => {
            let mut tmps = vec![
                "/private/tmp".to_string(),
                "/private/var/folders".to_string(),
            ];
            if let Ok(t) = std::env::var("TMPDIR") {
                tmps.push(t);
            }
            let profile = seatbelt_profile(policy, workspace, &tmps);
            SandboxedCommand {
                program: "/usr/bin/sandbox-exec".into(),
                args: vec![
                    "-p".into(),
                    profile,
                    "/bin/sh".into(),
                    "-c".into(),
                    command.into(),
                ],
                env,
                enforcement,
            }
        }
        Enforcement::Bubblewrap => {
            // No network namespace access at all; socat bridges a loopback port inside to the proxy outside.
            let sock_dir = std::env::temp_dir().join(format!("random-gw-{proxy_port}"));
            let sock = sock_dir.join("proxy.sock");
            let mut args: Vec<String> = vec![
                "--ro-bind".into(),
                "/".into(),
                "/".into(),
                "--dev".into(),
                "/dev".into(),
                "--proc".into(),
                "/proc".into(),
                "--tmpfs".into(),
                "/tmp".into(),
                "--unshare-net".into(),
                "--die-with-parent".into(),
                "--new-session".into(),
            ];
            for w in &policy.writable {
                if Path::new(w).exists() {
                    args.extend(["--bind".into(), w.clone(), w.clone()]);
                }
            }
            for d in &policy.deny_read {
                if Path::new(d).is_dir() {
                    args.extend(["--tmpfs".into(), d.clone()]);
                } else if Path::new(d).is_file() {
                    args.extend(["--ro-bind".into(), "/dev/null".into(), d.clone()]);
                }
            }
            args.extend([
                "--bind".into(),
                sock_dir.to_string_lossy().into_owned(),
                sock_dir.to_string_lossy().into_owned(),
            ]);
            let inner = format!(
                "socat TCP-LISTEN:{proxy_port},bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:{} >/dev/null 2>&1 & sleep 0.1; exec /bin/sh -c {}",
                sh_quote(&sock.to_string_lossy()),
                sh_quote(command)
            );
            args.extend(["/bin/sh".into(), "-c".into(), inner]);
            env.push((
                "RANDOM_GATEWAY_SOCKET".into(),
                sock.to_string_lossy().into_owned(),
            ));
            SandboxedCommand {
                program: "bwrap".into(),
                args,
                env,
                enforcement,
            }
        }
        Enforcement::Container => {
            let sock_dir = std::env::temp_dir().join(format!("random-gw-{proxy_port}"));
            let sock = sock_dir.join("proxy.sock");
            let ws = workspace.to_string_lossy().into_owned();
            let sd = sock_dir.to_string_lossy().into_owned();
            let name = format!("random-sbx-{}", uuid::Uuid::new_v4().simple());
            let mut args: Vec<String> = vec![
                "run".into(),
                "--rm".into(),
                "--init".into(),
                "--name".into(),
                name.clone(),
                "--label".into(),
                "random.sandbox=1".into(),
                "--network".into(),
                "none".into(),
                "--cap-drop=ALL".into(),
                "--security-opt=no-new-privileges".into(),
                "--pids-limit".into(),
                "512".into(),
                "--memory".into(),
                "2g".into(),
                "--entrypoint".into(),
                "/bin/sh".into(),
                "-v".into(),
                format!("{ws}:{ws}:rw"),
                "-v".into(),
                format!("{sd}:{sd}:rw"),
                "-w".into(),
                ws.clone(),
                "-e".into(),
                "HOME=/tmp".into(),
            ];
            if let Some(user) = owner_of(workspace) {
                args.extend(["--user".into(), user]);
            }
            for (k, v) in &env {
                if k != "PATH" {
                    args.extend(["-e".into(), format!("{k}={v}")]);
                }
            }
            args.push(policy.container_image.clone());
            let inner = format!(
                "socat TCP-LISTEN:{proxy_port},bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:{} >/dev/null 2>&1 & sleep 0.1; exec /bin/sh -c {}",
                sh_quote(&sock.to_string_lossy()),
                sh_quote(command)
            );
            args.extend(["-c".into(), inner]);
            env.push((
                "RANDOM_GATEWAY_SOCKET".into(),
                sock.to_string_lossy().into_owned(),
            ));
            env.push(("RANDOM_CONTAINER_NAME".into(), name));
            SandboxedCommand {
                program: "docker".into(),
                args,
                env,
                enforcement,
            }
        }
        Enforcement::Advisory => {
            let (program, args) = if cfg!(windows) {
                (
                    "cmd".to_string(),
                    vec!["/C".to_string(), command.to_string()],
                )
            } else {
                (
                    "/bin/sh".to_string(),
                    vec!["-c".to_string(), command.to_string()],
                )
            };
            SandboxedCommand {
                program,
                args,
                env,
                enforcement,
            }
        }
    }
}

/// `uid:gid` owning the workspace, so files a container writes stay the person's.
#[cfg(unix)]
fn owner_of(p: &Path) -> Option<String> {
    use std::os::unix::fs::MetadataExt;
    std::fs::metadata(p)
        .ok()
        .map(|m| format!("{}:{}", m.uid(), m.gid()))
}

#[cfg(not(unix))]
fn owner_of(_p: &Path) -> Option<String> {
    None
}

/// Stop a sandbox container that outlived its command (time limit, interrupt).
fn remove_container(wrapped: &SandboxedCommand) {
    if let Some((_, name)) = wrapped
        .env
        .iter()
        .find(|(k, _)| k == "RANDOM_CONTAINER_NAME")
    {
        let _ = std::process::Command::new("docker")
            .args(["rm", "-f", name])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    }
}

/// Bridge a Unix socket (bubblewrap's or a container's view of the proxy) to the TCP proxy.
#[cfg(unix)]
pub async fn serve_unix_bridge(
    sock: PathBuf,
    proxy_port: u16,
) -> std::io::Result<tokio::task::JoinHandle<()>> {
    if let Some(parent) = sock.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let _ = std::fs::remove_file(&sock);
    let listener = tokio::net::UnixListener::bind(&sock)?;
    Ok(tokio::spawn(async move {
        while let Ok((mut inbound, _)) = listener.accept().await {
            tokio::spawn(async move {
                if let Ok(mut out) = TcpStream::connect(("127.0.0.1", proxy_port)).await {
                    let _ = tokio::io::copy_bidirectional(&mut inbound, &mut out).await;
                }
            });
        }
    }))
}

#[derive(Debug, Clone)]
pub struct ExecOutcome {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub enforcement: Enforcement,
    pub timed_out: bool,
}

/// Run one agent shell command through the gateway: session proxy + OS sandbox + timeout + output cap.
pub async fn run_sandboxed(
    gateway: &Gateway,
    session_id: &str,
    command: &str,
    workspace: &Path,
    policy: &EffectivePolicy,
    path_env: &str,
    cancel: Option<Arc<std::sync::atomic::AtomicBool>>,
) -> Result<ExecOutcome, String> {
    let port = gateway.proxy_port(session_id, policy).await?;
    let wrapped = wrap_command(command, workspace, policy, port, path_env);
    #[cfg(unix)]
    let bridge = if matches!(
        wrapped.enforcement,
        Enforcement::Bubblewrap | Enforcement::Container
    ) {
        let sock = std::env::temp_dir()
            .join(format!("random-gw-{port}"))
            .join("proxy.sock");
        Some(
            serve_unix_bridge(sock, port)
                .await
                .map_err(|e| format!("Could not start the sandbox network bridge: {e}"))?,
        )
    } else {
        None
    };
    let mut cmd = tokio::process::Command::new(&wrapped.program);
    cmd.args(&wrapped.args)
        .current_dir(workspace)
        .kill_on_drop(true)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    // Its own process group, so a timeout or Stop ends everything the command started.
    #[cfg(unix)]
    cmd.process_group(0);
    for (k, v) in &wrapped.env {
        cmd.env(k, v);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Could not start the command: {e}"))?;
    let pid = child.id();
    let spill = workspace
        .join(".random")
        .join("output")
        .join(format!("{}.log", uuid::Uuid::new_v4().simple()));
    let capture = Arc::new(std::sync::Mutex::new(Capture::new(
        policy.max_output_bytes,
        spill.clone(),
    )));
    let readers = [
        child
            .stdout
            .take()
            .map(|o| spawn_reader(o, capture.clone(), false)),
        child
            .stderr
            .take()
            .map(|e| spawn_reader(e, capture.clone(), true)),
    ];
    let timeout = Duration::from_secs(policy.timeout_secs);
    let cap2 = capture.clone();
    let runaway = async move {
        loop {
            tokio::time::sleep(Duration::from_millis(200)).await;
            if cap2
                .lock()
                .map(|c| c.total >= HARD_OUTPUT_CAP)
                .unwrap_or(false)
            {
                break;
            }
        }
    };
    let cancelled = async {
        loop {
            tokio::time::sleep(Duration::from_millis(150)).await;
            if cancel
                .as_ref()
                .is_some_and(|c| c.load(std::sync::atomic::Ordering::SeqCst))
            {
                break;
            }
        }
    };
    enum End {
        Exited(std::io::Result<std::process::ExitStatus>),
        TimedOut,
        Runaway,
        Cancelled,
    }
    let end = tokio::select! {
        r = tokio::time::timeout(timeout, child.wait()) => match r {
            Ok(status) => End::Exited(status),
            Err(_) => End::TimedOut,
        },
        _ = runaway => End::Runaway,
        _ = cancelled => End::Cancelled,
    };
    if !matches!(end, End::Exited(_)) {
        kill_group(pid);
        let _ = child.kill().await;
    }
    // Let the readers drain what is already in the pipes (bounded: the group is gone).
    for r in readers.into_iter().flatten() {
        let _ = tokio::time::timeout(Duration::from_secs(2), r).await;
    }
    #[cfg(unix)]
    if let Some(b) = bridge {
        b.abort();
    }
    if !matches!(end, End::Exited(Ok(_))) {
        remove_container(&wrapped);
    }
    let (stdout, mut stderr) = capture
        .lock()
        .map(|mut c| c.finish(workspace))
        .unwrap_or_default();
    match end {
        End::Cancelled => Err("Interrupted by user.".into()),
        End::Exited(Err(e)) => Err(format!("Command failed to run: {e}")),
        End::Exited(Ok(status)) => Ok(ExecOutcome {
            exit_code: status.code().unwrap_or(-1),
            stdout,
            stderr,
            enforcement: wrapped.enforcement,
            timed_out: false,
        }),
        End::TimedOut | End::Runaway => {
            let why = if matches!(end, End::TimedOut) {
                format!(
                    "Command stopped after {}s (gateway time limit); the output so far is above.",
                    policy.timeout_secs
                )
            } else {
                format!(
                    "Command stopped: it printed more than {} MB. The output so far is above.",
                    HARD_OUTPUT_CAP / (1024 * 1024)
                )
            };
            if !stderr.is_empty() {
                stderr.push('\n');
            }
            stderr.push_str(&why);
            Ok(ExecOutcome {
                exit_code: -1,
                stdout,
                stderr,
                enforcement: wrapped.enforcement,
                timed_out: true,
            })
        }
    }
}

/// A command that prints more than this is stopped (it would only fill memory and the disk).
pub const HARD_OUTPUT_CAP: usize = 64 * 1024 * 1024;

/// What a command printed, kept small: the start and the end of each stream for the model, everything (up to the
/// hard cap) in a spill file the model can `read` when the middle was cut.
struct Capture {
    max: usize,
    out: Stream,
    err: Stream,
    total: usize,
    spill_path: PathBuf,
    spill: Option<std::fs::File>,
    spilled: bool,
}

#[derive(Default)]
struct Stream {
    head: Vec<u8>,
    tail: std::collections::VecDeque<u8>,
    seen: usize,
}

impl Stream {
    fn push(&mut self, bytes: &[u8], keep: usize) {
        let half = keep / 2;
        for &b in bytes {
            if self.head.len() < half {
                self.head.push(b);
            } else {
                if self.tail.len() == half {
                    self.tail.pop_front();
                }
                self.tail.push_back(b);
            }
        }
        self.seen += bytes.len();
    }

    fn text(&self, keep: usize, spill: Option<&str>) -> String {
        let mut all = self.head.clone();
        let cut = self.seen.saturating_sub(self.head.len() + self.tail.len());
        if cut > 0 {
            let note = match spill {
                Some(p) => format!(
                    "\n… [{cut} bytes cut by the gateway output cap; the whole output is in {p}] …\n"
                ),
                None => format!("\n… [{cut} bytes cut by the gateway output cap] …\n"),
            };
            all.extend_from_slice(note.as_bytes());
        }
        all.extend(self.tail.iter());
        let _ = keep;
        String::from_utf8_lossy(&all).into_owned()
    }
}

impl Capture {
    fn new(max: usize, spill_path: PathBuf) -> Self {
        Self {
            max,
            out: Stream::default(),
            err: Stream::default(),
            total: 0,
            spill_path,
            spill: None,
            spilled: false,
        }
    }

    fn push(&mut self, bytes: &[u8], is_err: bool) {
        use std::io::Write;
        self.total += bytes.len();
        let max = self.max;
        if is_err {
            self.err.push(bytes, max / 2);
        } else {
            self.out.push(bytes, max);
        }
        // Everything goes to the spill file too, until the hard cap; it is kept only if something was cut.
        if self.total <= HARD_OUTPUT_CAP {
            if self.spill.is_none() && !self.spilled {
                self.spilled = true;
                if let Some(dir) = self.spill_path.parent() {
                    let _ = std::fs::create_dir_all(dir);
                    // The folder ignores itself, so these logs never show up in the project's git status.
                    let ignore = dir.join(".gitignore");
                    if !ignore.exists() {
                        let _ = std::fs::write(&ignore, "*\n");
                    }
                }
                self.spill = std::fs::File::create(&self.spill_path).ok();
            }
            if let Some(f) = self.spill.as_mut() {
                let _ = f.write_all(bytes);
            }
        }
    }

    fn finish(&mut self, workspace: &Path) -> (String, String) {
        self.spill = None;
        let cut = self.out.seen > self.max || self.err.seen > self.max / 2;
        let rel = if cut {
            self.spill_path
                .strip_prefix(workspace)
                .ok()
                .map(|p| p.to_string_lossy().replace('\\', "/"))
        } else {
            let _ = std::fs::remove_file(&self.spill_path);
            None
        };
        (
            self.out.text(self.max, rel.as_deref()),
            self.err.text(self.max / 2, rel.as_deref()),
        )
    }
}

fn spawn_reader<R: tokio::io::AsyncRead + Unpin + Send + 'static>(
    mut pipe: R,
    capture: Arc<std::sync::Mutex<Capture>>,
    is_err: bool,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        use tokio::io::AsyncReadExt;
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            match pipe.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if let Ok(mut c) = capture.lock() {
                        c.push(&buf[..n], is_err);
                    }
                }
            }
        }
    })
}

/// Run a plain command (not an agent's: no sandbox) with the same output caps, process-group kill and timeout.
/// Returns stdout, stderr, the exit code (-1 when stopped) and whether it was stopped.
pub async fn run_capped(
    mut cmd: tokio::process::Command,
    timeout: Duration,
    keep_bytes: usize,
) -> Result<(String, String, i32, bool), String> {
    cmd.kill_on_drop(true)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(unix)]
    cmd.process_group(0);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to run command: {e}"))?;
    let pid = child.id();
    let tmp = std::env::temp_dir();
    let capture = Arc::new(std::sync::Mutex::new(Capture::new(
        keep_bytes,
        tmp.join(format!(
            "random-shell-{}.log",
            uuid::Uuid::new_v4().simple()
        )),
    )));
    let readers = [
        child
            .stdout
            .take()
            .map(|o| spawn_reader(o, capture.clone(), false)),
        child
            .stderr
            .take()
            .map(|e| spawn_reader(e, capture.clone(), true)),
    ];
    let cap2 = capture.clone();
    let runaway = async move {
        loop {
            tokio::time::sleep(Duration::from_millis(200)).await;
            if cap2
                .lock()
                .map(|c| c.total >= HARD_OUTPUT_CAP)
                .unwrap_or(false)
            {
                break;
            }
        }
    };
    let status = tokio::select! {
        r = tokio::time::timeout(timeout, child.wait()) => r.ok(),
        _ = runaway => None,
    };
    if status.is_none() {
        kill_group(pid);
        let _ = child.kill().await;
    }
    for r in readers.into_iter().flatten() {
        let _ = tokio::time::timeout(Duration::from_secs(2), r).await;
    }
    let (out, err) = capture
        .lock()
        .map(|mut c| c.finish(&tmp))
        .unwrap_or_default();
    match status {
        Some(Ok(st)) => Ok((out, err, st.code().unwrap_or(-1), false)),
        Some(Err(e)) => Err(format!("Failed to run command: {e}")),
        None => Ok((out, err, -1, true)),
    }
}

/// End the command and everything it started (its process group).
fn kill_group(pid: Option<u32>) {
    #[cfg(unix)]
    if let Some(pid) = pid {
        let _ = std::process::Command::new("kill")
            .args(["-KILL", "--", &format!("-{pid}")])
            .output();
    }
    #[cfg(not(unix))]
    let _ = pid;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn home() -> PathBuf {
        PathBuf::from("/home/u")
    }

    #[test]
    fn shared_gateway_file_in_the_repo_parses() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../gateway/gateway.json");
        if std::env::var("RANDOM_WRITE_GATEWAY").is_ok() {
            let text = serde_json::to_string_pretty(&GatewayConfig::default()).unwrap();
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, format!("{text}\n")).unwrap();
        }
        let text = std::fs::read_to_string(&path).expect("gateway/gateway.json");
        let cfg: GatewayConfig = serde_json::from_str(&text).expect("valid gateway file");
        assert!(
            cfg.projects.is_empty(),
            "per-machine grants never go in the repo"
        );
        assert_ne!(cfg.exec.sandbox, SandboxMode::Off);
    }

    #[test]
    fn container_mode_has_no_network_and_only_the_workspace() {
        let ws = std::env::temp_dir();
        let mut cfg = GatewayConfig::default();
        cfg.exec.sandbox = SandboxMode::Container;
        let pol = cfg.effective(None, &ws, &home(), false);
        assert_eq!(pol.sandbox, SandboxMode::Container);
        assert_eq!(pol.container_image, DEFAULT_CONTAINER_IMAGE);
        let w = wrap_for(
            Enforcement::Container,
            "echo hi",
            &ws,
            &pol,
            4242,
            "/usr/bin",
        );
        assert_eq!(w.program, "docker");
        let a = w.args.join(" ");
        assert!(a.contains("--network none"));
        assert!(a.contains("--cap-drop=ALL"));
        let wss = ws.to_string_lossy();
        assert!(a.contains(&format!("{wss}:{wss}:rw")));
        assert!(a.contains("HTTPS_PROXY=http://127.0.0.1:4242"));
        assert!(!a.contains("PATH=/usr/bin"));
        assert!(w.args.last().unwrap().contains("exec /bin/sh -c 'echo hi'"));
        assert!(w.env.iter().any(|(k, _)| k == "RANDOM_CONTAINER_NAME"));
    }

    #[test]
    fn a_project_can_ask_for_containers_but_not_weaker() {
        let ws = Path::new("/w");
        let mut project = GatewayConfig::default();
        project.exec.sandbox = SandboxMode::Container;
        let pol = GatewayConfig::default().effective(Some(&project), ws, &home(), false);
        assert_eq!(pol.sandbox, SandboxMode::Container);
        let mut global = GatewayConfig::default();
        global.exec.sandbox = SandboxMode::Container;
        let mut weak = GatewayConfig::default();
        weak.exec.sandbox = SandboxMode::Off;
        assert_eq!(
            global.effective(Some(&weak), ws, &home(), false).sandbox,
            SandboxMode::Container
        );
    }

    #[test]
    fn host_patterns_match_exact_wildcard_and_port() {
        assert!(host_matches("github.com", "github.com", 443));
        assert!(host_matches("github.com", "GitHub.com.", 443));
        assert!(!host_matches("github.com", "evil-github.com", 443));
        assert!(!host_matches("github.com", "api.github.com", 443));
        assert!(host_matches("*.github.com", "api.github.com", 443));
        assert!(!host_matches("*.github.com", "github.com", 443));
        assert!(host_matches(
            "api.example.com:8443",
            "api.example.com",
            8443
        ));
        assert!(!host_matches(
            "api.example.com:8443",
            "api.example.com",
            443
        ));
        assert!(host_matches("*", "anything.io", 80));
    }

    #[test]
    fn allowlist_blocks_unknown_hosts_and_always_allows_loopback() {
        let pol = GatewayConfig::default().effective(None, Path::new("/ws"), &home(), false);
        assert!(pol.decide("registry.npmjs.org", 443).is_ok());
        assert!(pol.decide("exfil.attacker.net", 443).is_err());
        assert!(pol.decide("localhost", 5173).is_ok());
        assert!(pol.decide("127.0.0.1", 8080).is_ok());
        assert!(pol.decide("[::1]", 3000).is_ok());
    }

    #[test]
    fn subagents_get_the_stricter_network_mode() {
        let pol = GatewayConfig::default().effective(None, Path::new("/ws"), &home(), true);
        assert_eq!(pol.mode, NetMode::Deny);
        assert!(pol.decide("registry.npmjs.org", 443).is_err());
        assert!(pol.decide("localhost", 3000).is_ok());
    }

    #[test]
    fn project_file_can_only_tighten() {
        let global = GatewayConfig::default();
        let mut project = GatewayConfig::default();
        project.network.mode = NetMode::Open; // tries to loosen
        project.network.allow = vec!["github.com".into(), "evil.example".into()];
        project.network.deny = vec!["raw.githubusercontent.com".into()];
        project.exec.sandbox = SandboxMode::Off; // tries to turn the sandbox off
        project.exec.timeout_secs = 9999;
        let pol = global.effective(Some(&project), Path::new("/ws"), &home(), false);
        assert_eq!(pol.mode, NetMode::Allowlist);
        assert_eq!(pol.allow, vec!["github.com".to_string()]);
        assert!(pol.decide("evil.example", 443).is_err());
        assert!(pol.decide("raw.githubusercontent.com", 443).is_err());
        assert_eq!(pol.sandbox, SandboxMode::Os);
        assert_eq!(pol.timeout_secs, 120);
    }

    #[test]
    fn project_grants_widen_only_their_own_project() {
        let mut global = GatewayConfig::default();
        global.projects.insert(
            "/ws/a".into(),
            ProjectGrant {
                allow: vec!["api.stripe.com".into()],
            },
        );
        let a = global.effective(None, Path::new("/ws/a"), &home(), false);
        let b = global.effective(None, Path::new("/ws/b"), &home(), false);
        assert!(a.decide("api.stripe.com", 443).is_ok());
        assert!(b.decide("api.stripe.com", 443).is_err());
    }

    #[test]
    fn protected_paths_cover_gateway_state() {
        let ws = Path::new("/ws");
        assert!(is_protected_path(ws, &ws.join(".random/gateway.json")));
        assert!(is_protected_path(ws, &ws.join(".random/checkpoints/x")));
        assert!(is_protected_path(ws, &ws.join(".git/hooks/pre-commit")));
        assert!(!is_protected_path(ws, &ws.join("src/main.rs")));
        assert!(!is_protected_path(ws, &ws.join(".random/memory/a.md")));
    }

    #[test]
    fn seatbelt_profile_limits_network_writes_and_secret_reads() {
        let pol = GatewayConfig::default().effective(None, Path::new("/ws"), &home(), false);
        let prof = seatbelt_profile(&pol, Path::new("/ws"), &["/private/tmp".into()]);
        assert!(prof.contains("(deny network*)"));
        assert!(prof.contains("localhost:*"));
        assert!(prof.contains("mDNSResponder"));
        assert!(prof.contains("(subpath \"/ws\")"));
        assert!(prof.contains("(subpath \"/home/u/.ssh\")"));
        assert!(prof.contains(".random/gateway.json"));
    }

    #[test]
    fn capture_keeps_head_and_tail_and_spills_the_whole_output() {
        let ws = std::env::temp_dir().join(format!("random-cap-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&ws);
        std::fs::create_dir_all(&ws).unwrap();
        let spill = ws.join(".random").join("output").join("x.log");
        let mut c = Capture::new(4096, spill.clone());
        c.push("a".repeat(10_000).as_bytes(), false);
        c.push(b"TAIL-ERROR", false);
        c.push(b"warning", true);
        let (out, err) = c.finish(&ws);
        assert!(out.len() < 4400, "{}", out.len());
        assert!(out.starts_with("aaaa") && out.ends_with("TAIL-ERROR"));
        assert!(out.contains(".random/output/x.log"), "{out}");
        assert_eq!(err, "warning");
        assert_eq!(std::fs::read(&spill).unwrap().len(), 10_000 + 10 + 7);
        // Nothing cut: no spill file is kept.
        let spill2 = ws.join(".random").join("output").join("y.log");
        let mut small = Capture::new(4096, spill2.clone());
        small.push(b"ok", false);
        assert_eq!(small.finish(&ws).0, "ok");
        assert!(!spill2.exists());
        let _ = std::fs::remove_dir_all(&ws);
    }

    #[test]
    fn parses_connect_and_absolute_targets() {
        assert_eq!(
            target_of("CONNECT", "registry.npmjs.org:443"),
            Some(("registry.npmjs.org".into(), 443))
        );
        assert_eq!(
            target_of("GET", "http://example.com/x"),
            Some(("example.com".into(), 80))
        );
        assert_eq!(target_of("GET", "/relative"), None);
    }

    #[tokio::test]
    async fn proxy_refuses_blocked_hosts_with_403_and_records_it() {
        let gw = Gateway::new(
            std::env::temp_dir().join(format!("random-gw-test-{}", std::process::id())),
        );
        let pol = GatewayConfig::default().effective(None, Path::new("/ws"), gw.home(), false);
        let port = match gw.proxy_port("s1", &pol).await {
            Ok(p) => p,
            // Sandboxed CI shells can forbid binding local ports; the policy tests above still cover decisions.
            Err(e) if e.contains("not permitted") => {
                eprintln!("skipped: {e}");
                return;
            }
            Err(e) => panic!("{e}"),
        };
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(
            b"CONNECT exfil.attacker.net:443 HTTP/1.1\r\nHost: exfil.attacker.net:443\r\n\r\n",
        )
        .await
        .unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).await.unwrap();
        assert!(out.starts_with("HTTP/1.1 403"), "{out}");
        assert!(out.contains("X-Random-Gateway: blocked"));
        let rec = gw.recent();
        assert_eq!(rec.len(), 1);
        assert!(!rec[0].allowed);
        assert_eq!(rec[0].host, "exfil.attacker.net");
        let _ = std::fs::remove_dir_all(gw.home());
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn a_slow_or_runaway_command_is_stopped_and_keeps_what_it_printed() {
        let base = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("gw-test");
        let ws = base.join(format!("cap-{}", std::process::id()));
        std::fs::create_dir_all(&ws).unwrap();
        let home = base.join(format!("cap-home-{}", std::process::id()));
        let gw = Gateway::new(home.clone());
        let mut pol = gw.policy_for(&ws, false);
        pol.timeout_secs = 1;
        let started = std::time::Instant::now();
        let out = match run_sandboxed(
            &gw,
            "s1",
            "echo started; sleep 30",
            &ws,
            &pol,
            "/usr/bin:/bin",
            None,
        )
        .await
        {
            Ok(o) => o,
            Err(e) if e.contains("not permitted") => return eprintln!("skipped: {e}"),
            Err(e) => panic!("{e}"),
        };
        if out.stderr.contains("sandbox_apply") {
            return eprintln!("skipped: nested sandbox");
        }
        assert!(out.timed_out);
        assert!(out.stdout.contains("started"), "{}", out.stdout);
        assert!(out.stderr.contains("time limit"), "{}", out.stderr);
        assert!(started.elapsed() < Duration::from_secs(10));
        // Endless output: stopped at the hard cap, the model sees a small head and tail.
        pol.timeout_secs = 60;
        let out = run_sandboxed(&gw, "s1", "yes", &ws, &pol, "/usr/bin:/bin", None)
            .await
            .unwrap();
        assert!(out.timed_out);
        assert!(out.stdout.len() < pol.max_output_bytes + 1024);
        assert!(out.stderr.contains("printed more than"), "{}", out.stderr);
        let _ = std::fs::remove_dir_all(&ws);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn seatbelt_blocks_direct_network_and_outside_writes() {
        // Outside the temp folders, which the policy lets commands write.
        let base = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("gw-test");
        let ws = base.join(format!("ws-{}", std::process::id()));
        std::fs::create_dir_all(&ws).unwrap();
        let home = base.join(format!("home-{}", std::process::id()));
        let gw = Gateway::new(home.clone());
        let pol = gw.policy_for(&ws, false);
        let outside = home.join("outside.txt");
        std::fs::create_dir_all(home.join(".ssh")).unwrap();
        let secret = home.join(".ssh").join("config");
        std::fs::write(&secret, "Host x").unwrap();
        let cmd = format!(
            "echo inside > inside.txt; echo outside > {} 2>/dev/null; \
             curl -s --noproxy '*' -m 3 https://1.1.1.1 -o /dev/null && echo NETOK || echo NETBLOCKED; \
             cat {} >/dev/null 2>&1 && echo SECRETREAD || echo SECRETBLOCKED",
            outside.display(),
            secret.display()
        );
        let out = match run_sandboxed(&gw, "s1", &cmd, &ws, &pol, "/usr/bin:/bin", None).await {
            Ok(o) => o,
            Err(e) if e.contains("not permitted") => {
                eprintln!("skipped: {e}");
                return;
            }
            Err(e) => panic!("{e}"),
        };
        // Nested sandboxes (an agent shell that is itself sandboxed) refuse sandbox_apply; nothing to assert then.
        if out.stderr.contains("sandbox_apply") {
            eprintln!("skipped: nested sandbox");
            return;
        }
        assert_eq!(out.enforcement, Enforcement::Seatbelt);
        assert!(ws.join("inside.txt").exists());
        assert!(
            !outside.exists(),
            "write outside the workspace must be blocked"
        );
        assert!(
            out.stdout.contains("NETBLOCKED"),
            "direct network must be blocked: {}",
            out.stdout
        );
        assert!(
            !out.stdout.contains("SECRETREAD"),
            "secret paths must not be readable"
        );
        let _ = std::fs::remove_dir_all(&ws);
        let _ = std::fs::remove_dir_all(&home);
    }
}
