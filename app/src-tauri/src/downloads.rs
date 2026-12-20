// Saving a picture or file from the chat: the message holds it as a `data:` address; it is written to the
// Downloads folder under its own name (never overwriting a file already there), and can be shown in the folder.

use base64::Engine as _;
use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use tauri::Manager;

/// Larger than anything the message box accepts (10 MB), so a real attachment always fits.
const MAX_SAVE_BYTES: usize = 64 * 1024 * 1024;
const MAX_NAME_CHARS: usize = 120;

/// The bytes and media type inside a `data:` address.
fn decode_data_url(data_url: &str) -> Result<(String, Vec<u8>), String> {
    let rest = data_url.strip_prefix("data:").ok_or_else(|| {
        "This file is not stored in the message, so it cannot be saved.".to_string()
    })?;
    let (head, payload) = rest
        .split_once(',')
        .ok_or_else(|| "The file in this message is damaged.".to_string())?;
    let mut parts = head.split(';');
    let mime = parts.next().unwrap_or("").trim().to_ascii_lowercase();
    let is_base64 = parts.any(|p| p.trim().eq_ignore_ascii_case("base64"));
    let bytes = if is_base64 {
        let clean: String = payload
            .chars()
            .filter(|c| !c.is_ascii_whitespace())
            .collect();
        base64::engine::general_purpose::STANDARD
            .decode(clean.as_bytes())
            .map_err(|_| "The file in this message is damaged.".to_string())?
    } else {
        percent_decode(payload)
    };
    if bytes.len() > MAX_SAVE_BYTES {
        return Err("This file is too large to save from the chat.".to_string());
    }
    Ok((
        if mime.is_empty() {
            "text/plain".to_string()
        } else {
            mime
        },
        bytes,
    ))
}

fn percent_decode(s: &str) -> Vec<u8> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = |c: u8| (c as char).to_digit(16);
            if let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2])) {
                out.push((h * 16 + l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    out
}

fn extension_for(mime: &str) -> &'static str {
    match mime {
        "image/png" => "png",
        "image/jpeg" | "image/jpg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/svg+xml" => "svg",
        "image/heic" => "heic",
        "application/pdf" => "pdf",
        "application/json" => "json",
        "application/zip" => "zip",
        "text/plain" => "txt",
        "text/markdown" => "md",
        "text/csv" => "csv",
        "text/html" => "html",
        _ => "bin",
    }
}

/// A safe file name: no folders, no hidden-file dot, no control or reserved characters; given an extension from
/// the media type when it has none.
pub(crate) fn safe_file_name(name: Option<&str>, mime: &str) -> String {
    let raw = name.unwrap_or("").rsplit(['/', '\\']).next().unwrap_or("");
    let mut clean: String = raw
        .chars()
        .map(|c| {
            if c.is_control() || "<>:\"|?*".contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    clean = clean.trim().trim_start_matches('.').trim().to_string();
    if clean.chars().count() > MAX_NAME_CHARS {
        let (stem, ext) = split_ext(&clean);
        let keep = MAX_NAME_CHARS
            .saturating_sub(ext.chars().count() + 1)
            .max(1);
        let stem: String = stem.chars().take(keep).collect();
        clean = if ext.is_empty() {
            stem
        } else {
            format!("{stem}.{ext}")
        };
    }
    if clean.is_empty() {
        clean = if mime.starts_with("image/") {
            "picture".into()
        } else {
            "file".into()
        };
    }
    if split_ext(&clean).1.is_empty() {
        clean = format!("{clean}.{}", extension_for(mime));
    }
    clean
}

fn split_ext(name: &str) -> (&str, &str) {
    match name.rfind('.') {
        Some(i) if i > 0 && i + 1 < name.len() => (&name[..i], &name[i + 1..]),
        _ => (name, ""),
    }
}

/// Write `bytes` into `dir` as `name`, or `name (2)`, `name (3)`… if taken. Never overwrites.
pub(crate) fn write_unique(dir: &Path, name: &str, bytes: &[u8]) -> Result<PathBuf, String> {
    std::fs::create_dir_all(dir)
        .map_err(|e| format!("The Downloads folder could not be opened: {e}"))?;
    let (stem, ext) = split_ext(name);
    for n in 1..=999u32 {
        let candidate = match (n, ext.is_empty()) {
            (1, _) => name.to_string(),
            (_, true) => format!("{stem} ({n})"),
            (_, false) => format!("{stem} ({n}).{ext}"),
        };
        let path = dir.join(&candidate);
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(mut f) => {
                if let Err(e) = f.write_all(bytes).and_then(|_| f.sync_all()) {
                    let _ = std::fs::remove_file(&path);
                    return Err(format!("The file could not be saved: {e}"));
                }
                return Ok(path);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("The file could not be saved: {e}")),
        }
    }
    Err("Too many files with this name in Downloads; rename some and try again.".to_string())
}

fn downloads_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .download_dir()
        .or_else(|_| app.path().home_dir().map(|h| h.join("Downloads")))
        .map_err(|_| "The Downloads folder could not be found.".to_string())
}

/// Save a picture or file from a message into Downloads; returns where it was saved.
#[tauri::command(async)]
pub fn chat_file_save(
    app: tauri::AppHandle,
    name: Option<String>,
    data_url: String,
) -> Result<String, String> {
    let (mime, bytes) = decode_data_url(&data_url)?;
    let file_name = safe_file_name(name.as_deref(), &mime);
    let path = write_unique(&downloads_dir(&app)?, &file_name, &bytes)?;
    Ok(path.to_string_lossy().into_owned())
}

/// Show a saved file in its folder (only files inside Downloads).
#[tauri::command(async)]
pub fn chat_file_reveal(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let dir = downloads_dir(&app)?;
    let dir = dir.canonicalize().unwrap_or(dir);
    let file = Path::new(&path)
        .canonicalize()
        .map_err(|_| "The saved file is no longer there.".to_string())?;
    if !file.starts_with(&dir) {
        return Err("Only files saved from the chat can be shown.".to_string());
    }
    let status = if cfg!(target_os = "macos") {
        std::process::Command::new("open")
            .arg("-R")
            .arg(&file)
            .status()
    } else if cfg!(target_os = "windows") {
        std::process::Command::new("explorer")
            .arg(format!("/select,{}", file.display()))
            .status()
    } else {
        std::process::Command::new("xdg-open")
            .arg(file.parent().unwrap_or(&dir))
            .status()
    };
    // Windows Explorer returns 1 even when it opens the folder: only failing to start it is an error.
    status
        .map(|_| ())
        .map_err(|e| format!("The folder could not be opened: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_base64_and_plain_data_urls() {
        let (mime, bytes) = decode_data_url("data:image/png;base64,aGVsbG8=").unwrap();
        assert_eq!(
            (mime.as_str(), bytes.as_slice()),
            ("image/png", b"hello".as_slice())
        );
        let (mime, bytes) = decode_data_url("data:,a%20b%zz").unwrap();
        assert_eq!(
            (mime.as_str(), bytes.as_slice()),
            ("text/plain", b"a b%zz".as_slice())
        );
        assert!(decode_data_url("file:///etc/passwd").is_err());
        assert!(decode_data_url("data:image/png;base64,@@@").is_err());
        assert!(decode_data_url("data:image/png;base64").is_err());
    }

    #[test]
    fn names_are_safe() {
        assert_eq!(
            safe_file_name(Some("../../etc/passwd"), "text/plain"),
            "passwd.txt"
        );
        assert_eq!(safe_file_name(Some("..\\..\\a.png"), "image/png"), "a.png");
        assert_eq!(safe_file_name(Some(".hidden"), "text/plain"), "hidden.txt");
        assert_eq!(safe_file_name(Some("a:b?.png"), "image/png"), "a_b_.png");
        assert_eq!(safe_file_name(None, "image/jpeg"), "picture.jpg");
        assert_eq!(safe_file_name(Some("   "), "application/x-foo"), "file.bin");
        let long = format!("{}.pdf", "x".repeat(500));
        let got = safe_file_name(Some(&long), "application/pdf");
        assert!(
            got.ends_with(".pdf") && got.chars().count() <= MAX_NAME_CHARS,
            "{got}"
        );
    }

    #[test]
    fn never_overwrites() {
        let dir = std::env::temp_dir().join(format!("random-dl-{}", uuid::Uuid::new_v4()));
        let a = write_unique(&dir, "shot.png", b"one").unwrap();
        let b = write_unique(&dir, "shot.png", b"two").unwrap();
        let c = write_unique(&dir, "notes", b"three").unwrap();
        let d = write_unique(&dir, "notes", b"four").unwrap();
        assert_eq!(a.file_name().unwrap(), "shot.png");
        assert_eq!(b.file_name().unwrap(), "shot (2).png");
        assert_eq!(d.file_name().unwrap(), "notes (2)");
        assert_eq!(std::fs::read(&a).unwrap(), b"one");
        assert_eq!(std::fs::read(&b).unwrap(), b"two");
        assert_eq!(std::fs::read(&c).unwrap(), b"three");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
