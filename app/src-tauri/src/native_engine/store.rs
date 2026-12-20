//! Native engine persistence.
//!
//! Layout under the store root (`~/.random/native-engine`):
//! - `sessions.json`: every session's metadata (small; rewritten atomically on change).
//! - `messages/<session>.jsonl`: one message per line, append-only (a long chat never rewrites old lines).
//! - `todos.json`: the built-in todo lists.
//!
//! Older builds kept everything in one `store.json` (rewritten on every message) plus a write-only SQLite copy;
//! `open` migrates that once and renames it `store.json.migrated`.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionRule {
    pub action: String,
    pub resource: String,
    pub effect: String, // "allow" | "ask" | "deny"
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SessionUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    /// Prompt size of the latest model call: the real measure of how full the context is.
    pub last_prompt_tokens: u64,
    pub model_calls: u64,
    pub compactions: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeSession {
    pub id: String,
    pub title: String,
    pub directory: String,
    pub agent: String,
    pub model: Option<ModelRef>,
    pub permissions: Vec<PermissionRule>,
    pub archived: bool,
    pub metadata: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagent_role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system_instructions: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_mode: Option<String>,
    #[serde(default)]
    pub usage: SessionUsage,
    /// The title was set by the person (never replaced by an automatic one).
    #[serde(default)]
    pub title_locked: bool,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelRef {
    pub id: String,
    #[serde(rename = "providerID")]
    pub provider_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variant: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MessageUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeMessage {
    pub id: String,
    pub session_id: String,
    /// "user" | "assistant" | "tool" | "summary" (compaction checkpoint)
    pub role: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<serde_json::Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<MessageUsage>,
    /// For a summary: the first message kept word for word after it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keep_from: Option<String>,
    /// How a user message arrived: "prompt" | "steer" | "queue".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery: Option<String>,
    /// Tool result status: "completed" | "error" | "skipped".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    /// Files the person attached (`{ uri, name }`; `uri` is a data URL).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<serde_json::Value>>,
    /// The model's visible reasoning, when the provider returns it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
    /// The reply's own content blocks as the provider sent them (native Claude: thinking with its signature, text,
    /// tool calls), replayed word for word on later steps.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_content: Option<serde_json::Value>,
    pub created_at: u64,
}

impl NativeMessage {
    pub fn new(session_id: &str, role: &str, text: String) -> Self {
        Self {
            id: format!("msg_{}", uuid::Uuid::new_v4().simple()),
            session_id: session_id.into(),
            role: role.into(),
            text,
            tool_name: None,
            tool_call_id: None,
            tool_calls: None,
            usage: None,
            keep_from: None,
            delivery: None,
            status: None,
            reasoning: None,
            provider_content: None,
            files: None,
            created_at: now_ms(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeTodoItem {
    pub id: String,
    pub content: String,
    pub status: String,   // "pending" | "in_progress" | "completed"
    pub priority: String, // "low" | "medium" | "high"
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct LegacySnapshot {
    sessions: HashMap<String, NativeSession>,
    messages: HashMap<String, Vec<NativeMessage>>,
    todos: HashMap<String, Vec<NativeTodoItem>>,
}

#[derive(Default)]
struct Inner {
    sessions: HashMap<String, NativeSession>,
    /// Loaded lazily per session from its JSONL file.
    messages: HashMap<String, Vec<NativeMessage>>,
    todos: HashMap<String, Vec<NativeTodoItem>>,
    /// When the session list was last written (a new message only moves its session's time: written at most
    /// every 2 s instead of rewriting the whole list for every message).
    sessions_saved_at: Option<std::time::Instant>,
}

pub struct NativeStore {
    root: PathBuf,
    inner: Mutex<Inner>,
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn write_atomic(path: &Path, raw: &str) {
    let tmp = path.with_extension("tmp");
    if std::fs::write(&tmp, raw).is_ok() {
        let _ = std::fs::rename(&tmp, path);
    }
}

fn safe_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// Short title from the first request: first line, at most 60 characters.
pub fn title_from_prompt(text: &str) -> String {
    let line = text
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("New session");
    let mut t: String = line.chars().take(60).collect();
    if line.chars().count() > 60 {
        t = t.trim_end().to_string() + "…";
    }
    t
}

impl NativeStore {
    pub fn open(root: PathBuf) -> Self {
        let _ = std::fs::create_dir_all(root.join("messages"));
        let store = Self {
            root,
            inner: Mutex::new(Inner::default()),
        };
        store.migrate_legacy();
        {
            let mut inner = store.inner.lock().unwrap();
            inner.sessions = std::fs::read_to_string(store.root.join("sessions.json"))
                .ok()
                .and_then(|raw| serde_json::from_str(&raw).ok())
                .unwrap_or_default();
            inner.todos = std::fs::read_to_string(store.root.join("todos.json"))
                .ok()
                .and_then(|raw| serde_json::from_str(&raw).ok())
                .unwrap_or_default();
        }
        store
    }

    pub fn default_root() -> PathBuf {
        crate::engine::home_dir()
            .unwrap_or_else(std::env::temp_dir)
            .join(".random")
            .join("native-engine")
    }

    fn migrate_legacy(&self) {
        let legacy = self.root.join("store.json");
        if !legacy.exists() || self.root.join("sessions.json").exists() {
            return;
        }
        let Some(snap) = std::fs::read_to_string(&legacy)
            .ok()
            .and_then(|raw| serde_json::from_str::<LegacySnapshot>(&raw).ok())
        else {
            return;
        };
        for (sid, msgs) in &snap.messages {
            if !safe_id(sid) {
                continue;
            }
            let mut body = String::new();
            for m in msgs {
                if let Ok(line) = serde_json::to_string(m) {
                    body.push_str(&line);
                    body.push('\n');
                }
            }
            let _ = std::fs::write(self.messages_path(sid), body);
        }
        if let Ok(raw) = serde_json::to_string_pretty(&snap.sessions) {
            write_atomic(&self.root.join("sessions.json"), &raw);
        }
        if let Ok(raw) = serde_json::to_string_pretty(&snap.todos) {
            write_atomic(&self.root.join("todos.json"), &raw);
        }
        let _ = std::fs::rename(&legacy, self.root.join("store.json.migrated"));
    }

    fn messages_path(&self, session_id: &str) -> PathBuf {
        self.root
            .join("messages")
            .join(format!("{session_id}.jsonl"))
    }

    fn persist_sessions(&self, inner: &mut Inner) {
        inner.sessions_saved_at = Some(std::time::Instant::now());
        if let Ok(raw) = serde_json::to_string(&inner.sessions) {
            write_atomic(&self.root.join("sessions.json"), &raw);
        }
    }

    fn persist_todos(&self, inner: &Inner) {
        if let Ok(raw) = serde_json::to_string(&inner.todos) {
            write_atomic(&self.root.join("todos.json"), &raw);
        }
    }

    fn ensure_messages_loaded(&self, inner: &mut Inner, session_id: &str) {
        if inner.messages.contains_key(session_id) {
            return;
        }
        let list: Vec<NativeMessage> = if safe_id(session_id) {
            std::fs::read_to_string(self.messages_path(session_id))
                .map(|raw| {
                    raw.lines()
                        .filter(|l| !l.trim().is_empty())
                        .filter_map(|l| serde_json::from_str(l).ok())
                        .collect()
                })
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        inner.messages.insert(session_id.into(), list);
    }

    fn new_session(
        id: String,
        directory: String,
        agent: String,
        model: Option<ModelRef>,
        permissions: Vec<PermissionRule>,
    ) -> NativeSession {
        let now = now_ms();
        NativeSession {
            id,
            title: "New session".into(),
            directory,
            agent,
            model,
            permissions,
            archived: false,
            metadata: serde_json::json!({}),
            parent_session_id: None,
            subagent_role: None,
            system_instructions: None,
            context_mode: None,
            usage: SessionUsage::default(),
            title_locked: false,
            created_at: now,
            updated_at: now,
        }
    }

    pub fn create_session(
        &self,
        directory: String,
        agent: Option<String>,
        model: Option<ModelRef>,
        permissions: Vec<PermissionRule>,
    ) -> NativeSession {
        let s = Self::new_session(
            format!("nat_{}", uuid::Uuid::new_v4().simple()),
            directory,
            agent.unwrap_or_else(|| "auto".into()),
            model,
            permissions,
        );
        self.insert_session(s)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create_subagent_session(
        &self,
        parent_id: &str,
        directory: String,
        role: String,
        system_instructions: String,
        context_mode: String,
        model: Option<ModelRef>,
        permissions: Vec<PermissionRule>,
    ) -> NativeSession {
        let mut s = Self::new_session(
            format!("sub_{}", uuid::Uuid::new_v4().simple()),
            directory,
            "subagent".into(),
            model,
            permissions,
        );
        s.title = format!("Subagent: {role}");
        s.title_locked = true;
        s.parent_session_id = Some(parent_id.into());
        s.subagent_role = Some(role);
        s.system_instructions = Some(system_instructions);
        s.context_mode = Some(context_mode);
        self.insert_session(s)
    }

    fn insert_session(&self, session: NativeSession) -> NativeSession {
        let mut inner = self.inner.lock().unwrap();
        inner.sessions.insert(session.id.clone(), session.clone());
        inner.messages.insert(session.id.clone(), Vec::new());
        self.persist_sessions(&mut inner);
        session
    }

    pub fn list_sessions(&self, archived: Option<bool>) -> Vec<NativeSession> {
        self.list_sessions_with(archived, false)
    }

    /// Sessions, optionally with their subagents (which carry `parent_session_id`).
    pub fn list_sessions_with(
        &self,
        archived: Option<bool>,
        subagents: bool,
    ) -> Vec<NativeSession> {
        let inner = self.inner.lock().unwrap();
        let mut list: Vec<NativeSession> = inner
            .sessions
            .values()
            .filter(|s| {
                (subagents || s.parent_session_id.is_none())
                    && archived.is_none_or(|a| s.archived == a)
            })
            .cloned()
            .collect();
        list.sort_by_key(|a| std::cmp::Reverse(a.updated_at));
        list
    }

    pub fn list_subagents(&self, parent_session_id: &str) -> Vec<NativeSession> {
        let inner = self.inner.lock().unwrap();
        let mut list: Vec<NativeSession> = inner
            .sessions
            .values()
            .filter(|s| s.parent_session_id.as_deref() == Some(parent_session_id))
            .cloned()
            .collect();
        list.sort_by_key(|a| a.created_at);
        list
    }

    /// Distinct project folders of top-level sessions, most recently used first.
    pub fn list_directories(&self) -> Vec<(String, u64)> {
        let inner = self.inner.lock().unwrap();
        let mut by_dir: HashMap<String, u64> = HashMap::new();
        for s in inner
            .sessions
            .values()
            .filter(|s| s.parent_session_id.is_none())
        {
            let e = by_dir.entry(s.directory.clone()).or_insert(0);
            *e = (*e).max(s.updated_at);
        }
        let mut out: Vec<(String, u64)> = by_dir.into_iter().collect();
        out.sort_by_key(|(_, t)| std::cmp::Reverse(*t));
        out
    }

    pub fn get_session(&self, id: &str) -> Option<NativeSession> {
        self.inner.lock().unwrap().sessions.get(id).cloned()
    }

    fn mutate_session<F: FnOnce(&mut NativeSession)>(
        &self,
        id: &str,
        f: F,
    ) -> Option<NativeSession> {
        let mut inner = self.inner.lock().unwrap();
        let s = inner.sessions.get_mut(id)?;
        f(s);
        s.updated_at = now_ms();
        let updated = s.clone();
        self.persist_sessions(&mut inner);
        Some(updated)
    }

    pub fn update_session(
        &self,
        id: &str,
        title: Option<String>,
        archived: Option<bool>,
        metadata: Option<serde_json::Value>,
    ) -> Option<NativeSession> {
        self.mutate_session(id, |s| {
            if let Some(t) = title {
                s.title = t;
                s.title_locked = true;
            }
            if let Some(a) = archived {
                s.archived = a;
            }
            if let Some(m) = metadata {
                s.metadata = m;
            }
        })
    }

    /// Set an automatic title unless the person named the session.
    pub fn auto_title(&self, id: &str, title: String) -> Option<NativeSession> {
        let current = self.get_session(id)?;
        if current.title_locked || current.title != "New session" {
            return None;
        }
        self.mutate_session(id, |s| s.title = title)
    }

    pub fn switch_agent(&self, id: &str, agent: String) -> Option<NativeSession> {
        self.mutate_session(id, |s| s.agent = agent)
    }

    pub fn switch_model(&self, id: &str, model: ModelRef) -> Option<NativeSession> {
        self.mutate_session(id, |s| s.model = Some(model))
    }

    /// Change the folder a session works in.
    pub fn move_session(&self, id: &str, directory: String) -> Option<NativeSession> {
        self.mutate_session(id, |s| s.directory = directory)
    }

    pub fn add_permission_rule(&self, id: &str, rule: PermissionRule) {
        let _ = self.mutate_session(id, |s| {
            if !s.permissions.contains(&rule) {
                s.permissions.push(rule);
            }
        });
    }

    pub fn remove_permission_rule(&self, id: &str, rule: &PermissionRule) -> bool {
        let mut removed = false;
        let _ = self.mutate_session(id, |s| {
            let before = s.permissions.len();
            s.permissions.retain(|r| r != rule);
            removed = s.permissions.len() != before;
        });
        removed
    }

    pub fn record_usage(&self, id: &str, input: u64, output: u64) -> Option<NativeSession> {
        self.mutate_session(id, |s| {
            s.usage.input_tokens += input;
            s.usage.output_tokens += output;
            s.usage.last_prompt_tokens = input;
            s.usage.model_calls += 1;
        })
    }

    pub fn note_compaction(&self, id: &str, prompt_tokens_after: u64) -> Option<NativeSession> {
        self.mutate_session(id, |s| {
            s.usage.compactions += 1;
            s.usage.last_prompt_tokens = prompt_tokens_after;
        })
    }

    /// Remove a session, its subagents, messages and todos.
    pub fn remove_session(&self, id: &str) -> bool {
        let mut inner = self.inner.lock().unwrap();
        let children: Vec<String> = inner
            .sessions
            .values()
            .filter(|s| s.parent_session_id.as_deref() == Some(id))
            .map(|s| s.id.clone())
            .collect();
        let removed = inner.sessions.remove(id).is_some();
        for sid in children
            .iter()
            .map(String::as_str)
            .chain(std::iter::once(id))
        {
            inner.sessions.remove(sid);
            inner.messages.remove(sid);
            inner.todos.remove(sid);
            if safe_id(sid) {
                let _ = std::fs::remove_file(self.messages_path(sid));
            }
        }
        if removed {
            self.persist_sessions(&mut inner);
            self.persist_todos(&inner);
        }
        removed
    }

    /// Append a fully built message (one JSONL line) and bump the session's time.
    pub fn push_message(&self, msg: NativeMessage) -> NativeMessage {
        let mut inner = self.inner.lock().unwrap();
        self.ensure_messages_loaded(&mut inner, &msg.session_id);
        if safe_id(&msg.session_id)
            && let Ok(line) = serde_json::to_string(&msg)
            && let Ok(mut f) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(self.messages_path(&msg.session_id))
        {
            let _ = writeln!(f, "{line}");
        }
        inner
            .messages
            .entry(msg.session_id.clone())
            .or_default()
            .push(msg.clone());
        if let Some(s) = inner.sessions.get_mut(&msg.session_id) {
            s.updated_at = msg.created_at;
        }
        let due = inner
            .sessions_saved_at
            .is_none_or(|t| t.elapsed() >= std::time::Duration::from_secs(2));
        if due {
            self.persist_sessions(&mut inner);
        }
        msg
    }

    pub fn append_message(
        &self,
        session_id: &str,
        role: &str,
        text: String,
        tool_name: Option<String>,
        tool_call_id: Option<String>,
    ) -> NativeMessage {
        self.append_message_with_tools(session_id, role, text, tool_name, tool_call_id, None)
    }

    pub fn append_message_with_tools(
        &self,
        session_id: &str,
        role: &str,
        text: String,
        tool_name: Option<String>,
        tool_call_id: Option<String>,
        tool_calls: Option<Vec<serde_json::Value>>,
    ) -> NativeMessage {
        let mut msg = NativeMessage::new(session_id, role, text);
        msg.tool_name = tool_name;
        msg.tool_call_id = tool_call_id;
        msg.tool_calls = tool_calls;
        self.push_message(msg)
    }

    pub fn list_messages(&self, session_id: &str) -> Vec<NativeMessage> {
        let mut inner = self.inner.lock().unwrap();
        self.ensure_messages_loaded(&mut inner, session_id);
        inner.messages.get(session_id).cloned().unwrap_or_default()
    }

    pub fn set_todos(&self, session_id: &str, items: Vec<NativeTodoItem>) {
        let mut inner = self.inner.lock().unwrap();
        inner.todos.insert(session_id.into(), items);
        self.persist_todos(&inner);
    }

    pub fn list_todos(&self, session_id: &str) -> Vec<NativeTodoItem> {
        self.inner
            .lock()
            .unwrap()
            .todos
            .get(session_id)
            .cloned()
            .unwrap_or_default()
    }

    pub fn session_count(&self) -> usize {
        self.inner
            .lock()
            .unwrap()
            .sessions
            .values()
            .filter(|s| s.parent_session_id.is_none())
            .count()
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn pages_from_the_end_keeping_tool_results_with_their_reply() {
        let mk = |id: &str, role: &str| {
            let mut m = super::NativeMessage::new("s", role, id.into());
            m.id = id.into();
            m
        };
        let all = vec![
            mk("u1", "user"),
            mk("a1", "assistant"),
            mk("t1", "tool"),
            mk("t2", "tool"),
            mk("a2", "assistant"),
            mk("u2", "user"),
            mk("a3", "assistant"),
        ];
        let ids = |v: &[super::NativeMessage]| v.iter().map(|m| m.id.clone()).collect::<Vec<_>>();
        let (p, next) = super::page_messages(&all, 2, None);
        assert_eq!(ids(&p), vec!["u2", "a3"]);
        assert_eq!(next.as_deref(), Some("u2"));
        // The next page: the reply with its tool results comes whole.
        let (p, next) = super::page_messages(&all, 2, Some("u2"));
        assert_eq!(ids(&p), vec!["a1", "t1", "t2", "a2"]);
        assert_eq!(next.as_deref(), Some("a1"));
        let (p, next) = super::page_messages(&all, 2, Some("a1"));
        assert_eq!(ids(&p), vec!["u1"]);
        assert_eq!(next, None);
        let (p, next) = super::page_messages(&all, 50, None);
        assert_eq!(p.len(), 7);
        assert_eq!(next, None);
    }

    use super::*;

    fn dir(name: &str) -> PathBuf {
        let d =
            std::env::temp_dir().join(format!("random-native-store-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn creates_updates_and_persists_sessions_messages_and_todos() {
        let dir = dir("persist");
        {
            let store = NativeStore::open(dir.clone());
            let s = store.create_session("/repo".into(), None, None, Vec::new());
            assert_eq!(store.session_count(), 1);
            store.update_session(&s.id, Some("Build engine".into()), None, None);
            store.append_message(&s.id, "user", "hello".into(), None, None);
            store.set_todos(
                &s.id,
                vec![NativeTodoItem {
                    id: "t1".into(),
                    content: "Write tests".into(),
                    status: "in_progress".into(),
                    priority: "high".into(),
                }],
            );
            assert_eq!(store.list_messages(&s.id).len(), 1);
            assert_eq!(store.list_todos(&s.id).len(), 1);
        }
        let reopened = NativeStore::open(dir.clone());
        let list = reopened.list_sessions(Some(false));
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].title, "Build engine");
        assert!(list[0].title_locked);
        assert_eq!(reopened.list_messages(&list[0].id).len(), 1);
        assert_eq!(reopened.list_todos(&list[0].id)[0].content, "Write tests");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn appends_do_not_rewrite_history_and_removal_takes_subagents() {
        let dir = dir("append");
        let store = NativeStore::open(dir.clone());
        let s = store.create_session("/repo".into(), None, None, Vec::new());
        for i in 0..50 {
            store.append_message(&s.id, "user", format!("m{i}"), None, None);
        }
        let raw =
            std::fs::read_to_string(dir.join("messages").join(format!("{}.jsonl", s.id))).unwrap();
        assert_eq!(raw.lines().count(), 50);
        let child = store.create_subagent_session(
            &s.id,
            "/repo".into(),
            "r".into(),
            "sys".into(),
            "isolated".into(),
            None,
            vec![],
        );
        store.append_message(&child.id, "user", "brief".into(), None, None);
        assert!(store.remove_session(&s.id));
        assert!(store.get_session(&child.id).is_none());
        assert!(
            !dir.join("messages")
                .join(format!("{}.jsonl", child.id))
                .exists()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn migrates_the_old_single_file_store() {
        let dir = dir("migrate");
        std::fs::create_dir_all(&dir).unwrap();
        let mut legacy = LegacySnapshot::default();
        let mut s =
            NativeStore::new_session("nat_old".into(), "/old".into(), "auto".into(), None, vec![]);
        s.title = "Old chat".into();
        legacy.sessions.insert(s.id.clone(), s);
        legacy.messages.insert(
            "nat_old".into(),
            vec![NativeMessage::new("nat_old", "user", "hi".into())],
        );
        std::fs::write(
            dir.join("store.json"),
            serde_json::to_string(&legacy).unwrap(),
        )
        .unwrap();
        let store = NativeStore::open(dir.clone());
        assert_eq!(store.get_session("nat_old").unwrap().title, "Old chat");
        assert_eq!(store.list_messages("nat_old").len(), 1);
        assert!(dir.join("store.json.migrated").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn auto_title_respects_a_name_the_person_chose() {
        let dir = dir("title");
        let store = NativeStore::open(dir.clone());
        let s = store.create_session("/repo".into(), None, None, Vec::new());
        assert_eq!(
            title_from_prompt(
                "\n  Fix the login bug on the settings page please, it keeps failing when I click save\nmore"
            ),
            "Fix the login bug on the settings page please, it keeps fail…"
        );
        assert!(store.auto_title(&s.id, "Auto".into()).is_some());
        let s2 = store.create_session("/repo".into(), None, None, Vec::new());
        store.update_session(&s2.id, Some("Mine".into()), None, None);
        assert!(store.auto_title(&s2.id, "Auto".into()).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// The newest `limit` messages of a history (people's messages and replies; tool results come along with the reply
/// that asked for them) before the message `before`, and the cursor for the page before that (None at the start).
/// The window shows a long session from its end and loads older pages on demand, instead of the whole history on
/// every refresh.
pub fn page_messages(
    all: &[NativeMessage],
    limit: usize,
    before: Option<&str>,
) -> (Vec<NativeMessage>, Option<String>) {
    let end = before
        .and_then(|id| all.iter().position(|m| m.id == id))
        .unwrap_or(all.len());
    let limit = limit.max(1);
    let mut start = end;
    let mut counted = 0;
    while start > 0 {
        let m = &all[start - 1];
        if m.role != "tool" {
            if counted == limit {
                break;
            }
            counted += 1;
        }
        start -= 1;
    }
    // A page never starts with tool results whose call is on the older page.
    while start < end && all[start].role == "tool" && start > 0 {
        start -= 1;
    }
    let next = (start > 0).then(|| all[start].id.clone());
    (all[start..end].to_vec(), next)
}

/// Timings on a large store (run by hand: `cargo test --release --lib store_timings -- --ignored --nocapture`).
#[cfg(test)]
mod timings {
    use super::*;
    use std::time::Instant;

    #[test]
    #[ignore]
    fn store_timings() {
        let root = std::env::temp_dir().join(format!("random-bench-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let store = NativeStore::open(root.clone());
        let mut ids = Vec::new();
        for _ in 0..300 {
            ids.push(store.create_session("/tmp".into(), None, None, vec![]).id);
        }
        let big = ids[0].clone();
        let t = Instant::now();
        for i in 0..3000 {
            let role = if i % 2 == 0 { "user" } else { "assistant" };
            store.append_message(&big, role, "x".repeat(800), None, None);
        }
        println!(
            "push_message x3000 (300 sessions): {:?} ({:?} each)",
            t.elapsed(),
            t.elapsed() / 3000
        );
        let fresh = NativeStore::open(root.clone());
        let t = Instant::now();
        let n = fresh.list_messages(&big).len();
        println!("first list_messages of {n} (from disk): {:?}", t.elapsed());
        let t = Instant::now();
        let msgs = fresh.list_messages(&big);
        println!("list_messages again (memory): {:?}", t.elapsed());
        let t = Instant::now();
        let (page, _) = page_messages(&msgs, 80, None);
        let page_json = serde_json::to_string(&page).unwrap();
        println!(
            "newest page of 80 for the window: {:?} ({} KB)",
            t.elapsed(),
            page_json.len() / 1024
        );
        let t = Instant::now();
        let json = serde_json::to_string(&msgs).unwrap();
        println!(
            "serialize for the window: {:?} ({} KB)",
            t.elapsed(),
            json.len() / 1024
        );
        let t = Instant::now();
        let list = fresh.list_sessions(Some(false));
        println!("list_sessions ({}): {:?}", list.len(), t.elapsed());
        let _ = std::fs::remove_dir_all(&root);
    }
}
