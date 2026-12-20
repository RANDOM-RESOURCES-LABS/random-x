//! Sign-in for remote connectors (MCP authorization, spec 2025-11-25): OAuth 2.1 with PKCE for a desktop app.
//!
//! 1. The server answers 401 with `WWW-Authenticate: Bearer resource_metadata="…", scope="…"`; its protected resource
//!    metadata (RFC 9728) names the authorization server, whose metadata (RFC 8414 / OpenID) gives the endpoints.
//! 2. Client: the connector's own `oauth.clientId` if the config has one, else Dynamic Client Registration
//!    (RFC 7591) as a public client with a loopback redirect.
//! 3. The browser opens the authorization page (PKCE S256, `state`, `resource` = the server's canonical URI, scope
//!    from the challenge or the resource's `scopes_supported`); a one-shot listener on 127.0.0.1 takes the callback.
//! 4. The code is exchanged for tokens, which go to the system keychain (never to the config, logs or the window);
//!    they are refreshed before they expire and sent only to the server they were issued for.

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// How long the person has to finish signing in in the browser.
const SIGN_IN_WAIT: Duration = Duration::from_secs(300);
/// Loopback ports tried for the callback, so a registered redirect stays the same between sign-ins when it can.
const CALLBACK_PORTS: std::ops::RangeInclusive<u16> = 33418..=33427;
/// Refresh this long before the access token runs out.
const REFRESH_EARLY_MS: u64 = 60_000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct StoredToken {
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: Option<String>,
    /// Milliseconds since 1970 when the access token runs out (None: the server did not say).
    #[serde(default)]
    pub expires_at: Option<u64>,
    pub token_endpoint: String,
    pub client_id: String,
    pub resource: String,
    #[serde(default)]
    pub scope: Option<String>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn b64url(bytes: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

/// The keychain account for one connector at one address (a changed address needs a new sign-in).
fn account(server_id: &str, url: &str) -> String {
    let h = Sha256::digest(canonical_resource(url).as_bytes());
    format!("{server_id}:{}", &b64url(&h)[..16])
}

// ---------- token store (system keychain; in memory under test) ----------

#[cfg(not(test))]
mod store {
    const SERVICE: &str = "random-x.connectors";

    fn entry(account: &str) -> Result<keyring::Entry, String> {
        keyring::Entry::new(SERVICE, account)
            .map_err(|_| "The system keychain could not be opened.".to_string())
    }
    pub fn get(account: &str) -> Option<String> {
        entry(account).ok()?.get_password().ok()
    }
    pub fn set(account: &str, value: &str) -> Result<(), String> {
        entry(account)?
            .set_password(value)
            .map_err(|_| "The sign-in could not be saved in the system keychain.".to_string())
    }
    pub fn remove(account: &str) -> Result<(), String> {
        match entry(account)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err("The sign-in could not be removed from the system keychain.".into()),
        }
    }
}

#[cfg(test)]
mod store {
    use std::collections::HashMap;
    use std::sync::Mutex;
    static MEM: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);
    pub fn get(account: &str) -> Option<String> {
        MEM.lock().unwrap().as_ref()?.get(account).cloned()
    }
    pub fn set(account: &str, value: &str) -> Result<(), String> {
        MEM.lock()
            .unwrap()
            .get_or_insert_with(HashMap::new)
            .insert(account.into(), value.into());
        Ok(())
    }
    pub fn remove(account: &str) -> Result<(), String> {
        if let Some(m) = MEM.lock().unwrap().as_mut() {
            m.remove(account);
        }
        Ok(())
    }
}

pub fn load(server_id: &str, url: &str) -> Option<StoredToken> {
    let raw = store::get(&account(server_id, url))?;
    let t: StoredToken = serde_json::from_str(&raw).ok()?;
    // Never send a token to a server it was not issued for.
    (t.resource == canonical_resource(url)).then_some(t)
}

pub fn save(server_id: &str, url: &str, t: &StoredToken) -> Result<(), String> {
    store::set(
        &account(server_id, url),
        &serde_json::to_string(t).map_err(|e| e.to_string())?,
    )
}

pub fn sign_out(server_id: &str, url: &str) -> Result<(), String> {
    store::remove(&account(server_id, url))
}

pub fn is_signed_in(server_id: &str, url: &str) -> bool {
    load(server_id, url).is_some()
}

// ---------- URLs and headers ----------

/// The server's canonical URI for `resource` (RFC 8707): lowercase scheme and host, no fragment or query, no
/// trailing slash.
pub fn canonical_resource(url: &str) -> String {
    match reqwest::Url::parse(url.trim()) {
        Ok(mut u) => {
            u.set_fragment(None);
            u.set_query(None);
            let s = u.to_string();
            s.strip_suffix('/').map(String::from).unwrap_or(s)
        }
        Err(_) => url.trim().trim_end_matches('/').to_string(),
    }
}

/// The parameters of a `WWW-Authenticate: Bearer …` challenge (`resource_metadata`, `scope`, `error`, …).
pub fn parse_challenge(header: &str) -> std::collections::HashMap<String, String> {
    let mut out = std::collections::HashMap::new();
    let rest = header.trim();
    let rest = rest
        .strip_prefix("Bearer")
        .or_else(|| rest.strip_prefix("bearer"))
        .unwrap_or(rest);
    let mut chars = rest.chars().peekable();
    loop {
        while chars.peek().is_some_and(|c| *c == ',' || c.is_whitespace()) {
            chars.next();
        }
        let key: String =
            std::iter::from_fn(|| chars.next_if(|c| *c != '=' && *c != ',')).collect();
        if key.trim().is_empty() || chars.next() != Some('=') {
            break;
        }
        let value: String = if chars.peek() == Some(&'"') {
            chars.next();
            let mut v = String::new();
            while let Some(c) = chars.next() {
                match c {
                    '\\' => {
                        if let Some(n) = chars.next() {
                            v.push(n);
                        }
                    }
                    '"' => break,
                    _ => v.push(c),
                }
            }
            v
        } else {
            std::iter::from_fn(|| chars.next_if(|c| *c != ',')).collect::<String>()
        };
        out.insert(key.trim().to_ascii_lowercase(), value.trim().to_string());
    }
    out
}

/// Where the protected resource metadata may be, in the spec's order (after the challenge's own URL).
pub fn resource_metadata_candidates(server_url: &str) -> Vec<String> {
    let Ok(u) = reqwest::Url::parse(server_url) else {
        return Vec::new();
    };
    let origin = u.origin().ascii_serialization();
    let path = u.path().trim_end_matches('/');
    let mut out = Vec::new();
    if !path.is_empty() {
        out.push(format!(
            "{origin}/.well-known/oauth-protected-resource{path}"
        ));
    }
    out.push(format!("{origin}/.well-known/oauth-protected-resource"));
    out
}

/// Where the authorization server's metadata may be, in the spec's order.
pub fn auth_server_metadata_candidates(issuer: &str) -> Vec<String> {
    let Ok(u) = reqwest::Url::parse(issuer) else {
        return Vec::new();
    };
    let origin = u.origin().ascii_serialization();
    let path = u.path().trim_end_matches('/');
    if path.is_empty() {
        vec![
            format!("{origin}/.well-known/oauth-authorization-server"),
            format!("{origin}/.well-known/openid-configuration"),
        ]
    } else {
        vec![
            format!("{origin}/.well-known/oauth-authorization-server{path}"),
            format!("{origin}/.well-known/openid-configuration{path}"),
            format!("{origin}{path}/.well-known/openid-configuration"),
        ]
    }
}

/// A PKCE verifier (256 random bits) and its S256 challenge.
pub fn pkce() -> (String, String) {
    let mut bytes = Vec::with_capacity(32);
    bytes.extend_from_slice(uuid::Uuid::new_v4().as_bytes());
    bytes.extend_from_slice(uuid::Uuid::new_v4().as_bytes());
    let verifier = b64url(&bytes);
    let challenge = b64url(&Sha256::digest(verifier.as_bytes()));
    (verifier, challenge)
}

// ---------- discovery ----------

#[derive(Debug, Clone)]
pub struct Discovered {
    pub authorization_endpoint: String,
    pub token_endpoint: String,
    pub registration_endpoint: Option<String>,
    pub scope: Option<String>,
}

fn https_or_local(url: &str) -> bool {
    url.starts_with("https://")
        || url.starts_with("http://127.0.0.1")
        || url.starts_with("http://localhost")
}

async fn get_json(client: &reqwest::Client, url: &str) -> Option<Value> {
    let r = client
        .get(url)
        .header("Accept", "application/json")
        .header("MCP-Protocol-Version", super::mcp::PROTOCOL_VERSION)
        .send()
        .await
        .ok()?;
    if !r.status().is_success() {
        return None;
    }
    r.json::<Value>().await.ok()
}

/// Find the authorization server for `server_url` from its 401 challenge (or the well-known fallbacks).
pub async fn discover(
    client: &reqwest::Client,
    server_url: &str,
    challenge: Option<&str>,
) -> Result<Discovered, String> {
    let params = challenge.map(parse_challenge).unwrap_or_default();
    let mut prm_urls: Vec<String> = params
        .get("resource_metadata")
        .cloned()
        .into_iter()
        .collect();
    prm_urls.extend(resource_metadata_candidates(server_url));
    let mut prm = None;
    for u in &prm_urls {
        if let Some(v) = get_json(client, u).await
            && v.get("authorization_servers")
                .and_then(|a| a.as_array())
                .is_some_and(|a| !a.is_empty())
        {
            prm = Some(v);
            break;
        }
    }
    let prm = prm.ok_or(
        "This connector does not say where to sign in (no protected resource metadata). Add a token in its \
         headers instead.",
    )?;
    let issuer = prm["authorization_servers"][0]
        .as_str()
        .ok_or("The connector's sign-in address is not valid.")?
        .to_string();
    let mut asm = None;
    for u in auth_server_metadata_candidates(&issuer) {
        if let Some(v) = get_json(client, &u).await
            && v.get("authorization_endpoint").is_some()
            && v.get("token_endpoint").is_some()
        {
            asm = Some(v);
            break;
        }
    }
    let asm = asm.ok_or_else(|| format!("The sign-in server {issuer} could not be read."))?;
    // PKCE S256 must be supported (and said so), or the sign-in is not safe to do.
    let s256 = asm
        .get("code_challenge_methods_supported")
        .and_then(|m| m.as_array())
        .is_some_and(|m| m.iter().any(|x| x == "S256"));
    if !s256 {
        return Err(format!(
            "The sign-in server {issuer} does not support PKCE (S256), so random will not sign in there."
        ));
    }
    let s = |k: &str| asm.get(k).and_then(|v| v.as_str()).map(String::from);
    let authorization_endpoint = s("authorization_endpoint").unwrap_or_default();
    let token_endpoint = s("token_endpoint").unwrap_or_default();
    if !https_or_local(&authorization_endpoint) || !https_or_local(&token_endpoint) {
        return Err(
            "The sign-in server does not use HTTPS, so random will not sign in there.".into(),
        );
    }
    let scope = params.get("scope").cloned().or_else(|| {
        prm.get("scopes_supported")
            .and_then(|a| a.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str())
                    .collect::<Vec<_>>()
                    .join(" ")
            })
            .filter(|s| !s.is_empty())
    });
    Ok(Discovered {
        authorization_endpoint,
        token_endpoint,
        registration_endpoint: s("registration_endpoint"),
        scope,
    })
}

/// Register random as a public client (RFC 7591) for this redirect.
pub async fn register(
    client: &reqwest::Client,
    endpoint: &str,
    redirect_uri: &str,
) -> Result<String, String> {
    let r = client
        .post(endpoint)
        .json(&serde_json::json!({
            "client_name": "random",
            "redirect_uris": [redirect_uri],
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "token_endpoint_auth_method": "none",
        }))
        .send()
        .await
        .map_err(|e| format!("Could not register with the sign-in server: {e}"))?;
    let status = r.status();
    let v: Value = r.json().await.unwrap_or(Value::Null);
    if !status.is_success() {
        return Err(format!(
            "The sign-in server refused to register random ({status}). Add a client id as `oauth.clientId` in this \
             connector's settings."
        ));
    }
    v.get("client_id")
        .and_then(|c| c.as_str())
        .map(String::from)
        .ok_or("The sign-in server gave no client id.".into())
}

// ---------- tokens ----------

fn token_from_response(
    v: &Value,
    previous: Option<&StoredToken>,
    token_endpoint: &str,
    client_id: &str,
    resource: &str,
) -> Result<StoredToken, String> {
    let access = v
        .get("access_token")
        .and_then(|a| a.as_str())
        .ok_or_else(|| {
            let e = v
                .get("error_description")
                .or_else(|| v.get("error"))
                .and_then(|e| e.as_str());
            format!(
                "The sign-in server gave no token{}",
                e.map(|e| format!(": {e}")).unwrap_or_default()
            )
        })?;
    Ok(StoredToken {
        access_token: access.to_string(),
        refresh_token: v
            .get("refresh_token")
            .and_then(|r| r.as_str())
            .map(String::from)
            // A refresh that returns no new refresh token keeps the old one.
            .or_else(|| previous.and_then(|p| p.refresh_token.clone())),
        expires_at: v
            .get("expires_in")
            .and_then(|e| e.as_u64())
            .map(|s| now_ms() + s * 1000),
        token_endpoint: token_endpoint.into(),
        client_id: client_id.into(),
        resource: resource.into(),
        scope: v
            .get("scope")
            .and_then(|s| s.as_str())
            .map(String::from)
            .or_else(|| previous.and_then(|p| p.scope.clone())),
    })
}

async fn post_form(
    client: &reqwest::Client,
    url: &str,
    form: &[(&str, &str)],
) -> Result<Value, String> {
    let r = client
        .post(url)
        .header("Accept", "application/json")
        .form(form)
        .send()
        .await
        .map_err(|e| format!("The sign-in server could not be reached: {e}"))?;
    Ok(r.json::<Value>().await.unwrap_or(Value::Null))
}

/// Use the refresh token for a new access token (kept in the keychain). Err when there is none or it was refused.
pub async fn refresh(
    client: &reqwest::Client,
    server_id: &str,
    url: &str,
) -> Result<StoredToken, String> {
    let t = load(server_id, url).ok_or("Not signed in.")?;
    let rt = t
        .refresh_token
        .clone()
        .ok_or("The sign-in has run out. Sign in again.")?;
    let v = post_form(
        client,
        &t.token_endpoint,
        &[
            ("grant_type", "refresh_token"),
            ("refresh_token", &rt),
            ("client_id", &t.client_id),
            ("resource", &t.resource),
        ],
    )
    .await?;
    let fresh = token_from_response(&v, Some(&t), &t.token_endpoint, &t.client_id, &t.resource)
        .map_err(|_| "The sign-in has run out. Sign in again.".to_string())?;
    save(server_id, url, &fresh)?;
    Ok(fresh)
}

/// The access token to send to this connector now: refreshed first when it is about to run out.
pub async fn bearer(client: &reqwest::Client, server_id: &str, url: &str) -> Option<String> {
    let t = load(server_id, url)?;
    if t.expires_at
        .is_some_and(|at| at <= now_ms() + REFRESH_EARLY_MS)
        && t.refresh_token.is_some()
    {
        return refresh(client, server_id, url)
            .await
            .ok()
            .map(|t| t.access_token);
    }
    Some(t.access_token)
}

// ---------- the browser sign-in ----------

/// Open a web address in the person's browser.
pub fn open_in_browser(url: &str) -> Result<(), String> {
    let status = if cfg!(target_os = "macos") {
        std::process::Command::new("open").arg(url).status()
    } else if cfg!(target_os = "windows") {
        // `start` would split the address at every `&`.
        std::process::Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", url])
            .status()
    } else {
        std::process::Command::new("xdg-open").arg(url).status()
    };
    status
        .map(|_| ())
        .map_err(|e| format!("The browser could not be opened: {e}"))
}

async fn bind_callback() -> Result<(tokio::net::TcpListener, u16), String> {
    for port in CALLBACK_PORTS {
        if let Ok(l) = tokio::net::TcpListener::bind(("127.0.0.1", port)).await {
            return Ok((l, port));
        }
    }
    let l = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|e| format!("Could not wait for the sign-in: {e}"))?;
    let port = l.local_addr().map_err(|e| e.to_string())?.port();
    Ok((l, port))
}

const DONE_PAGE: &str = "<!doctype html><meta charset=utf-8><title>random</title><body style=\"font:16px system-ui;\
margin:4rem auto;max-width:32rem\"><h1>Signed in</h1><p>You can close this tab and go back to random.</p>";

fn fail_page(msg: &str) -> String {
    let safe = msg
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    format!(
        "<!doctype html><meta charset=utf-8><title>random</title><body style=\"font:16px system-ui;margin:4rem auto;\
         max-width:32rem\"><h1>Sign-in did not finish</h1><p>{safe}</p><p>Go back to random and try again.</p>"
    )
}

/// Wait for the browser to come back to `/callback` with our `state`; returns the code.
async fn wait_for_code(listener: tokio::net::TcpListener, state: &str) -> Result<String, String> {
    loop {
        let (mut sock, _) = listener
            .accept()
            .await
            .map_err(|e| format!("Could not take the sign-in reply: {e}"))?;
        let mut buf = vec![0u8; 16 * 1024];
        let n = tokio::time::timeout(Duration::from_secs(10), sock.read(&mut buf))
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or(0);
        let head = String::from_utf8_lossy(&buf[..n]);
        let target = head
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .unwrap_or("");
        let parsed = reqwest::Url::parse(&format!("http://127.0.0.1{target}")).ok();
        let is_callback = parsed.as_ref().is_some_and(|u| u.path() == "/callback");
        if !is_callback {
            let _ = sock
                .write_all(
                    b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                )
                .await;
            continue;
        }
        let q: std::collections::HashMap<String, String> = parsed
            .map(|u| {
                u.query_pairs()
                    .map(|(k, v)| (k.into_owned(), v.into_owned()))
                    .collect()
            })
            .unwrap_or_default();
        let outcome = if q.get("state").map(String::as_str) != Some(state) {
            Err("The sign-in reply did not match this sign-in (state). Try again.".to_string())
        } else if let Some(e) = q.get("error") {
            Err(format!(
                "The sign-in was refused: {}",
                q.get("error_description").unwrap_or(e)
            ))
        } else {
            q.get("code")
                .cloned()
                .ok_or("The sign-in reply had no code.".to_string())
        };
        let page = match &outcome {
            Ok(_) => DONE_PAGE.to_string(),
            Err(e) => fail_page(e),
        };
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{page}",
            page.len()
        );
        let _ = sock.write_all(resp.as_bytes()).await;
        let _ = sock.shutdown().await;
        return outcome;
    }
}

/// The authorization page address.
pub fn authorization_url(
    d: &Discovered,
    client_id: &str,
    redirect_uri: &str,
    challenge: &str,
    state: &str,
    resource: &str,
) -> Result<String, String> {
    let mut u = reqwest::Url::parse(&d.authorization_endpoint)
        .map_err(|_| "The sign-in address is not valid.".to_string())?;
    {
        let mut q = u.query_pairs_mut();
        q.append_pair("response_type", "code")
            .append_pair("client_id", client_id)
            .append_pair("redirect_uri", redirect_uri)
            .append_pair("code_challenge", challenge)
            .append_pair("code_challenge_method", "S256")
            .append_pair("state", state)
            .append_pair("resource", resource);
        if let Some(s) = &d.scope {
            q.append_pair("scope", s);
        }
    }
    Ok(u.to_string())
}

/// The whole sign-in: discover, register, open the browser, wait, exchange, save. `open` shows the page.
pub async fn sign_in(
    server_id: &str,
    url: &str,
    challenge: Option<&str>,
    configured_client_id: Option<&str>,
    open: impl FnOnce(&str) -> Result<(), String>,
) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())?;
    let d = discover(&client, url, challenge).await?;
    let (listener, port) = bind_callback().await?;
    let redirect_uri = format!("http://127.0.0.1:{port}/callback");
    let client_id = match configured_client_id {
        Some(c) => c.to_string(),
        None => {
            let ep = d.registration_endpoint.as_deref().ok_or(
                "This sign-in server needs a client id: add `oauth.clientId` to the connector's settings (from the \
                 service's developer settings).",
            )?;
            register(&client, ep, &redirect_uri).await?
        }
    };
    let (verifier, code_challenge) = pkce();
    let state = b64url(uuid::Uuid::new_v4().as_bytes());
    let resource = canonical_resource(url);
    let auth = authorization_url(
        &d,
        &client_id,
        &redirect_uri,
        &code_challenge,
        &state,
        &resource,
    )?;
    open(&auth)?;
    let code = tokio::time::timeout(SIGN_IN_WAIT, wait_for_code(listener, &state))
        .await
        .map_err(|_| "The sign-in was not finished within 5 minutes. Try again.".to_string())??;
    let v = post_form(
        &client,
        &d.token_endpoint,
        &[
            ("grant_type", "authorization_code"),
            ("code", &code),
            ("redirect_uri", &redirect_uri),
            ("client_id", &client_id),
            ("code_verifier", &verifier),
            ("resource", &resource),
        ],
    )
    .await?;
    let mut t = token_from_response(&v, None, &d.token_endpoint, &client_id, &resource)?;
    if t.scope.is_none() {
        t.scope = d.scope.clone();
    }
    save(server_id, url, &t)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_challenges() {
        let p = parse_challenge(
            r#"Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource", scope="files:read files:write", error="insufficient_scope""#,
        );
        assert_eq!(
            p["resource_metadata"],
            "https://mcp.example.com/.well-known/oauth-protected-resource"
        );
        assert_eq!(p["scope"], "files:read files:write");
        assert_eq!(p["error"], "insufficient_scope");
        assert!(parse_challenge("Bearer").is_empty());
        assert_eq!(
            parse_challenge(r#"Bearer realm=x, scope="a \"b\"""#)["scope"],
            "a \"b\""
        );
    }

    #[test]
    fn builds_the_spec_addresses() {
        assert_eq!(
            canonical_resource("HTTPS://MCP.Example.com/mcp/?x=1#f"),
            "https://mcp.example.com/mcp"
        );
        assert_eq!(
            canonical_resource("https://mcp.example.com/"),
            "https://mcp.example.com"
        );
        assert_eq!(
            resource_metadata_candidates("https://example.com/public/mcp"),
            vec![
                "https://example.com/.well-known/oauth-protected-resource/public/mcp",
                "https://example.com/.well-known/oauth-protected-resource"
            ]
        );
        assert_eq!(
            auth_server_metadata_candidates("https://auth.example.com/tenant1"),
            vec![
                "https://auth.example.com/.well-known/oauth-authorization-server/tenant1",
                "https://auth.example.com/.well-known/openid-configuration/tenant1",
                "https://auth.example.com/tenant1/.well-known/openid-configuration"
            ]
        );
        assert_eq!(
            auth_server_metadata_candidates("https://auth.example.com"),
            vec![
                "https://auth.example.com/.well-known/oauth-authorization-server",
                "https://auth.example.com/.well-known/openid-configuration"
            ]
        );
    }

    #[test]
    fn pkce_is_s256_of_the_verifier() {
        let (v, c) = pkce();
        assert!(v.len() >= 43, "{v}");
        assert_eq!(c, b64url(&Sha256::digest(v.as_bytes())));
        assert_ne!(pkce().0, v);
    }

    #[test]
    fn tokens_stay_with_their_server_and_keep_the_refresh_token() {
        let url = "https://mcp.example.com/mcp";
        let first = token_from_response(
            &serde_json::json!({ "access_token": "a1", "refresh_token": "r1", "expires_in": 3600, "scope": "s" }),
            None,
            "https://auth/token",
            "cid",
            &canonical_resource(url),
        )
        .unwrap();
        save("gh", url, &first).unwrap();
        assert!(is_signed_in("gh", url));
        assert!(
            load("gh", "https://other.example.com/mcp").is_none(),
            "another address needs its own sign-in"
        );
        let next = token_from_response(
            &serde_json::json!({ "access_token": "a2", "expires_in": 3600 }),
            Some(&first),
            "https://auth/token",
            "cid",
            &first.resource,
        )
        .unwrap();
        assert_eq!(next.refresh_token.as_deref(), Some("r1"));
        assert_eq!(next.scope.as_deref(), Some("s"));
        assert!(
            token_from_response(
                &serde_json::json!({ "error": "invalid_grant" }),
                None,
                "t",
                "c",
                "r"
            )
            .unwrap_err()
            .contains("invalid_grant")
        );
        sign_out("gh", url).unwrap();
        assert!(!is_signed_in("gh", url));
    }

    #[test]
    fn the_authorization_address_carries_pkce_state_and_resource() {
        let d = Discovered {
            authorization_endpoint: "https://auth.example.com/authorize?prompt=consent".into(),
            token_endpoint: "https://auth.example.com/token".into(),
            registration_endpoint: None,
            scope: Some("repo read:user".into()),
        };
        let u = authorization_url(
            &d,
            "cid",
            "http://127.0.0.1:33418/callback",
            "chal",
            "st",
            "https://mcp.example.com",
        )
        .unwrap();
        let q: std::collections::HashMap<_, _> = reqwest::Url::parse(&u)
            .unwrap()
            .query_pairs()
            .into_owned()
            .collect();
        assert_eq!(q["prompt"], "consent");
        assert_eq!(q["code_challenge_method"], "S256");
        assert_eq!(q["resource"], "https://mcp.example.com");
        assert_eq!(q["scope"], "repo read:user");
        assert_eq!(q["state"], "st");
    }

    /// The whole flow against a stand-in server: 401 challenge → metadata → registration → browser → callback →
    /// token, saved; then a refresh.
    #[tokio::test]
    async fn signs_in_end_to_end_against_a_stand_in_server() {
        use axum::{
            Json, Router,
            extract::Form,
            routing::{get, post},
        };
        let app = Router::new()
            .route(
                "/.well-known/oauth-protected-resource/mcp",
                get(|| async {
                    Json(serde_json::json!({ "resource": "x", "authorization_servers": ["http://127.0.0.1:PORT"], "scopes_supported": ["tools"] }))
                }),
            )
            .route(
                "/.well-known/oauth-authorization-server",
                get(|| async {
                    Json(serde_json::json!({
                        "issuer": "x",
                        "authorization_endpoint": "http://127.0.0.1:PORT/authorize",
                        "token_endpoint": "http://127.0.0.1:PORT/token",
                        "registration_endpoint": "http://127.0.0.1:PORT/register",
                        "code_challenge_methods_supported": ["S256"]
                    }))
                }),
            )
            .route("/register", post(|| async { Json(serde_json::json!({ "client_id": "dyn-client" })) }))
            .route(
                "/token",
                post(|Form(f): Form<std::collections::HashMap<String, String>>| async move {
                    let ok = match f.get("grant_type").map(String::as_str) {
                        Some("authorization_code") => {
                            f.get("code").map(String::as_str) == Some("the-code")
                                && f.get("client_id").map(String::as_str) == Some("dyn-client")
                                && f.get("code_verifier").is_some_and(|v| v.len() >= 43)
                                && f.contains_key("resource")
                        }
                        Some("refresh_token") => f.get("refresh_token").map(String::as_str) == Some("r-1"),
                        _ => false,
                    };
                    let tok = if f.get("grant_type").map(String::as_str) == Some("refresh_token") { "a-2" } else { "a-1" };
                    if ok {
                        Json(serde_json::json!({ "access_token": tok, "refresh_token": "r-1", "expires_in": 30 }))
                    } else {
                        Json(serde_json::json!({ "error": "invalid_grant" }))
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        // The metadata names this server's own port.
        let app = app.layer(axum::middleware::map_response(
            move |r: axum::response::Response| async move {
                let (parts, body) = r.into_parts();
                let bytes = axum::body::to_bytes(body, 1 << 20).await.unwrap();
                let text = String::from_utf8_lossy(&bytes).replace("PORT", &port.to_string());
                let mut parts = parts;
                parts.headers.remove(axum::http::header::CONTENT_LENGTH);
                axum::response::Response::from_parts(parts, axum::body::Body::from(text))
            },
        ));
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let server = format!("http://127.0.0.1:{port}/mcp");
        // The "browser": follow the authorization address straight back to the callback with a code.
        let browser = |auth: &str| -> Result<(), String> {
            let u = reqwest::Url::parse(auth).unwrap();
            let q: std::collections::HashMap<_, _> = u.query_pairs().into_owned().collect();
            assert_eq!(q["client_id"], "dyn-client");
            assert_eq!(q["scope"], "tools");
            let back = format!("{}?code=the-code&state={}", q["redirect_uri"], q["state"]);
            tokio::spawn(async move {
                let _ = reqwest::get(back).await;
            });
            Ok(())
        };
        sign_in("demo", &server, None, None, browser).await.unwrap();
        let t = load("demo", &server).unwrap();
        assert_eq!(t.access_token, "a-1");
        // Runs out within a minute: bearer() refreshes first.
        let client = reqwest::Client::new();
        assert_eq!(
            bearer(&client, "demo", &server).await.as_deref(),
            Some("a-2")
        );
        sign_out("demo", &server).unwrap();
    }
}
