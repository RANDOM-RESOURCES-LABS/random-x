//! Native Claude provider: the Messages API through Anthropic's Rust SDK (`anthropic` crate).
//!
//! The loop speaks one shape (OpenAI-style chat bodies in, `ChatCompletionResponse` out). This module turns such a body
//! into a Messages API request and the reply back, so the loop, compaction and tests stay provider-neutral:
//!
//! - **Request:** system messages → top-level `system` (one cache breakpoint), plus top-level automatic caching so
//!   the growing conversation is read from the cache each step; tool calls → `tool_use`, tool results →
//!   `tool_result` (parallel results in one user message); pictures as base64 or URL image blocks; the reply's
//!   own blocks (thinking with its signature, text, tool calls) are replayed word for word.
//! - **Thinking:** adaptive on every model that supports it, shown as a summary; effort from the model variant
//!   (`low` … `max`), else `high` for agent steps, `medium` for summaries and `low` for short helper calls.
//!   `block_binding.prefix_mismatch_behavior = "drop_block"` (beta `thinking-binding-controls-2026-08-01`) makes the
//!   API drop thinking that an earlier edit of the history (cleared tool results, compaction) invalidated, instead of
//!   refusing the request.
//! - **Refusals:** server-side fallbacks (`fallbacks: "default"`, beta `server-side-fallback-2026-07-01`) on the
//!   models that take them; a refusal that still ends the reply is shown in plain words.
//! - **Errors** come back as `Model returned <status> …` / `Model request failed …` so the loop's retry and
//!   friendly-message rules apply unchanged (the SDK's own retries are off; the loop retries and resets the stream).

use anthropic::types::beta::AnthropicBeta;
use anthropic::types::beta::messages::{
    BetaContentBlockDelta, BetaMessage, BetaMessageParam, BetaMessageStreamEvent,
    MessageCreateParams,
};
use anthropic::types::models::ModelListParams;
use anthropic::{CallError, Client, ClientBuilder, StreamError};
use serde_json::{Map, Value, json};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use super::loop_runner::{
    ChatAssistantMessage, ChatChoice, ChatCompletionResponse, ChatToolCall, ChatToolFunction,
    ChatUsage, ProviderEndpoint,
};
use super::stream::Delta;

/// The Claude API's address (the SDK adds `/v1/...` itself).
pub const API_BASE: &str = "https://api.anthropic.com";
/// Output room for a streamed step (thinking counts against it). Every current model takes at least this much.
pub const STREAM_MAX_TOKENS: u64 = 64_000;
/// Short helper calls ask for little; thinking still needs room before the answer.
const MIN_MAX_TOKENS_WITH_THINKING: u64 = 4_096;
/// Key in an OpenAI-style assistant message that carries the provider's own content blocks for replay.
pub const PROVIDER_CONTENT_KEY: &str = "_provider_content";

/// Which wire protocol a provider speaks.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ProviderKind {
    /// `POST {base}/chat/completions`.
    #[default]
    OpenAiCompatible,
    /// The Messages API through the Anthropic SDK.
    Anthropic,
}

/// A provider entry is native Claude when its id is `anthropic`, or its config names the Anthropic package/API.
pub fn kind_of(provider_id: &str, entry: &Value) -> ProviderKind {
    let named = |v: Option<&Value>| {
        v.and_then(|v| v.as_str())
            .is_some_and(|s| s == "anthropic" || s.ends_with("/anthropic"))
    };
    if provider_id == "anthropic"
        || named(entry.get("api"))
        || named(entry.get("package"))
        || named(entry.get("npm"))
        || named(entry.pointer("/settings/api"))
    {
        ProviderKind::Anthropic
    } else {
        ProviderKind::OpenAiCompatible
    }
}

/// The base URL the SDK wants: no trailing `/v1` (it adds the path itself) and no trailing slash.
pub fn sdk_base_url(base_url: &str) -> String {
    let b = base_url.trim().trim_end_matches('/');
    let b = b.strip_suffix("/v1").unwrap_or(b);
    if b.is_empty() {
        API_BASE.to_string()
    } else {
        b.to_string()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Thinking {
    /// `{type: adaptive}` with a summary shown and effort set.
    Adaptive,
    /// Models before adaptive thinking: no thinking parameter, no effort.
    Off,
}

/// Adaptive thinking for every current model; the older ones (Haiku 4.5, the 4.5/4.1/4.0 and 3.x lines) run without it.
fn thinking_for(model: &str) -> Thinking {
    let m = model.to_ascii_lowercase();
    let old = [
        "claude-3",
        "claude-haiku-4-5",
        "claude-sonnet-4-5",
        "claude-opus-4-5",
        "claude-opus-4-1",
        "claude-opus-4-0",
        "claude-sonnet-4-0",
        // Dated Claude 4 ids: claude-opus-4-20250514, claude-sonnet-4-20250514.
        "claude-opus-4-2",
        "claude-sonnet-4-2",
    ];
    if old.iter().any(|p| m.starts_with(p)) || m == "claude-opus-4" || m == "claude-sonnet-4" {
        Thinking::Off
    } else {
        Thinking::Adaptive
    }
}

/// Server-side refusal fallbacks exist for these models only (others reject the parameter).
fn takes_fallbacks(model: &str) -> bool {
    matches!(
        model,
        "claude-fable-5-2"
            | "claude-fable-5-1"
            | "claude-opus-5-5"
            | "claude-opus-5"
            | "claude-sonnet-5-5"
    )
}

fn effort_for(body: &Value) -> &'static str {
    let wanted = body
        .get("reasoning_effort")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    match wanted {
        "low" => "low",
        "medium" => "medium",
        "high" => "high",
        "xhigh" => "xhigh",
        "max" => "max",
        _ if body
            .get("tools")
            .and_then(|t| t.as_array())
            .is_some_and(|t| !t.is_empty()) =>
        {
            "high"
        }
        _ if body.get("max_tokens").is_some() => "low",
        _ => "medium",
    }
}

/// `data:image/png;base64,...` → an image block; an http(s) address → a URL image block.
fn image_block(url: &str) -> Option<Value> {
    if let Some(rest) = url.strip_prefix("data:") {
        let (meta, data) = rest.split_once(',')?;
        let media = meta.split(';').next().unwrap_or("");
        if !meta.ends_with(";base64") || !media.starts_with("image/") {
            return None;
        }
        return Some(
            json!({ "type": "image", "source": { "type": "base64", "media_type": media, "data": data } }),
        );
    }
    (url.starts_with("https://") || url.starts_with("http://"))
        .then(|| json!({ "type": "image", "source": { "type": "url", "url": url } }))
}

/// OpenAI-style user content (a string or parts) → Messages API content blocks.
fn user_blocks(content: &Value) -> Vec<Value> {
    match content {
        Value::String(s) if !s.is_empty() => vec![json!({ "type": "text", "text": s })],
        Value::Array(parts) => parts
            .iter()
            .filter_map(|p| match p.get("type").and_then(|t| t.as_str()) {
                Some("text") => p
                    .get("text")
                    .and_then(|t| t.as_str())
                    .filter(|t| !t.is_empty())
                    .map(|t| json!({ "type": "text", "text": t })),
                Some("image_url") => p
                    .pointer("/image_url/url")
                    .and_then(|u| u.as_str())
                    .and_then(image_block),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    }
}

fn text_of(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|p| p.get("text").and_then(|t| t.as_str()))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

/// An assistant message's blocks: the provider's own blocks when the reply came from this provider (replayed word
/// for word, thinking signatures included), else its text and tool calls.
fn assistant_blocks(m: &Value) -> Vec<Value> {
    if let Some(raw) = m.get(PROVIDER_CONTENT_KEY).and_then(|v| v.as_array())
        && !raw.is_empty()
    {
        return raw.clone();
    }
    let mut out = Vec::new();
    let text = text_of(m.get("content").unwrap_or(&Value::Null));
    if !text.trim().is_empty() {
        out.push(json!({ "type": "text", "text": text }));
    }
    for call in m
        .get("tool_calls")
        .and_then(|c| c.as_array())
        .into_iter()
        .flatten()
    {
        let id = call.get("id").and_then(|v| v.as_str()).unwrap_or("call");
        let name = call
            .pointer("/function/name")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let args = call
            .pointer("/function/arguments")
            .and_then(|v| v.as_str())
            .unwrap_or("{}");
        let input = serde_json::from_str::<Value>(args)
            .ok()
            .filter(Value::is_object)
            .unwrap_or_else(|| json!({}));
        out.push(json!({ "type": "tool_use", "id": id, "name": name, "input": input }));
    }
    out
}

/// Append blocks to the conversation, joining them to the previous message of the same role (the API wants roles
/// to alternate, and all results of parallel tool calls in one user message).
fn push_blocks(out: &mut Vec<Value>, role: &str, blocks: Vec<Value>) {
    if blocks.is_empty() {
        return;
    }
    if let Some(last) = out.last_mut()
        && last["role"] == role
        && let Some(arr) = last["content"].as_array_mut()
    {
        arr.extend(blocks);
        return;
    }
    out.push(json!({ "role": role, "content": blocks }));
}

/// The OpenAI-style chat body the loop builds → a Messages API request body (JSON, checked by the SDK's types).
pub fn to_messages_request(body: &Value, streaming: bool) -> Value {
    let model = body
        .get("model")
        .and_then(|v| v.as_str())
        .unwrap_or_default();
    let mut system: Vec<String> = Vec::new();
    let mut messages: Vec<Value> = Vec::new();
    for m in body
        .get("messages")
        .and_then(|v| v.as_array())
        .into_iter()
        .flatten()
    {
        match m.get("role").and_then(|r| r.as_str()).unwrap_or("") {
            "system" | "developer" => {
                let t = text_of(m.get("content").unwrap_or(&Value::Null));
                if !t.trim().is_empty() {
                    system.push(t);
                }
            }
            "user" => push_blocks(
                &mut messages,
                "user",
                user_blocks(m.get("content").unwrap_or(&Value::Null)),
            ),
            "assistant" => push_blocks(&mut messages, "assistant", assistant_blocks(m)),
            "tool" => {
                let id = m
                    .get("tool_call_id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("call");
                let mut text = text_of(m.get("content").unwrap_or(&Value::Null));
                if text.is_empty() {
                    text = "(no output)".into();
                }
                push_blocks(
                    &mut messages,
                    "user",
                    vec![json!({ "type": "tool_result", "tool_use_id": id, "content": text })],
                );
            }
            _ => {}
        }
    }
    // A conversation must start with the person.
    if messages.first().is_some_and(|m| m["role"] != "user") {
        messages.insert(
            0,
            json!({ "role": "user", "content": [{ "type": "text", "text": "(continuing)" }] }),
        );
    }
    if messages.is_empty() {
        messages.push(
            json!({ "role": "user", "content": [{ "type": "text", "text": "(no message)" }] }),
        );
    }
    let thinking = thinking_for(model);
    let asked = body.get("max_tokens").and_then(|v| v.as_u64());
    let max_tokens = match (asked, thinking) {
        (Some(n), Thinking::Adaptive) => n.max(MIN_MAX_TOKENS_WITH_THINKING),
        (Some(n), Thinking::Off) => n.max(1),
        (None, _) if streaming => STREAM_MAX_TOKENS,
        (None, _) => 16_000,
    };
    let mut req = Map::new();
    req.insert("model".into(), json!(model));
    req.insert("max_tokens".into(), json!(max_tokens));
    req.insert("messages".into(), json!(messages));
    if !system.is_empty() {
        // The system prompt and tools change least: one breakpoint after them.
        req.insert(
            "system".into(),
            json!([{ "type": "text", "text": system.join("\n\n"), "cache_control": { "type": "ephemeral" } }]),
        );
    }
    let tools: Vec<Value> = body
        .get("tools")
        .and_then(|t| t.as_array())
        .into_iter()
        .flatten()
        .filter_map(|t| {
            let f = t.get("function").unwrap_or(t);
            let name = f.get("name")?.as_str()?;
            let mut schema = f
                .get("parameters")
                .or_else(|| f.get("input_schema"))
                .cloned()
                .filter(Value::is_object)
                .unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
            if schema.get("type").is_none() {
                schema["type"] = json!("object");
            }
            let mut tool = json!({ "name": name, "input_schema": schema });
            if let Some(d) = f
                .get("description")
                .and_then(|d| d.as_str())
                .filter(|d| !d.is_empty())
            {
                tool["description"] = json!(d);
            }
            Some(tool)
        })
        .collect();
    if !tools.is_empty() {
        req.insert("tools".into(), json!(tools));
    }
    // Automatic caching: the breakpoint moves to the newest message, so each step reads the whole earlier
    // conversation from the cache.
    req.insert("cache_control".into(), json!({ "type": "ephemeral" }));
    if thinking == Thinking::Adaptive {
        req.insert(
            "thinking".into(),
            json!({ "type": "adaptive", "display": "summarized", "block_binding": { "prefix_mismatch_behavior": "drop_block" } }),
        );
        req.insert(
            "output_config".into(),
            json!({ "effort": effort_for(body) }),
        );
    }
    if takes_fallbacks(model) {
        req.insert("fallbacks".into(), json!("default"));
    }
    Value::Object(req)
}

/// The betas a request built by `to_messages_request` needs.
fn betas_for(req: &Value) -> Vec<AnthropicBeta> {
    let mut out = Vec::new();
    if req.pointer("/thinking/block_binding").is_some() {
        out.push(AnthropicBeta::ThinkingBindingControls2026_08_01);
    }
    if req.get("fallbacks").is_some() {
        out.push(AnthropicBeta::ServerSideFallback2026_07_01);
    }
    out
}

/// A finished Messages API reply (as JSON) → the loop's reply shape. `provider_content` keeps the reply's blocks as
/// request parameters, for replay on the next step.
pub fn from_message_json(msg: &Value, replay: Option<Value>) -> ChatCompletionResponse {
    let mut text = String::new();
    let mut reasoning = String::new();
    let mut calls = Vec::new();
    for b in msg
        .get("content")
        .and_then(|c| c.as_array())
        .into_iter()
        .flatten()
    {
        match b.get("type").and_then(|t| t.as_str()).unwrap_or("") {
            "text" => text.push_str(b.get("text").and_then(|t| t.as_str()).unwrap_or("")),
            "thinking" => {
                let t = b.get("thinking").and_then(|t| t.as_str()).unwrap_or("");
                if !t.is_empty() {
                    if !reasoning.is_empty() {
                        reasoning.push_str("\n\n");
                    }
                    reasoning.push_str(t);
                }
            }
            "tool_use" => calls.push(ChatToolCall {
                id: b
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("call")
                    .to_string(),
                function: ChatToolFunction {
                    name: b
                        .get("name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    arguments: b
                        .get("input")
                        .cloned()
                        .unwrap_or_else(|| json!({}))
                        .to_string(),
                },
            }),
            _ => {}
        }
    }
    let stop = msg
        .get("stop_reason")
        .and_then(|s| s.as_str())
        .unwrap_or("");
    if stop == "refusal" {
        let why = msg
            .pointer("/stop_details/explanation")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .map(|s| format!(" ({s})"))
            .unwrap_or_default();
        if !text.is_empty() {
            text.push_str("\n\n");
        }
        text.push_str(&format!("The model declined to continue this reply{why}. Rephrase the request or choose another model."));
    }
    let finish = match stop {
        "end_turn" | "stop_sequence" | "pause_turn" => "stop",
        "max_tokens" | "model_context_window_exceeded" => "length",
        "tool_use" => "tool_calls",
        "refusal" => "content_filter",
        _ => "stop",
    };
    let u = msg.get("usage").cloned().unwrap_or(Value::Null);
    let n = |k: &str| u.get(k).and_then(|v| v.as_u64()).unwrap_or(0);
    let usage = ChatUsage {
        // Everything the model read: fresh input plus what came from and went into the cache.
        prompt_tokens: n("input_tokens")
            + n("cache_read_input_tokens")
            + n("cache_creation_input_tokens"),
        completion_tokens: n("output_tokens"),
    };
    ChatCompletionResponse {
        choices: vec![ChatChoice {
            message: ChatAssistantMessage {
                content: (!text.is_empty()).then_some(text),
                reasoning_content: (!reasoning.is_empty()).then_some(reasoning),
                tool_calls: (!calls.is_empty()).then_some(calls),
                provider_content: replay,
            },
            finish_reason: Some(finish.to_string()),
        }],
        usage: Some(usage),
    }
}

fn status_text(status: u16) -> String {
    format!("Model returned {status}")
}

fn call_error(e: &CallError) -> String {
    match e {
        CallError::Api(api) => {
            let status = api.status().as_u16();
            let msg = api
                .message()
                .map(str::to_string)
                .unwrap_or_else(|| api.to_string());
            format!("{}: {msg}", status_text(status))
        }
        CallError::Timeout(t) => format!("Model request failed: timed out ({t})"),
        CallError::Connection(c) => format!("Model request failed: {c}"),
        other => format!("Model request failed: {other}"),
    }
}

fn stream_error(e: &StreamError) -> String {
    match e {
        StreamError::Event(ev) => {
            let s = ev.to_string();
            // `overloaded_error` and `api_error` mid-stream are worth another try.
            if s.to_ascii_lowercase().contains("overloaded") {
                format!("Model request failed while streaming: overloaded ({s})")
            } else {
                format!("Model returned an error mid-stream: {s}")
            }
        }
        StreamError::Timeout(t) => format!("Model request failed while streaming: timed out ({t})"),
        other => format!("Model request failed while streaming: {other}"),
    }
}

/// One client per (address, key); rebuilt when either changes. Connections are reused across steps.
fn client_for(base_url: &str, api_key: &str) -> Result<Client, String> {
    static CACHE: OnceLock<Mutex<Option<(String, String, Client)>>> = OnceLock::new();
    let base = sdk_base_url(base_url);
    let cache = CACHE.get_or_init(|| Mutex::new(None));
    let mut slot = cache.lock().unwrap_or_else(|p| p.into_inner());
    if let Some((b, k, c)) = slot.as_ref()
        && *b == base
        && *k == api_key
    {
        return Ok(c.clone());
    }
    let client = ClientBuilder::new()
        .base_url(&base)
        .api_key(api_key)
        .max_retries(0)
        .no_proxy()
        .timeout(Duration::from_secs(600))
        .read_timeout(Duration::from_secs(300))
        .build()
        .map_err(|e| {
            format!("Model request failed: the Claude client could not be set up ({e})")
        })?;
    *slot = Some((base, api_key.to_string(), client.clone()));
    Ok(client)
}

fn require_key(endpoint: &ProviderEndpoint) -> Result<(), String> {
    if endpoint.api_key.trim().is_empty() {
        return Err("Model returned 401: no API key is saved for this provider. Add it in Settings → Models → Providers.".into());
    }
    Ok(())
}

/// Send one step: stream the reply, hand text and reasoning to `sink` as they arrive (when given; `false` from it
/// stops the request), and return the whole reply.
pub async fn call(
    endpoint: &ProviderEndpoint,
    body: &Value,
    sink: Option<&(dyn Fn(Delta) -> bool + Send + Sync)>,
) -> Result<ChatCompletionResponse, String> {
    require_key(endpoint)?;
    let client = client_for(&endpoint.base_url, &endpoint.api_key)?;
    let req = to_messages_request(body, true);
    let betas = betas_for(&req);
    let mut params = serde_json::from_value::<MessageCreateParams>(req)
        .map_err(|e| format!("Model returned 400: the request could not be built ({e})"))?;
    for b in betas {
        params = params.add_beta(b);
    }
    let mut stream = client
        .beta()
        .messages()
        .create_stream(params)
        .accumulate()
        .await
        .map_err(|e| call_error(&e))?;
    while let Some(event) = stream.try_next().await.map_err(|e| stream_error(&e))? {
        let Some(sink) = sink else { continue };
        let d = match &event {
            BetaMessageStreamEvent::ContentBlockDelta(ev) => match &ev.delta {
                BetaContentBlockDelta::Text(t) => Delta {
                    text: t.text.clone(),
                    reasoning: String::new(),
                },
                BetaContentBlockDelta::Thinking(t) => Delta {
                    text: String::new(),
                    reasoning: t.thinking.clone(),
                },
                _ => continue,
            },
            _ => continue,
        };
        if !d.is_empty() && !sink(d) {
            return Err("Interrupted by user.".into());
        }
    }
    let message: BetaMessage = stream.final_message().await.map_err(|e| stream_error(&e))?;
    let json =
        serde_json::to_value(&message).map_err(|e| format!("Invalid model response: {e}"))?;
    // The blocks as request parameters (what the SDK itself sends back when a reply joins the conversation).
    let param: BetaMessageParam = message.into();
    let replay = serde_json::to_value(&param)
        .ok()
        .and_then(|p| p.get("content").cloned())
        .filter(|c| c.as_array().is_some_and(|a| !a.is_empty()));
    Ok(from_message_json(&json, replay))
}

/// Models the key can use, with their limits, for the provider's model list (`{id: {name, limit, capabilities}}`).
pub async fn list_models(base_url: &str, api_key: &str) -> Result<Map<String, Value>, String> {
    if api_key.trim().is_empty() {
        return Err("Model returned 401: no API key".into());
    }
    let client = client_for(base_url, api_key)?;
    let mut pager = client.models().list(ModelListParams::new()).auto_pager();
    let mut out = Map::new();
    while let Some(m) = pager.try_next().await.map_err(|e| call_error(&e))? {
        let v = serde_json::to_value(&m).unwrap_or(Value::Null);
        let mut entry = json!({ "name": m.display_name });
        let mut limit = Map::new();
        if let Some(c) = m.max_input_tokens.filter(|c| *c > 0) {
            limit.insert("context".into(), json!(c));
        }
        if let Some(o) = m.max_tokens.filter(|o| *o > 0) {
            limit.insert("output".into(), json!(o));
        }
        if !limit.is_empty() {
            entry["limit"] = Value::Object(limit);
        }
        let images = v
            .pointer("/capabilities/image_input/supported")
            .and_then(|s| s.as_bool())
            .unwrap_or(true);
        entry["capabilities"] =
            json!({ "input": if images { json!(["text", "image"]) } else { json!(["text"]) } });
        out.insert(m.id.clone(), entry);
    }
    Ok(out)
}

#[cfg(test)]
mod tests;
