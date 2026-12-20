//! The HTTP plugin only lets the window reach URLs its capability allows. Engines live at addresses the person
//! adds (this computer on a random port, LAN names, Tailscale names, IPs), so every such shape must pass.
//! The matcher below mirrors `tauri-plugin-http` 2.x `scope::parse_url_pattern`.

use urlpattern::{UrlPattern, UrlPatternInit, UrlPatternMatchInput};

fn parse(s: &str) -> UrlPattern {
    let mut init =
        UrlPatternInit::parse_constructor_string::<regex::Regex>(s, None).expect("pattern parses");
    if init.search.as_ref().map(|p| p.is_empty()).unwrap_or(true) {
        init.search = Some("*".into());
    }
    if init.hash.as_ref().map(|p| p.is_empty()).unwrap_or(true) {
        init.hash = Some("*".into());
    }
    if init
        .pathname
        .as_ref()
        .map(|p| p.is_empty() || p == "/")
        .unwrap_or(true)
    {
        init.pathname = Some("*".into());
    }
    UrlPattern::parse(init, Default::default()).expect("pattern compiles")
}

fn allowed_patterns() -> Vec<UrlPattern> {
    let raw = include_str!("../capabilities/default.json");
    let cap: serde_json::Value = serde_json::from_str(raw).expect("capability is JSON");
    let perms = cap["permissions"].as_array().expect("permissions list");
    let http = perms
        .iter()
        .find(|p| p["identifier"] == "http:default")
        .expect("http:default permission present");
    http["allow"]
        .as_array()
        .expect("allow list")
        .iter()
        .map(|e| parse(e["url"].as_str().expect("url string")))
        .collect()
}

fn allowed(pats: &[UrlPattern], url: &str) -> bool {
    let u = url::Url::parse(url).expect("test url parses");
    pats.iter().any(|p| {
        p.test(UrlPatternMatchInput::Url(u.clone()))
            .unwrap_or(false)
    })
}

#[test]
fn engine_addresses_pass() {
    let pats = allowed_patterns();
    for url in [
        "http://127.0.0.1:4096/api/info",
        "http://127.0.0.1:53817/session?directory=%2FUsers%2Fx&archived=false",
        "http://localhost:4096/event",
        "http://[::1]:4096/api/info",
        "http://worker.local:4096/api/info",
        "https://worker.example.ts.net/api/info",
        "https://example.com:8443/session/abc/message",
        "http://192.168.1.20/api/info",
    ] {
        assert!(allowed(&pats, url), "capability blocks {url}");
    }
}

#[test]
fn other_schemes_blocked() {
    let pats = allowed_patterns();
    for url in [
        "file:///etc/passwd",
        "ftp://example.com/x",
        "tauri://localhost/x",
    ] {
        assert!(!allowed(&pats, url), "capability lets {url} through");
    }
}
