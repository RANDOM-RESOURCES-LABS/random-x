//! Context compaction: keep long sessions inside the model's window without losing the thread.
//!
//! - **Measure**: the prompt size the provider reports for the latest call (`usage.prompt_tokens`), or a
//!   characters/4 estimate before the first call.
//! - **Clear old tool results** in every request (never in the stored history): only the newest
//!   `KEEP_TOOL_RESULTS` tool outputs are sent in full; older ones over 2 KB are cut to their head and tail.
//! - **Background summary** at `precompact_at` (65 % by default): a summary of everything before a safe cut point
//!   is prepared while the agent keeps working, then adopted instantly at `compact_at` (85 %). Without one ready,
//!   the summary is written on the spot. A provider "context too long" error compacts and retries once.
//! - **What survives**: the newest ~20 % of the window word for word (cut only before a user message, so tool
//!   calls stay paired with their results) plus a structured checkpoint (objective, decisions, done, active work,
//!   blockers, next steps, files, the person's preferences). The full history stays in the store and on screen.

use serde_json::{Value, json};

use super::store::NativeMessage;

pub const KEEP_TOOL_RESULTS: usize = 8;
pub const OLD_TOOL_RESULT_MAX: usize = 2_048;
pub const MIN_KEEP_TOKENS: u64 = 6_000;

pub const SUMMARY_PROMPT: &str = "You are compacting a coding session so work can continue in a fresh context. \
Write a checkpoint in Markdown with exactly these sections, filled from the conversation below, terse and factual:\n\
## Objective\n## Decisions (and why)\n## Done\n## Active work (exact state, including anything half-finished)\n\
## Blockers and open questions\n## Next steps (ordered)\n## Files touched (path: what changed)\n\
## The person's preferences and rules\n\
Keep exact names: files, functions, commands, error messages, ids, numbers. Leave out pleasantries and \
tool output that no longer matters. Never include secrets. If an earlier checkpoint is present, merge it in.";

/// Rough token count: characters / 4 plus a little per message.
/// What one picture costs a model, roughly: providers bill an image by its size in tiles (about 1,000-1,600 tokens
/// for a screenshot), not by the length of its base64 text. Counting the text made one screenshot look like 150,000
/// tokens and compacted a 3,000-token conversation.
pub const IMAGE_TOKENS: usize = 1_600;

fn content_chars(content: &Value) -> usize {
    match content {
        Value::String(s) => s.len(),
        Value::Array(parts) => parts
            .iter()
            .map(|p| match p.get("type").and_then(Value::as_str) {
                Some("text") => p.get("text").and_then(Value::as_str).map_or(0, str::len),
                Some("image_url" | "image" | "input_image") => IMAGE_TOKENS * 4,
                _ => p.to_string().len(),
            })
            .sum(),
        Value::Null => 0,
        other => other.to_string().len(),
    }
}

pub fn estimate_tokens(messages: &[Value]) -> u64 {
    let mut chars = 0usize;
    for m in messages {
        chars += 16;
        if let Some(c) = m.get("content") {
            chars += content_chars(c);
        }
        if let Some(tc) = m.get("tool_calls") {
            chars += tc.to_string().len();
        }
    }
    (chars / 4) as u64
}

fn message_tokens(m: &NativeMessage) -> u64 {
    let mut n = m.text.len() + 16;
    if let Some(tc) = &m.tool_calls {
        n += serde_json::to_string(tc).map(|s| s.len()).unwrap_or(0);
    }
    (n / 4) as u64
}

/// The messages after the latest summary (or all of them) and that summary's text.
pub fn active_view(history: &[NativeMessage]) -> (Option<String>, Vec<NativeMessage>) {
    let last_summary = history.iter().rposition(|m| m.role == "summary");
    match last_summary {
        None => (None, history.to_vec()),
        Some(si) => {
            let s = &history[si];
            let keep_from = s
                .keep_from
                .as_ref()
                .and_then(|id| history.iter().position(|m| &m.id == id));
            let mut tail: Vec<NativeMessage> = match keep_from {
                Some(k) if k < si => history[k..si].to_vec(),
                _ => Vec::new(),
            };
            tail.extend(
                history[si + 1..]
                    .iter()
                    .filter(|m| m.role != "summary")
                    .cloned(),
            );
            (Some(s.text.clone()), tail)
        }
    }
}

/// Where to cut the active view so the kept tail is about `keep_tokens`: an index whose message is a user
/// message (so no tool result loses its call). `None` when nothing useful can be summarized.
pub fn choose_cut(active: &[NativeMessage], keep_tokens: u64) -> Option<usize> {
    if active.len() < 4 {
        return None;
    }
    let mut acc = 0u64;
    let mut cut = active.len();
    for i in (0..active.len()).rev() {
        acc += message_tokens(&active[i]);
        cut = i;
        if acc >= keep_tokens {
            break;
        }
    }
    // Move forward to the next user message (a clean turn boundary).
    while cut < active.len() && active[cut].role != "user" {
        cut += 1;
    }
    // Nothing before, or nothing after, the cut: no point compacting.
    if cut == 0 || cut >= active.len() {
        // Fall back to the last user message that leaves something to summarize.
        let fallback = active
            .iter()
            .rposition(|m| m.role == "user")
            .filter(|&i| i > 0)?;
        return Some(fallback);
    }
    Some(cut)
}

/// Make the request well-formed whatever happened before: every assistant tool call gets exactly one result
/// (a placeholder for calls that never ran), and results without a call are dropped.
pub fn sanitize_tool_pairs(msgs: Vec<Value>) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::with_capacity(msgs.len());
    let mut i = 0;
    while i < msgs.len() {
        let m = &msgs[i];
        if m.get("role").and_then(|r| r.as_str()) == Some("tool") {
            i += 1; // orphan (its call was handled below or is missing)
            continue;
        }
        out.push(m.clone());
        let ids: Vec<String> = m
            .get("tool_calls")
            .and_then(|t| t.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|c| c.get("id").and_then(|v| v.as_str()).map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        i += 1;
        if ids.is_empty() {
            continue;
        }
        let mut results: Vec<Value> = Vec::new();
        while i < msgs.len() && msgs[i].get("role").and_then(|r| r.as_str()) == Some("tool") {
            results.push(msgs[i].clone());
            i += 1;
        }
        for id in ids {
            let found = results
                .iter()
                .find(|r| r.get("tool_call_id").and_then(|v| v.as_str()) == Some(id.as_str()))
                .cloned();
            out.push(found.unwrap_or_else(|| {
                json!({ "role": "tool", "tool_call_id": id, "content": "This call did not run (the turn was interrupted)." })
            }));
        }
    }
    out
}

/// Cut old tool outputs in a request (the newest `KEEP_TOOL_RESULTS` stay whole).
pub fn clear_old_tool_results(msgs: &mut [Value]) {
    let tool_idx: Vec<usize> = msgs
        .iter()
        .enumerate()
        .filter(|(_, m)| m.get("role").and_then(|r| r.as_str()) == Some("tool"))
        .map(|(i, _)| i)
        .collect();
    let old = tool_idx.len().saturating_sub(KEEP_TOOL_RESULTS);
    for &i in tool_idx.iter().take(old) {
        if let Some(Value::String(s)) = msgs[i].get("content").cloned()
            && s.len() > OLD_TOOL_RESULT_MAX
        {
            let mut head_end = 800.min(s.len());
            while !s.is_char_boundary(head_end) {
                head_end -= 1;
            }
            let mut tail_start = s.len().saturating_sub(600);
            while !s.is_char_boundary(tail_start) {
                tail_start += 1;
            }
            msgs[i]["content"] = json!(format!(
                "{}\n… [older tool output cleared to save context; run the tool again if you need it] …\n{}",
                &s[..head_end],
                &s[tail_start..]
            ));
        }
    }
}

/// The request that asks the model for a checkpoint of `older` (plus any earlier checkpoint).
pub fn summary_request(
    model: &str,
    previous: Option<&str>,
    older: &[NativeMessage],
    focus: Option<&str>,
) -> Value {
    let mut transcript = String::new();
    if let Some(p) = previous {
        transcript.push_str("<earlier-checkpoint>\n");
        transcript.push_str(p);
        transcript.push_str("\n</earlier-checkpoint>\n\n");
    }
    for m in older {
        let who = match m.role.as_str() {
            "user" => "PERSON",
            "assistant" => "AGENT",
            "tool" => "TOOL RESULT",
            other => other,
        };
        let mut text = m.text.clone();
        if m.role == "tool" && text.len() > 3_000 {
            text = format!("{}…", text.chars().take(3_000).collect::<String>());
        }
        transcript.push_str(&format!(
            "[{who}{}] {}\n",
            m.tool_name
                .as_ref()
                .map(|t| format!(" {t}"))
                .unwrap_or_default(),
            text
        ));
        if let Some(calls) = &m.tool_calls {
            for c in calls {
                let name = c
                    .pointer("/function/name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("tool");
                let args = c
                    .pointer("/function/arguments")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                transcript.push_str(&format!(
                    "  → {name}({})\n",
                    args.chars().take(400).collect::<String>()
                ));
            }
        }
    }
    let mut instruction = SUMMARY_PROMPT.to_string();
    if let Some(f) = focus.map(str::trim).filter(|f| !f.is_empty()) {
        instruction.push_str(&format!("\nThe person asked to focus on: {f}"));
    }
    json!({
        "model": model,
        "messages": [
            { "role": "system", "content": instruction },
            { "role": "user", "content": format!("<conversation>\n{transcript}</conversation>") }
        ],
    })
}

/// True when a provider error means the request did not fit the window.
pub fn is_context_overflow(err: &str) -> bool {
    let e = err.to_ascii_lowercase();
    e.contains("context_length_exceeded")
        || e.contains("maximum context length")
        || e.contains("context window")
        || e.contains("too many tokens")
        || e.contains("prompt is too long")
        || e.contains("input is too long")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_screenshot_counts_as_a_picture_not_as_its_base64_text() {
        let shot = format!("data:image/png;base64,{}", "A".repeat(600_000));
        let msgs = vec![
            json!({ "role": "user", "content": "take a screenshot" }),
            json!({ "role": "user", "content": [
                { "type": "text", "text": "Screenshots from the last step (1):" },
                { "type": "image_url", "image_url": { "url": shot } }
            ] }),
        ];
        let est = estimate_tokens(&msgs);
        assert!(est < 2_000, "one screenshot estimated as {est} tokens");
        assert!(
            est >= IMAGE_TOKENS as u64,
            "the picture still counts: {est}"
        );
        // Text still counts by length.
        let long = vec![json!({ "role": "user", "content": "x".repeat(40_000) })];
        assert_eq!(estimate_tokens(&long), (40_000 + 16) / 4);
    }

    fn msg(role: &str, text: &str) -> NativeMessage {
        NativeMessage::new("s", role, text.into())
    }

    #[test]
    fn active_view_uses_latest_summary_and_its_kept_tail() {
        let a = msg("user", "first");
        let b = msg("assistant", "answer");
        let c = msg("user", "second");
        let d = msg("assistant", "answer 2");
        let mut s = msg("summary", "CHECKPOINT");
        s.keep_from = Some(c.id.clone());
        let e = msg("user", "third");
        let (sum, view) = active_view(&[a, b, c.clone(), d, s, e]);
        assert_eq!(sum.as_deref(), Some("CHECKPOINT"));
        let texts: Vec<&str> = view.iter().map(|m| m.text.as_str()).collect();
        assert_eq!(texts, vec!["second", "answer 2", "third"]);
    }

    #[test]
    fn cut_lands_on_a_user_message() {
        let mut list = Vec::new();
        for i in 0..10 {
            list.push(msg("user", &format!("ask {i} {}", "x".repeat(400))));
            list.push(msg("assistant", &"y".repeat(400)));
            list.push(msg("tool", &"z".repeat(400)));
        }
        let cut = choose_cut(&list, 600).unwrap();
        assert_eq!(list[cut].role, "user");
        assert!(cut > 0 && cut < list.len());
        assert!(choose_cut(&list[..2], 10).is_none());
    }

    #[test]
    fn sanitize_fills_missing_results_and_drops_orphans() {
        let msgs = vec![
            json!({"role":"user","content":"go"}),
            json!({"role":"tool","tool_call_id":"orphan","content":"x"}),
            json!({"role":"assistant","content":null,"tool_calls":[{"id":"a"},{"id":"b"}]}),
            json!({"role":"tool","tool_call_id":"a","content":"ok"}),
            json!({"role":"user","content":"next"}),
        ];
        let out = sanitize_tool_pairs(msgs);
        let roles: Vec<&str> = out.iter().map(|m| m["role"].as_str().unwrap()).collect();
        assert_eq!(roles, vec!["user", "assistant", "tool", "tool", "user"]);
        assert_eq!(out[3]["tool_call_id"], "b");
        assert!(out[3]["content"].as_str().unwrap().contains("did not run"));
    }

    #[test]
    fn clears_only_older_large_tool_results() {
        let mut msgs: Vec<Value> = (0..12)
            .map(|i| json!({"role":"tool","tool_call_id":format!("c{i}"),"content":"q".repeat(5000)}))
            .collect();
        clear_old_tool_results(&mut msgs);
        let cleared = msgs
            .iter()
            .filter(|m| m["content"].as_str().unwrap().contains("cleared"))
            .count();
        assert_eq!(cleared, 12 - KEEP_TOOL_RESULTS);
        assert!(!msgs[11]["content"].as_str().unwrap().contains("cleared"));
    }

    #[test]
    fn recognizes_overflow_errors() {
        assert!(is_context_overflow(
            "Model returned 400: {\"error\":{\"code\":\"context_length_exceeded\"}}"
        ));
        assert!(is_context_overflow(
            "This model's maximum context length is 8192 tokens"
        ));
        assert!(!is_context_overflow("rate limit"));
    }
}
