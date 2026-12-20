//! Native engine tools and permission rules.
//!
//! File tools (`read`, `write`, `edit`, `list`, `glob`, `search`), `shell` (through the egress gateway's OS
//! sandbox), `web_fetch` (through the gateway's host policy), `todo_write`/`todo_read`, `memory`, `skill`,
//! `ask_user` (decision gate) and connector tools (`mcp__<server>__<tool>`). `spawn_subagent` is run by the
//! agent loop. Every file change goes through the workspace lock manager and the transactional gateway
//! (`txn.rs`): checkpoint → scratch → verify → commit.

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::oneshot;

use super::code_index::post_edit_diagnostics;
use super::gateway::{self, is_protected_path};
use super::loop_runner::{EventEmitter, NativeEngineState};
use super::memory;
use super::prompt;
use super::questions::{QuestionAnswer, QuestionOption, answer_text};
use super::store::{NativeTodoItem, PermissionRule};
use super::txn::MutationResult;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingPermission {
    pub id: String,
    pub session_id: String,
    pub action: String,
    pub resource: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PermissionDecision {
    pub decision: String, // "once" | "always" | "reject"
    pub message: Option<String>,
}

#[derive(Default)]
pub struct PermissionBroker {
    pending: Mutex<HashMap<String, (PendingPermission, oneshot::Sender<PermissionDecision>)>>,
}

impl PermissionBroker {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn request(
        &self,
        session_id: &str,
        action: &str,
        resource: &str,
        message: &str,
    ) -> (PendingPermission, oneshot::Receiver<PermissionDecision>) {
        let id = format!("perm_{}", uuid::Uuid::new_v4().simple());
        let req = PendingPermission {
            id: id.clone(),
            session_id: session_id.into(),
            action: action.into(),
            resource: resource.into(),
            message: message.into(),
        };
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, (req.clone(), tx));
        (req, rx)
    }

    pub fn reply(
        &self,
        request_id: &str,
        decision: PermissionDecision,
    ) -> Option<PendingPermission> {
        let (req, tx) = self.pending.lock().unwrap().remove(request_id)?;
        let _ = tx.send(decision);
        Some(req)
    }

    pub fn list(&self) -> Vec<PendingPermission> {
        self.pending
            .lock()
            .unwrap()
            .values()
            .map(|(req, _)| req.clone())
            .collect()
    }

    /// Refuse every open request of a session (interrupt).
    pub fn cancel_session(&self, session_id: &str) -> Vec<String> {
        let mut map = self.pending.lock().unwrap();
        let ids: Vec<String> = map
            .iter()
            .filter(|(_, (r, _))| r.session_id == session_id)
            .map(|(id, _)| id.clone())
            .collect();
        for id in &ids {
            if let Some((_, tx)) = map.remove(id) {
                let _ = tx.send(PermissionDecision {
                    decision: "reject".into(),
                    message: Some("Interrupted.".into()),
                });
            }
        }
        ids
    }
}

/// `*` matches any run of characters (including none); everything else is literal.
pub fn matches_glob(pattern: &str, value: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let v: Vec<char> = value.chars().collect();
    let (mut pi, mut vi) = (0usize, 0usize);
    let (mut star, mut mark) = (None::<usize>, 0usize);
    while vi < v.len() {
        if pi < p.len() && p[pi] == '*' {
            star = Some(pi);
            mark = vi;
            pi += 1;
        } else if pi < p.len() && p[pi] == v[vi] {
            pi += 1;
            vi += 1;
        } else if let Some(s) = star {
            pi = s + 1;
            mark += 1;
            vi = mark;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

/// The permission action a tool call is checked under.
pub fn action_for_tool(name: &str) -> &str {
    match name {
        "write" | "edit" => "edit",
        other => other,
    }
}

/// Evaluate rules (agent rules first, then the session's own); the last matching rule wins.
pub fn evaluate_permission(rules: &[PermissionRule], action: &str, resource: &str) -> String {
    let mut effect = match action {
        "read" | "list" | "search" | "glob" | "todo_read" | "todo_write" | "spawn_subagent"
        | "skill" | "memory" | "ask_user" | "read_image" => "allow",
        // Looking at servers changes nothing; starting, stopping and adding ask like a command does.
        "server"
            if resource == "list"
                || resource.starts_with("list ")
                || resource.starts_with("logs") =>
        {
            "allow"
        }
        // Looking at this computer's own pages and workspace files changes nothing; other sites ask.
        "look" if super::look::is_local(resource) => "allow",
        _ => "ask",
    };
    for r in rules {
        if (r.action == "*" || r.action == action) && matches_glob(&r.resource, resource) {
            effect = match r.effect.as_str() {
                "allow" => "allow",
                "deny" => "deny",
                _ => "ask",
            };
        }
    }
    effect.into()
}

/// Resolve a path safely inside `workspace_root`, refusing `..` and absolute paths outside it.
pub fn safe_workspace_path(workspace_root: &Path, rel: &str) -> Result<PathBuf, String> {
    let clean = rel.trim().trim_start_matches("./");
    if clean.is_empty() || clean == "." {
        return Ok(workspace_root.to_path_buf());
    }
    let p = Path::new(clean);
    if p.is_absolute() {
        let canon_root =
            std::fs::canonicalize(workspace_root).unwrap_or_else(|_| workspace_root.to_path_buf());
        let canon_p = std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        if canon_p.starts_with(&canon_root) || p.starts_with(workspace_root) {
            return Ok(p.to_path_buf());
        }
        return Err(format!("Path escapes the workspace: {rel}"));
    }
    for comp in p.components() {
        if matches!(comp, std::path::Component::ParentDir) {
            return Err(format!("Path traversal not allowed: {rel}"));
        }
    }
    let joined = workspace_root.join(p);
    // A symlink inside the workspace must not lead outside it.
    if let (Ok(real), Ok(root)) = (
        std::fs::canonicalize(&joined),
        std::fs::canonicalize(workspace_root),
    ) && !real.starts_with(&root)
    {
        return Err(format!("{rel} points outside the workspace."));
    }
    Ok(joined)
}

fn rel_of(workspace: &Path, abs: &Path) -> String {
    abs.strip_prefix(workspace)
        .unwrap_or(abs)
        .to_string_lossy()
        .replace('\\', "/")
}

fn func(name: &str, description: &str, parameters: Value) -> Value {
    json!({ "type": "function", "function": { "name": name, "description": description, "parameters": parameters } })
}

/// OpenAI-compatible function schemas for the built-in tools.
pub fn tool_schemas() -> Vec<Value> {
    vec![
        func(
            "read",
            "Read a text file in the workspace. Lines are numbered. Read only the range you need for big files.",
            json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "startLine": { "type": "integer", "minimum": 1 },
                    "endLine": { "type": "integer", "minimum": 1 }
                },
                "required": ["path"]
            }),
        ),
        func(
            "write",
            "Create a file or replace a whole file. For an existing file, read it first. Prefer edit for changes.",
            json!({
                "type": "object",
                "properties": { "path": { "type": "string" }, "content": { "type": "string" } },
                "required": ["path", "content"]
            }),
        ),
        func(
            "edit",
            "Replace exact text in a file. `target` must match exactly once unless replace_all is true.",
            json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "target": { "type": "string", "description": "Exact existing text, with enough context to be unique." },
                    "replacement": { "type": "string" },
                    "replace_all": { "type": "boolean" }
                },
                "required": ["path", "target", "replacement"]
            }),
        ),
        func(
            "shell",
            "Run a shell command in the workspace inside the sandbox (network only to allowed hosts, writes only in the workspace, temp and package caches). Avoid interactive commands. Commands stop after their time limit: run dev servers and anything that keeps running with the `server` tool.",
            json!({
                "type": "object",
                "properties": { "command": { "type": "string" } },
                "required": ["command"]
            }),
        ),
        func(
            "list",
            "List a folder in the workspace.",
            json!({
                "type": "object",
                "properties": { "path": { "type": "string" } }
            }),
        ),
        func(
            "glob",
            "Find files by name pattern, e.g. `src/**/*.tsx` or `*.md`.",
            json!({
                "type": "object",
                "properties": { "pattern": { "type": "string" }, "path": { "type": "string" } },
                "required": ["pattern"]
            }),
        ),
        func(
            "search",
            "Search file contents with a regular expression. Returns path:line: text.",
            json!({
                "type": "object",
                "properties": {
                    "pattern": { "type": "string", "description": "Regular expression (Rust syntax)." },
                    "path": { "type": "string", "description": "Folder or file to search in (default: whole workspace)." },
                    "glob": { "type": "string", "description": "Only files whose name matches, e.g. *.ts" },
                    "case_insensitive": { "type": "boolean" },
                    "max_results": { "type": "integer", "minimum": 1, "maximum": 500 }
                },
                "required": ["pattern"]
            }),
        ),
        func(
            "web_fetch",
            "Fetch a web page or API response over http(s). Only hosts allowed by the network gateway can be reached. Returns readable text.",
            json!({
                "type": "object",
                "properties": { "url": { "type": "string" }, "raw": { "type": "boolean", "description": "Return the body without turning HTML into text." } },
                "required": ["url"]
            }),
        ),
        func(
            "todo_write",
            "Replace the session's todo list (the plan the person sees).",
            json!({
                "type": "object",
                "properties": {
                    "todos": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "id": { "type": "string" },
                                "content": { "type": "string" },
                                "status": { "type": "string", "enum": ["pending", "in_progress", "completed"] },
                                "priority": { "type": "string", "enum": ["low", "medium", "high"] }
                            },
                            "required": ["id", "content", "status", "priority"]
                        }
                    }
                },
                "required": ["todos"]
            }),
        ),
        func(
            "todo_read",
            "Read the session's todo list.",
            json!({ "type": "object", "properties": {} }),
        ),
        func(
            "memory",
            "Persistent memory across sessions, one fact per entry. `save` creates or replaces an entry by name; `read` returns one; `list` shows all; `delete` removes one. Scope `project` (this repository) or `global` (the person, everywhere). Never store secrets.",
            json!({
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["save", "read", "list", "delete"] },
                    "scope": { "type": "string", "enum": ["project", "global"] },
                    "name": { "type": "string", "description": "short-kebab-name" },
                    "description": { "type": "string", "description": "One line: what the fact is about." },
                    "type": { "type": "string", "enum": ["user", "feedback", "project", "reference"] },
                    "content": { "type": "string", "description": "The fact. For feedback/project add **Why:** and **How to apply:** lines." }
                },
                "required": ["action"]
            }),
        ),
        func(
            "skill",
            "Load a skill's full instructions by name (see the Skills list), or find skills (also those from the person's Claude plugins) with query.",
            json!({
                "type": "object",
                "properties": {
                    "name": { "type": "string", "description": "The skill to load." },
                    "query": { "type": "string", "description": "Words to search skill names and descriptions." }
                }
            }),
        ),
        func(
            "ask_user",
            "Ask the person to decide something only they can decide. Give 2-4 options, the recommended one first with (Recommended) at the end of its label, each with a one-line description. Waits for the answer.",
            json!({
                "type": "object",
                "properties": {
                    "question": { "type": "string" },
                    "options": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": { "label": { "type": "string" }, "description": { "type": "string" } },
                            "required": ["label"]
                        }
                    },
                    "multiple": { "type": "boolean" }
                },
                "required": ["question"]
            }),
        ),
        func(
            "spawn_subagent",
            "Delegate a focused subtask to an isolated subagent that starts with zero chat history. mode `task` (default): it gets your role, instructions, an optional compact context_summary and focus files. mode `mutation`: zero-context code change — it receives only the target symbol's code slice, the file's signatures and your instruction, returns the replacement, and the engine verifies and applies it.",
            json!({
                "type": "object",
                "properties": {
                    "mode": { "type": "string", "enum": ["task", "mutation"] },
                    "agent": { "type": "string", "description": "task mode: run one of the configured helpers listed under '# Helpers' in your instructions (its own instructions and model)." },
                    "role": { "type": "string", "description": "Short role, e.g. research, reviewer, builder." },
                    "instructions": { "type": "string", "description": "Exact task and what done looks like." },
                    "context_summary": { "type": "string", "description": "task mode: compact relevant facts only." },
                    "files": { "type": "array", "items": { "type": "string" } },
                    "context_mode": { "type": "string", "enum": ["isolated", "summary"] },
                    "read_only": { "type": "boolean", "description": "task mode: read/list/search tools only (default true)." },
                    "max_turns": { "type": "integer", "minimum": 1, "maximum": 40 },
                    "target_path": { "type": "string", "description": "mutation mode: file to change." },
                    "target_symbol": { "type": "string", "description": "mutation mode: function/class/struct to change." }
                },
                "required": ["instructions"]
            }),
        ),
        func(
            "use_folder",
            "Move this chat to another folder, creating it if needed (for example the project folder the person asked you to set up, or when the chat has no folder of its own). The person is asked first. Afterwards every tool works in the new folder.",
            json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Absolute path or ~/... for the folder." },
                    "create": { "type": "boolean", "description": "Create the folder when it does not exist (default true)." }
                },
                "required": ["path"]
            }),
        ),
        func(
            "read_image",
            "Have a model that can see pictures look at an image and answer a question about it: a screenshot or picture from this conversation (the newest by default) or an image file in the workspace. Use it whenever you need to know what an image shows; never say you cannot see images.",
            json!({
                "type": "object",
                "properties": {
                    "question": { "type": "string", "description": "What to find out, e.g. which apps are open, what the error dialog says." },
                    "path": { "type": "string", "description": "An image file in the workspace (png, jpg, gif, webp). Leave out to use a picture from the conversation." },
                    "back": { "type": "integer", "minimum": 1, "description": "Which picture from the conversation: 1 = newest (default), 2 = the one before." }
                },
                "required": ["question"]
            }),
        ),
    ]
}

/// The tools a session may see.
pub fn tool_schemas_for_session(is_subagent: bool, read_only: bool) -> Vec<Value> {
    tool_schemas()
        .into_iter()
        .chain(super::harness::schemas())
        .chain(std::iter::once(super::computer::schema()))
        .chain(std::iter::once(crate::devservers::tool_schema()))
        .chain(std::iter::once(super::look::schema()))
        .filter(|schema| {
            let name = schema
                .pointer("/function/name")
                .and_then(|n| n.as_str())
                .unwrap_or("");
            // Only the main agent works the person's screen, never a helper.
            if is_subagent
                && matches!(
                    name,
                    "spawn_subagent" | "ask_user" | "session_message" | "computer" | "use_folder"
                )
            {
                return false;
            }
            if read_only && super::harness::READ_ONLY.contains(&name) {
                return true;
            }
            if read_only {
                return matches!(
                    name,
                    "read"
                        | "list"
                        | "glob"
                        | "search"
                        | "todo_read"
                        | "todo_write"
                        | "skill"
                        | "web_fetch"
                        | "read_image"
                        | "ask_user"
                        | "memory"
                        | "spawn_subagent"
                        | "server"
                        | "look"
                );
            }
            true
        })
        .collect()
}

/// Everything a tool needs from the running turn.
pub struct ToolCtx {
    pub state: Arc<NativeEngineState>,
    pub session_id: String,
    pub workspace: PathBuf,
    pub is_subagent: bool,
    pub read_only: bool,
    pub cancel: Arc<AtomicBool>,
    pub emit: EventEmitter,
    /// Engine I/O, for tools that start work in other sessions.
    pub io: Option<super::loop_runner::EngineIo>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct AbortInfo {
    pub path: String,
    pub diagnostics: String,
    pub reverted: Vec<String>,
    pub crash_pad: String,
}

/// Largest file `read` opens whole.
pub const READ_FILE_LIMIT: u64 = 20 * 1024 * 1024;
/// Most text one `read` returns.
pub const READ_OUTPUT_LIMIT: usize = 256 * 1024;
/// Most bytes `web_fetch` downloads.
pub const FETCH_LIMIT: usize = 2_000_000;

#[derive(Debug, Clone, PartialEq)]
pub struct ToolOutcome {
    pub text: String,
    pub ok: bool,
    /// Set when the transactional gateway aborted the turn (second verification failure in a row).
    pub abort: Option<AbortInfo>,
    /// Pictures for the model to see (data URLs), e.g. screenshots.
    pub images: Vec<String>,
}

impl ToolOutcome {
    pub fn ok(text: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            ok: true,
            abort: None,
            images: Vec::new(),
        }
    }
    pub fn err(text: impl Into<String>) -> Self {
        Self {
            text: format!("Error: {}", text.into()),
            ok: false,
            abort: None,
            images: Vec::new(),
        }
    }
}

const SKIP_DIRS: &[&str] = &[
    "node_modules",
    "target",
    "dist",
    "build",
    ".git",
    ".next",
    ".turbo",
    ".venv",
    "venv",
    "__pycache__",
    ".random",
];

fn walk_files(dir: &Path, out: &mut Vec<PathBuf>, limit: usize) {
    if out.len() >= limit {
        return;
    }
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<_> = rd.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for e in entries {
        if out.len() >= limit {
            return;
        }
        let name = e.file_name().to_string_lossy().to_string();
        let path = e.path();
        let Ok(ft) = e.file_type() else { continue };
        if ft.is_dir() {
            if !SKIP_DIRS.contains(&name.as_str()) && (!name.starts_with('.') || name == ".github")
            {
                walk_files(&path, out, limit);
            }
        } else if ft.is_file() {
            out.push(path);
        }
    }
}

/// Convert a file glob (`**`, `*`, `?`) into an anchored regex over `/`-separated relative paths.
pub fn glob_to_regex(glob: &str) -> Option<Regex> {
    let mut re = String::from("^");
    let chars: Vec<char> = glob.trim().trim_start_matches("./").chars().collect();
    let has_slash = chars.contains(&'/');
    if !has_slash {
        re.push_str("(?:.*/)?"); // `*.ts` matches at any depth
    }
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        match c {
            '*' if chars.get(i + 1) == Some(&'*') => {
                if chars.get(i + 2) == Some(&'/') {
                    re.push_str("(?:.*/)?");
                    i += 3;
                    continue;
                }
                re.push_str(".*");
                i += 2;
                continue;
            }
            '*' => re.push_str("[^/]*"),
            '?' => re.push_str("[^/]"),
            '{' => re.push_str("(?:"),
            '}' => re.push(')'),
            ',' => re.push('|'),
            c if ".+()|^$[]\\".contains(c) => {
                re.push('\\');
                re.push(c);
            }
            c => re.push(c),
        }
        i += 1;
    }
    re.push('$');
    Regex::new(&re).ok()
}

fn looks_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(8000).any(|b| *b == 0)
}

fn count_changed_lines(before: &str, after: &str) -> (usize, usize) {
    let b: std::collections::HashMap<&str, usize> =
        before.lines().fold(HashMap::new(), |mut m, l| {
            *m.entry(l).or_insert(0) += 1;
            m
        });
    let a: std::collections::HashMap<&str, usize> =
        after.lines().fold(HashMap::new(), |mut m, l| {
            *m.entry(l).or_insert(0) += 1;
            m
        });
    let added = a
        .iter()
        .map(|(l, n)| n.saturating_sub(*b.get(l).unwrap_or(&0)))
        .sum();
    let removed = b
        .iter()
        .map(|(l, n)| n.saturating_sub(*a.get(l).unwrap_or(&0)))
        .sum();
    (added, removed)
}

fn html_to_text(html: &str) -> String {
    let no_scripts =
        Regex::new(r"(?is)<(script|style|noscript|svg)[^>]*>.*?</(script|style|noscript|svg)>")
            .unwrap();
    let s = no_scripts.replace_all(html, " ");
    let blocks =
        Regex::new(r"(?i)</?(p|div|br|li|h[1-6]|tr|section|article|pre|ul|ol|table)[^>]*>")
            .unwrap();
    let s = blocks.replace_all(&s, "\n");
    let tags = Regex::new(r"<[^>]+>").unwrap();
    let s = tags.replace_all(&s, "");
    let s = s
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'");
    let mut out = String::new();
    let mut blank = 0;
    for line in s.lines() {
        let t = line.split_whitespace().collect::<Vec<_>>().join(" ");
        if t.is_empty() {
            blank += 1;
            if blank == 1 {
                out.push('\n');
            }
        } else {
            blank = 0;
            out.push_str(&t);
            out.push('\n');
        }
    }
    out.trim().to_string()
}

/// Commit one file change through locks + the transactional gateway.
async fn mutate_file(
    ctx: &ToolCtx,
    rel: &str,
    abs: &Path,
    new_content: String,
    before: Option<&str>,
) -> ToolOutcome {
    let state = &ctx.state;
    let guard = match state
        .locks
        .acquire(
            &ctx.workspace,
            &[abs.to_path_buf()],
            &ctx.session_id,
            Duration::from_secs(30),
        )
        .await
    {
        Ok(g) => g,
        Err(conflict) => return ToolOutcome::err(conflict.to_string()),
    };
    let result = state
        .txn
        .apply(&ctx.session_id, &ctx.workspace, rel, abs, &new_content);
    let out = match result {
        MutationResult::Committed { bytes } => {
            state
                .locks
                .note_seen(&ctx.session_id, abs, new_content.as_bytes());
            let (added, removed) = count_changed_lines(before.unwrap_or(""), &new_content);
            let mut msg = if before.is_some() {
                format!("Updated {rel} (+{added} −{removed} lines).")
            } else {
                format!("Created {rel} ({bytes} bytes).")
            };
            if let Some(diag) = post_edit_diagnostics(&ctx.workspace, rel) {
                msg.push('\n');
                msg.push_str(&diag);
            }
            (ctx.emit)(
                "session.file.changed",
                &ctx.session_id,
                json!({ "path": rel, "added": added, "removed": removed }),
            );
            ToolOutcome::ok(msg)
        }
        MutationResult::Rejected {
            attempt,
            diagnostics,
            crash_pad,
        } => ToolOutcome::err(format!(
            "The verification gate rejected this change to {rel} (attempt {attempt} of {}); nothing was applied.\n{diagnostics}\nLogged to {crash_pad}. Fix the cause and try again — a second rejection in a row rolls back this turn and the person decides.",
            super::txn::MAX_SERIAL_FAILURES
        )),
        MutationResult::Aborted {
            diagnostics,
            reverted,
            crash_pad,
        } => ToolOutcome {
            text: format!(
                "Error: the verification gate rejected {rel} twice in a row. This turn's changes were rolled back ({} files) and the person was asked how to continue. Stop and wait for their answer.\n{diagnostics}",
                reverted.len()
            ),
            ok: false,
            images: Vec::new(),
            abort: Some(AbortInfo {
                path: rel.into(),
                diagnostics,
                reverted,
                crash_pad,
            }),
        },
    };
    drop(guard);
    out
}

/// Run one built-in or connector tool.
/// Pictures a model can be shown, oldest first: `data:image/...` attachments of the session's messages.
pub fn conversation_images(history: &[super::store::NativeMessage]) -> Vec<String> {
    history
        .iter()
        .filter_map(|m| m.files.as_ref())
        .flat_map(|files| files.iter())
        .filter_map(|f| f.get("uri").and_then(|u| u.as_str()))
        .filter(|u| u.starts_with("data:image/"))
        .map(String::from)
        .collect()
}

/// Most bytes of an image file `read_image` sends.
const IMAGE_FILE_LIMIT: u64 = 10 * 1024 * 1024;

fn image_file_as_data_url(path: &Path) -> Result<String, String> {
    use base64::Engine as _;
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => return Err("read_image reads png, jpg, gif and webp files.".into()),
    };
    let size = std::fs::metadata(path)
        .map_err(|_| format!("{} was not found.", path.display()))?
        .len();
    if size > IMAGE_FILE_LIMIT {
        return Err("That image is larger than 10 MB; make a smaller copy first.".into());
    }
    let bytes =
        std::fs::read(path).map_err(|e| format!("Could not read {}: {e}", path.display()))?;
    Ok(format!(
        "data:{mime};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    ))
}

/// Where `use_folder` moves a chat: `~` expanded, absolute, not the home folder or the disk's root; created when
/// asked (and allowed). Returns the folder.
pub fn chat_folder_target(home: &Path, raw: &str, create: bool) -> Result<PathBuf, String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err("Say which folder.".into());
    }
    let p = if raw == "~" {
        home.to_path_buf()
    } else if let Some(rest) = raw.strip_prefix("~/") {
        home.join(rest)
    } else {
        PathBuf::from(raw)
    };
    if !p.is_absolute() {
        return Err("Give the full path of the folder (for example ~/Projects/my-app).".into());
    }
    let p: PathBuf = p
        .components()
        .filter(|c| !matches!(c, std::path::Component::CurDir))
        .collect();
    if p.components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("Give the folder's full path without `..`.".into());
    }
    if p == home || p.parent().is_none() {
        return Err("Choose a project folder, not the home folder or the disk itself.".into());
    }
    if !p.is_dir() {
        if !create {
            return Err(format!("{} does not exist.", p.display()));
        }
        std::fs::create_dir_all(&p)
            .map_err(|e| format!("Could not create {}: {e}", p.display()))?;
    }
    Ok(p)
}

pub async fn execute_tool(ctx: &ToolCtx, name: &str, args: &Value) -> ToolOutcome {
    match run_tool(ctx, name, args).await {
        Ok(o) => o,
        Err(e) => ToolOutcome::err(e),
    }
}

fn arg_str<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
    args.get(key)
        .and_then(|v| v.as_str())
        .ok_or_else(|| format!("Missing `{key}`."))
}

async fn run_tool(ctx: &ToolCtx, name: &str, args: &Value) -> Result<ToolOutcome, String> {
    let ws = &ctx.workspace;
    let state = &ctx.state;
    match name {
        "read" => {
            let rel = arg_str(args, "path")?;
            let abs = safe_workspace_path(ws, rel)?;
            if abs.is_dir() {
                return Err(format!("{rel} is a folder; use list."));
            }
            // Very large files (logs, dumps) are not read whole: search them, or read a slice with the shell.
            let size = std::fs::metadata(&abs).map(|m| m.len()).unwrap_or(0);
            if size > READ_FILE_LIMIT {
                return Ok(ToolOutcome::ok(format!(
                    "{rel} is {} MB, too large to read whole. Use search to find lines, or the shell (`head`, `tail`, `sed -n 'a,bp'`) for a slice.",
                    size / (1024 * 1024)
                )));
            }
            let bytes = std::fs::read(&abs).map_err(|e| format!("Could not read {rel}: {e}"))?;
            if looks_binary(&bytes) {
                return Ok(ToolOutcome::ok(format!(
                    "{rel} is a binary file ({} bytes).",
                    bytes.len()
                )));
            }
            state.locks.note_seen(&ctx.session_id, &abs, &bytes);
            let text = String::from_utf8_lossy(&bytes);
            let total = text.lines().count();
            let start = args
                .get("startLine")
                .and_then(|v| v.as_u64())
                .unwrap_or(1)
                .max(1) as usize;
            let end = args
                .get("endLine")
                .and_then(|v| v.as_u64())
                .map(|e| e as usize)
                .unwrap_or(start + 1999);
            let mut out = String::new();
            for (i, l) in text.lines().enumerate() {
                let n = i + 1;
                if n < start {
                    continue;
                }
                if n > end {
                    break;
                }
                let line: String = l.chars().take(2000).collect();
                out.push_str(&format!("{n}: {line}\n"));
                if out.len() > READ_OUTPUT_LIMIT {
                    out.push_str(&format!(
                        "… (stopped at {} KB; read more with startLine={})\n",
                        READ_OUTPUT_LIMIT / 1024,
                        n + 1
                    ));
                    return Ok(ToolOutcome::ok(out));
                }
            }
            if end < total {
                out.push_str(&format!(
                    "… ({total} lines in all; read more with startLine={})\n",
                    end + 1
                ));
            }
            Ok(ToolOutcome::ok(out))
        }
        "write" => {
            if ctx.read_only {
                return Err("This agent is read-only.".into());
            }
            let rel_in = arg_str(args, "path")?;
            let content = arg_str(args, "content")?.to_string();
            let abs = safe_workspace_path(ws, rel_in)?;
            if is_protected_path(ws, &abs) {
                return Err(format!(
                    "{rel_in} is managed by RANDOM and cannot be changed by an agent."
                ));
            }
            if abs.exists() {
                state.locks.check_fresh(&ctx.session_id, &abs)?;
            }
            let before = std::fs::read_to_string(&abs).ok();
            let rel = rel_of(ws, &abs);
            Ok(mutate_file(ctx, &rel, &abs, content, before.as_deref()).await)
        }
        "edit" => {
            if ctx.read_only {
                return Err("This agent is read-only.".into());
            }
            let rel_in = arg_str(args, "path")?;
            let target = arg_str(args, "target")?;
            let replacement = arg_str(args, "replacement")?;
            let replace_all = args
                .get("replace_all")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if target.is_empty() {
                return Err("`target` cannot be empty; use write to create a file.".into());
            }
            let abs = safe_workspace_path(ws, rel_in)?;
            if is_protected_path(ws, &abs) {
                return Err(format!(
                    "{rel_in} is managed by RANDOM and cannot be changed by an agent."
                ));
            }
            let prev = std::fs::read_to_string(&abs)
                .map_err(|e| format!("Could not read {rel_in}: {e}"))?;
            let count = prev.matches(target).count();
            if count == 0 {
                return Err(format!(
                    "The target text was not found in {rel_in}. Read the file again and copy the exact text."
                ));
            }
            if count > 1 && !replace_all {
                return Err(format!(
                    "The target text appears {count} times in {rel_in}. Add surrounding lines so it is unique, or set replace_all."
                ));
            }
            let next = if replace_all {
                prev.replace(target, replacement)
            } else {
                prev.replacen(target, replacement, 1)
            };
            let rel = rel_of(ws, &abs);
            Ok(mutate_file(ctx, &rel, &abs, next, Some(&prev)).await)
        }
        "list" => {
            let rel = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
            let abs = safe_workspace_path(ws, rel)?;
            let rd = std::fs::read_dir(&abs).map_err(|e| format!("Could not list {rel}: {e}"))?;
            let mut out: Vec<String> = rd
                .flatten()
                .map(|e| {
                    let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
                    format!(
                        "{}{}",
                        e.file_name().to_string_lossy(),
                        if is_dir { "/" } else { "" }
                    )
                })
                .collect();
            out.sort();
            let n = out.len();
            out.truncate(500);
            let mut text = out.join("\n");
            if n > 500 {
                text.push_str(&format!("\n… {n} entries in all"));
            }
            Ok(ToolOutcome::ok(if text.is_empty() {
                "(empty folder)".into()
            } else {
                text
            }))
        }
        "glob" => {
            let pattern = arg_str(args, "pattern")?;
            let base =
                safe_workspace_path(ws, args.get("path").and_then(|v| v.as_str()).unwrap_or(""))?;
            let re = glob_to_regex(pattern).ok_or("That pattern is not valid.")?;
            let mut files = Vec::new();
            walk_files(&base, &mut files, 50_000);
            let mut hits: Vec<String> = files
                .iter()
                .map(|f| rel_of(&base, f))
                .filter(|r| re.is_match(r))
                .collect();
            hits.sort();
            let n = hits.len();
            hits.truncate(300);
            let mut text = hits.join("\n");
            if n > 300 {
                text.push_str(&format!("\n… {n} matches in all; narrow the pattern"));
            }
            Ok(ToolOutcome::ok(if text.is_empty() {
                "No files match.".into()
            } else {
                text
            }))
        }
        "search" => {
            let pattern = args
                .get("pattern")
                .or_else(|| args.get("query"))
                .and_then(|v| v.as_str())
                .ok_or("Missing `pattern`.")?;
            let ci = args
                .get("case_insensitive")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let re = regex::RegexBuilder::new(pattern)
                .case_insensitive(ci)
                .size_limit(1 << 20)
                .build()
                .or_else(|_| Regex::new(&regex::escape(pattern)))
                .map_err(|e| e.to_string())?;
            let base =
                safe_workspace_path(ws, args.get("path").and_then(|v| v.as_str()).unwrap_or(""))?;
            let name_filter = args
                .get("glob")
                .and_then(|v| v.as_str())
                .and_then(glob_to_regex);
            let max = args
                .get("max_results")
                .and_then(|v| v.as_u64())
                .unwrap_or(100)
                .clamp(1, 500) as usize;
            let mut files = Vec::new();
            if base.is_file() {
                files.push(base.clone());
            } else {
                walk_files(&base, &mut files, 50_000);
            }
            let mut hits = Vec::new();
            'outer: for f in files {
                let rel = rel_of(ws, &f);
                if let Some(nf) = &name_filter
                    && !nf.is_match(&rel)
                {
                    continue;
                }
                let Ok(meta) = std::fs::metadata(&f) else {
                    continue;
                };
                if meta.len() > 2_000_000 {
                    continue;
                }
                let Ok(bytes) = std::fs::read(&f) else {
                    continue;
                };
                if looks_binary(&bytes) {
                    continue;
                }
                let text = String::from_utf8_lossy(&bytes);
                for (i, line) in text.lines().enumerate() {
                    if re.is_match(line) {
                        hits.push(format!(
                            "{rel}:{}: {}",
                            i + 1,
                            line.trim().chars().take(300).collect::<String>()
                        ));
                        if hits.len() >= max {
                            hits.push(format!("… stopped at {max} matches"));
                            break 'outer;
                        }
                    }
                }
            }
            Ok(ToolOutcome::ok(if hits.is_empty() {
                "No matches.".into()
            } else {
                hits.join("\n")
            }))
        }
        "shell" => {
            if ctx.read_only {
                return Err("This agent is read-only and cannot run commands.".into());
            }
            let cmd = arg_str(args, "command")?;
            let policy = state.gateway.policy_for(ws, ctx.is_subagent);
            let out = gateway::run_sandboxed(
                &state.gateway,
                &ctx.session_id,
                cmd,
                ws,
                &policy,
                &super::augmented_path(),
                Some(ctx.cancel.clone()),
            )
            .await?;
            let mut text = format!("exit {}\n{}", out.exit_code, out.stdout);
            if out.enforcement == gateway::Enforcement::Advisory {
                text.push_str(
                    "\n(note: no OS sandbox on this machine; network rules are advisory)",
                );
            }
            if !out.stderr.trim().is_empty() {
                text.push_str(&format!("\nstderr:\n{}", out.stderr));
            }
            if out.stderr.contains("RANDOM network gateway blocked")
                || out.stdout.contains("RANDOM network gateway blocked")
            {
                text.push_str("\n(Network to that host is blocked by the gateway. Ask the person to allow it if it is needed.)");
            }
            Ok(ToolOutcome {
                text,
                ok: out.exit_code == 0 && !out.timed_out,
                abort: None,
                images: Vec::new(),
            })
        }
        "read_image" => {
            let question = arg_str(args, "question")?.trim().to_string();
            let io = ctx.io.clone().ok_or("Pictures cannot be read here.")?;
            let image = match args
                .get("path")
                .and_then(|v| v.as_str())
                .filter(|p| !p.trim().is_empty())
            {
                Some(rel) => image_file_as_data_url(&safe_workspace_path(ws, rel)?)?,
                None => {
                    let back = args
                        .get("back")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(1)
                        .max(1) as usize;
                    conversation_images(&state.store.list_messages(&ctx.session_id))
                        .into_iter()
                        .rev()
                        .nth(back - 1)
                        .ok_or("There is no picture in this conversation yet. Take a screenshot or give a file path.")?
                }
            };
            let current = state
                .store
                .get_session(&ctx.session_id)
                .and_then(|s| s.model);
            let (model, answer) =
                super::loop_runner::ask_vision_model(&io, &state.home, current, &image, &question)
                    .await?;
            Ok(ToolOutcome::ok(format!(
                "{model} looked at the picture:\n{answer}"
            )))
        }
        "web_fetch" => {
            let url = arg_str(args, "url")?.to_string();
            let raw = args.get("raw").and_then(|v| v.as_bool()).unwrap_or(false);
            let policy = state.gateway.policy_for(ws, ctx.is_subagent);
            state.gateway.check_url(&ctx.session_id, &policy, &url)?;
            let check_policy = policy.clone();
            let client = reqwest::Client::builder()
                .timeout(Duration::from_secs(30))
                .redirect(reqwest::redirect::Policy::custom(move |attempt| {
                    if attempt.previous().len() > 5 {
                        return attempt.error("too many redirects");
                    }
                    let host = attempt.url().host_str().unwrap_or_default().to_string();
                    let port = attempt.url().port_or_known_default().unwrap_or(443);
                    match check_policy.decide(&host, port) {
                        Ok(()) => attempt.follow(),
                        Err(e) => attempt.error(e),
                    }
                }))
                .user_agent(concat!("RANDOM/", env!("CARGO_PKG_VERSION")))
                .build()
                .map_err(|e| e.to_string())?;
            let resp = client
                .get(&url)
                .send()
                .await
                .map_err(|e| format!("Fetch failed: {e}"))?;
            let status = resp.status();
            let ctype = resp
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            // Download at most 2 MB: a huge file or an endless stream stops there.
            let mut resp = resp;
            let mut body: Vec<u8> = Vec::new();
            while let Some(chunk) = resp
                .chunk()
                .await
                .map_err(|e| format!("Fetch failed: {e}"))?
            {
                let room = FETCH_LIMIT.saturating_sub(body.len());
                body.extend_from_slice(&chunk[..chunk.len().min(room)]);
                if body.len() >= FETCH_LIMIT {
                    break;
                }
            }
            if looks_binary(&body) {
                return Ok(ToolOutcome::ok(format!(
                    "{url} returned {status} with {} bytes of {ctype} (binary).",
                    body.len()
                )));
            }
            let text = String::from_utf8_lossy(&body).to_string();
            let text = if !raw && ctype.contains("html") {
                html_to_text(&text)
            } else {
                text
            };
            let text: String = text.chars().take(60_000).collect();
            Ok(ToolOutcome {
                text: format!("{status} {url}\n\n{text}"),
                ok: status.is_success(),
                abort: None,
                images: Vec::new(),
            })
        }
        "todo_write" => {
            let raw = args.get("todos").ok_or("Missing `todos`.")?;
            let items: Vec<NativeTodoItem> =
                serde_json::from_value(raw.clone()).map_err(|e| format!("Invalid todos: {e}"))?;
            state.store.set_todos(&ctx.session_id, items.clone());
            (ctx.emit)("todo.updated", &ctx.session_id, json!(items));
            let open = items.iter().filter(|t| t.status != "completed").count();
            Ok(ToolOutcome::ok(format!(
                "Todo list saved: {} items, {open} open.",
                items.len()
            )))
        }
        "todo_read" => Ok(ToolOutcome::ok(
            serde_json::to_string_pretty(&state.store.list_todos(&ctx.session_id))
                .unwrap_or_else(|_| "[]".into()),
        )),
        "memory" => {
            let action = arg_str(args, "action")?;
            let scope = match args
                .get("scope")
                .and_then(|v| v.as_str())
                .unwrap_or("project")
            {
                "global" => memory::Scope::Global,
                _ => memory::Scope::Project,
            };
            let dir = memory::dir_for(scope, state.gateway.home(), ws);
            match action {
                "save" => {
                    if ctx.is_subagent {
                        return Err("Subagents report facts back instead of saving memory.".into());
                    }
                    let content = arg_str(args, "content")?;
                    if super::memory_guard::looks_secret(content) {
                        return Err("That looks like a secret (key, token or password). Memory never stores secrets.".into());
                    }
                    let e = memory::save(
                        &dir,
                        scope,
                        arg_str(args, "name")?,
                        args.get("description")
                            .and_then(|v| v.as_str())
                            .unwrap_or(""),
                        args.get("type")
                            .and_then(|v| v.as_str())
                            .unwrap_or("project"),
                        content,
                    )?;
                    (ctx.emit)(
                        "memory.updated",
                        &ctx.session_id,
                        json!({ "scope": scope, "name": e.name }),
                    );
                    Ok(ToolOutcome::ok(format!(
                        "Saved memory `{}` ({:?}).",
                        e.name, scope
                    )))
                }
                "read" => {
                    let name = memory::slug(arg_str(args, "name")?);
                    let e = memory::list(&dir, scope)
                        .into_iter()
                        .find(|m| m.name == name)
                        .ok_or_else(|| format!("No memory named {name}."))?;
                    Ok(ToolOutcome::ok(format!(
                        "{} ({}): {}\n\n{}",
                        e.name, e.kind, e.description, e.body
                    )))
                }
                "list" => {
                    let all = memory::list(&dir, scope);
                    Ok(ToolOutcome::ok(if all.is_empty() {
                        "No memories yet.".into()
                    } else {
                        all.iter()
                            .map(|m| format!("- {} [{}]: {}", m.name, m.kind, m.description))
                            .collect::<Vec<_>>()
                            .join("\n")
                    }))
                }
                "delete" => {
                    if ctx.is_subagent {
                        return Err("Subagents cannot delete memory.".into());
                    }
                    let gone = memory::delete(&dir, scope, arg_str(args, "name")?)?;
                    (ctx.emit)("memory.updated", &ctx.session_id, json!({ "scope": scope }));
                    Ok(ToolOutcome::ok(if gone {
                        "Deleted."
                    } else {
                        "There was no such memory."
                    }))
                }
                other => Err(format!("Unknown memory action {other}.")),
            }
        }
        "skill" => Ok(ToolOutcome::ok(prompt::skill_tool(
            ws,
            state.gateway.home(),
            args.get("name").and_then(|v| v.as_str()),
            args.get("query").and_then(|v| v.as_str()),
        )?)),
        "ask_user" => {
            let question = arg_str(args, "question")?;
            let options: Vec<QuestionOption> = args
                .get("options")
                .and_then(|o| o.as_array())
                .map(|a| {
                    a.iter()
                        .filter_map(|o| {
                            let label = o.get("label").and_then(|l| l.as_str())?.to_string();
                            Some(QuestionOption {
                                value: label.trim_end_matches("(Recommended)").trim().to_string(),
                                label,
                                description: o
                                    .get("description")
                                    .and_then(|d| d.as_str())
                                    .map(String::from),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            let multiple = args
                .get("multiple")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let answer = ask_and_wait(
                ctx,
                question,
                &options,
                multiple,
                true,
                json!({ "source": "agent" }),
            )
            .await;
            Ok(ToolOutcome::ok(format!(
                "The person answered: {}",
                answer_text(&answer)
            )))
        }
        "look" => Ok(super::look::run(args, ws).await),
        "server" => {
            let action = args.get("action").and_then(Value::as_str).unwrap_or("list");
            if ctx.read_only && !matches!(action, "list" | "logs") {
                return Err(
                    "This agent is read-only: it can list servers and read their logs only.".into(),
                );
            }
            crate::devservers::run_tool(ws, args)
                .await
                .map(ToolOutcome::ok)
        }
        "computer" => {
            if ctx.read_only || ctx.is_subagent {
                return Err(
                    "Only the main agent may use the screen, and not in read-only mode.".into(),
                );
            }
            Ok(super::computer::run(args).await)
        }
        other if super::harness::NAMES.contains(&other) => {
            if ctx.read_only && !super::harness::READ_ONLY.contains(&other) {
                return Err("This agent is read-only.".into());
            }
            super::harness::run(ctx, other, args)
                .await
                .unwrap_or_else(|| Err(format!("Unknown tool: {other}")))
        }
        other if other.starts_with("mcp__") => {
            let (server, tool) = state
                .mcp
                .resolve(other)
                .ok_or_else(|| format!("Unknown connector tool {other}."))?;
            match state.mcp.call(&server, &tool, args.clone()).await {
                Ok(t) => Ok(ToolOutcome::ok(t.chars().take(60_000).collect::<String>())),
                Err(e) => Err(format!("{server}: {e}")),
            }
        }
        other => Err(format!("Unknown tool: {other}")),
    }
}

/// Put a question to the person and wait for the answer (or an interrupt).
pub async fn ask_and_wait(
    ctx: &ToolCtx,
    question: &str,
    options: &[QuestionOption],
    multiple: bool,
    allow_other: bool,
    metadata: Value,
) -> QuestionAnswer {
    let (q, rx) = ctx.state.questions.ask(
        &ctx.session_id,
        question,
        options,
        multiple,
        allow_other,
        metadata,
    );
    (ctx.emit)("form.created", &ctx.session_id, json!({ "form": q }));
    (ctx.emit)(
        "session.status",
        &ctx.session_id,
        json!({ "status": { "type": "waiting" } }),
    );
    let answer = rx
        .await
        .unwrap_or(QuestionAnswer::Cancelled(Some("Interrupted.".into())));
    (ctx.emit)("form.replied", &ctx.session_id, json!({ "id": q.id }));
    (ctx.emit)(
        "session.status",
        &ctx.session_id,
        json!({ "status": { "type": "busy" } }),
    );
    answer
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wildcard_globs_and_permissions() {
        assert!(matches_glob("git push*", "git push origin main"));
        assert!(matches_glob("*deploy*", "npm run deploy:prod"));
        assert!(matches_glob("*| sh*", "curl x | sh -s"));
        assert!(!matches_glob("git status*", "git push"));
        assert!(matches_glob("*", ""));
        let rules = vec![
            PermissionRule {
                action: "shell".into(),
                resource: "*".into(),
                effect: "allow".into(),
            },
            PermissionRule {
                action: "shell".into(),
                resource: "git push*".into(),
                effect: "ask".into(),
            },
            PermissionRule {
                action: "shell".into(),
                resource: "docker system prune*".into(),
                effect: "deny".into(),
            },
        ];
        assert_eq!(evaluate_permission(&rules, "shell", "ls -la"), "allow");
        assert_eq!(evaluate_permission(&rules, "shell", "git push -f"), "ask");
        assert_eq!(
            evaluate_permission(&rules, "shell", "docker system prune -a"),
            "deny"
        );
        assert_eq!(evaluate_permission(&[], "read", "a"), "allow");
        assert_eq!(evaluate_permission(&[], "edit", "a"), "ask");
        assert_eq!(evaluate_permission(&[], "mcp__x__y", "*"), "ask");
    }

    #[test]
    fn paths_stay_inside_the_workspace() {
        let root = std::env::temp_dir().join(format!("random-tools-paths-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        assert!(safe_workspace_path(&root, "../etc/passwd").is_err());
        assert!(safe_workspace_path(&root, "/etc/passwd").is_err());
        assert!(safe_workspace_path(&root, "src/main.rs").is_ok());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("/etc", root.join("escape")).ok();
            assert!(safe_workspace_path(&root, "escape/hosts").is_err());
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn globs_translate_to_path_regexes() {
        let re = glob_to_regex("src/**/*.tsx").unwrap();
        assert!(re.is_match("src/ui/a.tsx"));
        assert!(re.is_match("src/a.tsx"));
        assert!(!re.is_match("lib/a.tsx"));
        let any = glob_to_regex("*.md").unwrap();
        assert!(any.is_match("docs/STATUS.md") && any.is_match("README.md"));
        let alt = glob_to_regex("*.{ts,tsx}").unwrap();
        assert!(alt.is_match("a/b.ts") && alt.is_match("b.tsx") && !alt.is_match("b.js"));
    }

    #[test]
    fn html_becomes_readable_text() {
        let t = html_to_text(
            "<html><style>x{}</style><h1>Title</h1><p>Hello &amp; welcome</p><script>evil()</script></html>",
        );
        assert_eq!(t, "Title\n\nHello & welcome");
    }

    #[test]
    fn changed_line_counts() {
        assert_eq!(count_changed_lines("a\nb\nc", "a\nB\nc\nd"), (2, 1));
    }
}

#[cfg(test)]
mod read_image_tests {
    use super::*;

    #[test]
    fn finds_pictures_in_the_conversation_newest_last() {
        let mut a = super::super::store::NativeMessage::new("s", "user", "shot".into());
        a.files = Some(vec![
            json!({ "uri": "data:image/png;base64,AAA" }),
            json!({ "uri": "data:text/plain,hi" }),
        ]);
        let mut b = super::super::store::NativeMessage::new("s", "user", "later".into());
        b.files = Some(vec![json!({ "uri": "data:image/jpeg;base64,BBB" })]);
        let c = super::super::store::NativeMessage::new("s", "assistant", "no files".into());
        assert_eq!(
            conversation_images(&[a, c, b]),
            vec![
                "data:image/png;base64,AAA".to_string(),
                "data:image/jpeg;base64,BBB".to_string()
            ]
        );
    }

    #[test]
    fn reads_image_files_only() {
        let dir = std::env::temp_dir().join(format!("rimg-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a.png"), b"png").unwrap();
        std::fs::write(dir.join("a.txt"), b"txt").unwrap();
        assert_eq!(
            image_file_as_data_url(&dir.join("a.png")).unwrap(),
            "data:image/png;base64,cG5n"
        );
        assert!(image_file_as_data_url(&dir.join("a.txt")).is_err());
        assert!(image_file_as_data_url(&dir.join("gone.png")).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
