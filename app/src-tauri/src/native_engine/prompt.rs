//! What the model is told at the start of every request: who it is, the active agent's own instructions, the
//! person's instruction files (global and project), memory indexes and the skills it can load.
//!
//! Sources, in order (later ones are more specific):
//! - Agents: bundled `agents/` (app resources), `~/.config/opencode/agents`, `~/.random/agents`,
//!   `<workspace>/.random/agents`. Markdown with front matter (`description`, `mode`, `model`, `permission`).
//!   Config `agents.<id>` (description, permissions in rule form) is merged on top.
//! - Instructions: the config's `instructions` list, `~/.random/AGENTS.md`, `~/.claude/CLAUDE.md`,
//!   `~/.config/opencode/AGENTS.md`, Claude Code's memory index for the folder, then from the git root (or the
//!   workspace) down to the workspace: `AGENTS.md`, `CLAUDE.md`, `CLAUDE.local.md`, `.random/INSTRUCTIONS.md`.
//! - Memory: `~/.random/memory/MEMORY.md` and `<workspace>/.random/memory/MEMORY.md`.
//! - Skills: bundled `skills/`, `~/.config/opencode/skills`, `~/.claude/skills`, `~/.random/skills`,
//!   `<workspace>/.claude/skills`, `<workspace>/.random/skills` (folders with `SKILL.md`).

use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use super::memory;
use super::store::PermissionRule;

pub const INSTRUCTION_FILE_MAX: usize = 25 * 1024;
pub const INSTRUCTIONS_TOTAL_MAX: usize = 80 * 1024;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LoadedSource {
    /// "instructions" | "memory" | "skills" | "agent"
    pub kind: String,
    pub path: String,
    pub bytes: usize,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentDef {
    pub id: String,
    pub description: String,
    /// "primary" | "subagent" | "all"
    pub mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub prompt: String,
    pub permissions: Vec<PermissionRule>,
    pub read_only: bool,
    pub source: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SkillDef {
    pub name: String,
    pub description: String,
    pub path: String,
    pub source: String,
}

/// Directories bundled with the app (set once at startup from Tauri's resource dir).
static BUNDLED: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

pub fn set_bundled_dir(dir: PathBuf) {
    let _ = BUNDLED.set(dir);
}

pub fn bundled_dir() -> Option<&'static PathBuf> {
    BUNDLED.get()
}

/// Split `---\nfront\n---\nbody`.
pub fn split_front_matter(raw: &str) -> (String, String) {
    let raw = raw.trim_start_matches('\u{feff}');
    if let Some(rest) = raw.strip_prefix("---")
        && let Some(end) = rest.find("\n---")
    {
        let fm = rest[..end].trim_matches('\n').to_string();
        let body = rest[end + 4..]
            .trim_start_matches(['-', '\r', '\n'])
            .to_string();
        return (fm, body);
    }
    (String::new(), raw.to_string())
}

fn unquote(v: &str) -> String {
    v.trim().trim_matches('"').trim_matches('\'').to_string()
}

/// Top-level `key: value` lines of simple YAML front matter.
pub fn front_matter_scalars(fm: &str) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for line in fm.lines() {
        if line.starts_with(' ') || line.starts_with('\t') {
            continue;
        }
        if let Some((k, v)) = line.split_once(':') {
            let v = v.trim();
            if !v.is_empty() {
                out.insert(k.trim().to_string(), unquote(v));
            }
        }
    }
    out
}

/// OpenCode-style `permission:` block: `edit: allow`, `webfetch: ask`, `bash:` map of pattern → effect.
pub fn front_matter_permissions(fm: &str) -> Vec<PermissionRule> {
    let mut rules = Vec::new();
    let mut in_perm = false;
    let mut section: Option<String> = None;
    for line in fm.lines() {
        if !line.starts_with(' ') && !line.starts_with('\t') {
            in_perm = line.trim_start().starts_with("permission:");
            section = None;
            continue;
        }
        if !in_perm {
            continue;
        }
        let indent = line.len() - line.trim_start().len();
        let t = line.trim();
        let Some((k, v)) = t.split_once(':') else {
            continue;
        };
        let key = unquote(k);
        let val = unquote(v);
        if indent <= 2 {
            if val.is_empty() {
                section = Some(key);
            } else {
                section = None;
                let action = match key.as_str() {
                    "bash" => "shell",
                    "webfetch" => "web_fetch",
                    other => other,
                };
                rules.push(PermissionRule {
                    action: action.into(),
                    resource: "*".into(),
                    effect: val,
                });
            }
        } else if let Some(sec) = &section {
            let action = match sec.as_str() {
                "bash" => "shell",
                "external_directory" => "external_directory",
                other => other,
            };
            // A pattern key like `"git push*"` keeps its spaces; split_once took up to the first colon.
            let pattern = unquote(t.rsplit_once(':').map(|(p, _)| p).unwrap_or(k));
            let effect = unquote(t.rsplit_once(':').map(|(_, e)| e).unwrap_or(v));
            rules.push(PermissionRule {
                action: action.into(),
                resource: pattern,
                effect,
            });
        }
    }
    rules
}

fn read_capped(path: &Path, max: usize) -> Option<(String, bool)> {
    let raw = std::fs::read_to_string(path).ok()?;
    if raw.trim().is_empty() {
        return None;
    }
    if raw.len() <= max {
        return Some((raw, false));
    }
    let mut end = max;
    while !raw.is_char_boundary(end) {
        end -= 1;
    }
    Some((raw[..end].to_string(), true))
}

fn expand(p: &str, home: &Path) -> PathBuf {
    if let Some(rest) = p.strip_prefix("~/") {
        home.join(rest)
    } else {
        PathBuf::from(p)
    }
}

fn git_root(start: &Path) -> Option<PathBuf> {
    let mut cur = Some(start);
    while let Some(dir) = cur {
        if dir.join(".git").exists() {
            return Some(dir.to_path_buf());
        }
        cur = dir.parent();
    }
    None
}

/// Claude Code keeps a folder's memory in `~/.claude/projects/<folder path, every other character a dash>/memory/`.
pub fn claude_code_memory_index(home: &Path, workspace: &Path) -> PathBuf {
    let slug: String = workspace
        .to_string_lossy()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    home.join(".claude")
        .join("projects")
        .join(slug)
        .join("memory")
        .join("MEMORY.md")
}

/// Every instruction file that applies to this workspace, in load order, without duplicates.
pub fn instruction_files(workspace: &Path, home: &Path, config: Option<&Value>) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    let mut push = |p: PathBuf| {
        let canon = std::fs::canonicalize(&p).unwrap_or(p.clone());
        if p.is_file()
            && !out
                .iter()
                .any(|q| std::fs::canonicalize(q).unwrap_or(q.clone()) == canon)
        {
            out.push(p);
        }
    };
    if let Some(list) = config
        .and_then(|c| c.get("instructions"))
        .and_then(|v| v.as_array())
    {
        for item in list.iter().filter_map(|v| v.as_str()) {
            if item.contains('*') || item.starts_with("http") {
                continue; // globs and URLs are resolved by the installer, not at every turn
            }
            push(expand(item, home));
        }
    }
    push(home.join(".random").join("AGENTS.md"));
    // The person's own rules from the other tools they use, as those tools load them: Claude Code's
    // `~/.claude/CLAUDE.md` and OpenCode's `~/.config/opencode/AGENTS.md`.
    push(home.join(".claude").join("CLAUDE.md"));
    push(home.join(".config").join("opencode").join("AGENTS.md"));
    // Claude Code's memory for this folder (its index; the entries sit beside it).
    push(claude_code_memory_index(home, workspace));
    let top = git_root(workspace).unwrap_or_else(|| workspace.to_path_buf());
    let mut chain: Vec<PathBuf> = Vec::new();
    let mut cur = Some(workspace);
    while let Some(dir) = cur {
        chain.push(dir.to_path_buf());
        if dir == top || dir == home {
            break;
        }
        cur = dir.parent();
    }
    chain.reverse();
    for dir in chain {
        for name in ["AGENTS.md", "CLAUDE.md", "CLAUDE.local.md"] {
            push(dir.join(name));
        }
        push(dir.join(".random").join("INSTRUCTIONS.md"));
    }
    out
}

fn agent_dirs(workspace: &Path, home: &Path) -> Vec<(PathBuf, &'static str)> {
    let mut dirs = Vec::new();
    if let Some(b) = bundled_dir() {
        dirs.push((b.join("agents"), "bundled"));
    }
    dirs.push((
        home.join(".config").join("opencode").join("agents"),
        "installed",
    ));
    dirs.push((home.join(".random").join("agents"), "personal"));
    dirs.push((workspace.join(".random").join("agents"), "project"));
    dirs
}

const BASE_AGENTS: &[(&str, &str, &str)] = &[
    (
        "auto",
        "Auto: plans and builds end to end, checks its work, asks only before risky actions",
        "Work autonomously through the whole task: inspect, plan with todo_write, change, verify, report.",
    ),
    (
        "build",
        "Build: edits and runs commands, asks before risky ones",
        "Make the requested changes carefully and verify them.",
    ),
    (
        "plan",
        "Plan: read-only; studies the code and writes a plan with nothing left to guess",
        "Do not change files. Read what you need and produce a precise plan, listing decisions for the person with a recommendation.",
    ),
];

/// All agents: built-in base agents overlaid with agent files and config entries.
pub fn list_agents(workspace: &Path, home: &Path, config: Option<&Value>) -> Vec<AgentDef> {
    let mut map: BTreeMap<String, AgentDef> = BTreeMap::new();
    for (id, desc, prompt) in BASE_AGENTS {
        map.insert(
            (*id).into(),
            AgentDef {
                id: (*id).into(),
                description: (*desc).into(),
                mode: "primary".into(),
                model: None,
                prompt: (*prompt).into(),
                permissions: Vec::new(),
                read_only: *id == "plan",
                source: "built-in".into(),
            },
        );
    }
    for (dir, source) in agent_dirs(workspace, home) {
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        let mut files: Vec<PathBuf> = rd
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().is_some_and(|e| e == "md"))
            .collect();
        files.sort();
        for f in files {
            let Ok(raw) = std::fs::read_to_string(&f) else {
                continue;
            };
            let id = f
                .file_stem()
                .unwrap_or_default()
                .to_string_lossy()
                .to_string();
            let (fm, body) = split_front_matter(&raw);
            let scalars = front_matter_scalars(&fm);
            let permissions = front_matter_permissions(&fm);
            let read_only = permissions
                .iter()
                .any(|r| r.action == "edit" && r.resource == "*" && r.effect == "deny");
            map.insert(
                id.clone(),
                AgentDef {
                    id: id.clone(),
                    description: scalars.get("description").cloned().unwrap_or_default(),
                    mode: scalars.get("mode").cloned().unwrap_or_else(|| "all".into()),
                    model: scalars.get("model").cloned(),
                    prompt: body.trim().to_string(),
                    permissions,
                    read_only,
                    source: format!("{source}: {}", f.display()),
                },
            );
        }
    }
    if let Some(agents) = config
        .and_then(|c| c.get("agents"))
        .and_then(|v| v.as_object())
    {
        for (id, entry) in agents {
            let def = map.entry(id.clone()).or_insert_with(|| AgentDef {
                id: id.clone(),
                description: String::new(),
                mode: "primary".into(),
                model: None,
                prompt: String::new(),
                permissions: Vec::new(),
                read_only: false,
                source: "config".into(),
            });
            if let Some(d) = entry.get("description").and_then(|v| v.as_str()) {
                def.description = d.into();
            }
            if let Some(m) = entry.get("model").and_then(|v| v.as_str()) {
                def.model = Some(m.into());
            }
            if let Some(rules) = entry.get("permissions").and_then(|v| v.as_array()) {
                for r in rules {
                    if let Ok(rule) = serde_json::from_value::<PermissionRule>(r.clone()) {
                        def.permissions.push(rule);
                    }
                }
                def.read_only = def
                    .permissions
                    .iter()
                    .any(|r| r.action == "edit" && r.resource == "*" && r.effect == "deny");
            }
        }
    }
    map.into_values().collect()
}

fn skill_dirs(workspace: &Path, home: &Path) -> Vec<(PathBuf, &'static str)> {
    let mut dirs = Vec::new();
    if let Some(b) = bundled_dir() {
        dirs.push((b.join("skills"), "bundled"));
    }
    dirs.push((
        home.join(".config").join("opencode").join("skills"),
        "installed",
    ));
    dirs.push((home.join(".claude").join("skills"), "personal"));
    dirs.push((home.join(".random").join("skills"), "personal"));
    dirs.push((workspace.join(".claude").join("skills"), "project"));
    dirs.push((workspace.join(".random").join("skills"), "project"));
    dirs
}

/// Every skill (folder with `SKILL.md`); a more specific source replaces a same-named one.
pub fn list_skills(workspace: &Path, home: &Path) -> Vec<SkillDef> {
    let mut map: BTreeMap<String, SkillDef> = BTreeMap::new();
    for (dir, source) in skill_dirs(workspace, home) {
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        for e in rd.flatten() {
            let skill_md = e.path().join("SKILL.md");
            let Ok(raw) = std::fs::read_to_string(&skill_md) else {
                continue;
            };
            let (fm, _) = split_front_matter(&raw);
            let s = front_matter_scalars(&fm);
            let name = s
                .get("name")
                .cloned()
                .unwrap_or_else(|| e.file_name().to_string_lossy().to_string());
            map.insert(
                name.clone(),
                SkillDef {
                    name,
                    description: s.get("description").cloned().unwrap_or_default(),
                    path: skill_md.to_string_lossy().into_owned(),
                    source: source.into(),
                },
            );
        }
    }
    map.into_values().collect()
}

/// Body of one skill for the `skill` tool (front matter stripped, capped at 40 KB).
/// Skills from the person's Claude plugins (`~/.claude/plugins/synced`): too many to list in every prompt, so they
/// are found with the skill tool's `query` and loaded by name.
pub fn list_plugin_skills(home: &Path) -> Vec<SkillDef> {
    fn walk(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
        if depth == 0 || out.len() >= 2_000 {
            return;
        }
        let Ok(rd) = std::fs::read_dir(dir) else {
            return;
        };
        for e in rd.flatten() {
            let p = e.path();
            if p.file_name().is_some_and(|n| n == "SKILL.md") {
                out.push(p);
            } else if e.file_type().is_ok_and(|t| t.is_dir())
                && !p
                    .file_name()
                    .is_some_and(|n| n.to_string_lossy().starts_with('.') || n == "node_modules")
            {
                walk(&p, depth - 1, out);
            }
        }
    }
    let mut files = Vec::new();
    walk(
        &home.join(".claude").join("plugins").join("synced"),
        6,
        &mut files,
    );
    let mut map: BTreeMap<String, SkillDef> = BTreeMap::new();
    for f in files {
        let Ok(raw) = std::fs::read_to_string(&f) else {
            continue;
        };
        let (fm, _) = split_front_matter(&raw);
        let sc = front_matter_scalars(&fm);
        let Some(name) = sc.get("name").cloned().or_else(|| {
            f.parent()?
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
        }) else {
            continue;
        };
        map.entry(name.clone()).or_insert(SkillDef {
            name,
            description: sc.get("description").cloned().unwrap_or_default(),
            path: f.to_string_lossy().into_owned(),
            source: "plugin".into(),
        });
    }
    map.into_values().collect()
}

/// Skills whose name or description match every word of `query` (case ignored), best (name hits) first.
pub fn search_skills(skills: &[SkillDef], query: &str, limit: usize) -> Vec<SkillDef> {
    let words: Vec<String> = query
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| w.len() > 1)
        .map(str::to_lowercase)
        .collect();
    if words.is_empty() {
        return Vec::new();
    }
    let mut hits: Vec<(usize, &SkillDef)> = skills
        .iter()
        .filter_map(|s| {
            let name = s.name.to_lowercase();
            let all = format!("{name} {}", s.description.to_lowercase());
            let found = words.iter().filter(|w| all.contains(w.as_str())).count();
            (found > 0).then(|| {
                (
                    found * 10 + words.iter().filter(|w| name.contains(w.as_str())).count() * 5,
                    s,
                )
            })
        })
        .collect();
    hits.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.name.cmp(&b.1.name)));
    hits.into_iter()
        .take(limit)
        .map(|(_, s)| s.clone())
        .collect()
}

/// The skill tool: load one by name (own skills first, then plugin skills), or find some with `query`.
pub fn skill_tool(
    workspace: &Path,
    home: &Path,
    name: Option<&str>,
    query: Option<&str>,
) -> Result<String, String> {
    let own = list_skills(workspace, home);
    if let Some(n) = name.filter(|n| !n.trim().is_empty()) {
        if own.iter().any(|s| s.name == n) {
            return load_skill(workspace, home, n);
        }
        let plugins = list_plugin_skills(home);
        if let Some(s) = plugins.iter().find(|s| s.name == n) {
            return read_skill(s);
        }
        let mut all = own;
        all.extend(plugins);
        let near = search_skills(&all, n, 5);
        return Err(if near.is_empty() {
            format!("No skill named {n}. Search with `query`.")
        } else {
            format!(
                "No skill named {n}. Close matches: {}.",
                near.iter()
                    .map(|s| s.name.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            )
        });
    }
    let q = query
        .filter(|q| !q.trim().is_empty())
        .ok_or("Give a skill `name` to load, or a `query` to search.")?;
    let mut all = own;
    all.extend(list_plugin_skills(home));
    let found = search_skills(&all, q, 12);
    if found.is_empty() {
        return Ok(format!("No skill matches \"{q}\"."));
    }
    let mut out = format!("Skills matching \"{q}\" (load one with its name):\n");
    for s in found {
        let d: String = s.description.chars().take(200).collect();
        out.push_str(&format!("- {} ({}): {}\n", s.name, s.source, d));
    }
    Ok(out)
}

fn read_skill(skill: &SkillDef) -> Result<String, String> {
    let raw = std::fs::read_to_string(&skill.path).map_err(|e| e.to_string())?;
    let (_, body) = split_front_matter(&raw);
    let folder = Path::new(&skill.path)
        .parent()
        .map(|p| p.display().to_string())
        .unwrap_or_default();
    let body: String = body.chars().take(40_000).collect();
    Ok(format!(
        "Skill `{}` (files in {folder}):\n\n{body}",
        skill.name
    ))
}

pub fn load_skill(workspace: &Path, home: &Path, name: &str) -> Result<String, String> {
    let skill = list_skills(workspace, home)
        .into_iter()
        .find(|s| s.name == name)
        .ok_or_else(|| format!("No skill named {name}."))?;
    let raw = std::fs::read_to_string(&skill.path).map_err(|e| e.to_string())?;
    let (_, body) = split_front_matter(&raw);
    let folder = Path::new(&skill.path)
        .parent()
        .map(|p| p.display().to_string())
        .unwrap_or_default();
    let body: String = body.chars().take(40_000).collect();
    Ok(format!("Skill `{name}` (files in {folder}):\n\n{body}"))
}

pub struct SystemPrompt {
    pub text: String,
    pub sources: Vec<LoadedSource>,
}

/// Assemble the system prompt for a top-level session.
pub fn build_system_prompt(
    workspace: &Path,
    home: &Path,
    agent: &AgentDef,
    config: Option<&Value>,
    gateway_summary: &str,
) -> SystemPrompt {
    let mut sources = Vec::new();
    let mut text = format!(
        "You are RANDOM, a careful senior software engineer working as the `{}` agent in {}.\n\
         Today is {}. Platform: {}.\n\n\
         How you work:\n\
         - Inspect before you change: list, search, read the exact ranges you need. Never guess file contents.\n\
         - Track multi-step work with todo_write and keep it current.\n\
         - Make complete, working changes (no stubs or TODOs). Edit with exact text; read a file again after someone else changed it.\n\
         - Every file change goes through a verification gate. If it rejects a change, fix the cause; after a second rejection the turn is rolled back and the person decides.\n\
         - Run the project's own checks (tests, type checks, linters) after changing code and report the real results.\n\
         - Check what people will see, as a person would: after changing a page, screen or API with a web front, start it with the `server` tool (never `shell` for anything that keeps running) and open it with `look` at phone and desktop width, with `steps` for what you changed (click, type, press). Fix every console error, exception, failed request and layout problem it reports and look again; say it works only after a clean look.\n\
         - When a decision belongs to the person, use ask_user with 2-4 options, the recommended one first and marked (Recommended).\n\
         - Memory, unasked (as Claude Code does): save with the memory tool when the person states a preference, corrects you, confirms an approach, or you learn something about the project that is not in the code; update an entry instead of adding a duplicate; delete one that turned out wrong; one fact per entry; never store secrets. When the person says \"remember …\", save it.\n\
         - Instructions: when the person gives a lasting rule for this project (commands, conventions, \"always/never …\"), add it to the project's AGENTS.md (or CLAUDE.md if that is the file it uses) with a small exact edit, and say so in one line; personal rules for every project go to ~/.random/AGENTS.md. Instruction files load at the start of every turn.\n\
         - Load a skill with the skill tool when its description matches the task.\n\
         - Keep replies short and plain: what you did, what you found, what is next.\n\n\
         Sandbox: {}\n",
        agent.id,
        workspace.display(),
        today(),
        std::env::consts::OS,
        gateway_summary,
    );
    if agent.read_only {
        text.push_str("\nThis agent is read-only: do not write or edit files.\n");
    }
    if !agent.prompt.trim().is_empty() {
        text.push_str(&format!(
            "\n# Agent instructions ({})\n{}\n",
            agent.id,
            agent.prompt.trim()
        ));
        sources.push(LoadedSource {
            kind: "agent".into(),
            path: agent.source.clone(),
            bytes: agent.prompt.len(),
            truncated: false,
        });
    }
    let mut total = 0usize;
    for f in instruction_files(workspace, home, config) {
        if total >= INSTRUCTIONS_TOTAL_MAX {
            break;
        }
        let Some((body, truncated)) =
            read_capped(&f, INSTRUCTION_FILE_MAX.min(INSTRUCTIONS_TOTAL_MAX - total))
        else {
            continue;
        };
        total += body.len();
        text.push_str(&format!(
            "\n# Instructions from {}\n{}\n",
            f.display(),
            body.trim()
        ));
        sources.push(LoadedSource {
            kind: "instructions".into(),
            path: f.to_string_lossy().into_owned(),
            bytes: body.len(),
            truncated,
        });
    }
    for (scope, dir) in [
        (
            "global",
            memory::dir_for(memory::Scope::Global, home, workspace),
        ),
        (
            "project",
            memory::dir_for(memory::Scope::Project, home, workspace),
        ),
    ] {
        if let Some(idx) = memory::index_for_prompt(&dir) {
            text.push_str(&format!(
                "\n# Memory ({scope}) — index of {}; read an entry with the memory tool (action `read`) when it is relevant\n{}\n",
                dir.display(),
                idx
            ));
            sources.push(LoadedSource {
                kind: "memory".into(),
                path: dir.join(memory::INDEX_FILE).to_string_lossy().into_owned(),
                bytes: idx.len(),
                truncated: false,
            });
        }
    }
    let skills = list_skills(workspace, home);
    let plugin_skills = list_plugin_skills(home).len();
    if plugin_skills > 0 {
        text.push_str(&format!(
            "\nThe person's Claude plugins add {plugin_skills} more skills: find them with the skill tool's `query` (for example `query: \"video editing\"`) before saying something is not available.\n"
        ));
    }
    if !skills.is_empty() {
        text.push_str("\n# Skills (load one with the skill tool)\n");
        let mut bytes = 0;
        for s in &skills {
            let line = format!("- {}: {}\n", s.name, skill_blurb(&s.description));
            bytes += line.len();
            text.push_str(&line);
        }
        sources.push(LoadedSource {
            kind: "skills".into(),
            path: format!("{} skills", skills.len()),
            bytes,
            truncated: false,
        });
    }
    SystemPrompt { text, sources }
}

/// A skill's description cut to what picking it needs: its first sentence, at most 110 characters (the full text is
/// what the skill tool loads). Halves the skills list, which is sent with every model call.
pub fn skill_blurb(description: &str) -> String {
    let d = description.trim();
    let first = d.find(". ").map(|i| &d[..i + 1]).unwrap_or(d);
    if first.chars().count() <= 110 {
        return first.to_string();
    }
    let cut: String = first.chars().take(107).collect();
    format!("{}...", cut.trim_end())
}

/// What the agent can do this turn, said in words: weaker models otherwise claim they have no tools ("I cannot take
/// a screenshot") although the tools are in the request. Lists every tool by name with its first sentence, the
/// configured helpers for `spawn_subagent`, and how to handle pictures.
pub fn capabilities_section(tools: &[Value], agents: &[AgentDef], current_agent: &str) -> String {
    // Names only: each tool's description already travels in its definition (repeating them cost ~700 tokens on
    // every model call).
    let names: Vec<&str> = tools
        .iter()
        .filter_map(|t| t.pointer("/function/name").and_then(Value::as_str))
        .filter(|n| !n.is_empty())
        .collect();
    let mut out = format!(
        "\n# Your tools\nYou have all of these now (see their definitions); call them instead of saying you cannot: {}.\n",
        names.join(", ")
    );
    if names.contains(&"read_image") {
        out.push_str(
            "Pictures: when you need to know what a screenshot or image shows, call read_image (a model that sees \
             pictures answers your question). Do this again whenever you need another look.\n",
        );
    }
    let helpers: Vec<&AgentDef> = agents
        .iter()
        .filter(|a| a.mode != "primary" && a.id != current_agent)
        .collect();
    if names.contains(&"spawn_subagent") && !helpers.is_empty() {
        out.push_str("\n# Helpers (start one with spawn_subagent and `agent`: <name>)\n");
        for h in helpers {
            let d: String = h.description.chars().take(200).collect();
            out.push_str(&format!("- {}: {}\n", h.id, d));
        }
    }
    out
}

fn today() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = (secs / 86_400) as i64;
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}-{m:02}-{d:02}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("random-prompt-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn parses_agent_front_matter_permissions() {
        let fm = "description: \"Auto: builds\"\nmode: primary\npermission:\n  edit: allow\n  webfetch: allow\n  bash:\n    \"*\": allow\n    \"git push*\": ask\n    \"docker system prune*\": deny\n  task: allow\n";
        let s = front_matter_scalars(fm);
        assert_eq!(s["description"], "Auto: builds");
        let rules = front_matter_permissions(fm);
        assert!(rules.contains(&PermissionRule {
            action: "edit".into(),
            resource: "*".into(),
            effect: "allow".into()
        }));
        assert!(rules.contains(&PermissionRule {
            action: "shell".into(),
            resource: "git push*".into(),
            effect: "ask".into()
        }));
        assert!(rules.contains(&PermissionRule {
            action: "shell".into(),
            resource: "docker system prune*".into(),
            effect: "deny".into()
        }));
        assert!(rules.contains(&PermissionRule {
            action: "web_fetch".into(),
            resource: "*".into(),
            effect: "allow".into()
        }));
    }

    #[test]
    fn plugin_skills_are_found_and_loaded() {
        let home = std::env::temp_dir().join(format!("pskill-{}", uuid::Uuid::new_v4()));
        let d = home.join(".claude/plugins/synced/acct/pluginA/skills/video-editing");
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(
            d.join("SKILL.md"),
            "---\nname: video-editing\ndescription: Assemble a finished video on a timeline\n---\nCut the clips.",
        )
        .unwrap();
        let ws = home.join("ws");
        std::fs::create_dir_all(&ws).unwrap();
        let found = skill_tool(&ws, &home, None, Some("video timeline")).unwrap();
        assert!(
            found.contains("- video-editing (plugin): Assemble"),
            "{found}"
        );
        assert!(
            skill_tool(&ws, &home, Some("video-editing"), None)
                .unwrap()
                .contains("Cut the clips.")
        );
        let miss = skill_tool(&ws, &home, Some("video"), None).unwrap_err();
        assert!(miss.contains("video-editing"), "{miss}");
        assert!(skill_tool(&ws, &home, None, None).is_err());
        std::fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn capabilities_name_every_tool_and_the_helpers() {
        let tools = vec![
            serde_json::json!({ "type": "function", "function": { "name": "computer", "description": "Look at and work the screen. Takes screenshots." } }),
            serde_json::json!({ "type": "function", "function": { "name": "read_image", "description": "Have a model look at an image." } }),
            serde_json::json!({ "type": "function", "function": { "name": "spawn_subagent", "description": "Delegate." } }),
        ];
        let agent = |id: &str, mode: &str| AgentDef {
            id: id.into(),
            description: format!("{id} does things"),
            mode: mode.into(),
            model: None,
            prompt: String::new(),
            permissions: vec![],
            read_only: false,
            source: "test".into(),
        };
        let agents = vec![
            agent("auto", "primary"),
            agent("designer", "subagent"),
            agent("reviewer", "all"),
        ];
        let text = capabilities_section(&tools, &agents, "auto");
        assert!(
            text.contains(
                "call them instead of saying you cannot: computer, read_image, spawn_subagent."
            ),
            "{text}"
        );
        assert!(
            !text.contains("Takes screenshots"),
            "descriptions are not repeated: {text}"
        );
        assert_eq!(
            skill_blurb("Pick the right library. Then build with it."),
            "Pick the right library."
        );
        let long = skill_blurb(&"x".repeat(300));
        assert!(
            long.ends_with("...") && long.chars().count() == 110,
            "{long}"
        );
        assert!(text.contains("call read_image"), "{text}");
        assert!(text.contains("- designer: designer does things"), "{text}");
        assert!(text.contains("- reviewer: reviewer does things"), "{text}");
        assert!(!text.contains("- auto:"), "{text}");
        // No spawn_subagent (a helper's own turn): no helper list.
        assert!(!capabilities_section(&tools[..1], &agents, "auto").contains("# Helpers"));
    }

    #[test]
    fn claude_code_memory_folder_matches_its_naming() {
        let p = claude_code_memory_index(
            Path::new("/Users/alex"),
            Path::new("/Users/alex/projects/my cool-app"),
        );
        assert_eq!(
            p,
            Path::new(
                "/Users/alex/.claude/projects/-Users-alex-projects-my-cool-app/memory/MEMORY.md"
            )
        );
    }

    #[test]
    fn system_prompt_loads_instructions_memory_skills_and_agents() {
        let home = tmp("home");
        let ws = tmp("ws");
        std::fs::create_dir_all(ws.join(".git")).unwrap();
        std::fs::write(ws.join("AGENTS.md"), "Use pnpm, never npm.").unwrap();
        std::fs::write(ws.join("CLAUDE.md"), "Tests live in tests/.").unwrap();
        std::fs::create_dir_all(home.join(".random")).unwrap();
        std::fs::write(home.join(".random/AGENTS.md"), "Answer briefly.").unwrap();
        // The person's rules from Claude Code and OpenCode, and Claude Code's memory for this folder.
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        std::fs::write(home.join(".claude/CLAUDE.md"), "Code in Python.").unwrap();
        std::fs::create_dir_all(home.join(".config/opencode")).unwrap();
        std::fs::write(
            home.join(".config/opencode/AGENTS.md"),
            "Keep replies short.",
        )
        .unwrap();
        let cc_mem = claude_code_memory_index(&home, &ws);
        std::fs::create_dir_all(cc_mem.parent().unwrap()).unwrap();
        std::fs::write(&cc_mem, "- [Port](port.md) — dev port 5433").unwrap();
        let rules = home.join("rules.md");
        std::fs::write(&rules, "Money rules apply.").unwrap();
        memory::save(
            &memory::dir_for(memory::Scope::Project, &home, &ws),
            memory::Scope::Project,
            "db-port",
            "Dev DB port",
            "reference",
            "5433",
        )
        .unwrap();
        let skill = home.join(".claude/skills/pdf-tools");
        std::fs::create_dir_all(&skill).unwrap();
        std::fs::write(
            skill.join("SKILL.md"),
            "---\nname: pdf-tools\ndescription: Work with PDF files\n---\nUse qpdf.",
        )
        .unwrap();
        std::fs::create_dir_all(ws.join(".random/agents")).unwrap();
        std::fs::write(ws.join(".random/agents/reviewer.md"), "---\ndescription: Reviews diffs\nmode: subagent\npermission:\n  edit: deny\n---\nReview only.").unwrap();
        let config = serde_json::json!({ "instructions": [rules.to_string_lossy()] });

        let agents = list_agents(&ws, &home, Some(&config));
        let reviewer = agents.iter().find(|a| a.id == "reviewer").unwrap();
        assert!(reviewer.read_only);
        assert_eq!(reviewer.mode, "subagent");
        let auto = agents.iter().find(|a| a.id == "auto").unwrap().clone();

        let sp = build_system_prompt(&ws, &home, &auto, Some(&config), "on");
        for needle in [
            "Use pnpm, never npm.",
            "Tests live in tests/.",
            "Answer briefly.",
            "Code in Python.",
            "Keep replies short.",
            "dev port 5433",
            "Money rules apply.",
            "Db Port",
            "pdf-tools: Work with PDF files",
        ] {
            assert!(sp.text.contains(needle), "missing {needle}");
        }
        let kinds: Vec<&str> = sp.sources.iter().map(|s| s.kind.as_str()).collect();
        assert!(
            kinds.contains(&"instructions")
                && kinds.contains(&"memory")
                && kinds.contains(&"skills")
        );
        // Config file first, then global, then project files.
        let order: Vec<&String> = sp
            .sources
            .iter()
            .filter(|s| s.kind == "instructions")
            .map(|s| &s.path)
            .collect();
        assert!(order[0].ends_with("rules.md"));
        assert!(order.last().unwrap().ends_with("CLAUDE.md"));
        assert!(
            load_skill(&ws, &home, "pdf-tools")
                .unwrap()
                .contains("Use qpdf.")
        );
        let _ = std::fs::remove_dir_all(&home);
        let _ = std::fs::remove_dir_all(&ws);
    }
}
