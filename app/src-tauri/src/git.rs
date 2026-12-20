//! Native Git status, numstat, diff (including untracked synthesis), staging, discard, log, and commit commands
//! for the Review inspector. Uses `Command::new("git")` directly with `-C <directory>` and strict relative-path
//! validation (no shell interpolation).

use serde::Serialize;
use std::fs;
use std::path::Path;
use std::process::Command;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitNumstatResult {
    pub unstaged: String,
    pub staged: String,
}

fn validate_rel_path(path: &str) -> Result<(), String> {
    if path.is_empty() || path.len() > 1024 {
        return Err("Invalid file path.".into());
    }
    if path.starts_with('/')
        || path.starts_with('\\')
        || path.contains("..")
        || path.starts_with('-')
    {
        return Err(format!("Refused unsafe relative path: {path}"));
    }
    Ok(())
}

fn validate_commit_ref(sha: &str) -> Result<(), String> {
    if sha.is_empty() || sha.len() > 64 || sha.starts_with('-') {
        return Err("Invalid commit reference.".into());
    }
    if !sha.chars().all(|c| {
        c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-' || c == '~' || c == '^'
    }) {
        return Err("Invalid commit reference characters.".into());
    }
    Ok(())
}

fn run_git(directory: &str, args: &[&str]) -> Result<String, String> {
    if directory.is_empty() || !Path::new(directory).is_dir() {
        return Err("Project directory does not exist.".into());
    }
    let output = Command::new("git")
        .arg("-C")
        .arg(directory)
        .args(args)
        .output()
        .map_err(|e| format!("Could not run git: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("git exited with code {}", output.status.code().unwrap_or(1))
        } else {
            stderr
        });
    }
    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

fn synthesize_untracked_patch(directory: &str, path: &str) -> String {
    let full = Path::new(directory).join(path);
    let Ok(meta) = fs::metadata(&full) else {
        return String::new();
    };
    if !meta.is_file() || meta.len() > 262_144 {
        return String::new();
    }
    let Ok(bytes) = fs::read(&full) else {
        return String::new();
    };
    if bytes.contains(&0) {
        return format!(
            "diff --git a/{path} b/{path}\nnew file mode 100644\nBinary file ({} bytes)\n",
            bytes.len()
        );
    }
    let text = String::from_utf8_lossy(&bytes);
    let lines: Vec<&str> = text.lines().collect();
    let count = lines.len();
    let mut out = format!(
        "diff --git a/{path} b/{path}\nnew file mode 100644\n--- /dev/null\n+++ b/{path}\n@@ -0,0 +1,{count} @@\n"
    );
    for line in lines {
        out.push('+');
        out.push_str(line);
        out.push('\n');
    }
    out
}

/// Start tracking a folder with git (Changes → "Track with git"); a folder already tracked is left as it is.
#[tauri::command(async)]
pub fn git_init(directory: String) -> Result<(), String> {
    if !Path::new(&directory).is_dir() {
        return Err(format!("{directory} is not a folder."));
    }
    run_git(&directory, &["init"]).map(|_| ())
}

#[tauri::command(async)]
pub fn git_status(directory: String) -> Result<String, String> {
    run_git(&directory, &["status", "--porcelain=v1", "-b"])
}

#[tauri::command(async)]
pub fn git_numstat(directory: String) -> Result<GitNumstatResult, String> {
    let unstaged = run_git(&directory, &["diff", "--numstat"]).unwrap_or_default();
    let staged = run_git(&directory, &["diff", "--cached", "--numstat"]).unwrap_or_default();
    Ok(GitNumstatResult { unstaged, staged })
}

#[tauri::command(async)]
pub fn git_diff_file(directory: String, path: String, staged: bool) -> Result<String, String> {
    validate_rel_path(&path)?;
    let diff = if staged {
        run_git(&directory, &["diff", "--cached", "--", &path])?
    } else {
        run_git(&directory, &["diff", "--", &path])?
    };
    if !diff.trim().is_empty() || staged {
        return Ok(diff);
    }
    let st = run_git(&directory, &["status", "--porcelain=v1", "--", &path]).unwrap_or_default();
    if st.trim_start().starts_with("??") {
        return Ok(synthesize_untracked_patch(&directory, &path));
    }
    Ok(diff)
}

/// Every staged change as one text (summary first, then the patch), for drafting a commit message.
#[tauri::command(async)]
pub fn git_diff_staged(directory: String) -> Result<String, String> {
    let stat = run_git(&directory, &["diff", "--cached", "--stat"])?;
    if stat.trim().is_empty() {
        return Err("Nothing is staged yet.".into());
    }
    let patch = run_git(&directory, &["diff", "--cached", "--no-color"])?;
    Ok(format!("{stat}\n{patch}"))
}

#[tauri::command(async)]
pub fn git_stage_files(directory: String, paths: Vec<String>) -> Result<(), String> {
    if paths.is_empty() {
        return Ok(());
    }
    for p in &paths {
        validate_rel_path(p)?;
    }
    let mut args: Vec<&str> = vec!["add", "--"];
    args.extend(paths.iter().map(String::as_str));
    run_git(&directory, &args).map(|_| ())
}

#[tauri::command(async)]
pub fn git_unstage_files(directory: String, paths: Vec<String>) -> Result<(), String> {
    if paths.is_empty() {
        return Ok(());
    }
    for p in &paths {
        validate_rel_path(p)?;
    }
    let mut args: Vec<&str> = vec!["reset", "HEAD", "--"];
    args.extend(paths.iter().map(String::as_str));
    run_git(&directory, &args).map(|_| ())
}

#[tauri::command(async)]
pub fn git_discard_file(directory: String, path: String, untracked: bool) -> Result<(), String> {
    validate_rel_path(&path)?;
    if untracked {
        run_git(&directory, &["clean", "-f", "--", &path]).map(|_| ())
    } else {
        run_git(&directory, &["checkout", "--", &path]).map(|_| ())
    }
}

#[tauri::command(async)]
pub fn git_commit(directory: String, message: String) -> Result<String, String> {
    let clean = message.trim();
    if clean.is_empty() {
        return Err("Enter a commit message.".into());
    }
    run_git(&directory, &["commit", "-m", clean])
}

#[tauri::command(async)]
pub fn git_log(directory: String, limit: Option<u32>) -> Result<String, String> {
    let max = limit.unwrap_or(25).clamp(1, 100).to_string();
    run_git(
        &directory,
        &[
            "log",
            "-n",
            &max,
            "--pretty=format:%H%x1f%h%x1f%an%x1f%ar%x1f%s",
        ],
    )
}

#[tauri::command(async)]
pub fn git_commit_diff(directory: String, sha: String) -> Result<String, String> {
    validate_commit_ref(&sha)?;
    run_git(
        &directory,
        &["show", "--patch", "--stat", "--format=medium", &sha],
    )
}

// ---------- Worktrees (G5): parallel sessions in git worktrees ----------

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeInfo {
    pub path: String,
    /// Full ref from git (`refs/heads/x`); empty for a detached worktree.
    pub branch: String,
    pub head: String,
    /// Files changed in the worktree and not committed yet (tracked or untracked).
    pub changes: u32,
    /// Commits on the worktree's branch that the project's current branch does not have.
    pub ahead: u32,
}

/// Folder (relative to the project) that holds the app's worktrees; kept out of git by `.git/info/exclude`.
const WORKTREES_DIR: &str = ".random/worktrees";

fn validate_worktree_path(directory: &str, worktree_path: &str) -> Result<(), String> {
    if worktree_path.is_empty() || worktree_path.len() > 2048 {
        return Err("Invalid worktree path.".into());
    }
    if worktree_path.starts_with('-') || worktree_path.contains("..") {
        return Err(format!("Refused unsafe worktree path: {worktree_path}"));
    }
    let p = Path::new(worktree_path);
    if !p.is_absolute() {
        return Err("Worktree path must be absolute.".into());
    }
    // A worktree lives inside the project it belongs to (`<directory>/.random/worktrees/<slug>`), so the app never
    // touches folders outside the project.
    let Ok(rel) = p.strip_prefix(Path::new(directory)) else {
        return Err("Worktree path must be inside the project directory.".into());
    };
    if rel.as_os_str().is_empty() {
        return Err("Worktree path must be inside the project directory.".into());
    }
    Ok(())
}

fn validate_branch_name(branch: &str) -> Result<(), String> {
    if branch.is_empty() || branch.len() > 200 {
        return Err("Invalid branch name.".into());
    }
    if branch.starts_with('-') || branch.starts_with('.') || branch.contains("..") {
        return Err(format!("Refused unsafe branch name: {branch}"));
    }
    if branch.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("A branch name cannot contain spaces or line breaks.".into());
    }
    if branch
        .chars()
        .any(|c| matches!(c, '~' | '^' | ':' | '?' | '*' | '[' | '\\'))
        || branch.ends_with('/')
        || branch.ends_with(".lock")
        || branch.contains("@{")
        || branch.contains("//")
    {
        return Err(format!("\"{branch}\" is not a valid branch name."));
    }
    Ok(())
}

fn short_branch(full: &str) -> &str {
    full.strip_prefix("refs/heads/").unwrap_or(full)
}

/// Same file or folder, after resolving symlinks (macOS `/var` vs `/private/var`); falls back to the plain text.
fn same_path(a: &str, b: &str) -> bool {
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(x), Ok(y)) => x == y,
        _ => a.trim_end_matches('/') == b.trim_end_matches('/'),
    }
}

/// Keep `.random/worktrees/` out of `git status` of the project without touching its tracked `.gitignore`.
fn exclude_worktrees_dir(directory: &str) -> Result<(), String> {
    let common = run_git(directory, &["rev-parse", "--git-common-dir"])?;
    let common = common.trim();
    let common_path = if Path::new(common).is_absolute() {
        Path::new(common).to_path_buf()
    } else {
        Path::new(directory).join(common)
    };
    let info = common_path.join("info");
    fs::create_dir_all(&info).map_err(|e| format!("Could not prepare git's exclude file: {e}"))?;
    let exclude = info.join("exclude");
    let line = format!("/{WORKTREES_DIR}/");
    let current = fs::read_to_string(&exclude).unwrap_or_default();
    if current.lines().any(|l| l.trim() == line) {
        return Ok(());
    }
    let mut next = current;
    if !next.is_empty() && !next.ends_with('\n') {
        next.push('\n');
    }
    next.push_str("# random: parallel session worktrees\n");
    next.push_str(&line);
    next.push('\n');
    fs::write(&exclude, next).map_err(|e| format!("Could not update git's exclude file: {e}"))
}

fn count_lines(raw: &str) -> u32 {
    u32::try_from(raw.lines().filter(|l| !l.trim().is_empty()).count()).unwrap_or(u32::MAX)
}

/// The project's linked worktrees (not the project's own checkout), with uncommitted changes and unmerged commits.
fn list_worktrees(directory: &str) -> Result<Vec<WorktreeInfo>, String> {
    // Forget worktrees whose folders were deleted by hand, so their branches can be reused.
    let _ = run_git(directory, &["worktree", "prune"]);
    let raw = run_git(directory, &["worktree", "list", "--porcelain"])?;
    let mut list = parse_worktree_porcelain(raw);
    // git lists the main checkout first; a session folder that is itself a worktree is not one of its own worktrees.
    if !list.is_empty() {
        list.remove(0);
    }
    list.retain(|w| {
        !w.branch.is_empty() && !same_path(&w.path, directory) && Path::new(&w.path).is_dir()
    });
    for w in &mut list {
        w.changes = run_git(&w.path, &["status", "--porcelain"])
            .map(|s| count_lines(&s))
            .unwrap_or(0);
        let range = format!("HEAD..{}", w.branch);
        w.ahead = run_git(directory, &["rev-list", "--count", &range])
            .ok()
            .and_then(|s| s.trim().parse().ok())
            .unwrap_or(0);
    }
    Ok(list)
}

fn find_worktree(directory: &str, worktree_path: &str) -> Result<WorktreeInfo, String> {
    list_worktrees(directory)?
        .into_iter()
        .find(|w| same_path(&w.path, worktree_path))
        .ok_or_else(|| "That worktree no longer exists. Refresh the list.".to_string())
}

/// Whether a folder is inside a git work tree (the new-session worktree switch shows only then).
#[tauri::command(async)]
pub fn git_is_repo(directory: String) -> bool {
    run_git(&directory, &["rev-parse", "--is-inside-work-tree"]).is_ok_and(|s| s.trim() == "true")
}

#[tauri::command(async)]
pub fn git_worktree_add(
    directory: String,
    branch: String,
    worktree_path: String,
) -> Result<WorktreeInfo, String> {
    validate_branch_name(&branch)?;
    validate_worktree_path(&directory, &worktree_path)?;
    if !Path::new(&directory).is_dir() {
        return Err("Project directory does not exist.".into());
    }
    if !git_is_repo(directory.clone()) {
        return Err("This folder is not a git repository, so it cannot have worktrees.".into());
    }
    run_git(&directory, &["check-ref-format", "--branch", &branch])
        .map_err(|_| format!("\"{branch}\" is not a valid branch name."))?;
    if run_git(&directory, &["rev-parse", "--verify", "--quiet", "HEAD"]).is_err() {
        return Err(
            "This repository has no commits yet. Make a first commit, then start a worktree."
                .into(),
        );
    }
    let exists = format!("refs/heads/{branch}");
    if run_git(&directory, &["rev-parse", "--verify", "--quiet", &exists]).is_ok() {
        return Err(format!(
            "A branch named \"{branch}\" already exists. Pick another name."
        ));
    }
    if Path::new(&worktree_path).exists() {
        return Err(format!(
            "The folder {worktree_path} already exists. Pick another branch name."
        ));
    }
    exclude_worktrees_dir(&directory)?;
    // New branch from the project's current HEAD, checked out in its own folder.
    run_git(
        &directory,
        &["worktree", "add", "-b", &branch, &worktree_path],
    )?;
    let head = run_git(&worktree_path, &["rev-parse", "HEAD"]).unwrap_or_default();
    Ok(WorktreeInfo {
        path: worktree_path,
        branch: exists,
        head: head.trim().to_string(),
        changes: 0,
        ahead: 0,
    })
}

#[tauri::command(async)]
pub fn git_worktree_remove(
    directory: String,
    worktree_path: String,
    force: Option<bool>,
    branch: Option<String>,
) -> Result<(), String> {
    validate_worktree_path(&directory, &worktree_path)?;
    if !Path::new(&directory).is_dir() {
        return Err("Project directory does not exist.".into());
    }
    let do_force = force.unwrap_or(false);
    let found = find_worktree(&directory, &worktree_path)?;
    if let Some(b) = branch.as_deref().filter(|b| !b.is_empty()) {
        validate_branch_name(b)?;
        if short_branch(&found.branch) != b {
            return Err(format!(
                "{worktree_path} is not the worktree of branch \"{b}\"."
            ));
        }
    }
    if !do_force && found.changes > 0 {
        return Err(format!(
            "\"{}\" has {} uncommitted change(s). Commit them or discard the worktree.",
            short_branch(&found.branch),
            found.changes
        ));
    }
    let mut args: Vec<&str> = vec!["worktree", "remove"];
    if do_force {
        args.push("--force");
    }
    args.push(&worktree_path);
    run_git(&directory, &args)?;
    // Discarding a worktree drops its branch too. The worktree is already gone, so a branch that cannot be deleted
    // (already gone) is not an error here.
    if do_force && let Some(b) = branch.as_deref().filter(|b| !b.is_empty()) {
        let _ = run_git(&directory, &["branch", "-D", b]);
    }
    let _ = run_git(&directory, &["worktree", "prune"]);
    Ok(())
}

#[tauri::command(async)]
pub fn git_worktree_merge(
    directory: String,
    branch: String,
    worktree_path: String,
) -> Result<(), String> {
    validate_branch_name(&branch)?;
    validate_worktree_path(&directory, &worktree_path)?;
    if !Path::new(&directory).is_dir() {
        return Err("Project directory does not exist.".into());
    }
    let found = find_worktree(&directory, &worktree_path)?;
    if short_branch(&found.branch) != branch {
        return Err(format!(
            "{worktree_path} is not the worktree of branch \"{branch}\"."
        ));
    }
    // Uncommitted work would be lost when the worktree folder goes: refuse instead.
    if found.changes > 0 {
        return Err(format!(
            "\"{branch}\" has {} uncommitted change(s). Commit them in its session first (Changes → Commit), then merge.",
            found.changes
        ));
    }
    // Merge into the project's current branch. A failed merge (conflicts, the project's own uncommitted changes in
    // the way) is undone so the project is left as it was, and the worktree and branch stay for another try.
    let message = format!("Merge {branch} (worktree)");
    if let Err(e) = run_git(
        &directory,
        &["merge", "--no-ff", "--no-edit", "-m", &message, &branch],
    ) {
        let conflicts =
            run_git(&directory, &["diff", "--name-only", "--diff-filter=U"]).unwrap_or_default();
        let in_merge = run_git(
            &directory,
            &["rev-parse", "--verify", "--quiet", "MERGE_HEAD"],
        )
        .is_ok();
        if in_merge {
            let _ = run_git(&directory, &["merge", "--abort"]);
        }
        let files: Vec<&str> = conflicts.lines().filter(|l| !l.trim().is_empty()).collect();
        return Err(if files.is_empty() {
            format!("\"{branch}\" could not be merged; nothing was changed. Git said: {e}")
        } else {
            format!(
                "\"{branch}\" conflicts with the project in {}. Nothing was changed; the worktree is kept so you can resolve it there.",
                files.join(", ")
            )
        });
    }
    // Clean worktree: --force only lets ignored files (node_modules, build output) go with it.
    run_git(
        &directory,
        &["worktree", "remove", "--force", &worktree_path],
    )?;
    run_git(&directory, &["branch", "-d", &branch])?;
    let _ = run_git(&directory, &["worktree", "prune"]);
    Ok(())
}

#[tauri::command(async)]
pub fn git_worktree_list(directory: String) -> Result<Vec<WorktreeInfo>, String> {
    if !Path::new(&directory).is_dir() {
        return Err("Project directory does not exist.".into());
    }
    list_worktrees(&directory)
}

/** Parse `git worktree list --porcelain` blocks into worktree infos. */
fn parse_worktree_porcelain(raw: String) -> Vec<WorktreeInfo> {
    let mut out: Vec<WorktreeInfo> = Vec::new();
    let mut cur: Option<WorktreeInfo> = None;
    for line in raw.split('\n') {
        let line = line.trim_end();
        if line.is_empty() {
            if let Some(w) = cur.take() {
                out.push(w);
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("worktree ") {
            if let Some(w) = cur.take() {
                out.push(w);
            }
            cur = Some(WorktreeInfo {
                path: rest.trim().to_string(),
                branch: String::new(),
                head: String::new(),
                changes: 0,
                ahead: 0,
            });
            continue;
        }
        let Some(w) = cur.as_mut() else { continue };
        if let Some(rest) = line.strip_prefix("HEAD ") {
            w.head = rest.trim().to_string();
        } else if let Some(rest) = line.strip_prefix("branch ") {
            w.branch = rest.trim().to_string();
        }
    }
    if let Some(w) = cur {
        out.push(w);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_worktree_porcelain() {
        let raw = [
            "worktree /repo",
            "HEAD abc123",
            "branch refs/heads/main",
            "",
            "worktree /repo/.random/worktrees/foo",
            "HEAD def456",
            "branch refs/heads/random-foo",
            "",
        ]
        .join("\n");
        let list = parse_worktree_porcelain(raw);
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].path, "/repo");
        assert_eq!(list[0].branch, "refs/heads/main");
        assert_eq!(list[1].path, "/repo/.random/worktrees/foo");
        assert_eq!(list[1].branch, "refs/heads/random-foo");
    }

    #[test]
    fn validates_worktree_paths() {
        assert!(validate_worktree_path("/repo", "/repo/.random/worktrees/x").is_ok());
        assert!(validate_worktree_path("/repo", "/etc/passwd").is_err());
        assert!(validate_worktree_path("/repo", "../escape").is_err());
        assert!(validate_worktree_path("/repo", "relative").is_err());
    }

    #[test]
    fn validates_branch_names() {
        assert!(validate_branch_name("random-feature").is_ok());
        assert!(validate_branch_name("").is_err());
        assert!(validate_branch_name("..").is_err());
        assert!(validate_branch_name("feature/login").is_ok());
        assert!(validate_branch_name("a b").is_err());
        assert!(validate_branch_name("x~1").is_err());
        assert!(validate_branch_name("x.lock").is_err());
    }

    #[test]
    fn rejects_path_traversal_and_flag_injection() {
        assert!(validate_rel_path("../secret").is_err());
        assert!(validate_rel_path("/etc/passwd").is_err());
        assert!(validate_rel_path("--all").is_err());
        assert!(validate_rel_path("src/App.tsx").is_ok());
    }

    #[test]
    fn validates_commit_refs() {
        assert!(validate_commit_ref("--exec=bad").is_err());
        assert!(validate_commit_ref("abc1234; rm -rf").is_err());
        assert!(validate_commit_ref("d2df8d5").is_ok());
        assert!(validate_commit_ref("HEAD~1").is_ok());
    }

    /// A fresh repo with one commit, in its own temp folder (canonical path, so macOS `/private/var` matches).
    fn temp_repo(tag: &str) -> (std::path::PathBuf, String) {
        let raw = std::env::temp_dir().join(format!("random-wt-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&raw);
        fs::create_dir_all(&raw).unwrap();
        let dir = fs::canonicalize(&raw).unwrap();
        let d = dir.to_string_lossy().to_string();
        run_git(&d, &["init", "-q", "-b", "main"]).unwrap();
        run_git(&d, &["config", "user.email", "t@t"]).unwrap();
        run_git(&d, &["config", "user.name", "t"]).unwrap();
        run_git(&d, &["config", "commit.gpgsign", "false"]).unwrap();
        fs::write(dir.join("README.md"), "# hi\n").unwrap();
        run_git(&d, &["add", "README.md"]).unwrap();
        run_git(&d, &["commit", "-q", "-m", "base"]).unwrap();
        (dir, d)
    }

    fn wt_path(dir: &Path, slug: &str) -> String {
        dir.join(".random")
            .join("worktrees")
            .join(slug)
            .to_string_lossy()
            .to_string()
    }

    fn commit_file(repo: &str, name: &str, body: &str, msg: &str) {
        fs::write(Path::new(repo).join(name), body).unwrap();
        run_git(repo, &["add", name]).unwrap();
        run_git(repo, &["commit", "-q", "-m", msg]).unwrap();
    }

    #[test]
    fn worktree_flow_add_work_merge_remove() {
        let (dir, d) = temp_repo("flow");
        let wt = wt_path(&dir, "fix-thing");
        let made = git_worktree_add(d.clone(), "fix-thing".into(), wt.clone()).unwrap();
        assert_eq!(made.branch, "refs/heads/fix-thing");
        assert!(Path::new(&wt).join("README.md").is_file());
        // The worktrees folder stays out of the project's own status.
        assert_eq!(run_git(&d, &["status", "--porcelain"]).unwrap().trim(), "");
        // Adding twice does not duplicate the exclude line.
        let wt2 = wt_path(&dir, "other");
        git_worktree_add(d.clone(), "other".into(), wt2.clone()).unwrap();
        let exclude = fs::read_to_string(dir.join(".git/info/exclude")).unwrap();
        assert_eq!(exclude.matches("/.random/worktrees/").count(), 1);

        // Work in the worktree: an uncommitted file shows as a change, a commit as "ahead".
        fs::write(Path::new(&wt).join("change.txt"), "x\n").unwrap();
        let list = git_worktree_list(d.clone()).unwrap();
        assert_eq!(list.len(), 2, "the project's own checkout is not listed");
        let w = list
            .iter()
            .find(|w| w.branch == "refs/heads/fix-thing")
            .unwrap();
        assert_eq!((w.changes, w.ahead), (1, 0));

        // Merging with uncommitted work is refused and nothing moves.
        let err = git_worktree_merge(d.clone(), "fix-thing".into(), wt.clone()).unwrap_err();
        assert!(err.contains("uncommitted"), "{err}");
        assert!(Path::new(&wt).is_dir());

        run_git(&wt, &["add", "change.txt"]).unwrap();
        run_git(&wt, &["commit", "-q", "-m", "work"]).unwrap();
        let w = git_worktree_list(d.clone())
            .unwrap()
            .into_iter()
            .find(|w| w.branch == "refs/heads/fix-thing")
            .unwrap();
        assert_eq!((w.changes, w.ahead), (0, 1));

        git_worktree_merge(d.clone(), "fix-thing".into(), wt.clone()).unwrap();
        assert!(!Path::new(&wt).exists());
        assert!(dir.join("change.txt").is_file(), "the work is on main now");
        assert!(
            run_git(&d, &["branch", "--list", "fix-thing"])
                .unwrap()
                .trim()
                .is_empty()
        );
        assert!(
            run_git(&d, &["log", "-1", "--format=%s"])
                .unwrap()
                .contains("Merge fix-thing")
        );

        // Discard the other one: worktree and branch go.
        git_worktree_remove(d.clone(), wt2.clone(), Some(true), Some("other".into())).unwrap();
        assert!(!Path::new(&wt2).exists());
        assert!(
            run_git(&d, &["branch", "--list", "other"])
                .unwrap()
                .trim()
                .is_empty()
        );
        assert!(git_worktree_list(d.clone()).unwrap().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn merge_conflict_is_undone_and_worktree_kept() {
        let (dir, d) = temp_repo("conflict");
        let wt = wt_path(&dir, "clash");
        git_worktree_add(d.clone(), "clash".into(), wt.clone()).unwrap();
        commit_file(&wt, "README.md", "# from worktree\n", "wt");
        commit_file(&d, "README.md", "# from main\n", "main");
        let err = git_worktree_merge(d.clone(), "clash".into(), wt.clone()).unwrap_err();
        assert!(err.contains("README.md"), "{err}");
        assert!(run_git(&d, &["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]).is_err());
        assert_eq!(run_git(&d, &["status", "--porcelain"]).unwrap().trim(), "");
        assert_eq!(
            fs::read_to_string(dir.join("README.md")).unwrap(),
            "# from main\n"
        );
        assert!(Path::new(&wt).is_dir());
        assert!(
            !run_git(&d, &["branch", "--list", "clash"])
                .unwrap()
                .trim()
                .is_empty()
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn add_refuses_bad_input_and_remove_guards_other_branches() {
        let (dir, d) = temp_repo("guards");
        let wt = wt_path(&dir, "a");
        git_worktree_add(d.clone(), "a".into(), wt.clone()).unwrap();
        let again = git_worktree_add(d.clone(), "a".into(), wt_path(&dir, "a2")).unwrap_err();
        assert!(again.contains("already exists"), "{again}");
        assert!(git_worktree_add(d.clone(), "has space".into(), wt_path(&dir, "x")).is_err());
        assert!(git_worktree_add(d.clone(), "x".into(), "/tmp/outside".into()).is_err());
        // Not a git repo.
        let plain = std::env::temp_dir().join(format!("random-wt-plain-{}", std::process::id()));
        fs::create_dir_all(&plain).unwrap();
        let p = fs::canonicalize(&plain)
            .unwrap()
            .to_string_lossy()
            .to_string();
        let err = git_worktree_add(p.clone(), "x".into(), format!("{p}/.random/worktrees/x"))
            .unwrap_err();
        assert!(err.contains("not a git repository"), "{err}");
        assert!(!git_is_repo(p));
        let _ = fs::remove_dir_all(&plain);
        // Discarding with a branch that is not the worktree's never deletes that other branch.
        let err = git_worktree_remove(d.clone(), wt.clone(), Some(true), Some("main".into()))
            .unwrap_err();
        assert!(err.contains("not the worktree"), "{err}");
        assert!(Path::new(&wt).is_dir());
        // A plain remove refuses uncommitted work.
        fs::write(Path::new(&wt).join("new.txt"), "x").unwrap();
        let err = git_worktree_remove(d.clone(), wt.clone(), Some(false), None).unwrap_err();
        assert!(err.contains("uncommitted"), "{err}");
        // A folder deleted by hand is forgotten, and its branch name can be used again.
        fs::remove_dir_all(&wt).unwrap();
        assert!(git_worktree_list(d.clone()).unwrap().is_empty());
        run_git(&d, &["branch", "-D", "a"]).unwrap();
        git_worktree_add(d.clone(), "a".into(), wt.clone()).unwrap();
        assert!(git_is_repo(d));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn add_refuses_a_repo_without_commits() {
        let raw = std::env::temp_dir().join(format!("random-wt-empty-{}", std::process::id()));
        let _ = fs::remove_dir_all(&raw);
        fs::create_dir_all(&raw).unwrap();
        let d = fs::canonicalize(&raw)
            .unwrap()
            .to_string_lossy()
            .to_string();
        run_git(&d, &["init", "-q"]).unwrap();
        let err = git_worktree_add(d.clone(), "x".into(), format!("{d}/.random/worktrees/x"))
            .unwrap_err();
        assert!(err.contains("no commits"), "{err}");
        let _ = fs::remove_dir_all(&raw);
    }

    #[test]
    fn staged_diff_lists_summary_then_patch() {
        let raw = std::env::temp_dir().join(format!("random-staged-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&raw);
        fs::create_dir_all(&raw).unwrap();
        let d = fs::canonicalize(&raw)
            .unwrap()
            .to_string_lossy()
            .to_string();
        run_git(&d, &["init"]).unwrap();
        run_git(&d, &["config", "user.email", "t@t"]).unwrap();
        run_git(&d, &["config", "user.name", "t"]).unwrap();
        assert!(git_diff_staged(d.clone()).is_err());
        fs::write(Path::new(&d).join("a.txt"), "hello\n").unwrap();
        run_git(&d, &["add", "a.txt"]).unwrap();
        let out = git_diff_staged(d.clone()).unwrap();
        let stat_at = out.find("a.txt | 1 +").unwrap();
        let patch_at = out.find("+hello").unwrap();
        assert!(stat_at < patch_at);
        let _ = fs::remove_dir_all(&raw);
    }
}
