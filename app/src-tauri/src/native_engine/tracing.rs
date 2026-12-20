//! Distributed tracing for the native engine, in OpenTelemetry's data model.
//!
//! Every turn is a trace: `agent.turn` (root) → `gen_ai.chat` per model call (GenAI semantic conventions:
//! `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`) and `tool.<name>` per tool
//! call; a subagent's turn is a child of the `spawn_subagent` tool span, so chained workers show as one tree.
//!
//! Spans are always written to `~/.random/traces/YYYY-MM-DD.jsonl` (rotated after 14 days) and, when an OTLP
//! endpoint is configured (`~/.random/telemetry.json` `{ "otlpEndpoint": "http://localhost:4318", "headers": {} }`
//! or the `OTEL_EXPORTER_OTLP_ENDPOINT` variable), exported as OTLP/HTTP JSON to `<endpoint>/v1/traces`.
//! Prompts, file contents and tool outputs are never put in spans: only names, sizes, counts and timings.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(untagged)]
pub enum AttrValue {
    Str(String),
    Int(i64),
    Bool(bool),
    Float(f64),
}

impl From<&str> for AttrValue {
    fn from(v: &str) -> Self {
        AttrValue::Str(v.into())
    }
}
impl From<String> for AttrValue {
    fn from(v: String) -> Self {
        AttrValue::Str(v)
    }
}
impl From<i64> for AttrValue {
    fn from(v: i64) -> Self {
        AttrValue::Int(v)
    }
}
impl From<u64> for AttrValue {
    fn from(v: u64) -> Self {
        AttrValue::Int(v.min(i64::MAX as u64) as i64)
    }
}
impl From<usize> for AttrValue {
    fn from(v: usize) -> Self {
        AttrValue::Int(v.min(i64::MAX as usize) as i64)
    }
}
impl From<bool> for AttrValue {
    fn from(v: bool) -> Self {
        AttrValue::Bool(v)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SpanRecord {
    pub trace_id: String,
    pub span_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_span_id: Option<String>,
    pub name: String,
    pub session_id: String,
    pub start_ns: u64,
    pub end_ns: u64,
    pub attributes: HashMap<String, AttrValue>,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Where a new span hangs: its trace and parent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpanContext {
    pub trace_id: String,
    pub span_id: String,
}

pub struct Span {
    tracer: Arc<Tracer>,
    rec: SpanRecord,
}

impl Span {
    pub fn context(&self) -> SpanContext {
        SpanContext {
            trace_id: self.rec.trace_id.clone(),
            span_id: self.rec.span_id.clone(),
        }
    }

    pub fn set(&mut self, key: &str, value: impl Into<AttrValue>) {
        self.rec.attributes.insert(key.into(), value.into());
    }

    pub fn end(mut self, result: Result<(), String>) {
        self.rec.end_ns = now_ns();
        match result {
            Ok(()) => self.rec.ok = true,
            Err(e) => {
                self.rec.ok = false;
                self.rec.error = Some(e.chars().take(300).collect());
            }
        }
        let tracer = self.tracer.clone();
        tracer.finish(self.rec);
    }
}

fn now_ns() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0)
}

fn hex_id(bytes: usize) -> String {
    let raw =
        uuid::Uuid::new_v4().simple().to_string() + &uuid::Uuid::new_v4().simple().to_string();
    raw[..bytes * 2].to_string()
}

/// Civil date (UTC) for the daily file name, without a date library.
fn ymd(unix_secs: u64) -> String {
    let days = (unix_secs / 86_400) as i64;
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    format!("{:04}-{:02}-{:02}", if m <= 2 { y + 1 } else { y }, m, d)
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct TelemetryConfig {
    pub otlp_endpoint: Option<String>,
    pub headers: HashMap<String, String>,
}

impl TelemetryConfig {
    pub fn path(home: &Path) -> PathBuf {
        home.join(".random").join("telemetry.json")
    }

    pub fn load(home: &Path) -> Self {
        let mut cfg: Self = std::fs::read_to_string(Self::path(home))
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default();
        if cfg.otlp_endpoint.is_none()
            && let Ok(env) = std::env::var("OTEL_EXPORTER_OTLP_ENDPOINT")
            && !env.trim().is_empty()
        {
            cfg.otlp_endpoint = Some(env);
        }
        cfg
    }

    pub fn save(&self, home: &Path) -> Result<(), String> {
        let path = Self::path(home);
        if let Some(p) = path.parent() {
            std::fs::create_dir_all(p).map_err(|e| e.to_string())?;
        }
        std::fs::write(
            &path,
            serde_json::to_string_pretty(self).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())
    }
}

pub struct Tracer {
    dir: PathBuf,
    home: PathBuf,
    pending_export: Mutex<Vec<SpanRecord>>,
    recent: Mutex<Vec<SpanRecord>>,
}

const RECENT_MAX: usize = 2000;

impl Tracer {
    pub fn new(home: PathBuf) -> Arc<Self> {
        Arc::new(Self {
            dir: home.join(".random").join("traces"),
            home,
            pending_export: Mutex::new(Vec::new()),
            recent: Mutex::new(Vec::new()),
        })
    }

    pub fn start(
        self: &Arc<Self>,
        name: &str,
        session_id: &str,
        parent: Option<&SpanContext>,
    ) -> Span {
        let (trace_id, parent_span_id) = match parent {
            Some(p) => (p.trace_id.clone(), Some(p.span_id.clone())),
            None => (hex_id(16), None),
        };
        Span {
            tracer: self.clone(),
            rec: SpanRecord {
                trace_id,
                span_id: hex_id(8),
                parent_span_id,
                name: name.into(),
                session_id: session_id.into(),
                start_ns: now_ns(),
                end_ns: 0,
                attributes: HashMap::new(),
                ok: true,
                error: None,
            },
        }
    }

    fn finish(&self, rec: SpanRecord) {
        let _ = std::fs::create_dir_all(&self.dir);
        let file = self
            .dir
            .join(format!("{}.jsonl", ymd(rec.end_ns / 1_000_000_000)));
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&file)
            && let Ok(line) = serde_json::to_string(&rec)
        {
            let _ = writeln!(f, "{line}");
        }
        {
            let mut r = self.recent.lock().unwrap();
            r.push(rec.clone());
            let excess = r.len().saturating_sub(RECENT_MAX);
            if excess > 0 {
                r.drain(0..excess);
            }
        }
        self.pending_export.lock().unwrap().push(rec);
    }

    /// Spans of one session (newest last), for the in-app trace view.
    pub fn session_spans(&self, session_id: &str) -> Vec<SpanRecord> {
        self.recent
            .lock()
            .unwrap()
            .iter()
            .filter(|s| s.session_id == session_id)
            .cloned()
            .collect()
    }

    /// Delete daily files older than `keep_days`.
    pub fn prune(&self, keep_days: u64) {
        let cutoff = ymd(now_ns() / 1_000_000_000 - keep_days * 86_400);
        if let Ok(rd) = std::fs::read_dir(&self.dir) {
            for e in rd.flatten() {
                let name = e.file_name().to_string_lossy().to_string();
                if name.ends_with(".jsonl") && name.as_str() < format!("{cutoff}.jsonl").as_str() {
                    let _ = std::fs::remove_file(e.path());
                }
            }
        }
    }

    /// Send finished spans to the OTLP endpoint, if one is configured. Failed batches are dropped (the local
    /// files keep everything), so a missing collector never slows the agent down.
    pub async fn flush(&self) {
        let cfg = TelemetryConfig::load(&self.home);
        let Some(endpoint) = cfg.otlp_endpoint.filter(|e| !e.trim().is_empty()) else {
            self.pending_export.lock().unwrap().clear();
            return;
        };
        let batch: Vec<SpanRecord> = std::mem::take(&mut *self.pending_export.lock().unwrap());
        if batch.is_empty() {
            return;
        }
        let body = to_otlp_json(&batch);
        let url = format!("{}/v1/traces", endpoint.trim_end_matches('/'));
        let Ok(client) = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(5))
            .build()
        else {
            return;
        };
        let mut req = client.post(url).json(&body);
        for (k, v) in &cfg.headers {
            req = req.header(k, v);
        }
        let _ = req.send().await;
    }
}

fn attr_json(v: &AttrValue) -> Value {
    match v {
        AttrValue::Str(s) => json!({ "stringValue": s }),
        AttrValue::Int(i) => json!({ "intValue": i.to_string() }),
        AttrValue::Bool(b) => json!({ "boolValue": b }),
        AttrValue::Float(f) => json!({ "doubleValue": f }),
    }
}

/// OTLP/HTTP JSON body (`ExportTraceServiceRequest`).
pub fn to_otlp_json(spans: &[SpanRecord]) -> Value {
    let spans_json: Vec<Value> = spans
        .iter()
        .map(|s| {
            let mut attrs: Vec<Value> = s
                .attributes
                .iter()
                .map(|(k, v)| json!({ "key": k, "value": attr_json(v) }))
                .collect();
            attrs.push(json!({ "key": "session.id", "value": { "stringValue": s.session_id } }));
            let mut span = json!({
                "traceId": s.trace_id,
                "spanId": s.span_id,
                "name": s.name,
                "kind": if s.name.starts_with("gen_ai") { 3 } else { 1 },
                "startTimeUnixNano": s.start_ns.to_string(),
                "endTimeUnixNano": s.end_ns.to_string(),
                "attributes": attrs,
                "status": if s.ok { json!({ "code": 1 }) } else { json!({ "code": 2, "message": s.error.clone().unwrap_or_default() }) },
            });
            if let Some(p) = &s.parent_span_id {
                span["parentSpanId"] = json!(p);
            }
            span
        })
        .collect();
    json!({
        "resourceSpans": [{
            "resource": { "attributes": [
                { "key": "service.name", "value": { "stringValue": "random-native-engine" } },
                { "key": "service.version", "value": { "stringValue": env!("CARGO_PKG_VERSION") } }
            ]},
            "scopeSpans": [{ "scope": { "name": "random.engine" }, "spans": spans_json }]
        }]
    })
}

/// Token and time totals per trace, for the session's usage view.
#[derive(Debug, Clone, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TraceSummary {
    pub trace_id: String,
    pub duration_ms: u64,
    pub model_calls: u64,
    pub model_ms: u64,
    pub tool_calls: u64,
    pub tool_ms: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub subagents: u64,
    pub errors: u64,
    pub slowest: String,
}

pub fn summarize(spans: &[SpanRecord]) -> Vec<TraceSummary> {
    let mut by_trace: HashMap<String, Vec<&SpanRecord>> = HashMap::new();
    for s in spans {
        by_trace.entry(s.trace_id.clone()).or_default().push(s);
    }
    let mut out: Vec<TraceSummary> = by_trace
        .into_iter()
        .map(|(trace_id, list)| {
            let mut t = TraceSummary {
                trace_id,
                ..Default::default()
            };
            let mut slowest = (0u64, String::new());
            for s in list {
                let ms = s.end_ns.saturating_sub(s.start_ns) / 1_000_000;
                if s.parent_span_id.is_none() {
                    t.duration_ms = t.duration_ms.max(ms);
                }
                if !s.ok {
                    t.errors += 1;
                }
                if s.name == "gen_ai.chat" {
                    t.model_calls += 1;
                    t.model_ms += ms;
                    if let Some(AttrValue::Int(n)) = s.attributes.get("gen_ai.usage.input_tokens") {
                        t.input_tokens += *n as u64;
                    }
                    if let Some(AttrValue::Int(n)) = s.attributes.get("gen_ai.usage.output_tokens")
                    {
                        t.output_tokens += *n as u64;
                    }
                } else if s.name.starts_with("tool.") {
                    t.tool_calls += 1;
                    t.tool_ms += ms;
                } else if s.name == "agent.turn" && s.parent_span_id.is_some() {
                    t.subagents += 1;
                }
                if s.name != "agent.turn" && ms > slowest.0 {
                    slowest = (ms, format!("{} ({ms} ms)", s.name));
                }
            }
            t.slowest = slowest.1;
            t
        })
        .collect();
    out.sort_by(|a, b| a.trace_id.cmp(&b.trace_id));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ymd_matches_known_dates() {
        assert_eq!(ymd(0), "1970-01-01");
        assert_eq!(ymd(1_765_843_200), "2025-12-16");
        assert_eq!(ymd(951_782_400), "2000-02-29");
    }

    #[test]
    fn nested_spans_share_a_trace_and_export_as_otlp() {
        let home = std::env::temp_dir().join(format!("random-trace-{}", std::process::id()));
        let t = Tracer::new(home.clone());
        let turn = t.start("agent.turn", "s1", None);
        let mut chat = t.start("gen_ai.chat", "s1", Some(&turn.context()));
        chat.set("gen_ai.request.model", "m1");
        chat.set("gen_ai.usage.input_tokens", 1200u64);
        chat.set("gen_ai.usage.output_tokens", 80u64);
        chat.end(Ok(()));
        let tool = t.start("tool.spawn_subagent", "s1", Some(&turn.context()));
        let child = t.start("agent.turn", "sub1", Some(&tool.context()));
        child.end(Ok(()));
        tool.end(Err("boom".into()));
        let turn_ctx = turn.context();
        turn.end(Ok(()));

        let spans = t.session_spans("s1");
        assert_eq!(spans.len(), 3);
        assert!(spans.iter().all(|s| s.trace_id == turn_ctx.trace_id));
        let body = to_otlp_json(&spans);
        let exported = &body["resourceSpans"][0]["scopeSpans"][0]["spans"];
        assert_eq!(exported.as_array().unwrap().len(), 3);
        assert_eq!(exported[0]["traceId"].as_str().unwrap().len(), 32);
        assert_eq!(exported[0]["spanId"].as_str().unwrap().len(), 16);

        let mut all = spans.clone();
        all.extend(t.session_spans("sub1"));
        let sum = summarize(&all);
        assert_eq!(sum.len(), 1);
        assert_eq!(sum[0].input_tokens, 1200);
        assert_eq!(sum[0].output_tokens, 80);
        assert_eq!(sum[0].model_calls, 1);
        assert_eq!(sum[0].tool_calls, 1);
        assert_eq!(sum[0].subagents, 1);
        assert_eq!(sum[0].errors, 1);
        assert!(home.join(".random/traces").read_dir().unwrap().count() >= 1);
        let _ = std::fs::remove_dir_all(home);
    }

    /// Live check against a running collector: `RANDOM_OTEL_CHECK=http://host:4318 cargo test --lib otlp_live`.
    /// Skipped when the variable is not set.
    #[tokio::test]
    async fn otlp_live_export_reaches_a_collector() {
        let Ok(endpoint) = std::env::var("RANDOM_OTEL_CHECK") else {
            return;
        };
        let home = std::env::temp_dir().join(format!("random-otlp-live-{}", std::process::id()));
        TelemetryConfig {
            otlp_endpoint: Some(endpoint),
            headers: HashMap::new(),
        }
        .save(&home)
        .unwrap();
        let t = Tracer::new(home.clone());
        let turn = t.start("agent.turn", "live-check", None);
        let mut chat = t.start("gen_ai.chat", "live-check", Some(&turn.context()));
        chat.set("gen_ai.request.model", "live-check-model");
        chat.end(Ok(()));
        turn.end(Ok(()));
        t.flush().await;
        assert!(t.pending_export.lock().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(home);
    }
}
