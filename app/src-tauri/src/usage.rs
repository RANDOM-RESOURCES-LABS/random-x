//! Your proxy's usage log on this computer (`usage.jsonl` / `usage-*.jsonl`, one JSON object per model call,
//! written by the proxy's logger and read by the status line too). Only counts leave here: time, which model and
//! provider, success, tokens, and the provider's own "requests / tokens left" when it reported them. No prompts,
//! keys or answers are in the log.

use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

/// Read at most this much from the end of each log (newest calls are at the end).
const TAIL_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyCall {
    /// Milliseconds since 1970.
    pub at: f64,
    pub model: String,
    pub alias: Option<String>,
    pub provider: Option<String>,
    pub ok: bool,
    pub input: u64,
    pub output: u64,
    pub requests_left: Option<u64>,
    pub tokens_left: Option<u64>,
}

#[derive(Deserialize)]
struct Line {
    ts: f64,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    alias: Option<String>,
    #[serde(default)]
    provider: Option<String>,
    #[serde(default)]
    ok: Option<bool>,
    #[serde(default, rename = "in")]
    input: Option<f64>,
    #[serde(default)]
    out: Option<f64>,
    #[serde(default)]
    rl_req: Option<f64>,
    #[serde(default)]
    rl_tok: Option<f64>,
}

fn count(v: Option<f64>) -> Option<u64> {
    v.filter(|n| n.is_finite() && *n >= 0.0).map(|n| n as u64)
}

/// One log line, or None when it is not a call record (blank, cut off, other shape).
pub fn parse_line(text: &str) -> Option<ProxyCall> {
    let l: Line = serde_json::from_str(text.trim()).ok()?;
    if !l.ts.is_finite() || l.ts <= 0.0 {
        return None;
    }
    Some(ProxyCall {
        at: l.ts * 1000.0,
        model: l.model.unwrap_or_default(),
        alias: l.alias.filter(|s| !s.is_empty()),
        provider: l.provider.filter(|s| !s.is_empty()),
        ok: l.ok.unwrap_or(false),
        input: count(l.input).unwrap_or(0),
        output: count(l.out).unwrap_or(0),
        requests_left: count(l.rl_req),
        tokens_left: count(l.rl_tok),
    })
}

/// Calls at or after `since_ms` from one log (reading only its last part).
pub fn read_log(path: &Path, since_ms: f64) -> Vec<ProxyCall> {
    let Ok(mut f) = std::fs::File::open(path) else {
        return Vec::new();
    };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let mut skip_first = false;
    if len > TAIL_BYTES {
        if f.seek(SeekFrom::Start(len - TAIL_BYTES)).is_err() {
            return Vec::new();
        }
        skip_first = true; // probably a cut line
    }
    let mut out = Vec::new();
    let reader = BufReader::new(f.by_ref());
    for (i, line) in reader.lines().enumerate() {
        let Ok(line) = line else { continue };
        if i == 0 && skip_first {
            continue;
        }
        if let Some(c) = parse_line(&line).filter(|c| c.at >= since_ms) {
            out.push(c);
        }
    }
    out
}

fn resolve_log_dir(dir: &str) -> Option<PathBuf> {
    let trimmed = dir.trim();
    if trimmed.is_empty() {
        return None;
    }
    let expanded = if let Some(rest) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix("~\\"))
    {
        crate::engine::home_dir()?.join(rest)
    } else {
        PathBuf::from(trimmed)
    };
    let canon = std::fs::canonicalize(&expanded).ok()?;
    if canon.is_dir() { Some(canon) } else { None }
}

/// The proxy logs on this computer: `usage.jsonl` and `usage-*.jsonl` directly inside `dir`.
pub fn log_files(dir: &Path) -> Vec<PathBuf> {
    let Ok(canon_dir) = std::fs::canonicalize(dir) else {
        return Vec::new();
    };
    if !canon_dir.is_dir() {
        return Vec::new();
    }
    let Ok(rd) = std::fs::read_dir(&canon_dir) else {
        return Vec::new();
    };
    let mut files: Vec<PathBuf> = rd
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| {
            let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
            name == "usage.jsonl" || (name.starts_with("usage-") && name.ends_with(".jsonl"))
        })
        .filter_map(|p| {
            let canon = std::fs::canonicalize(&p).ok()?;
            if canon.starts_with(&canon_dir) && canon.is_file() {
                Some(canon)
            } else {
                None
            }
        })
        .collect();
    files.sort();
    files
}

fn newest_log_mtime(dir: &Path) -> Option<std::time::SystemTime> {
    log_files(dir)
        .into_iter()
        .filter_map(|p| std::fs::metadata(p).ok()?.modified().ok())
        .max()
}

/// Auto-detect a proxy usage log directory under `home` or `xdg_state` (env overrides first, then
/// standard state/config `usage` folders and direct hidden dot-folders under `home`).
pub fn detect_proxy_log_dir_in(home: &Path, xdg_state: Option<&Path>) -> Option<PathBuf> {
    for var in [
        "RANDOM_PROXY_LOG_DIR",
        "PROXY_USAGE_LOG_DIR",
        "OPENAI_PROXY_LOG_DIR",
    ] {
        if let Ok(val) = std::env::var(var)
            && !val.trim().is_empty()
            && let Some(resolved) = resolve_log_dir(&val)
            && !log_files(&resolved).is_empty()
        {
            return Some(resolved);
        }
    }

    let mut candidates = Vec::new();
    if let Some(s) = xdg_state {
        candidates.push(s.join("random").join("usage"));
        candidates.push(s.join("opencode").join("usage"));
    }
    candidates.push(
        home.join(".local")
            .join("state")
            .join("random")
            .join("usage"),
    );
    candidates.push(
        home.join(".local")
            .join("state")
            .join("opencode")
            .join("usage"),
    );
    candidates.push(home.join(".random").join("usage"));
    candidates.push(home.join(".config").join("opencode").join("usage"));

    if let Ok(rd) = std::fs::read_dir(home) {
        for entry in rd.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if !name.starts_with('.')
                || matches!(
                    name.as_str(),
                    ".Trash"
                        | ".cache"
                        | ".npm"
                        | ".cargo"
                        | ".rustup"
                        | ".git"
                        | ".ssh"
                        | ".gnupg"
                        | ".local"
                        | ".config"
                )
            {
                continue;
            }
            candidates.push(path.clone());
            candidates.push(path.join("logs"));
            candidates.push(path.join("usage"));
        }
    }

    candidates
        .into_iter()
        .filter_map(|cand| {
            let canon = std::fs::canonicalize(&cand).ok()?;
            let mtime = newest_log_mtime(&canon)?;
            Some((mtime, canon))
        })
        .max_by_key(|(mtime, _)| *mtime)
        .map(|(_, path)| path)
}

pub fn detect_proxy_log_dir() -> Option<PathBuf> {
    let home = crate::engine::home_dir()?;
    let xdg = std::env::var_os("XDG_STATE_HOME").map(PathBuf::from);
    detect_proxy_log_dir_in(&home, xdg.as_deref())
}

/// Every proxy call since `since_ms` in `dir` (or auto-detected when `dir` is empty), oldest first.
#[tauri::command(async)]
pub fn proxy_usage(since_ms: f64, dir: String) -> Vec<ProxyCall> {
    let base = if dir.trim().is_empty() {
        detect_proxy_log_dir()
    } else {
        resolve_log_dir(&dir)
    };
    let Some(base) = base else {
        return Vec::new();
    };
    let mut all: Vec<ProxyCall> = log_files(&base)
        .iter()
        .flat_map(|p| read_log(p, since_ms))
        .collect();
    all.sort_by(|a, b| a.at.total_cmp(&b.at));
    all
}

/// Returns the auto-detected proxy usage log folder on this computer, if any.
#[tauri::command(async)]
pub fn proxy_usage_detected_dir() -> Option<String> {
    detect_proxy_log_dir().map(|p| p.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn reads_a_full_record() {
        let c = parse_line(r#"{"ts": 1796941679.5, "alias": "nvidia-mistral", "model": "mistralai/m", "provider": "nvidia_nim", "ok": true, "in": 7776, "out": 594, "rl_req": 2399, "rl_tok": 999797, "error": null}"#).unwrap();
        assert_eq!(c.at, 1796941679500.0);
        assert_eq!(c.alias.as_deref(), Some("nvidia-mistral"));
        assert_eq!(c.provider.as_deref(), Some("nvidia_nim"));
        assert!(c.ok);
        assert_eq!((c.input, c.output), (7776, 594));
        assert_eq!((c.requests_left, c.tokens_left), (Some(2399), Some(999797)));
    }

    #[test]
    fn reads_old_records_without_provider_or_limits() {
        let c = parse_line(r#"{"ts": 1795892254.1, "alias": null, "model": "nvidia/nemotron", "ok": false, "in": 1, "out": 2, "error": "x"}"#).unwrap();
        assert_eq!(c.provider, None);
        assert_eq!(c.alias, None);
        assert!(!c.ok);
        assert_eq!(c.requests_left, None);
    }

    #[test]
    fn skips_lines_that_are_not_records() {
        for bad in [
            "",
            "not json",
            "{\"model\": \"x\"}",
            "{\"ts\": -1}",
            "{\"ts\": \"soon\"}",
            "{\"ts\": 1, \"in\": -5}",
        ] {
            let c = parse_line(bad);
            if let Some(c) = c {
                assert_eq!(c.input, 0, "negative counts become 0: {bad}");
            }
        }
        assert!(parse_line("{\"ts\": -1}").is_none());
        assert!(parse_line("half {\"ts\": 1").is_none());
    }

    #[test]
    fn reads_only_recent_calls_from_logs_in_the_folder() {
        let dir = std::env::temp_dir().join(format!("random-usage-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut f = std::fs::File::create(dir.join("usage-forge.jsonl")).unwrap();
        writeln!(f, r#"{{"ts": 100, "model": "a", "ok": true}}"#).unwrap();
        writeln!(f, "garbage").unwrap();
        writeln!(f, r#"{{"ts": 200, "model": "b", "ok": true}}"#).unwrap();
        std::fs::write(dir.join("proxy.log"), "{\"ts\": 300}").unwrap();
        std::fs::write(dir.join("usage.jsonl"), "{\"ts\": 250, \"model\": \"c\"}\n").unwrap();
        let files = log_files(&dir);
        assert_eq!(files.len(), 2);
        let calls: Vec<String> = files
            .iter()
            .flat_map(|p| read_log(p, 150_000.0))
            .map(|c| c.model)
            .collect();
        assert_eq!(calls, vec!["b", "c"]);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn missing_logs_give_nothing() {
        assert!(read_log(Path::new("/nonexistent/usage.jsonl"), 0.0).is_empty());
        assert!(log_files(Path::new("/nonexistent")).is_empty());
    }

    #[test]
    fn empty_or_missing_dir_returns_empty() {
        assert!(resolve_log_dir("").is_none());
        assert!(resolve_log_dir("   ").is_none());
        assert!(proxy_usage(0.0, "/nonexistent/random-usage-dir".into()).is_empty());
    }

    #[test]
    fn auto_detects_most_recent_usage_log_dir_in_home() {
        let home = std::env::temp_dir().join(format!("random-usage-detect-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let logs = home.join(".myproxy").join("logs");
        std::fs::create_dir_all(&logs).unwrap();
        std::fs::write(
            logs.join("usage.jsonl"),
            "{\"ts\": 100, \"model\": \"x\"}\n",
        )
        .unwrap();

        let detected = detect_proxy_log_dir_in(&home, None).unwrap();
        assert_eq!(detected, std::fs::canonicalize(&logs).unwrap());

        let _ = std::fs::remove_dir_all(&home);
    }
}
