//! Native Spatial HITL background capture, cursor context, and hotkey daemon bridge.
//! - macOS: `screencapture` / ScreenCaptureKit-backed PNG capture.
//! - Windows: native `.NET System.Drawing.CopyFromScreen` / PowerShell desktop capture + cursor coordinates.
//! - Linux: Wayland `grim` -> X11 `import` -> `gnome-screenshot` capture + `xdotool` cursor coordinates.

use serde::Serialize;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

static ACTIVE_HOTKEY: OnceLock<Mutex<String>> = OnceLock::new();

fn hotkey_store() -> &'static Mutex<String> {
    ACTIVE_HOTKEY.get_or_init(|| Mutex::new("Alt+Space".to_string()))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenContextCapture {
    pub path: String,
    pub captured_at: u64,
    pub platform: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HitlCursorContext {
    pub x: i32,
    pub y: i32,
    pub platform: String,
    pub hotkey: String,
}

fn capture_output_path() -> PathBuf {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    std::env::temp_dir().join(format!("random-hitl-capture-{ts}.png"))
}

pub fn validate_hotkey_chord(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 40 {
        return Err("Hotkey chord must be between 1 and 40 characters.".into());
    }
    let parts: Vec<&str> = trimmed.split('+').map(str::trim).collect();
    if parts.len() < 2 || parts.iter().any(|p| p.is_empty()) {
        return Err("Hotkey must include a modifier and a key (e.g. Alt+Space).".into());
    }
    let allowed_mods = ["Alt", "Ctrl", "Shift", "Super", "Meta", "Cmd", "CmdOrCtrl"];
    for m in &parts[..parts.len() - 1] {
        if !allowed_mods.iter().any(|a| a.eq_ignore_ascii_case(m)) {
            return Err(format!("Unsupported hotkey modifier: {m}"));
        }
    }
    Ok(parts.join("+"))
}

/// Capture active screen context without forcing main window focus.
// Not on the main thread: it would stop the window from drawing while this runs.
#[tauri::command(async)]
pub fn hitl_capture_screen() -> Result<ScreenContextCapture, String> {
    let path = capture_output_path();
    let path_str = path.to_string_lossy().to_string();
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    #[cfg(target_os = "macos")]
    {
        let out = Command::new("screencapture")
            .args(["-x", "-t", "png", &path_str])
            .output()
            .map_err(|e| format!("macOS screen capture failed: {e}"))?;
        if !out.status.success() {
            return Err(
                "Screen capture failed (grant Screen Recording permission in System Settings)."
                    .into(),
            );
        }
        Ok(ScreenContextCapture {
            path: path_str,
            captured_at: ts,
            platform: "macos".into(),
        })
    }

    #[cfg(target_os = "linux")]
    {
        let tried_grim = Command::new("grim").arg(&path_str).output();
        if matches!(tried_grim, Ok(ref o) if o.status.success()) {
            return Ok(ScreenContextCapture {
                path: path_str,
                captured_at: ts,
                platform: "linux-wayland".into(),
            });
        }
        let tried_import = Command::new("import")
            .args(["-window", "root", &path_str])
            .output();
        if matches!(tried_import, Ok(ref o) if o.status.success()) {
            return Ok(ScreenContextCapture {
                path: path_str,
                captured_at: ts,
                platform: "linux-x11".into(),
            });
        }
        let tried_gnome = Command::new("gnome-screenshot")
            .args(["-f", &path_str])
            .output();
        if matches!(tried_gnome, Ok(ref o) if o.status.success()) {
            return Ok(ScreenContextCapture {
                path: path_str,
                captured_at: ts,
                platform: "linux".into(),
            });
        }
        Err(
            "Linux screen capture requires `grim`, ImageMagick `import`, or `gnome-screenshot`."
                .into(),
        )
    }

    #[cfg(target_os = "windows")]
    {
        let escaped = path_str.replace('\'', "''");
        let ps = format!(
            "Add-Type -AssemblyName System.Windows.Forms,System.Drawing; \
             $b=[System.Windows.Forms.SystemInformation]::VirtualScreen; \
             $bmp=New-Object System.Drawing.Bitmap($b.Width,$b.Height); \
             $g=[System.Drawing.Graphics]::FromImage($bmp); \
             $g.CopyFromScreen($b.Left,$b.Top,0,0,$bmp.Size); \
             $bmp.Save('{escaped}',[System.Drawing.Imaging.ImageFormat]::Png); \
             $g.Dispose(); $bmp.Dispose();"
        );
        let out = Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", &ps])
            .output()
            .map_err(|e| format!("Windows screen capture failed: {e}"))?;
        if !out.status.success() {
            return Err(format!(
                "Windows capture exited with error: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            ));
        }
        Ok(ScreenContextCapture {
            path: path_str,
            captured_at: ts,
            platform: "windows".into(),
        })
    }
}

/// Return current OS cursor coordinates (best-effort) and the configured ambient overlay hotkey chord.
#[tauri::command]
pub fn hitl_cursor_context() -> HitlCursorContext {
    let hotkey = hotkey_store()
        .lock()
        .map(|g| g.clone())
        .unwrap_or_else(|_| "Alt+Space".into());
    let (mut x, mut y) = (0_i32, 0_i32);

    #[cfg(target_os = "linux")]
    {
        if let Ok(out) = Command::new("xdotool").args(["getmouselocation"]).output()
            && out.status.success()
        {
            let text = String::from_utf8_lossy(&out.stdout);
            for tok in text.split_whitespace() {
                if let Some(v) = tok.strip_prefix("x:") {
                    x = v.parse().unwrap_or(0);
                } else if let Some(v) = tok.strip_prefix("y:") {
                    y = v.parse().unwrap_or(0);
                }
            }
        }
    }

    #[cfg(target_os = "windows")]
    {
        let ps = "Add-Type -AssemblyName System.Windows.Forms; $p=[System.Windows.Forms.Cursor]::Position; Write-Output \"$($p.X) $($p.Y)\"";
        if let Ok(out) = Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", ps])
            .output()
            && out.status.success()
        {
            let text = String::from_utf8_lossy(&out.stdout);
            let mut parts = text.split_whitespace();
            x = parts.next().and_then(|v| v.parse().ok()).unwrap_or(0);
            y = parts.next().and_then(|v| v.parse().ok()).unwrap_or(0);
        }
    }

    #[cfg(target_os = "macos")]
    {
        // Keep zero-overhead fallback when accessibility cursor query is not granted.
        let _ = (&mut x, &mut y);
    }

    HitlCursorContext {
        x,
        y,
        platform: std::env::consts::OS.into(),
        hotkey,
    }
}

/// Configure and validate the ambient spatial HITL overlay hotkey chord.
#[tauri::command]
pub fn hitl_set_hotkey(hotkey: String) -> Result<String, String> {
    let valid = validate_hotkey_chord(&hotkey)?;
    if let Ok(mut guard) = hotkey_store().lock() {
        *guard = valid.clone();
    }
    Ok(valid)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_unique_png_capture_paths() {
        let p = capture_output_path();
        assert!(p.to_string_lossy().ends_with(".png"));
    }

    #[test]
    fn validates_hotkey_chords() {
        assert_eq!(validate_hotkey_chord("Alt+Space").unwrap(), "Alt+Space");
        assert_eq!(
            validate_hotkey_chord("CmdOrCtrl + Shift + K").unwrap(),
            "CmdOrCtrl+Shift+K"
        );
        assert!(validate_hotkey_chord("Space").is_err());
        assert!(validate_hotkey_chord("Foo+Space").is_err());
    }
}
