//! Provider API keys kept in the system keychain (macOS Keychain, Windows Credential Manager, Secret Service on
//! Linux): service `random-x.providers`, account = the provider id. Keys go from the Settings screen straight in
//! here and are read only by the engine when it calls the provider; they are never returned to the screen.
//!
//! The engine looks for a provider's key in this order: the config file's `apiKey` (`{file:…}`, `{env:…}` or plain
//! text), then this keychain item, then the provider's usual environment variable.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

/// Provider ids as the config file uses them: short, lowercase letters, digits, `-` and `_`.
pub fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
}

/// Whether each provider has a saved key, so listing providers does not open the keychain every time.
fn saved_cache() -> &'static Mutex<HashMap<String, bool>> {
    static CACHE: OnceLock<Mutex<HashMap<String, bool>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn remember(id: &str, saved: bool) {
    saved_cache()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .insert(id.to_string(), saved);
}

#[cfg(not(test))]
mod backend {
    /// Keychain service name; the account is the provider id.
    const SERVICE: &str = "random-x.providers";

    fn entry(id: &str) -> Result<keyring::Entry, String> {
        keyring::Entry::new(SERVICE, id)
            .map_err(|_| "The system keychain could not be opened.".to_string())
    }

    pub fn get(id: &str) -> Result<Option<String>, String> {
        match entry(id)?.get_password() {
            Ok(k) => Ok(Some(k)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err("The key could not be read from the system keychain.".into()),
        }
    }

    pub fn set(id: &str, key: &str) -> Result<(), String> {
        entry(id)?
            .set_password(key)
            .map_err(|_| "The key could not be saved in the system keychain.".to_string())
    }

    pub fn remove(id: &str) -> Result<(), String> {
        match entry(id)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err("The key could not be removed from the system keychain.".into()),
        }
    }
}

/// Tests never touch the real keychain.
#[cfg(test)]
mod backend {
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};

    fn store() -> &'static Mutex<HashMap<String, String>> {
        static S: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
        S.get_or_init(|| Mutex::new(HashMap::new()))
    }

    pub fn get(id: &str) -> Result<Option<String>, String> {
        Ok(store().lock().unwrap().get(id).cloned())
    }

    pub fn set(id: &str, key: &str) -> Result<(), String> {
        store().lock().unwrap().insert(id.into(), key.into());
        Ok(())
    }

    pub fn remove(id: &str) -> Result<(), String> {
        store().lock().unwrap().remove(id);
        Ok(())
    }
}

/// The saved key, or `None` (also when the keychain cannot be read: the caller then says no key is saved).
pub fn get(id: &str) -> Option<String> {
    if !valid_id(id) {
        return None;
    }
    let key = backend::get(id)
        .ok()
        .flatten()
        .filter(|k| !k.trim().is_empty());
    remember(id, key.is_some());
    key.map(|k| k.trim().to_string())
}

/// Check a key's shape (not its value against the provider): one line, no spaces, a plausible length.
pub fn check_shape(key: &str) -> Result<String, String> {
    let k = key.trim();
    if k.is_empty() {
        return Err("Paste the provider's API key first.".into());
    }
    if k.chars().any(char::is_whitespace) {
        return Err("A key has no spaces or line breaks. Copy it again.".into());
    }
    if k.len() < 8 || k.len() > 512 {
        return Err(
            "That does not look like an API key. Copy it again with the provider's Copy button."
                .into(),
        );
    }
    Ok(k.to_string())
}

pub fn set(id: &str, key: &str) -> Result<(), String> {
    if !valid_id(id) {
        return Err("That provider id is not valid.".into());
    }
    let k = check_shape(key)?;
    backend::set(id, &k)?;
    remember(id, true);
    Ok(())
}

pub fn remove(id: &str) -> Result<(), String> {
    if !valid_id(id) {
        return Err("That provider id is not valid.".into());
    }
    backend::remove(id)?;
    remember(id, false);
    Ok(())
}

/// Whether a key is saved (from memory after the first look).
pub fn is_saved(id: &str) -> bool {
    if let Some(s) = saved_cache()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(id)
    {
        return *s;
    }
    get(id).is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saves_checks_and_removes_keys() {
        assert!(valid_id("anthropic") && valid_id("my_gw-2"));
        assert!(!valid_id("") && !valid_id("Bad Id") && !valid_id("../x"));
        assert!(set("pk-test", "has space here").is_err());
        assert!(set("pk-test", "short").is_err());
        set("pk-test", "  sk-test-0123456789abcdef \n").unwrap();
        assert!(is_saved("pk-test"));
        assert_eq!(get("pk-test").as_deref(), Some("sk-test-0123456789abcdef"));
        remove("pk-test").unwrap();
        assert!(!is_saved("pk-test"));
        assert_eq!(get("pk-test"), None);
    }
}
