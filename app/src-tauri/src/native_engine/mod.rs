//! RANDOM native Rust engine: managed Tauri state + IPC commands.
//!
//! Modules: `loop_runner` (agent loop, queue/steer, compaction), `tools` (built-in tools + permissions),
//! `gateway` (egress policy, proxy, OS sandbox), `locks` (workspace leases), `txn` (checkpoint → scratch →
//! verify → commit), `questions` (decision gates), `prompt` (agents, instructions, memory, skills), `memory`,
//! `mcp` (connector client), `tracing` (OpenTelemetry spans), `store` (sessions, JSONL messages).

pub mod anthropic;
pub mod code_index;
pub mod compaction;
pub mod composer;
pub mod computer;
pub mod gateway;
pub mod harness;
pub mod locks;
pub mod look;
pub mod loop_runner;
pub mod mcp;
pub mod mcp_oauth;
pub mod memory;
pub mod memory_guard;
pub mod prompt;
pub mod provider_keys;
pub mod questions;
pub mod store;
pub mod stream;
pub mod tools;
pub mod tracing;
pub mod txn;

use serde::Serialize;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};

use code_index::SymbolEntry;
use loop_runner::{
    Delivery, EngineSettings, NativeEngineState, NativeModelInfo, NativeProviderInfo,
    SubmitOutcome, default_config_path, production_io, read_config, read_config_catalog,
};
use store::{ModelRef, NativeMessage, NativeSession, NativeStore, NativeTodoItem, PermissionRule};
use tools::{PendingPermission, PermissionDecision, safe_workspace_path};

pub type SharedNativeEngine = Arc<NativeEngineState>;

pub fn create_state() -> SharedNativeEngine {
    Arc::new(NativeEngineState::new(NativeStore::default_root()))
}

fn emit(app: &AppHandle, kind: &str, session_id: &str, data: Value) {
    let _ = app.emit(
        "native-engine-event",
        loop_runner::NativeEngineEvent {
            kind: kind.into(),
            session_id: session_id.into(),
            data,
        },
    );
}

/// While developing (`tauri dev`), the repo's `config/` stands in for the bundled resources.
#[cfg(debug_assertions)]
fn dev_config_dir() -> Option<PathBuf> {
    let dev = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("config");
    dev.join("skills").is_dir().then_some(dev)
}

#[cfg(not(debug_assertions))]
fn dev_config_dir() -> Option<PathBuf> {
    None
}

/// Startup: bundled agents/skills, gateway events to the screen, connectors.
pub fn start(app: &AppHandle, state: SharedNativeEngine) {
    use tauri::Manager;
    computer::set_app(app);
    crate::devservers::global().set_app(app);
    let bundled = app
        .path()
        .resource_dir()
        .ok()
        .filter(|d| d.join("skills").is_dir())
        .or_else(dev_config_dir);
    if let Some(b) = bundled {
        prompt::set_bundled_dir(b);
    }
    let sink_app = app.clone();
    state
        .gateway
        .set_sink(Arc::new(move |rec: gateway::EgressRecord| {
            if !rec.allowed {
                emit(
                    &sink_app,
                    "gateway.blocked",
                    &rec.session_id.clone(),
                    json!(rec),
                );
            }
        }));
    let app2 = app.clone();
    // Weak: the callback lives inside the engine state it reports on.
    let (app3, st3) = (app.clone(), Arc::downgrade(&state));
    state.mcp.set_on_change(Arc::new(move || {
        if let Some(st) = st3.upgrade() {
            emit(&app3, "mcp.status.changed", "", json!(st.mcp.status()));
        }
    }));
    tauri::async_runtime::spawn(async move {
        reload_mcp(&app2, &state).await;
    });
}

async fn reload_mcp(app: &AppHandle, state: &SharedNativeEngine) {
    let cfg = default_config_path()
        .and_then(|p| read_config(&p))
        .unwrap_or(Value::Null);
    state
        .mcp
        .configure(mcp::parse_config(&cfg, &state.home))
        .await;
    emit(app, "mcp.status.changed", "", json!(state.mcp.status()));
    state.mcp.retry_failed();
    state.mcp.connect_all(&state.home).await;
    emit(app, "mcp.status.changed", "", json!(state.mcp.status()));
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeEngineStatus {
    pub version: String,
    pub session_count: usize,
    pub active_mcp_servers: usize,
    pub indexed_files: usize,
    pub home_dir: String,
    pub sandbox: String,
    pub config_found: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeFileEntry {
    pub path: String,
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
}

#[tauri::command(async)]
pub fn native_engine_status(state: State<'_, SharedNativeEngine>) -> NativeEngineStatus {
    let pol = state.gateway.policy_for(&state.home, false);
    NativeEngineStatus {
        version: concat!(env!("CARGO_PKG_VERSION"), "-native").into(),
        session_count: state.store.session_count(),
        active_mcp_servers: state.mcp.running_count(),
        indexed_files: state.code_index.indexed_file_count(),
        home_dir: state.home.to_string_lossy().into_owned(),
        sandbox: format!("{:?}", gateway::enforcement_available(&pol)).to_lowercase(),
        config_found: default_config_path().is_some(),
    }
}

#[tauri::command(async)]
pub fn native_engine_session_list(
    state: State<'_, SharedNativeEngine>,
    archived: Option<bool>,
    include_subagents: Option<bool>,
) -> Vec<NativeSession> {
    state
        .store
        .list_sessions_with(archived, include_subagents.unwrap_or(false))
}

#[tauri::command(async)]
pub fn native_engine_subagent_list(
    state: State<'_, SharedNativeEngine>,
    parent_session_id: String,
) -> Vec<NativeSession> {
    state.store.list_subagents(&parent_session_id)
}

#[tauri::command(async)]
pub fn native_engine_session_create(
    app: AppHandle,
    state: State<'_, SharedNativeEngine>,
    directory: String,
    agent: Option<String>,
    model: Option<ModelRef>,
    permissions: Option<Vec<PermissionRule>>,
) -> Result<NativeSession, String> {
    if !Path::new(&directory).is_dir() {
        return Err(format!("{directory} is not a folder."));
    }
    let s = state
        .store
        .create_session(directory, agent, model, permissions.unwrap_or_default());
    emit(&app, "session.created", &s.id, json!({}));
    emit(&app, "project.updated", "", json!({}));
    Ok(s)
}

#[tauri::command(async)]
pub fn native_engine_session_get(
    state: State<'_, SharedNativeEngine>,
    session_id: String,
) -> Result<NativeSession, String> {
    state
        .store
        .get_session(&session_id)
        .ok_or_else(|| format!("Session not found: {session_id}"))
}

#[tauri::command(async)]
pub fn native_engine_session_update(
    app: AppHandle,
    state: State<'_, SharedNativeEngine>,
    session_id: String,
    title: Option<String>,
    archived: Option<bool>,
    metadata: Option<Value>,
) -> Result<NativeSession, String> {
    let s = state
        .store
        .update_session(&session_id, title, archived, metadata)
        .ok_or_else(|| format!("Session not found: {session_id}"))?;
    emit(
        &app,
        if s.archived {
            "session.archived"
        } else {
            "session.metadata.updated"
        },
        &session_id,
        json!({}),
    );
    Ok(s)
}

#[tauri::command(async)]
pub fn native_engine_session_move(
    app: AppHandle,
    state: State<'_, SharedNativeEngine>,
    session_id: String,
    directory: String,
) -> Result<NativeSession, String> {
    if !Path::new(&directory).is_dir() {
        return Err(format!("{directory} is not a folder."));
    }
    if state.is_running(&session_id) {
        return Err("Stop the agent before moving the session.".into());
    }
    let s = state
        .store
        .move_session(&session_id, directory)
        .ok_or("Session not found.")?;
    emit(&app, "session.moved", &session_id, json!({}));
    emit(&app, "project.updated", "", json!({}));
    Ok(s)
}

#[tauri::command(async)]
pub fn native_engine_session_remove(
    app: AppHandle,
    state: State<'_, SharedNativeEngine>,
    session_id: String,
) -> bool {
    state.interrupt(&session_id);
    state.gateway.stop_session(&session_id);
    state.locks.forget_session(&session_id);
    let ok = state.store.remove_session(&session_id);
    if ok {
        emit(&app, "session.deleted", &session_id, json!({}));
    }
    ok
}

#[tauri::command(async)]
pub fn native_engine_switch_agent(
    app: AppHandle,
    state: State<'_, SharedNativeEngine>,
    session_id: String,
    agent: String,
) -> Result<NativeSession, String> {
    let s = state
        .store
        .switch_agent(&session_id, agent)
        .ok_or_else(|| format!("Session not found: {session_id}"))?;
    emit(
        &app,
        "session.agent.selected",
        &session_id,
        json!({ "agent": s.agent }),
    );
    Ok(s)
}

#[tauri::command(async)]
pub fn native_engine_switch_model(
    app: AppHandle,
    state: State<'_, SharedNativeEngine>,
    session_id: String,
    model: ModelRef,
) -> Result<NativeSession, String> {
    let s = state
        .store
        .switch_model(&session_id, model)
        .ok_or_else(|| format!("Session not found: {session_id}"))?;
    emit(
        &app,
        "session.model.selected",
        &session_id,
        json!({ "model": s.model }),
    );
    Ok(s)
}

#[tauri::command(async)]
pub fn native_engine_messages(
    state: State<'_, SharedNativeEngine>,
    session_id: String,
) -> Vec<NativeMessage> {
    state.store.list_messages(&session_id)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessagePage {
    pub messages: Vec<NativeMessage>,
    /// Pass as `before` for the page before this one; None at the start of the session.
    pub next: Option<String>,
}

/// The newest messages of a session (or those before `before`): the window shows a long session from its end
/// instead of receiving the whole history on every refresh.
#[tauri::command(async)]
pub fn native_engine_messages_page(
    state: State<'_, SharedNativeEngine>,
    session_id: String,
    limit: Option<usize>,
    before: Option<String>,
) -> MessagePage {
    let all = state.store.list_messages(&session_id);
    let (messages, next) =
        store::page_messages(&all, limit.unwrap_or(80).clamp(1, 500), before.as_deref());
    MessagePage { messages, next }
}

/// Ids of the sessions with a turn running now.
#[tauri::command(async)]
pub fn native_engine_active(state: State<'_, SharedNativeEngine>) -> Vec<String> {
    state.running_sessions()
}

#[tauri::command(async)]
pub fn native_engine_todos(
    state: State<'_, SharedNativeEngine>,
    session_id: String,
) -> Vec<NativeTodoItem> {
    state.store.list_todos(&session_id)
}

/// Send a message: starts a turn, or steers / queues into the running one.
#[tauri::command(async)]
pub fn native_engine_prompt(
    app: AppHandle,
    state: State<'_, SharedNativeEngine>,
    session_id: String,
    text: String,
    delivery: Option<String>,
    files: Option<Vec<Value>>,
) -> Result<SubmitOutcome, String> {
    let io = production_io(app)?;
    loop_runner::submit_with_files(
        state.inner(),
        io,
        &session_id,
        text,
        Delivery::parse(delivery.as_deref()),
        files,
    )
}

#[tauri::command(async)]
pub fn native_engine_inbox(state: State<'_, SharedNativeEngine>, session_id: String) -> Value {
    state.pending_inbox(&session_id)
}

#[tauri::command(async)]
pub fn native_engine_inbox_withdraw(
    app: AppHandle,
    state: State<'_, SharedNativeEngine>,
    session_id: String,
    id: String,
) -> Option<String> {
    let text = state.withdraw(&session_id, &id);
    if text.is_some() {
        emit(
            &app,
            "session.inbox.cancelled",
            &session_id,
            json!({ "id": id }),
        );
    }
    text
}

#[tauri::command(async)]
pub fn native_engine_interrupt(
    app: AppHandle,
    state: State<'_, SharedNativeEngine>,
    session_id: String,
) -> Value {
    let (interrupted, returned) = state.interrupt(&session_id);
    if !returned.is_empty() {
        emit(
            &app,
            "session.inbox.cancelled",
            &session_id,
            json!({ "returned": returned }),
        );
    }
    json!({ "interrupted": interrupted, "returned": returned })
}

#[tauri::command(async)]
pub fn native_engine_permission_list(
    state: State<'_, SharedNativeEngine>,
) -> Vec<PendingPermission> {
    state.permissions.list()
}

#[tauri::command(async)]
pub fn native_engine_permission_reply(
    app: AppHandle,
    state: State<'_, SharedNativeEngine>,
    request_id: String,
    decision: String,
    message: Option<String>,
) -> bool {
    let req = state
        .permissions
        .reply(&request_id, PermissionDecision { decision, message });
    if let Some(r) = &req {
        emit(
            &app,
            "permission.replied",
            &r.session_id,
            json!({ "requestID": request_id }),
        );
    }
    req.is_some()
}

/// Rules saved with "Always allow" (per session).
#[tauri::command(async)]
pub fn native_engine_permission_saved(state: State<'_, SharedNativeEngine>) -> Vec<Value> {
    state
        .store
        .list_sessions(None)
        .into_iter()
        .flat_map(|s| {
            let sid = s.id.clone();
            let title = s.title.clone();
            s.permissions
                .into_iter()
                .map(move |r| json!({ "sessionID": sid, "sessionTitle": title, "action": r.action, "resource": r.resource, "effect": r.effect }))
        })
        .collect()
}

#[tauri::command(async)]
pub fn native_engine_permission_saved_remove(
    state: State<'_, SharedNativeEngine>,
    session_id: String,
    rule: PermissionRule,
) -> bool {
    state.store.remove_permission_rule(&session_id, &rule)
}

#[tauri::command(async)]
pub fn native_engine_question_list(
    state: State<'_, SharedNativeEngine>,
) -> Vec<questions::PendingQuestion> {
    state.questions.list(None)
}

#[tauri::command(async)]
pub fn native_engine_question_reply(
    state: State<'_, SharedNativeEngine>,
    id: String,
    answer: serde_json::Map<String, Value>,
) -> bool {
    state
        .questions
        .reply(&id, questions::QuestionAnswer::Answered(answer))
        .is_some()
}

#[tauri::command(async)]
pub fn native_engine_question_cancel(
    state: State<'_, SharedNativeEngine>,
    id: String,
    message: Option<String>,
) -> bool {
    state
        .questions
        .reply(&id, questions::QuestionAnswer::Cancelled(message))
        .is_some()
}

#[tauri::command]
pub async fn native_engine_file_list(
    directory: String,
    path: Option<String>,
) -> Result<Vec<NativeFileEntry>, String> {
    tokio::task::spawn_blocking(move || file_list_blocking(directory, path))
        .await
        .map_err(|e| e.to_string())?
}

fn file_list_blocking(
    directory: String,
    path: Option<String>,
) -> Result<Vec<NativeFileEntry>, String> {
    let root = PathBuf::from(&directory);
    let target = safe_workspace_path(&root, path.as_deref().unwrap_or(""))?;
    let rd = std::fs::read_dir(&target).map_err(|e| format!("Could not list folder: {e}"))?;
    let mut out = Vec::new();
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let abs = entry.path();
        let rel = abs
            .strip_prefix(&root)
            .unwrap_or(&abs)
            .to_string_lossy()
            .replace('\\', "/");
        out.push(NativeFileEntry {
            path: rel,
            name,
            kind: if abs.is_dir() {
                "directory".into()
            } else {
                "file".into()
            },
        });
    }
    out.sort_by(|a, b| {
        (a.kind != "directory", a.name.to_lowercase())
            .cmp(&(b.kind != "directory", b.name.to_lowercase()))
    });
    Ok(out)
}

/// Make a new folder (and any missing folders above it) for the folder picker's "New folder". Same rules as the
/// agent's `use_folder`: a full path, no `..`, never the home folder or the disk itself.
#[tauri::command(async)]
pub fn native_engine_make_folder(
    state: State<'_, SharedNativeEngine>,
    path: String,
) -> Result<String, String> {
    let p = tools::chat_folder_target(&state.home, &path, true)?;
    Ok(p.to_string_lossy().into_owned())
}

#[tauri::command(async)]
pub fn native_engine_file_read(directory: String, path: String) -> Result<Vec<u8>, String> {
    let abs = safe_workspace_path(PathBuf::from(&directory).as_path(), &path)?;
    // The editor and previews open files up to 50 MB; bigger ones would freeze the window.
    let size = std::fs::metadata(&abs).map(|m| m.len()).unwrap_or(0);
    if size > 50 * 1024 * 1024 {
        return Err(format!(
            "{path} is {} MB, too large to open here. Open it in another app.",
            size / (1024 * 1024)
        ));
    }
    std::fs::read(&abs).map_err(|e| format!("Could not read {path}: {e}"))
}

/// The person saves a file from the editor. Waits for any agent holding the file, writes atomically, and
/// optionally refuses when the file changed on disk since the editor loaded it (`expected_hash`).
#[tauri::command]
pub async fn native_engine_file_write(
    app: AppHandle,
    state: State<'_, SharedNativeEngine>,
    directory: String,
    path: String,
    payload: Vec<u8>,
    expected_hash: Option<String>,
) -> Result<String, String> {
    let root = PathBuf::from(&directory);
    let abs = safe_workspace_path(&root, &path)?;
    let guard = state
        .locks
        .acquire(
            &root,
            std::slice::from_ref(&abs),
            "person",
            Duration::from_secs(5),
        )
        .await
        .map_err(|c| {
            format!(
                "An agent is changing {path} right now. Try again in a moment. ({})",
                c.holder
            )
        })?;
    if let Some(expected) = expected_hash
        && let Ok(current) = std::fs::read(&abs)
        && format!("{:016x}", locks::content_hash(&current)) != expected
    {
        return Err("CHANGED_ON_DISK".into());
    }
    if let Some(parent) = abs.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = abs.with_file_name(format!(
        ".{}.random-save",
        abs.file_name().and_then(|n| n.to_str()).unwrap_or("file")
    ));
    std::fs::write(&tmp, &payload).map_err(|e| format!("Could not write {path}: {e}"))?;
    if let Ok(meta) = std::fs::metadata(&abs) {
        let _ = std::fs::set_permissions(&tmp, meta.permissions());
    }
    std::fs::rename(&tmp, &abs).map_err(|e| format!("Could not write {path}: {e}"))?;
    drop(guard);
    emit(
        &app,
        "file.edited",
        "",
        json!({ "directory": directory, "path": path }),
    );
    Ok(format!("{:016x}", locks::content_hash(&payload)))
}

/// Content hash of a file as the editor loaded it (for save conflict checks).
#[tauri::command(async)]
pub fn native_engine_file_hash(directory: String, path: String) -> Result<String, String> {
    let abs = safe_workspace_path(PathBuf::from(&directory).as_path(), &path)?;
    let bytes = std::fs::read(&abs).map_err(|e| e.to_string())?;
    Ok(format!("{:016x}", locks::content_hash(&bytes)))
}

#[tauri::command(async)]
pub fn native_engine_code_index_query(
    state: State<'_, SharedNativeEngine>,
    directory: String,
    query: String,
) -> Vec<SymbolEntry> {
    state
        .code_index
        .update_workspace(PathBuf::from(&directory).as_path());
    state.code_index.query(&query, 40)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeFileDiff {
    pub file: String,
    pub additions: u64,
    pub deletions: u64,
    /// "added" | "deleted" | "modified"
    pub status: String,
    /// The unified diff, when the engine made it (folders git does not track).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub patch: Option<String>,
}

/// A file's change as a unified diff and its added / removed line counts.
/// A file's change as counts and a unified patch. Line diffs of big files are slow (about a second for a chat
/// that rewrote a few thousand lines) and the Changes count asks again after every step, so results are kept by
/// content: the same before/after is never diffed twice.
pub fn file_change_diff(path: &str, before: Option<&str>, after: Option<&str>) -> NativeFileDiff {
    use std::hash::{Hash, Hasher};
    static CACHE: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<u64, NativeFileDiff>>,
    > = std::sync::OnceLock::new();
    let key = {
        let mut h = std::collections::hash_map::DefaultHasher::new();
        (path, before, after).hash(&mut h);
        h.finish()
    };
    let cache = CACHE.get_or_init(std::sync::Mutex::default);
    if let Some(hit) = cache.lock().unwrap_or_else(|p| p.into_inner()).get(&key) {
        return hit.clone();
    }
    let out = file_change_diff_uncached(path, before, after);
    let mut c = cache.lock().unwrap_or_else(|p| p.into_inner());
    if c.len() >= 2000 {
        c.clear();
    }
    c.insert(key, out.clone());
    out
}

fn file_change_diff_uncached(
    path: &str,
    before: Option<&str>,
    after: Option<&str>,
) -> NativeFileDiff {
    let (a, b) = (before.unwrap_or(""), after.unwrap_or(""));
    let diff = similar::TextDiff::from_lines(a, b);
    let (mut additions, mut deletions) = (0u64, 0u64);
    for c in diff.iter_all_changes() {
        match c.tag() {
            similar::ChangeTag::Insert => additions += 1,
            similar::ChangeTag::Delete => deletions += 1,
            similar::ChangeTag::Equal => {}
        }
    }
    let old = if before.is_some() {
        format!("a/{path}")
    } else {
        "/dev/null".into()
    };
    let new = if after.is_some() {
        format!("b/{path}")
    } else {
        "/dev/null".into()
    };
    let patch = format!(
        "diff --git a/{path} b/{path}\n{}",
        diff.unified_diff().context_radius(3).header(&old, &new)
    );
    NativeFileDiff {
        file: path.into(),
        additions,
        deletions,
        status: match (before.is_some(), after.is_some()) {
            (false, _) => "added".into(),
            (_, false) => "deleted".into(),
            _ => "modified".into(),
        },
        patch: Some(patch),
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeShellOutput {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
}

#[tauri::command(async)]
pub fn native_engine_providers() -> Vec<NativeProviderInfo> {
    default_config_path()
        .map(|c| read_config_catalog(&c).0)
        .unwrap_or_default()
}

#[tauri::command(async)]
pub fn native_engine_models() -> Vec<NativeModelInfo> {
    default_config_path()
        .map(|c| read_config_catalog(&c).1)
        .unwrap_or_default()
}

#[tauri::command(async)]
pub fn native_engine_model_default() -> Option<ModelRef> {
    read_config_catalog(&default_config_path()?).2
}

#[tauri::command(async)]
pub fn native_engine_agents(
    state: State<'_, SharedNativeEngine>,
    directory: Option<String>,
) -> Vec<prompt::AgentDef> {
    let ws = directory
        .map(PathBuf::from)
        .unwrap_or_else(|| state.home.clone());
    let cfg = default_config_path().and_then(|p| read_config(&p));
    prompt::list_agents(&ws, &state.home, cfg.as_ref())
}

/// `@` in the message box: files and folders of the session's folder matching what was typed. Off the main thread:
/// a large folder without git takes a moment to walk.
#[tauri::command]
pub async fn native_engine_file_search(
    directory: String,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<composer::FileHit>, String> {
    let root = PathBuf::from(&directory);
    if !root.is_dir() {
        return Err("The session's folder no longer exists.".into());
    }
    let limit = limit.unwrap_or(20).clamp(1, 100);
    tauri::async_runtime::spawn_blocking(move || composer::search_files(&root, &query, limit))
        .await
        .map_err(|e| format!("The file search stopped: {e}"))
}

/// `/` in the message box: saved commands for this folder (personal and project).
#[tauri::command(async)]
pub fn native_engine_commands(
    state: State<'_, SharedNativeEngine>,
    directory: Option<String>,
) -> Vec<composer::SavedCommand> {
    let ws = directory
        .map(PathBuf::from)
        .unwrap_or_else(|| state.home.clone());
    composer::list_commands(&ws, &state.home)
}

#[tauri::command(async)]
pub fn native_engine_skills(
    state: State<'_, SharedNativeEngine>,
    directory: Option<String>,
) -> Vec<prompt::SkillDef> {
    let ws = directory
        .map(PathBuf::from)
        .unwrap_or_else(|| state.home.clone());
    prompt::list_skills(&ws, &state.home)
}

#[tauri::command]
pub async fn native_engine_context_usage(
    state: State<'_, SharedNativeEngine>,
    session_id: String,
) -> Result<Option<Value>, String> {
    // Builds the whole prompt (instruction and skill files): a blocking thread keeps the async workers free.
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let t = std::time::Instant::now();
        let out = default_config_path()
            .and_then(|cfg| loop_runner::context_usage(&st, &cfg, &session_id));
        note_slow("native_engine_context_usage", t);
        out
    })
    .await
    .map_err(|e| e.to_string())
}

/// The engine's own time for a call, in the app log when it is slow: set beside the window's "slow call" lines, it
/// tells engine work from time spent waiting for the window.
fn note_slow(name: &str, started: std::time::Instant) {
    let ms = started.elapsed().as_millis();
    if ms >= 300 {
        crate::crash_log::append_app_log(&format!("[engine] [perf] {name} took {ms} ms"));
    }
}

/// What the latest turn actually loaded into the model (instructions, memory, skills, agent).
#[tauri::command(async)]
pub fn native_engine_context_loaded(
    state: State<'_, SharedNativeEngine>,
    session_id: String,
) -> Vec<prompt::LoadedSource> {
    state.loaded_sources(&session_id)
}

#[tauri::command]
pub async fn native_engine_compact(
    app: AppHandle,
    state: State<'_, SharedNativeEngine>,
    session_id: String,
    focus: Option<String>,
) -> Result<Value, String> {
    let io = production_io(app)?;
    let (before, after) =
        loop_runner::compact_session(state.inner().clone(), io, session_id, focus).await?;
    Ok(json!({ "tokensBefore": before, "tokensAfter": after }))
}

#[tauri::command(async)]
pub fn native_engine_checkpoints(
    state: State<'_, SharedNativeEngine>,
    session_id: String,
) -> Result<Vec<txn::CheckpointManifest>, String> {
    let s = state
        .store
        .get_session(&session_id)
        .ok_or("Session not found.")?;
    Ok(state
        .txn
        .list_checkpoints(Path::new(&s.directory), &session_id))
}

#[tauri::command(async)]
pub fn native_engine_revert_turn(
    app: AppHandle,
    state: State<'_, SharedNativeEngine>,
    session_id: String,
    turn_id: String,
) -> Result<Vec<String>, String> {
    if state.is_running(&session_id) {
        return Err("Stop the agent before rolling back.".into());
    }
    let s = state
        .store
        .get_session(&session_id)
        .ok_or("Session not found.")?;
    let files = state
        .txn
        .revert_turn(Path::new(&s.directory), &session_id, &turn_id)?;
    emit(
        &app,
        "session.revert.committed",
        &session_id,
        json!({ "turnId": turn_id, "files": files }),
    );
    Ok(files)
}

#[tauri::command(async)]
pub fn native_engine_gateway_get(
    state: State<'_, SharedNativeEngine>,
    directory: Option<String>,
) -> Value {
    let cfg = state.gateway.global_config();
    let ws = directory
        .map(PathBuf::from)
        .unwrap_or_else(|| state.home.clone());
    let pol = state.gateway.policy_for(&ws, false);
    json!({
        "config": cfg,
        "effective": pol,
        "enforcement": gateway::enforcement_available(&pol),
        "defaults": { "allow": gateway::DEFAULT_ALLOW, "denyRead": gateway::DEFAULT_DENY_READ },
    })
}

#[tauri::command(async)]
pub fn native_engine_gateway_set(
    state: State<'_, SharedNativeEngine>,
    config: gateway::GatewayConfig,
) -> Result<(), String> {
    state.gateway.save_global_config(&config)
}

#[tauri::command(async)]
pub fn native_engine_gateway_allow_host(
    state: State<'_, SharedNativeEngine>,
    directory: String,
    host: String,
) -> Result<(), String> {
    state
        .gateway
        .allow_host_for_project(Path::new(&directory), &host)
}

#[tauri::command(async)]
pub fn native_engine_gateway_recent(
    state: State<'_, SharedNativeEngine>,
) -> Vec<gateway::EgressRecord> {
    state.gateway.recent()
}

#[tauri::command(async)]
pub fn native_engine_locks(state: State<'_, SharedNativeEngine>) -> Vec<locks::LeaseInfo> {
    state.locks.leases()
}

#[tauri::command(async)]
pub fn native_engine_memory_list(
    state: State<'_, SharedNativeEngine>,
    directory: Option<String>,
) -> Vec<memory::MemoryEntry> {
    let ws = directory
        .map(PathBuf::from)
        .unwrap_or_else(|| state.home.clone());
    let mut out = memory::list(
        &memory::dir_for(memory::Scope::Global, &state.home, &ws),
        memory::Scope::Global,
    );
    if ws != state.home {
        let legacy = ws.join(".random").join("memory.md");
        let pdir = memory::dir_for(memory::Scope::Project, &state.home, &ws);
        memory::migrate_legacy_file(&legacy, &pdir, memory::Scope::Project);
        out.extend(memory::list(&pdir, memory::Scope::Project));
    }
    out
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn native_engine_memory_save(
    state: State<'_, SharedNativeEngine>,
    directory: Option<String>,
    scope: memory::Scope,
    name: String,
    description: String,
    kind: String,
    body: String,
) -> Result<memory::MemoryEntry, String> {
    if memory_guard::looks_secret(&body) {
        return Err(
            "That looks like a secret (key, token or password). Memory never stores secrets."
                .into(),
        );
    }
    let ws = directory
        .map(PathBuf::from)
        .unwrap_or_else(|| state.home.clone());
    memory::save(
        &memory::dir_for(scope, &state.home, &ws),
        scope,
        &name,
        &description,
        &kind,
        &body,
    )
}

#[tauri::command(async)]
pub fn native_engine_memory_delete(
    state: State<'_, SharedNativeEngine>,
    directory: Option<String>,
    scope: memory::Scope,
    name: String,
) -> Result<bool, String> {
    let ws = directory
        .map(PathBuf::from)
        .unwrap_or_else(|| state.home.clone());
    memory::delete(&memory::dir_for(scope, &state.home, &ws), scope, &name)
}

/// Where the shared model/connector config lives (created with an empty shape when missing).
/// The provider entry with the models a key can use: new ones added, ones the person turned off (`disabled`,
/// `hidden`) or renamed kept as they are. No key is written into the file (it stays in the keychain).
pub fn merge_provider_models(
    mut config: Value,
    provider_id: &str,
    name: &str,
    models: serde_json::Map<String, Value>,
) -> Value {
    if !config.is_object() {
        config = json!({});
    }
    if !config.get("providers").is_some_and(Value::is_object) {
        config["providers"] = json!({});
    }
    let entry = &mut config["providers"][provider_id];
    if !entry.is_object() {
        *entry = json!({});
    }
    if entry
        .get("name")
        .and_then(Value::as_str)
        .is_none_or(|n| n.trim().is_empty())
    {
        entry["name"] = json!(name);
    }
    if !entry.get("models").is_some_and(Value::is_object) {
        entry["models"] = json!({});
    }
    for (id, m) in models {
        let slot = &mut entry["models"][&id];
        if slot.is_object() {
            for (k, v) in m.as_object().into_iter().flatten() {
                if slot.get(k).is_none() {
                    slot[k] = v.clone();
                }
            }
        } else {
            *slot = m;
        }
    }
    config
}

/// Settings → Models → Add a provider, "With an API key": the key goes into the system keychain (never into a
/// file or back to the screen). For native Claude the models the key can use are listed in the config so the
/// pickers show them; that call also proves the key works. Returns how many models it can use (0 = not listed).
#[tauri::command]
pub async fn native_engine_provider_key_set(
    state: State<'_, SharedNativeEngine>,
    provider_id: String,
    key: String,
) -> Result<usize, String> {
    let key = provider_keys::check_shape(&key)?;
    let id = provider_id.trim().to_string();
    if !provider_keys::valid_id(&id) {
        return Err("That provider id is not valid.".into());
    }
    let cfg_path = state
        .home
        .join(".config")
        .join("opencode")
        .join("opencode.json");
    let current = loop_runner::read_config(&cfg_path).unwrap_or_else(|| json!({}));
    let entry = current
        .pointer(&format!("/providers/{id}"))
        .cloned()
        .unwrap_or(Value::Null);
    let configured_base = entry
        .pointer("/settings/baseURL")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string);
    let (name, models) = if anthropic::kind_of(&id, &entry) == anthropic::ProviderKind::Anthropic {
        let base = configured_base.unwrap_or_else(|| anthropic::API_BASE.to_string());
        let models = anthropic::list_models(&base, &key)
            .await
            .map_err(|e| friendly_key_error(&e))?;
        ("Claude".to_string(), models)
    } else {
        let base = configured_base
            .or_else(|| loop_runner::provider_defaults(&id).map(|d| d.0.to_string()))
            .ok_or_else(|| format!("RANDOM does not know where \"{id}\" answers. Add it as a Gateway with its address."))?;
        (id.clone(), openai_compatible_models(&base, &key).await?)
    };
    let count = models.len();
    {
        let next = merge_provider_models(current.clone(), &id, &name, models);
        if next != current {
            std::fs::create_dir_all(cfg_path.parent().unwrap_or(Path::new(".")))
                .map_err(|e| format!("Could not prepare the settings folder: {e}"))?;
            if cfg_path.exists() {
                let backup = cfg_path.with_extension("json.random-backup");
                std::fs::copy(&cfg_path, &backup)
                    .map_err(|e| format!("Could not back up the settings file: {e}"))?;
            }
            let text = serde_json::to_string_pretty(&next).map_err(|e| e.to_string())?;
            std::fs::write(&cfg_path, format!("{text}\n"))
                .map_err(|e| format!("Could not save the settings file: {e}"))?;
        }
    }
    provider_keys::set(&id, &key)?;
    Ok(count)
}

/// `GET {base}/models` of an OpenAI-compatible provider: the model ids the key can use (also proves the key).
async fn openai_compatible_models(
    base: &str,
    key: &str,
) -> Result<serde_json::Map<String, Value>, String> {
    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| e.to_string())?;
    let res = http
        .get(format!("{}/models", base.trim_end_matches('/')))
        .bearer_auth(key)
        .send()
        .await
        .map_err(|e| format!("The provider did not answer: {e}"))?;
    let status = res.status().as_u16();
    if !res.status().is_success() {
        return Err(friendly_key_error(&format!("Model returned {status}")));
    }
    let body: Value = res
        .json()
        .await
        .map_err(|e| format!("The provider's model list could not be read: {e}"))?;
    let mut out = serde_json::Map::new();
    for m in body
        .get("data")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if let Some(id) = m.get("id").and_then(Value::as_str) {
            out.insert(id.to_string(), json!({ "name": id }));
        }
    }
    Ok(out)
}

fn friendly_key_error(e: &str) -> String {
    if e.contains("401") || e.contains("403") {
        "The provider refused this key. Copy it again from the provider's console.".into()
    } else {
        format!("The key could not be checked: {e}")
    }
}

/// Remove a provider's key from the system keychain.
#[tauri::command(async)]
pub fn native_engine_provider_key_remove(provider_id: String) -> Result<(), String> {
    provider_keys::remove(provider_id.trim())
}

#[tauri::command(async)]
pub fn native_engine_config_path(state: State<'_, SharedNativeEngine>) -> Result<String, String> {
    let p = state
        .home
        .join(".config")
        .join("opencode")
        .join("opencode.json");
    if !p.exists() {
        std::fs::create_dir_all(p.parent().unwrap()).map_err(|e| e.to_string())?;
        std::fs::write(
            &p,
            "{\n  \"providers\": {},\n  \"mcp\": { \"servers\": {} }\n}\n",
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(p.to_string_lossy().into_owned())
}

/// Turn one connector on or off in the config, then reconnect.
#[tauri::command]
pub async fn native_engine_mcp_set_enabled(
    app: AppHandle,
    state: State<'_, SharedNativeEngine>,
    name: String,
    enabled: bool,
) -> Result<Vec<mcp::McpServerStatus>, String> {
    let path = default_config_path().ok_or("No config file yet.")?;
    let raw = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let mut cfg: Value = serde_json::from_str(&raw)
        .map_err(|_| "The config file is not plain JSON; edit it by hand.".to_string())?;
    // V2 layout (`mcp.servers.<name>`, `disabled`) or the older V1 one (`mcp.<name>`, `enabled`).
    let key = name.replace('~', "~0").replace('/', "~1");
    if let Some(entry) = cfg.pointer_mut(&format!("/mcp/servers/{key}")) {
        entry["disabled"] = json!(!enabled);
    } else if let Some(entry) = cfg
        .pointer_mut(&format!("/mcp/{key}"))
        .filter(|e| e.get("type").is_some() || e.get("command").is_some() || e.get("url").is_some())
    {
        entry["enabled"] = json!(enabled);
    } else {
        return Err(format!("No connector named {name} in the config."));
    }
    std::fs::write(path.with_extension("json.random-backup"), &raw).map_err(|e| e.to_string())?;
    std::fs::write(
        &path,
        serde_json::to_string_pretty(&cfg).map_err(|e| e.to_string())? + "\n",
    )
    .map_err(|e| e.to_string())?;
    let st = state.inner().clone();
    reload_mcp(&app, &st).await;
    Ok(st.mcp.status())
}

/// Sign in to a remote connector in the browser (OAuth with PKCE); the token goes to the system keychain.
#[tauri::command]
pub async fn native_engine_mcp_sign_in(
    app: AppHandle,
    state: State<'_, SharedNativeEngine>,
    name: String,
) -> Result<Vec<mcp::McpServerStatus>, String> {
    let st = state.inner().clone();
    let (url, challenge, client_id) = st
        .mcp
        .sign_in_target(&name)
        .ok_or_else(|| format!("{name} is not an online connector, so it has no sign-in."))?;
    mcp_oauth::sign_in(
        &name,
        &url,
        challenge.as_deref(),
        client_id.as_deref(),
        mcp_oauth::open_in_browser,
    )
    .await?;
    st.mcp.reconnect(&name, &st.home).await;
    emit(&app, "mcp.status.changed", "", json!(st.mcp.status()));
    Ok(st.mcp.status())
}

/// Forget a connector's sign-in (removes its token from the keychain) and reconnect it.
#[tauri::command]
pub async fn native_engine_mcp_sign_out(
    app: AppHandle,
    state: State<'_, SharedNativeEngine>,
    name: String,
) -> Result<Vec<mcp::McpServerStatus>, String> {
    let st = state.inner().clone();
    let (url, _, _) = st
        .mcp
        .sign_in_target(&name)
        .ok_or_else(|| format!("{name} is not an online connector, so it has no sign-in."))?;
    mcp_oauth::sign_out(&name, &url)?;
    st.mcp.reconnect(&name, &st.home).await;
    emit(&app, "mcp.status.changed", "", json!(st.mcp.status()));
    Ok(st.mcp.status())
}

#[tauri::command(async)]
pub fn native_engine_mcp_status(state: State<'_, SharedNativeEngine>) -> Vec<mcp::McpServerStatus> {
    state.mcp.status()
}

#[tauri::command]
pub async fn native_engine_mcp_reload(
    app: AppHandle,
    state: State<'_, SharedNativeEngine>,
) -> Result<Vec<mcp::McpServerStatus>, String> {
    let st = state.inner().clone();
    reload_mcp(&app, &st).await;
    Ok(st.mcp.status())
}

/// A quick helper-model call (no session): `kind` picks the instructions.
#[tauri::command]
pub async fn native_engine_quick(
    app: AppHandle,
    state: State<'_, SharedNativeEngine>,
    kind: String,
    input: String,
) -> Result<String, String> {
    let io = production_io(app)?;
    let (system, max) = match kind.as_str() {
        "complete" => (
            "You complete code at the cursor. The input has the file path, the code before the cursor (<before>) and after it (<after>). Reply with ONLY the text to insert at the cursor: no explanations, no code fences, no repeated text from <before>. Keep it short (at most a few lines). If nothing sensible fits, reply with nothing.",
            200,
        ),
        "suggest" => (
            "You suggest what the person might ask their coding agent next. The input is the end of a conversation. Reply with up to 3 short next prompts the person would plausibly send, one per line, each under 90 characters, written as the person (imperative). No numbering, no quotes, no explanations. Prefer concrete next steps the agent itself offered or left open.",
            160,
        ),
        "commit" => (
            "Write a concise git commit message (subject under 72 characters, blank line, short body) for the diff in the input. Reply with the message only.",
            300,
        ),
        _ => return Err(format!("Unknown kind {kind}.")),
    };
    let input: String = input.chars().take(24_000).collect();
    loop_runner::quick_call(&io, &state.home, system, &input, max).await
}

#[tauri::command(async)]
pub fn native_engine_settings_get(state: State<'_, SharedNativeEngine>) -> EngineSettings {
    state.settings()
}

#[tauri::command(async)]
pub fn native_engine_settings_set(
    state: State<'_, SharedNativeEngine>,
    settings: EngineSettings,
) -> Result<EngineSettings, String> {
    settings.save(&state.home)?;
    Ok(state.settings())
}

#[tauri::command(async)]
pub fn native_engine_telemetry_get(
    state: State<'_, SharedNativeEngine>,
) -> tracing::TelemetryConfig {
    tracing::TelemetryConfig::load(&state.home)
}

#[tauri::command(async)]
pub fn native_engine_telemetry_set(
    state: State<'_, SharedNativeEngine>,
    config: tracing::TelemetryConfig,
) -> Result<(), String> {
    config.save(&state.home)
}

/// Token, time and error totals per turn (trace) for a session, including its subagents.
#[tauri::command(async)]
pub fn native_engine_traces(
    state: State<'_, SharedNativeEngine>,
    session_id: String,
) -> Vec<tracing::TraceSummary> {
    let mut spans = state.tracer.session_spans(&session_id);
    for child in state.store.list_subagents(&session_id) {
        spans.extend(state.tracer.session_spans(&child.id));
    }
    tracing::summarize(&spans)
}

/// Project folders that have sessions, newest first (the Projects screen).
#[tauri::command(async)]
pub fn native_engine_projects(state: State<'_, SharedNativeEngine>) -> Vec<Value> {
    state
        .store
        .list_directories()
        .into_iter()
        .map(|(dir, t)| {
            let name = Path::new(&dir)
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_else(|| dir.clone());
            json!({
                "id": dir,
                "directory": dir,
                "name": name,
                "exists": Path::new(&dir).is_dir(),
                // A git checkout (`.git` is a folder, or a file in a worktree): the Projects menu offers Worktrees.
                "git": Path::new(&dir).join(".git").exists(),
                "time": { "updated": t }
            })
        })
        .collect()
}

#[tauri::command]
pub async fn native_engine_session_diff(
    state: State<'_, SharedNativeEngine>,
    directory: String,
    session_id: Option<String>,
) -> Result<Vec<NativeFileDiff>, String> {
    // Runs git and reads snapshots: on a blocking thread, never on the workers that answer the window.
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let t = std::time::Instant::now();
        let out = session_diff_blocking(&st, directory, session_id);
        note_slow("native_engine_session_diff", t);
        out
    })
    .await
    .map_err(|e| e.to_string())
}

fn session_diff_blocking(
    state: &NativeEngineState,
    directory: String,
    session_id: Option<String>,
) -> Vec<NativeFileDiff> {
    let dir = directory.trim();
    if dir.is_empty() {
        return Vec::new();
    }
    // Not a git repository (a "No folder" chat's scratch folder, a plain folder): the chat's own record of what
    // its edits changed, from the roll-back snapshots.
    let from_snapshots = || -> Vec<NativeFileDiff> {
        let Some(sid) = session_id.as_deref() else {
            return Vec::new();
        };
        let mut root = sid.to_string();
        for _ in 0..8 {
            match state
                .store
                .get_session(&root)
                .and_then(|s| s.parent_session_id)
            {
                Some(p) => root = p,
                None => break,
            }
        }
        state
            .txn
            .session_changes(Path::new(dir), &root)
            .iter()
            .map(|(p, b, a)| file_change_diff(p, b.as_deref(), a.as_deref()))
            .collect()
    };
    let Ok(out) = std::process::Command::new("git")
        .args(["-C", dir, "diff", "--numstat"])
        .output()
    else {
        return from_snapshots();
    };
    if !out.status.success() {
        return from_snapshots();
    }
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|line| {
            let mut parts = line.split('\t');
            let add = parts.next()?.parse::<u64>().unwrap_or(0);
            let del = parts.next()?.parse::<u64>().unwrap_or(0);
            let file = parts.next()?.to_string();
            Some(NativeFileDiff {
                file,
                additions: add,
                deletions: del,
                status: "modified".into(),
                patch: None,
            })
        })
        .collect()
}

/// Build an augmented `PATH` so GUI-launched desktop apps still find user CLI tools.
pub fn augmented_path() -> String {
    let existing = std::env::var("PATH").unwrap_or_default();
    #[cfg(target_os = "windows")]
    {
        existing
    }
    #[cfg(not(target_os = "windows"))]
    {
        let mut parts: Vec<String> = existing
            .split(':')
            .filter(|p| !p.is_empty())
            .map(ToString::to_string)
            .collect();
        let mut candidates = vec![
            "/opt/homebrew/bin".to_string(),
            "/usr/local/bin".to_string(),
        ];
        if let Ok(home) = std::env::var("HOME") {
            let trimmed = home.trim();
            if !trimmed.is_empty() {
                candidates.push(format!("{trimmed}/.local/bin"));
                candidates.push(format!("{trimmed}/.npm-global/bin"));
            }
        }
        for dir in candidates {
            if std::path::Path::new(&dir).is_dir() && !parts.iter().any(|p| p == &dir) {
                parts.push(dir);
            }
        }
        parts.join(":")
    }
}

/// Build an AppleScript snippet that opens Terminal.app in `dir` and optionally runs `command`.
#[cfg(any(target_os = "macos", test))]
pub fn build_macos_terminal_script(dir: &str, command: Option<&str>) -> String {
    let posix_dir = dir.replace('\'', "'\\''");
    let mut shell_cmd = format!("cd '{posix_dir}'");
    if let Some(cmd) = command.map(str::trim).filter(|s| !s.is_empty()) {
        shell_cmd.push_str(" && ");
        shell_cmd.push_str(cmd);
    }
    let escaped = shell_cmd.replace('\\', "\\\\").replace('"', "\\\"");
    format!("tell application \"Terminal\"\nactivate\ndo script \"{escaped}\"\nend tell")
}

#[tauri::command]
pub async fn native_engine_shell(
    directory: String,
    command: String,
) -> Result<NativeShellOutput, String> {
    let dir = PathBuf::from(directory.trim());
    if !dir.is_dir() {
        return Err("Workspace folder does not exist.".into());
    }
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = tokio::process::Command::new("cmd");
        c.arg("/C").arg(&command);
        c
    };
    #[cfg(not(target_os = "windows"))]
    let mut cmd = {
        let shell = std::env::var("SHELL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| {
                if cfg!(target_os = "macos") && std::path::Path::new("/bin/zsh").exists() {
                    "/bin/zsh".into()
                } else {
                    "/bin/sh".into()
                }
            });
        let mut c = tokio::process::Command::new(shell);
        c.arg("-lc").arg(&command);
        c.env("PATH", augmented_path());
        c
    };
    cmd.current_dir(&dir);
    // Same caps as agent commands: a small head and tail, stopped after 30 s or 64 MB of output.
    let (stdout, mut stderr, exit_code, stopped) =
        gateway::run_capped(cmd, std::time::Duration::from_secs(30), 256 * 1024).await?;
    if stopped {
        if !stderr.is_empty() {
            stderr.push('\n');
        }
        stderr
            .push_str("Command stopped after 30 s or too much output; the output so far is above.");
    }
    Ok(NativeShellOutput {
        stdout,
        stderr,
        exit_code,
    })
}

#[tauri::command]
pub async fn shell_open_external_terminal(
    directory: String,
    command: Option<String>,
) -> Result<(), String> {
    let dir = PathBuf::from(directory.trim());
    if !dir.is_dir() {
        return Err("Workspace folder does not exist.".into());
    }
    #[cfg(target_os = "macos")]
    {
        let script = build_macos_terminal_script(&dir.to_string_lossy(), command.as_deref());
        let status = tokio::process::Command::new("osascript")
            .arg("-e")
            .arg(script)
            .status()
            .await
            .map_err(|e| format!("Failed to open Terminal: {e}"))?;
        if !status.success() {
            return Err("Could not open Terminal.app.".into());
        }
        Ok(())
    }
    #[cfg(target_os = "windows")]
    {
        let cmd_text = command
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("");
        let mut c = tokio::process::Command::new("cmd");
        c.current_dir(&dir);
        if cmd_text.is_empty() {
            c.args(["/C", "start", "", "cmd", "/K"]);
        } else {
            c.args(["/C", "start", "", "cmd", "/K", cmd_text]);
        }
        c.spawn()
            .map_err(|e| format!("Failed to open terminal: {e}"))?;
        Ok(())
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        let cmd_text = command
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        for term in ["x-terminal-emulator", "gnome-terminal", "konsole", "xterm"] {
            let mut c = tokio::process::Command::new(term);
            c.current_dir(&dir);
            if let Some(ref inner) = cmd_text {
                if term == "gnome-terminal" {
                    c.args(["--", "sh", "-lc", inner]);
                } else {
                    c.args(["-e", "sh", "-lc", inner]);
                }
            }
            if c.spawn().is_ok() {
                return Ok(());
            }
        }
        Err("No supported terminal emulator found.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_change_diff_counts_and_patches() {
        let d = file_change_diff("a.txt", Some("one\ntwo\n"), Some("one\nTWO\nthree\n"));
        assert_eq!(
            (d.additions, d.deletions, d.status.as_str()),
            (2, 1, "modified")
        );
        let p = d.patch.unwrap();
        assert!(
            p.contains("--- a/a.txt")
                && p.contains("+++ b/a.txt")
                && p.contains("-two")
                && p.contains("+three"),
            "{p}"
        );
        let n = file_change_diff("n.txt", None, Some("x\n"));
        assert_eq!((n.status.as_str(), n.additions), ("added", 1));
        assert!(n.patch.unwrap().contains("--- /dev/null"));
        assert_eq!(
            file_change_diff("g.txt", Some("x\n"), None).status,
            "deleted"
        );
    }

    #[test]
    fn provider_models_merge_keeps_the_persons_choices_and_no_key() {
        let cfg = json!({
            "model": "gw/x",
            "providers": { "anthropic": { "name": "My Claude", "models": {
                "claude-old": { "name": "Old", "disabled": true }
            } } }
        });
        let mut found = serde_json::Map::new();
        found.insert(
            "claude-old".into(),
            json!({ "name": "Old model", "limit": { "context": 200000 } }),
        );
        found.insert("claude-new".into(), json!({ "name": "New model" }));
        let next = merge_provider_models(cfg, "anthropic", "Claude", found);
        let p = &next["providers"]["anthropic"];
        assert_eq!(p["name"], "My Claude");
        assert_eq!(p["models"]["claude-old"]["disabled"], true);
        assert_eq!(p["models"]["claude-old"]["name"], "Old");
        assert_eq!(p["models"]["claude-old"]["limit"]["context"], 200000);
        assert_eq!(p["models"]["claude-new"]["name"], "New model");
        assert_eq!(next["model"], "gw/x");
        assert!(!next.to_string().contains("apiKey"));
        // An empty or odd file still gets a proper entry.
        let fresh =
            merge_provider_models(json!(null), "anthropic", "Claude", serde_json::Map::new());
        assert_eq!(fresh["providers"]["anthropic"]["name"], "Claude");
    }

    #[tokio::test]
    async fn native_engine_shell_captures_stdout_stderr_and_exit_code() {
        let dir = std::env::temp_dir().to_string_lossy().into_owned();
        let ok = native_engine_shell(dir.clone(), "printf 'hello-out'".into())
            .await
            .expect("shell should succeed");
        assert_eq!(ok.exit_code, 0);
        assert_eq!(ok.stdout, "hello-out");

        let fail = native_engine_shell(dir, "printf 'err-out' >&2; exit 7".into())
            .await
            .expect("non-zero exit should still return NativeShellOutput");
        assert_eq!(fail.exit_code, 7);
        assert_eq!(fail.stderr, "err-out");
    }

    #[test]
    fn build_macos_terminal_script_escapes_quotes_and_spaces() {
        let bare = build_macos_terminal_script("/Users/a/My 'Repo'", None);
        assert!(bare.contains(r"cd '/Users/a/My '\\''Repo'\\'''"));
        assert!(!bare.contains(" && "));

        let with_cmd =
            build_macos_terminal_script("/Users/a/My Repo", Some("claude -p \"hello world\""));
        assert!(with_cmd.contains("cd '/Users/a/My Repo' && claude -p \\\"hello world\\\""));
    }
}
