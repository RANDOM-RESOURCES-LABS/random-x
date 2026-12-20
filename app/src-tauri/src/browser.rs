//! Per-project isolated browser profiles and native Tauri WebviewWindow launcher (H2 / G2 / D20).

use serde::Serialize;
use std::path::{Path, PathBuf};
use tauri::Manager;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserProfileInfo {
    pub profile_id: String,
    pub project_dir: String,
    pub profile_path: String,
    pub exists: bool,
    pub size_bytes: u64,
}

fn fnv1a_64(input: &str) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in input.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

/// Deterministic, filesystem- and label-safe profile id for a project folder.
pub fn profile_id_for_project(project_dir: &str) -> String {
    let norm = project_dir.trim();
    let base = Path::new(norm)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("project");
    let slug: String = base
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect::<String>()
        .trim_matches('-')
        .chars()
        .take(24)
        .collect();
    let prefix = if slug.is_empty() { "project" } else { &slug };
    format!("{prefix}-{:016x}", fnv1a_64(norm))
}

pub fn validate_browser_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Enter a URL to open.".into());
    }
    let parsed = tauri::Url::parse(trimmed).map_err(|e| format!("Invalid URL: {e}"))?;
    match parsed.scheme() {
        "http" | "https" => Ok(parsed.to_string()),
        other => Err(format!(
            "Refused unsupported URL scheme '{other}'. Only http and https are allowed."
        )),
    }
}

pub fn profiles_root() -> PathBuf {
    crate::engine::home_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join(".random")
        .join("browser-profiles")
}

pub fn profile_dir_in(root: &Path, project_dir: &str) -> PathBuf {
    root.join(profile_id_for_project(project_dir))
}

fn dir_size_bytes(path: &Path) -> u64 {
    let Ok(rd) = std::fs::read_dir(path) else {
        return 0;
    };
    let mut total = 0u64;
    for entry in rd.flatten() {
        let p = entry.path();
        if p.is_dir() {
            total = total.saturating_add(dir_size_bytes(&p));
        } else if let Ok(meta) = entry.metadata() {
            total = total.saturating_add(meta.len());
        }
    }
    total
}

fn build_profile_info(root: &Path, project_dir: &str) -> BrowserProfileInfo {
    let profile_id = profile_id_for_project(project_dir);
    let dir = root.join(&profile_id);
    let exists = dir.is_dir();
    BrowserProfileInfo {
        profile_id,
        project_dir: project_dir.to_string(),
        profile_path: dir.to_string_lossy().into_owned(),
        exists,
        size_bytes: if exists { dir_size_bytes(&dir) } else { 0 },
    }
}

pub fn forget_profile_in(root: &Path, project_dir: &str) -> Result<bool, String> {
    let dir = profile_dir_in(root, project_dir);
    if !dir.exists() {
        return Ok(false);
    }
    std::fs::remove_dir_all(&dir).map_err(|e| format!("Could not remove browser profile: {e}"))?;
    Ok(true)
}

// Not on the main thread: it would stop the window from drawing while this runs.
#[tauri::command(async)]
pub fn browser_profile_info(project_dir: String) -> BrowserProfileInfo {
    build_profile_info(&profiles_root(), &project_dir)
}

#[tauri::command(async)]
pub fn browser_list_profiles() -> Vec<BrowserProfileInfo> {
    let root = profiles_root();
    let Ok(rd) = std::fs::read_dir(&root) else {
        return Vec::new();
    };
    rd.flatten()
        .filter(|e| e.path().is_dir())
        .map(|e| {
            let pid = e.file_name().to_string_lossy().into_owned();
            let p = e.path();
            BrowserProfileInfo {
                profile_id: pid.clone(),
                project_dir: pid,
                profile_path: p.to_string_lossy().into_owned(),
                exists: true,
                size_bytes: dir_size_bytes(&p),
            }
        })
        .collect()
}

/// Open (or focus and navigate) an isolated per-project browser window for any http/https URL (including external sites like google.com).
#[tauri::command]
pub async fn browser_open_window(
    app: tauri::AppHandle,
    project_dir: String,
    url: String,
) -> Result<BrowserProfileInfo, String> {
    let clean_url = validate_browser_url(&url)?;
    let parsed = tauri::Url::parse(&clean_url).map_err(|e| format!("Invalid URL: {e}"))?;
    let root = profiles_root();
    let profile_id = profile_id_for_project(&project_dir);
    let profile_dir = root.join(&profile_id);
    std::fs::create_dir_all(&profile_dir)
        .map_err(|e| format!("Could not create browser profile directory: {e}"))?;

    let label = format!("browser-{profile_id}");
    if let Some(win) = app.get_webview_window(&label) {
        let _ = win.navigate(parsed);
        let _ = win.set_focus();
    } else {
        let title_project = Path::new(project_dir.trim())
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("Session");
        tauri::WebviewWindowBuilder::new(&app, &label, tauri::WebviewUrl::External(parsed))
            .title(format!("random browser · {title_project}"))
            .inner_size(1200.0, 820.0)
            .data_directory(profile_dir)
            .build()
            .map_err(|e| format!("Could not open browser window: {e}"))?;
    }
    Ok(build_profile_info(&root, &project_dir))
}

/// The browser panel's page: a real webview placed inside the main window over the panel (sites that refuse to be
/// framed, like most sign-in and search pages, load too). One per project, with that project's own profile.
fn embed_label(project_dir: &str) -> String {
    format!("embed-{}", profile_id_for_project(project_dir))
}

/// Show `url` in the panel's area (logical pixels from the window's top-left); creates the webview the first time.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn browser_embed_show(
    app: tauri::AppHandle,
    project_dir: String,
    url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    use tauri::Manager;
    let clean_url = validate_browser_url(&url)?;
    let parsed = tauri::Url::parse(&clean_url).map_err(|e| format!("Invalid URL: {e}"))?;
    let label = embed_label(&project_dir);
    let pos = tauri::LogicalPosition::new(x.max(0.0), y.max(0.0));
    let size = tauri::LogicalSize::new(width.max(1.0), height.max(1.0));
    if let Some(view) = app.get_webview(&label) {
        if view
            .url()
            // Same page (its address came back from the page itself): move it, do not reload it.
            .map(|u| u.as_str().trim_end_matches('/') != parsed.as_str().trim_end_matches('/'))
            .unwrap_or(true)
        {
            view.navigate(parsed).map_err(|e| e.to_string())?;
        }
        view.set_position(pos).map_err(|e| e.to_string())?;
        view.set_size(size).map_err(|e| e.to_string())?;
        view.show().map_err(|e| e.to_string())?;
        return Ok(());
    }
    let window = app
        .get_window("main")
        .ok_or("The main window is not open.")?;
    let profile_dir = profiles_root().join(profile_id_for_project(&project_dir));
    std::fs::create_dir_all(&profile_dir)
        .map_err(|e| format!("Could not create browser profile directory: {e}"))?;
    // Tell the panel where the page went (links clicked inside it) and when it is loading.
    let project_for_events = project_dir.clone();
    let builder = tauri::webview::WebviewBuilder::new(&label, tauri::WebviewUrl::External(parsed))
        .data_directory(profile_dir)
        .on_page_load(move |view, payload| {
            use tauri::Emitter;
            let loading = matches!(payload.event(), tauri::webview::PageLoadEvent::Started);
            let _ = view.app_handle().emit(
                "browser-embed-page",
                serde_json::json!({
                    "projectDir": project_for_events,
                    "url": payload.url().as_str(),
                    "loading": loading,
                }),
            );
        });
    window
        .add_child(builder, pos, size)
        .map_err(|e| format!("Could not open the page in the panel: {e}"))?;
    Ok(())
}

/// Follow the panel when it moves or changes size.
#[tauri::command]
pub async fn browser_embed_bounds(
    app: tauri::AppHandle,
    project_dir: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    use tauri::Manager;
    if let Some(view) = app.get_webview(&embed_label(&project_dir)) {
        view.set_position(tauri::LogicalPosition::new(x.max(0.0), y.max(0.0)))
            .map_err(|e| e.to_string())?;
        view.set_size(tauri::LogicalSize::new(width.max(1.0), height.max(1.0)))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Hide the page when the panel closes, another tab is shown or a menu opens over it; `close` drops it.
#[tauri::command]
pub async fn browser_embed_hide(
    app: tauri::AppHandle,
    project_dir: String,
    close: Option<bool>,
) -> Result<(), String> {
    use tauri::Manager;
    if let Some(view) = app.get_webview(&embed_label(&project_dir)) {
        if close.unwrap_or(false) {
            view.close().map_err(|e| e.to_string())?;
        } else {
            view.hide().map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// Give the keyboard back to the app's own page: a click anywhere in the app while the panel's page is open would
/// otherwise leave typing in that page (macOS keeps it first responder).
#[tauri::command]
pub async fn browser_focus_app(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;
    if let Some(main) = app.get_webview("main") {
        main.set_focus().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Back, forward or reload inside the panel's page.
#[tauri::command]
pub async fn browser_embed_go(
    app: tauri::AppHandle,
    project_dir: String,
    action: String,
) -> Result<(), String> {
    use tauri::Manager;
    let view = app
        .get_webview(&embed_label(&project_dir))
        .ok_or("No page is open in the panel.")?;
    match action.as_str() {
        "back" => view.eval("history.back()").map_err(|e| e.to_string()),
        "forward" => view.eval("history.forward()").map_err(|e| e.to_string()),
        "reload" => view.reload().map_err(|e| e.to_string()),
        _ => Err("Unknown browser action.".into()),
    }
}

#[tauri::command]
pub async fn browser_forget_project(
    app: tauri::AppHandle,
    project_dir: String,
) -> Result<bool, String> {
    let label = format!("browser-{}", profile_id_for_project(&project_dir));
    if let Some(win) = app.get_webview_window(&label) {
        let _ = win.close();
    }
    {
        use tauri::Manager;
        if let Some(view) = app.get_webview(&embed_label(&project_dir)) {
            let _ = view.close();
        }
    }
    forget_profile_in(&profiles_root(), &project_dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn isolates_profiles_per_project_and_forgets_only_target() {
        let root = std::env::temp_dir().join(format!("random-browser-h2-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);

        let proj_a = "/workspace/alpha-app";
        let proj_b = "/workspace/beta-app";
        let dir_a = profile_dir_in(&root, proj_a);
        let dir_b = profile_dir_in(&root, proj_b);
        assert_ne!(dir_a, dir_b);

        std::fs::create_dir_all(&dir_a).unwrap();
        std::fs::create_dir_all(&dir_b).unwrap();
        std::fs::write(dir_a.join("cookies.sqlite"), b"alpha-session").unwrap();
        std::fs::write(dir_b.join("cookies.sqlite"), b"beta-session").unwrap();

        assert!(forget_profile_in(&root, proj_a).unwrap());
        assert!(!dir_a.exists(), "project A profile should be deleted");
        assert!(dir_b.exists(), "project B profile must stay intact");
        assert_eq!(
            std::fs::read(dir_b.join("cookies.sqlite")).unwrap(),
            b"beta-session"
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_unsafe_urls_and_produces_distinct_profile_ids() {
        assert!(validate_browser_url("javascript:alert(1)").is_err());
        assert!(validate_browser_url("file:///etc/passwd").is_err());
        assert!(validate_browser_url("data:text/html,hi").is_err());
        assert!(validate_browser_url("").is_err());
        assert_eq!(
            validate_browser_url("https://google.com").unwrap(),
            "https://google.com/"
        );
        assert_eq!(
            validate_browser_url("http://localhost:5173").unwrap(),
            "http://localhost:5173/"
        );
        assert_ne!(
            profile_id_for_project("/repo/one"),
            profile_id_for_project("/repo/two")
        );
    }
}
