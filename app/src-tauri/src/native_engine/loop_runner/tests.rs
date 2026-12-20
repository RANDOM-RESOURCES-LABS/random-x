//! Agent loop tests with a scripted model (no network).

use super::*;
use crate::native_engine::{questions, tracing};
use std::collections::VecDeque;

type Script = Arc<Mutex<VecDeque<Box<dyn FnMut(&Value) -> Value + Send>>>>;

struct Harness {
    state: Arc<NativeEngineState>,
    ws: PathBuf,
    root: PathBuf,
    events: Arc<Mutex<Vec<(String, Value)>>>,
    bodies: Arc<Mutex<Vec<Value>>>,
    script: Script,
    io: EngineIo,
}

impl Drop for Harness {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn harness(name: &str, context: u64) -> Harness {
    let root = std::env::temp_dir().join(format!("random-loop-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let ws = root.join("ws");
    let home = root.join("home");
    std::fs::create_dir_all(&ws).unwrap();
    std::fs::create_dir_all(&home).unwrap();
    let cfg_path = root.join("opencode.json");
    std::fs::write(
        &cfg_path,
        json!({
            "model": "mock/test-model",
            "providers": { "mock": { "settings": { "baseURL": "https://mock.local/v1", "apiKey": "sk-mock" },
                "models": { "test-model": { "name": "Test", "limit": { "context": context, "output": 1000 } } } } }
        })
        .to_string(),
    )
    .unwrap();
    let state = Arc::new(NativeEngineState::with_home(root.join("store"), home));
    let events = Arc::new(Mutex::new(Vec::new()));
    let bodies = Arc::new(Mutex::new(Vec::new()));
    let script: Script = Arc::new(Mutex::new(VecDeque::new()));
    let ev = events.clone();
    let emit: EventEmitter =
        Arc::new(move |k: &str, _sid: &str, d: Value| ev.lock().unwrap().push((k.to_string(), d)));
    let (b, sc) = (bodies.clone(), script.clone());
    let transport: ModelTransport = Arc::new(move |_ep, body: Value| {
        b.lock().unwrap().push(body.clone());
        let next = sc.lock().unwrap().pop_front();
        Box::pin(async move {
            let mut f = next.ok_or("script exhausted")?;
            let v = f(&body);
            if let Some(err) = v.get("__error").and_then(|e| e.as_str()) {
                return Err(err.to_string());
            }
            serde_json::from_value::<ChatCompletionResponse>(v).map_err(|e| e.to_string())
        })
    });
    let io = EngineIo {
        emit,
        transport,
        stream: None,
        cfg_path,
    };
    Harness {
        state,
        ws,
        root,
        events,
        bodies,
        script,
        io,
    }
}

impl Harness {
    fn push(&self, f: impl FnMut(&Value) -> Value + Send + 'static) {
        self.script.lock().unwrap().push_back(Box::new(f));
    }
    fn reply(&self, v: Value) {
        self.push(move |_| v.clone());
    }
    fn session(&self, perms: Vec<PermissionRule>) -> String {
        self.state
            .store
            .create_session(
                self.ws.to_string_lossy().into(),
                Some("build".into()),
                None,
                perms,
            )
            .id
    }
    async fn wait_idle(&self, sid: &str) {
        for _ in 0..400 {
            if !self.state.is_running(sid) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("session never went idle");
    }
    fn kinds(&self) -> Vec<String> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .map(|(k, _)| k.clone())
            .collect()
    }
}

fn allow_all() -> Vec<PermissionRule> {
    vec![PermissionRule {
        action: "*".into(),
        resource: "*".into(),
        effect: "allow".into(),
    }]
}

fn text(t: &str) -> Value {
    json!({ "choices": [{ "message": { "content": t }, "finish_reason": "stop" }], "usage": { "prompt_tokens": 100, "completion_tokens": 10 } })
}

fn calls(list: &[(&str, &str, Value)]) -> Value {
    let tcs: Vec<Value> = list
        .iter()
        .map(|(id, name, args)| json!({ "id": id, "type": "function", "function": { "name": name, "arguments": args.to_string() } }))
        .collect();
    json!({ "choices": [{ "message": { "content": "", "tool_calls": tcs }, "finish_reason": "tool_calls" }] })
}

#[test]
fn resolves_provider_endpoint_key_and_known_defaults() {
    let dir = std::env::temp_dir().join(format!("random-loop-cfg-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let key_path = dir.join("test.key");
    std::fs::write(&key_path, "sk-test-12345\n").unwrap();
    let cfg_path = dir.join("opencode.json");
    std::fs::write(
        &cfg_path,
        json!({ "providers": { "custom": { "settings": { "baseURL": "http://127.0.0.1:4000/v1/", "apiKey": format!("{{file:{}}}", key_path.display()) } }, "deepseek": {} } }).to_string(),
    )
    .unwrap();
    let ep = resolve_provider_config(&cfg_path, "custom", "gpt-test").unwrap();
    assert_eq!(ep.base_url, "http://127.0.0.1:4000/v1");
    assert_eq!(ep.api_key, "sk-test-12345");
    let ds = resolve_provider_config(&cfg_path, "deepseek", "deepseek-chat").unwrap();
    assert_eq!(ds.base_url, "https://api.deepseek.com/v1");
    assert!(resolve_provider_config(&cfg_path, "nope", "x").is_err());
    let _ = std::fs::remove_dir_all(&dir);
}

/// 0.3.0 crash: sync Tauri commands run on the main thread, which has no Tokio runtime. Sending a
/// message from there must start the turn, not panic (`panic = "abort"` killed the app on "hi").
#[test]
fn submit_from_a_thread_without_a_runtime_starts_the_turn() {
    assert!(tokio::runtime::Handle::try_current().is_err());
    let h = harness("no-runtime", 100_000);
    let sid = h.session(allow_all());
    h.reply(text("Hello!"));
    assert_eq!(
        submit(&h.state, h.io.clone(), &sid, "hi".into(), Delivery::Prompt).unwrap(),
        SubmitOutcome::Started
    );
    tauri::async_runtime::block_on(h.wait_idle(&sid));
    // Only sessions with a turn running count as working (all of them did, after a restart).
    assert!(h.state.running_sessions().is_empty());
    h.state
        .runs
        .lock()
        .unwrap()
        .entry(sid.clone())
        .or_default()
        .running = true;
    assert_eq!(h.state.running_sessions(), vec![sid.clone()]);
    h.state.runs.lock().unwrap().get_mut(&sid).unwrap().running = false;
    assert_eq!(
        h.state.store.list_messages(&sid).last().unwrap().text,
        "Hello!"
    );
}

#[tokio::test]
async fn runs_tools_through_the_gateway_and_persists() {
    let h = harness("e2e", 100_000);
    let sid = h.session(allow_all());
    h.reply(calls(&[
        ("c1", "write", json!({ "path": "hello.json", "content": "{\"hi\": true}" })),
        ("c2", "todo_write", json!({ "todos": [{ "id": "t1", "content": "Write hello", "status": "completed", "priority": "high" }] })),
    ]));
    h.push(|body| {
        let msgs = body["messages"].as_array().unwrap();
        assert_eq!(msgs.iter().filter(|m| m["role"] == "tool").count(), 2);
        assert!(
            msgs[0]["content"]
                .as_str()
                .unwrap()
                .contains("You are RANDOM")
        );
        text("Done!")
    });
    assert_eq!(
        submit(
            &h.state,
            h.io.clone(),
            &sid,
            "Create hello.json".into(),
            Delivery::Prompt
        )
        .unwrap(),
        SubmitOutcome::Started
    );
    h.wait_idle(&sid).await;
    assert_eq!(
        std::fs::read_to_string(h.ws.join("hello.json")).unwrap(),
        "{\"hi\": true}"
    );
    assert_eq!(h.state.store.list_todos(&sid)[0].content, "Write hello");
    let msgs = h.state.store.list_messages(&sid);
    assert_eq!(msgs.last().unwrap().text, "Done!");
    assert_eq!(
        h.state.store.get_session(&sid).unwrap().title,
        "Create hello.json"
    );
    let k = h.kinds();
    assert!(
        k.contains(&"todo.updated".into())
            && k.contains(&"session.idle".into())
            && k.contains(&"session.turn.ended".into())
    );
    assert!(k.contains(&"session.context.loaded".into()));
    // Traces: one turn, two model calls, two tools.
    let sum = tracing::summarize(&h.state.tracer.session_spans(&sid));
    assert_eq!(sum[0].model_calls, 2);
    assert_eq!(sum[0].tool_calls, 2);
}

#[tokio::test]
async fn steering_skips_unstarted_calls_and_queue_runs_next() {
    let h = harness("steer", 100_000);
    // `list` is allowed; `web_fetch` asks, which holds the turn while the person types.
    let sid = h.session(vec![PermissionRule {
        action: "list".into(),
        resource: "*".into(),
        effect: "allow".into(),
    }]);
    h.reply(calls(&[
        ("a", "web_fetch", json!({ "url": "https://example.test/" })),
        ("b", "list", json!({ "path": "" })),
    ]));
    h.push(|body| {
        let msgs = body["messages"].as_array().unwrap();
        let tool_texts: Vec<&str> = msgs
            .iter()
            .filter(|m| m["role"] == "tool")
            .map(|m| m["content"].as_str().unwrap())
            .collect();
        assert!(
            tool_texts
                .iter()
                .any(|t| t.contains("Skipped: the person sent a new message")),
            "{tool_texts:?}"
        );
        assert_eq!(
            msgs.last().unwrap()["content"],
            "Actually, use the docs folder"
        );
        text("ok, re-planned")
    });
    h.reply(text("queued turn done"));
    submit(
        &h.state,
        h.io.clone(),
        &sid,
        "List files".into(),
        Delivery::Prompt,
    )
    .unwrap();
    let mut req = None;
    for _ in 0..300 {
        if let Some(r) = h.state.permissions.list().first() {
            req = Some(r.id.clone());
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(
        submit(
            &h.state,
            h.io.clone(),
            &sid,
            "Actually, use the docs folder".into(),
            Delivery::Steer
        )
        .unwrap(),
        SubmitOutcome::Steered
    );
    assert_eq!(
        submit(
            &h.state,
            h.io.clone(),
            &sid,
            "Then summarize".into(),
            Delivery::Queue
        )
        .unwrap(),
        SubmitOutcome::Queued
    );
    let inbox = h.state.pending_inbox(&sid);
    assert_eq!(inbox["steer"].as_array().unwrap().len(), 1);
    assert_eq!(inbox["queue"].as_array().unwrap().len(), 1);
    h.state.permissions.reply(
        &req.unwrap(),
        PermissionDecision {
            decision: "reject".into(),
            message: None,
        },
    );
    h.wait_idle(&sid).await;
    let msgs = h.state.store.list_messages(&sid);
    let users: Vec<(&str, Option<&str>)> = msgs
        .iter()
        .filter(|m| m.role == "user")
        .map(|m| (m.text.as_str(), m.delivery.as_deref()))
        .collect();
    assert_eq!(
        users,
        vec![
            ("List files", Some("prompt")),
            ("Actually, use the docs folder", Some("steer")),
            ("Then summarize", Some("queue"))
        ]
    );
    assert_eq!(msgs.last().unwrap().text, "queued turn done");
    assert!(
        msgs.iter()
            .any(|m| m.status.as_deref() == Some("skipped")
                && m.tool_call_id.as_deref() == Some("b"))
    );
}

#[tokio::test]
async fn interrupt_answers_every_open_call_and_returns_queued_text() {
    let h = harness("interrupt", 100_000);
    // No permission rules: `shell` asks, so the turn waits on the person.
    let sid = h.session(vec![]);
    h.reply(calls(&[
        ("x", "shell", json!({ "command": "echo hi" })),
        ("y", "list", json!({})),
    ]));
    submit(&h.state, h.io.clone(), &sid, "run".into(), Delivery::Prompt).unwrap();
    for _ in 0..200 {
        if !h.state.permissions.list().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    submit(
        &h.state,
        h.io.clone(),
        &sid,
        "later".into(),
        Delivery::Queue,
    )
    .unwrap();
    let (interrupted, returned) = h.state.interrupt(&sid);
    assert!(interrupted);
    assert_eq!(returned, vec!["later".to_string()]);
    h.wait_idle(&sid).await;
    let msgs = h.state.store.list_messages(&sid);
    let tool_ids: Vec<&str> = msgs
        .iter()
        .filter(|m| m.role == "tool")
        .filter_map(|m| m.tool_call_id.as_deref())
        .collect();
    assert_eq!(
        tool_ids,
        vec!["x", "y"],
        "both calls have a result, so the next request is valid"
    );
    assert_eq!(msgs.last().unwrap().text, "Stopped.");
    // A new turn works afterwards (history sanitized).
    h.reply(text("fresh"));
    submit(
        &h.state,
        h.io.clone(),
        &sid,
        "again".into(),
        Delivery::Prompt,
    )
    .unwrap();
    h.wait_idle(&sid).await;
    assert_eq!(
        h.state.store.list_messages(&sid).last().unwrap().text,
        "fresh"
    );
}

#[tokio::test]
async fn two_verification_failures_roll_back_and_raise_the_decision_gate() {
    let h = harness("gate", 100_000);
    let sid = h.session(allow_all());
    std::fs::write(h.ws.join("a.json"), "{\"v\": 1}").unwrap();
    std::fs::write(h.ws.join("b.json"), "{\"v\": 1}").unwrap();
    h.reply(calls(&[
        ("r", "read", json!({ "path": "a.json" })),
        ("rb", "read", json!({ "path": "b.json" })),
        (
            "w1",
            "edit",
            json!({ "path": "a.json", "target": "1", "replacement": "2" }),
        ),
    ]));
    h.reply(calls(&[(
        "w2",
        "write",
        json!({ "path": "b.json", "content": "{\"v\": " }),
    )]));
    h.reply(calls(&[(
        "w3",
        "edit",
        json!({ "path": "b.json", "target": "{\"v\": 1}", "replacement": "{v: 2" }),
    )]));
    submit(
        &h.state,
        h.io.clone(),
        &sid,
        "bump versions".into(),
        Delivery::Prompt,
    )
    .unwrap();
    // Wait for the decision gate and choose "stop".
    let mut qid = None;
    for _ in 0..300 {
        if let Some(q) = h.state.questions.list(Some(&sid)).first() {
            qid = Some(q.id.clone());
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let qid = qid.expect("decision gate raised");
    let q = h.state.questions.list(Some(&sid))[0].clone();
    assert!(q.title.contains("failed the verification check twice"));
    assert!(
        q.fields[0]["options"][0]["label"]
            .as_str()
            .unwrap()
            .ends_with("(Recommended)")
    );
    // a.json was committed earlier in the turn and is rolled back with it.
    assert_eq!(
        std::fs::read_to_string(h.ws.join("a.json")).unwrap(),
        "{\"v\": 1}"
    );
    let mut ans = serde_json::Map::new();
    ans.insert("answer".into(), json!(["stop"]));
    h.state
        .questions
        .reply(&qid, questions::QuestionAnswer::Answered(ans));
    h.wait_idle(&sid).await;
    assert_eq!(
        std::fs::read_to_string(h.ws.join("b.json")).unwrap(),
        "{\"v\": 1}"
    );
    assert!(h.kinds().contains(&"session.execution.failed".into()));
    assert!(
        std::fs::read_dir(h.ws.join(".random/crashpad"))
            .unwrap()
            .count()
            >= 2
    );
}

#[tokio::test]
async fn background_summary_is_prepared_early_and_adopted_at_the_limit() {
    // Small window so a few messages cross 65 % and then 85 % (the system prompt, with its tool list, is ~1,900
    // tokens of it).
    let h = harness("compact", 2_850);
    let sid = h.session(allow_all());
    for i in 0..6 {
        h.state.store.append_message(
            &sid,
            "user",
            format!("old request {i} {}", "x".repeat(300)),
            None,
            None,
        );
        h.state.store.append_message(
            &sid,
            "assistant",
            format!("old answer {i} {}", "y".repeat(300)),
            None,
            None,
        );
    }
    // Answers by request kind: the background summary request vs the agent's own steps.
    let step = Arc::new(Mutex::new(0usize));
    for _ in 0..4 {
        let step = step.clone();
        h.push(move |body| {
            let sys = body["messages"][0]["content"].as_str().unwrap_or("");
            if sys.contains("## Objective") {
                return text("## Objective\nKeep going\n## Next steps\n1. finish");
            }
            let mut n = step.lock().unwrap();
            *n += 1;
            if *n == 1 {
                return json!({ "choices": [{ "message": { "content": "", "tool_calls": [{ "id": "l", "type": "function", "function": { "name": "list", "arguments": "{}" } }] } }], "usage": { "prompt_tokens": 2500, "completion_tokens": 5 } });
            }
            let msgs = body["messages"].as_array().unwrap();
            assert!(msgs[1]["content"].as_str().unwrap().contains("<checkpoint>"), "summary is in the request");
            assert!(!msgs.iter().any(|m| m["content"].as_str().is_some_and(|c| c.contains("old request 0"))), "old turns left the request");
            text("continued")
        });
    }
    submit(
        &h.state,
        h.io.clone(),
        &sid,
        "new work".into(),
        Delivery::Prompt,
    )
    .unwrap();
    h.wait_idle(&sid).await;
    let msgs = h.state.store.list_messages(&sid);
    assert!(msgs.iter().any(|m| m.role == "summary"));
    assert_eq!(msgs.last().unwrap().text, "continued");
    assert!(h.kinds().contains(&"session.compaction.prepared".into()));
    assert_eq!(
        h.state.store.get_session(&sid).unwrap().usage.compactions,
        1
    );
    // The full history is still there for the screen.
    assert!(msgs.iter().any(|m| m.text.starts_with("old request 0")));
}

#[tokio::test]
async fn overflow_error_compacts_and_retries_once() {
    let h = harness("overflow", 100_000);
    let sid = h.session(allow_all());
    for i in 0..4 {
        h.state.store.append_message(
            &sid,
            "user",
            format!("q{i} {}", "z".repeat(200)),
            None,
            None,
        );
        h.state
            .store
            .append_message(&sid, "assistant", format!("a{i}"), None, None);
    }
    h.reply(json!({ "__error": "Model returned 400: {\"error\":{\"code\":\"context_length_exceeded\"}}" }));
    h.reply(text("## Objective\nx"));
    h.reply(text("after retry"));
    submit(&h.state, h.io.clone(), &sid, "go".into(), Delivery::Prompt).unwrap();
    h.wait_idle(&sid).await;
    assert_eq!(
        h.state.store.list_messages(&sid).last().unwrap().text,
        "after retry"
    );
}

#[tokio::test]
async fn subagent_gets_zero_parent_history_and_read_only_tools() {
    let h = harness("sub", 100_000);
    std::fs::create_dir_all(h.ws.join("src")).unwrap();
    std::fs::write(h.ws.join("src/main.rs"), "fn main() {}\n").unwrap();
    let sid = h.session(allow_all());
    h.state.store.append_message(
        &sid,
        "user",
        "SECRET_OLD_PARENT_CHAT_HISTORY_12345".into(),
        None,
        None,
    );
    h.reply(calls(&[("s1", "spawn_subagent", json!({ "role": "research", "instructions": "Find the entry point.", "files": ["src/main.rs"] }))]));
    h.push(|body| {
        let s = body.to_string();
        assert!(
            !s.contains("SECRET_OLD_PARENT_CHAT_HISTORY_12345"),
            "parent history leaked"
        );
        let msgs = body["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 2);
        let names: Vec<&str> = body["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["function"]["name"].as_str().unwrap())
            .collect();
        assert!(
            names.contains(&"read")
                && !names.contains(&"write")
                && !names.contains(&"shell")
                && !names.contains(&"spawn_subagent")
        );
        text("REPORT: src/main.rs defines fn main().")
    });
    h.push(|body| {
        let last_tool = body["messages"]
            .as_array()
            .unwrap()
            .iter()
            .rev()
            .find(|m| m["role"] == "tool")
            .unwrap();
        assert!(last_tool["content"].as_str().unwrap().contains("REPORT"));
        text("Parent done")
    });
    submit(
        &h.state,
        h.io.clone(),
        &sid,
        "Delegate".into(),
        Delivery::Prompt,
    )
    .unwrap();
    h.wait_idle(&sid).await;
    assert_eq!(
        h.state.store.list_messages(&sid).last().unwrap().text,
        "Parent done"
    );
    assert_eq!(h.state.store.list_subagents(&sid).len(), 1);
    assert_eq!(
        h.state.store.list_sessions(None).len(),
        1,
        "subagents stay out of the session list"
    );
}

#[tokio::test]
async fn mutation_worker_sees_only_the_payload_and_its_change_is_verified() {
    let h = harness("mutation", 100_000);
    let src = "use std::fmt;\n\n/// Adds.\npub fn add(a: i32, b: i32) -> i32 {\n    a + b\n}\n\npub fn keep() -> i32 { 1 }\n";
    std::fs::write(h.ws.join("lib.rs"), src).unwrap();
    let sid = h.session(allow_all());
    h.state.store.append_message(
        &sid,
        "user",
        "PARENT_CONTEXT_MUST_NOT_LEAK".into(),
        None,
        None,
    );
    h.reply(calls(&[("m", "spawn_subagent", json!({ "mode": "mutation", "role": "fixer", "instructions": "Use checked addition and return 0 on overflow.", "target_path": "lib.rs", "target_symbol": "add" }))]));
    h.push(|body| {
        let s = body.to_string();
        assert!(!s.contains("PARENT_CONTEXT_MUST_NOT_LEAK"));
        assert!(body["tools"].is_null(), "the worker has no tools");
        let payload: Value = serde_json::from_str(body["messages"][1]["content"].as_str().unwrap()).unwrap();
        assert_eq!(payload["target"]["symbol"], "add");
        assert!(payload["slice"].as_str().unwrap().contains("a + b"));
        assert!(!payload["slice"].as_str().unwrap().contains("keep"));
        assert!(payload["schema"]["imports"][0].as_str().unwrap().contains("use std::fmt"));
        text("```rust\n/// Adds.\npub fn add(a: i32, b: i32) -> i32 {\n    a.checked_add(b).unwrap_or(0)\n}\n```")
    });
    h.reply(text("Applied."));
    submit(
        &h.state,
        h.io.clone(),
        &sid,
        "Make add safe".into(),
        Delivery::Prompt,
    )
    .unwrap();
    h.wait_idle(&sid).await;
    let out = std::fs::read_to_string(h.ws.join("lib.rs")).unwrap();
    assert!(out.contains("checked_add") && out.contains("pub fn keep()"));
    let tool = h
        .state
        .store
        .list_messages(&sid)
        .into_iter()
        .find(|m| m.role == "tool")
        .unwrap();
    assert!(tool.text.contains("zero-context mutation"), "{}", tool.text);
}

/// A mutation subagent's write obeys the session's rules: a deny on that file keeps it untouched
/// (a blanket "deny edit" already makes the session read-only; a path rule did not stop the worker).
#[tokio::test]
async fn mutation_worker_cannot_write_when_edits_are_denied() {
    let h = harness("mutation-deny", 100_000);
    let src = "pub fn add(a: i32, b: i32) -> i32 {\n    a + b\n}\n";
    std::fs::write(h.ws.join("lib.rs"), src).unwrap();
    let mut rules = allow_all();
    rules.push(PermissionRule {
        action: "edit".into(),
        resource: "lib.rs".into(),
        effect: "deny".into(),
    });
    let sid = h.session(rules);
    h.reply(calls(&[("m", "spawn_subagent", json!({ "mode": "mutation", "role": "fixer", "instructions": "Use checked addition.", "target_path": "lib.rs", "target_symbol": "add" }))]));
    h.reply(text(
        "```rust\npub fn add(a: i32, b: i32) -> i32 {\n    a.checked_add(b).unwrap_or(0)\n}\n```",
    ));
    h.reply(text("Could not apply."));
    submit(
        &h.state,
        h.io.clone(),
        &sid,
        "Make add safe".into(),
        Delivery::Prompt,
    )
    .unwrap();
    h.wait_idle(&sid).await;
    assert_eq!(std::fs::read_to_string(h.ws.join("lib.rs")).unwrap(), src);
    let tool = h
        .state
        .store
        .list_messages(&sid)
        .into_iter()
        .find(|m| m.role == "tool")
        .unwrap();
    assert!(tool.text.contains("Permission refused"), "{}", tool.text);
}

/// `read` never returns more than its cap, and refuses files too large to open whole.
#[tokio::test]
async fn read_is_capped_for_long_and_huge_files() {
    let h = harness("read-caps", 100_000);
    let line = "x".repeat(300);
    std::fs::write(h.ws.join("long.txt"), format!("{line}\n").repeat(1500)).unwrap();
    let huge = std::fs::File::create(h.ws.join("huge.log")).unwrap();
    huge.set_len(super::super::tools::READ_FILE_LIMIT + 1)
        .unwrap();
    let sid = h.session(allow_all());
    h.reply(calls(&[
        ("r1", "read", json!({ "path": "long.txt" })),
        ("r2", "read", json!({ "path": "huge.log" })),
    ]));
    h.reply(text("ok"));
    submit(
        &h.state,
        h.io.clone(),
        &sid,
        "read them".into(),
        Delivery::Prompt,
    )
    .unwrap();
    h.wait_idle(&sid).await;
    let tools: Vec<String> = h
        .state
        .store
        .list_messages(&sid)
        .into_iter()
        .filter(|m| m.role == "tool")
        .map(|m| m.text)
        .collect();
    assert!(tools[0].len() < super::super::tools::READ_OUTPUT_LIMIT + 1024);
    assert!(
        tools[0].contains("read more with startLine="),
        "{}",
        &tools[0][tools[0].len() - 200..]
    );
    assert!(tools[1].contains("too large to read whole"), "{}", tools[1]);
}

#[tokio::test]
async fn memory_tool_saves_and_next_turn_sees_the_index() {
    let h = harness("memory", 100_000);
    let sid = h.session(allow_all());
    h.reply(calls(&[("mm", "memory", json!({ "action": "save", "scope": "project", "name": "test-runner", "description": "Project uses vitest", "type": "project", "content": "Run tests with npx vitest run." }))]));
    h.reply(text("Saved."));
    h.push(|body| {
        assert!(
            body["messages"][0]["content"]
                .as_str()
                .unwrap()
                .contains("[Test Runner](test-runner.md) — Project uses vitest")
        );
        text("I remember.")
    });
    submit(
        &h.state,
        h.io.clone(),
        &sid,
        "Remember how to test".into(),
        Delivery::Prompt,
    )
    .unwrap();
    h.wait_idle(&sid).await;
    submit(
        &h.state,
        h.io.clone(),
        &sid,
        "How do we test?".into(),
        Delivery::Prompt,
    )
    .unwrap();
    h.wait_idle(&sid).await;
    assert_eq!(
        h.state.store.list_messages(&sid).last().unwrap().text,
        "I remember."
    );
    // Secrets are refused.
    h.reply(calls(&[(
        "ms",
        "memory",
        json!({ "action": "save", "name": "k", "content": "token: abcdefgh123456789" }),
    )]));
    h.reply(text("ok"));
    submit(
        &h.state,
        h.io.clone(),
        &sid,
        "save key".into(),
        Delivery::Prompt,
    )
    .unwrap();
    h.wait_idle(&sid).await;
    assert!(
        h.state
            .store
            .list_messages(&sid)
            .iter()
            .any(|m| m.text.contains("looks like a secret"))
    );
}

#[tokio::test]
async fn plan_agent_is_read_only() {
    let h = harness("plan", 100_000);
    let sid = h
        .state
        .store
        .create_session(
            h.ws.to_string_lossy().into(),
            Some("plan".into()),
            None,
            allow_all(),
        )
        .id;
    h.push(|body| {
        let names: Vec<&str> = body["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["function"]["name"].as_str().unwrap())
            .collect();
        assert!(!names.contains(&"write") && !names.contains(&"edit") && !names.contains(&"shell"));
        text("Here is the plan.")
    });
    submit(
        &h.state,
        h.io.clone(),
        &sid,
        "plan it".into(),
        Delivery::Prompt,
    )
    .unwrap();
    h.wait_idle(&sid).await;
    assert_eq!(h.bodies.lock().unwrap().len(), 1);
}

#[test]
fn symbol_slices_for_brace_and_indent_languages() {
    let ts = "import x from 'y';\n\nexport function greet(name: string) {\n  if (name) { return `hi ${name}`; }\n  return 'hi';\n}\nconst other = 1;\n";
    let (s, e, slice) = symbol_slice(ts, "greet", "ts").unwrap();
    assert_eq!((s, e), (3, 6));
    assert!(slice.ends_with('}'));
    let py = "import os\n\ndef f(a):\n    if a:\n        return 1\n\n    return 2\n\ndef g():\n    pass\n";
    let (s, e, _) = symbol_slice(py, "f", "py").unwrap();
    assert_eq!((s, e), (3, 7));
    assert!(symbol_slice(ts, "missing", "ts").is_none());
    assert_eq!(
        extract_code_block("x\n```ts\nconst a = 1;\n```\ny").unwrap(),
        "const a = 1;"
    );
}

/// Streams the scripted reply's text to the sink in small pieces (like an SSE provider), then returns it whole.
fn streaming(h: &mut Harness, fail_first: Option<&'static str>) {
    let (b, sc) = (h.bodies.clone(), h.script.clone());
    let failures = Arc::new(Mutex::new(fail_first));
    h.io.stream = Some(Arc::new(move |_ep, body: Value, sink: DeltaSink| {
        b.lock().unwrap().push(body.clone());
        let fail = failures.lock().unwrap().take();
        let next = if fail.is_some() {
            None
        } else {
            sc.lock().unwrap().pop_front()
        };
        Box::pin(async move {
            if let Some(err) = fail {
                sink(Delta {
                    text: "partial ".into(),
                    reasoning: String::new(),
                });
                return Err(err.to_string());
            }
            let mut f = next.ok_or("script exhausted")?;
            let v = f(&body);
            let resp =
                serde_json::from_value::<ChatCompletionResponse>(v).map_err(|e| e.to_string())?;
            let text = resp.choices[0].message.content.clone().unwrap_or_default();
            for piece in text.as_bytes().chunks(3) {
                tokio::time::sleep(Duration::from_millis(15)).await;
                if !sink(Delta {
                    text: String::from_utf8_lossy(piece).into(),
                    reasoning: String::new(),
                }) {
                    return Err("Interrupted by user.".into());
                }
            }
            Ok(resp)
        })
    }));
}

fn deltas(h: &Harness) -> Vec<Value> {
    h.events
        .lock()
        .unwrap()
        .iter()
        .filter(|(k, _)| k == "message.delta")
        .map(|(_, d)| d.clone())
        .collect()
}

#[tokio::test]
async fn streams_reply_text_before_the_final_message() {
    let mut h = harness("stream", 100_000);
    streaming(&mut h, None);
    let sid = h.session(allow_all());
    h.reply(text("Hello streaming world"));
    submit(&h.state, h.io.clone(), &sid, "hi".into(), Delivery::Prompt).unwrap();
    h.wait_idle(&sid).await;
    let ds = deltas(&h);
    assert!(
        ds.len() >= 2,
        "expected several batched deltas, got {}",
        ds.len()
    );
    let joined: String = ds
        .iter()
        .map(|d| d["text"].as_str().unwrap_or(""))
        .collect();
    assert_eq!(joined, "Hello streaming world");
    let id = ds[0]["streamId"].as_str().unwrap().to_string();
    assert!(ds.iter().all(|d| d["streamId"] == json!(id)));
    // The finished message comes after the last delta.
    let kinds = h.kinds();
    let last_delta = kinds.iter().rposition(|k| k == "message.delta").unwrap();
    let final_msg = kinds.iter().rposition(|k| k == "message.updated").unwrap();
    assert!(final_msg > last_delta);
    assert_eq!(
        h.state.store.list_messages(&sid).last().unwrap().text,
        "Hello streaming world"
    );
    assert_eq!(h.bodies.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn retried_stream_resets_what_the_failed_attempt_showed() {
    let mut h = harness("stream-retry", 100_000);
    streaming(&mut h, Some("Model returned 503 Service Unavailable: busy"));
    let sid = h.session(allow_all());
    h.reply(text("Second try"));
    submit(&h.state, h.io.clone(), &sid, "hi".into(), Delivery::Prompt).unwrap();
    for _ in 0..400 {
        if !h.state.is_running(&sid) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let ds = deltas(&h);
    let first = ds[0]["streamId"].clone();
    assert_eq!(ds[0]["text"], "partial ");
    assert!(
        ds.iter()
            .any(|d| d["streamId"] == first && d["reset"] == json!(true))
    );
    let later: String = ds
        .iter()
        .filter(|d| d["streamId"] != first)
        .map(|d| d["text"].as_str().unwrap_or(""))
        .collect();
    assert_eq!(later, "Second try");
    assert_eq!(
        h.state.store.list_messages(&sid).last().unwrap().text,
        "Second try"
    );
}

/// A model stream that goes silent: counted as failed after the idle limit (not hanging the turn), and Stop works
/// while it is silent.
#[tokio::test]
async fn a_silent_model_stream_is_caught_and_stop_works_during_it() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    async fn silent_server() -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    return;
                };
                tokio::spawn(async move {
                    let mut buf = [0u8; 8192];
                    let _ = sock.read(&mut buf).await;
                    let first = "data: {\"choices\":[{\"delta\":{\"content\":\"Hel\"}}]}\n\n";
                    let head = "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n";
                    let _ = sock.write_all(head.as_bytes()).await;
                    let _ = sock
                        .write_all(format!("{:x}\r\n{first}\r\n", first.len()).as_bytes())
                        .await;
                    // Then nothing, for a long time.
                    tokio::time::sleep(Duration::from_secs(60)).await;
                });
            }
        });
        addr
    }
    STREAM_IDLE_SECS.store(2, Ordering::Relaxed);
    let (_, stream) = http_transports().unwrap();
    let endpoint = ProviderEndpoint {
        base_url: silent_server().await,
        api_key: String::new(),
        model_id: "m".into(),
        kind: Default::default(),
    };
    let body = json!({ "model": "m", "messages": [{ "role": "user", "content": "hi" }] });
    let got = Arc::new(Mutex::new(String::new()));
    let g = got.clone();
    let started = std::time::Instant::now();
    let err = stream(
        endpoint.clone(),
        body.clone(),
        Arc::new(move |d: Delta| {
            g.lock().unwrap().push_str(&d.text);
            true
        }),
    )
    .await
    .unwrap_err();
    assert!(err.contains("stopped sending for 2 s"), "{err}");
    assert!(retryable(&err));
    assert_eq!(*got.lock().unwrap(), "Hel");
    assert!(started.elapsed() < Duration::from_secs(8));
    // Stop while silent: ends within a second or two.
    STREAM_IDLE_SECS.store(120, Ordering::Relaxed);
    let stopped = Arc::new(AtomicBool::new(false));
    let s2 = stopped.clone();
    let stopper = stopped.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(1500)).await;
        stopper.store(true, Ordering::SeqCst);
    });
    let started = std::time::Instant::now();
    let err = stream(
        endpoint,
        body,
        Arc::new(move |_d: Delta| !s2.load(Ordering::SeqCst)),
    )
    .await
    .unwrap_err();
    assert_eq!(err, "Interrupted by user.");
    assert!(started.elapsed() < Duration::from_secs(5));
}

/// A "No folder" chat: the person asks for a project folder; the agent moves the chat there and its next edit
/// lands in the new folder, with checkpoints kept there too.
#[tokio::test]
async fn use_folder_moves_the_chat_and_later_edits_go_there() {
    let h = harness("use-folder", 100_000);
    let sid = h.session(allow_all());
    let target = h.root.join("projects").join("my-app");
    h.reply(calls(&[(
        "f",
        "use_folder",
        json!({ "path": target.to_string_lossy() }),
    )]));
    h.reply(calls(&[(
        "w",
        "write",
        json!({ "path": "README.md", "content": "# my-app\n" }),
    )]));
    h.reply(text("Set up my-app."));
    submit(
        &h.state,
        h.io.clone(),
        &sid,
        "make me a project folder my-app".into(),
        Delivery::Prompt,
    )
    .unwrap();
    h.wait_idle(&sid).await;
    assert_eq!(
        h.state.store.get_session(&sid).unwrap().directory,
        target.to_string_lossy()
    );
    assert_eq!(
        std::fs::read_to_string(target.join("README.md")).unwrap(),
        "# my-app\n"
    );
    assert!(
        !h.ws.join("README.md").exists(),
        "the old folder is left alone"
    );
    assert!(h.kinds().contains(&"session.moved".into()));
    // The engine's own change record for the new folder (not a git repository) shows the new file.
    let changes = h.state.txn.session_changes(&target, &sid);
    assert_eq!(changes.len(), 1);
    assert_eq!(changes[0].0, "README.md");
}

#[test]
fn use_folder_refuses_unsafe_targets() {
    let home = std::env::temp_dir().join(format!("random-home-{}", std::process::id()));
    std::fs::create_dir_all(&home).unwrap();
    assert!(super::super::tools::chat_folder_target(&home, "relative/path", true).is_err());
    assert!(super::super::tools::chat_folder_target(&home, "~", true).is_err());
    assert!(super::super::tools::chat_folder_target(&home, "/", true).is_err());
    assert!(super::super::tools::chat_folder_target(&home, "~/a/../../etc", true).is_err());
    assert!(super::super::tools::chat_folder_target(&home, "~/gone", false).is_err());
    let made = super::super::tools::chat_folder_target(&home, "~/Projects/x", true).unwrap();
    assert!(made.is_dir() && made.ends_with("Projects/x"));
    std::fs::remove_dir_all(&home).ok();
}

/// Full self-check loop inside a chat turn: edit a page, start it with `server`, inspect phone + desktop with `look`,
/// and stop the server.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn agent_edits_page_starts_server_and_looks() {
    if crate::native_engine::look::find_browser().is_none() {
        eprintln!("no Chrome-family browser: skipped");
        return;
    }
    let h = harness("page-server-look", 100_000);
    std::fs::write(
        h.ws.join("index.html"),
        "<!doctype html><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Portal</title><h1>Old heading</h1><button>Continue</button>",
    )
    .unwrap();
    let sid = h.session(allow_all());

    h.reply(calls(&[(
        "c1",
        "edit",
        json!({
            "path": "index.html",
            "target": "<h1>Old heading</h1>",
            "replacement": "<h1>Updated live heading</h1>"
        }),
    )]));
    h.reply(calls(&[(
        "c2",
        "server",
        json!({
            "action": "add",
            "name": "site",
            "command": "python3 -m http.server $PORT --bind 127.0.0.1",
            "port": 18765
        }),
    )]));
    h.reply(calls(&[(
        "c3",
        "server",
        json!({ "action": "start", "name": "site" }),
    )]));
    h.push(|body| {
        let msgs = body["messages"].as_array().unwrap();
        let last_tool = msgs
            .iter()
            .rev()
            .find(|m| m["role"] == "tool")
            .and_then(|m| m["content"].as_str())
            .unwrap_or("");
        let url = crate::devservers::url_in_log(last_tool)
            .map(|(u, _)| u)
            .unwrap_or_else(|| panic!("no server url in tool output: {last_tool}"));
        calls(&[(
            "c4",
            "look",
            json!({ "url": url, "widths": ["phone", "desktop"] }),
        )])
    });
    h.push(|body| {
        let msgs = body["messages"].as_array().unwrap();
        let look_report = msgs
            .iter()
            .rev()
            .find(|m| m["role"] == "tool")
            .and_then(|m| m["content"].as_str())
            .unwrap_or("");
        assert!(
            look_report.contains("Updated live heading"),
            "{look_report}"
        );
        assert!(
            look_report.contains("## phone (390×844) — \"Portal\""),
            "{look_report}"
        );
        assert!(
            look_report.contains("## desktop (1280×800) — \"Portal\""),
            "{look_report}"
        );
        assert!(look_report.contains("Problems: none"), "{look_report}");
        calls(&[("c5", "server", json!({ "action": "stop", "name": "site" }))])
    });
    h.reply(text("Updated the heading and checked phone and desktop."));

    let end = run_turn(
        h.state.clone(),
        h.io.clone(),
        sid.clone(),
        "Change the heading and verify it in the browser.".into(),
        Delivery::Prompt,
        None,
        20,
        0,
        None,
    )
    .await;
    assert_eq!(end, TurnEnd::Completed);
    crate::native_engine::look::shutdown().await;
    let history = h.state.store.list_messages(&sid);
    assert!(
        history
            .last()
            .unwrap()
            .text
            .contains("checked phone and desktop")
    );
}

#[test]
fn context_usage_reuses_cached_system_prompt_buckets() {
    let h = harness("ctx-cache", 128_000);
    std::fs::write(h.ws.join("CLAUDE.md"), "# Rules\nKeep it steady.\n").unwrap();
    let sid = h.session(allow_all());
    let first = context_usage(&h.state, &h.io.cfg_path, &sid).unwrap();
    let second = context_usage(&h.state, &h.io.cfg_path, &sid).unwrap();
    assert_eq!(first["buckets"], second["buckets"]);
    assert_eq!(
        h.state.prompt_buckets.lock().unwrap().len(),
        1,
        "cached once per (directory, agent)"
    );
}
