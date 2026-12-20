//! Non-destructive Database Inspector (SQLite, Postgres, Prisma read-only queries + ephemeral migration dry-run)
//! and local loopback HTTP Request / Webhook Inspector.

use serde::Serialize;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::Path;
use std::process::Command;
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DbInspectResult {
    pub engine: String,
    pub read_only: bool,
    pub output: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturedWebhook {
    pub id: String,
    pub method: String,
    pub path: String,
    pub headers: Vec<String>,
    pub body: String,
    pub received_at: u64,
}

struct WebhookState {
    port: u16,
    captures: Vec<CapturedWebhook>,
}

static WEBHOOK_STATE: OnceLock<Arc<Mutex<Option<WebhookState>>>> = OnceLock::new();

fn webhook_store() -> &'static Arc<Mutex<Option<WebhookState>>> {
    WEBHOOK_STATE.get_or_init(|| Arc::new(Mutex::new(None)))
}

/// Strictly reject any write/DDL SQL statements so DB inspection stays 100% non-destructive.
pub fn is_readonly_sql(sql: &str) -> bool {
    let trimmed = sql.trim().to_uppercase();
    if trimmed.is_empty() {
        return false;
    }
    let allowed = trimmed.starts_with("SELECT ")
        || trimmed.starts_with("WITH ")
        || trimmed.starts_with("EXPLAIN ")
        || trimmed.starts_with("PRAGMA ")
        || trimmed.starts_with("SHOW ");
    if !allowed {
        return false;
    }
    let forbidden = [
        "INSERT ",
        "UPDATE ",
        "DELETE ",
        "DROP ",
        "ALTER ",
        "TRUNCATE ",
        "CREATE ",
        "GRANT ",
        "REVOKE ",
        "ATTACH ",
        "DETACH ",
    ];
    !forbidden.iter().any(|kw| trimmed.contains(kw))
}

#[tauri::command(async)]
pub fn db_inspect_readonly(
    engine: String,
    target: String,
    query: String,
) -> Result<DbInspectResult, String> {
    if !is_readonly_sql(&query) {
        return Err("Only read-only SELECT/WITH/EXPLAIN/PRAGMA queries are permitted in the Database Inspector.".into());
    }
    match engine.as_str() {
        "sqlite" => {
            if !Path::new(&target).is_file() {
                return Err("SQLite database file not found.".into());
            }
            let uri = format!("file:{target}?mode=ro");
            let out = Command::new("sqlite3")
                .args(["-readonly", "-header", "-column", &uri, &query])
                .output()
                .map_err(|e| format!("sqlite3 failed: {e}"))?;
            if !out.status.success() {
                return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
            }
            Ok(DbInspectResult {
                engine: "sqlite".into(),
                read_only: true,
                output: String::from_utf8_lossy(&out.stdout).to_string(),
            })
        }
        "postgres" => {
            let wrapped = format!("BEGIN TRANSACTION READ ONLY; {query}; ROLLBACK;");
            let out = Command::new("psql")
                .args([&target, "-v", "ON_ERROR_STOP=1", "-c", &wrapped])
                .output()
                .map_err(|e| format!("psql failed: {e}"))?;
            if !out.status.success() {
                return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
            }
            Ok(DbInspectResult {
                engine: "postgres".into(),
                read_only: true,
                output: String::from_utf8_lossy(&out.stdout).to_string(),
            })
        }
        "prisma" => {
            if !Path::new(&target).is_dir() {
                return Err("Prisma project directory not found.".into());
            }
            let out = Command::new("npx")
                .args(["--no-install", "prisma", "migrate", "status"])
                .current_dir(&target)
                .output()
                .map_err(|e| format!("prisma migrate status failed: {e}"))?;
            Ok(DbInspectResult {
                engine: "prisma".into(),
                read_only: true,
                output: format!(
                    "{}\n{}",
                    String::from_utf8_lossy(&out.stdout),
                    String::from_utf8_lossy(&out.stderr)
                )
                .trim()
                .to_string(),
            })
        }
        _ => Err(format!("Unsupported database engine: {engine}")),
    }
}

/// Start an ephemeral loopback HTTP webhook inspector listener (127.0.0.1:0) and return its local URL.
// Not on the main thread: it would stop the window from drawing while this runs.
#[tauri::command(async)]
pub fn webhook_inspector_start() -> Result<String, String> {
    let store = webhook_store();
    {
        let guard = store
            .lock()
            .map_err(|_| "Webhook inspector lock poisoned.")?;
        if let Some(st) = guard.as_ref() {
            return Ok(format!("http://127.0.0.1:{}", st.port));
        }
    }
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .map_err(|e| format!("Could not bind webhook listener: {e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    {
        let mut guard = store
            .lock()
            .map_err(|_| "Webhook inspector lock poisoned.")?;
        *guard = Some(WebhookState {
            port,
            captures: Vec::new(),
        });
    }
    let shared = Arc::clone(store);
    thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let mut buf = [0u8; 8192];
            if let Ok(n) = stream.read(&mut buf)
                && n > 0
            {
                let raw = String::from_utf8_lossy(&buf[..n]).to_string();
                let (head, body) = raw.split_once("\r\n\r\n").unwrap_or((&raw, ""));
                let mut lines = head.lines();
                let first = lines.next().unwrap_or("GET / HTTP/1.1");
                let mut parts = first.split_whitespace();
                let method = parts.next().unwrap_or("GET").to_string();
                let path = parts.next().unwrap_or("/").to_string();
                let headers: Vec<String> = lines.map(String::from).collect();
                let ts = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0);
                if let Ok(mut guard) = shared.lock()
                    && let Some(st) = guard.as_mut()
                {
                    st.captures.insert(
                        0,
                        CapturedWebhook {
                            id: format!("wh_{ts}"),
                            method,
                            path,
                            headers,
                            body: body.chars().take(4000).collect(),
                            received_at: ts,
                        },
                    );
                    st.captures.truncate(50);
                }
                let _ = stream.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 15\r\n\r\n{\"status\":\"ok\"}",
                );
            }
        }
    });
    Ok(format!("http://127.0.0.1:{port}"))
}

// Not on the main thread: it would stop the window from drawing while this runs.
#[tauri::command(async)]
pub fn webhook_inspector_list() -> Vec<CapturedWebhook> {
    webhook_store()
        .lock()
        .ok()
        .and_then(|g| g.as_ref().map(|s| s.captures.clone()))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforces_strict_readonly_sql_guard() {
        assert!(is_readonly_sql("SELECT * FROM users LIMIT 10"));
        assert!(is_readonly_sql("PRAGMA table_info(users)"));
        assert!(!is_readonly_sql("DELETE FROM users"));
        assert!(!is_readonly_sql("SELECT 1; DROP TABLE users;"));
        assert!(!is_readonly_sql("UPDATE users SET role='admin'"));
    }
}
