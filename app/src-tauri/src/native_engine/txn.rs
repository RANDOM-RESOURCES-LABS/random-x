//! Transactional rollback gateway for agent file mutations.
//!
//! Every `write` / `edit` goes through `TxnManager::apply`:
//! 1. **Checkpoint**: the first time a turn touches a file, its pre-change bytes (or "absent") are saved under
//!    `<workspace>/.random/checkpoints/<session>/<turn>/`, so the whole turn can be reverted.
//! 2. **Scratch pad**: the new content is written to `<workspace>/.random/scratch/<session>/<path>` first.
//! 3. **Verification gate**: the scratch copy is checked (JSON parse, `node --check`, Python `ast`, `sh -n`,
//!    `gofmt -e`, or a bracket-balance lexer for C-like languages). A file that was already broken before the change
//!    is not held to a stricter standard (only regressions fail).
//! 4. **Commit** on pass: atomic rename into the workspace.
//! 5. On the **first** failure the change is not applied: a crash-pad record is written to
//!    `<workspace>/.random/crashpad/` and the agent is told why. On the **second failure in a row** for the same file,
//!    the turn is aborted: every file the turn changed is restored from the checkpoint and the caller raises a
//!    decision gate for the person instead of retrying.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;

use super::store::now_ms;

pub const MAX_SERIAL_FAILURES: u32 = 2;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointEntry {
    pub path: String,
    /// Blob file name in the checkpoint folder; `None` = the file did not exist.
    pub blob: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointManifest {
    pub session_id: String,
    pub turn_id: String,
    pub workspace: String,
    pub created_at: u64,
    pub entries: Vec<CheckpointEntry>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CrashPadRecord {
    pub at: u64,
    pub session_id: String,
    pub turn_id: String,
    pub path: String,
    pub attempt: u32,
    pub diagnostics: String,
    pub proposed: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MutationResult {
    Committed {
        bytes: usize,
    },
    /// Verification failed; nothing was applied. The agent may try once more.
    Rejected {
        attempt: u32,
        diagnostics: String,
        crash_pad: String,
    },
    /// Second failure in a row: the turn's changes were reverted; ask the person.
    Aborted {
        diagnostics: String,
        reverted: Vec<String>,
        crash_pad: String,
    },
}

struct TurnState {
    turn_id: String,
    workspace: PathBuf,
    dir: PathBuf,
    entries: BTreeMap<String, Option<String>>,
    failures: HashMap<String, u32>,
    last_attempt: HashMap<String, String>,
}

#[derive(Default)]
pub struct TxnManager {
    turns: Mutex<HashMap<String, TurnState>>,
}

fn random_dir(workspace: &Path) -> PathBuf {
    let dir = workspace.join(".random");
    let _ = std::fs::create_dir_all(&dir);
    let ignore = dir.join(".gitignore");
    if !ignore.exists() {
        let _ = std::fs::write(
            &ignore,
            "# RANDOM engine working files\ncheckpoints/\nscratch/\ncrashpad/\nlocks/\ntraces/\n",
        );
    }
    dir
}

fn atomic_write(dest: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = dest.with_file_name(format!(
        ".{}.random-tmp-{}",
        dest.file_name().and_then(|n| n.to_str()).unwrap_or("file"),
        std::process::id()
    ));
    std::fs::write(&tmp, bytes)?;
    // Keep the original file's permissions (scripts stay executable).
    if let Ok(meta) = std::fs::metadata(dest) {
        let _ = std::fs::set_permissions(&tmp, meta.permissions());
    }
    std::fs::rename(&tmp, dest)
}

impl TxnManager {
    pub fn new() -> Self {
        Self::default()
    }

    /// Start a new turn for a session (a fresh checkpoint and failure counters).
    pub fn begin_turn(&self, session_id: &str, workspace: &Path) -> String {
        let turn_id = format!(
            "turn_{}_{}",
            now_ms(),
            &uuid::Uuid::new_v4().simple().to_string()[..6]
        );
        let dir = random_dir(workspace)
            .join("checkpoints")
            .join(session_id)
            .join(&turn_id);
        self.turns.lock().unwrap().insert(
            session_id.into(),
            TurnState {
                turn_id: turn_id.clone(),
                workspace: workspace.to_path_buf(),
                dir,
                entries: BTreeMap::new(),
                failures: HashMap::new(),
                last_attempt: HashMap::new(),
            },
        );
        turn_id
    }

    /// Finish the turn; returns the files it changed. Keeps the newest 20 checkpoints per session.
    pub fn end_turn(&self, session_id: &str) -> Vec<String> {
        let Some(t) = self.turns.lock().unwrap().remove(session_id) else {
            return Vec::new();
        };
        if let Some(parent) = t.dir.parent()
            && let Ok(rd) = std::fs::read_dir(parent)
        {
            let mut dirs: Vec<PathBuf> = rd
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.is_dir())
                .collect();
            dirs.sort();
            let excess = dirs.len().saturating_sub(20);
            for old in dirs.into_iter().take(excess) {
                let _ = std::fs::remove_dir_all(old);
            }
        }
        let _ =
            std::fs::remove_dir_all(t.workspace.join(".random").join("scratch").join(session_id));
        t.entries.keys().cloned().collect()
    }

    pub fn current_turn(&self, session_id: &str) -> Option<String> {
        self.turns
            .lock()
            .unwrap()
            .get(session_id)
            .map(|t| t.turn_id.clone())
    }

    fn save_manifest(t: &TurnState, session_id: &str) {
        let manifest = CheckpointManifest {
            session_id: session_id.into(),
            turn_id: t.turn_id.clone(),
            workspace: t.workspace.to_string_lossy().into_owned(),
            created_at: now_ms(),
            entries: t
                .entries
                .iter()
                .map(|(p, b)| CheckpointEntry {
                    path: p.clone(),
                    blob: b.clone(),
                })
                .collect(),
        };
        let _ = std::fs::create_dir_all(&t.dir);
        if let Ok(raw) = serde_json::to_string_pretty(&manifest) {
            let _ = std::fs::write(t.dir.join("manifest.json"), raw);
        }
    }

    /// Save the pre-change bytes of `rel` the first time this turn touches it.
    fn checkpoint(t: &mut TurnState, session_id: &str, rel: &str, abs: &Path) {
        if t.entries.contains_key(rel) {
            return;
        }
        let blob = match std::fs::read(abs) {
            Ok(bytes) => {
                let name = format!("{:04}.blob", t.entries.len());
                let _ = std::fs::create_dir_all(&t.dir);
                if std::fs::write(t.dir.join(&name), bytes).is_ok() {
                    Some(name)
                } else {
                    None
                }
            }
            Err(_) => None,
        };
        t.entries.insert(rel.into(), blob);
        Self::save_manifest(t, session_id);
    }

    fn restore(t: &TurnState) -> Vec<String> {
        let mut restored = Vec::new();
        for (rel, blob) in &t.entries {
            let abs = t.workspace.join(rel);
            let ok = match blob {
                Some(name) => std::fs::read(t.dir.join(name))
                    .and_then(|bytes| atomic_write(&abs, &bytes))
                    .is_ok(),
                None => !abs.exists() || std::fs::remove_file(&abs).is_ok(),
            };
            if ok {
                restored.push(rel.clone());
            }
        }
        restored
    }

    /// Revert every file a turn changed (the running turn, or a finished one still on disk).
    pub fn revert_turn(
        &self,
        workspace: &Path,
        session_id: &str,
        turn_id: &str,
    ) -> Result<Vec<String>, String> {
        if let Some(t) = self.turns.lock().unwrap().get(session_id)
            && t.turn_id == turn_id
        {
            return Ok(Self::restore(t));
        }
        let dir = workspace
            .join(".random")
            .join("checkpoints")
            .join(session_id)
            .join(turn_id);
        let raw = std::fs::read_to_string(dir.join("manifest.json"))
            .map_err(|_| "That checkpoint is no longer kept.".to_string())?;
        let m: CheckpointManifest = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
        let t = TurnState {
            turn_id: m.turn_id,
            workspace: workspace.to_path_buf(),
            dir,
            entries: m.entries.into_iter().map(|e| (e.path, e.blob)).collect(),
            failures: HashMap::new(),
            last_attempt: HashMap::new(),
        };
        Ok(Self::restore(&t))
    }

    /// What a session changed, for folders git does not track: every file its turns touched, as it was before the
    /// oldest kept turn first touched it (None: did not exist) and as it is now (None: deleted). Only changes made
    /// through the edit tools are known; the newest 20 turns are kept.
    pub fn session_changes(
        &self,
        workspace: &Path,
        session_id: &str,
    ) -> Vec<(String, Option<String>, Option<String>)> {
        let base = random_dir(workspace).join("checkpoints").join(session_id);
        let mut turns: Vec<(u64, String, CheckpointManifest)> = std::fs::read_dir(&base)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| {
                let name = e.file_name().to_string_lossy().into_owned();
                let at = name
                    .split('_')
                    .nth(1)
                    .and_then(|n| n.parse::<u64>().ok())
                    .unwrap_or(0);
                let raw = std::fs::read_to_string(e.path().join("manifest.json")).ok()?;
                Some((at, name, serde_json::from_str(&raw).ok()?))
            })
            .collect();
        // The running turn's snapshot is in memory until it is saved.
        if let Some(t) = self.turns.lock().unwrap().get(session_id)
            && !turns.iter().any(|(_, n, _)| *n == t.turn_id)
        {
            let at = t
                .turn_id
                .split('_')
                .nth(1)
                .and_then(|n| n.parse::<u64>().ok())
                .unwrap_or(u64::MAX);
            turns.push((
                at,
                t.turn_id.clone(),
                CheckpointManifest {
                    session_id: session_id.into(),
                    turn_id: t.turn_id.clone(),
                    workspace: t.workspace.to_string_lossy().into_owned(),
                    created_at: at,
                    entries: t
                        .entries
                        .iter()
                        .map(|(p, b)| CheckpointEntry {
                            path: p.clone(),
                            blob: b.clone(),
                        })
                        .collect(),
                },
            ));
        }
        turns.sort_by_key(|(at, name, _)| (*at, name.clone()));
        let mut first: BTreeMap<String, Option<PathBuf>> = BTreeMap::new();
        for (_, name, m) in &turns {
            for e in &m.entries {
                first
                    .entry(e.path.clone())
                    .or_insert_with(|| e.blob.as_ref().map(|b| base.join(name).join(b)));
            }
        }
        first
            .into_iter()
            .filter(|(rel, _)| !rel.starts_with(".random/"))
            .map(|(rel, blob)| {
                let before = blob
                    .and_then(|p| std::fs::read(p).ok())
                    .map(|b| String::from_utf8_lossy(&b).into_owned());
                let after = std::fs::read(workspace.join(&rel))
                    .ok()
                    .map(|b| String::from_utf8_lossy(&b).into_owned());
                (rel, before, after)
            })
            .filter(|(_, before, after)| before != after)
            .collect()
    }

    /// The checkpoints kept for a session, newest first.
    pub fn list_checkpoints(&self, workspace: &Path, session_id: &str) -> Vec<CheckpointManifest> {
        let dir = workspace
            .join(".random")
            .join("checkpoints")
            .join(session_id);
        let mut out: Vec<CheckpointManifest> = std::fs::read_dir(dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| std::fs::read_to_string(e.path().join("manifest.json")).ok())
            .filter_map(|raw| serde_json::from_str(&raw).ok())
            .collect();
        out.sort_by_key(|m| std::cmp::Reverse(m.created_at));
        out
    }

    /// Run one mutation through checkpoint → scratch → verify → commit (or crash pad / abort).
    pub fn apply(
        &self,
        session_id: &str,
        workspace: &Path,
        rel: &str,
        abs: &Path,
        new_content: &str,
    ) -> MutationResult {
        let mut turns = self.turns.lock().unwrap();
        if !turns.contains_key(session_id) {
            drop(turns);
            self.begin_turn(session_id, workspace);
            turns = self.turns.lock().unwrap();
        }
        let t = turns.get_mut(session_id).expect("turn exists");
        let before = std::fs::read_to_string(abs).ok();
        let scratch = random_dir(workspace)
            .join("scratch")
            .join(session_id)
            .join(rel);
        if let Some(parent) = scratch.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let verdict = match std::fs::write(&scratch, new_content) {
            Ok(()) => verify_change(&scratch, before.as_deref(), new_content),
            Err(e) => Err(format!("Could not write the scratch copy: {e}")),
        };
        let _ = std::fs::remove_file(&scratch);
        match verdict {
            Ok(()) => {
                Self::checkpoint(t, session_id, rel, abs);
                if let Err(e) = atomic_write(abs, new_content.as_bytes()) {
                    return MutationResult::Rejected {
                        attempt: 0,
                        diagnostics: format!("Could not write {rel}: {e}"),
                        crash_pad: String::new(),
                    };
                }
                t.failures.remove(rel);
                t.last_attempt.remove(rel);
                MutationResult::Committed {
                    bytes: new_content.len(),
                }
            }
            Err(diagnostics) => {
                let attempt = {
                    let n = t.failures.entry(rel.into()).or_insert(0);
                    *n += 1;
                    *n
                };
                t.last_attempt.insert(rel.into(), new_content.to_string());
                let crash_pad = write_crash_pad(
                    workspace,
                    &CrashPadRecord {
                        at: now_ms(),
                        session_id: session_id.into(),
                        turn_id: t.turn_id.clone(),
                        path: rel.into(),
                        attempt,
                        diagnostics: diagnostics.clone(),
                        proposed: new_content.chars().take(200_000).collect(),
                    },
                );
                if attempt >= MAX_SERIAL_FAILURES {
                    let reverted = Self::restore(t);
                    t.failures.clear();
                    MutationResult::Aborted {
                        diagnostics,
                        reverted,
                        crash_pad,
                    }
                } else {
                    MutationResult::Rejected {
                        attempt,
                        diagnostics,
                        crash_pad,
                    }
                }
            }
        }
    }

    /// The person chose "apply the last attempt anyway" at the decision gate.
    pub fn force_apply_last(&self, session_id: &str, rel: &str) -> Result<(), String> {
        let mut turns = self.turns.lock().unwrap();
        let t = turns.get_mut(session_id).ok_or("The turn already ended.")?;
        let content = t
            .last_attempt
            .get(rel)
            .cloned()
            .ok_or("There is no rejected change to apply.")?;
        let abs = t.workspace.join(rel);
        Self::checkpoint(t, session_id, rel, &abs);
        atomic_write(&abs, content.as_bytes()).map_err(|e| e.to_string())
    }
}

fn write_crash_pad(workspace: &Path, rec: &CrashPadRecord) -> String {
    let dir = random_dir(workspace).join("crashpad");
    let _ = std::fs::create_dir_all(&dir);
    let safe: String = rec
        .path
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let name = format!("{}-{}-{}.json", rec.at, safe, rec.attempt);
    let path = dir.join(&name);
    if let Ok(raw) = serde_json::to_string_pretty(rec) {
        let _ = std::fs::write(&path, raw);
    }
    // Keep the crash pad small: newest 100 records.
    if let Ok(rd) = std::fs::read_dir(&dir) {
        let mut files: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
        files.sort();
        let excess = files.len().saturating_sub(100);
        for f in files.into_iter().take(excess) {
            let _ = std::fs::remove_file(f);
        }
    }
    format!(".random/crashpad/{name}")
}

/// Pass when the new content checks out, or when the old content failed the same check (no regression).
pub fn verify_change(scratch: &Path, before: Option<&str>, after: &str) -> Result<(), String> {
    match check_syntax(scratch, after) {
        Ok(()) => Ok(()),
        Err(diag) => {
            if let Some(prev) = before {
                // Compare against the original on its own scratch copy so external checkers see the same path kind.
                let prev_copy = scratch.with_extension(format!(
                    "before.{}",
                    scratch
                        .extension()
                        .and_then(|e| e.to_str())
                        .unwrap_or("txt")
                ));
                let prev_ok = std::fs::write(&prev_copy, prev).is_ok()
                    && check_syntax(&prev_copy, prev).is_ok();
                let _ = std::fs::remove_file(&prev_copy);
                if !prev_ok {
                    return Ok(()); // already broken before this change; not a regression
                }
            }
            Err(diag)
        }
    }
}

fn run_checker(program: &str, args: &[&str], file: &Path) -> Option<Result<(), String>> {
    let out = Command::new(program)
        .args(args)
        .arg(file)
        .env("PATH", super::augmented_path())
        .output()
        .ok()?; // checker not installed: fall through to the built-in lexer
    if out.status.success() {
        Some(Ok(()))
    } else {
        let mut err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        if err.is_empty() {
            err = String::from_utf8_lossy(&out.stdout).trim().to_string();
        }
        let file_s = file.to_string_lossy();
        Some(Err(err
            .replace(file_s.as_ref(), "<file>")
            .chars()
            .take(2000)
            .collect()))
    }
}

/// Language-aware syntax check of one file.
pub fn check_syntax(file: &Path, text: &str) -> Result<(), String> {
    let ext = file
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "json" => serde_json::from_str::<serde_json::Value>(text)
            .map(|_| ())
            .map_err(|e| format!("JSON is not valid: {e}")),
        "js" | "mjs" | "cjs" => {
            run_checker("node", &["--check"], file).unwrap_or_else(|| balanced(text, Lang::CLike))
        }
        "py" => run_checker(
            "python3",
            &[
                "-c",
                "import ast,sys;ast.parse(open(sys.argv[1],encoding='utf-8').read(),sys.argv[1])",
            ],
            file,
        )
        .unwrap_or(Ok(())),
        "sh" | "bash" => run_checker("sh", &["-n"], file).unwrap_or(Ok(())),
        "go" => {
            run_checker("gofmt", &["-e", "-l"], file).unwrap_or_else(|| balanced(text, Lang::CLike))
        }
        "rs" => balanced(text, Lang::Rust),
        "ts" | "mts" | "cts" | "java" | "c" | "h" | "cc" | "cpp" | "hpp" | "cs" | "swift"
        | "kt" | "kts" | "scala" | "dart" | "php" | "css" | "scss" | "less" => {
            balanced(text, Lang::CLike)
        }
        "tsx" | "jsx" | "vue" | "svelte" => balanced(text, Lang::Jsx),
        _ => Ok(()),
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Lang {
    CLike,
    Jsx,
    Rust,
}

/// Bracket-balance lexer that skips strings and comments. Catches truncated or half-applied edits.
pub fn balanced(text: &str, lang: Lang) -> Result<(), String> {
    let chars: Vec<char> = text.chars().collect();
    let mut stack: Vec<(char, usize)> = Vec::new();
    let mut line = 1usize;
    let mut i = 0usize;
    while i < chars.len() {
        let c = chars[i];
        let next = chars.get(i + 1).copied();
        if c == '\n' {
            line += 1;
            i += 1;
            continue;
        }
        if c == '/' && next == Some('/') {
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
            continue;
        }
        if c == '/' && next == Some('*') {
            i += 2;
            while i + 1 < chars.len() && !(chars[i] == '*' && chars[i + 1] == '/') {
                if chars[i] == '\n' {
                    line += 1;
                }
                i += 1;
            }
            i += 2;
            continue;
        }
        let quote = match c {
            '"' | '`' => Some(c),
            '\'' if lang == Lang::CLike => Some(c),
            '\'' if lang == Lang::Rust => {
                // Char literal ('x', '\n') vs lifetime ('a).
                if next == Some('\\') || chars.get(i + 2) == Some(&'\'') {
                    Some(c)
                } else {
                    None
                }
            }
            _ => None,
        };
        if let Some(q) = quote {
            let start_line = line;
            i += 1;
            while i < chars.len() && chars[i] != q {
                if chars[i] == '\\' {
                    i += 1;
                } else if chars[i] == '\n' {
                    line += 1;
                    if q != '`' && !(lang == Lang::Rust && q == '"') {
                        return Err(format!("Line {start_line}: a string is not closed."));
                    }
                }
                i += 1;
            }
            if i >= chars.len() {
                return Err(format!("Line {start_line}: a string is not closed."));
            }
            i += 1;
            continue;
        }
        match c {
            '(' | '[' | '{' => stack.push((c, line)),
            ')' | ']' | '}' => {
                let want = match c {
                    ')' => '(',
                    ']' => '[',
                    _ => '{',
                };
                match stack.pop() {
                    Some((open, _)) if open == want => {}
                    Some((open, open_line)) => {
                        return Err(format!(
                            "Line {line}: `{c}` closes `{open}` opened on line {open_line}."
                        ));
                    }
                    None => return Err(format!("Line {line}: `{c}` has nothing to close.")),
                }
            }
            _ => {}
        }
        i += 1;
    }
    if let Some((open, open_line)) = stack.pop() {
        return Err(format!(
            "`{open}` opened on line {open_line} is never closed."
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ws(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("random-txn-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// A folder git does not track: the chat's changes come from its snapshots (oldest kept "before" vs now),
    /// including the turn still running.
    #[test]
    fn session_changes_from_snapshots() {
        let w = ws("changes");
        let base = w.join(".random/checkpoints/s1");
        std::fs::create_dir_all(base.join("turn_100_aaaaaa")).unwrap();
        std::fs::write(base.join("turn_100_aaaaaa/b1"), "old\n").unwrap();
        std::fs::write(
            base.join("turn_100_aaaaaa/manifest.json"),
            serde_json::to_string(&CheckpointManifest {
                session_id: "s1".into(),
                turn_id: "turn_100_aaaaaa".into(),
                workspace: w.to_string_lossy().into(),
                created_at: 999,
                entries: vec![
                    CheckpointEntry {
                        path: "a.txt".into(),
                        blob: Some("b1".into()),
                    },
                    CheckpointEntry {
                        path: "new.txt".into(),
                        blob: None,
                    },
                ],
            })
            .unwrap(),
        )
        .unwrap();
        // A later turn touched a.txt again: its "before" must not win over the first one.
        std::fs::create_dir_all(base.join("turn_200_bbbbbb")).unwrap();
        std::fs::write(base.join("turn_200_bbbbbb/b2"), "middle\n").unwrap();
        std::fs::write(
            base.join("turn_200_bbbbbb/manifest.json"),
            serde_json::to_string(&CheckpointManifest {
                session_id: "s1".into(),
                turn_id: "turn_200_bbbbbb".into(),
                workspace: w.to_string_lossy().into(),
                created_at: 1,
                entries: vec![CheckpointEntry {
                    path: "a.txt".into(),
                    blob: Some("b2".into()),
                }],
            })
            .unwrap(),
        )
        .unwrap();
        std::fs::write(w.join("a.txt"), "new\n").unwrap();
        std::fs::write(w.join("new.txt"), "hello\n").unwrap();
        let m = TxnManager::new();
        // The running turn (in memory only) created live.txt.
        m.begin_turn("s1", &w);
        m.turns
            .lock()
            .unwrap()
            .get_mut("s1")
            .unwrap()
            .entries
            .insert("live.txt".into(), None);
        std::fs::write(w.join("live.txt"), "x\n").unwrap();
        let got = m.session_changes(&w, "s1");
        assert_eq!(
            got,
            vec![
                (
                    "a.txt".to_string(),
                    Some("old\n".to_string()),
                    Some("new\n".to_string())
                ),
                ("live.txt".to_string(), None, Some("x\n".to_string())),
                ("new.txt".to_string(), None, Some("hello\n".to_string())),
            ]
        );
        std::fs::remove_dir_all(&w).ok();
    }

    #[test]
    fn balance_lexer_handles_strings_comments_and_lifetimes() {
        assert!(
            balanced(
                "fn f<'a>(x: &'a str) -> char { let c = '}'; x.len(); c }",
                Lang::Rust
            )
            .is_ok()
        );
        assert!(balanced("const s = \"(\"; // )\n/* { */ f(s)", Lang::CLike).is_ok());
        assert!(balanced("<p>Don't {x}</p>", Lang::Jsx).is_ok());
        assert!(balanced("function f() { if (x) { return 1; }", Lang::CLike).is_err());
        assert!(
            balanced("f(a]", Lang::CLike)
                .unwrap_err()
                .contains("closes")
        );
        assert!(balanced("const t = `multi\nline ${x}`;", Lang::CLike).is_ok());
    }

    #[test]
    fn regression_only_blocks_new_breakage() {
        let w = ws("regress");
        let f = w.join("a.ts");
        assert!(
            verify_change(&f, Some("let x = {"), "let x = { y").is_ok(),
            "already broken"
        );
        assert!(verify_change(&f, Some("let x = {}"), "let x = {").is_err());
        assert!(verify_change(&w.join("b.json"), None, "{\"a\": 1,}").is_err());
        let _ = std::fs::remove_dir_all(&w);
    }

    #[test]
    fn good_change_commits_with_checkpoint_and_turn_revert_restores() {
        let w = ws("commit");
        let f = w.join("src/lib.ts");
        std::fs::create_dir_all(f.parent().unwrap()).unwrap();
        std::fs::write(&f, "export const a = 1;\n").unwrap();
        let m = TxnManager::new();
        let turn = m.begin_turn("s1", &w);
        let r = m.apply("s1", &w, "src/lib.ts", &f, "export const a = 2;\n");
        assert!(matches!(r, MutationResult::Committed { .. }));
        let r2 = m.apply(
            "s1",
            &w,
            "src/new.ts",
            &w.join("src/new.ts"),
            "export {};\n",
        );
        assert!(matches!(r2, MutationResult::Committed { .. }));
        assert_eq!(
            std::fs::read_to_string(&f).unwrap(),
            "export const a = 2;\n"
        );
        let changed = m.end_turn("s1");
        assert_eq!(
            changed,
            vec!["src/lib.ts".to_string(), "src/new.ts".to_string()]
        );
        let restored = m.revert_turn(&w, "s1", &turn).unwrap();
        assert_eq!(restored.len(), 2);
        assert_eq!(
            std::fs::read_to_string(&f).unwrap(),
            "export const a = 1;\n"
        );
        assert!(
            !w.join("src/new.ts").exists(),
            "file created by the turn is removed"
        );
        assert!(w.join(".random/.gitignore").exists());
        let _ = std::fs::remove_dir_all(&w);
    }

    #[test]
    fn first_failure_goes_to_crash_pad_second_aborts_and_reverts_the_turn() {
        let w = ws("abort");
        let a = w.join("a.json");
        let b = w.join("b.json");
        std::fs::write(&a, "{\"v\": 1}").unwrap();
        std::fs::write(&b, "{\"v\": 1}").unwrap();
        let m = TxnManager::new();
        m.begin_turn("s1", &w);
        // A good change to another file in the same turn.
        assert!(matches!(
            m.apply("s1", &w, "a.json", &a, "{\"v\": 2}"),
            MutationResult::Committed { .. }
        ));
        // First broken attempt: rejected, nothing applied, crash pad written.
        match m.apply("s1", &w, "b.json", &b, "{\"v\": ") {
            MutationResult::Rejected {
                attempt, crash_pad, ..
            } => {
                assert_eq!(attempt, 1);
                assert!(w.join(&crash_pad).exists());
            }
            other => panic!("{other:?}"),
        }
        assert_eq!(std::fs::read_to_string(&b).unwrap(), "{\"v\": 1}");
        // Second broken attempt in a row: abort and revert the whole turn (a.json back to v1).
        match m.apply("s1", &w, "b.json", &b, "{\"v\" 2}") {
            MutationResult::Aborted { reverted, .. } => {
                assert_eq!(reverted, vec!["a.json".to_string()])
            }
            other => panic!("{other:?}"),
        }
        assert_eq!(std::fs::read_to_string(&a).unwrap(), "{\"v\": 1}");
        // The person can still apply the rejected attempt on purpose.
        m.force_apply_last("s1", "b.json").unwrap();
        assert_eq!(std::fs::read_to_string(&b).unwrap(), "{\"v\" 2}");
        let _ = std::fs::remove_dir_all(&w);
    }

    #[test]
    fn a_success_resets_the_failure_count() {
        let w = ws("reset");
        let f = w.join("c.json");
        std::fs::write(&f, "{}").unwrap();
        let m = TxnManager::new();
        m.begin_turn("s1", &w);
        assert!(matches!(
            m.apply("s1", &w, "c.json", &f, "{"),
            MutationResult::Rejected { .. }
        ));
        assert!(matches!(
            m.apply("s1", &w, "c.json", &f, "{\"ok\":1}"),
            MutationResult::Committed { .. }
        ));
        assert!(matches!(
            m.apply("s1", &w, "c.json", &f, "{"),
            MutationResult::Rejected { attempt: 1, .. }
        ));
        let _ = std::fs::remove_dir_all(&w);
    }
}
