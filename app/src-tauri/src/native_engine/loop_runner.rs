//! The native agent loop.
//!
//! - **One loop per session.** `submit` starts a turn, or, while one runs, *steers* it (the message is added
//!   before the next model call; tool calls the model planned but had not started get a "skipped" result so it
//!   re-plans) or *queues* it as the next turn. `interrupt` stops the turn, refuses open permission requests and
//!   questions, and hands queued messages back to the screen.
//! - Every step: steering → compaction check → system prompt (agent, instructions, memory, skills) → model call
//!   (retries on rate limits and server errors; compacts and retries once on "context too long") → tools.
//! - Every file change runs through locks + the transactional gateway; a second verification failure in a row
//!   rolls the turn back and raises a decision gate.
//! - Subagents start with zero chat history. `mutation` subagents get only the target code slice, the file's
//!   signatures and the instruction, and their answer is verified and applied by the engine.
//! - Every turn, model call and tool call is a trace span (`tracing.rs`).

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};

use super::anthropic::{self, PROVIDER_CONTENT_KEY, ProviderKind};
use super::code_index::CodeIndex;
use super::compaction;
use super::gateway::{Gateway, enforcement_available};
use super::locks::LockManager;
use super::mcp::McpHost;
use super::prompt::{self, AgentDef, LoadedSource};
use super::questions::{QuestionAnswer, QuestionBroker, QuestionOption, chosen_values};
use super::store::{
    MessageUsage, ModelRef, NativeMessage, NativeStore, PermissionRule, title_from_prompt,
};
use super::stream::{Delta, DeltaBatcher, SseAccumulator};
use super::tools::{
    AbortInfo, PermissionBroker, PermissionDecision, ToolCtx, ToolOutcome, action_for_tool,
    ask_and_wait, evaluate_permission, execute_tool, safe_workspace_path, tool_schemas_for_session,
};
use super::tracing::{SpanContext, Tracer};
use super::txn::TxnManager;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeProviderInfo {
    pub id: String,
    pub name: String,
    pub configured: bool,
    /// A key for it is in the system keychain.
    pub key_saved: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeModelInfo {
    pub id: String,
    #[serde(rename = "providerID")]
    pub provider_id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<u64>,
    pub images: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderEndpoint {
    pub base_url: String,
    pub api_key: String,
    pub model_id: String,
    /// The wire protocol: OpenAI-compatible chat completions, or native Claude (Messages API).
    pub kind: ProviderKind,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeEngineEvent {
    pub kind: String,
    pub session_id: String,
    pub data: Value,
}

/// Engine behaviour the person can change in Settings (`~/.random/engine.json`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EngineSettings {
    pub auto_compact: bool,
    /// Prepare the summary early, in the background, so compaction is instant when it is due.
    pub background_compact: bool,
    pub precompact_at_percent: u8,
    pub compact_at_percent: u8,
    pub max_steps: usize,
    pub default_context: u64,
    /// "provider/model" for quick helper calls (next-prompt suggestions, editor completions). Empty: the default model.
    pub helper_model: String,
}

impl Default for EngineSettings {
    fn default() -> Self {
        Self {
            auto_compact: true,
            background_compact: true,
            precompact_at_percent: 65,
            compact_at_percent: 85,
            max_steps: 200,
            default_context: 128_000,
            helper_model: String::new(),
        }
    }
}

impl EngineSettings {
    pub fn path(home: &Path) -> PathBuf {
        home.join(".random").join("engine.json")
    }

    pub fn load(home: &Path) -> Self {
        let mut s: Self = std::fs::read_to_string(Self::path(home))
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default();
        s.compact_at_percent = s.compact_at_percent.clamp(50, 95);
        s.precompact_at_percent = s
            .precompact_at_percent
            .clamp(30, s.compact_at_percent.saturating_sub(5).max(30));
        s.max_steps = s.max_steps.clamp(5, 1000);
        s.default_context = s.default_context.clamp(4_096, 10_000_000);
        s
    }

    pub fn save(&self, home: &Path) -> Result<(), String> {
        let p = Self::path(home);
        if let Some(d) = p.parent() {
            std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
        }
        std::fs::write(
            &p,
            serde_json::to_string_pretty(self).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Delivery {
    /// Start a turn (or steer when one is running).
    Prompt,
    /// Add to the running turn at the next step.
    Steer,
    /// Run as the next turn after the current one.
    Queue,
}

impl Delivery {
    pub fn parse(s: Option<&str>) -> Self {
        match s {
            Some("queue") => Delivery::Queue,
            Some("steer") => Delivery::Steer,
            _ => Delivery::Prompt,
        }
    }
    fn as_str(self) -> &'static str {
        match self {
            Delivery::Prompt => "prompt",
            Delivery::Steer => "steer",
            Delivery::Queue => "queue",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SubmitOutcome {
    Started,
    Steered,
    Queued,
}

#[derive(Debug, Clone)]
struct Inbound {
    id: String,
    text: String,
    delivery: Delivery,
    files: Option<Vec<Value>>,
}

#[derive(Default)]
struct RunState {
    running: bool,
    cancel: Arc<AtomicBool>,
    steer: VecDeque<Inbound>,
    queue: VecDeque<Inbound>,
}

struct Precomputed {
    keep_from: String,
    summary: String,
    previous_summary: Option<String>,
}

pub type EventEmitter = Arc<dyn Fn(&str, &str, Value) + Send + Sync>;
pub type ModelTransport = Arc<
    dyn Fn(
            ProviderEndpoint,
            Value,
        ) -> Pin<Box<dyn Future<Output = Result<ChatCompletionResponse, String>> + Send>>
        + Send
        + Sync,
>;

/// Receives streamed text and reasoning as it arrives; returns false to stop the stream (interrupt).
pub type DeltaSink = Arc<dyn Fn(Delta) -> bool + Send + Sync>;
/// A streaming model call (`stream: true`): hands deltas to the sink and returns the whole reply at the end.
pub type StreamTransport = Arc<
    dyn Fn(
            ProviderEndpoint,
            Value,
            DeltaSink,
        ) -> Pin<Box<dyn Future<Output = Result<ChatCompletionResponse, String>> + Send>>
        + Send
        + Sync,
>;

/// What a turn needs from the outside world (production: Tauri events + HTTP; tests: closures).
#[derive(Clone)]
pub struct EngineIo {
    pub emit: EventEmitter,
    pub transport: ModelTransport,
    /// Streaming replies for the agent loop; `None` falls back to whole replies.
    pub stream: Option<StreamTransport>,
    pub cfg_path: PathBuf,
}

type PromptBucketsCache = HashMap<(String, String), (std::time::Instant, Vec<(&'static str, u64)>)>;

pub struct NativeEngineState {
    pub store: NativeStore,
    pub permissions: PermissionBroker,
    pub questions: QuestionBroker,
    pub mcp: Arc<McpHost>,
    pub code_index: CodeIndex,
    pub gateway: Gateway,
    pub locks: LockManager,
    pub txn: TxnManager,
    pub tracer: Arc<Tracer>,
    pub home: PathBuf,
    runs: Mutex<HashMap<String, RunState>>,
    precomputed: Mutex<HashMap<String, Precomputed>>,
    precomputing: Mutex<std::collections::HashSet<String>>,
    loaded: Mutex<HashMap<String, Vec<LoadedSource>>>,
    prompt_buckets: Mutex<PromptBucketsCache>,
}

impl NativeEngineState {
    pub fn new(root: PathBuf) -> Self {
        let home = crate::engine::home_dir().unwrap_or_else(std::env::temp_dir);
        Self::with_home(root, home)
    }

    pub fn with_home(root: PathBuf, home: PathBuf) -> Self {
        let tracer = Tracer::new(home.clone());
        tracer.prune(14);
        Self {
            store: NativeStore::open(root),
            permissions: PermissionBroker::new(),
            questions: QuestionBroker::new(),
            mcp: Arc::new(McpHost::new()),
            code_index: CodeIndex::new(),
            gateway: Gateway::new(home.clone()),
            locks: LockManager::new(),
            txn: TxnManager::new(),
            tracer,
            home,
            runs: Mutex::new(HashMap::new()),
            precomputed: Mutex::new(HashMap::new()),
            precomputing: Mutex::new(Default::default()),
            loaded: Mutex::new(HashMap::new()),
            prompt_buckets: Mutex::new(HashMap::new()),
        }
    }

    pub fn settings(&self) -> EngineSettings {
        EngineSettings::load(&self.home)
    }

    pub fn is_running(&self, session_id: &str) -> bool {
        self.runs
            .lock()
            .unwrap()
            .get(session_id)
            .is_some_and(|r| r.running)
    }

    /// Sessions with a turn running now (not every session: the screens show these as working).
    pub fn running_sessions(&self) -> Vec<String> {
        let mut out: Vec<String> = self
            .runs
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, r)| r.running)
            .map(|(id, _)| id.clone())
            .collect();
        out.sort();
        out
    }

    /// Messages waiting to steer or to run next, for the composer's queue display.
    pub fn pending_inbox(&self, session_id: &str) -> Value {
        let runs = self.runs.lock().unwrap();
        let Some(r) = runs.get(session_id) else {
            return json!({ "steer": [], "queue": [] });
        };
        let map = |q: &VecDeque<Inbound>| {
            q.iter()
                .map(|i| json!({ "id": i.id, "text": i.text }))
                .collect::<Vec<_>>()
        };
        json!({ "steer": map(&r.steer), "queue": map(&r.queue) })
    }

    /// Remove one waiting message (the person took it back to edit it).
    pub fn withdraw(&self, session_id: &str, inbound_id: &str) -> Option<String> {
        let mut runs = self.runs.lock().unwrap();
        let r = runs.get_mut(session_id)?;
        for q in [&mut r.steer, &mut r.queue] {
            if let Some(pos) = q.iter().position(|i| i.id == inbound_id) {
                return q.remove(pos).map(|i| i.text);
            }
        }
        None
    }

    /// Stop the running turn (and its subagents), refuse open requests, return queued texts.
    pub fn interrupt(&self, session_id: &str) -> (bool, Vec<String>) {
        let mut interrupted = false;
        let mut returned = Vec::new();
        {
            let mut runs = self.runs.lock().unwrap();
            if let Some(r) = runs.get_mut(session_id) {
                if r.running {
                    r.cancel.store(true, Ordering::SeqCst);
                    interrupted = true;
                }
                returned.extend(r.steer.drain(..).map(|i| i.text));
                returned.extend(r.queue.drain(..).map(|i| i.text));
            }
            for child in self.store.list_subagents(session_id) {
                if let Some(r) = runs.get_mut(&child.id)
                    && r.running
                {
                    r.cancel.store(true, Ordering::SeqCst);
                }
            }
        }
        self.permissions.cancel_session(session_id);
        self.questions.cancel_session(session_id);
        for child in self.store.list_subagents(session_id) {
            self.permissions.cancel_session(&child.id);
            self.questions.cancel_session(&child.id);
        }
        (interrupted, returned)
    }

    pub fn loaded_sources(&self, session_id: &str) -> Vec<LoadedSource> {
        self.loaded
            .lock()
            .unwrap()
            .get(session_id)
            .cloned()
            .unwrap_or_default()
    }

    fn begin_run(&self, session_id: &str) -> Arc<AtomicBool> {
        let mut runs = self.runs.lock().unwrap();
        let r = runs.entry(session_id.into()).or_default();
        r.running = true;
        r.cancel = Arc::new(AtomicBool::new(false));
        r.cancel.clone()
    }

    fn take_steer(&self, session_id: &str) -> Vec<Inbound> {
        self.runs
            .lock()
            .unwrap()
            .get_mut(session_id)
            .map(|r| r.steer.drain(..).collect())
            .unwrap_or_default()
    }

    fn has_steer(&self, session_id: &str) -> bool {
        self.runs
            .lock()
            .unwrap()
            .get(session_id)
            .is_some_and(|r| !r.steer.is_empty())
    }

    /// Next queued turn, or mark the session idle (atomically, so nothing submitted in between is lost).
    fn next_or_finish(&self, session_id: &str) -> Option<Inbound> {
        let mut runs = self.runs.lock().unwrap();
        let r = runs.get_mut(session_id)?;
        if let Some(n) = r.steer.pop_front().or_else(|| r.queue.pop_front()) {
            r.cancel = Arc::new(AtomicBool::new(false));
            return Some(n);
        }
        r.running = false;
        None
    }

    fn cancel_flag(&self, session_id: &str) -> Arc<AtomicBool> {
        self.runs
            .lock()
            .unwrap()
            .get(session_id)
            .map(|r| r.cancel.clone())
            .unwrap_or_else(|| Arc::new(AtomicBool::new(false)))
    }
}

pub fn default_config_path() -> Option<PathBuf> {
    let home = crate::engine::home_dir()?;
    let p = home.join(".config").join("opencode").join("opencode.json");
    if p.exists() { Some(p) } else { None }
}

pub fn read_config(cfg_path: &Path) -> Option<Value> {
    serde_json::from_str(&std::fs::read_to_string(cfg_path).ok()?).ok()
}

fn resolve_secret_ref(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(inner) = trimmed
        .strip_prefix("{file:")
        .and_then(|s| s.strip_suffix('}'))
    {
        let expanded = if let Some(rest) = inner
            .strip_prefix("~/")
            .or_else(|| inner.strip_prefix("~\\"))
        {
            crate::engine::home_dir()
                .map(|h| h.join(rest))
                .unwrap_or_else(|| PathBuf::from(inner))
        } else {
            PathBuf::from(inner)
        };
        return std::fs::read_to_string(expanded)
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
    }
    if let Some(var) = trimmed
        .strip_prefix("{env:")
        .and_then(|s| s.strip_suffix('}'))
    {
        return std::env::var(var.trim()).unwrap_or_default();
    }
    trimmed.to_string()
}

/// Known OpenAI-compatible endpoints and the variable that usually holds their key.
pub fn provider_defaults(provider_id: &str) -> Option<(&'static str, &'static str)> {
    Some(match provider_id {
        "openai" => ("https://api.openai.com/v1", "OPENAI_API_KEY"),
        "anthropic" => ("https://api.anthropic.com/v1", "ANTHROPIC_API_KEY"),
        "google" | "gemini" => (
            "https://generativelanguage.googleapis.com/v1beta/openai",
            "GEMINI_API_KEY",
        ),
        "deepseek" => ("https://api.deepseek.com/v1", "DEEPSEEK_API_KEY"),
        "openrouter" => ("https://openrouter.ai/api/v1", "OPENROUTER_API_KEY"),
        "groq" => ("https://api.groq.com/openai/v1", "GROQ_API_KEY"),
        "mistral" => ("https://api.mistral.ai/v1", "MISTRAL_API_KEY"),
        "xai" => ("https://api.x.ai/v1", "XAI_API_KEY"),
        "together" => ("https://api.together.xyz/v1", "TOGETHER_API_KEY"),
        "fireworks" => ("https://api.fireworks.ai/inference/v1", "FIREWORKS_API_KEY"),
        "cerebras" => ("https://api.cerebras.ai/v1", "CEREBRAS_API_KEY"),
        "nvidia" => ("https://integrate.api.nvidia.com/v1", "NVIDIA_API_KEY"),
        // OpenCode's hosted inference (paid models; its free tier only answers OpenCode itself).
        "opencode" => (
            "https://opencode.ai/inference/openai/v1",
            "OPENCODE_API_KEY",
        ),
        _ => return None,
    })
}

/// Resolve `base_url`, `api_key`, and `model_id` from the config (never logs keys).
pub fn resolve_provider_config(
    config_path: &Path,
    provider_id: &str,
    model_id: &str,
) -> Result<ProviderEndpoint, String> {
    let val = read_config(config_path)
        .ok_or_else(|| format!("Could not read {}", config_path.display()))?;
    let entry = val
        .get("providers")
        .and_then(|p| p.as_object())
        .and_then(|p| p.get(provider_id))
        .cloned()
        .unwrap_or(Value::Null);
    let defaults = provider_defaults(provider_id);
    let kind = anthropic::kind_of(provider_id, &entry);
    if entry.is_null() && defaults.is_none() {
        return Err(format!(
            "Provider '{provider_id}' is not set up. Add it in Settings → Models → Providers."
        ));
    }
    let settings = entry.get("settings").and_then(|s| s.as_object());
    let base_url = settings
        .and_then(|s| s.get("baseURL"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(String::from)
        .or_else(|| defaults.map(|d| d.0.to_string()))
        .or_else(|| (kind == ProviderKind::Anthropic).then(|| anthropic::API_BASE.to_string()))
        .ok_or_else(|| format!("Provider '{provider_id}' has no address (baseURL)."))?
        .trim_end_matches('/')
        .to_string();
    let mut api_key = settings
        .and_then(|s| s.get("apiKey"))
        .and_then(|v| v.as_str())
        .map(resolve_secret_ref)
        .unwrap_or_default();
    if api_key.is_empty() {
        api_key = super::provider_keys::get(provider_id).unwrap_or_default();
    }
    if api_key.is_empty()
        && let Some((_, var)) = defaults
    {
        api_key = std::env::var(var).unwrap_or_default();
    }
    Ok(ProviderEndpoint {
        base_url,
        api_key,
        model_id: model_id.into(),
        kind,
    })
}

pub fn parse_model_string(raw: &str) -> Option<ModelRef> {
    let (provider_id, id) = raw.trim().split_once('/')?;
    if provider_id.trim().is_empty() || id.trim().is_empty() {
        return None;
    }
    Some(ModelRef {
        id: id.trim().to_string(),
        provider_id: provider_id.trim().to_string(),
        variant: None,
    })
}

/// Providers, models (with context limits) and the default model; never exposes keys.
pub fn read_config_catalog(
    config_path: &Path,
) -> (
    Vec<NativeProviderInfo>,
    Vec<NativeModelInfo>,
    Option<ModelRef>,
) {
    let Some(val) = read_config(config_path) else {
        return (Vec::new(), Vec::new(), None);
    };
    let default_model = val
        .get("model")
        .and_then(|v| v.as_str())
        .and_then(parse_model_string);
    let mut providers_out = Vec::new();
    let mut models_out = Vec::new();
    if let Some(providers) = val.get("providers").and_then(|p| p.as_object()) {
        for (pid, entry) in providers {
            let s = entry.get("settings");
            let has = |k: &str| {
                s.and_then(|s| s.get(k))
                    .and_then(|v| v.as_str())
                    .is_some_and(|v| !v.trim().is_empty())
            };
            providers_out.push(NativeProviderInfo {
                id: pid.clone(),
                name: entry
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or(pid)
                    .to_string(),
                configured: has("apiKey") || has("baseURL") || super::provider_keys::is_saved(pid),
                key_saved: super::provider_keys::is_saved(pid),
            });
            if let Some(models_obj) = entry.get("models").and_then(|m| m.as_object()) {
                for (mid, m) in models_obj {
                    if m.get("disabled").and_then(|v| v.as_bool()).unwrap_or(false)
                        || m.get("hidden").and_then(|v| v.as_bool()).unwrap_or(false)
                    {
                        continue;
                    }
                    let images = m
                        .pointer("/capabilities/input")
                        .and_then(|v| v.as_array())
                        .is_some_and(|a| a.iter().any(|x| x == "image"));
                    models_out.push(NativeModelInfo {
                        id: mid.clone(),
                        provider_id: pid.clone(),
                        name: m
                            .get("name")
                            .and_then(|v| v.as_str())
                            .unwrap_or(mid)
                            .to_string(),
                        context: m.pointer("/limit/context").and_then(|v| v.as_u64()),
                        output: m.pointer("/limit/output").and_then(|v| v.as_u64()),
                        images,
                    });
                }
            } else if let Some(arr) = entry.get("models").and_then(|m| m.as_array()) {
                for mid in arr.iter().filter_map(|v| v.as_str()) {
                    models_out.push(NativeModelInfo {
                        id: mid.into(),
                        provider_id: pid.clone(),
                        name: mid.into(),
                        context: None,
                        output: None,
                        images: false,
                    });
                }
            }
        }
    }
    if let Some(def) = &default_model
        && !models_out
            .iter()
            .any(|m| m.provider_id == def.provider_id && m.id == def.id)
    {
        models_out.push(NativeModelInfo {
            id: def.id.clone(),
            provider_id: def.provider_id.clone(),
            name: def.id.clone(),
            context: None,
            output: None,
            images: false,
        });
    }
    (providers_out, models_out, default_model)
}

pub fn resolve_default_model(config_path: &Path) -> Option<ModelRef> {
    read_config_catalog(config_path).2
}

fn context_limit(cfg_path: &Path, model: &ModelRef, fallback: u64) -> u64 {
    read_config_catalog(cfg_path)
        .1
        .into_iter()
        .find(|m| m.provider_id == model.provider_id && m.id == model.id)
        .and_then(|m| m.context)
        .unwrap_or(fallback)
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct ChatUsage {
    #[serde(default)]
    pub prompt_tokens: u64,
    #[serde(default)]
    pub completion_tokens: u64,
}

#[derive(Debug, Deserialize)]
pub struct ChatCompletionResponse {
    pub choices: Vec<ChatChoice>,
    #[serde(default)]
    pub usage: Option<ChatUsage>,
}

#[derive(Debug, Deserialize)]
pub struct ChatChoice {
    pub message: ChatAssistantMessage,
    #[serde(default)]
    pub finish_reason: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ChatAssistantMessage {
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default, alias = "reasoning")]
    pub reasoning_content: Option<String>,
    #[serde(default)]
    pub tool_calls: Option<Vec<ChatToolCall>>,
    /// The provider's own content blocks for replay (native Claude only; never part of an OpenAI-style reply).
    #[serde(skip)]
    pub provider_content: Option<Value>,
}

#[derive(Debug, Deserialize, Clone)]
pub struct ChatToolCall {
    pub id: String,
    pub function: ChatToolFunction,
}

#[derive(Debug, Deserialize, Clone)]
pub struct ChatToolFunction {
    pub name: String,
    #[serde(default)]
    pub arguments: String,
}

fn emit_event(app: &AppHandle, kind: &str, session_id: &str, data: Value) {
    let _ = app.emit(
        "native-engine-event",
        NativeEngineEvent {
            kind: kind.into(),
            session_id: session_id.into(),
            data,
        },
    );
}

/// Production I/O: Tauri events and the HTTP transports.
pub fn production_io(app: AppHandle) -> Result<EngineIo, String> {
    let cfg_path = default_config_path()
        .ok_or("No model settings yet. Add a provider in Settings → Models → Providers.")?;
    let (transport, stream) = http_transports()?;
    let emit: EventEmitter = Arc::new(move |kind, sid, data| emit_event(&app, kind, sid, data));
    Ok(EngineIo {
        emit,
        transport,
        stream: Some(stream),
        cfg_path,
    })
}

/// Remove what only the native Claude provider reads, before a body goes to an OpenAI-compatible provider.
pub fn strip_provider_fields(body: &mut Value) {
    if let Some(msgs) = body.get_mut("messages").and_then(|m| m.as_array_mut()) {
        for m in msgs {
            if let Some(o) = m.as_object_mut() {
                o.remove(PROVIDER_CONTENT_KEY);
            }
        }
    }
}

/// The real model transports: OpenAI-compatible chat completions over HTTP, or native Claude through the SDK,
/// by the endpoint's kind.
pub fn http_transports() -> Result<(ModelTransport, StreamTransport), String> {
    let http = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(600))
        .build()
        .map_err(|e| e.to_string())?;
    // Streams have no total limit (a long answer may take many minutes); a silent stream is caught by the idle
    // check below instead.
    let stream_http = reqwest::Client::builder()
        .no_proxy()
        .connect_timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())?;
    let stream: StreamTransport = Arc::new(
        move |endpoint: ProviderEndpoint, mut body: Value, sink: DeltaSink| {
            let http = stream_http.clone();
            Box::pin(async move {
                if endpoint.kind == ProviderKind::Anthropic {
                    return anthropic::call(&endpoint, &body, Some(&*sink)).await;
                }
                strip_provider_fields(&mut body);
                body["stream"] = json!(true);
                body["stream_options"] = json!({ "include_usage": true });
                let mut req = http
                    .post(format!("{}/chat/completions", endpoint.base_url))
                    .header("Accept", "text/event-stream")
                    .json(&body);
                if !endpoint.api_key.is_empty() {
                    req = req.bearer_auth(&endpoint.api_key);
                }
                let mut resp = req
                    .send()
                    .await
                    .map_err(|e| format!("Model request failed: {e}"))?;
                if !resp.status().is_success() {
                    let status = resp.status();
                    let err_body: String = resp
                        .text()
                        .await
                        .unwrap_or_default()
                        .chars()
                        .take(2000)
                        .collect();
                    return Err(format!("Model returned {status}: {err_body}"));
                }
                let is_sse = resp
                    .headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .is_some_and(|v| v.contains("event-stream"));
                if !is_sse {
                    // A provider that ignores `stream: true` sends the whole reply as JSON.
                    return resp
                        .json::<ChatCompletionResponse>()
                        .await
                        .map_err(|e| format!("Invalid model response: {e}"));
                }
                let mut acc = SseAccumulator::default();
                let idle_limit = stream_idle_limit();
                let mut quiet = Duration::ZERO;
                loop {
                    // Wait in one-second steps: Stop works even while the model sends nothing, and a stream that
                    // stays silent too long counts as failed (and is retried) instead of hanging the turn.
                    let chunk =
                        match tokio::time::timeout(Duration::from_secs(1), resp.chunk()).await {
                            Err(_) => {
                                if !sink(Delta::default()) {
                                    return Err("Interrupted by user.".into());
                                }
                                quiet += Duration::from_secs(1);
                                if quiet >= idle_limit {
                                    return Err(format!(
                                        "Model request failed: the model stopped sending for {} s.",
                                        idle_limit.as_secs()
                                    ));
                                }
                                continue;
                            }
                            Ok(c) => {
                                c.map_err(|e| format!("Model request failed while streaming: {e}"))?
                            }
                        };
                    quiet = Duration::ZERO;
                    let Some(bytes) = chunk else { break };
                    let d = acc.feed(&bytes)?;
                    if !d.is_empty() && !sink(d) {
                        return Err("Interrupted by user.".into());
                    }
                    if acc.is_done() {
                        break;
                    }
                }
                acc.finish()
            })
        },
    );
    let transport: ModelTransport = Arc::new(move |endpoint: ProviderEndpoint, mut body: Value| {
        let http = http.clone();
        Box::pin(async move {
            if endpoint.kind == ProviderKind::Anthropic {
                return anthropic::call(&endpoint, &body, None).await;
            }
            strip_provider_fields(&mut body);
            let mut req = http
                .post(format!("{}/chat/completions", endpoint.base_url))
                .json(&body);
            if !endpoint.api_key.is_empty() {
                req = req.bearer_auth(&endpoint.api_key);
            }
            let resp = req
                .send()
                .await
                .map_err(|e| format!("Model request failed: {e}"))?;
            if !resp.status().is_success() {
                let status = resp.status();
                let err_body: String = resp
                    .text()
                    .await
                    .unwrap_or_default()
                    .chars()
                    .take(2000)
                    .collect();
                return Err(format!("Model returned {status}: {err_body}"));
            }
            resp.json::<ChatCompletionResponse>()
                .await
                .map_err(|e| format!("Invalid model response: {e}"))
        })
    });
    Ok((transport, stream))
}

/// How long a model stream may stay silent before it counts as stalled (tests shorten it).
pub(crate) static STREAM_IDLE_SECS: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(120);

fn stream_idle_limit() -> Duration {
    Duration::from_secs(STREAM_IDLE_SECS.load(Ordering::Relaxed).max(1))
}

fn retryable(err: &str) -> bool {
    let e = err.to_ascii_lowercase();
    e.contains(" 429")
        || e.contains(" 500")
        || e.contains(" 502")
        || e.contains(" 503")
        || e.contains(" 504")
        || e.contains("request failed")
        || e.contains("overloaded")
        || e.contains("timed out")
}

/// Call the model with up to 3 retries for rate limits and server errors (stops at once on interrupt).
async fn call_model(
    io: &EngineIo,
    endpoint: &ProviderEndpoint,
    body: Value,
    cancel: &AtomicBool,
) -> Result<ChatCompletionResponse, String> {
    let mut delay = Duration::from_secs(1);
    let mut last = String::new();
    for attempt in 0..4 {
        if cancel.load(Ordering::SeqCst) {
            return Err("Interrupted by user.".into());
        }
        match (io.transport)(endpoint.clone(), body.clone()).await {
            Ok(r) => return Ok(r),
            Err(e) if attempt < 3 && retryable(&e) => {
                last = e;
                tokio::time::sleep(delay).await;
                delay *= 3;
            }
            Err(e) => return Err(friendly_model_error(&e)),
        }
    }
    Err(friendly_model_error(&last))
}

/// Like `call_model`, streaming the reply to the session as `message.delta` events
/// (`{ streamId, text, reasoning }`, newest piece only). Each attempt has its own stream id, so a retried
/// attempt replaces what the failed one showed. Providers that refuse streaming get one whole-reply call.
async fn call_model_streaming(
    io: &EngineIo,
    endpoint: &ProviderEndpoint,
    body: Value,
    cancel: &Arc<AtomicBool>,
    session_id: &str,
) -> Result<ChatCompletionResponse, String> {
    let Some(stream) = io.stream.clone() else {
        return call_model(io, endpoint, body, cancel).await;
    };
    let mut delay = Duration::from_secs(1);
    let mut last = String::new();
    for attempt in 0..4 {
        if cancel.load(Ordering::SeqCst) {
            return Err("Interrupted by user.".into());
        }
        let stream_id = format!("st_{}", uuid::Uuid::new_v4().simple());
        let batcher = Arc::new(DeltaBatcher::new(Duration::from_millis(40)));
        let sent_any = Arc::new(AtomicBool::new(false));
        let send = {
            let emit = io.emit.clone();
            let sid = session_id.to_string();
            let stream_id = stream_id.clone();
            let sent_any = sent_any.clone();
            move |d: Delta| {
                if d.is_empty() {
                    return;
                }
                sent_any.store(true, Ordering::SeqCst);
                emit(
                    "message.delta",
                    &sid,
                    json!({ "streamId": stream_id, "text": d.text, "reasoning": d.reasoning }),
                );
            }
        };
        let sink: DeltaSink = {
            let batcher = batcher.clone();
            let cancel = cancel.clone();
            let send = send.clone();
            Arc::new(move |d: Delta| {
                if cancel.load(Ordering::SeqCst) {
                    return false;
                }
                send(batcher.push(d));
                true
            })
        };
        let result = stream(endpoint.clone(), body.clone(), sink).await;
        send(batcher.flush());
        match result {
            Ok(r) => return Ok(r),
            Err(e) if cancel.load(Ordering::SeqCst) => return Err(e),
            Err(e)
                if attempt == 0
                    && !sent_any.load(Ordering::SeqCst)
                    && (e.contains(" 400") || e.contains(" 422"))
                    && e.to_ascii_lowercase().contains("stream") =>
            {
                // The provider does not take streaming requests: ask for the whole reply instead.
                return call_model(io, endpoint, body, cancel).await;
            }
            Err(e) if attempt < 3 && retryable(&e) => {
                last = e;
                (io.emit)(
                    "message.delta",
                    session_id,
                    json!({ "streamId": stream_id, "reset": true }),
                );
                tokio::time::sleep(delay).await;
                delay *= 3;
            }
            Err(e) => return Err(friendly_model_error(&e)),
        }
    }
    Err(friendly_model_error(&last))
}

fn friendly_model_error(e: &str) -> String {
    if e.contains(" 401") {
        return format!(
            "The model provider refused the key (401). Check the key in Settings → Models → Providers. ({e})"
        );
    }
    if e.contains(" 403") && e.to_ascii_lowercase().contains("opencode") {
        return "OpenCode's free models only answer the OpenCode app. Choose a paid OpenCode model with your OpenCode API key, or another provider.".into();
    }
    e.to_string()
}

pub fn build_openai_messages(
    system: &str,
    summary: Option<&str>,
    active: &[NativeMessage],
) -> Vec<Value> {
    let mut out = vec![json!({ "role": "system", "content": system })];
    if let Some(s) = summary {
        out.push(json!({
            "role": "user",
            "content": format!("<checkpoint>\nThe earlier part of this session was compacted. Checkpoint:\n\n{s}\n</checkpoint>")
        }));
        out.push(json!({ "role": "assistant", "content": "Understood. I'll continue from the checkpoint." }));
    }
    for m in active {
        match m.role.as_str() {
            "tool" => out.push(json!({
                "role": "tool",
                "tool_call_id": m.tool_call_id.clone().unwrap_or_else(|| "call".into()),
                "content": m.text
            })),
            "assistant" => {
                let mut msg = if let Some(calls) = m.tool_calls.as_ref().filter(|c| !c.is_empty()) {
                    json!({
                        "role": "assistant",
                        "content": if m.text.is_empty() { Value::Null } else { json!(m.text) },
                        "tool_calls": calls
                    })
                } else if !m.text.is_empty() || m.provider_content.is_some() {
                    json!({ "role": "assistant", "content": m.text })
                } else {
                    continue;
                };
                if let Some(raw) = &m.provider_content {
                    msg[PROVIDER_CONTENT_KEY] = raw.clone();
                }
                out.push(msg);
            }
            "user" => out.push(json!({ "role": "user", "content": user_content(m) })),
            _ => {}
        }
    }
    let mut out = compaction::sanitize_tool_pairs(out);
    compaction::clear_old_tool_results(&mut out);
    out
}

/// A user message as the model sees it: text, plus pictures as image parts and text files inline.
pub fn user_content(m: &NativeMessage) -> Value {
    use base64::Engine as _;
    let Some(files) = m.files.as_ref().filter(|f| !f.is_empty()) else {
        return json!(m.text);
    };
    let mut parts = vec![json!({ "type": "text", "text": m.text })];
    for f in files {
        let uri = f.get("uri").and_then(|v| v.as_str()).unwrap_or("");
        let name = f.get("name").and_then(|v| v.as_str()).unwrap_or("file");
        let Some(rest) = uri.strip_prefix("data:") else {
            parts.push(json!({ "type": "text", "text": format!("[attached: {name} at {uri}]") }));
            continue;
        };
        let (meta, data) = rest.split_once(',').unwrap_or((rest, ""));
        let mime = meta.split(';').next().unwrap_or("");
        if mime.starts_with("image/") {
            parts.push(json!({ "type": "image_url", "image_url": { "url": uri } }));
        } else if meta.ends_with(";base64")
            && let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(data)
            && let Ok(text) = String::from_utf8(bytes)
        {
            let text: String = text.chars().take(100_000).collect();
            parts.push(json!({ "type": "text", "text": format!("<file name=\"{name}\">\n{text}\n</file>") }));
        } else {
            parts.push(json!({ "type": "text", "text": format!("[attached: {name} ({mime}), not readable as text]") }));
        }
    }
    json!(parts)
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    let prefix: String = s.chars().take(max_chars).collect();
    format!("{prefix}…")
}

/// A compact summary of a parent session (todos + latest request only, never chat history).
pub fn pack_parent_context(store: &NativeStore, parent_id: &str) -> String {
    let mut parts = Vec::new();
    let todos = store.list_todos(parent_id);
    if !todos.is_empty() {
        let lines: Vec<String> = todos
            .into_iter()
            .take(8)
            .map(|t| format!("- [{}] {}", t.status, t.content))
            .collect();
        parts.push(format!("Active todos:\n{}", lines.join("\n")));
    }
    if let Some(last_user) = store
        .list_messages(parent_id)
        .into_iter()
        .rev()
        .find(|m| m.role == "user" && !m.text.trim().is_empty())
    {
        parts.push(format!(
            "Latest parent request: {}",
            truncate_chars(last_user.text.trim(), 500)
        ));
    }
    parts.join("\n\n")
}

/// Scoped `(system_instructions, user_brief)` for an isolated task subagent.
pub fn build_subagent_prompts(
    directory: &str,
    role: &str,
    instructions: &str,
    context_summary: Option<&str>,
    files: &[String],
    parent_summary: Option<&str>,
) -> (String, String) {
    let sys_prompt = format!(
        "You are a focused \"{role}\" subagent working in {directory}.\n\
         Instructions:\n{instructions}\n\n\
         Operate strictly on this assignment. When finished, return a concise final report with your findings or changes."
    );
    let mut brief = vec![format!("Task ({role}):\n{instructions}")];
    if let Some(summary) = context_summary.map(str::trim).filter(|s| !s.is_empty()) {
        brief.push(format!("Context summary:\n{summary}"));
    }
    if !files.is_empty() {
        brief.push(format!("Focus files:\n- {}", files.join("\n- ")));
    }
    if let Some(ps) = parent_summary.map(str::trim).filter(|s| !s.is_empty()) {
        brief.push(ps.to_string());
    }
    brief.push("Return only your concise final report; do not dump raw files.".into());
    (sys_prompt, brief.join("\n\n"))
}

// ---------------------------------------------------------------- zero-context mutation payloads

/// The code slice of `symbol` in `text`: (first line, last line, slice), 1-based inclusive.
pub fn symbol_slice(text: &str, symbol: &str, ext: &str) -> Option<(usize, usize, String)> {
    let lines: Vec<&str> = text.lines().collect();
    let sym = regex::escape(symbol);
    let decl = regex::Regex::new(&format!(
        r"(?:\b(?:fn|function|class|struct|enum|interface|type|def|trait|impl|func|module|object)\s+{sym}\b)|(?:\b(?:const|let|var)\s+{sym}\s*[:=])|(?:^\s*(?:pub\s+|export\s+|async\s+|static\s+|public\s+|private\s+|protected\s+)*{sym}\s*\()"
    ))
    .ok()?;
    let start = lines.iter().position(|l| decl.is_match(l))?;
    // Include leading doc comments / decorators.
    let mut first = start;
    while first > 0 {
        let prev = lines[first - 1].trim_start();
        if prev.starts_with("///")
            || prev.starts_with("//")
            || prev.starts_with('#')
            || prev.starts_with('@')
            || prev.starts_with("/**")
            || prev.starts_with('*')
        {
            first -= 1;
        } else {
            break;
        }
    }
    let end = if ext == "py" {
        let indent = lines[start].len() - lines[start].trim_start().len();
        let mut e = start;
        for (i, l) in lines.iter().enumerate().skip(start + 1) {
            if l.trim().is_empty() {
                continue;
            }
            if l.len() - l.trim_start().len() <= indent {
                break;
            }
            e = i;
        }
        e
    } else {
        let mut depth = 0i32;
        let mut seen_open = false;
        let mut e = start;
        'scan: for (i, l) in lines.iter().enumerate().skip(start) {
            let mut in_str: Option<char> = None;
            let mut prev = '\0';
            for c in l.chars() {
                if let Some(q) = in_str {
                    if c == q && prev != '\\' {
                        in_str = None;
                    }
                } else if c == '"' || c == '`' || (c == '\'' && ext != "rs") {
                    in_str = Some(c);
                } else if c == '/' && prev == '/' {
                    break;
                } else if c == '{' {
                    depth += 1;
                    seen_open = true;
                } else if c == '}' {
                    depth -= 1;
                }
                prev = c;
            }
            e = i;
            if seen_open && depth <= 0 {
                break 'scan;
            }
            if !seen_open && l.trim_end().ends_with(';') {
                break 'scan;
            }
        }
        e
    };
    Some((first + 1, end + 1, lines[first..=end].join("\n")))
}

/// Imports and one-line signatures of a file: the minimal schema a mutation worker needs.
pub fn file_schema(text: &str) -> (Vec<String>, Vec<String>) {
    let import =
        regex::Regex::new(r"^\s*(import\b|from\s+\S+\s+import\b|use\s+|#include\b|require\()")
            .unwrap();
    let decl = regex::Regex::new(r"^\s*(pub(\(crate\))?\s+|export\s+(default\s+)?|async\s+)*(fn|function|class|struct|enum|interface|type|def|trait|impl|const|func)\b").unwrap();
    let imports: Vec<String> = text
        .lines()
        .filter(|l| import.is_match(l))
        .take(40)
        .map(|l| l.trim().to_string())
        .collect();
    let sigs: Vec<String> = text
        .lines()
        .filter(|l| decl.is_match(l))
        .take(60)
        .map(|l| {
            l.trim()
                .trim_end_matches('{')
                .trim()
                .chars()
                .take(200)
                .collect()
        })
        .collect();
    (imports, sigs)
}

/// The zero-context payload: target, slice and minimal schema. No conversation.
#[allow(clippy::too_many_arguments)]
pub fn mutation_payload(
    path: &str,
    symbol: &str,
    start: usize,
    end: usize,
    slice: &str,
    text: &str,
    ext: &str,
    instruction: &str,
) -> Value {
    let (imports, signatures) = file_schema(text);
    json!({
        "target": { "path": path, "symbol": symbol, "startLine": start, "endLine": end },
        "slice": slice,
        "schema": { "language": ext, "imports": imports, "signatures": signatures },
        "instruction": instruction,
    })
}

pub const MUTATION_SYSTEM: &str = "You are a code mutation worker. You receive one JSON payload: `target` (file, symbol, line range), \
`slice` (the exact current code of that symbol), `schema` (the file's imports and signatures, for reference only) and `instruction`. \
Return ONLY the complete replacement for `slice` in a single fenced code block — same language, same indentation, nothing else. \
Do not invent imports or symbols that are not in the schema unless the instruction asks for them.";

pub fn extract_code_block(text: &str) -> Option<String> {
    let start = text.find("```")?;
    let after = &text[start + 3..];
    let body_start = after.find('\n')? + 1;
    let body = &after[body_start..];
    let end = body.rfind("```")?;
    Some(body[..end].trim_end_matches('\n').to_string())
}

// ---------------------------------------------------------------- submit / drive

/// Start a turn, or steer / queue into the running one.
#[cfg(test)]
pub fn submit(
    state: &Arc<NativeEngineState>,
    io: EngineIo,
    session_id: &str,
    text: String,
    delivery: Delivery,
) -> Result<SubmitOutcome, String> {
    submit_with_files(state, io, session_id, text, delivery, None)
}

/// `submit` with attachments (`{ uri, name }`, data URLs).
pub fn submit_with_files(
    state: &Arc<NativeEngineState>,
    io: EngineIo,
    session_id: &str,
    text: String,
    delivery: Delivery,
    files: Option<Vec<Value>>,
) -> Result<SubmitOutcome, String> {
    if state.store.get_session(session_id).is_none() {
        return Err(format!("Session not found: {session_id}"));
    }
    if text.trim().is_empty() {
        return Err("Write a message first.".into());
    }
    let inbound = Inbound {
        id: format!("in_{}", uuid::Uuid::new_v4().simple()),
        text,
        delivery,
        files: files.filter(|f| !f.is_empty()),
    };
    {
        let mut runs = state.runs.lock().unwrap();
        let r = runs.entry(session_id.into()).or_default();
        if !r.running {
            r.running = true;
            r.cancel = Arc::new(AtomicBool::new(false));
        } else {
            let outcome = if delivery == Delivery::Queue {
                r.queue.push_back(inbound.clone());
                SubmitOutcome::Queued
            } else {
                r.steer.push_back(inbound.clone());
                SubmitOutcome::Steered
            };
            drop(runs);
            (io.emit)(
                "session.inbox.added",
                session_id,
                json!({ "id": inbound.id, "text": inbound.text, "delivery": if outcome == SubmitOutcome::Queued { "queue" } else { "steer" } }),
            );
            return Ok(outcome);
        }
    }
    let st = state.clone();
    let sid = session_id.to_string();
    spawn_engine_task(async move { drive(st, io, sid, inbound).await });
    Ok(SubmitOutcome::Started)
}

/// Spawn engine work from any thread. Sync Tauri commands run on the main thread, which has no
/// Tokio runtime: a bare `tokio::spawn` there panics, and with `panic = "abort"` the app dies
/// (0.3.0 crashed on the first message). Use the caller's runtime when there is one (tests,
/// async callers), otherwise Tauri's shared runtime.
pub(crate) fn spawn_engine_task<F>(fut: F)
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    match tokio::runtime::Handle::try_current() {
        Ok(handle) => {
            handle.spawn(fut);
        }
        Err(_) => {
            tauri::async_runtime::spawn(fut);
        }
    }
}

async fn drive(state: Arc<NativeEngineState>, io: EngineIo, session_id: String, first: Inbound) {
    let mut next = Some(first);
    while let Some(inb) = next {
        let settings = state.settings();
        run_turn(
            state.clone(),
            io.clone(),
            session_id.clone(),
            inb.text,
            inb.delivery,
            inb.files,
            settings.max_steps,
            0,
            None,
        )
        .await;
        next = state.next_or_finish(&session_id);
        if let Some(n) = &next {
            (io.emit)("session.inbox.started", &session_id, json!({ "id": n.id }));
        }
    }
    (io.emit)(
        "session.status",
        &session_id,
        json!({ "status": { "type": "idle" } }),
    );
    (io.emit)("session.idle", &session_id, json!({}));
    state.tracer.flush().await;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TurnEnd {
    Completed,
    Interrupted,
    Aborted,
    Failed(String),
}

fn root_session(store: &NativeStore, id: &str) -> String {
    let mut cur = id.to_string();
    for _ in 0..8 {
        match store.get_session(&cur).and_then(|s| s.parent_session_id) {
            Some(p) => cur = p,
            None => break,
        }
    }
    cur
}

/// Run one turn. Boxed so subagents can recurse.
#[allow(clippy::too_many_arguments)]
pub fn run_turn(
    state: Arc<NativeEngineState>,
    io: EngineIo,
    session_id: String,
    user_text: String,
    delivery: Delivery,
    files: Option<Vec<Value>>,
    max_steps: usize,
    depth: u8,
    parent_span: Option<SpanContext>,
) -> Pin<Box<dyn Future<Output = TurnEnd> + Send>> {
    Box::pin(async move {
        let emit = io.emit.clone();
        let Some(session) = state.store.get_session(&session_id) else {
            return TurnEnd::Failed("Session not found.".into());
        };
        let cancel = if depth == 0 {
            state.cancel_flag(&session_id)
        } else {
            state.begin_run(&session_id)
        };
        let mut workspace = PathBuf::from(&session.directory);
        if !workspace.is_dir() {
            let msg = state.store.append_message(&session_id, "assistant", format!("Error: the folder {} does not exist any more. Move the session to another folder.", session.directory), None, None);
            emit("message.updated", &session_id, json!(msg));
            return TurnEnd::Failed("missing folder".into());
        }
        state.code_index.update_workspace(&workspace);
        let is_subagent = depth > 0 || session.parent_session_id.is_some();
        let config = read_config(&io.cfg_path);
        let agents = prompt::list_agents(&workspace, &state.home, config.as_ref());
        let agent: AgentDef = agents
            .iter()
            .find(|a| a.id == session.agent)
            .cloned()
            .or_else(|| agents.iter().find(|a| a.id == "auto").cloned())
            .expect("built-in agents exist");
        let read_only = agent.read_only
            || session
                .permissions
                .iter()
                .any(|r| r.action == "edit" && r.resource == "*" && r.effect == "deny");

        let mut user_msg = NativeMessage::new(&session_id, "user", user_text.clone());
        user_msg.delivery = Some(delivery.as_str().into());
        user_msg.files = files;
        let user_msg = state.store.push_message(user_msg);
        emit("message.updated", &session_id, json!(user_msg));
        if depth == 0
            && let Some(s) = state
                .store
                .auto_title(&session_id, title_from_prompt(&user_text))
        {
            emit("session.renamed", &session_id, json!({ "title": s.title }));
        }
        emit(
            "session.status",
            &session_id,
            json!({ "status": { "type": "busy" } }),
        );
        let txn_key = root_session(&state.store, &session_id);
        let mut turn_id = if depth == 0 {
            state.txn.begin_turn(&txn_key, &workspace)
        } else {
            state.txn.current_turn(&txn_key).unwrap_or_default()
        };

        let mut turn_span = state
            .tracer
            .start("agent.turn", &session_id, parent_span.as_ref());
        turn_span.set("agent.id", agent.id.clone());
        turn_span.set("agent.depth", depth as i64);
        let turn_ctx = turn_span.context();

        let settings = state.settings();
        let result: Result<TurnEnd, String> = async {
            let model_ref = session
                .model
                .clone()
                .or_else(|| agent.model.as_deref().and_then(parse_model_string))
                .or_else(|| resolve_default_model(&io.cfg_path))
                .ok_or("No model selected. Choose one in the model picker or set a default in Settings → Models.")?;
            let endpoint = resolve_provider_config(&io.cfg_path, &model_ref.provider_id, &model_ref.id)?;
            let limit = context_limit(&io.cfg_path, &model_ref, settings.default_context);
            let gateway_summary = {
                let pol = state.gateway.policy_for(&workspace, is_subagent);
                format!(
                    "{:?} enforcement; network {:?} ({} allowed hosts); writes limited to the workspace, temp and package caches.",
                    enforcement_available(&pol),
                    pol.mode,
                    pol.allow.len()
                )
            };

            for step in 0..max_steps.max(1) {
                if cancel.load(Ordering::SeqCst) {
                    return Ok(TurnEnd::Interrupted);
                }
                if depth == 0 {
                    for s in state.take_steer(&session_id) {
                        let mut m = NativeMessage::new(&session_id, "user", s.text);
                        m.delivery = Some("steer".into());
                        m.files = s.files;
                        let m = state.store.push_message(m);
                        emit("message.updated", &session_id, json!(m));
                        emit("session.inbox.started", &session_id, json!({ "id": s.id }));
                    }
                }

                // System prompt (top-level) or the subagent's own scoped instructions.
                let system = match &session.system_instructions {
                    Some(sys) if is_subagent => sys.clone(),
                    _ => {
                        // Reads instruction files and ~150 skill files: on a blocking thread, so the async workers
                        // that answer the window's calls are never held up by disk reads.
                        let mut sp = {
                            let (ws, home, ag, cfg, gw) = (
                                workspace.clone(),
                                state.home.clone(),
                                agent.clone(),
                                config.clone(),
                                gateway_summary.clone(),
                            );
                            tokio::task::spawn_blocking(move || prompt::build_system_prompt(&ws, &home, &ag, cfg.as_ref(), &gw))
                                .await
                                .map_err(|e| format!("Could not build the instructions: {e}"))?
                        };
                        let mut offered = tool_schemas_for_session(is_subagent, read_only);
                        if !read_only {
                            offered.extend(state.mcp.tool_schemas());
                        }
                        sp.text.push_str(&prompt::capabilities_section(&offered, &agents, &agent.id));
                        if step == 0 {
                            emit("session.context.loaded", &session_id, json!({ "sources": sp.sources }));
                            state.loaded.lock().unwrap().insert(session_id.clone(), sp.sources.clone());
                        }
                        sp.text
                    }
                };

                if depth == 0 && settings.auto_compact {
                    maybe_compact(&state, &io, &session_id, &endpoint, limit, &settings, &system, &cancel).await;
                }

                let history = state.store.list_messages(&session_id);
                let (summary, active) = compaction::active_view(&history);
                let messages = build_openai_messages(&system, summary.as_deref(), &active);
                let mut tools = tool_schemas_for_session(is_subagent, read_only);
                if !read_only {
                    tools.extend(state.mcp.tool_schemas());
                }
                let mut body = json!({ "model": endpoint.model_id, "messages": messages, "tools": tools });
                if let Some(v) = &model_ref.variant {
                    body["reasoning_effort"] = json!(v);
                }

                let mut chat_span = state.tracer.start("gen_ai.chat", &session_id, Some(&turn_ctx));
                chat_span.set("gen_ai.system", model_ref.provider_id.clone());
                chat_span.set("gen_ai.request.model", model_ref.id.clone());
                let parsed = match call_model_streaming(&io, &endpoint, body.clone(), &cancel, &session_id).await {
                    Ok(p) => p,
                    Err(e) if compaction::is_context_overflow(&e) && depth == 0 => {
                        emit("session.compaction.started", &session_id, json!({ "reason": "overflow" }));
                        match compact_now(&state, &io, &session_id, &endpoint, limit, None).await {
                            Ok(_) => {
                                chat_span.end(Err("context overflow; compacted and retried".into()));
                                continue;
                            }
                            Err(ce) => {
                                chat_span.end(Err(ce.clone()));
                                return Err(format!("{e}\nCompacting did not help: {ce}"));
                            }
                        }
                    }
                    Err(e) => {
                        chat_span.end(Err(e.clone()));
                        if cancel.load(Ordering::SeqCst) {
                            return Ok(TurnEnd::Interrupted);
                        }
                        return Err(e);
                    }
                };
                let usage = parsed.usage.clone().unwrap_or_default();
                let est = compaction::estimate_tokens(body["messages"].as_array().map(Vec::as_slice).unwrap_or(&[]));
                let prompt_tokens = if usage.prompt_tokens > 0 { usage.prompt_tokens } else { est };
                chat_span.set("gen_ai.usage.input_tokens", prompt_tokens);
                chat_span.set("gen_ai.usage.output_tokens", usage.completion_tokens);
                let choice = parsed.choices.into_iter().next().ok_or("The model returned nothing.")?;
                chat_span.set("gen_ai.response.finish_reasons", choice.finish_reason.clone().unwrap_or_default());
                chat_span.end(Ok(()));
                if let Some(s) = state.store.record_usage(&session_id, prompt_tokens, usage.completion_tokens) {
                    emit(
                        "session.usage.updated",
                        &session_id,
                        json!({ "usage": s.usage, "contextLimit": limit, "percent": (s.usage.last_prompt_tokens * 100) / limit.max(1) }),
                    );
                }
                if depth == 0 && settings.auto_compact && settings.background_compact && prompt_tokens * 100 >= limit * settings.precompact_at_percent as u64 {
                    start_precompute(&state, &io, &session_id, &endpoint, limit);
                }

                let assistant_text = choice.message.content.unwrap_or_default();
                let reasoning = choice.message.reasoning_content.filter(|r| !r.trim().is_empty());
                let tool_calls = choice.message.tool_calls.unwrap_or_default();
                let serialized: Option<Vec<Value>> = (!tool_calls.is_empty()).then(|| {
                    tool_calls
                        .iter()
                        .map(|tc| json!({ "id": tc.id, "type": "function", "function": { "name": tc.function.name, "arguments": tc.function.arguments } }))
                        .collect()
                });
                let mut am = NativeMessage::new(&session_id, "assistant", assistant_text);
                am.tool_calls = serialized;
                am.reasoning = reasoning;
                am.provider_content = choice.message.provider_content;
                am.usage = Some(MessageUsage { input_tokens: prompt_tokens, output_tokens: usage.completion_tokens });
                let am = state.store.push_message(am);
                emit("message.updated", &session_id, json!(am));
                if tool_calls.is_empty() {
                    if choice.finish_reason.as_deref() == Some("length") {
                        let note = state.store.append_message(&session_id, "assistant", "(The reply hit the model's output limit. Say \"continue\" to get the rest.)".into(), None, None);
                        emit("message.updated", &session_id, json!(note));
                    }
                    return Ok(TurnEnd::Completed);
                }

                let mut j = 0;
                let mut step_images: Vec<String> = Vec::new();
                while j < tool_calls.len() {
                    let tc = &tool_calls[j];
                    if cancel.load(Ordering::SeqCst) {
                        skip_rest(&state, &emit, &session_id, &tool_calls[j..], "Interrupted before this ran.");
                        return Ok(TurnEnd::Interrupted);
                    }
                    if depth == 0 && state.has_steer(&session_id) {
                        skip_rest(&state, &emit, &session_id, &tool_calls[j..], "Skipped: the person sent a new message. Read it and re-plan.");
                        break;
                    }
                    let args: Value = serde_json::from_str(&tc.function.arguments).unwrap_or_else(|_| json!({}));
                    // `server`: the permission names the action and the server ("start web"), and `add` its command.
                    let server_resource = (tc.function.name == "server").then(|| {
                        let act = args.get("action").and_then(|v| v.as_str()).unwrap_or("list");
                        let target = args.get("command").or_else(|| args.get("name")).and_then(|v| v.as_str()).unwrap_or("");
                        format!("{act} {target}").trim().to_string()
                    });
                    let resource = server_resource.unwrap_or_else(|| args
                        .get("path")
                        .or_else(|| args.get("command"))
                        .or_else(|| args.get("url"))
                        .or_else(|| args.get("target_path"))
                        // Computer use: the permission names what it will do ("click", "type", ...).
                        .or_else(|| args.get("action"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("*")
                        .to_string());
                    let action = action_for_tool(&tc.function.name).to_string();
                    let allowed = authorize(&state, &emit, &session_id, &agent.permissions, &action, &resource).await;
                    let mut tool_span = state.tracer.start(&format!("tool.{}", tc.function.name), &session_id, Some(&turn_ctx));
                    tool_span.set("gen_ai.tool.name", tc.function.name.clone());
                    let ctx = ToolCtx {
                        state: state.clone(),
                        session_id: session_id.clone(),
                        workspace: workspace.clone(),
                        is_subagent,
                        read_only,
                        cancel: cancel.clone(),
                        emit: emit.clone(),
                        io: Some(io.clone()),
                    };
                    let outcome: ToolOutcome = match allowed {
                        Err(reason) => ToolOutcome::err(format!("Permission refused: {reason}")),
                        Ok(()) if tc.function.name == "use_folder" => {
                            let create = args.get("create").and_then(|v| v.as_bool()).unwrap_or(true);
                            let raw = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
                            if depth > 0 {
                                ToolOutcome::err("Only the main agent can move the chat to another folder.")
                            } else {
                                match super::tools::chat_folder_target(&state.home, raw, create) {
                                    Err(e) => ToolOutcome::err(e),
                                    Ok(dir) if dir == workspace => ToolOutcome::ok(format!("This chat already works in {}.", dir.display())),
                                    Ok(dir) => match state.store.move_session(&session_id, dir.to_string_lossy().into_owned()) {
                                        None => ToolOutcome::err("The chat could not be moved."),
                                        Some(_) => {
                                            // Checkpoints follow the folder: the old one's turn ends here, a new one starts there.
                                            state.txn.end_turn(&txn_key);
                                            turn_id = state.txn.begin_turn(&txn_key, &dir);
                                            state.code_index.update_workspace(&dir);
                                            emit("session.moved", &session_id, json!({ "directory": dir.to_string_lossy() }));
                                            emit("project.updated", "", json!({}));
                                            let msg = format!("This chat now works in {}. Paths are relative to it from now on.", dir.display());
                                            workspace = dir;
                                            ToolOutcome::ok(msg)
                                        }
                                    },
                                }
                            }
                        }
                        Ok(()) if tc.function.name == "spawn_subagent" => {
                            if depth > 0 {
                                ToolOutcome::err("Subagents cannot start their own subagents.")
                            } else {
                                run_subagent(&state, &io, &ctx, &session, &agent.permissions, &args, &tool_span.context()).await
                            }
                        }
                        Ok(()) => execute_tool(&ctx, &tc.function.name, &args).await,
                    };
                    tool_span.set("tool.output.bytes", outcome.text.len());
                    tool_span.end(if outcome.ok { Ok(()) } else { Err(outcome.text.chars().take(200).collect()) });
                    let mut tm = NativeMessage::new(&session_id, "tool", outcome.text.clone());
                    tm.tool_name = Some(tc.function.name.clone());
                    tm.tool_call_id = Some(tc.id.clone());
                    tm.status = Some(if outcome.ok { "completed".into() } else { "error".into() });
                    let tm = state.store.push_message(tm);
                    emit("message.updated", &session_id, json!(tm));
                    step_images.extend(outcome.images.iter().cloned());
                    if outcome.abort.is_some() && cancel.load(Ordering::SeqCst) {
                        skip_rest(&state, &emit, &session_id, &tool_calls[j + 1..], "Interrupted before this ran.");
                        return Ok(TurnEnd::Interrupted);
                    }
                    if let Some(abort) = outcome.abort {
                        skip_rest(&state, &emit, &session_id, &tool_calls[j + 1..], "Skipped: the turn was rolled back.");
                        match decision_gate(&ctx, &txn_key, &abort).await {
                            GateChoice::Stop => return Ok(TurnEnd::Aborted),
                            GateChoice::Continue(note) => {
                                let m = state.store.append_message(&session_id, "user", note, None, None);
                                emit("message.updated", &session_id, json!(m));
                                break;
                            }
                        }
                    }
                    j += 1;
                }
                // Pictures a tool produced (screenshots) go to the model after the step's tool results.
                if !step_images.is_empty() {
                    let mut im = NativeMessage::new(
                        &session_id,
                        "user",
                        format!("Screenshots from the last step ({}):", step_images.len()),
                    );
                    im.delivery = Some("tool-images".into());
                    im.files = Some(
                        step_images
                            .iter()
                            .enumerate()
                            .map(|(i, uri)| json!({ "uri": uri, "name": format!("shot-{}.jpg", i + 1) }))
                            .collect(),
                    );
                    let im = state.store.push_message(im);
                    emit("message.updated", &session_id, json!(im));
                }
            }
            let note = state.store.append_message(
                &session_id,
                "assistant",
                format!("I stopped after {max_steps} steps (the step limit). Say \"continue\" to keep going."),
                None,
                None,
            );
            emit("message.updated", &session_id, json!(note));
            Ok(TurnEnd::Completed)
        }
        .await;

        let end = match result {
            Ok(e) => e,
            Err(err) => {
                let m = state.store.append_message(
                    &session_id,
                    "assistant",
                    format!("Error: {err}"),
                    None,
                    None,
                );
                emit("message.updated", &session_id, json!(m));
                TurnEnd::Failed(err)
            }
        };
        if end == TurnEnd::Interrupted {
            let m =
                state
                    .store
                    .append_message(&session_id, "assistant", "Stopped.".into(), None, None);
            emit("message.updated", &session_id, json!(m));
        }
        turn_span.end(match &end {
            TurnEnd::Completed => Ok(()),
            TurnEnd::Interrupted => Err("interrupted".into()),
            TurnEnd::Aborted => Err("aborted by verification gate".into()),
            TurnEnd::Failed(e) => Err(e.clone()),
        });
        if depth == 0 {
            let files = state.txn.end_turn(&txn_key);
            emit(
                "session.turn.ended",
                &session_id,
                json!({ "turnId": turn_id, "files": files, "outcome": format!("{end:?}") }),
            );
            let kind = match end {
                TurnEnd::Completed => "session.execution.succeeded",
                TurnEnd::Interrupted => "session.execution.interrupted",
                _ => "session.execution.failed",
            };
            emit(kind, &session_id, json!({}));
        } else {
            let mut runs = state.runs.lock().unwrap();
            if let Some(r) = runs.get_mut(&session_id) {
                r.running = false;
            }
        }
        end
    })
}

fn skip_rest(
    state: &NativeEngineState,
    emit: &EventEmitter,
    session_id: &str,
    calls: &[ChatToolCall],
    reason: &str,
) {
    for tc in calls {
        let mut m = NativeMessage::new(session_id, "tool", reason.into());
        m.tool_name = Some(tc.function.name.clone());
        m.tool_call_id = Some(tc.id.clone());
        m.status = Some("skipped".into());
        let m = state.store.push_message(m);
        emit("message.updated", session_id, json!(m));
    }
}

enum GateChoice {
    Stop,
    Continue(String),
}

/// The person decides what happens after two verification failures in a row (the turn is already rolled back).
async fn decision_gate(ctx: &ToolCtx, txn_key: &str, abort: &AbortInfo) -> GateChoice {
    let options = vec![
        QuestionOption {
            value: "stop".into(),
            label: "Keep it rolled back and stop (Recommended)".into(),
            description: Some("Your files are back to how they were before this turn.".into()),
        },
        QuestionOption {
            value: "retry".into(),
            label: "Try a different approach".into(),
            description: Some("The agent continues without repeating the rejected change.".into()),
        },
        QuestionOption {
            value: "apply".into(),
            label: "Apply the rejected change anyway".into(),
            description: Some(format!(
                "Writes the last attempt to {} even though it failed the check.",
                abort.path
            )),
        },
        QuestionOption {
            value: "manual".into(),
            label: "I'll fix it myself".into(),
            description: Some(format!("Stops here. Details: {}", abort.crash_pad)),
        },
    ];
    let question = format!(
        "A change to {} failed the verification check twice, so this turn was rolled back ({} files restored). What next?\n\n{}",
        abort.path,
        abort.reverted.len(),
        abort.diagnostics.chars().take(600).collect::<String>()
    );
    let answer = ask_and_wait(
        ctx,
        &question,
        &options,
        false,
        false,
        json!({ "source": "verification-gate", "path": abort.path }),
    )
    .await;
    match chosen_values(&answer).first().map(String::as_str) {
        Some("retry") => GateChoice::Continue(format!(
            "The person chose: try a different approach. The rejected change to {} was rolled back; do not repeat it. Diagnostics:\n{}",
            abort.path, abort.diagnostics
        )),
        Some("apply") => match ctx.state.txn.force_apply_last(txn_key, &abort.path) {
            Ok(()) => GateChoice::Continue(format!(
                "The person applied the rejected change to {} on purpose. Other files from this turn stay rolled back; redo them if still needed.",
                abort.path
            )),
            Err(e) => GateChoice::Continue(format!(
                "Applying the rejected change failed: {e}. Continue another way."
            )),
        },
        _ => {
            if matches!(answer, QuestionAnswer::Cancelled(_)) {
                return GateChoice::Stop;
            }
            GateChoice::Stop
        }
    }
}

/// Check a tool action against the agent's rules, then the session's own (last match wins); ask the
/// person when the result is "ask". "Always" stores a session rule.
async fn authorize(
    state: &Arc<NativeEngineState>,
    emit: &EventEmitter,
    session_id: &str,
    agent_rules: &[PermissionRule],
    action: &str,
    resource: &str,
) -> Result<(), String> {
    let mut rules: Vec<PermissionRule> = agent_rules.to_vec();
    rules.extend(
        state
            .store
            .get_session(session_id)
            .map(|s| s.permissions)
            .unwrap_or_default(),
    );
    match evaluate_permission(&rules, action, resource).as_str() {
        "allow" => Ok(()),
        "deny" => Err("This action is not allowed for this agent.".to_string()),
        _ => {
            let (req, rx) = state.permissions.request(
                session_id,
                action,
                resource,
                &format!("Allow {action} on {resource}?"),
            );
            emit("permission.asked", session_id, json!(req));
            let r = match rx.await {
                Ok(PermissionDecision { decision, .. }) if decision == "always" => {
                    state.store.add_permission_rule(
                        session_id,
                        PermissionRule {
                            action: action.into(),
                            resource: resource.into(),
                            effect: "allow".into(),
                        },
                    );
                    Ok(())
                }
                Ok(PermissionDecision { decision, .. }) if decision == "once" => Ok(()),
                Ok(PermissionDecision { message, .. }) => Err(message
                    .filter(|m| !m.trim().is_empty())
                    .unwrap_or_else(|| "The person said no.".into())),
                Err(_) => Err("Permission request cancelled.".into()),
            };
            emit(
                "permission.replied",
                session_id,
                json!({ "requestID": req.id }),
            );
            r
        }
    }
}

async fn run_subagent(
    state: &Arc<NativeEngineState>,
    io: &EngineIo,
    ctx: &ToolCtx,
    session: &super::store::NativeSession,
    agent_rules: &[PermissionRule],
    args: &Value,
    span: &SpanContext,
) -> ToolOutcome {
    let s = |k: &str| {
        args.get(k)
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|v| !v.is_empty())
    };
    // A configured helper (designer, reviewer, ...): its own instructions and model.
    let helper = match s("agent") {
        Some(id) => {
            let ws = PathBuf::from(&session.directory);
            let cfg = read_config(&io.cfg_path);
            let all = prompt::list_agents(&ws, &state.home, cfg.as_ref());
            let helpers: Vec<&AgentDef> = all.iter().filter(|a| a.mode != "primary").collect();
            match helpers.iter().find(|a| a.id == id) {
                Some(a) => Some((*a).clone()),
                None => {
                    let names: Vec<&str> = helpers.iter().map(|a| a.id.as_str()).collect();
                    return ToolOutcome::err(format!(
                        "There is no helper named {id}. Helpers: {}.",
                        if names.is_empty() {
                            "none".into()
                        } else {
                            names.join(", ")
                        }
                    ));
                }
            }
        }
        None => None,
    };
    let role = s("role")
        .map(String::from)
        .or_else(|| helper.as_ref().map(|h| h.id.clone()))
        .unwrap_or_else(|| "helper".into());
    let instructions = s("instructions")
        .unwrap_or("Complete the assigned task.")
        .to_string();
    let emit = &io.emit;
    if s("mode") == Some("mutation") {
        return run_mutation(
            state,
            io,
            ctx,
            session,
            agent_rules,
            &role,
            &instructions,
            s("target_path"),
            s("target_symbol"),
            span,
        )
        .await;
    }
    let files: Vec<String> = args
        .get("files")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    let context_mode = s("context_mode")
        .filter(|m| *m == "summary" || *m == "isolated")
        .unwrap_or("isolated")
        .to_string();
    // A configured helper that edits (designer) may edit unless told otherwise; a read-only one never does.
    let read_only = helper.as_ref().is_some_and(|h| h.read_only)
        || args
            .get("read_only")
            .and_then(|v| v.as_bool())
            .unwrap_or(helper.is_none());
    let max_turns = args
        .get("max_turns")
        .and_then(|v| v.as_u64())
        .unwrap_or(8)
        .clamp(1, 40) as usize;
    let child_perms = if read_only {
        vec![
            PermissionRule {
                action: "edit".into(),
                resource: "*".into(),
                effect: "deny".into(),
            },
            PermissionRule {
                action: "shell".into(),
                resource: "*".into(),
                effect: "deny".into(),
            },
        ]
    } else {
        session.permissions.clone()
    };
    let parent_summary =
        (context_mode == "summary").then(|| pack_parent_context(&state.store, &session.id));
    let (mut sys_prompt, brief) = build_subagent_prompts(
        &session.directory,
        &role,
        &instructions,
        s("context_summary"),
        &files,
        parent_summary.as_deref(),
    );
    if let Some(h) = &helper
        && !h.prompt.trim().is_empty()
    {
        sys_prompt.push_str(&format!(
            "\n\n# Helper instructions ({})\n{}\n",
            h.id,
            h.prompt.trim()
        ));
    }
    let child_model = helper
        .as_ref()
        .and_then(|h| h.model.as_deref())
        .and_then(parse_model_string)
        .or_else(|| session.model.clone());
    let child = state.store.create_subagent_session(
        &session.id,
        session.directory.clone(),
        role.clone(),
        sys_prompt,
        context_mode.clone(),
        child_model,
        child_perms,
    );
    emit(
        "subagent.started",
        &session.id,
        json!({ "subagentId": child.id, "role": role, "contextMode": context_mode, "readOnly": read_only }),
    );
    let end = run_turn(
        state.clone(),
        io.clone(),
        child.id.clone(),
        brief,
        Delivery::Prompt,
        None,
        max_turns,
        1,
        Some(span.clone()),
    )
    .await;
    let report = state
        .store
        .list_messages(&child.id)
        .into_iter()
        .rev()
        .find(|m| m.role == "assistant" && !m.text.trim().is_empty())
        .map(|m| truncate_chars(m.text.trim(), 4096))
        .unwrap_or_else(|| "The subagent finished without a report.".into());
    emit(
        "subagent.completed",
        &session.id,
        json!({ "subagentId": child.id, "role": role }),
    );
    let _ = ctx;
    match end {
        TurnEnd::Completed => ToolOutcome::ok(report),
        other => ToolOutcome::err(format!(
            "The subagent did not finish ({other:?}). Last report: {report}"
        )),
    }
}

/// Zero-context mutation: the worker sees only the payload; the engine verifies and applies its answer.
#[allow(clippy::too_many_arguments)]
async fn run_mutation(
    state: &Arc<NativeEngineState>,
    io: &EngineIo,
    ctx: &ToolCtx,
    session: &super::store::NativeSession,
    agent_rules: &[PermissionRule],
    role: &str,
    instruction: &str,
    target_path: Option<&str>,
    target_symbol: Option<&str>,
    span: &SpanContext,
) -> ToolOutcome {
    if ctx.read_only {
        return ToolOutcome::err("This agent is read-only.");
    }
    let (Some(path), Some(symbol)) = (target_path, target_symbol) else {
        return ToolOutcome::err("mutation mode needs target_path and target_symbol.");
    };
    let abs = match safe_workspace_path(&ctx.workspace, path) {
        Ok(p) => p,
        Err(e) => return ToolOutcome::err(e),
    };
    let text = match std::fs::read_to_string(&abs) {
        Ok(t) => t,
        Err(e) => return ToolOutcome::err(format!("Could not read {path}: {e}")),
    };
    let ext = abs
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_string();
    let Some((start, end, slice)) = symbol_slice(&text, symbol, &ext) else {
        return ToolOutcome::err(format!("Could not find `{symbol}` in {path}."));
    };
    let payload = mutation_payload(path, symbol, start, end, &slice, &text, &ext, instruction);
    let model_ref = match session
        .model
        .clone()
        .or_else(|| resolve_default_model(&io.cfg_path))
    {
        Some(m) => m,
        None => return ToolOutcome::err("No model selected."),
    };
    let endpoint =
        match resolve_provider_config(&io.cfg_path, &model_ref.provider_id, &model_ref.id) {
            Ok(e) => e,
            Err(e) => return ToolOutcome::err(e),
        };
    let child = state.store.create_subagent_session(
        &session.id,
        session.directory.clone(),
        format!("{role} (mutation)"),
        MUTATION_SYSTEM.into(),
        "zero-context".into(),
        session.model.clone(),
        vec![],
    );
    (io.emit)(
        "subagent.started",
        &session.id,
        json!({ "subagentId": child.id, "role": role, "contextMode": "zero-context", "target": { "path": path, "symbol": symbol } }),
    );
    let mut child_span = state.tracer.start("agent.turn", &child.id, Some(span));
    child_span.set("agent.mode", "mutation");
    let mut convo = vec![
        json!({ "role": "system", "content": MUTATION_SYSTEM }),
        json!({ "role": "user", "content": payload.to_string() }),
    ];
    state
        .store
        .append_message(&child.id, "user", payload.to_string(), None, None);
    let mut last_err = String::new();
    for attempt in 1..=super::txn::MAX_SERIAL_FAILURES {
        let resp = match call_model(
            io,
            &endpoint,
            json!({ "model": endpoint.model_id, "messages": convo }),
            &ctx.cancel,
        )
        .await
        {
            Ok(r) => r,
            Err(e) => {
                child_span.end(Err(e.clone()));
                return ToolOutcome::err(e);
            }
        };
        let reply = resp
            .choices
            .into_iter()
            .next()
            .and_then(|c| c.message.content)
            .unwrap_or_default();
        state
            .store
            .append_message(&child.id, "assistant", reply.clone(), None, None);
        let Some(code) = extract_code_block(&reply) else {
            last_err = "The worker did not return a code block.".into();
            convo.push(json!({ "role": "assistant", "content": reply }));
            convo.push(json!({ "role": "user", "content": "Return only the replacement in one fenced code block." }));
            continue;
        };
        // Re-read: the file may have changed while the worker thought; the slice must still be there.
        let current = std::fs::read_to_string(&abs).unwrap_or_default();
        let Some(pos) = current.find(&slice) else {
            child_span.end(Err("target changed".into()));
            return ToolOutcome::err(format!(
                "{path} changed while the mutation was prepared; `{symbol}` is no longer the same. Read it again and retry."
            ));
        };
        let new_text = format!(
            "{}{}{}",
            &current[..pos],
            code,
            &current[pos + slice.len()..]
        );
        // The worker's answer is a write to the person's files: it goes through the same permission
        // rules as the `write` tool (spawning the subagent itself is allowed by default).
        if let Err(reason) =
            authorize(state, &io.emit, &session.id, agent_rules, "edit", path).await
        {
            child_span.end(Err("permission refused".into()));
            return ToolOutcome::err(format!("Permission refused: {reason}"));
        }
        if ctx.state.locks.check_fresh(&ctx.session_id, &abs).is_err() {
            ctx.state
                .locks
                .note_seen(&ctx.session_id, &abs, current.as_bytes());
        }
        let out =
            super::tools::execute_tool(ctx, "write", &json!({ "path": path, "content": new_text }))
                .await;
        if out.ok {
            child_span.end(Ok(()));
            (io.emit)(
                "subagent.completed",
                &session.id,
                json!({ "subagentId": child.id, "role": role }),
            );
            return ToolOutcome::ok(format!(
                "Applied a zero-context mutation to `{symbol}` in {path} (lines {start}-{end}).\n{}",
                out.text
            ));
        }
        if out.abort.is_some() {
            child_span.end(Err("aborted".into()));
            return out;
        }
        last_err = out.text.clone();
        convo.push(json!({ "role": "assistant", "content": reply }));
        convo.push(json!({ "role": "user", "content": format!("The verification gate rejected that (attempt {attempt}). Fix it and return the full replacement again:\n{}", out.text) }));
    }
    child_span.end(Err(last_err.clone()));
    ToolOutcome::err(last_err)
}

// ---------------------------------------------------------------- compaction

async fn compact_now(
    state: &Arc<NativeEngineState>,
    io: &EngineIo,
    session_id: &str,
    endpoint: &ProviderEndpoint,
    limit: u64,
    focus: Option<&str>,
) -> Result<(u64, u64), String> {
    let history = state.store.list_messages(session_id);
    let (prev, active) = compaction::active_view(&history);
    let keep = compaction::MIN_KEEP_TOKENS.max(limit / 5);
    let cut = compaction::choose_cut(&active, keep).ok_or("Nothing to compact yet.")?;
    let before = compaction::estimate_tokens(&build_openai_messages("", prev.as_deref(), &active));
    let req =
        compaction::summary_request(&endpoint.model_id, prev.as_deref(), &active[..cut], focus);
    let resp = call_model(io, endpoint, req, &AtomicBool::new(false)).await?;
    let summary = resp
        .choices
        .into_iter()
        .next()
        .and_then(|c| c.message.content)
        .filter(|s| !s.trim().is_empty())
        .ok_or("The model returned an empty summary.")?;
    let after = adopt_summary(
        state,
        io,
        session_id,
        summary,
        active[cut].id.clone(),
        before,
    );
    Ok((before, after))
}

fn adopt_summary(
    state: &NativeEngineState,
    io: &EngineIo,
    session_id: &str,
    summary: String,
    keep_from: String,
    before: u64,
) -> u64 {
    let mut m = NativeMessage::new(session_id, "summary", summary);
    m.keep_from = Some(keep_from);
    let m = state.store.push_message(m);
    let history = state.store.list_messages(session_id);
    let (s, active) = compaction::active_view(&history);
    let after = compaction::estimate_tokens(&build_openai_messages("", s.as_deref(), &active));
    state.store.note_compaction(session_id, after);
    (io.emit)("message.updated", session_id, json!(m));
    (io.emit)(
        "session.compaction.ended",
        session_id,
        json!({ "tokensBefore": before, "tokensAfter": after }),
    );
    after
}

fn start_precompute(
    state: &Arc<NativeEngineState>,
    io: &EngineIo,
    session_id: &str,
    endpoint: &ProviderEndpoint,
    limit: u64,
) {
    {
        let mut busy = state.precomputing.lock().unwrap();
        if busy.contains(session_id) || state.precomputed.lock().unwrap().contains_key(session_id) {
            return;
        }
        busy.insert(session_id.into());
    }
    let (st, io, sid, ep) = (
        state.clone(),
        io.clone(),
        session_id.to_string(),
        endpoint.clone(),
    );
    tokio::spawn(async move {
        let history = st.store.list_messages(&sid);
        let (prev, active) = compaction::active_view(&history);
        let prev_id = history
            .iter()
            .rev()
            .find(|m| m.role == "summary")
            .map(|m| m.id.clone());
        let keep = compaction::MIN_KEEP_TOKENS.max(limit / 5);
        if let Some(cut) = compaction::choose_cut(&active, keep) {
            (io.emit)(
                "session.compaction.prepared",
                &sid,
                json!({ "status": "started" }),
            );
            let req =
                compaction::summary_request(&ep.model_id, prev.as_deref(), &active[..cut], None);
            if let Ok(resp) = call_model(&io, &ep, req, &AtomicBool::new(false)).await
                && let Some(summary) = resp
                    .choices
                    .into_iter()
                    .next()
                    .and_then(|c| c.message.content)
                    .filter(|s| !s.trim().is_empty())
            {
                st.precomputed.lock().unwrap().insert(
                    sid.clone(),
                    Precomputed {
                        keep_from: active[cut].id.clone(),
                        summary,
                        previous_summary: prev_id,
                    },
                );
                (io.emit)(
                    "session.compaction.prepared",
                    &sid,
                    json!({ "status": "ready" }),
                );
            }
        }
        st.precomputing.lock().unwrap().remove(&sid);
    });
}

#[allow(clippy::too_many_arguments)]
async fn maybe_compact(
    state: &Arc<NativeEngineState>,
    io: &EngineIo,
    session_id: &str,
    endpoint: &ProviderEndpoint,
    limit: u64,
    settings: &EngineSettings,
    system: &str,
    cancel: &AtomicBool,
) {
    if cancel.load(Ordering::SeqCst) {
        return;
    }
    let history = state.store.list_messages(session_id);
    let (summary, active) = compaction::active_view(&history);
    let est =
        compaction::estimate_tokens(&build_openai_messages(system, summary.as_deref(), &active));
    let measured = state
        .store
        .get_session(session_id)
        .map(|s| s.usage.last_prompt_tokens)
        .unwrap_or(0);
    let size = est.max(measured.min(est.saturating_mul(2)));
    if size * 100 < limit * settings.compact_at_percent as u64 {
        return;
    }
    // A background summary is being written: wait for it rather than writing a second one.
    for _ in 0..1200 {
        if !state.precomputing.lock().unwrap().contains(session_id) || cancel.load(Ordering::SeqCst)
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let ready = state.precomputed.lock().unwrap().remove(session_id);
    if let Some(p) = ready {
        let current_prev = history
            .iter()
            .rev()
            .find(|m| m.role == "summary")
            .map(|m| m.id.clone());
        if current_prev == p.previous_summary && active.iter().any(|m| m.id == p.keep_from) {
            (io.emit)(
                "session.compaction.started",
                session_id,
                json!({ "background": true }),
            );
            adopt_summary(state, io, session_id, p.summary, p.keep_from, size);
            return;
        }
    }
    (io.emit)(
        "session.compaction.started",
        session_id,
        json!({ "background": false }),
    );
    if let Err(e) = compact_now(state, io, session_id, endpoint, limit, None).await {
        (io.emit)(
            "session.compaction.failed",
            session_id,
            json!({ "error": e }),
        );
    }
}

/// Manual compaction (`/compact` or the Compact button), optionally focused.
pub async fn compact_session(
    state: Arc<NativeEngineState>,
    io: EngineIo,
    session_id: String,
    focus: Option<String>,
) -> Result<(u64, u64), String> {
    if state.is_running(&session_id) {
        return Err("Wait for the agent to finish, or stop it, before compacting.".into());
    }
    let session = state
        .store
        .get_session(&session_id)
        .ok_or("Session not found.")?;
    let model_ref = session
        .model
        .clone()
        .or_else(|| resolve_default_model(&io.cfg_path))
        .ok_or("No model selected.")?;
    let endpoint = resolve_provider_config(&io.cfg_path, &model_ref.provider_id, &model_ref.id)?;
    let limit = context_limit(&io.cfg_path, &model_ref, state.settings().default_context);
    (io.emit)(
        "session.compaction.started",
        &session_id,
        json!({ "background": false, "manual": true }),
    );
    match compact_now(&state, &io, &session_id, &endpoint, limit, focus.as_deref()).await {
        Ok(r) => Ok(r),
        Err(e) => {
            (io.emit)(
                "session.compaction.failed",
                &session_id,
                json!({ "error": e }),
            );
            Err(e)
        }
    }
}

/// Where the tokens go, by kind (estimates: characters / 4).
fn context_buckets(
    state: &NativeEngineState,
    cfg_path: &Path,
    session: &super::store::NativeSession,
    summary: Option<&str>,
    active: &[NativeMessage],
) -> Vec<Value> {
    const PROMPT_BUCKETS_TTL: Duration = Duration::from_secs(10);
    let cache_key = (session.directory.clone(), session.agent.clone());
    let cached = {
        let guard = state
            .prompt_buckets
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        guard
            .get(&cache_key)
            .filter(|(at, _)| at.elapsed() < PROMPT_BUCKETS_TTL)
            .map(|(_, parts)| parts.clone())
    };
    let prompt_parts = cached.unwrap_or_else(|| {
        let ws = PathBuf::from(&session.directory);
        let cfg = read_config(cfg_path);
        let agents = prompt::list_agents(&ws, &state.home, cfg.as_ref());
        let mut parts: Vec<(&'static str, u64)> = Vec::new();
        if let Some(agent) = agents
            .iter()
            .find(|a| a.id == session.agent)
            .or_else(|| agents.first())
        {
            let sp = prompt::build_system_prompt(&ws, &state.home, agent, cfg.as_ref(), "");
            let mut rest = sp.text.len() as u64;
            for src in &sp.sources {
                let id = match src.kind.as_str() {
                    "instructions" if !src.path.starts_with(&session.directory) => "agents_global",
                    "instructions" | "memory" => "agents_local",
                    "skills" => "skills",
                    _ => "baseline",
                };
                parts.push((id, src.bytes as u64));
                rest = rest.saturating_sub(src.bytes as u64);
            }
            parts.push(("baseline", rest + 6_000)); // the prompt's own text plus tool definitions
        }
        let mut guard = state
            .prompt_buckets
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if guard.len() >= 32 {
            guard.clear();
        }
        guard.insert(cache_key, (std::time::Instant::now(), parts.clone()));
        parts
    });

    let mut buckets: std::collections::BTreeMap<&str, (u64, u64)> =
        std::collections::BTreeMap::new();
    let mut add = |id: &'static str, bytes: u64| {
        let e = buckets.entry(id).or_default();
        e.0 += bytes / 4;
        e.1 += 1;
    };
    for (id, bytes) in prompt_parts {
        add(id, bytes);
    }
    if let Some(sm) = summary {
        add("compaction", sm.len() as u64);
    }
    for m in active {
        let id = match (m.role.as_str(), m.tool_name.as_deref()) {
            ("tool", Some("read" | "search" | "glob" | "list")) => "files",
            ("tool", Some("shell")) => "shell",
            ("tool", Some("spawn_subagent")) => "agents",
            ("tool", Some(n)) if n.starts_with("mcp__") => "mcp",
            ("tool", _) => "notices",
            _ => "chat",
        };
        let calls = m
            .tool_calls
            .as_ref()
            .and_then(|c| serde_json::to_string(c).ok())
            .map(|s| s.len())
            .unwrap_or(0);
        add(id, (m.text.len() + calls) as u64);
        if let Some(r) = &m.reasoning {
            add("reasoning", r.len() as u64);
        }
    }
    buckets
        .into_iter()
        .map(|(id, (tokens, count))| json!({ "id": id, "tokens": tokens, "count": count }))
        .collect()
}

/// The model `read_image` asks: the helper model if it sees pictures, else the session's (or default) model if it
/// does, else the first configured model that does.
pub fn pick_vision_model(
    models: &[NativeModelInfo],
    helper: Option<ModelRef>,
    current: Option<ModelRef>,
) -> Option<NativeModelInfo> {
    let sees = |r: &ModelRef| {
        models
            .iter()
            .find(|m| m.provider_id == r.provider_id && m.id == r.id && m.images)
            .cloned()
    };
    helper
        .as_ref()
        .and_then(sees)
        .or_else(|| current.as_ref().and_then(sees))
        .or_else(|| models.iter().find(|m| m.images).cloned())
}

/// Ask a model that sees pictures about one image; returns its name and answer.
pub async fn ask_vision_model(
    io: &EngineIo,
    home: &Path,
    current: Option<ModelRef>,
    image_url: &str,
    question: &str,
) -> Result<(String, String), String> {
    let settings = EngineSettings::load(home);
    let current = current.or_else(|| resolve_default_model(&io.cfg_path));
    let models = read_config_catalog(&io.cfg_path).1;
    let model = pick_vision_model(&models, parse_model_string(&settings.helper_model), current).ok_or(
        "No model that can see pictures is set up. Add one in Settings → Models (one marked \"reads images\").",
    )?;
    let endpoint = resolve_provider_config(&io.cfg_path, &model.provider_id, &model.id)?;
    let body = json!({
        "model": endpoint.model_id,
        "messages": [
            { "role": "system", "content": "Describe what the picture shows that answers the question: exact text you can read, windows, buttons, errors, layout. Say plainly when something cannot be made out." },
            { "role": "user", "content": [
                { "type": "text", "text": question },
                { "type": "image_url", "image_url": { "url": image_url } }
            ] }
        ],
        "max_tokens": 1200,
        "temperature": 0.1,
    });
    let resp = call_model(io, &endpoint, body, &AtomicBool::new(false)).await?;
    let answer = resp
        .choices
        .into_iter()
        .next()
        .and_then(|c| c.message.content)
        .unwrap_or_default()
        .trim()
        .to_string();
    if answer.is_empty() {
        return Err(format!("{} gave no answer about the picture.", model.name));
    }
    Ok((model.name, answer))
}

/// One quick model call outside any session (suggestions, completions). Uses the helper model when set.
pub async fn quick_call(
    io: &EngineIo,
    home: &Path,
    system: &str,
    user: &str,
    max_tokens: u32,
) -> Result<String, String> {
    let settings = EngineSettings::load(home);
    let model = parse_model_string(&settings.helper_model)
        .or_else(|| resolve_default_model(&io.cfg_path))
        .ok_or("No model is set up yet.")?;
    let endpoint = resolve_provider_config(&io.cfg_path, &model.provider_id, &model.id)?;
    let body = json!({
        "model": endpoint.model_id,
        "messages": [{ "role": "system", "content": system }, { "role": "user", "content": user }],
        "max_tokens": max_tokens,
        "temperature": 0.2,
    });
    let resp = call_model(io, &endpoint, body, &AtomicBool::new(false)).await?;
    Ok(resp
        .choices
        .into_iter()
        .next()
        .and_then(|c| c.message.content)
        .unwrap_or_default()
        .trim()
        .to_string())
}

/// Context use for the meter: measured prompt size, window and the trigger point.
pub fn context_usage(
    state: &NativeEngineState,
    cfg_path: &Path,
    session_id: &str,
) -> Option<Value> {
    // Each part's time goes to the app log when the whole is slow, so a slow meter says where the time went.
    let t0 = std::time::Instant::now();
    let mut parts: Vec<(&str, u128)> = Vec::new();
    let mut lap = |name: &'static str, since: &mut std::time::Instant| {
        parts.push((name, since.elapsed().as_millis()));
        *since = std::time::Instant::now();
    };
    let mut t = t0;
    let session = state.store.get_session(session_id)?;
    let settings = state.settings();
    let model = session
        .model
        .clone()
        .or_else(|| resolve_default_model(cfg_path));
    let limit = model
        .as_ref()
        .map(|m| context_limit(cfg_path, m, settings.default_context))
        .unwrap_or(settings.default_context);
    lap("config", &mut t);
    let history = state.store.list_messages(session_id);
    lap("history", &mut t);
    let (summary, active) = compaction::active_view(&history);
    let estimate =
        compaction::estimate_tokens(&build_openai_messages("", summary.as_deref(), &active));
    lap("estimate", &mut t);
    let measured = if session.usage.last_prompt_tokens > 0 {
        session.usage.last_prompt_tokens
    } else {
        estimate
    };
    let buckets = context_buckets(state, cfg_path, &session, summary.as_deref(), &active);
    lap("buckets", &mut t);
    if t0.elapsed().as_millis() >= 300 {
        let detail: Vec<String> = parts.iter().map(|(n, ms)| format!("{n} {ms}")).collect();
        crate::crash_log::append_app_log(&format!(
            "[engine] [perf] context_usage parts (ms): {}",
            detail.join(", ")
        ));
    }
    Some(json!({
        "sessionID": session_id,
        "compacted": summary.is_some(),
        "compactionCount": session.usage.compactions,
        "estimatedTotal": estimate,
        "window": {
            "measured": measured,
            "limit": limit,
            "compactionTrigger": limit * settings.compact_at_percent as u64 / 100,
            "reserve": limit - limit * settings.compact_at_percent as u64 / 100,
            "lastOutput": 0,
            "lastReasoning": 0,
            "model": model,
        },
        "buckets": buckets,
        "usage": session.usage,
        "precomputeReady": state.precomputed.lock().unwrap().contains_key(session_id),
    }))
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod vision_tests {
    use super::*;

    fn m(p: &str, id: &str, images: bool) -> NativeModelInfo {
        NativeModelInfo {
            id: id.into(),
            provider_id: p.into(),
            name: id.into(),
            context: None,
            output: None,
            images,
        }
    }
    fn r(p: &str, id: &str) -> ModelRef {
        parse_model_string(&format!("{p}/{id}")).unwrap()
    }

    #[test]
    fn picks_the_helper_then_the_current_model_then_any_that_sees_pictures() {
        let models = vec![
            m("a", "text", false),
            m("a", "eyes", true),
            m("b", "helper", true),
        ];
        let pick = |h: Option<ModelRef>, c: Option<ModelRef>| {
            pick_vision_model(&models, h, c).map(|x| x.id)
        };
        assert_eq!(
            pick(Some(r("b", "helper")), Some(r("a", "eyes"))).as_deref(),
            Some("helper")
        );
        assert_eq!(
            pick(Some(r("a", "text")), Some(r("a", "eyes"))).as_deref(),
            Some("eyes")
        );
        assert_eq!(pick(None, Some(r("a", "text"))).as_deref(), Some("eyes"));
        assert!(pick_vision_model(&[m("a", "text", false)], None, None).is_none());
    }
}
