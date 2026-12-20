//! random desktop shell. The window shows the web UI in `../src`; Rust provides native capabilities:
//! local engine lifecycle & keychain (`engine.rs`), proxy usage (`usage.rs`), native git review (`git.rs`),
//! Docker+Xvfb sandbox (`sandbox.rs`), git-backed snapshots (`snapshots.rs`), dev server port/health (`servers.rs`),
//! unified iOS/Android mobile control (`mobile.rs`), read-only DB & webhook inspectors (`inspectors.rs`),
//! and native spatial HITL screen capture (`hitl.rs`). Provider keys live with the engine (`src/engine/keys.ts`).

mod browser;
mod crash_log;
mod devservers;
mod downloads;
mod engine;
mod git;
mod hitl;
mod inspectors;
mod mobile;
mod native_engine;
mod power;
mod remote;
mod sandbox;
mod servers;
mod snapshots;
mod terminal;
mod usage;

use serde::Serialize;

/// What the start screen shows about this build.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub name: String,
    pub version: String,
    pub os: String,
}

/// Plain name of the operating system for people (Rust's `std::env::consts::OS` values).
pub fn os_label(os: &str) -> String {
    match os {
        "macos" => "macOS".into(),
        "windows" => "Windows".into(),
        "linux" => "Linux".into(),
        "ios" => "iOS".into(),
        "android" => "Android".into(),
        other => other.into(),
    }
}

pub fn build_info(name: &str, version: &str, os: &str) -> AppInfo {
    AppInfo {
        name: name.into(),
        version: version.into(),
        os: os_label(os),
    }
}

#[tauri::command]
fn app_info(app: tauri::AppHandle) -> AppInfo {
    let pkg = app.package_info();
    build_info(&pkg.name, &pkg.version.to_string(), std::env::consts::OS)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Before anything else: a crash leaves a report in ~/.random/logs.
    crash_log::install();
    let engine_state = native_engine::create_state();
    tauri::Builder::default()
        // First: opening the app again brings the open window forward instead of starting a second copy that would
        // write the same sessions and settings.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            use tauri::Manager;
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        .manage(engine_state.clone())
        .setup(move |app| {
            native_engine::start(app.handle(), engine_state.clone());
            let remote = remote::init(app.handle());
            tauri::Manager::manage(app, remote);
            Ok(())
        })
        .manage(terminal::create_state())
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event
                && power::tray_enabled()
            {
                let _ = window.hide();
                api.prevent_close();
            }
        })
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_notification::init())
        // A plain `#[tauri::command] fn` runs on the main thread and freezes the window while it works. Commands that
        // read files, list folders or start git / simulators are `#[tauri::command(async)]`: same code, run on
        // the async runtime. Keep new commands that touch the disk or the network that way.
        .invoke_handler(tauri::generate_handler![
            app_info,
            downloads::chat_file_save,
            downloads::chat_file_reveal,
            engine::engine_local,
            engine::machine_secret_set,
            engine::machine_secret_get,
            engine::machine_secret_delete,
            usage::proxy_usage,
            usage::proxy_usage_detected_dir,
            git::git_init,
            git::git_status,
            git::git_numstat,
            git::git_diff_file,
            git::git_diff_staged,
            git::git_stage_files,
            git::git_unstage_files,
            git::git_discard_file,
            git::git_commit,
            git::git_log,
            git::git_commit_diff,
            git::git_is_repo,
            git::git_worktree_add,
            git::git_worktree_remove,
            git::git_worktree_list,
            git::git_worktree_merge,
            sandbox::sandbox_status,
            sandbox::sandbox_exec,
            snapshots::workspace_snapshot_create,
            snapshots::workspace_snapshot_restore,
            devservers::dev_servers_view,
            devservers::dev_server_save,
            devservers::dev_server_remove,
            devservers::dev_server_start,
            devservers::dev_server_stop,
            devservers::dev_server_restart,
            devservers::dev_server_logs,
            mobile::mobile_list_devices,
            mobile::mobile_device_action,
            inspectors::db_inspect_readonly,
            inspectors::webhook_inspector_start,
            inspectors::webhook_inspector_list,
            hitl::hitl_capture_screen,
            hitl::hitl_cursor_context,
            hitl::hitl_set_hotkey,
            power::power_set_keep_awake,
            power::power_set_tray_enabled,
            power::app_check_updates,
            browser::browser_profile_info,
            browser::browser_list_profiles,
            browser::browser_open_window,
            browser::browser_forget_project,
            browser::browser_embed_show,
            browser::browser_embed_bounds,
            browser::browser_embed_hide,
            browser::browser_embed_go,
            browser::browser_focus_app,
            crash_log::log_frontend_error,
            crash_log::last_crash,
            native_engine::native_engine_status,
            native_engine::native_engine_session_list,
            native_engine::native_engine_subagent_list,
            native_engine::native_engine_session_create,
            native_engine::native_engine_session_get,
            native_engine::native_engine_session_update,
            native_engine::native_engine_session_remove,
            native_engine::native_engine_switch_agent,
            native_engine::native_engine_switch_model,
            native_engine::native_engine_messages,
            native_engine::native_engine_todos,
            native_engine::native_engine_prompt,
            native_engine::native_engine_interrupt,
            native_engine::native_engine_permission_list,
            native_engine::native_engine_permission_reply,
            native_engine::native_engine_file_list,
            native_engine::native_engine_make_folder,
            native_engine::native_engine_file_read,
            native_engine::native_engine_file_write,
            native_engine::native_engine_code_index_query,
            native_engine::native_engine_providers,
            native_engine::native_engine_models,
            native_engine::native_engine_model_default,
            native_engine::native_engine_session_diff,
            native_engine::native_engine_session_move,
            native_engine::native_engine_inbox,
            native_engine::native_engine_inbox_withdraw,
            native_engine::native_engine_permission_saved,
            native_engine::native_engine_permission_saved_remove,
            native_engine::native_engine_question_list,
            native_engine::native_engine_question_reply,
            native_engine::native_engine_question_cancel,
            native_engine::native_engine_file_hash,
            native_engine::native_engine_agents,
            native_engine::native_engine_skills,
            native_engine::native_engine_file_search,
            native_engine::native_engine_commands,
            native_engine::native_engine_active,
            native_engine::native_engine_messages_page,
            native_engine::native_engine_provider_key_set,
            remote::remote_status,
            remote::remote_set_enabled,
            remote::remote_new_code,
            remote::remote_set_share_new,
            remote::remote_remove_device,
            native_engine::native_engine_provider_key_remove,
            native_engine::native_engine_context_usage,
            native_engine::native_engine_context_loaded,
            native_engine::native_engine_compact,
            native_engine::native_engine_checkpoints,
            native_engine::native_engine_revert_turn,
            native_engine::native_engine_gateway_get,
            native_engine::native_engine_gateway_set,
            native_engine::native_engine_gateway_allow_host,
            native_engine::native_engine_gateway_recent,
            native_engine::native_engine_locks,
            native_engine::native_engine_memory_list,
            native_engine::native_engine_memory_save,
            native_engine::native_engine_memory_delete,
            native_engine::native_engine_mcp_status,
            native_engine::native_engine_config_path,
            native_engine::native_engine_quick,
            native_engine::native_engine_mcp_set_enabled,
            native_engine::native_engine_mcp_reload,
            native_engine::native_engine_mcp_sign_in,
            native_engine::native_engine_mcp_sign_out,
            native_engine::native_engine_settings_get,
            native_engine::native_engine_settings_set,
            native_engine::native_engine_telemetry_get,
            native_engine::native_engine_telemetry_set,
            native_engine::native_engine_traces,
            native_engine::native_engine_projects,
            native_engine::native_engine_shell,
            native_engine::shell_open_external_terminal,
            terminal::terminal_spawn,
            terminal::terminal_write,
            terminal::terminal_resize,
            terminal::terminal_kill
        ])
        .build(tauri::generate_context!())
        .expect("random could not start its window")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                use tauri::Manager;
                let state = app
                    .state::<native_engine::SharedNativeEngine>()
                    .inner()
                    .clone();
                tauri::async_runtime::block_on(state.mcp.shutdown_all());
                app.state::<terminal::SharedTerminalManager>().kill_all();
                devservers::global().stop_all();
                tauri::async_runtime::block_on(native_engine::look::shutdown());
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_known_systems_plainly() {
        assert_eq!(os_label("macos"), "macOS");
        assert_eq!(os_label("windows"), "Windows");
        assert_eq!(os_label("linux"), "Linux");
    }

    #[test]
    fn keeps_unknown_systems_as_given() {
        assert_eq!(os_label("freebsd"), "freebsd");
    }

    #[test]
    fn serialises_for_the_web_ui_in_camel_case() {
        let json = serde_json::to_value(build_info("random", "0.1.0", "macos")).unwrap();
        assert_eq!(
            json,
            serde_json::json!({ "name": "random", "version": "0.1.0", "os": "macOS" })
        );
    }
}
