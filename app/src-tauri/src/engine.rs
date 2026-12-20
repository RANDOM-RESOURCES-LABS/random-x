//! The OpenCode engine on this machine, and passwords for engines on other machines.
//!
//! - `engine_local` reads the registration file the OpenCode service writes (the same path its own client uses:
//!   `$XDG_STATE_HOME/opencode/service.json`, else `~/.local/state/opencode/service.json`) and can start the
//!   service (`opencode serve --service`) when none is registered.
//! - `machine_secret_*` keep the passwords of other machines' engines in the system keychain. The web UI never
//!   stores them; it asks for one when it connects.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const KEYCHAIN_SERVICE: &str = "random-x.machines";

/// What the web UI needs to talk to the local engine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalEndpoint {
    pub url: String,
    pub password: Option<String>,
    pub version: Option<String>,
    pub pid: Option<u32>,
}

#[derive(Debug, Deserialize)]
struct Registration {
    url: String,
    password: Option<String>,
    version: Option<String>,
    pid: Option<u32>,
}

/// Where the OpenCode service registers itself. An empty XDG_STATE_HOME counts as unset (XDG rule).
pub fn registration_path(xdg_state_home: Option<&str>, home: &Path) -> PathBuf {
    match xdg_state_home {
        Some(dir) if !dir.is_empty() => PathBuf::from(dir),
        _ => home.join(".local").join("state"),
    }
    .join("opencode")
    .join("service.json")
}

/// Parse the registration file; only http(s) addresses are accepted.
pub fn parse_registration(text: &str) -> Result<LocalEndpoint, String> {
    let r: Registration = serde_json::from_str(text)
        .map_err(|_| "The engine's registration file could not be read.".to_string())?;
    if !(r.url.starts_with("http://") || r.url.starts_with("https://")) {
        return Err("The engine registered an address that is not a web address.".into());
    }
    Ok(LocalEndpoint {
        url: r.url,
        password: r.password,
        version: r.version,
        pid: r.pid,
    })
}

pub(crate) fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

/// Places the `opencode` command is installed to, besides PATH (apps opened from the Dock or Start menu do not get
/// the shell's PATH).
pub fn candidate_binaries(home: &Path, path_var: Option<&str>) -> Vec<PathBuf> {
    let exe = if cfg!(windows) {
        "opencode.exe"
    } else {
        "opencode"
    };
    let mut out: Vec<PathBuf> = Vec::new();
    if let Some(p) = path_var {
        out.extend(std::env::split_paths(p).map(|d| d.join(exe)));
    }
    for d in [
        ".local/bin",
        ".opencode/bin",
        ".npm-global/bin",
        ".bun/bin",
        "AppData/Roaming/npm",
    ] {
        out.push(home.join(d).join(exe));
    }
    for d in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"] {
        out.push(Path::new(d).join(exe));
    }
    out
}

fn find_opencode() -> Option<PathBuf> {
    let home = home_dir()?;
    let path_var = std::env::var("PATH").ok();
    candidate_binaries(&home, path_var.as_deref())
        .into_iter()
        .find(|p| p.is_file())
}

/// The registered local engine, if any. With `start`, starts one when none is registered (the web UI then polls
/// until it answers).
// Not on the main thread: it would stop the window from drawing while this runs.
#[tauri::command(async)]
pub fn engine_local(start: bool) -> Result<Option<LocalEndpoint>, String> {
    let home = home_dir().ok_or("Your home folder could not be found.")?;
    let xdg = std::env::var("XDG_STATE_HOME").ok();
    let file = registration_path(xdg.as_deref(), &home);
    match std::fs::read_to_string(&file) {
        Ok(text) => parse_registration(&text).map(Some),
        Err(_) if start => {
            let bin = find_opencode()
                .ok_or("OpenCode is not installed on this computer. Install it with the RANDOM setup first.")?;
            Command::new(bin)
                .args(["serve", "--service"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|_| "The engine could not be started.".to_string())?;
            Ok(None)
        }
        Err(_) => Ok(None),
    }
}

fn keychain_entry(machine_id: &str) -> Result<keyring::Entry, String> {
    if machine_id.is_empty()
        || machine_id.len() > 64
        || !machine_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return Err("That machine name is not valid.".into());
    }
    keyring::Entry::new(KEYCHAIN_SERVICE, machine_id)
        .map_err(|_| "The system keychain could not be opened.".to_string())
}

#[tauri::command(async)]
pub fn machine_secret_set(machine_id: String, password: String) -> Result<(), String> {
    if password.is_empty() || password.len() > 512 {
        return Err("Enter the engine's password.".into());
    }
    keychain_entry(&machine_id)?
        .set_password(&password)
        .map_err(|_| "The password could not be saved in the system keychain.".to_string())
}

#[tauri::command(async)]
pub fn machine_secret_get(machine_id: String) -> Result<Option<String>, String> {
    match keychain_entry(&machine_id)?.get_password() {
        Ok(p) => Ok(Some(p)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(_) => Err("The password could not be read from the system keychain.".into()),
    }
}

#[tauri::command(async)]
pub fn machine_secret_delete(machine_id: String) -> Result<(), String> {
    match keychain_entry(&machine_id)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(_) => Err("The password could not be removed from the system keychain.".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registration_path_follows_xdg() {
        let home = Path::new("/home/a");
        assert_eq!(
            registration_path(None, home),
            PathBuf::from("/home/a/.local/state/opencode/service.json")
        );
        assert_eq!(
            registration_path(Some(""), home),
            PathBuf::from("/home/a/.local/state/opencode/service.json")
        );
        assert_eq!(
            registration_path(Some("/x"), home),
            PathBuf::from("/x/opencode/service.json")
        );
    }

    #[test]
    fn parses_registration() {
        let e = parse_registration(
            r#"{"id":"a","version":"2.5.1","url":"http://127.0.0.1:4000","pid":7,"password":"p"}"#,
        )
        .unwrap();
        assert_eq!(e.url, "http://127.0.0.1:4000");
        assert_eq!(e.password.as_deref(), Some("p"));
        assert_eq!(e.version.as_deref(), Some("2.5.1"));
        assert_eq!(e.pid, Some(7));
    }

    #[test]
    fn rejects_bad_registrations() {
        assert!(parse_registration("not json").is_err());
        assert!(parse_registration(r#"{"url":"file:///etc/passwd","pid":1}"#).is_err());
    }

    #[test]
    fn looks_in_path_then_usual_places() {
        let c = candidate_binaries(Path::new("/h"), None);
        assert!(
            c.iter()
                .any(|p| p.ends_with(".local/bin/opencode")
                    || p.ends_with(".local/bin/opencode.exe"))
        );
    }

    #[test]
    fn refuses_odd_machine_ids() {
        assert!(keychain_entry("").is_err());
        assert!(keychain_entry("../x").is_err());
    }
}
