//! Computer use: the agent sees this computer's screen and works it with the mouse and keyboard.
//!
//! One `computer` tool with actions `screenshot`, `click`, `double_click`, `right_click`, `move`, `type`, `key`,
//! `scroll` and `wait`. Every action ends with a fresh screenshot so the agent sees the result. Coordinates are in
//! the screenshot's pixels, which are the screen's points (the picture is scaled to them), so a point read off the
//! picture can be clicked as it is.
//!
//! Safety: `computer` is not in the allowed-by-default list, so the person is asked before the agent acts (or
//! allows it for the session). macOS asks once for Screen Recording (screenshots) and Accessibility (input).
//! Input runs on the app's main thread (macOS keyboard-layout lookups require it).

use base64::Engine as _;
use enigo::{Axis, Button, Coordinate, Direction, Enigo, Key, Keyboard, Mouse, Settings};
use serde_json::{Value, json};
use std::process::Command;
use std::sync::OnceLock;
use std::time::Duration;
use tauri::AppHandle;

use super::tools::ToolOutcome;

static APP: OnceLock<AppHandle> = OnceLock::new();

/// Called once at start: lets input run on the main thread.
pub fn set_app(app: &AppHandle) {
    let _ = APP.set(app.clone());
}

pub fn schema() -> Value {
    json!({ "type": "function", "function": {
        "name": "computer",
        "description": "See and use this computer's screen with the mouse and keyboard (asks the person first). Start with action `screenshot`; every action returns a new screenshot. Coordinates are pixels of the latest screenshot. Prefer other tools (files, shell, browser) when they can do the job; use this for desktop apps and anything only the screen shows.",
        "parameters": {
            "type": "object",
            "properties": {
                "action": { "type": "string", "enum": ["screenshot", "click", "double_click", "right_click", "move", "type", "key", "scroll", "wait"] },
                "x": { "type": "integer", "minimum": 0 },
                "y": { "type": "integer", "minimum": 0 },
                "text": { "type": "string", "description": "For `type`: the text. For `key`: a combination like `cmd+c`, `ctrl+shift+t`, `return`, `escape`, `tab`, `up`." },
                "direction": { "type": "string", "enum": ["up", "down", "left", "right"] },
                "amount": { "type": "integer", "minimum": 1, "maximum": 30, "description": "Scroll steps (default 3)." },
                "seconds": { "type": "number", "minimum": 0, "maximum": 10 }
            },
            "required": ["action"]
        }
    }})
}

/// One key name → enigo's key (letters and digits as themselves).
pub fn key_of(name: &str) -> Option<Key> {
    let n = name.trim().to_ascii_lowercase();
    Some(match n.as_str() {
        "cmd" | "command" | "meta" | "super" | "win" => Key::Meta,
        "ctrl" | "control" => Key::Control,
        "alt" | "option" | "opt" => Key::Alt,
        "shift" => Key::Shift,
        "enter" | "return" => Key::Return,
        "tab" => Key::Tab,
        "esc" | "escape" => Key::Escape,
        "backspace" => Key::Backspace,
        "delete" | "del" => Key::Delete,
        "space" => Key::Space,
        "up" => Key::UpArrow,
        "down" => Key::DownArrow,
        "left" => Key::LeftArrow,
        "right" => Key::RightArrow,
        "home" => Key::Home,
        "end" => Key::End,
        "pageup" => Key::PageUp,
        "pagedown" => Key::PageDown,
        _ => {
            let mut chars = n.chars();
            match (chars.next(), chars.next()) {
                (Some(c), None) => Key::Unicode(c),
                _ => return None,
            }
        }
    })
}

/// `cmd+shift+t` → the keys in order (modifiers first, the last one is clicked).
pub fn parse_combo(combo: &str) -> Result<Vec<Key>, String> {
    let parts: Vec<&str> = combo
        .split('+')
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .collect();
    if parts.is_empty() {
        return Err("Say which key, e.g. `return` or `cmd+c`.".into());
    }
    parts
        .iter()
        .map(|p| key_of(p).ok_or_else(|| format!("Unknown key `{p}`.")))
        .collect()
}

/// Run input on the main thread and wait for it.
fn on_main<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let Some(app) = APP.get() else {
        return f();
    };
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(f());
    })
    .map_err(|e| format!("Could not reach the screen: {e}"))?;
    rx.recv_timeout(Duration::from_secs(30))
        .map_err(|_| "The screen did not answer.".to_string())?
}

fn enigo() -> Result<Enigo, String> {
    Enigo::new(&Settings::default()).map_err(|e| {
        format!("Could not control the mouse and keyboard ({e}). On a Mac, allow random in System Settings → Privacy & Security → Accessibility.")
    })
}

/// The screen as JPEG, scaled to the screen's points, as a data URL with its size.
fn screenshot() -> Result<(String, u32, u32), String> {
    let (w, h) = on_main(|| enigo()?.main_display().map_err(|e| e.to_string()))?;
    let (w, h) = (w.max(1) as u32, h.max(1) as u32);
    let path = std::env::temp_dir().join(format!(
        "random-screen-{}.jpg",
        uuid::Uuid::new_v4().simple()
    ));
    let p = path.to_string_lossy().to_string();
    #[cfg(target_os = "macos")]
    {
        let out = Command::new("screencapture")
            .args(["-x", "-t", "jpg", &p])
            .output()
            .map_err(|e| format!("Could not take a screenshot: {e}"))?;
        if !out.status.success() || !path.exists() {
            return Err("Could not take a screenshot. Allow random in System Settings → Privacy & Security → Screen Recording.".into());
        }
        let _ = Command::new("sips")
            .args(["--resampleWidth", &w.to_string(), &p])
            .output();
    }
    #[cfg(target_os = "linux")]
    {
        let grim = Command::new("grim").args(["-t", "jpeg", &p]).output();
        if !matches!(grim, Ok(ref o) if o.status.success()) {
            let im = Command::new("import")
                .args(["-window", "root", &p])
                .output();
            if !matches!(im, Ok(ref o) if o.status.success()) {
                return Err(
                    "Could not take a screenshot: install grim (Wayland) or ImageMagick (X11)."
                        .into(),
                );
            }
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (&p, &path);
        return Err("Screenshots for computer use are not available on this system yet.".into());
    }
    #[allow(unreachable_code)]
    {
        let bytes =
            std::fs::read(&path).map_err(|e| format!("Could not read the screenshot: {e}"))?;
        let _ = std::fs::remove_file(&path);
        let data = base64::engine::general_purpose::STANDARD.encode(bytes);
        Ok((format!("data:image/jpeg;base64,{data}"), w, h))
    }
}

fn point(args: &Value) -> Result<(i32, i32), String> {
    let x = args
        .get("x")
        .and_then(Value::as_i64)
        .ok_or("Give x and y from the latest screenshot.")?;
    let y = args
        .get("y")
        .and_then(Value::as_i64)
        .ok_or("Give x and y from the latest screenshot.")?;
    Ok((x as i32, y as i32))
}

fn act(args: &Value) -> Result<String, String> {
    let action = args
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or("screenshot")
        .to_string();
    match action.as_str() {
        "screenshot" => Ok("Screenshot taken.".into()),
        "wait" => {
            let s = args
                .get("seconds")
                .and_then(Value::as_f64)
                .unwrap_or(1.0)
                .clamp(0.0, 10.0);
            std::thread::sleep(Duration::from_millis((s * 1000.0) as u64));
            Ok(format!("Waited {s} s."))
        }
        "click" | "double_click" | "right_click" | "move" => {
            let (x, y) = point(args)?;
            let a = action.clone();
            on_main(move || {
                let mut e = enigo()?;
                e.move_mouse(x, y, Coordinate::Abs)
                    .map_err(|e| e.to_string())?;
                match a.as_str() {
                    "click" => e.button(Button::Left, Direction::Click),
                    "right_click" => e.button(Button::Right, Direction::Click),
                    "double_click" => e
                        .button(Button::Left, Direction::Click)
                        .and_then(|_| e.button(Button::Left, Direction::Click)),
                    _ => Ok(()),
                }
                .map_err(|e| e.to_string())
            })?;
            Ok(format!("{} at ({x}, {y}).", action.replace('_', " ")))
        }
        "type" => {
            let text = args
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if text.is_empty() {
                return Err("Give the text to type.".into());
            }
            let n = text.chars().count();
            on_main(move || enigo()?.text(&text).map_err(|e| e.to_string()))?;
            Ok(format!("Typed {n} characters."))
        }
        "key" => {
            let combo = args
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let keys = parse_combo(&combo)?;
            on_main(move || {
                let mut e = enigo()?;
                let (last, mods) = keys.split_last().ok_or("No key.")?;
                for m in mods {
                    e.key(*m, Direction::Press).map_err(|e| e.to_string())?;
                }
                let r = e.key(*last, Direction::Click).map_err(|e| e.to_string());
                for m in mods.iter().rev() {
                    let _ = e.key(*m, Direction::Release);
                }
                r
            })?;
            Ok(format!("Pressed {combo}."))
        }
        "scroll" => {
            let dir = args
                .get("direction")
                .and_then(Value::as_str)
                .unwrap_or("down")
                .to_string();
            let amount = args
                .get("amount")
                .and_then(Value::as_i64)
                .unwrap_or(3)
                .clamp(1, 30) as i32;
            let at = point(args).ok();
            on_main(move || {
                let mut e = enigo()?;
                if let Some((x, y)) = at {
                    e.move_mouse(x, y, Coordinate::Abs)
                        .map_err(|e| e.to_string())?;
                }
                let (len, axis) = match dir.as_str() {
                    "up" => (-amount, Axis::Vertical),
                    "left" => (-amount, Axis::Horizontal),
                    "right" => (amount, Axis::Horizontal),
                    _ => (amount, Axis::Vertical),
                };
                e.scroll(len, axis).map_err(|e| e.to_string())
            })?;
            Ok("Scrolled.".into())
        }
        other => Err(format!("Unknown action `{other}`.")),
    }
}

/// Run one action, then look at the screen.
pub async fn run(args: &Value) -> ToolOutcome {
    let args = args.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        let said = act(&args)?;
        // Let the screen settle before looking.
        if args.get("action").and_then(Value::as_str) != Some("screenshot") {
            std::thread::sleep(Duration::from_millis(400));
        }
        let (shot, w, h) = screenshot()?;
        Ok::<_, String>((said, shot, w, h))
    })
    .await
    .map_err(|e| e.to_string())
    .and_then(|r| r);
    match res {
        Ok((said, shot, w, h)) => {
            let mut out = ToolOutcome::ok(format!(
                "{said} Screen {w}×{h}; the new screenshot follows."
            ));
            out.images = vec![shot];
            out
        }
        Err(e) => ToolOutcome::err(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_key_combinations() {
        assert_eq!(
            parse_combo("cmd+c").unwrap(),
            vec![Key::Meta, Key::Unicode('c')]
        );
        assert_eq!(
            parse_combo("ctrl + shift + T").unwrap(),
            vec![Key::Control, Key::Shift, Key::Unicode('t')]
        );
        assert_eq!(parse_combo("return").unwrap(), vec![Key::Return]);
        assert!(parse_combo("").is_err());
        assert!(parse_combo("cmd+launchrockets").is_err());
    }

    #[test]
    fn asks_for_coordinates_and_text() {
        assert!(act(&json!({ "action": "click" })).is_err());
        assert!(act(&json!({ "action": "type", "text": "" })).is_err());
        assert!(act(&json!({ "action": "fly" })).is_err());
        assert_eq!(
            act(&json!({ "action": "wait", "seconds": 0 })).unwrap(),
            "Waited 0 s."
        );
    }

    #[test]
    fn the_tool_is_described_for_the_model() {
        let s = schema();
        assert_eq!(s["function"]["name"], "computer");
        assert!(
            s["function"]["parameters"]["properties"]["action"]["enum"]
                .as_array()
                .unwrap()
                .len()
                >= 9
        );
    }
}
