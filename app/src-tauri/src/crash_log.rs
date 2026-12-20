//! Crash log: when the app stops on an error, what happened is written to `~/.random/logs/crash-<time>.log`
//! (message, where, the call stack, the version) before it closes, so a crash can be looked into afterwards. Errors
//! in the window's own code go to `~/.random/logs/app.log` (kept under 1 MB). On the next start the app says once
//! that it closed unexpectedly and where the report is.

use serde::Serialize;
use std::io::Write;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

const APP_LOG_LIMIT: u64 = 1024 * 1024;

fn logs_dir() -> PathBuf {
    crate::engine::home_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join(".random")
        .join("logs")
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// The text of one crash report.
pub fn crash_report(message: &str, location: &str, backtrace: &str, at_ms: u64) -> String {
    format!(
        "random {} ({} {}) closed on an error\ntime (ms since 1970): {at_ms}\nwhere: {location}\nerror: {message}\n\ncall stack:\n{backtrace}\n",
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS,
        std::env::consts::ARCH,
    )
}

/// Install once at start, before anything else runs. Keeps the default hook (it prints to the terminal too).
pub fn install() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let message = info
            .payload()
            .downcast_ref::<&str>()
            .map(|s| s.to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "unknown error".into());
        let location = info
            .location()
            .map(|l| format!("{}:{}", l.file(), l.line()))
            .unwrap_or_default();
        let at = now_ms();
        let backtrace = std::backtrace::Backtrace::force_capture().to_string();
        let dir = logs_dir();
        if std::fs::create_dir_all(&dir).is_ok() {
            let _ = std::fs::write(
                dir.join(format!("crash-{at}.log")),
                crash_report(&message, &location, &backtrace, at),
            );
        }
        previous(info);
    }));
}

/// Append one line to `app.log`, starting a new file (the old one kept as `app.log.1`) past 1 MB.
pub fn append_app_log(line: &str) {
    let dir = logs_dir();
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let path = dir.join("app.log");
    if std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0) > APP_LOG_LIMIT {
        let _ = std::fs::rename(&path, dir.join("app.log.1"));
    }
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
    {
        let clean: String = line.chars().filter(|c| *c != '\r').take(8000).collect();
        let _ = writeln!(f, "{} {}", now_ms(), clean.replace('\n', " ⏎ "));
    }
}

/// An error in the window's code (uncaught error or rejected promise).
#[tauri::command(async)]
pub fn log_frontend_error(message: String, source: Option<String>) {
    append_app_log(&format!(
        "[window] {}{}",
        message,
        source.map(|s| format!(" ({s})")).unwrap_or_default()
    ));
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LastCrash {
    pub path: String,
    pub at: u64,
    pub error: String,
}

/// The newest crash report the person has not been told about yet (and mark it told).
#[tauri::command(async)]
pub fn last_crash() -> Option<LastCrash> {
    newest_untold(&logs_dir())
}

pub fn newest_untold(dir: &std::path::Path) -> Option<LastCrash> {
    let seen_file = dir.join(".crash-seen");
    let seen: u64 = std::fs::read_to_string(&seen_file)
        .ok()
        .and_then(|s| s.trim().parse().ok())
        .unwrap_or(0);
    let newest = std::fs::read_dir(dir)
        .ok()?
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            let at: u64 = name
                .strip_prefix("crash-")?
                .strip_suffix(".log")?
                .parse()
                .ok()?;
            Some((at, e.path()))
        })
        .max_by_key(|(at, _)| *at)?;
    if newest.0 <= seen {
        return None;
    }
    let _ = std::fs::write(&seen_file, newest.0.to_string());
    let text = std::fs::read_to_string(&newest.1).unwrap_or_default();
    let error = text
        .lines()
        .find_map(|l| l.strip_prefix("error: "))
        .unwrap_or("")
        .chars()
        .take(300)
        .collect();
    Some(LastCrash {
        path: newest.1.to_string_lossy().to_string(),
        at: newest.0,
        error,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_a_crash_once_and_says_what_failed() {
        let dir = std::env::temp_dir().join(format!("random-crash-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        assert!(newest_untold(&dir).is_none());
        std::fs::write(
            dir.join("crash-100.log"),
            crash_report("old", "a.rs:1", "", 100),
        )
        .unwrap();
        std::fs::write(
            dir.join("crash-200.log"),
            crash_report("there is no reactor running", "src/x.rs:9", "frames", 200),
        )
        .unwrap();
        let c = newest_untold(&dir).unwrap();
        assert_eq!(c.at, 200);
        assert_eq!(c.error, "there is no reactor running");
        assert!(c.path.ends_with("crash-200.log"));
        // Told once.
        assert!(newest_untold(&dir).is_none());
        let report = crash_report("boom", "src/y.rs:3", "stack", 5);
        assert!(report.contains(env!("CARGO_PKG_VERSION")) && report.contains("where: src/y.rs:3"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
