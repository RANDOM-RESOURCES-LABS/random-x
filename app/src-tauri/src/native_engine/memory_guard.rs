//! Refuse to persist text that looks like a credential (memory entries, summaries).

use regex::Regex;
use std::sync::OnceLock;

fn patterns() -> &'static [Regex] {
    static P: OnceLock<Vec<Regex>> = OnceLock::new();
    P.get_or_init(|| {
        [
            r"-----BEGIN [A-Z ]*PRIVATE KEY-----",
            r"\bsk-(?:proj-|ant-)?[A-Za-z0-9_\-]{20,}",
            r"\bgh[pousr]_[A-Za-z0-9]{30,}",
            r"\bgithub_pat_[A-Za-z0-9_]{40,}",
            r"\bAKIA[0-9A-Z]{16}\b",
            r"\bxox[baprs]-[A-Za-z0-9-]{10,}",
            r"\bAIza[0-9A-Za-z_\-]{35}\b",
            r"\bsk_live_[0-9a-zA-Z]{20,}",
            r"(?i)\b(password|passwd|secret|api[_-]?key|token)\s*[:=]\s*\S{8,}",
        ]
        .iter()
        .filter_map(|p| Regex::new(p).ok())
        .collect()
    })
}

pub fn looks_secret(text: &str) -> bool {
    patterns().iter().any(|re| re.is_match(text))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flags_keys_but_not_ordinary_facts() {
        assert!(looks_secret("token: abcdefgh12345678"));
        assert!(looks_secret("use ghp_abcdefghijklmnopqrstuvwxyz0123456789"));
        assert!(looks_secret("-----BEGIN OPENSSH PRIVATE KEY-----"));
        assert!(looks_secret("AKIAABCDEFGHIJKLMNOP"));
        assert!(!looks_secret("The person prefers pnpm and small commits."));
        assert!(!looks_secret(
            "Keys live in the macOS Keychain item github-pat."
        ));
    }
}
