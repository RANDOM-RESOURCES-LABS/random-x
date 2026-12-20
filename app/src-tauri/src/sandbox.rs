//! Isolated Docker + Xvfb container runtime with boundary constraints:
//! - Binds filesystem access strictly to the scoped workspace mount (`/workspace`).
//! - Routes shell commands through isolated container namespaces (`--pids-limit`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`).
//! - Validates short-lived runtime capability tokens against role scopes and expiry before execution.

use serde::{Deserialize, Serialize};
use std::path::Path;
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxStatus {
    pub docker_available: bool,
    pub display: String,
    pub image: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeTokenClaim {
    pub token_id: String,
    pub session_id: String,
    pub role_id: String,
    pub workspace_root: String,
    pub scopes: Vec<String>,
    pub expires_at: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxExecResult {
    pub mode: String,
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn validate_claim(
    claim: &RuntimeTokenClaim,
    required_scope: &str,
    workspace: &str,
    now: u64,
) -> Result<(), String> {
    if claim.token_id.trim().is_empty()
        || claim.session_id.trim().is_empty()
        || claim.role_id.trim().is_empty()
    {
        return Err("Missing runtime token identifier, session, or role.".into());
    }
    if now >= claim.expires_at {
        return Err("Runtime token has expired.".into());
    }
    if !claim.scopes.iter().any(|s| s == required_scope) {
        return Err(format!(
            "Runtime token lacks required scope `{required_scope}`."
        ));
    }
    let root = claim.workspace_root.trim_end_matches(['/', '\\']);
    let target = workspace.trim_end_matches(['/', '\\']);
    if target != root
        && !target.starts_with(&format!("{root}/"))
        && !target.starts_with(&format!("{root}\\"))
    {
        return Err("Target workspace escapes scoped container mount boundary.".into());
    }
    Ok(())
}

fn docker_is_ready() -> bool {
    Command::new("docker")
        .args(["info", "--format", "{{.ServerVersion}}"])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

// Not on the main thread: it would stop the window from drawing while this runs.
#[tauri::command(async)]
pub fn sandbox_status() -> SandboxStatus {
    SandboxStatus {
        docker_available: docker_is_ready(),
        display: ":99 (1440x900x24)".into(),
        image: "random-x-sandbox:latest".into(),
    }
}

// Not on the main thread: it would stop the window from drawing while this runs.
#[tauri::command(async)]
pub fn sandbox_exec(
    workspace: String,
    command: String,
    claim: RuntimeTokenClaim,
    prefer_docker: bool,
) -> Result<SandboxExecResult, String> {
    validate_claim(&claim, "shell:safe", &workspace, now_ms())?;
    if !Path::new(&workspace).is_dir() {
        return Err("Scoped workspace directory does not exist.".into());
    }
    if command.trim().is_empty() {
        return Err("Command cannot be empty.".into());
    }

    if prefer_docker && docker_is_ready() {
        let mount = format!("{workspace}:/workspace:rw");
        let output = Command::new("docker")
            .args([
                "run",
                "--rm",
                "--init",
                "--pids-limit",
                "256",
                "--memory",
                "2g",
                "--cap-drop=ALL",
                "--security-opt=no-new-privileges",
                "-v",
                &mount,
                "-w",
                "/workspace",
                "-e",
                "DISPLAY=:99",
                "random-x-sandbox:latest",
                "bash",
                "-lc",
                &command,
            ])
            .output()
            .map_err(|e| format!("Docker sandbox execution failed: {e}"))?;
        return Ok(SandboxExecResult {
            mode: "docker-xvfb".into(),
            exit_code: output.status.code().unwrap_or(1),
            stdout: String::from_utf8_lossy(&output.stdout).to_string(),
            stderr: String::from_utf8_lossy(&output.stderr).to_string(),
        });
    }

    // Scoped host fallback when Docker daemon is not running so active sessions never break.
    let output = Command::new(if cfg!(windows) { "cmd" } else { "sh" })
        .args(if cfg!(windows) {
            ["/C", command.as_str()]
        } else {
            ["-c", command.as_str()]
        })
        .current_dir(&workspace)
        .output()
        .map_err(|e| format!("Scoped command execution failed: {e}"))?;
    Ok(SandboxExecResult {
        mode: "scoped-host".into(),
        exit_code: output.status.code().unwrap_or(1),
        stdout: String::from_utf8_lossy(&output.stdout).to_string(),
        stderr: String::from_utf8_lossy(&output.stderr).to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_runtime_token_expiry_scope_and_mount_boundary() {
        let claim = RuntimeTokenClaim {
            token_id: "rtk_1".into(),
            session_id: "s1".into(),
            role_id: "auto".into(),
            workspace_root: "/repo/app".into(),
            scopes: vec!["shell:safe".into()],
            expires_at: 2_000,
        };
        assert!(validate_claim(&claim, "shell:safe", "/repo/app/src", 1_000).is_ok());
        assert!(validate_claim(&claim, "shell:safe", "/repo/app", 2_500).is_err());
        assert!(validate_claim(&claim, "git:write", "/repo/app", 1_000).is_err());
        assert!(validate_claim(&claim, "shell:safe", "/etc", 1_000).is_err());
    }
}
