//! Unified iOS Simulator (`xcrun simctl`) and Android Emulator (`adb`) lifecycle & inspection controller.
//! Exposes device discovery, boot/shutdown, app install, input injection, UI hierarchy inspection, and system logs.

use serde::{Deserialize, Serialize};
use std::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileDevice {
    pub id: String,
    pub name: String,
    pub platform: String,
    pub state: String,
    pub runtime: String,
}

fn parse_adb_devices(stdout: &str) -> Vec<MobileDevice> {
    let mut out = Vec::new();
    for line in stdout.lines().skip(1) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        if let (Some(id), Some(state)) = (parts.next(), parts.next()) {
            let model = parts
                .find_map(|p| p.strip_prefix("model:"))
                .unwrap_or("Android Device")
                .replace('_', " ");
            out.push(MobileDevice {
                id: id.into(),
                name: model,
                platform: "android".into(),
                state: state.into(),
                runtime: "ADB".into(),
            });
        }
    }
    out
}

fn parse_simctl_json(raw: &str) -> Vec<MobileDevice> {
    let mut out = Vec::new();
    let Ok(val) = serde_json::from_str::<serde_json::Value>(raw) else {
        return out;
    };
    let Some(devices) = val.get("devices").and_then(|d| d.as_object()) else {
        return out;
    };
    for (runtime, list) in devices {
        let short_rt = runtime
            .rsplit('.')
            .next()
            .unwrap_or(runtime)
            .replace('-', " ");
        for item in list.as_array().into_iter().flatten() {
            if item.get("isAvailable").and_then(|v| v.as_bool()) == Some(false) {
                continue;
            }
            let id = item.get("udid").and_then(|v| v.as_str()).unwrap_or("");
            let name = item
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("iOS Simulator");
            let state = item
                .get("state")
                .and_then(|v| v.as_str())
                .unwrap_or("Shutdown");
            if !id.is_empty() {
                out.push(MobileDevice {
                    id: id.into(),
                    name: name.into(),
                    platform: "ios".into(),
                    state: state.into(),
                    runtime: short_rt.clone(),
                });
            }
        }
    }
    out
}

#[tauri::command(async)]
pub fn mobile_list_devices() -> Vec<MobileDevice> {
    let mut devices = Vec::new();
    if let Ok(out) = Command::new("adb").args(["devices", "-l"]).output()
        && out.status.success()
    {
        devices.extend(parse_adb_devices(&String::from_utf8_lossy(&out.stdout)));
    }
    if cfg!(target_os = "macos")
        && let Ok(out) = Command::new("xcrun")
            .args(["simctl", "list", "devices", "available", "-j"])
            .output()
        && out.status.success()
    {
        devices.extend(parse_simctl_json(&String::from_utf8_lossy(&out.stdout)));
    }
    devices
}

#[tauri::command(async)]
pub fn mobile_device_action(
    platform: String,
    device_id: String,
    action: String,
    arg: Option<String>,
) -> Result<String, String> {
    if device_id.trim().is_empty() {
        return Err("Select a device first.".into());
    }
    match (platform.as_str(), action.as_str()) {
        ("android", "tap") => {
            let coords = arg.unwrap_or_else(|| "100 100".into());
            let parts: Vec<&str> = coords.split_whitespace().collect();
            if parts.len() != 2 {
                return Err("Tap requires `x y` coordinates.".into());
            }
            let out = Command::new("adb")
                .args([
                    "-s", &device_id, "shell", "input", "tap", parts[0], parts[1],
                ])
                .output()
                .map_err(|e| format!("adb tap failed: {e}"))?;
            Ok(String::from_utf8_lossy(&out.stdout).to_string())
        }
        ("android", "install") => {
            let apk = arg.ok_or("Provide path to .apk file.")?;
            let out = Command::new("adb")
                .args(["-s", &device_id, "install", "-r", &apk])
                .output()
                .map_err(|e| format!("adb install failed: {e}"))?;
            Ok(String::from_utf8_lossy(&out.stdout).to_string())
        }
        ("android", "ui-tree") => {
            let out = Command::new("adb")
                .args([
                    "-s",
                    &device_id,
                    "exec-out",
                    "uiautomator",
                    "dump",
                    "/dev/tty",
                ])
                .output()
                .map_err(|e| format!("adb uiautomator dump failed: {e}"))?;
            Ok(String::from_utf8_lossy(&out.stdout).to_string())
        }
        ("android", "logs") => {
            let out = Command::new("adb")
                .args(["-s", &device_id, "logcat", "-d", "-t", "80"])
                .output()
                .map_err(|e| format!("adb logcat failed: {e}"))?;
            Ok(String::from_utf8_lossy(&out.stdout).to_string())
        }
        ("android", "open-url") => {
            let url = arg.ok_or("Provide a URL to open.")?;
            let out = Command::new("adb")
                .args([
                    "-s",
                    &device_id,
                    "shell",
                    "am",
                    "start",
                    "-a",
                    "android.intent.action.VIEW",
                    "-d",
                    &url,
                ])
                .output()
                .map_err(|e| format!("adb open-url failed: {e}"))?;
            Ok(String::from_utf8_lossy(&out.stdout).to_string())
        }
        ("android", "screenshot") => {
            let out = Command::new("adb")
                .args(["-s", &device_id, "exec-out", "screencap", "-p"])
                .output()
                .map_err(|e| format!("adb screenshot failed: {e}"))?;
            if !out.status.success() {
                return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
            }
            Ok(format!(
                "data:image/png;base64,{}",
                encode_base64(&out.stdout)
            ))
        }
        ("ios", "open-url") => {
            let url = arg.ok_or("Provide a URL to open.")?;
            let out = Command::new("xcrun")
                .args(["simctl", "openurl", &device_id, &url])
                .output()
                .map_err(|e| format!("simctl openurl failed: {e}"))?;
            Ok(String::from_utf8_lossy(&out.stdout).to_string())
        }
        ("ios", "screenshot") => {
            let tmp = std::env::temp_dir().join(format!("random-sim-{}.png", std::process::id()));
            let tmp_str = tmp.to_string_lossy().to_string();
            let out = Command::new("xcrun")
                .args(["simctl", "io", &device_id, "screenshot", &tmp_str])
                .output()
                .map_err(|e| format!("simctl screenshot failed: {e}"))?;
            if !out.status.success() {
                return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
            }
            let bytes =
                std::fs::read(&tmp).map_err(|e| format!("Could not read screenshot: {e}"))?;
            let _ = std::fs::remove_file(&tmp);
            Ok(format!("data:image/png;base64,{}", encode_base64(&bytes)))
        }
        ("ios", "boot") => {
            let out = Command::new("xcrun")
                .args(["simctl", "boot", &device_id])
                .output()
                .map_err(|e| format!("simctl boot failed: {e}"))?;
            let _ = Command::new("open").args(["-a", "Simulator"]).spawn();
            Ok(String::from_utf8_lossy(&out.stdout).to_string())
        }
        ("ios", "shutdown") => {
            let out = Command::new("xcrun")
                .args(["simctl", "shutdown", &device_id])
                .output()
                .map_err(|e| format!("simctl shutdown failed: {e}"))?;
            Ok(String::from_utf8_lossy(&out.stdout).to_string())
        }
        ("ios", "install") => {
            let app = arg.ok_or("Provide path to .app bundle.")?;
            let out = Command::new("xcrun")
                .args(["simctl", "install", &device_id, &app])
                .output()
                .map_err(|e| format!("simctl install failed: {e}"))?;
            Ok(String::from_utf8_lossy(&out.stdout).to_string())
        }
        ("ios", "logs") => {
            let out = Command::new("xcrun")
                .args([
                    "simctl", "spawn", &device_id, "log", "show", "--last", "1m", "--style",
                    "compact",
                ])
                .output()
                .map_err(|e| format!("simctl log failed: {e}"))?;
            let text = String::from_utf8_lossy(&out.stdout);
            Ok(text
                .lines()
                .rev()
                .take(80)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect::<Vec<_>>()
                .join("\n"))
        }
        _ => Err(format!(
            "Unsupported device action `{action}` for `{platform}`."
        )),
    }
}

fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((triple >> 6) & 0x3F) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(triple & 0x3F) as usize] as char
        } else {
            '='
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_adb_and_simctl_device_lists() {
        let adb = "List of devices attached\nemulator-5554 device product:sdk model:Pixel_8\n";
        let list = parse_adb_devices(adb);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "Pixel 8");
        assert_eq!(list[0].platform, "android");

        let sim = r#"{"devices":{"com.apple.CoreSimulator.SimRuntime.iOS-18-0":[{"udid":"ABC","name":"iPhone 16","state":"Booted","isAvailable":true}]}}"#;
        let ios = parse_simctl_json(sim);
        assert_eq!(ios.len(), 1);
        assert_eq!(ios[0].platform, "ios");
        assert_eq!(ios[0].state, "Booted");
    }
}
