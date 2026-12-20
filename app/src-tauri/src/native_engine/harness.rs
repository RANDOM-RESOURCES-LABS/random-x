//! Tools that used to come from the OpenCode plugins (`eg-harness`, `design-shots`), now built into the engine
//! so the desktop app needs no plugin runtime:
//! - `symbols`: find definitions through the engine's code index (no file dumps).
//! - `artifact_write` / `artifact_patch`: versioned artifacts in `.random/artifacts/<id>.json` (the Artifacts tab).
//! - `highlight_region` / `point_to_coordinate`: on-screen annotations for the person (2FA, confirmations).
//! - `session_peers` / `session_message` / `session_report`: talk to other sessions in the same project folder;
//!   the message is really delivered to the other session (steered into its turn, or starting one).
//! - `design_shots`: screenshot a page at phone, tablet and desktop widths with layout checks, using a bundled
//!   Node script and Playwright's Chromium (installed on first use into `~/.random/runtime`).

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

use super::tools::{ToolCtx, ToolOutcome};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactVersion {
    pub version: u32,
    pub content: String,
    pub summary: String,
    pub created_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactRecord {
    pub id: String,
    pub title: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_path: Option<String>,
    pub versions: Vec<ArtifactVersion>,
}

pub const ARTIFACT_KINDS: &[&str] = &["html", "svg", "markdown", "code", "diff", "screenshot"];

fn safe_id(raw: &str) -> String {
    let s: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '-'
            }
        })
        .take(64)
        .collect();
    let s = s.trim_matches('-').to_string();
    if s.is_empty() {
        format!("item-{}", super::store::now_ms())
    } else {
        s
    }
}

fn func(name: &str, description: &str, parameters: Value) -> Value {
    json!({ "type": "function", "function": { "name": name, "description": description, "parameters": parameters } })
}

pub fn schemas() -> Vec<Value> {
    vec![
        func(
            "symbols",
            "Find where functions, classes, types and other symbols are defined (name or path fragment). Returns file:line and the definition line only.",
            json!({
                "type": "object",
                "properties": { "query": { "type": "string" }, "limit": { "type": "integer", "minimum": 1, "maximum": 100 } },
                "required": ["query"]
            }),
        ),
        func(
            "artifact_write",
            "Create or update a versioned artifact shown in the person's Artifacts tab (a page, diagram, document or code they can preview, compare between versions and apply to a file).",
            json!({
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "title": { "type": "string" },
                    "kind": { "type": "string", "enum": ARTIFACT_KINDS },
                    "content": { "type": "string" },
                    "target_path": { "type": "string", "description": "Workspace file the person can apply it to." },
                    "summary": { "type": "string" }
                },
                "required": ["id", "title", "kind", "content"]
            }),
        ),
        func(
            "artifact_patch",
            "Change part of the newest version of an artifact (exact text replacement) as a new version.",
            json!({
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "target": { "type": "string" },
                    "replacement": { "type": "string" },
                    "summary": { "type": "string" }
                },
                "required": ["id", "target", "replacement"]
            }),
        ),
        func(
            "highlight_region",
            "Draw a labelled box on the person's screen (for something they must look at or do, like a 2FA code). Does not wait.",
            json!({
                "type": "object",
                "properties": {
                    "x": { "type": "number" }, "y": { "type": "number" }, "width": { "type": "number" }, "height": { "type": "number" },
                    "label": { "type": "string" }, "step": { "type": "integer" }
                },
                "required": ["x", "y", "width", "height", "label"]
            }),
        ),
        func(
            "point_to_coordinate",
            "Point at a spot on the person's screen with a label. Does not wait.",
            json!({
                "type": "object",
                "properties": { "x": { "type": "number" }, "y": { "type": "number" }, "label": { "type": "string" } },
                "required": ["x", "y", "label"]
            }),
        ),
        func(
            "session_peers",
            "List the other sessions working in this same project folder (id, title, whether busy) and recent messages between them.",
            json!({
                "type": "object", "properties": {}
            }),
        ),
        func(
            "session_message",
            "Send a message or an instruction to another session in this project folder. It reaches that session's agent at its next step (or starts a turn).",
            json!({
                "type": "object",
                "properties": {
                    "to_session": { "type": "string" },
                    "text": { "type": "string" },
                    "kind": { "type": "string", "enum": ["message", "instruction"] }
                },
                "required": ["to_session", "text"]
            }),
        ),
        func(
            "session_report",
            "Report back to the session that gave you an instruction (done, blocked or progress).",
            json!({
                "type": "object",
                "properties": {
                    "to_session": { "type": "string" },
                    "summary": { "type": "string" },
                    "status": { "type": "string", "enum": ["done", "blocked", "progress"] }
                },
                "required": ["to_session", "summary"]
            }),
        ),
        func(
            "design_shots",
            "Screenshot a web page at phone (375), tablet (768) and desktop (1440) widths and check sideways scrolling, console errors, failed requests, images without alt text and small tap targets. The images are shown to you. Start the dev server first; file:// paths work too.",
            json!({
                "type": "object",
                "properties": {
                    "url": { "type": "string" },
                    "label": { "type": "string" },
                    "widths": { "type": "array", "items": { "type": "integer", "minimum": 320, "maximum": 2560 } },
                    "color_scheme": { "type": "string", "enum": ["light", "dark"] },
                    "reduced_motion": { "type": "boolean" }
                },
                "required": ["url"]
            }),
        ),
    ]
}

pub const NAMES: &[&str] = &[
    "symbols",
    "artifact_write",
    "artifact_patch",
    "highlight_region",
    "point_to_coordinate",
    "session_peers",
    "session_message",
    "session_report",
    "design_shots",
];

/// Tools that change nothing (allowed by default, available to read-only agents).
pub const READ_ONLY: &[&str] = &[
    "symbols",
    "session_peers",
    "highlight_region",
    "point_to_coordinate",
];

fn artifact_path(ws: &Path, id: &str) -> PathBuf {
    ws.join(".random")
        .join("artifacts")
        .join(format!("{}.json", safe_id(id)))
}

pub fn read_artifact(ws: &Path, id: &str) -> Option<ArtifactRecord> {
    serde_json::from_str(&std::fs::read_to_string(artifact_path(ws, id)).ok()?).ok()
}

pub fn write_artifact(
    ws: &Path,
    id: &str,
    title: &str,
    kind: &str,
    content: &str,
    target: Option<&str>,
    summary: Option<&str>,
) -> Result<ArtifactRecord, String> {
    if !ARTIFACT_KINDS.contains(&kind) {
        return Err(format!("kind must be one of {}", ARTIFACT_KINDS.join(", ")));
    }
    let path = artifact_path(ws, id);
    std::fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
    let mut rec = read_artifact(ws, id).unwrap_or(ArtifactRecord {
        id: safe_id(id),
        title: title.into(),
        kind: kind.into(),
        target_path: None,
        versions: Vec::new(),
    });
    let next = rec.versions.last().map(|v| v.version).unwrap_or(0) + 1;
    rec.title = title.into();
    rec.kind = kind.into();
    if let Some(t) = target.filter(|t| !t.trim().is_empty()) {
        rec.target_path = Some(t.into());
    }
    rec.versions.push(ArtifactVersion {
        version: next,
        content: content.into(),
        summary: summary
            .map(String::from)
            .unwrap_or_else(|| format!("v{next}")),
        created_at: super::store::now_ms(),
    });
    // Keep the newest 30 versions.
    let excess = rec.versions.len().saturating_sub(30);
    rec.versions.drain(0..excess);
    std::fs::write(
        &path,
        serde_json::to_string_pretty(&rec).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    Ok(rec)
}

fn peer_envelope(kind: &str, from_id: &str, from_title: &str, text: &str) -> String {
    let header = match kind {
        "instruction" => format!("[Peer Session Instruction from \"{from_title}\" ({from_id})]"),
        "report" => format!("[Peer Session Report from \"{from_title}\" ({from_id})]"),
        _ => format!("[Peer Session Message from \"{from_title}\" ({from_id})]"),
    };
    let footer = if kind == "instruction" {
        format!("\n\nWhen finished, report back to session `{from_id}` using `session_report`.")
    } else {
        String::new()
    };
    format!("{header}\n{}{footer}", text.trim())
}

fn same_project(a: &str, b: &str) -> bool {
    let c = |p: &str| std::fs::canonicalize(p).unwrap_or_else(|_| PathBuf::from(p));
    c(a) == c(b)
}

fn record_mesh(ws: &Path, rec: Value) {
    let path = ws.join(".random").join("mesh").join("events.json");
    let _ = std::fs::create_dir_all(path.parent().unwrap());
    let mut list: Vec<Value> = std::fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    list.insert(0, rec);
    list.truncate(50);
    let _ = std::fs::write(
        &path,
        serde_json::to_string_pretty(&list).unwrap_or_default(),
    );
}

async fn deliver_to_peer(
    ctx: &ToolCtx,
    to: &str,
    kind: &str,
    text: &str,
    status: Option<&str>,
) -> Result<ToolOutcome, String> {
    let state = &ctx.state;
    let me = state
        .store
        .get_session(&ctx.session_id)
        .ok_or("This session is gone.")?;
    let target = state
        .store
        .get_session(to)
        .ok_or_else(|| format!("No session {to}."))?;
    if target.id == me.id {
        return Err("That is this session.".into());
    }
    if !same_project(&me.directory, &target.directory) {
        return Err("Sessions can only message sessions in the same project folder.".into());
    }
    let io = ctx
        .io
        .clone()
        .ok_or("Messaging other sessions needs the desktop engine.")?;
    let envelope = peer_envelope(kind, &me.id, &me.title, text);
    let outcome = super::loop_runner::submit_with_files(
        state,
        io,
        &target.id,
        envelope,
        super::loop_runner::Delivery::Prompt,
        None,
    )?;
    record_mesh(
        &ctx.workspace,
        json!({
            "id": format!("mesh-{}", super::store::now_ms()),
            "at": super::store::now_ms(),
            "projectDir": me.directory,
            "machineId": "local",
            "fromSessionId": me.id,
            "fromTitle": me.title,
            "toSessionId": target.id,
            "toTitle": target.title,
            "kind": kind,
            "status": status,
            "delivery": "steer",
            "text": text,
        }),
    );
    (ctx.emit)("mesh.updated", &me.id, json!({ "to": target.id }));
    Ok(ToolOutcome::ok(format!(
        "Delivered to \"{}\" ({}): {}.",
        target.title,
        target.id,
        match outcome {
            super::loop_runner::SubmitOutcome::Started => "it started a turn",
            super::loop_runner::SubmitOutcome::Steered => "it will read it at its next step",
            super::loop_runner::SubmitOutcome::Queued => "it is queued after its current turn",
        }
    )))
}

/// The runtime folder for `design_shots` (Playwright library + browser check).
pub fn runtime_dir(home: &Path) -> PathBuf {
    home.join(".random").join("runtime")
}

async fn design_shots(ctx: &ToolCtx, args: &Value) -> Result<ToolOutcome, String> {
    let url = args
        .get("url")
        .and_then(|v| v.as_str())
        .ok_or("Missing `url`.")?;
    if !(url.starts_with("http://") || url.starts_with("https://") || url.starts_with("file://")) {
        return Err("The address must start with http://, https:// or file://.".into());
    }
    if url.starts_with("http") {
        let policy = ctx
            .state
            .gateway
            .policy_for(&ctx.workspace, ctx.is_subagent);
        ctx.state.gateway.check_url(&ctx.session_id, &policy, url)?;
    }
    let script = super::prompt::bundled_dir()
        .map(|b| b.join("tools").join("design-shots.mjs"))
        .filter(|p| p.is_file())
        .ok_or("The screenshot tool is missing from this installation.")?;
    let runtime = runtime_dir(ctx.state.gateway.home());
    let path_env = super::augmented_path();
    if !runtime
        .join("node_modules")
        .join("playwright-core")
        .is_dir()
    {
        std::fs::create_dir_all(&runtime).map_err(|e| e.to_string())?;
        (ctx.emit)(
            "session.status",
            &ctx.session_id,
            json!({ "status": { "type": "busy", "message": "Installing the screenshot browser (first use)…" } }),
        );
        let out = tokio::process::Command::new("npm")
            .args(["install", "--no-audit", "--no-fund", "--prefix"])
            .arg(&runtime)
            .arg("playwright-core@1.65.2")
            .env("PATH", &path_env)
            .output()
            .await
            .map_err(|e| format!("Could not run npm (is Node.js installed?): {e}"))?;
        if !out.status.success() {
            return Err(format!(
                "Installing the screenshot library failed: {}",
                String::from_utf8_lossy(&out.stderr)
                    .chars()
                    .take(600)
                    .collect::<String>()
            ));
        }
    }
    let mut input = args.clone();
    input["project"] = json!(ctx.workspace.to_string_lossy());
    let mut child = tokio::process::Command::new("node");
    child
        .arg(&script)
        .arg(input.to_string())
        .env("PATH", &path_env)
        .env("RANDOM_RUNTIME", &runtime)
        .kill_on_drop(true);
    let out = tokio::time::timeout(std::time::Duration::from_secs(240), child.output())
        .await
        .map_err(|_| "Screenshots took longer than 4 minutes.".to_string())?
        .map_err(|e| format!("Could not run node: {e}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let result: Value = serde_json::from_str(stdout.trim()).map_err(|_| {
        format!(
            "The screenshot tool failed: {}",
            String::from_utf8_lossy(&out.stderr)
                .chars()
                .take(800)
                .collect::<String>()
        )
    })?;
    if let Some(e) = result.get("error").and_then(|e| e.as_str()) {
        return Err(e.to_string());
    }
    let text = result
        .get("text")
        .and_then(|t| t.as_str())
        .unwrap_or("")
        .to_string();
    let images: Vec<String> = result
        .get("images")
        .and_then(|i| i.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    Ok(ToolOutcome {
        text,
        ok: true,
        abort: None,
        images,
    })
}

/// Run one harness tool; `None` when the name is not a harness tool.
pub async fn run(ctx: &ToolCtx, name: &str, args: &Value) -> Option<Result<ToolOutcome, String>> {
    let s = |k: &str| {
        args.get(k)
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|v| !v.is_empty())
    };
    let ws = &ctx.workspace;
    Some(match name {
        "symbols" => {
            let q = s("query").unwrap_or("");
            let limit = args
                .get("limit")
                .and_then(|v| v.as_u64())
                .unwrap_or(30)
                .clamp(1, 100) as usize;
            ctx.state.code_index.update_workspace(ws);
            let hits = ctx.state.code_index.query(q, limit);
            if hits.is_empty() {
                Ok(ToolOutcome::ok(format!(
                    "No symbols match `{q}`. Try search for text."
                )))
            } else {
                let lines: Vec<String> = hits
                    .iter()
                    .map(|h| {
                        let line = std::fs::read_to_string(ws.join(&h.file))
                            .ok()
                            .and_then(|t| {
                                t.lines()
                                    .nth(h.line.saturating_sub(1))
                                    .map(|l| l.trim().chars().take(160).collect::<String>())
                            })
                            .unwrap_or_default();
                        format!("{}:{} [{}] {}", h.file, h.line, h.kind, line)
                    })
                    .collect();
                Ok(ToolOutcome::ok(lines.join("\n")))
            }
        }
        "artifact_write" => (|| {
            let rec = write_artifact(
                ws,
                s("id").ok_or("Missing `id`.")?,
                s("title").ok_or("Missing `title`.")?,
                s("kind").unwrap_or("markdown"),
                args.get("content")
                    .and_then(|v| v.as_str())
                    .ok_or("Missing `content`.")?,
                s("target_path"),
                s("summary"),
            )?;
            let v = rec.versions.last().map(|v| v.version).unwrap_or(1);
            (ctx.emit)(
                "artifact.updated",
                &ctx.session_id,
                json!({ "id": rec.id, "version": v }),
            );
            Ok(ToolOutcome::ok(format!(
                "Saved artifact {} (version {v}). The person sees it in the Artifacts tab.",
                rec.id
            )))
        })(),
        "artifact_patch" => (|| {
            let id = s("id").ok_or("Missing `id`.")?;
            let rec = read_artifact(ws, id).ok_or_else(|| format!("No artifact {id}."))?;
            let latest = rec
                .versions
                .last()
                .ok_or("That artifact has no versions.")?;
            let target = args
                .get("target")
                .and_then(|v| v.as_str())
                .ok_or("Missing `target`.")?;
            let replacement = args
                .get("replacement")
                .and_then(|v| v.as_str())
                .ok_or("Missing `replacement`.")?;
            if target.is_empty() || !latest.content.contains(target) {
                return Err("The target text is not in the newest version.".to_string());
            }
            let next = latest.content.replacen(target, replacement, 1);
            let rec = write_artifact(
                ws,
                id,
                &rec.title,
                &rec.kind,
                &next,
                rec.target_path.as_deref(),
                s("summary"),
            )?;
            let v = rec.versions.last().map(|v| v.version).unwrap_or(1);
            (ctx.emit)(
                "artifact.updated",
                &ctx.session_id,
                json!({ "id": rec.id, "version": v }),
            );
            Ok(ToolOutcome::ok(format!(
                "Patched artifact {} to version {v}.",
                rec.id
            )))
        })(),
        "highlight_region" | "point_to_coordinate" => {
            let num = |k: &str| args.get(k).and_then(|v| v.as_f64()).unwrap_or(0.0);
            let label = s("label").unwrap_or("Look here").to_string();
            let kind = if name == "highlight_region" {
                "region"
            } else {
                "point"
            };
            (ctx.emit)(
                "spatial.annotation",
                &ctx.session_id,
                json!({ "kind": kind, "x": num("x"), "y": num("y"), "width": num("width"), "height": num("height"), "label": label, "step": args.get("step") }),
            );
            Ok(ToolOutcome::ok(format!("Shown to the person: {label}")))
        }
        "session_peers" => {
            let me = ctx.state.store.get_session(&ctx.session_id);
            let dir = me.map(|m| m.directory).unwrap_or_default();
            let peers: Vec<String> = ctx
                .state
                .store
                .list_sessions(Some(false))
                .into_iter()
                .filter(|p| p.id != ctx.session_id && same_project(&p.directory, &dir))
                .take(30)
                .map(|p| {
                    format!(
                        "- {} \"{}\"{}",
                        p.id,
                        p.title,
                        if ctx.state.is_running(&p.id) {
                            " (working)"
                        } else {
                            ""
                        }
                    )
                })
                .collect();
            let mesh = std::fs::read_to_string(ws.join(".random").join("mesh").join("events.json"))
                .unwrap_or_default();
            let mut out = if peers.is_empty() {
                "No other sessions in this project folder.".to_string()
            } else {
                format!("Sessions in this project:\n{}", peers.join("\n"))
            };
            if !mesh.trim().is_empty() {
                out.push_str(&format!(
                    "\n\nRecent messages between sessions:\n{}",
                    mesh.chars().take(6000).collect::<String>()
                ));
            }
            Ok(ToolOutcome::ok(out))
        }
        "session_message" => match (s("to_session"), s("text")) {
            (Some(to), Some(text)) => {
                let kind = if s("kind") == Some("instruction") {
                    "instruction"
                } else {
                    "message"
                };
                deliver_to_peer(ctx, to, kind, text, None).await
            }
            _ => Err("Give `to_session` and `text`.".into()),
        },
        "session_report" => match (s("to_session"), s("summary")) {
            (Some(to), Some(summary)) => {
                deliver_to_peer(
                    ctx,
                    to,
                    "report",
                    summary,
                    Some(s("status").unwrap_or("done")),
                )
                .await
            }
            _ => Err("Give `to_session` and `summary`.".into()),
        },
        "design_shots" => design_shots(ctx, args).await,
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn artifacts_version_and_keep_their_target() {
        let ws = std::env::temp_dir().join(format!("random-artifacts-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&ws);
        std::fs::create_dir_all(&ws).unwrap();
        let a = write_artifact(
            &ws,
            "landing page",
            "Landing",
            "html",
            "<h1>A</h1>",
            Some("site/index.html"),
            None,
        )
        .unwrap();
        assert_eq!(a.id, "landing-page");
        assert_eq!(a.versions[0].summary, "v1");
        let b = write_artifact(
            &ws,
            "landing page",
            "Landing",
            "html",
            "<h1>B</h1>",
            None,
            Some("bigger title"),
        )
        .unwrap();
        assert_eq!(b.versions.len(), 2);
        assert_eq!(b.target_path.as_deref(), Some("site/index.html"));
        assert_eq!(
            read_artifact(&ws, "landing page").unwrap().versions[1].summary,
            "bigger title"
        );
        assert!(write_artifact(&ws, "x", "X", "exe", "", None, None).is_err());
        let _ = std::fs::remove_dir_all(&ws);
    }

    #[test]
    fn peer_envelopes_match_the_screen_format() {
        let e = peer_envelope("instruction", "nat_1", "API work", "Add tests");
        assert!(e.starts_with("[Peer Session Instruction from \"API work\" (nat_1)]\nAdd tests"));
        assert!(e.contains("session_report"));
        assert!(!peer_envelope("message", "a", "b", "hi").contains("report back"));
    }
}
