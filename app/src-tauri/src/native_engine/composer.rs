//! What the message box offers while typing: `@` finds files and folders in the session's folder, `/` lists saved
//! commands (Markdown prompts, the same files Claude Code and OpenCode use).
//!
//! Commands, later folders win on the same name: `~/.config/opencode/command(s)`, `~/.claude/commands`,
//! `~/.random/commands`, then `<workspace>/.claude/commands`, `<workspace>/.random/commands`. A file in a subfolder
//! gets the name `folder:name`. Front matter: `description`, `argument-hint`. The body may use `$ARGUMENTS` (all
//! of what follows the command) and `$1`…`$9` (single words); the app fills them in when it sends
//! (`app/src/engine/composerSuggest.ts`, `expandCommand`).

use super::prompt::{front_matter_scalars, split_front_matter};
use serde::Serialize;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;

/// Most files a search looks at, so a huge folder (no git, many files) stays quick.
const MAX_SCANNED: usize = 50_000;
/// Folders a plain walk never enters (git repositories use git's own ignore rules instead).
const SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    ".next",
    ".venv",
    "venv",
    "__pycache__",
    ".cache",
    ".random",
];

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileHit {
    /// Relative to the session's folder, `/` separators; folders end with `/`.
    pub path: String,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SavedCommand {
    pub name: String,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub argument_hint: Option<String>,
    pub body: String,
    /// "personal" or "project".
    pub scope: String,
    pub file: String,
}

/// Every file in the folder (relative paths), using git's list when it is a repository.
fn all_files(root: &Path) -> Vec<String> {
    let git = Command::new("git")
        .arg("-C")
        .arg(root)
        .args([
            "ls-files",
            "--cached",
            "--others",
            "--exclude-standard",
            "-z",
        ])
        .output();
    if let Ok(out) = git
        && out.status.success()
    {
        return String::from_utf8_lossy(&out.stdout)
            .split('\0')
            .filter(|s| !s.is_empty())
            .take(MAX_SCANNED)
            .map(str::to_string)
            .collect();
    }
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in rd.flatten() {
            if out.len() >= MAX_SCANNED {
                return out;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            let Ok(ft) = entry.file_type() else { continue };
            if ft.is_symlink() {
                continue;
            }
            let abs = entry.path();
            if ft.is_dir() {
                if !SKIP_DIRS.contains(&name.as_str()) {
                    stack.push(abs);
                }
            } else if let Ok(rel) = abs.strip_prefix(root) {
                out.push(rel.to_string_lossy().replace('\\', "/"));
            }
        }
    }
    out
}

/// Higher is better; None = no match. Name matches beat path matches; earlier and shorter beat later and longer.
fn score(path: &str, query: &str) -> Option<i64> {
    if query.is_empty() {
        return Some(-(path.len() as i64));
    }
    let p = path.to_lowercase();
    let q = query.to_lowercase();
    let name = p.trim_end_matches('/').rsplit('/').next().unwrap_or(&p);
    let len = p.len() as i64;
    if name == q {
        return Some(10_000 - len);
    }
    // `session` → `Session.tsx` before `session-notes.md`.
    if name.split('.').next() == Some(q.as_str()) {
        return Some(9_000 - len);
    }
    if name.starts_with(&q) {
        return Some(8_000 - len);
    }
    if let Some(i) = name.find(&q) {
        return Some(6_000 - i as i64 - len);
    }
    if let Some(i) = p.find(&q) {
        return Some(4_000 - i as i64 - len);
    }
    // Letters in order (`sesstsx` → `screens/Session.tsx`).
    let mut it = p.chars();
    if q.chars().all(|c| it.any(|x| x == c)) {
        return Some(1_000 - len);
    }
    None
}

/// Files and folders under `root` matching `query`, best first.
pub fn search_files(root: &Path, query: &str, limit: usize) -> Vec<FileHit> {
    let query = query.trim().trim_start_matches("./");
    let files = all_files(root);
    let mut dirs: BTreeMap<String, ()> = BTreeMap::new();
    for f in &files {
        let mut acc = String::new();
        let parts: Vec<&str> = f.split('/').collect();
        for part in &parts[..parts.len().saturating_sub(1)] {
            acc.push_str(part);
            acc.push('/');
            dirs.insert(acc.clone(), ());
        }
    }
    let mut hits: Vec<(i64, FileHit)> = files
        .iter()
        .map(|f| (f.clone(), "file"))
        .chain(dirs.into_keys().map(|d| (d, "directory")))
        .filter_map(|(path, kind)| {
            score(&path, query).map(|s| {
                (
                    s,
                    FileHit {
                        path,
                        kind: kind.into(),
                    },
                )
            })
        })
        .collect();
    hits.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.path.cmp(&b.1.path)));
    hits.into_iter().take(limit).map(|(_, h)| h).collect()
}

fn command_dirs(workspace: &Path, home: &Path) -> Vec<(PathBuf, &'static str)> {
    vec![
        (
            home.join(".config").join("opencode").join("command"),
            "personal",
        ),
        (
            home.join(".config").join("opencode").join("commands"),
            "personal",
        ),
        (home.join(".claude").join("commands"), "personal"),
        (home.join(".random").join("commands"), "personal"),
        (workspace.join(".claude").join("commands"), "project"),
        (workspace.join(".random").join("commands"), "project"),
    ]
}

fn collect_commands(
    dir: &Path,
    prefix: &str,
    scope: &str,
    out: &mut BTreeMap<String, SavedCommand>,
) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
    entries.sort();
    for p in entries {
        let Some(stem) = p.file_stem().map(|s| s.to_string_lossy().to_string()) else {
            continue;
        };
        if p.is_dir() {
            // One level of folders, like Claude Code's namespaced commands.
            if prefix.is_empty() {
                collect_commands(&p, &format!("{stem}:"), scope, out);
            }
            continue;
        }
        if p.extension().is_none_or(|e| e != "md") {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&p) else {
            continue;
        };
        let (fm, body) = split_front_matter(&raw);
        let meta = front_matter_scalars(&fm);
        let body = body.trim().to_string();
        let description = meta
            .get("description")
            .cloned()
            .unwrap_or_else(|| body.lines().next().unwrap_or("").chars().take(80).collect());
        let name = format!("{prefix}{stem}");
        out.insert(
            name.clone(),
            SavedCommand {
                name,
                description,
                argument_hint: meta.get("argument-hint").cloned(),
                body,
                scope: scope.into(),
                file: p.to_string_lossy().to_string(),
            },
        );
    }
}

/// Saved commands for a folder, by name; project files win over personal ones.
pub fn list_commands(workspace: &Path, home: &Path) -> Vec<SavedCommand> {
    let mut out = BTreeMap::new();
    for (dir, scope) in command_dirs(workspace, home) {
        collect_commands(&dir, "", scope, &mut out);
    }
    out.into_values().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("random-composer-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn finds_files_and_folders_best_first_and_skips_heavy_folders() {
        let root = tmp("files");
        for f in [
            "src/screens/Session.tsx",
            "src/ui/SessionList.tsx",
            "docs/session-notes.md",
            "node_modules/x/session.js",
            "README.md",
        ] {
            let p = root.join(f);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, "x").unwrap();
        }
        let hits = search_files(&root, "session", 10);
        let paths: Vec<&str> = hits.iter().map(|h| h.path.as_str()).collect();
        assert_eq!(paths[0], "src/screens/Session.tsx");
        assert!(paths.contains(&"src/ui/SessionList.tsx"));
        assert!(!paths.iter().any(|p| p.contains("node_modules")));
        // Folders end with `/`; letters-in-order matches.
        let hits = search_files(&root, "scree", 5);
        assert!(
            hits.iter()
                .any(|h| h.path == "src/screens/" && h.kind == "directory")
        );
        assert!(
            search_files(&root, "sesstsx", 5)
                .iter()
                .any(|h| h.path == "src/screens/Session.tsx")
        );
        assert!(search_files(&root, "zzzz", 5).is_empty());
        assert_eq!(search_files(&root, "", 2).len(), 2);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn lists_commands_with_project_overriding_personal_and_folders_as_namespaces() {
        let home = tmp("home");
        let ws = tmp("ws");
        let personal = home.join(".claude").join("commands");
        std::fs::create_dir_all(personal.join("git")).unwrap();
        std::fs::write(
            personal.join("review.md"),
            "---\ndescription: Personal review\n---\nReview it.",
        )
        .unwrap();
        std::fs::write(
            personal.join("git").join("pr.md"),
            "Open a pull request for $ARGUMENTS",
        )
        .unwrap();
        std::fs::write(personal.join("notes.txt"), "not a command").unwrap();
        let project = ws.join(".random").join("commands");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(
            project.join("review.md"),
            "---\ndescription: Project review\nargument-hint: <file>\n---\nReview $1 against AGENTS.md.",
        )
        .unwrap();
        let list = list_commands(&ws, &home);
        let names: Vec<&str> = list.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, vec!["git:pr", "review"]);
        let review = &list[1];
        assert_eq!(review.description, "Project review");
        assert_eq!(review.scope, "project");
        assert_eq!(review.argument_hint.as_deref(), Some("<file>"));
        assert_eq!(list[0].description, "Open a pull request for $ARGUMENTS");
        let _ = std::fs::remove_dir_all(&home);
        let _ = std::fs::remove_dir_all(&ws);
    }
}
