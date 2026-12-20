//! Persistent memory: one fact per file, an index the model reads at the start of every turn.
//!
//! Folders: global `~/.random/memory/`, project `<workspace>/.random/memory/`. Each entry is `<name>.md`:
//!
//! ```text
//! ---
//! name: short-kebab-name
//! description: one-line summary used to decide relevance
//! metadata:
//!   type: user | feedback | project | reference
//! ---
//! The fact. For feedback/project: **Why:** and **How to apply:** lines.
//! ```
//!
//! `MEMORY.md` in the same folder is the index, one line per entry: `- [Title](name.md) — description`.
//! The agent writes memory through the `memory` tool; the person edits it in the app. Both use this module.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

pub const INDEX_FILE: &str = "MEMORY.md";
pub const INDEX_MAX_LINES: usize = 200;
pub const INDEX_MAX_BYTES: usize = 25 * 1024;
pub const TYPES: &[&str] = &["user", "feedback", "project", "reference"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    Global,
    Project,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryEntry {
    pub name: String,
    pub description: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub body: String,
    pub scope: Scope,
    pub file: String,
    pub modified: u64,
}

pub fn dir_for(scope: Scope, home: &Path, workspace: &Path) -> PathBuf {
    match scope {
        Scope::Global => home.join(".random").join("memory"),
        Scope::Project => workspace.join(".random").join("memory"),
    }
}

/// Lowercase-dashed file-safe name.
pub fn slug(raw: &str) -> String {
    let mut out = String::new();
    let mut dash = false;
    for c in raw.trim().chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
            dash = false;
        } else if !dash && !out.is_empty() {
            out.push('-');
            dash = true;
        }
    }
    let out = out.trim_matches('-').to_string();
    out.chars().take(64).collect()
}

fn one_line(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn serialize(entry: &MemoryEntry) -> String {
    format!(
        "---\nname: {}\ndescription: {}\nmetadata:\n  type: {}\n---\n\n{}\n",
        entry.name,
        one_line(&entry.description),
        entry.kind,
        entry.body.trim()
    )
}

/// Parse an entry file. Tolerates a missing front matter (the whole file is the body).
pub fn parse(raw: &str, file: &str, scope: Scope, modified: u64) -> MemoryEntry {
    let stem = file.trim_end_matches(".md").to_string();
    let mut name = stem.clone();
    let mut description = String::new();
    let mut kind = "project".to_string();
    let mut body = raw.trim().to_string();
    if let Some(rest) = raw.strip_prefix("---")
        && let Some(end) = rest.find("\n---")
    {
        let fm = &rest[..end];
        body = rest[end + 4..].trim().to_string();
        for line in fm.lines() {
            let l = line.trim();
            if let Some(v) = l.strip_prefix("name:") {
                name = v.trim().to_string();
            } else if let Some(v) = l.strip_prefix("description:") {
                description = v.trim().to_string();
            } else if let Some(v) = l.strip_prefix("type:") {
                kind = v.trim().to_string();
            }
        }
    }
    if !TYPES.contains(&kind.as_str()) {
        kind = "project".into();
    }
    MemoryEntry {
        name,
        description,
        kind,
        body,
        scope,
        file: file.into(),
        modified,
    }
}

fn title_of(name: &str) -> String {
    let words: Vec<String> = name
        .split('-')
        .filter(|w| !w.is_empty())
        .map(|w| {
            let mut c = w.chars();
            match c.next() {
                Some(f) => f.to_uppercase().collect::<String>() + c.as_str(),
                None => String::new(),
            }
        })
        .collect();
    words.join(" ")
}

fn mtime(path: &Path) -> u64 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn list(dir: &Path, scope: Scope) -> Vec<MemoryEntry> {
    let mut out: Vec<MemoryEntry> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let file = e.file_name().to_string_lossy().to_string();
            if !file.ends_with(".md") || file == INDEX_FILE {
                return None;
            }
            let raw = std::fs::read_to_string(e.path()).ok()?;
            Some(parse(&raw, &file, scope, mtime(&e.path())))
        })
        .collect();
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// Rebuild `MEMORY.md` from the entry files (one line each).
pub fn rebuild_index(dir: &Path, scope: Scope) -> Result<(), String> {
    let entries = list(dir, scope);
    let mut body = String::new();
    for e in &entries {
        body.push_str(&format!(
            "- [{}]({}) — {}\n",
            title_of(&e.name),
            e.file,
            if e.description.is_empty() {
                "(no description)"
            } else {
                &e.description
            }
        ));
    }
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    std::fs::write(dir.join(INDEX_FILE), body).map_err(|e| e.to_string())
}

/// Create or update an entry (same name replaces), then rebuild the index.
pub fn save(
    dir: &Path,
    scope: Scope,
    name: &str,
    description: &str,
    kind: &str,
    body: &str,
) -> Result<MemoryEntry, String> {
    let name = slug(name);
    if name.is_empty() {
        return Err("Give the memory a short name, like prefers-small-commits.".into());
    }
    if body.trim().is_empty() {
        return Err("A memory needs the fact itself.".into());
    }
    let kind = if TYPES.contains(&kind) {
        kind
    } else {
        "project"
    };
    if body.len() > 8 * 1024 {
        return Err("Keep one fact per memory (under 8 KB).".into());
    }
    let file = format!("{name}.md");
    let entry = MemoryEntry {
        name: name.clone(),
        description: one_line(description).chars().take(200).collect(),
        kind: kind.into(),
        body: body.trim().into(),
        scope,
        file: file.clone(),
        modified: super::store::now_ms(),
    };
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    std::fs::write(dir.join(&file), serialize(&entry)).map_err(|e| e.to_string())?;
    rebuild_index(dir, scope)?;
    Ok(entry)
}

pub fn delete(dir: &Path, scope: Scope, name: &str) -> Result<bool, String> {
    let path = dir.join(format!("{}.md", slug(name)));
    if !path.exists() {
        return Ok(false);
    }
    std::fs::remove_file(&path).map_err(|e| e.to_string())?;
    rebuild_index(dir, scope)?;
    Ok(true)
}

/// The index text loaded into the system prompt (first 200 lines / 25 KB).
pub fn index_for_prompt(dir: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(dir.join(INDEX_FILE)).ok()?;
    let mut out = String::new();
    for line in raw.lines().take(INDEX_MAX_LINES) {
        if out.len() + line.len() + 1 > INDEX_MAX_BYTES {
            break;
        }
        out.push_str(line);
        out.push('\n');
    }
    let out = out.trim().to_string();
    if out.is_empty() { None } else { Some(out) }
}

/// Move a legacy single-file memory (`.random/memory.md`) into one entry, once.
pub fn migrate_legacy_file(legacy: &Path, dir: &Path, scope: Scope) -> Option<MemoryEntry> {
    let raw = std::fs::read_to_string(legacy).ok()?;
    if raw.trim().is_empty() || dir.join("legacy-notes.md").exists() {
        return None;
    }
    let e = save(
        dir,
        scope,
        "legacy-notes",
        "Notes kept before memory had one fact per entry",
        "project",
        &raw,
    )
    .ok()?;
    let _ = std::fs::rename(legacy, legacy.with_extension("md.migrated"));
    Some(e)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn save_parse_index_and_delete_round_trip() {
        let d = std::env::temp_dir().join(format!("random-mem-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let e = save(
            &d,
            Scope::Project,
            "Prefers Small Commits!",
            "Keep commits small",
            "feedback",
            "One change per commit.\n**Why:** easier review.",
        )
        .unwrap();
        assert_eq!(e.name, "prefers-small-commits");
        save(
            &d,
            Scope::Project,
            "api-host",
            "Staging API host",
            "reference",
            "staging.example.test",
        )
        .unwrap();
        let idx = index_for_prompt(&d).unwrap();
        assert!(idx.contains("- [Api Host](api-host.md) — Staging API host"));
        assert!(idx.contains("[Prefers Small Commits](prefers-small-commits.md)"));
        let all = list(&d, Scope::Project);
        assert_eq!(all.len(), 2);
        let back = all
            .iter()
            .find(|m| m.name == "prefers-small-commits")
            .unwrap();
        assert_eq!(back.kind, "feedback");
        assert!(back.body.contains("**Why:**"));
        // Same name replaces, does not duplicate.
        save(
            &d,
            Scope::Project,
            "api-host",
            "Prod API host",
            "reference",
            "api.example.test",
        )
        .unwrap();
        assert_eq!(list(&d, Scope::Project).len(), 2);
        assert!(delete(&d, Scope::Project, "api-host").unwrap());
        assert!(!index_for_prompt(&d).unwrap().contains("api-host"));
        assert!(save(&d, Scope::Project, "  ", "x", "user", "y").is_err());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn parses_files_without_front_matter_and_migrates_legacy() {
        let e = parse("just a note", "note.md", Scope::Global, 0);
        assert_eq!(e.name, "note");
        assert_eq!(e.body, "just a note");
        let d = std::env::temp_dir().join(format!("random-mem-legacy-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let legacy = d.join("memory.md");
        std::fs::write(&legacy, "old facts").unwrap();
        let mem = d.join("memory");
        assert!(migrate_legacy_file(&legacy, &mem, Scope::Project).is_some());
        assert!(index_for_prompt(&mem).unwrap().contains("legacy-notes.md"));
        assert!(!legacy.exists());
        let _ = std::fs::remove_dir_all(&d);
    }
}
