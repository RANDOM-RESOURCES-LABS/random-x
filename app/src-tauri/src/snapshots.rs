//! Pre-mutation git-backed workspace snapshots stored under `refs/random-snapshots/<session>/<ts>`
//! without dirtying `git log` or moving `HEAD`, plus one-click restore.

use serde::Serialize;
use std::path::Path;
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSnapshot {
    pub id: String,
    pub ref_name: String,
    pub commit: String,
    pub created_at: u64,
}

fn sanitize_id(raw: &str) -> String {
    let clean: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .take(48)
        .collect();
    if clean.is_empty() {
        "session".into()
    } else {
        clean
    }
}

fn git_out(directory: &str, args: &[&str]) -> Result<String, String> {
    let out = Command::new("git")
        .arg("-C")
        .arg(directory)
        .args(args)
        .output()
        .map_err(|e| format!("Could not run git: {e}"))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

#[tauri::command(async)]
pub fn workspace_snapshot_create(
    directory: String,
    session_id: String,
) -> Result<WorkspaceSnapshot, String> {
    if !Path::new(&directory).is_dir() {
        return Err("Workspace directory does not exist.".into());
    }
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let sid = sanitize_id(&session_id);
    // `git stash create` produces a dangling commit object capturing working+staged state without modifying working tree.
    let stash_oid = git_out(&directory, &["stash", "create", "random-pre-mutation"])?;
    let commit = if stash_oid.is_empty() {
        git_out(&directory, &["rev-parse", "HEAD"])?
    } else {
        stash_oid
    };
    let id = format!("{sid}-{ts}");
    let ref_name = format!("refs/random-snapshots/{sid}/{ts}");
    git_out(&directory, &["update-ref", &ref_name, &commit])?;
    Ok(WorkspaceSnapshot {
        id,
        ref_name,
        commit,
        created_at: ts * 1000,
    })
}

#[tauri::command(async)]
pub fn workspace_snapshot_restore(directory: String, commit: String) -> Result<String, String> {
    if !commit.chars().all(|c| c.is_ascii_hexdigit()) || commit.len() < 7 || commit.len() > 64 {
        return Err("Invalid snapshot commit hash.".into());
    }
    git_out(&directory, &["checkout", &commit, "--", "."])?;
    Ok(format!("Restored workspace files from snapshot {commit}."))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_snapshot_session_ids() {
        assert_eq!(sanitize_id("sess/123..abc"), "sess-123--abc");
        assert_eq!(sanitize_id(""), "session");
    }
}
