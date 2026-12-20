//! A project's dev servers, run and watched by the app (not typed into a terminal).
//!
//! **Where they are kept:** `<project>/.claude/launch.json`, the file and format Claude Code uses
//! (`{ "version": "0.0.1", "configurations": [{ "name", "runtimeExecutable", "runtimeArgs", "port", "cwd", "env",
//! "url" }] }`), so a server set up in either app runs in both, and any other tool can read plain JSON.
//!
//! **What is found without being set up** ([`detect`]): `package.json` scripts (dev, start, serve, preview,
//! storybook; npm/pnpm/yarn/bun from the lockfile), Django (`manage.py`), FastAPI and Flask apps, `Procfile` web
//! lines, VS Code background tasks, and a plain `index.html` site; in the folder and one level down (monorepos).
//!
//! **Running one** ([`DevServers::start`]): a free port (the saved one, or the next free one when it is taken),
//! given as `PORT` and as `$PORT` in the command; the process runs in its own process group (stopping it stops its
//! children too); its output is kept (the last 2,000 lines); it is "running" once it accepts connections on its
//! port, or on the address it prints (`Local: http://localhost:5173/`), within 90 s. Every change is sent to the
//! window as a `dev-server` event. All servers stop when the app quits.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, BufReader};

const LOG_LINES: usize = 2000;
const READY_TIMEOUT: Duration = Duration::from_secs(90);
pub const LAUNCH_FILE: &str = ".claude/launch.json";

/// One saved server, in Claude Code's launch.json shape.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ServerConfig {
    pub name: String,
    #[serde(default)]
    pub runtime_executable: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub runtime_args: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    /// Folder to run in, relative to the project (default: the project).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub env: HashMap<String, String>,
    /// Address to open, when it is not `http://localhost:<port>`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

impl ServerConfig {
    /// The command line as a person reads it.
    pub fn command_line(&self) -> String {
        std::iter::once(self.runtime_executable.as_str())
            .chain(self.runtime_args.iter().map(String::as_str))
            .filter(|s| !s.is_empty())
            .map(quote_arg)
            .collect::<Vec<_>>()
            .join(" ")
    }

    /// What a person reads: the typed line for a shell command (`sh -c '…'`), the command line otherwise.
    pub fn display(&self) -> String {
        match (
            self.runtime_executable.as_str(),
            self.runtime_args.as_slice(),
        ) {
            ("sh" | "cmd", [flag, line]) if flag == "-c" || flag == "/C" => line.clone(),
            _ => self.command_line(),
        }
    }

    /// A config from a typed command line. A plain one (`npm run dev`, `uvicorn main:app --port $PORT`) is split
    /// into the program and its arguments, as launch.json keeps them; one that uses the shell (`;`, `&&`, `|`,
    /// redirects, `$(…)`) is kept whole and run by the shell (`sh -c`, or `cmd /C` on Windows).
    pub fn from_command(name: &str, command: &str, port: Option<u16>) -> Self {
        let line = command.trim();
        let (exe, args) = match split_plain(line) {
            _ if line.is_empty() => (String::new(), Vec::new()),
            Some(mut words) if !words.is_empty() => {
                let exe = words.remove(0);
                (exe, words)
            }
            _ if cfg!(windows) => ("cmd".to_string(), vec!["/C".to_string(), line.to_string()]),
            _ => ("sh".to_string(), vec!["-c".to_string(), line.to_string()]),
        };
        Self {
            name: name.trim().to_string(),
            runtime_executable: exe,
            runtime_args: args,
            port,
            ..Default::default()
        }
    }
}

/// Split a command line on spaces, honouring quotes; `None` when it needs a shell (operators, `$(…)`, globs) or
/// its quotes do not close. `$PORT` / `${PORT}` stay as they are (filled in before the run).
fn split_plain(line: &str) -> Option<Vec<String>> {
    let stripped = line.replace("${PORT}", "").replace("$PORT", "");
    if stripped.chars().any(|c| ";&|<>`$*?(){}\\\n".contains(c)) {
        return None;
    }
    let mut words = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut started = false;
    for c in line.chars() {
        match (quote, c) {
            (Some(q), c) if c == q => quote = None,
            (Some(_), c) => cur.push(c),
            (None, '\'' | '"') => {
                quote = Some(c);
                started = true;
            }
            (None, c) if c.is_whitespace() => {
                if started || !cur.is_empty() {
                    words.push(std::mem::take(&mut cur));
                    started = false;
                }
            }
            (None, c) => cur.push(c),
        }
    }
    if quote.is_some() {
        return None;
    }
    if started || !cur.is_empty() {
        words.push(cur);
    }
    Some(words)
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct LaunchFile {
    #[serde(default = "launch_version")]
    version: String,
    #[serde(default)]
    configurations: Vec<ServerConfig>,
    /// Anything else in the file is kept as it was.
    #[serde(flatten)]
    rest: serde_json::Map<String, Value>,
}

fn launch_version() -> String {
    "0.0.1".into()
}

/// Quote an argument for a POSIX shell when it needs it (`$PORT` stays expandable).
fn quote_arg(a: &str) -> String {
    if !a.is_empty()
        && a.chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_./:=@%+,$".contains(c))
    {
        a.to_string()
    } else {
        format!("'{}'", a.replace('\'', r"'\''"))
    }
}

fn launch_path(project: &Path) -> PathBuf {
    project.join(LAUNCH_FILE)
}

/// The project's saved servers (none when the file is missing). A file that is not valid JSON is an error, so it
/// is never overwritten by mistake.
pub fn load(project: &Path) -> Result<Vec<ServerConfig>, String> {
    Ok(read_launch(project)?.configurations)
}

fn read_launch(project: &Path) -> Result<LaunchFile, String> {
    let path = launch_path(project);
    match std::fs::read_to_string(&path) {
        Ok(raw) => serde_json::from_str(&raw).map_err(|e| {
            format!(
                "{} is not valid JSON ({e}). Fix or remove it first.",
                path.display()
            )
        }),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(LaunchFile {
            version: launch_version(),
            ..Default::default()
        }),
        Err(e) => Err(format!("Could not read {}: {e}", path.display())),
    }
}

/// Add or replace one server by name, keeping the rest of the file.
pub fn save_one(project: &Path, mut config: ServerConfig) -> Result<Vec<ServerConfig>, String> {
    // A whole typed line in `runtimeExecutable` (the window's form sends it so) is split as launch.json keeps it.
    if config.runtime_args.is_empty()
        && config
            .runtime_executable
            .trim()
            .contains(char::is_whitespace)
    {
        let split =
            ServerConfig::from_command(&config.name, &config.runtime_executable, config.port);
        config.runtime_executable = split.runtime_executable;
        config.runtime_args = split.runtime_args;
    }
    validate(&config)?;
    let mut file = read_launch(project)?;
    match file
        .configurations
        .iter_mut()
        .find(|c| c.name == config.name)
    {
        Some(c) => *c = config,
        None => file.configurations.push(config),
    }
    write_launch(project, &file)?;
    Ok(file.configurations)
}

pub fn remove_one(project: &Path, name: &str) -> Result<Vec<ServerConfig>, String> {
    let mut file = read_launch(project)?;
    let before = file.configurations.len();
    file.configurations.retain(|c| c.name != name);
    if file.configurations.len() != before {
        write_launch(project, &file)?;
    }
    Ok(file.configurations)
}

fn write_launch(project: &Path, file: &LaunchFile) -> Result<(), String> {
    let path = launch_path(project);
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)
            .map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
    }
    let raw = serde_json::to_string_pretty(file).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, format!("{raw}\n"))
        .and_then(|()| std::fs::rename(&tmp, &path))
        .map_err(|e| format!("Could not save {}: {e}", path.display()))
}

fn validate(c: &ServerConfig) -> Result<(), String> {
    if c.name.trim().is_empty() || c.name.len() > 80 {
        return Err("Give the server a name (up to 80 characters).".into());
    }
    if c.runtime_executable.trim().is_empty() {
        return Err("Give the command that starts the server, for example `npm run dev`.".into());
    }
    if let Some(cwd) = &c.cwd
        && (Path::new(cwd).is_absolute() || cwd.split(['/', '\\']).any(|p| p == ".."))
    {
        return Err(
            "The server's folder must be inside the project (no absolute path, no `..`).".into(),
        );
    }
    Ok(())
}

// ------------------------------------------------------------------------------------------------ detection

/// A server found in the project's files, not saved yet.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Detected {
    pub config: ServerConfig,
    /// Where it was found ("package.json script dev", "manage.py", …).
    pub source: String,
}

pub fn detect(project: &Path) -> Vec<Detected> {
    let mut seen_py = std::collections::HashSet::new();
    let mut out = detect_in(project, None, project, &mut seen_py);
    // One level down: monorepos and an app in a sub-folder (app/, web/, frontend/…).
    if let Ok(rd) = std::fs::read_dir(project) {
        let mut subs: Vec<PathBuf> = rd
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.is_dir())
            .filter(|p| {
                let n = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
                !n.starts_with('.')
                    && !matches!(
                        n,
                        "node_modules" | "target" | "dist" | "build" | "venv" | "__pycache__"
                    )
            })
            .collect();
        subs.sort();
        for sub in subs.into_iter().take(40) {
            let rel = sub
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("")
                .to_string();
            out.extend(detect_in(&sub, Some(&rel), project, &mut seen_py));
        }
    }
    // Names stay unique: a clash gets its folder in front.
    let mut seen = std::collections::HashSet::new();
    out.retain(|d| seen.insert(d.config.name.clone()));
    out
}

fn detect_in(
    dir: &Path,
    rel: Option<&str>,
    project: &Path,
    seen_py: &mut std::collections::HashSet<PathBuf>,
) -> Vec<Detected> {
    let mut found = Vec::new();
    let named = |base: &str| match rel {
        Some(r) => format!("{r} {base}"),
        None => base.to_string(),
    };
    let with_cwd = |mut c: ServerConfig| {
        c.cwd = rel.map(str::to_string);
        c
    };

    // package.json scripts.
    if let Some(pkg) = std::fs::read_to_string(dir.join("package.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
    {
        let runner = if dir.join("pnpm-lock.yaml").exists() {
            "pnpm"
        } else if dir.join("yarn.lock").exists() {
            "yarn"
        } else if dir.join("bun.lockb").exists() || dir.join("bun.lock").exists() {
            "bun"
        } else {
            "npm"
        };
        if let Some(scripts) = pkg.get("scripts").and_then(Value::as_object) {
            for script in ["dev", "start", "serve", "preview", "storybook"] {
                let Some(body) = scripts.get(script).and_then(Value::as_str) else {
                    continue;
                };
                // A start script that only builds or runs a CLI once is not a server.
                if script == "start" && scripts.contains_key("dev") {
                    continue;
                }
                // `run <script>` works the same with npm, pnpm, yarn and bun.
                let args: Vec<String> = vec!["run".into(), script.into()];
                found.push(Detected {
                    config: with_cwd(ServerConfig {
                        name: named(script),
                        runtime_executable: runner.into(),
                        runtime_args: args,
                        port: Some(guess_node_port(body)),
                        ..Default::default()
                    }),
                    source: format!("package.json script \"{script}\": {body}"),
                });
            }
        }
    }

    // A Python package inside the root project (`app/__init__.py`) is imported from the root, not run as its own folder.
    let is_sub_package = rel.is_some() && dir.join("__init__.py").is_file();
    let python = python_for(dir, rel, project);
    // Django.
    if !is_sub_package && dir.join("manage.py").is_file() {
        found.push(Detected {
            config: with_cwd(ServerConfig {
                name: named("django"),
                runtime_executable: python.clone(),
                runtime_args: vec![
                    "manage.py".into(),
                    "runserver".into(),
                    "127.0.0.1:$PORT".into(),
                ],
                port: Some(8000),
                ..Default::default()
            }),
            source: "manage.py".into(),
        });
    }
    // FastAPI / Flask apps by their usual files.
    if !is_sub_package {
        for file in [
            "main.py",
            "app.py",
            "server.py",
            "app/main.py",
            "app/app.py",
            "src/main.py",
        ] {
            let full = dir.join(file);
            if seen_py.contains(&full) {
                continue;
            }
            let Ok(body) = std::fs::read_to_string(&full) else {
                continue;
            };
            let module = file.trim_end_matches(".py").replace('/', ".");
            if body.contains("FastAPI(") {
                seen_py.insert(full);
                let var = assigned_var(&body, "FastAPI(").unwrap_or_else(|| "app".into());
                found.push(Detected {
                    config: with_cwd(ServerConfig {
                        name: named("api"),
                        runtime_executable: python.clone(),
                        runtime_args: vec![
                            "-m".into(),
                            "uvicorn".into(),
                            format!("{module}:{var}"),
                            "--reload".into(),
                            "--port".into(),
                            "$PORT".into(),
                        ],
                        port: Some(8000),
                        ..Default::default()
                    }),
                    source: format!("FastAPI app in {file}"),
                });
                break;
            }
            if body.contains("Flask(") {
                seen_py.insert(full);
                found.push(Detected {
                    config: with_cwd(ServerConfig {
                        name: named("flask"),
                        runtime_executable: python.clone(),
                        runtime_args: vec![
                            "-m".into(),
                            "flask".into(),
                            "--app".into(),
                            module,
                            "run".into(),
                            "--port".into(),
                            "$PORT".into(),
                        ],
                        port: Some(5000),
                        ..Default::default()
                    }),
                    source: format!("Flask app in {file}"),
                });
                break;
            }
        }
    }
    // Procfile (Heroku, foreman, honcho, overmind): web lines.
    if let Ok(body) = std::fs::read_to_string(dir.join("Procfile")) {
        for line in body.lines() {
            if let Some((kind, cmd)) = line.split_once(':')
                && kind.trim() == "web"
                && !cmd.trim().is_empty()
            {
                found.push(Detected {
                    config: with_cwd(ServerConfig::from_command(&named("web"), cmd, Some(5000))),
                    source: "Procfile web".into(),
                });
            }
        }
    }
    // VS Code background tasks (the ones that keep running: watch / serve).
    if let Some(tasks) = std::fs::read_to_string(dir.join(".vscode/tasks.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&strip_json_comments(&raw)).ok())
        .and_then(|v| v.get("tasks").and_then(Value::as_array).cloned())
    {
        for t in tasks {
            let background = t
                .get("isBackground")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let (Some(label), Some(cmd)) = (
                t.get("label").and_then(Value::as_str),
                t.get("command").and_then(Value::as_str),
            ) else {
                continue;
            };
            if !background {
                continue;
            }
            let mut line = cmd.to_string();
            for a in t
                .get("args")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                if let Some(a) = a.as_str() {
                    line.push(' ');
                    line.push_str(&quote_arg(a));
                }
            }
            found.push(Detected {
                config: with_cwd(ServerConfig::from_command(&named(label), &line, None)),
                source: format!("VS Code task \"{label}\""),
            });
        }
    }
    // A plain static site.
    if found.is_empty() && dir.join("index.html").is_file() && !dir.join("package.json").exists() {
        found.push(Detected {
            config: with_cwd(ServerConfig {
                name: named("site"),
                runtime_executable: if cfg!(windows) {
                    "python".into()
                } else {
                    "python3".into()
                },
                runtime_args: vec!["-m".into(), "http.server".into(), "$PORT".into()],
                port: Some(8000),
                ..Default::default()
            }),
            source: "index.html".into(),
        });
    }
    found
}

/// The project's own Python when it has a virtual environment (or the root project's `.venv` for a sub-folder).
fn python_for(dir: &Path, rel: Option<&str>, project: &Path) -> String {
    for venv in [".venv", "venv", "env"] {
        let unix = dir.join(venv).join("bin").join("python");
        if unix.is_file() {
            return format!("{venv}/bin/python");
        }
        let win = dir.join(venv).join("Scripts").join("python.exe");
        if win.is_file() {
            return format!("{venv}\\Scripts\\python.exe");
        }
    }
    if rel.is_some() {
        for venv in [".venv", "venv", "env"] {
            let unix = project.join(venv).join("bin").join("python");
            if unix.is_file() {
                return format!("../{venv}/bin/python");
            }
            let win = project.join(venv).join("Scripts").join("python.exe");
            if win.is_file() {
                return format!("..\\{venv}\\Scripts\\python.exe");
            }
        }
    }
    if cfg!(windows) {
        "python".into()
    } else {
        "python3".into()
    }
}

/// `app = FastAPI(` → `app`.
fn assigned_var(body: &str, call: &str) -> Option<String> {
    body.lines().find_map(|l| {
        let (lhs, rhs) = l.split_once('=')?;
        let name = lhs.trim();
        (rhs.trim_start().starts_with(call)
            && !name.is_empty()
            && name.chars().all(|c| c.is_alphanumeric() || c == '_'))
        .then(|| name.to_string())
    })
}

fn guess_node_port(script: &str) -> u16 {
    let s = script.to_ascii_lowercase();
    if let Some(p) = regex::Regex::new(r"(?:--port[ =]|-p\s+)(\d{2,5})")
        .ok()
        .and_then(|re| re.captures(&s))
        .and_then(|c| c[1].parse().ok())
    {
        return p;
    }
    if s.contains("vite") {
        5173
    } else if s.contains("astro") {
        4321
    } else if s.contains("storybook") {
        6006
    } else if s.contains("ng serve") {
        4200
    } else {
        // next, nuxt, remix, express and most others.
        3000
    }
}

/// VS Code allows comments and trailing commas in its JSON.
fn strip_json_comments(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    let mut in_str = false;
    while let Some(c) = chars.next() {
        if in_str {
            out.push(c);
            if c == '\\' {
                if let Some(n) = chars.next() {
                    out.push(n);
                }
            } else if c == '"' {
                in_str = false;
            }
            continue;
        }
        match (c, chars.peek()) {
            ('"', _) => {
                in_str = true;
                out.push(c);
            }
            ('/', Some('/')) => {
                for n in chars.by_ref() {
                    if n == '\n' {
                        out.push('\n');
                        break;
                    }
                }
            }
            ('/', Some('*')) => {
                chars.next();
                let mut prev = ' ';
                for n in chars.by_ref() {
                    if prev == '*' && n == '/' {
                        break;
                    }
                    prev = n;
                }
            }
            _ => out.push(c),
        }
    }
    regex::Regex::new(r",(\s*[}\]])")
        .map(|re| re.replace_all(&out, "$1").into_owned())
        .unwrap_or(out)
}

// ------------------------------------------------------------------------------------------------ running

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    Starting,
    Running,
    Stopping,
    Exited,
    Failed,
}

/// What the window and the agent see of one server.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerState {
    pub name: String,
    pub command: String,
    pub status: Status,
    pub port: Option<u16>,
    pub url: Option<String>,
    pub pid: Option<u32>,
    pub exit_code: Option<i32>,
    /// Plain words for the status: "Started on port 3001 (3000 was taken).", "Stopped.", "Exited with code 1."
    pub message: String,
    pub started_at: Option<u64>,
}

struct Running {
    state: ServerState,
    logs: VecDeque<String>,
    /// The process group to signal (unix) or process id (Windows).
    pid: Option<u32>,
    /// Bumped on every start, so the watcher of an older run never touches a newer one.
    run: u64,
}

#[derive(Default)]
pub struct DevServers {
    /// (canonical project folder, server name) → its run.
    runs: Mutex<HashMap<(String, String), Running>>,
    app: OnceLock<AppHandle>,
    seq: std::sync::atomic::AtomicU64,
}

pub type SharedDevServers = Arc<DevServers>;

static GLOBAL: OnceLock<SharedDevServers> = OnceLock::new();

/// The app's one manager (the window's commands and the agent's tool share it).
pub fn global() -> SharedDevServers {
    GLOBAL
        .get_or_init(|| Arc::new(DevServers::default()))
        .clone()
}

fn project_key(project: &Path) -> String {
    std::fs::canonicalize(project)
        .unwrap_or_else(|_| project.to_path_buf())
        .to_string_lossy()
        .into_owned()
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// `http://localhost:5173/`, `http://127.0.0.1:8000`, `Listening on port 3000`, `on 0.0.0.0:5000` in a log line.
pub fn url_in_log(line: &str) -> Option<(String, u16)> {
    let clean = strip_ansi(line);
    let re = regex::Regex::new(
        r"https?://(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{2,5})[^\s'\x22]*",
    )
    .ok()?;
    if let Some(m) = re.captures(&clean) {
        let port: u16 = m[1].parse().ok()?;
        let url = m[0]
            .replace("0.0.0.0", "localhost")
            .replace("[::]", "localhost")
            .replace("[::1]", "localhost")
            .trim_end_matches(['.', ',', ')'])
            .to_string();
        return Some((url, port));
    }
    None
}

fn strip_ansi(s: &str) -> String {
    regex::Regex::new(r"\x1b\[[0-9;?]*[A-Za-z]")
        .map(|re| re.replace_all(s, "").into_owned())
        .unwrap_or_else(|_| s.to_string())
}

fn accepts(port: u16) -> bool {
    let addrs: [SocketAddr; 2] = [
        ([127, 0, 0, 1], port).into(),
        ([0, 0, 0, 0, 0, 0, 0, 1], port).into(),
    ];
    addrs
        .iter()
        .any(|a| TcpStream::connect_timeout(a, Duration::from_millis(300)).is_ok())
}

impl DevServers {
    pub fn set_app(&self, app: &AppHandle) {
        let _ = self.app.set(app.clone());
    }

    fn emit(&self, project: &str, state: &ServerState) {
        if let Some(app) = self.app.get() {
            let _ = app.emit("dev-server", json!({ "project": project, "server": state }));
        }
    }

    /// Saved servers with their live state (never started: status `exited` with no pid).
    pub fn list(&self, project: &Path) -> Result<Vec<ServerState>, String> {
        let key = project_key(project);
        let configs = load(project)?;
        let runs = self.runs.lock().unwrap_or_else(|p| p.into_inner());
        let mut out: Vec<ServerState> = configs
            .iter()
            .map(|c| match runs.get(&(key.clone(), c.name.clone())) {
                Some(r) => r.state.clone(),
                None => ServerState {
                    name: c.name.clone(),
                    command: c.display(),
                    status: Status::Exited,
                    port: c.port,
                    url: None,
                    pid: None,
                    exit_code: None,
                    message: "Not running.".into(),
                    started_at: None,
                },
            })
            .collect();
        // A server still running whose config was removed is shown until it stops.
        for ((k, name), r) in runs.iter() {
            if *k == key && !configs.iter().any(|c| &c.name == name) {
                out.push(r.state.clone());
            }
        }
        Ok(out)
    }

    pub fn logs(&self, project: &Path, name: &str, tail: usize) -> Vec<String> {
        let runs = self.runs.lock().unwrap_or_else(|p| p.into_inner());
        runs.get(&(project_key(project), name.to_string()))
            .map(|r| {
                let skip = r.logs.len().saturating_sub(tail.max(1));
                r.logs.iter().skip(skip).cloned().collect()
            })
            .unwrap_or_default()
    }

    /// Start a saved server (a running one is left as it is and returned).
    pub async fn start(
        self: &Arc<Self>,
        project: &Path,
        name: &str,
    ) -> Result<ServerState, String> {
        let config = load(project)?
            .into_iter()
            .find(|c| c.name == name)
            .ok_or_else(|| format!("There is no server named \"{name}\" in {LAUNCH_FILE}."))?;
        let key = project_key(project);
        {
            let runs = self.runs.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(r) = runs.get(&(key.clone(), name.to_string()))
                && matches!(
                    r.state.status,
                    Status::Starting | Status::Running | Status::Stopping
                )
            {
                return Ok(r.state.clone());
            }
        }
        let cwd = match &config.cwd {
            Some(rel) => project.join(rel),
            None => project.to_path_buf(),
        };
        if !cwd.is_dir() {
            return Err(format!(
                "The server's folder {} does not exist.",
                cwd.display()
            ));
        }
        // Port: the saved one when free, else the next free one.
        let (port, port_note) = match config.port {
            Some(p) => {
                let res = crate::servers::find_free_port(p)?;
                let note = if res.conflict_resolved {
                    format!(" ({p} was taken)")
                } else {
                    String::new()
                };
                (Some(res.assigned), note)
            }
            None => (None, String::new()),
        };
        let fill = |raw: String| match port {
            Some(p) => raw
                .replace("${PORT}", &p.to_string())
                .replace("$PORT", &p.to_string()),
            None => raw,
        };
        let line = fill(config.command_line());
        let shown = fill(config.display());

        #[cfg(windows)]
        let mut cmd = {
            let mut c = tokio::process::Command::new("cmd");
            c.arg("/C").arg(&line);
            c
        };
        #[cfg(not(windows))]
        let mut cmd = {
            let shell = std::env::var("SHELL")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "/bin/sh".into());
            let mut c = tokio::process::Command::new(shell);
            // `exec` so the shell is replaced by the server and signals reach it directly.
            c.arg("-lc").arg(format!("exec {line}"));
            c.process_group(0);
            c
        };
        cmd.current_dir(&cwd)
            .env("PATH", crate::native_engine::augmented_path())
            .env("FORCE_COLOR", "0")
            .env("BROWSER", "none")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(false);
        if let Some(p) = port {
            cmd.env("PORT", p.to_string());
        }
        for (k, v) in &config.env {
            cmd.env(k, v);
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Could not start \"{shown}\": {e}"))?;
        let pid = child.id();
        let run = self.seq.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
        let state = ServerState {
            name: name.to_string(),
            command: shown.clone(),
            status: Status::Starting,
            port,
            url: config
                .url
                .clone()
                .or_else(|| port.map(|p| format!("http://localhost:{p}"))),
            pid,
            exit_code: None,
            message: match port {
                Some(p) => format!("Starting on port {p}{port_note}…"),
                None => "Starting…".into(),
            },
            started_at: Some(now_ms()),
        };
        {
            let mut runs = self.runs.lock().unwrap_or_else(|p| p.into_inner());
            runs.insert(
                (key.clone(), name.to_string()),
                Running {
                    state: state.clone(),
                    logs: VecDeque::from([format!("$ {shown}")]),
                    pid,
                    run,
                },
            );
        }
        self.emit(&key, &state);

        // Output → the log, and the first address the server prints.
        for (stream, is_err) in [
            (
                child
                    .stdout
                    .take()
                    .map(|s| Box::new(s) as Box<dyn tokio::io::AsyncRead + Unpin + Send>),
                false,
            ),
            (
                child
                    .stderr
                    .take()
                    .map(|s| Box::new(s) as Box<dyn tokio::io::AsyncRead + Unpin + Send>),
                true,
            ),
        ] {
            let Some(stream) = stream else { continue };
            let me = self.clone();
            let key = key.clone();
            let name = name.to_string();
            tauri::async_runtime::spawn(async move {
                let mut lines = BufReader::new(stream).lines();
                while let Ok(Some(l)) = lines.next_line().await {
                    me.on_line(&key, &name, run, if is_err { format!("! {l}") } else { l });
                }
            });
        }
        // Ready when it accepts connections.
        {
            let me = self.clone();
            let key = key.clone();
            let name = name.to_string();
            let port_note = port_note.clone();
            tauri::async_runtime::spawn(async move {
                let started = Instant::now();
                loop {
                    tokio::time::sleep(Duration::from_millis(400)).await;
                    let Some((status, p)) = me.peek(&key, &name, run) else {
                        return;
                    };
                    if status != Status::Starting {
                        return;
                    }
                    if let Some(p) = p
                        && tokio::task::spawn_blocking(move || accepts(p))
                            .await
                            .unwrap_or(false)
                    {
                        me.update(&key, &name, run, |s| {
                            s.status = Status::Running;
                            s.message = format!("Running on port {p}{port_note}.");
                        });
                        return;
                    }
                    if started.elapsed() > READY_TIMEOUT {
                        me.update(&key, &name, run, |s| {
                            s.message = match s.port {
                                Some(p) => format!(
                                    "Still starting after {} s: nothing answers on port {p}. Check the log; the server may use another port.",
                                    READY_TIMEOUT.as_secs()
                                ),
                                None => "Started; it gave no port to check. Check the log.".into(),
                            };
                        });
                        return;
                    }
                }
            });
        }
        // Exit.
        {
            let me = self.clone();
            let key = key.clone();
            let name = name.to_string();
            tauri::async_runtime::spawn(async move {
                let code = child.wait().await.ok().and_then(|s| s.code());
                me.update(&key, &name, run, |s| {
                    let stopping = s.status == Status::Stopping;
                    s.exit_code = code;
                    s.pid = None;
                    s.status = if stopping || code == Some(0) {
                        Status::Exited
                    } else {
                        Status::Failed
                    };
                    s.message = if stopping {
                        "Stopped.".into()
                    } else {
                        match code {
                            Some(0) => "Exited.".into(),
                            Some(c) => format!("Exited with code {c}. Check the log."),
                            None => "Stopped by a signal.".into(),
                        }
                    };
                });
            });
        }
        Ok(state)
    }

    fn peek(&self, key: &str, name: &str, run: u64) -> Option<(Status, Option<u16>)> {
        let runs = self.runs.lock().unwrap_or_else(|p| p.into_inner());
        runs.get(&(key.to_string(), name.to_string()))
            .filter(|r| r.run == run)
            .map(|r| (r.state.status, r.state.port))
    }

    fn update(&self, key: &str, name: &str, run: u64, f: impl FnOnce(&mut ServerState)) {
        let state = {
            let mut runs = self.runs.lock().unwrap_or_else(|p| p.into_inner());
            let Some(r) = runs.get_mut(&(key.to_string(), name.to_string())) else {
                return;
            };
            if r.run != run {
                return;
            }
            f(&mut r.state);
            if r.state.pid.is_none() {
                r.pid = None;
            }
            r.state.clone()
        };
        self.emit(key, &state);
    }

    fn on_line(&self, key: &str, name: &str, run: u64, line: String) {
        let found = url_in_log(&line);
        let changed = {
            let mut runs = self.runs.lock().unwrap_or_else(|p| p.into_inner());
            let Some(r) = runs.get_mut(&(key.to_string(), name.to_string())) else {
                return;
            };
            if r.run != run {
                return;
            }
            r.logs.push_back(strip_ansi(&line));
            while r.logs.len() > LOG_LINES {
                r.logs.pop_front();
            }
            // The server says where it listens: believe it (it may not honour PORT).
            match found {
                Some((url, port))
                    if r.state.status == Status::Starting
                        && (r.state.port != Some(port)
                            || r.state.url.as_deref() != Some(url.as_str())) =>
                {
                    r.state.port = Some(port);
                    r.state.url = Some(url);
                    Some(r.state.clone())
                }
                _ => None,
            }
        };
        if let Some(s) = changed {
            self.emit(key, &s);
        }
    }

    /// Stop one server and the processes it started. Waits up to 5 s, then forces it.
    pub async fn stop(&self, project: &Path, name: &str) -> Result<ServerState, String> {
        let key = project_key(project);
        let (pid, run) = {
            let mut runs = self.runs.lock().unwrap_or_else(|p| p.into_inner());
            let r = runs
                .get_mut(&(key.clone(), name.to_string()))
                .ok_or_else(|| format!("\"{name}\" is not running."))?;
            match r.pid {
                Some(pid)
                    if matches!(
                        r.state.status,
                        Status::Starting | Status::Running | Status::Stopping
                    ) =>
                {
                    r.state.status = Status::Stopping;
                    r.state.message = "Stopping…".into();
                    (pid, r.run)
                }
                _ => return Ok(r.state.clone()),
            }
        };
        self.update(&key, name, run, |_| {});
        signal(pid, false);
        let started = Instant::now();
        while started.elapsed() < Duration::from_secs(5) {
            tokio::time::sleep(Duration::from_millis(150)).await;
            if self
                .peek(&key, name, run)
                .is_none_or(|(s, _)| s != Status::Stopping)
            {
                break;
            }
        }
        if self
            .peek(&key, name, run)
            .is_some_and(|(s, _)| s == Status::Stopping)
        {
            signal(pid, true);
            tokio::time::sleep(Duration::from_millis(300)).await;
        }
        let runs = self.runs.lock().unwrap_or_else(|p| p.into_inner());
        Ok(runs
            .get(&(key, name.to_string()))
            .map(|r| r.state.clone())
            .ok_or("The server is gone.")?)
    }

    pub async fn restart(
        self: &Arc<Self>,
        project: &Path,
        name: &str,
    ) -> Result<ServerState, String> {
        let running = {
            let runs = self.runs.lock().unwrap_or_else(|p| p.into_inner());
            runs.get(&(project_key(project), name.to_string()))
                .is_some_and(|r| r.pid.is_some())
        };
        if running {
            self.stop(project, name).await?;
        }
        self.start(project, name).await
    }

    /// Wait until a server is running (or has stopped), up to `timeout`.
    pub async fn wait_ready(
        &self,
        project: &Path,
        name: &str,
        timeout: Duration,
    ) -> Option<ServerState> {
        let key = project_key(project);
        let started = Instant::now();
        loop {
            let state = {
                let runs = self.runs.lock().unwrap_or_else(|p| p.into_inner());
                runs.get(&(key.clone(), name.to_string()))
                    .map(|r| r.state.clone())
            };
            match &state {
                Some(s) if s.status != Status::Starting => return state,
                None => return None,
                _ => {}
            }
            if started.elapsed() > timeout {
                return state;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }

    /// Stop everything (the app is quitting).
    pub fn stop_all(&self) {
        let runs = self.runs.lock().unwrap_or_else(|p| p.into_inner());
        for r in runs.values() {
            if let Some(pid) = r.pid {
                signal(pid, false);
            }
        }
    }
}

/// Ask the server's process group to stop (`force`: kill it).
fn signal(pid: u32, force: bool) {
    #[cfg(not(windows))]
    {
        let sig = if force { "-KILL" } else { "-TERM" };
        let _ = std::process::Command::new("kill")
            .args([sig, "--", &format!("-{pid}")])
            .status();
    }
    #[cfg(windows)]
    {
        let mut c = std::process::Command::new("taskkill");
        c.args(["/PID", &pid.to_string(), "/T"]);
        if force {
            c.arg("/F");
        }
        let _ = c.status();
    }
}

// ------------------------------------------------------------------------------------------------ commands

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServersView {
    pub servers: Vec<ServerState>,
    pub configs: Vec<ServerConfig>,
    pub detected: Vec<Detected>,
    pub file: String,
}

fn project_dir(project: &str) -> Result<PathBuf, String> {
    let p = PathBuf::from(project.trim());
    if !p.is_absolute() || !p.is_dir() {
        return Err("Open a project folder first.".into());
    }
    Ok(p)
}

/// Everything the Servers panel shows: saved servers with their state, and what was found but not saved.
#[tauri::command]
pub async fn dev_servers_view(project: String) -> Result<ServersView, String> {
    let dir = project_dir(&project)?;
    tokio::task::spawn_blocking(move || {
        let configs = load(&dir)?;
        let servers = global().list(&dir)?;
        let detected = detect(&dir)
            .into_iter()
            .filter(|d| {
                !configs
                    .iter()
                    .any(|c| c.name == d.config.name || c.command_line() == d.config.command_line())
            })
            .collect();
        Ok(ServersView {
            servers,
            configs,
            detected,
            file: launch_path(&dir).to_string_lossy().into_owned(),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn dev_server_save(
    project: String,
    config: ServerConfig,
) -> Result<Vec<ServerConfig>, String> {
    let dir = project_dir(&project)?;
    tokio::task::spawn_blocking(move || save_one(&dir, config))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn dev_server_remove(project: String, name: String) -> Result<Vec<ServerConfig>, String> {
    let dir = project_dir(&project)?;
    let _ = global().stop(&dir, &name).await;
    tokio::task::spawn_blocking(move || remove_one(&dir, &name))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn dev_server_start(project: String, name: String) -> Result<ServerState, String> {
    global().start(&project_dir(&project)?, &name).await
}

#[tauri::command]
pub async fn dev_server_stop(project: String, name: String) -> Result<ServerState, String> {
    global().stop(&project_dir(&project)?, &name).await
}

#[tauri::command]
pub async fn dev_server_restart(project: String, name: String) -> Result<ServerState, String> {
    global().restart(&project_dir(&project)?, &name).await
}

#[tauri::command(async)]
pub fn dev_server_logs(
    project: String,
    name: String,
    tail: Option<usize>,
) -> Result<Vec<String>, String> {
    Ok(global().logs(&project_dir(&project)?, &name, tail.unwrap_or(400)))
}

// ------------------------------------------------------------------------------------------------ the agent's tool

/// The `server` tool: the agent runs the project's dev servers the same way the person does (and sees the same
/// list), instead of starting them with `shell`, which stops after its time limit.
pub fn tool_schema() -> Value {
    json!({ "type": "function", "function": {
        "name": "server",
        "description": "Run the project's dev servers (web apps, APIs, sites) and read their output. Use this, never `shell`, for anything that keeps running: shell commands are stopped after their time limit. `list` shows saved servers and ones found in the project; `add` saves one (to .claude/launch.json, shared with Claude Code); `start` waits until it answers and returns its address; `logs` returns its latest output; `stop` / `restart`. Put `$PORT` in the command where the port goes; the server gets a free port.",
        "parameters": {
            "type": "object",
            "properties": {
                "action": { "type": "string", "enum": ["list", "add", "start", "stop", "restart", "logs"] },
                "name": { "type": "string", "description": "The server's name (from `list`). For `add`, a short name like web or api." },
                "command": { "type": "string", "description": "For `add`: the command that starts it, e.g. `npm run dev -- --port $PORT` or `.venv/bin/python -m uvicorn app.main:app --reload --port $PORT`." },
                "port": { "type": "integer", "minimum": 1, "maximum": 65535, "description": "For `add`: the port it should use (a free one near it is used if taken)." },
                "cwd": { "type": "string", "description": "For `add`: its folder, relative to the project (default: the project)." },
                "lines": { "type": "integer", "minimum": 1, "maximum": 400, "description": "For `logs`: how many of the latest lines (default 80)." }
            },
            "required": ["action"]
        }
    }})
}

fn describe(s: &ServerState) -> String {
    let word = match s.status {
        Status::Starting => "starting",
        Status::Running => "running",
        Status::Stopping => "stopping",
        Status::Exited => "not running",
        Status::Failed => "failed",
    };
    let mut out = format!("{}: {word} — {}", s.name, s.message);
    if let Some(url) = &s.url
        && matches!(s.status, Status::Running | Status::Starting)
    {
        out.push_str(&format!(" Address: {url}"));
    }
    out.push_str(&format!("\n  command: {}", s.command));
    out
}

pub async fn run_tool(project: &Path, args: &Value) -> Result<String, String> {
    let action = args.get("action").and_then(Value::as_str).unwrap_or("list");
    let name = args
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let need_name = || {
        if name.is_empty() {
            Err("Say which server (`name`); `list` shows them.".to_string())
        } else {
            Ok(name)
        }
    };
    let mgr = global();
    match action {
        "list" => {
            let dir = project.to_path_buf();
            let (servers, detected) = tokio::task::spawn_blocking(move || {
                let servers = global().list(&dir)?;
                let configs = load(&dir)?;
                let detected: Vec<Detected> = detect(&dir)
                    .into_iter()
                    .filter(|d| !configs.iter().any(|c| c.name == d.config.name))
                    .collect();
                Ok::<_, String>((servers, detected))
            })
            .await
            .map_err(|e| e.to_string())??;
            let mut out = String::new();
            if servers.is_empty() {
                out.push_str(&format!("No saved servers in {LAUNCH_FILE}.\n"));
            } else {
                out.push_str("Saved servers:\n");
                for s in &servers {
                    out.push_str(&format!("- {}\n", describe(s)));
                }
            }
            if !detected.is_empty() {
                out.push_str("Found in the project (not saved; `add` one to run it):\n");
                for d in &detected {
                    out.push_str(&format!(
                        "- {}: `{}`{} ({})\n",
                        d.config.name,
                        d.config.display(),
                        d.config
                            .port
                            .map(|p| format!(" port {p}"))
                            .unwrap_or_default(),
                        d.source
                    ));
                }
            }
            Ok(out)
        }
        "add" => {
            let command = args
                .get("command")
                .and_then(Value::as_str)
                .ok_or("Give the `command` that starts the server.")?;
            let mut config = ServerConfig::from_command(need_name()?, command, None);
            config.port = args
                .get("port")
                .and_then(Value::as_u64)
                .and_then(|p| u16::try_from(p).ok());
            config.cwd = args
                .get("cwd")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|c| !c.is_empty() && *c != ".")
                .map(str::to_string);
            let dir = project.to_path_buf();
            let saved = tokio::task::spawn_blocking(move || save_one(&dir, config))
                .await
                .map_err(|e| e.to_string())??;
            Ok(format!(
                "Saved \"{name}\" in {LAUNCH_FILE} ({} server(s)). Start it with action `start`.",
                saved.len()
            ))
        }
        "start" | "restart" => {
            let name = need_name()?;
            let first = if action == "start" {
                mgr.start(project, name).await?
            } else {
                mgr.restart(project, name).await?
            };
            let ready = mgr
                .wait_ready(project, name, READY_TIMEOUT)
                .await
                .unwrap_or(first);
            let tail = mgr.logs(project, name, 25).join("\n");
            let mut out = describe(&ready);
            match ready.status {
                Status::Running => out.push_str("\nCheck what it shows with the `look` tool."),
                Status::Failed | Status::Exited => out
                    .push_str("\nIt stopped. Fix the cause in the log below, then start it again."),
                _ => {}
            }
            out.push_str(&format!("\nLatest output:\n{tail}"));
            Ok(out)
        }
        "stop" => Ok(describe(&mgr.stop(project, need_name()?).await?)),
        "logs" => {
            let n = args
                .get("lines")
                .and_then(Value::as_u64)
                .unwrap_or(80)
                .clamp(1, 400) as usize;
            let lines = mgr.logs(project, need_name()?, n);
            if lines.is_empty() {
                Ok(format!(
                    "\"{name}\" has no output (it has not run since the app started)."
                ))
            } else {
                Ok(lines.join("\n"))
            }
        }
        other => Err(format!(
            "Unknown action `{other}`: use list, add, start, stop, restart or logs."
        )),
    }
}

#[cfg(test)]
mod tests;
