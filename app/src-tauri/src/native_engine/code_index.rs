//! Incremental code index & post-edit diagnostics (D38 N4).

use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolEntry {
    pub file: String,
    pub name: String,
    pub kind: String,
    pub line: usize,
}

#[derive(Debug, Clone)]
struct IndexedFile {
    mtime_ms: u128,
    symbols: Vec<SymbolEntry>,
}

#[derive(Default)]
pub struct CodeIndex {
    files: Mutex<HashMap<PathBuf, IndexedFile>>,
}

fn is_code_ext(path: &Path) -> bool {
    matches!(
        path.extension().and_then(|e| e.to_str()),
        Some("ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "rs" | "py")
    )
}

fn should_skip_dir(name: &str) -> bool {
    name.starts_with('.')
        || matches!(
            name,
            "node_modules" | "target" | "dist" | "build" | "__pycache__"
        )
}

fn extract_symbols(rel: &str, content: &str) -> Vec<SymbolEntry> {
    let mut out = Vec::new();
    for (idx, line) in content.lines().enumerate() {
        let trimmed = line.trim();
        let line_no = idx + 1;
        let candidates: &[(&str, &str)] = &[
            ("export async function ", "function"),
            ("export function ", "function"),
            ("async function ", "function"),
            ("function ", "function"),
            ("export class ", "class"),
            ("class ", "class"),
            ("export interface ", "interface"),
            ("interface ", "interface"),
            ("export type ", "type"),
            ("export const ", "const"),
            ("pub async fn ", "function"),
            ("pub fn ", "function"),
            ("fn ", "function"),
            ("pub struct ", "struct"),
            ("struct ", "struct"),
            ("pub enum ", "enum"),
            ("enum ", "enum"),
            ("def ", "function"),
        ];
        for (prefix, kind) in candidates {
            if let Some(rest) = trimmed.strip_prefix(prefix) {
                let name: String = rest
                    .chars()
                    .take_while(|c| c.is_alphanumeric() || *c == '_')
                    .collect();
                if !name.is_empty() {
                    out.push(SymbolEntry {
                        file: rel.into(),
                        name,
                        kind: (*kind).into(),
                        line: line_no,
                    });
                }
                break;
            }
        }
    }
    out
}

fn file_mtime_ms(path: &Path) -> u128 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn walk_code_files(dir: &Path, out: &mut Vec<PathBuf>, limit: usize) {
    if out.len() >= limit {
        return;
    }
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in rd.flatten() {
        if out.len() >= limit {
            break;
        }
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if path.is_dir() {
            if !should_skip_dir(&name) {
                walk_code_files(&path, out, limit);
            }
        } else if is_code_ext(&path) {
            out.push(path);
        }
    }
}

impl CodeIndex {
    pub fn new() -> Self {
        Self::default()
    }

    /// Incrementally index `root`: skips unchanged files by mtime and drops deleted files.
    /// Returns `(total_indexed, reparsed_count)`.
    pub fn update_workspace(&self, root: &Path) -> (usize, usize) {
        let mut discovered = Vec::new();
        walk_code_files(root, &mut discovered, 500);
        let discovered_set: std::collections::HashSet<PathBuf> =
            discovered.iter().cloned().collect();

        let mut guard = self.files.lock().unwrap();
        guard.retain(|p, _| discovered_set.contains(p));

        let mut reparsed = 0;
        for abs in discovered {
            let mtime = file_mtime_ms(&abs);
            if let Some(prev) = guard.get(&abs)
                && prev.mtime_ms == mtime
                && mtime > 0
            {
                continue;
            }
            if let Ok(content) = std::fs::read_to_string(&abs) {
                let rel = abs
                    .strip_prefix(root)
                    .unwrap_or(&abs)
                    .to_string_lossy()
                    .replace('\\', "/");
                let symbols = extract_symbols(&rel, &content);
                guard.insert(
                    abs,
                    IndexedFile {
                        mtime_ms: mtime,
                        symbols,
                    },
                );
                reparsed += 1;
            }
        }
        (guard.len(), reparsed)
    }

    pub fn query(&self, needle: &str, limit: usize) -> Vec<SymbolEntry> {
        let q = needle.trim().to_lowercase();
        let guard = self.files.lock().unwrap();
        let mut hits = Vec::new();
        for entry in guard.values() {
            for sym in &entry.symbols {
                if q.is_empty()
                    || sym.name.to_lowercase().contains(&q)
                    || sym.file.to_lowercase().contains(&q)
                {
                    hits.push(sym.clone());
                    if hits.len() >= limit {
                        return hits;
                    }
                }
            }
        }
        hits
    }

    pub fn indexed_file_count(&self) -> usize {
        self.files.lock().unwrap().len()
    }
}

/// Lightweight post-edit syntax diagnostics fed back to the agent after `write`/`edit`.
pub fn post_edit_diagnostics(workspace_root: &Path, rel_path: &str) -> Option<String> {
    let abs = workspace_root.join(rel_path);
    let ext = abs.extension().and_then(|e| e.to_str())?;
    let out = match ext {
        "js" | "mjs" | "cjs" => Command::new("node")
            .arg("--check")
            .arg(&abs)
            .output()
            .ok()?,
        "py" => Command::new("python3")
            .args(["-m", "py_compile"])
            .arg(&abs)
            .output()
            .ok()?,
        _ => return None,
    };
    if out.status.success() {
        None
    } else {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        if err.is_empty() {
            Some(format!("Syntax check failed for {rel_path}"))
        } else {
            Some(format!("Syntax check error in {rel_path}: {err}"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn incrementally_indexes_and_skips_unchanged_files() {
        let dir = std::env::temp_dir().join(format!("random-code-idx-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(
            dir.join("src/a.ts"),
            "export function greetUser() { return 1; }\n",
        )
        .unwrap();

        let idx = CodeIndex::new();
        let (total1, reparsed1) = idx.update_workspace(&dir);
        assert_eq!((total1, reparsed1), (1, 1));
        assert_eq!(idx.query("greet", 10).len(), 1);

        // Second pass with unchanged mtime skips re-parsing
        let (total2, reparsed2) = idx.update_workspace(&dir);
        assert_eq!((total2, reparsed2), (1, 0));

        // Add another file
        std::fs::write(
            dir.join("src/b.rs"),
            "pub struct EngineState { pub ok: bool }\n",
        )
        .unwrap();
        let (total3, reparsed3) = idx.update_workspace(&dir);
        assert_eq!((total3, reparsed3), (2, 1));
        assert_eq!(idx.query("EngineState", 10).len(), 1);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
