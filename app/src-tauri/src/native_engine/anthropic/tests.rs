//! Native Claude provider: the request and reply conversions, and one streamed call through the SDK against a
//! stand-in server (no network, no key).

use super::*;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

#[test]
fn recognises_claude_providers_and_normalises_the_address() {
    assert_eq!(kind_of("anthropic", &Value::Null), ProviderKind::Anthropic);
    assert_eq!(
        kind_of("work", &json!({ "package": "aisdk:@ai-sdk/anthropic" })),
        ProviderKind::Anthropic
    );
    assert_eq!(
        kind_of("work", &json!({ "settings": { "api": "anthropic" } })),
        ProviderKind::Anthropic
    );
    assert_eq!(
        kind_of("openai", &json!({ "package": "aisdk:@ai-sdk/openai" })),
        ProviderKind::OpenAiCompatible
    );
    assert_eq!(
        sdk_base_url("https://api.anthropic.com/v1/"),
        "https://api.anthropic.com"
    );
    assert_eq!(sdk_base_url("http://127.0.0.1:9/"), "http://127.0.0.1:9");
    assert_eq!(sdk_base_url("  "), API_BASE);
}

#[test]
fn builds_a_messages_request_from_the_loops_chat_body() {
    let body = json!({
        "model": "claude-sonnet-5-5",
        "messages": [
            { "role": "system", "content": "You are RANDOM." },
            { "role": "user", "content": [
                { "type": "text", "text": "Look" },
                { "type": "image_url", "image_url": { "url": "data:image/png;base64,AAAA" } }
            ] },
            { "role": "assistant", "content": null, "tool_calls": [
                { "id": "c1", "type": "function", "function": { "name": "read", "arguments": "{\"path\":\"a\"}" } },
                { "id": "c2", "type": "function", "function": { "name": "read", "arguments": "not json" } }
            ] },
            { "role": "tool", "tool_call_id": "c1", "content": "A" },
            { "role": "tool", "tool_call_id": "c2", "content": "" },
            { "role": "user", "content": "Go on" }
        ],
        "tools": [{ "type": "function", "function": { "name": "read", "description": "Read a file",
            "parameters": { "properties": { "path": { "type": "string" } } } } }]
    });
    let req = to_messages_request(&body, true);
    assert_eq!(req["system"][0]["text"], "You are RANDOM.");
    assert_eq!(req["system"][0]["cache_control"]["type"], "ephemeral");
    assert_eq!(req["cache_control"]["type"], "ephemeral");
    assert_eq!(req["max_tokens"], STREAM_MAX_TOKENS);
    let msgs = req["messages"].as_array().unwrap();
    // user, assistant (two calls), user (both results + the next message, joined so roles alternate).
    assert_eq!(msgs.len(), 3);
    assert_eq!(msgs[0]["content"][1]["source"]["media_type"], "image/png");
    assert_eq!(msgs[1]["content"][0]["type"], "tool_use");
    assert_eq!(msgs[1]["content"][0]["input"]["path"], "a");
    assert_eq!(msgs[1]["content"][1]["input"], json!({}));
    assert_eq!(msgs[2]["content"][0]["tool_use_id"], "c1");
    assert_eq!(msgs[2]["content"][1]["content"], "(no output)");
    assert_eq!(msgs[2]["content"][2]["text"], "Go on");
    assert_eq!(req["tools"][0]["input_schema"]["type"], "object");
    assert_eq!(req["thinking"]["type"], "adaptive");
    assert_eq!(
        req["output_config"]["effort"], "high",
        "agent steps with tools think hard"
    );
    assert_eq!(req["fallbacks"], "default");
    assert_eq!(betas_for(&req).len(), 2);
    // The SDK's own request type accepts it.
    serde_json::from_value::<MessageCreateParams>(req).expect("valid Messages API request");
}

#[test]
fn older_models_run_without_thinking_and_short_calls_ask_for_little() {
    let req = to_messages_request(
        &json!({ "model": "claude-haiku-4-5", "max_tokens": 200, "messages": [{ "role": "assistant", "content": "hi" }] }),
        false,
    );
    assert!(req.get("thinking").is_none() && req.get("output_config").is_none());
    assert!(req.get("fallbacks").is_none());
    assert!(betas_for(&req).is_empty());
    assert_eq!(req["max_tokens"], 200);
    // A conversation must start with the person.
    assert_eq!(req["messages"][0]["role"], "user");
    let req = to_messages_request(
        &json!({ "model": "claude-opus-5-5", "max_tokens": 200, "messages": [] }),
        false,
    );
    assert_eq!(req["max_tokens"], MIN_MAX_TOKENS_WITH_THINKING);
    assert_eq!(req["output_config"]["effort"], "low");
}

#[test]
fn replays_the_providers_own_blocks_word_for_word() {
    let raw = json!([{ "type": "thinking", "thinking": "plan", "signature": "sig" }, { "type": "text", "text": "ok" }]);
    let body = json!({ "model": "claude-sonnet-5-5", "messages": [
        { "role": "user", "content": "q" },
        { "role": "assistant", "content": "ok", PROVIDER_CONTENT_KEY: raw }
    ] });
    let req = to_messages_request(&body, true);
    assert_eq!(req["messages"][1]["content"], raw);
}

#[test]
fn reads_a_finished_reply() {
    let msg = json!({
        "content": [
            { "type": "thinking", "thinking": "Let me look." },
            { "type": "text", "text": "Reading it." },
            { "type": "tool_use", "id": "t1", "name": "read", "input": { "path": "a" } }
        ],
        "stop_reason": "tool_use",
        "usage": { "input_tokens": 10, "cache_read_input_tokens": 90, "cache_creation_input_tokens": 5, "output_tokens": 7 }
    });
    let r = from_message_json(&msg, Some(json!(["x"])));
    let c = &r.choices[0];
    assert_eq!(c.message.content.as_deref(), Some("Reading it."));
    assert_eq!(c.message.reasoning_content.as_deref(), Some("Let me look."));
    let calls = c.message.tool_calls.as_ref().unwrap();
    assert_eq!(calls[0].function.name, "read");
    assert_eq!(calls[0].function.arguments, "{\"path\":\"a\"}");
    assert_eq!(c.finish_reason.as_deref(), Some("tool_calls"));
    assert_eq!(c.message.provider_content, Some(json!(["x"])));
    let u = r.usage.unwrap();
    assert_eq!((u.prompt_tokens, u.completion_tokens), (105, 7));

    let refused = from_message_json(&json!({ "content": [], "stop_reason": "refusal" }), None);
    assert!(
        refused.choices[0]
            .message
            .content
            .as_deref()
            .unwrap()
            .contains("declined")
    );
    assert_eq!(
        refused.choices[0].finish_reason.as_deref(),
        Some("content_filter")
    );
}

/// One canned streamed reply, served once; returns the address and what the client sent.
async fn stand_in(sse: &'static str) -> (String, Arc<tokio::sync::Mutex<String>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = format!("http://{}", listener.local_addr().unwrap());
    let seen = Arc::new(tokio::sync::Mutex::new(String::new()));
    let seen2 = seen.clone();
    tokio::spawn(async move {
        let (mut sock, _) = listener.accept().await.unwrap();
        let mut buf = Vec::new();
        let mut chunk = [0u8; 8192];
        // Read headers, then the body by Content-Length.
        loop {
            let n = sock.read(&mut chunk).await.unwrap();
            buf.extend_from_slice(&chunk[..n]);
            let text = String::from_utf8_lossy(&buf).to_string();
            if let Some(end) = text.find("\r\n\r\n") {
                let len = text
                    .lines()
                    .find_map(|l| {
                        l.to_ascii_lowercase()
                            .strip_prefix("content-length:")
                            .map(|v| v.trim().parse::<usize>().unwrap_or(0))
                    })
                    .unwrap_or(0);
                if buf.len() >= end + 4 + len {
                    break;
                }
            }
            if n == 0 {
                break;
            }
        }
        *seen2.lock().await = String::from_utf8_lossy(&buf).to_string();
        let head = format!(
            "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
            sse.len()
        );
        sock.write_all(head.as_bytes()).await.unwrap();
        sock.write_all(sse.as_bytes()).await.unwrap();
        sock.shutdown().await.ok();
    });
    (addr, seen)
}

const STREAM: &str = "event: message_start\n\
data: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"type\":\"message\",\"role\":\"assistant\",\"model\":\"claude-sonnet-5-5\",\"content\":[],\"stop_reason\":null,\"stop_sequence\":null,\"usage\":{\"input_tokens\":12,\"output_tokens\":1}}}\n\n\
event: content_block_start\n\
data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n\
event: content_block_delta\n\
data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Hello\"}}\n\n\
event: content_block_delta\n\
data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\" there\"}}\n\n\
event: content_block_stop\n\
data: {\"type\":\"content_block_stop\",\"index\":0}\n\n\
event: message_delta\n\
data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\",\"stop_sequence\":null},\"usage\":{\"output_tokens\":5}}\n\n\
event: message_stop\n\
data: {\"type\":\"message_stop\"}\n\n";

#[tokio::test]
async fn streams_a_reply_through_the_sdk() {
    let (addr, seen) = stand_in(STREAM).await;
    let endpoint = ProviderEndpoint {
        base_url: addr,
        api_key: "sk-test-0123456789".into(),
        model_id: "claude-sonnet-5-5".into(),
        kind: ProviderKind::Anthropic,
    };
    let got = Arc::new(std::sync::Mutex::new(String::new()));
    let got2 = got.clone();
    let sink = move |d: Delta| {
        got2.lock().unwrap().push_str(&d.text);
        true
    };
    let body =
        json!({ "model": "claude-sonnet-5-5", "messages": [{ "role": "user", "content": "hi" }] });
    let r = call(&endpoint, &body, Some(&sink))
        .await
        .expect("streamed reply");
    assert_eq!(*got.lock().unwrap(), "Hello there");
    assert_eq!(r.choices[0].message.content.as_deref(), Some("Hello there"));
    assert_eq!(r.choices[0].finish_reason.as_deref(), Some("stop"));
    assert!(
        r.choices[0].message.provider_content.is_some(),
        "the reply's blocks are kept for replay"
    );
    let req = seen.lock().await.clone();
    assert!(req.starts_with("POST /v1/messages"), "{req}");
    let head = req.split("\r\n\r\n").next().unwrap_or("").to_string();
    assert!(
        // The SDK sends the key as a bearer credential.
        head.to_ascii_lowercase()
            .contains("authorization: bearer sk-test-0123456789"),
        "{head}"
    );
    assert!(req.contains("\"stream\":true"));
    assert!(req.contains("thinking-binding-controls-2026-08-01"));
}

#[tokio::test]
async fn a_missing_key_is_a_plain_401() {
    let endpoint = ProviderEndpoint {
        base_url: API_BASE.into(),
        api_key: " ".into(),
        model_id: "claude-sonnet-5-5".into(),
        kind: ProviderKind::Anthropic,
    };
    let err = call(&endpoint, &json!({ "messages": [] }), None)
        .await
        .unwrap_err();
    assert!(err.starts_with("Model returned 401"), "{err}");
}
