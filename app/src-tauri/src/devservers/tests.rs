use super::*;

fn dir(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!(
        "random-devservers-{name}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&d).unwrap();
    d
}

#[test]
fn saves_in_claude_codes_launch_json_keeping_what_else_is_there() {
    let d = dir("save");
    std::fs::create_dir_all(d.join(".claude")).unwrap();
    std::fs::write(
        d.join(LAUNCH_FILE),
        r#"{ "version": "0.0.1", "compounds": [], "configurations": [
            { "name": "web", "runtimeExecutable": "npm", "runtimeArgs": ["run", "dev"], "port": 5173 }
        ] }"#,
    )
    .unwrap();
    let list = save_one(
        &d,
        ServerConfig::from_command("api", "python3 -m http.server $PORT", Some(8000)),
    )
    .unwrap();
    assert_eq!(list.len(), 2);
    let raw: Value =
        serde_json::from_str(&std::fs::read_to_string(d.join(LAUNCH_FILE)).unwrap()).unwrap();
    assert_eq!(raw["version"], "0.0.1");
    assert!(raw.get("compounds").is_some(), "other keys kept");
    assert_eq!(raw["configurations"][0]["runtimeArgs"][1], "dev");
    assert_eq!(raw["configurations"][1]["port"], 8000);
    // Same name replaces.
    let list = save_one(
        &d,
        ServerConfig::from_command("api", "uvicorn main:app", None),
    )
    .unwrap();
    assert_eq!(list.len(), 2);
    assert_eq!(list[1].runtime_executable, "uvicorn");
    assert_eq!(list[1].runtime_args, ["main:app"]);
    assert_eq!(list[1].display(), "uvicorn main:app");
    // A whole line from the window's form is split like launch.json keeps it.
    let typed = ServerConfig {
        name: "docs".into(),
        runtime_executable: "npx serve -l $PORT".into(),
        ..Default::default()
    };
    let list = save_one(&d, typed).unwrap();
    assert_eq!(list[2].runtime_executable, "npx");
    assert_eq!(list[2].runtime_args, ["serve", "-l", "$PORT"]);
    remove_one(&d, "docs").unwrap();
    let list = remove_one(&d, "web").unwrap();
    assert_eq!(
        list.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(),
        ["api"]
    );
    let _ = std::fs::remove_dir_all(&d);
}

#[test]
fn refuses_bad_configs_and_never_overwrites_a_broken_file() {
    let d = dir("bad");
    assert!(save_one(&d, ServerConfig::from_command("", "npm run dev", None)).is_err());
    assert!(save_one(&d, ServerConfig::from_command("x", "  ", None)).is_err());
    let mut c = ServerConfig::from_command("x", "npm run dev", None);
    c.cwd = Some("../elsewhere".into());
    assert!(save_one(&d, c).is_err());
    std::fs::create_dir_all(d.join(".claude")).unwrap();
    std::fs::write(d.join(LAUNCH_FILE), "{ not json").unwrap();
    let err = save_one(&d, ServerConfig::from_command("x", "npm run dev", None)).unwrap_err();
    assert!(err.contains("not valid JSON"), "{err}");
    assert_eq!(
        std::fs::read_to_string(d.join(LAUNCH_FILE)).unwrap(),
        "{ not json"
    );
    let _ = std::fs::remove_dir_all(&d);
}

#[test]
fn finds_node_python_procfile_vscode_and_static_servers() {
    let d = dir("detect");
    std::fs::write(
        d.join("package.json"),
        r#"{ "scripts": { "dev": "vite --port 5200", "start": "node server.js", "build": "vite build" } }"#,
    )
    .unwrap();
    std::fs::write(d.join("pnpm-lock.yaml"), "").unwrap();
    std::fs::create_dir_all(d.join("api/.venv/bin")).unwrap();
    std::fs::write(d.join("api/.venv/bin/python"), "").unwrap();
    std::fs::write(
        d.join("api/main.py"),
        "from fastapi import FastAPI\nserver = FastAPI()\n",
    )
    .unwrap();
    std::fs::create_dir_all(d.join("site")).unwrap();
    std::fs::write(d.join("site/index.html"), "<h1>hi</h1>").unwrap();
    std::fs::write(
        d.join("Procfile"),
        "web: gunicorn app:app --bind 0.0.0.0:$PORT\nworker: celery -A app worker\n",
    )
    .unwrap();
    std::fs::create_dir_all(d.join(".vscode")).unwrap();
    std::fs::write(
        d.join(".vscode/tasks.json"),
        "{ // comment\n \"tasks\": [ { \"label\": \"watch\", \"command\": \"npm\", \"args\": [\"run\", \"watch\"], \"isBackground\": true, }, { \"label\": \"lint\", \"command\": \"npm\" } ] }",
    )
    .unwrap();

    let found = detect(&d);
    let by = |n: &str| {
        found
            .iter()
            .find(|f| f.config.name == n)
            .unwrap_or_else(|| panic!("{n}: {found:?}"))
    };
    let dev = by("dev");
    assert_eq!(dev.config.command_line(), "pnpm run dev");
    assert_eq!(dev.config.port, Some(5200));
    assert!(
        found.iter().all(|f| f.config.name != "start"),
        "start skipped when dev exists"
    );
    let api = by("api api");
    assert_eq!(api.config.cwd.as_deref(), Some("api"));
    assert_eq!(
        api.config.command_line(),
        ".venv/bin/python -m uvicorn main:server --reload --port $PORT"
    );
    assert_eq!(
        by("web").config.command_line(),
        "gunicorn app:app --bind 0.0.0.0:$PORT"
    );
    assert!(found.iter().all(|f| f.config.name != "worker"));
    assert_eq!(by("watch").config.command_line(), "npm run watch");
    assert!(
        found.iter().all(|f| f.config.name != "lint"),
        "only background tasks"
    );
    assert!(
        by("site site")
            .config
            .command_line()
            .contains("http.server $PORT")
    );
    let _ = std::fs::remove_dir_all(&d);

    // A root Python project whose FastAPI app lives in `app/app.py` (with `app/__init__.py`) is found once as `api`
    // (`uvicorn app.app:app` from the root), never duplicated as a broken `app api` sub-folder server.
    let py = dir("pypkg");
    let venv_bin = if cfg!(windows) {
        py.join(".venv/Scripts/python.exe")
    } else {
        py.join(".venv/bin/python")
    };
    std::fs::create_dir_all(venv_bin.parent().unwrap()).unwrap();
    std::fs::write(&venv_bin, "").unwrap();
    std::fs::create_dir_all(py.join("app")).unwrap();
    std::fs::write(py.join("app/__init__.py"), "from .app import app\n").unwrap();
    std::fs::write(
        py.join("app/app.py"),
        "from fastapi import FastAPI\napp = FastAPI()\n",
    )
    .unwrap();
    let py_found = detect(&py);
    assert_eq!(py_found.len(), 1, "{py_found:?}");
    assert_eq!(py_found[0].config.name, "api");
    assert_eq!(py_found[0].config.cwd, None);
    assert!(
        py_found[0]
            .config
            .command_line()
            .contains("uvicorn app.app:app --reload --port $PORT")
    );
    let _ = std::fs::remove_dir_all(&py);
}

#[test]
fn reads_the_address_a_server_prints() {
    assert_eq!(
        url_in_log("  \x1b[32m➜\x1b[39m  Local:   http://localhost:5173/"),
        Some(("http://localhost:5173/".into(), 5173))
    );
    assert_eq!(
        url_in_log("INFO:     Uvicorn running on http://127.0.0.1:8000 (Press CTRL+C to quit)"),
        Some(("http://127.0.0.1:8000".into(), 8000))
    );
    assert_eq!(
        url_in_log(" * Running on http://0.0.0.0:5000"),
        Some(("http://localhost:5000".into(), 5000))
    );
    assert_eq!(url_in_log("compiled in 300 ms"), None);
}

#[test]
fn splits_plain_commands_and_keeps_shell_ones_whole() {
    let c = ServerConfig::from_command("a", "npm run dev -- --host 'my host'", None);
    assert_eq!(c.runtime_executable, "npm");
    assert_eq!(c.runtime_args, ["run", "dev", "--", "--host", "my host"]);
    let c = ServerConfig::from_command("b", "uvicorn main:app --port $PORT", None);
    assert_eq!(c.runtime_args.last().unwrap(), "$PORT");
    let c = ServerConfig::from_command("c", "cd web && npm start", None);
    assert_eq!(c.display(), "cd web && npm start");
    assert_eq!(c.runtime_args[0], if cfg!(windows) { "/C" } else { "-c" });
}

#[test]
fn quotes_arguments_only_when_needed() {
    let c = ServerConfig {
        name: "x".into(),
        runtime_executable: "node".into(),
        runtime_args: vec![
            "my server.js".into(),
            "--port".into(),
            "$PORT".into(),
            "it's".into(),
        ],
        ..Default::default()
    };
    assert_eq!(
        c.command_line(),
        r"node 'my server.js' --port $PORT 'it'\''s'"
    );
}

/// A real server: starts on the saved port, or the next one when it is taken; logs; runs; stops with its children.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn runs_a_server_on_a_free_port_and_stops_it() {
    let d = dir("run");
    let taken = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = taken.local_addr().unwrap().port();
    save_one(
        &d,
        ServerConfig::from_command(
            "site",
            "python3 -m http.server $PORT --bind 127.0.0.1",
            Some(port),
        ),
    )
    .unwrap();
    let mgr = Arc::new(DevServers::default());
    let s = mgr.start(&d, "site").await.unwrap();
    assert_eq!(s.status, Status::Starting);
    let got = s.port.unwrap();
    assert_ne!(got, port, "the taken port is skipped");
    assert!(s.message.contains("was taken"), "{}", s.message);
    // Starting again while it runs does not start a second copy.
    assert_eq!(mgr.start(&d, "site").await.unwrap().pid, s.pid);
    let ready = mgr
        .wait_ready(&d, "site", Duration::from_secs(20))
        .await
        .unwrap();
    assert_eq!(
        ready.status,
        Status::Running,
        "{ready:?} {:?}",
        mgr.logs(&d, "site", 20)
    );
    assert!(accepts(got));
    assert!(mgr.logs(&d, "site", 50)[0].starts_with("$ "));
    let listed = mgr.list(&d).unwrap();
    assert_eq!(listed[0].status, Status::Running);

    let stopped = mgr.stop(&d, "site").await.unwrap();
    assert_eq!(stopped.status, Status::Exited, "{stopped:?}");
    assert_eq!(stopped.message, "Stopped.");
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!accepts(got), "the server is gone");
    drop(taken);
    let _ = std::fs::remove_dir_all(&d);
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_server_that_crashes_is_failed_with_its_code_and_log() {
    let d = dir("crash");
    save_one(
        &d,
        ServerConfig::from_command("bad", "echo booting; exit 3", Some(0)),
    )
    .unwrap();
    let mgr = Arc::new(DevServers::default());
    mgr.start(&d, "bad").await.unwrap();
    let done = mgr
        .wait_ready(&d, "bad", Duration::from_secs(10))
        .await
        .unwrap();
    assert_eq!(done.status, Status::Failed);
    assert_eq!(done.exit_code, Some(3));
    assert!(done.message.contains("code 3"));
    assert!(mgr.logs(&d, "bad", 10).iter().any(|l| l == "booting"));
    assert!(mgr.start(&d, "missing").await.is_err());
    let _ = std::fs::remove_dir_all(&d);
}

/// The agent's tool: finds, saves, starts (waits for the address), reads the log and stops.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_agent_runs_a_server_through_its_tool() {
    let d = dir("tool");
    std::fs::write(d.join("index.html"), "<h1>hi</h1>").unwrap();
    let listed = run_tool(&d, &json!({ "action": "list" })).await.unwrap();
    assert!(listed.contains("No saved servers"), "{listed}");
    assert!(
        listed.contains("site: `python3 -m http.server $PORT`"),
        "{listed}"
    );
    let added = run_tool(
        &d,
        &json!({ "action": "add", "name": "site", "command": "python3 -m http.server $PORT --bind 127.0.0.1", "port": 8765 }),
    )
    .await
    .unwrap();
    assert!(added.contains("Saved \"site\""), "{added}");
    let started = run_tool(&d, &json!({ "action": "start", "name": "site" }))
        .await
        .unwrap();
    assert!(started.contains("site: running"), "{started}");
    assert!(started.contains("Address: http://localhost:"), "{started}");
    assert!(
        run_tool(&d, &json!({ "action": "logs", "name": "site" }))
            .await
            .unwrap()
            .starts_with("$ python3")
    );
    let stopped = run_tool(&d, &json!({ "action": "stop", "name": "site" }))
        .await
        .unwrap();
    assert!(stopped.contains("not running — Stopped."), "{stopped}");
    assert!(
        run_tool(&d, &json!({ "action": "start" })).await.is_err(),
        "a name is needed"
    );
    assert!(run_tool(&d, &json!({ "action": "fly" })).await.is_err());
    let _ = std::fs::remove_dir_all(&d);
}

#[test]
fn looking_at_servers_is_allowed_and_running_them_asks() {
    use crate::native_engine::tools::evaluate_permission;
    assert_eq!(evaluate_permission(&[], "server", "list"), "allow");
    assert_eq!(evaluate_permission(&[], "server", "logs web"), "allow");
    assert_eq!(evaluate_permission(&[], "server", "start web"), "ask");
    assert_eq!(evaluate_permission(&[], "server", "add npm run dev"), "ask");
}
