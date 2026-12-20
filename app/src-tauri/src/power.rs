//! Native desktop power management (Keep Awake while a session works) and app/engine update status check.

use serde::Serialize;
use std::process::{Child, Command};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};

static KEEP_AWAKE_CHILD: OnceLock<Mutex<Option<Child>>> = OnceLock::new();
static TRAY_ENABLED: AtomicBool = AtomicBool::new(true);

pub fn tray_enabled() -> bool {
    TRAY_ENABLED.load(Ordering::Relaxed)
}

#[tauri::command]
pub fn power_set_tray_enabled(enabled: bool) -> bool {
    TRAY_ENABLED.store(enabled, Ordering::Relaxed);
    enabled
}

fn child_slot() -> &'static Mutex<Option<Child>> {
    KEEP_AWAKE_CHILD.get_or_init(|| Mutex::new(None))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    pub current_version: String,
    pub opencode_installed: String,
    pub platform: String,
    pub channel: String,
    pub status_text: String,
    pub latest_version: Option<String>,
    pub update_available: bool,
    pub release_url: Option<String>,
}

fn spawn_keep_awake_guard() -> Result<Option<Child>, String> {
    #[cfg(target_os = "macos")]
    {
        let pid = std::process::id().to_string();
        let child = Command::new("caffeinate")
            .args(["-i", "-w", &pid])
            .spawn()
            .map_err(|e| format!("Could not start caffeinate: {e}"))?;
        Ok(Some(child))
    }

    #[cfg(target_os = "windows")]
    {
        let ps = "Add-Type -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint esFlags);' -Name Power -Namespace Random; \
                  while ($true) { [Random.Power]::SetThreadExecutionState(0x80000001) | Out-Null; Start-Sleep -Seconds 30 }";
        let child = Command::new("powershell")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-WindowStyle",
                "Hidden",
                "-Command",
                ps,
            ])
            .spawn()
            .map_err(|e| format!("Could not start Windows keep-awake guard: {e}"))?;
        Ok(Some(child))
    }

    #[cfg(target_os = "linux")]
    {
        match Command::new("systemd-inhibit")
            .args([
                "--what=idle",
                "--who=random",
                "--why=Agent session working",
                "sleep",
                "86400",
            ])
            .spawn()
        {
            Ok(child) => Ok(Some(child)),
            Err(_) => Ok(None),
        }
    }
}

/// Prevent idle system sleep while any session is actively working; release immediately when idle.
#[tauri::command]
pub fn power_set_keep_awake(enabled: bool) -> Result<bool, String> {
    let mut guard = child_slot()
        .lock()
        .map_err(|_| "Keep-awake lock poisoned.".to_string())?;
    if !enabled {
        if let Some(mut child) = guard.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        return Ok(false);
    }
    if let Some(ref mut existing) = *guard {
        if matches!(existing.try_wait(), Ok(None)) {
            return Ok(true);
        }
        *guard = None;
    }
    match spawn_keep_awake_guard()? {
        Some(child) => {
            *guard = Some(child);
            Ok(true)
        }
        None => Ok(false),
    }
}

fn parse_semver_parts(raw: &str) -> Vec<u64> {
    let cleaned = raw
        .trim()
        .trim_start_matches("app-v")
        .trim_start_matches('v');
    let core = cleaned.split(['-', '+']).next().unwrap_or("");
    core.split('.')
        .filter_map(|p| p.parse::<u64>().ok())
        .collect()
}

pub fn is_newer_version(current: &str, latest_tag: &str) -> bool {
    let cur = parse_semver_parts(current);
    let lat = parse_semver_parts(latest_tag);
    if cur.is_empty() || lat.is_empty() {
        return false;
    }
    let len = cur.len().max(lat.len());
    for i in 0..len {
        let c = *cur.get(i).unwrap_or(&0);
        let l = *lat.get(i).unwrap_or(&0);
        if l > c {
            return true;
        }
        if l < c {
            return false;
        }
    }
    false
}

/// Inspect current app version, installed OpenCode CLI version, and latest GitHub release (D35/D36).
#[tauri::command]
pub async fn app_check_updates(
    app: tauri::AppHandle,
    github_token: Option<String>,
) -> UpdateStatus {
    let current_version = app.package_info().version.to_string();
    let opencode_installed = Command::new("opencode")
        .arg("--version")
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "not found on PATH".into());
    let mut status_text = format!("random v{current_version} · engine {opencode_installed}");
    let mut latest_version: Option<String> = None;
    let mut update_available = false;
    let mut release_url: Option<String> = None;

    if let Ok(http) = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(5))
        .build()
    {
        let mut req = http
            .get("https://api.github.com/repos/RANDOM-RESOURCES-LABS/random-x/releases/latest")
            .header("User-Agent", format!("random-x/{current_version}"))
            .header("Accept", "application/vnd.github+json");
        if let Some(tok) = github_token
            .as_deref()
            .map(str::trim)
            .filter(|t| !t.is_empty())
        {
            req = req.bearer_auth(tok);
        }
        if let Ok(resp) = req.send().await
            && resp.status().is_success()
            && let Ok(json) = resp.json::<serde_json::Value>().await
            && let Some(tag) = json.get("tag_name").and_then(|v| v.as_str())
        {
            let clean = tag
                .trim()
                .trim_start_matches("app-v")
                .trim_start_matches('v');
            if is_newer_version(&current_version, tag) {
                update_available = true;
                latest_version = Some(clean.to_string());
                release_url = json
                    .get("html_url")
                    .and_then(|v| v.as_str())
                    .map(String::from);
                status_text = format!("random v{clean} is out (you have v{current_version})");
            }
        }
    }

    UpdateStatus {
        current_version,
        opencode_installed,
        platform: std::env::consts::OS.into(),
        channel: "stable".into(),
        status_text,
        latest_version,
        update_available,
        release_url,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disabling_keep_awake_when_inactive_is_idempotent() {
        assert!(!power_set_keep_awake(false).unwrap());
    }

    #[test]
    fn compares_semver_release_tags() {
        assert!(is_newer_version("0.2.0", "app-v0.2.1"));
        assert!(is_newer_version("0.2.0", "v0.3.0"));
        assert!(!is_newer_version("0.2.0", "app-v0.2.0"));
        assert!(!is_newer_version("0.2.1", "app-v0.2.0"));
    }
}
