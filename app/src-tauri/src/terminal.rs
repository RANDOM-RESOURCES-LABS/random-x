//! Real interactive PTY terminal backend (`portable-pty`) for the desktop workbench.

use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde::Serialize;
use serde_json::json;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, State};
use uuid::Uuid;

pub struct PtySession {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    child: Box<dyn Child + Send + Sync>,
    #[allow(dead_code)]
    cwd: String,
    #[allow(dead_code)]
    shell: String,
}

#[derive(Default)]
pub struct TerminalManager {
    sessions: Mutex<HashMap<String, PtySession>>,
}

pub type SharedTerminalManager = Arc<TerminalManager>;

pub fn create_state() -> SharedTerminalManager {
    Arc::new(TerminalManager::default())
}

impl TerminalManager {
    /// Stop every shell (the app is quitting): no PTY child outlives the window.
    pub fn kill_all(&self) {
        let drained: Vec<PtySession> = match self.sessions.lock() {
            Ok(mut map) => map.drain().map(|(_, s)| s).collect(),
            Err(_) => return,
        };
        for mut s in drained {
            let _ = s.child.kill();
        }
    }
}

/// Turns PTY reads into text without breaking characters: a multi-byte UTF-8 character split across two reads is
/// held back (at most 3 bytes) until the rest arrives; bytes that can never be valid become U+FFFD.
#[derive(Default)]
pub struct Utf8Carry {
    pending: Vec<u8>,
}

impl Utf8Carry {
    pub fn push(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        let mut out = String::new();
        let mut rest: &[u8] = &self.pending;
        loop {
            match std::str::from_utf8(rest) {
                Ok(text) => {
                    out.push_str(text);
                    rest = &[];
                    break;
                }
                Err(e) => {
                    let good = e.valid_up_to();
                    out.push_str(std::str::from_utf8(&rest[..good]).unwrap_or_default());
                    match e.error_len() {
                        Some(bad) => {
                            out.push('\u{FFFD}');
                            rest = &rest[good + bad..];
                        }
                        None => {
                            // An incomplete character at the end: keep it for the next read.
                            rest = &rest[good..];
                            break;
                        }
                    }
                }
            }
        }
        self.pending = rest.to_vec();
        out
    }

    /// Whatever is left when the stream ends.
    pub fn finish(&mut self) -> String {
        let left = String::from_utf8_lossy(&self.pending).into_owned();
        self.pending.clear();
        left
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalInfo {
    pub id: String,
    pub shell: String,
    pub cwd: String,
}

fn clamp_size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        rows: if rows == 0 { 24 } else { rows.clamp(5, 200) },
        cols: if cols == 0 { 80 } else { cols.clamp(20, 500) },
        pixel_width: 0,
        pixel_height: 0,
    }
}

fn default_shell() -> String {
    #[cfg(target_os = "windows")]
    {
        if std::env::var("COMSPEC")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .is_some()
        {
            return "powershell.exe".into();
        }
        "cmd.exe".into()
    }
    #[cfg(not(target_os = "windows"))]
    {
        std::env::var("SHELL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| {
                if cfg!(target_os = "macos") && Path::new("/bin/zsh").exists() {
                    "/bin/zsh".into()
                } else {
                    "/bin/sh".into()
                }
            })
    }
}

fn spawn_pty_session(
    dir: &Path,
    cols: u16,
    rows: u16,
    command: Option<&str>,
) -> Result<(PtySession, Box<dyn Read + Send>, String), String> {
    let size = clamp_size(cols, rows);
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(size)
        .map_err(|e| format!("Could not open PTY: {e}"))?;

    let shell = default_shell();
    let mut cmd = CommandBuilder::new(&shell);
    #[cfg(not(target_os = "windows"))]
    cmd.arg("-l");
    cmd.cwd(dir);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    #[cfg(not(target_os = "windows"))]
    cmd.env("PATH", crate::native_engine::augmented_path());

    let child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("Could not spawn shell {shell}: {e}"))?;
    drop(pair.slave);

    let reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| format!("Could not open PTY reader: {e}"))?;
    let mut writer = pair
        .master
        .take_writer()
        .map_err(|e| format!("Could not open PTY writer: {e}"))?;

    if let Some(initial) = command.map(str::trim).filter(|s| !s.is_empty()) {
        let line = format!("{initial}\n");
        writer
            .write_all(line.as_bytes())
            .and_then(|()| writer.flush())
            .map_err(|e| format!("Could not send initial command: {e}"))?;
    }

    let shell_name = Path::new(&shell)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&shell)
        .to_string();

    let session = PtySession {
        master: pair.master,
        writer,
        child,
        cwd: dir.to_string_lossy().into_owned(),
        shell: shell_name.clone(),
    };
    Ok((session, reader, shell_name))
}

#[tauri::command]
pub fn terminal_spawn(
    app: AppHandle,
    state: State<'_, SharedTerminalManager>,
    cwd: String,
    cols: u16,
    rows: u16,
    command: Option<String>,
) -> Result<TerminalInfo, String> {
    let dir = PathBuf::from(cwd.trim());
    if !dir.is_dir() {
        return Err("Workspace folder does not exist.".into());
    }
    let (session, mut reader, shell_name) =
        spawn_pty_session(&dir, cols, rows, command.as_deref())?;
    let id = format!("term-{}", Uuid::new_v4().simple());
    let info = TerminalInfo {
        id: id.clone(),
        shell: shell_name,
        cwd: session.cwd.clone(),
    };

    {
        let mut map = state
            .sessions
            .lock()
            .map_err(|_| "Terminal state lock failed.".to_string())?;
        map.insert(id.clone(), session);
    }

    let state_clone = Arc::clone(&state);
    let id_clone = id.clone();
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        let mut carry = Utf8Carry::default();
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let chunk = carry.push(&buf[..n]);
                    if !chunk.is_empty() {
                        let _ = app.emit("terminal-data", json!({ "id": id_clone, "data": chunk }));
                    }
                }
            }
        }
        let tail = carry.finish();
        if !tail.is_empty() {
            let _ = app.emit("terminal-data", json!({ "id": id_clone, "data": tail }));
        }
        let exit_code = {
            let mut removed = state_clone
                .sessions
                .lock()
                .ok()
                .and_then(|mut map| map.remove(&id_clone));
            removed
                .as_mut()
                .and_then(|s| s.child.wait().ok())
                .map(|status| status.exit_code() as i32)
                .unwrap_or(0)
        };
        let _ = app.emit(
            "terminal-exit",
            json!({ "id": id_clone, "code": exit_code }),
        );
    });

    Ok(info)
}

#[tauri::command]
pub fn terminal_write(
    state: State<'_, SharedTerminalManager>,
    id: String,
    data: String,
) -> Result<(), String> {
    let mut map = state
        .sessions
        .lock()
        .map_err(|_| "Terminal state lock failed.".to_string())?;
    let session = map
        .get_mut(&id)
        .ok_or_else(|| "Terminal session is not running.".to_string())?;
    session
        .writer
        .write_all(data.as_bytes())
        .and_then(|()| session.writer.flush())
        .map_err(|e| format!("Failed to write to terminal: {e}"))
}

#[tauri::command]
pub fn terminal_resize(
    state: State<'_, SharedTerminalManager>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let map = state
        .sessions
        .lock()
        .map_err(|_| "Terminal state lock failed.".to_string())?;
    let session = map
        .get(&id)
        .ok_or_else(|| "Terminal session is not running.".to_string())?;
    session
        .master
        .resize(clamp_size(cols, rows))
        .map_err(|e| format!("Failed to resize terminal: {e}"))
}

#[tauri::command]
pub fn terminal_kill(state: State<'_, SharedTerminalManager>, id: String) -> Result<(), String> {
    let removed = state
        .sessions
        .lock()
        .map_err(|_| "Terminal state lock failed.".to_string())?
        .remove(&id);
    if let Some(mut session) = removed {
        let _ = session.child.kill();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf8_carry_keeps_characters_split_across_reads() {
        let text = "héllo → 世界 🚀 done";
        let bytes = text.as_bytes();
        // Every split point, including ones inside multi-byte characters.
        for cut in 0..=bytes.len() {
            let mut c = Utf8Carry::default();
            let mut out = c.push(&bytes[..cut]);
            out.push_str(&c.push(&bytes[cut..]));
            out.push_str(&c.finish());
            assert_eq!(out, text, "split at {cut}");
        }
        // One byte at a time.
        let mut c = Utf8Carry::default();
        let mut out = String::new();
        for b in bytes {
            out.push_str(&c.push(std::slice::from_ref(b)));
        }
        assert_eq!(out, text);
    }

    #[test]
    fn utf8_carry_replaces_invalid_bytes_and_flushes_tail() {
        let mut c = Utf8Carry::default();
        assert_eq!(c.push(b"a\xffb"), "a\u{FFFD}b");
        assert_eq!(c.push(b"x\xe4\xb8"), "x");
        assert_eq!(c.finish(), "\u{FFFD}");
        assert_eq!(c.finish(), "");
    }

    #[test]
    fn spawns_real_pty_writes_resizes_and_reads_output() {
        let dir = std::env::temp_dir();
        let (mut session, mut reader, shell) =
            spawn_pty_session(&dir, 90, 30, Some("echo pty-test-ok && exit")).expect("spawn pty");
        assert!(!shell.is_empty());

        session
            .master
            .resize(clamp_size(100, 36))
            .expect("resize pty");

        let mut output = String::new();
        let mut buf = [0u8; 1024];
        for _ in 0..32 {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    output.push_str(&String::from_utf8_lossy(&buf[..n]));
                    if output.contains("pty-test-ok") {
                        break;
                    }
                }
            }
        }
        assert!(
            output.contains("pty-test-ok"),
            "expected PTY output to contain marker, got: {output:?}"
        );
        let _ = session.child.kill();
    }
}
