//! Streaming model replies: OpenAI-compatible Server-Sent Events (`stream: true`) parsed into the same
//! `ChatCompletionResponse` the loop already uses, with text and reasoning handed out as they arrive.

use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use super::loop_runner::{
    ChatAssistantMessage, ChatChoice, ChatCompletionResponse, ChatToolCall, ChatToolFunction,
    ChatUsage,
};

/// New text and reasoning from one piece of the stream.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Delta {
    pub text: String,
    pub reasoning: String,
}

impl Delta {
    pub fn is_empty(&self) -> bool {
        self.text.is_empty() && self.reasoning.is_empty()
    }
}

#[derive(Default)]
struct ToolCallParts {
    id: String,
    name: String,
    arguments: String,
}

/// Collects an SSE stream (bytes in any split) into a whole reply.
#[derive(Default)]
pub struct SseAccumulator {
    line: Vec<u8>,
    content: String,
    reasoning: String,
    tools: BTreeMap<u64, ToolCallParts>,
    finish_reason: Option<String>,
    usage: Option<ChatUsage>,
    done: bool,
    saw_data: bool,
}

/// Longest single line a model stream may send (a whole reply in one event stays far below this).
const MAX_LINE: usize = 8 * 1024 * 1024;

impl SseAccumulator {
    /// Feed raw bytes; returns the text and reasoning that arrived in them.
    pub fn feed(&mut self, bytes: &[u8]) -> Result<Delta, String> {
        let mut out = Delta::default();
        for &b in bytes {
            if b == b'\n' {
                let line = std::mem::take(&mut self.line);
                self.line_done(&line, &mut out)?;
            } else {
                // A provider that never ends a line must not grow this without limit.
                if self.line.len() >= MAX_LINE {
                    return Err("Invalid model stream: a line longer than 8 MB.".into());
                }
                self.line.push(b);
            }
        }
        Ok(out)
    }

    fn line_done(&mut self, raw: &[u8], out: &mut Delta) -> Result<(), String> {
        let line = String::from_utf8_lossy(raw);
        let line = line.trim_end_matches('\r');
        let Some(payload) = line.strip_prefix("data:") else {
            // Comments (": keep-alive"), "event:", "id:" and blank separators carry nothing we need.
            return Ok(());
        };
        let payload = payload.trim();
        if payload.is_empty() {
            return Ok(());
        }
        if payload == "[DONE]" {
            self.done = true;
            return Ok(());
        }
        let v: Value =
            serde_json::from_str(payload).map_err(|e| format!("Invalid model stream: {e}"))?;
        if let Some(err) = v.get("error") {
            let msg = err
                .get("message")
                .and_then(|m| m.as_str())
                .map(str::to_string)
                .unwrap_or_else(|| err.to_string());
            return Err(format!("Model returned an error mid-stream: {msg}"));
        }
        self.saw_data = true;
        if let Some(u) = v
            .get("usage")
            .filter(|u| !u.is_null())
            .and_then(|u| serde_json::from_value::<ChatUsage>(u.clone()).ok())
        {
            self.usage = Some(u);
        }
        let Some(choice) = v.get("choices").and_then(|c| c.get(0)) else {
            return Ok(());
        };
        if let Some(f) = choice.get("finish_reason").and_then(|f| f.as_str()) {
            self.finish_reason = Some(f.to_string());
        }
        let Some(delta) = choice.get("delta") else {
            return Ok(());
        };
        if let Some(t) = delta.get("content").and_then(|t| t.as_str()) {
            self.content.push_str(t);
            out.text.push_str(t);
        }
        let reasoning = delta
            .get("reasoning_content")
            .or_else(|| delta.get("reasoning"))
            .and_then(|t| t.as_str());
        if let Some(r) = reasoning {
            self.reasoning.push_str(r);
            out.reasoning.push_str(r);
        }
        if let Some(calls) = delta.get("tool_calls").and_then(|c| c.as_array()) {
            for (pos, call) in calls.iter().enumerate() {
                let index = call
                    .get("index")
                    .and_then(|i| i.as_u64())
                    .unwrap_or(pos as u64);
                let part = self.tools.entry(index).or_default();
                if let Some(id) = call
                    .get("id")
                    .and_then(|i| i.as_str())
                    .filter(|i| !i.is_empty())
                {
                    part.id = id.to_string();
                }
                if let Some(f) = call.get("function") {
                    if let Some(n) = f.get("name").and_then(|n| n.as_str()) {
                        part.name.push_str(n);
                    }
                    if let Some(a) = f.get("arguments").and_then(|a| a.as_str()) {
                        part.arguments.push_str(a);
                    }
                }
            }
        }
        Ok(())
    }

    /// The whole reply once the stream has ended.
    pub fn finish(mut self) -> Result<ChatCompletionResponse, String> {
        if !self.line.is_empty() {
            let line = std::mem::take(&mut self.line);
            let mut ignore = Delta::default();
            self.line_done(&line, &mut ignore)?;
        }
        if !self.saw_data {
            return Err("The model's stream ended without a reply.".into());
        }
        let tool_calls: Vec<ChatToolCall> = self
            .tools
            .into_iter()
            .filter(|(_, p)| !p.name.is_empty())
            .map(|(i, p)| ChatToolCall {
                id: if p.id.is_empty() {
                    format!("call_{i}")
                } else {
                    p.id
                },
                function: ChatToolFunction {
                    name: p.name,
                    arguments: p.arguments,
                },
            })
            .collect();
        Ok(ChatCompletionResponse {
            choices: vec![ChatChoice {
                message: ChatAssistantMessage {
                    content: (!self.content.is_empty()).then_some(self.content),
                    reasoning_content: (!self.reasoning.is_empty()).then_some(self.reasoning),
                    tool_calls: (!tool_calls.is_empty()).then_some(tool_calls),
                    provider_content: None,
                },
                finish_reason: self.finish_reason,
            }],
            usage: self.usage,
        })
    }

    pub fn is_done(&self) -> bool {
        self.done
    }
}

/// Gathers deltas and lets them out at most every `every` (the UI redraws per event; 60 a second is plenty).
pub struct DeltaBatcher {
    every: Duration,
    inner: Mutex<(Delta, Instant)>,
}

impl DeltaBatcher {
    pub fn new(every: Duration) -> Self {
        Self {
            every,
            inner: Mutex::new((Delta::default(), Instant::now())),
        }
    }

    /// Add a delta; returns what should be sent now (empty when it is not time yet).
    pub fn push(&self, d: Delta) -> Delta {
        let mut g = self.inner.lock().unwrap();
        g.0.text.push_str(&d.text);
        g.0.reasoning.push_str(&d.reasoning);
        if g.1.elapsed() >= self.every && !g.0.is_empty() {
            g.1 = Instant::now();
            return std::mem::take(&mut g.0);
        }
        Delta::default()
    }

    /// Whatever is still held.
    pub fn flush(&self) -> Delta {
        let mut g = self.inner.lock().unwrap();
        g.1 = Instant::now();
        std::mem::take(&mut g.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const STREAM: &str = concat!(
        ": keep-alive\n\n",
        "data: {\"choices\":[{\"delta\":{\"role\":\"assistant\",\"reasoning_content\":\"Let me \"}}]}\n\n",
        "data: {\"choices\":[{\"delta\":{\"reasoning\":\"think.\"}}]}\n\n",
        "data: {\"choices\":[{\"delta\":{\"content\":\"Héllo \"}}]}\r\n\r\n",
        "data: {\"choices\":[{\"delta\":{\"content\":\"wörld\"}}]}\n\n",
        "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_a\",\"function\":{\"name\":\"read\",\"arguments\":\"{\\\"pa\"}}]}}]}\n\n",
        "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"th\\\":\\\"a\\\"}\"}}]}}]}\n\n",
        "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":1,\"function\":{\"name\":\"list\",\"arguments\":\"{}\"}}]}}]}\n\n",
        "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"tool_calls\"}]}\n\n",
        "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":12,\"completion_tokens\":7}}\n\n",
        "data: [DONE]\n\n",
    );

    fn check(resp: ChatCompletionResponse) {
        assert_eq!(resp.usage.as_ref().unwrap().prompt_tokens, 12);
        assert_eq!(resp.usage.as_ref().unwrap().completion_tokens, 7);
        let c = &resp.choices[0];
        assert_eq!(c.finish_reason.as_deref(), Some("tool_calls"));
        assert_eq!(c.message.content.as_deref(), Some("Héllo wörld"));
        assert_eq!(
            c.message.reasoning_content.as_deref(),
            Some("Let me think.")
        );
        let calls = c.message.tool_calls.as_ref().unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].id, "call_a");
        assert_eq!(calls[0].function.name, "read");
        assert_eq!(calls[0].function.arguments, "{\"path\":\"a\"}");
        assert_eq!(calls[1].id, "call_1");
        assert_eq!(calls[1].function.name, "list");
    }

    #[test]
    fn a_line_that_never_ends_is_refused() {
        let mut acc = SseAccumulator::default();
        let chunk = vec![b'a'; 1024 * 1024];
        let mut err = None;
        for _ in 0..10 {
            if let Err(e) = acc.feed(&chunk) {
                err = Some(e);
                break;
            }
        }
        assert!(err.unwrap().contains("longer than 8 MB"));
    }

    #[test]
    fn parses_a_whole_stream_and_reports_deltas() {
        let mut acc = SseAccumulator::default();
        let d = acc.feed(STREAM.as_bytes()).unwrap();
        assert_eq!(d.text, "Héllo wörld");
        assert_eq!(d.reasoning, "Let me think.");
        assert!(acc.is_done());
        check(acc.finish().unwrap());
    }

    #[test]
    fn any_byte_split_gives_the_same_reply() {
        let bytes = STREAM.as_bytes();
        for size in [1usize, 2, 3, 7, 64] {
            let mut acc = SseAccumulator::default();
            let mut text = String::new();
            for piece in bytes.chunks(size) {
                text.push_str(&acc.feed(piece).unwrap().text);
            }
            assert_eq!(text, "Héllo wörld", "chunks of {size}");
            check(acc.finish().unwrap());
        }
    }

    #[test]
    fn last_line_without_newline_still_counts() {
        let mut acc = SseAccumulator::default();
        acc.feed(
            b"data: {\"choices\":[{\"delta\":{\"content\":\"hi\"},\"finish_reason\":\"stop\"}]}",
        )
        .unwrap();
        let r = acc.finish().unwrap();
        assert_eq!(r.choices[0].message.content.as_deref(), Some("hi"));
        assert!(r.choices[0].message.tool_calls.is_none());
    }

    #[test]
    fn errors_and_empty_streams_are_reported() {
        let mut acc = SseAccumulator::default();
        let e = acc
            .feed(b"data: {\"error\":{\"message\":\"overloaded\"}}\n")
            .unwrap_err();
        assert!(e.contains("overloaded"));
        assert!(SseAccumulator::default().finish().is_err());
        let mut bad = SseAccumulator::default();
        assert!(bad.feed(b"data: {not json\n").is_err());
    }

    #[test]
    fn batcher_holds_until_due_and_flushes_the_rest() {
        let b = DeltaBatcher::new(Duration::from_secs(3600));
        assert!(
            b.push(Delta {
                text: "a".into(),
                reasoning: String::new()
            })
            .is_empty()
        );
        b.push(Delta {
            text: "b".into(),
            reasoning: "r".into(),
        });
        assert_eq!(
            b.flush(),
            Delta {
                text: "ab".into(),
                reasoning: "r".into()
            }
        );
        assert!(b.flush().is_empty());
        let now = DeltaBatcher::new(Duration::ZERO);
        assert_eq!(
            now.push(Delta {
                text: "x".into(),
                reasoning: String::new()
            })
            .text,
            "x"
        );
    }
}
