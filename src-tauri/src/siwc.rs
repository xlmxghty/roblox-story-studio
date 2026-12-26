//! Native OpenAI Sign in with ChatGPT (OSS/local plan usage).
//! The renderer never receives credentials or the authorization URL.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use reqwest::{Client, Url};
use ring::{rand::{SecureRandom, SystemRandom}, signature};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, time::{Duration, SystemTime, UNIX_EPOCH}};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_opener::OpenerExt;
use tokio::{io::{AsyncReadExt, AsyncWriteExt}, net::TcpListener, sync::Mutex, time::timeout};

const ISSUER: &str = "https://auth.openai.com";
const DISCOVERY: &str = "https://auth.openai.com/.well-known/openid-configuration";
const AUTH: &str = "https://auth.openai.com/api/accounts/authorize";
const TOKEN: &str = "https://auth.openai.com/api/accounts/oauth/token";
const JWKS: &str = "https://auth.openai.com/.well-known/jwks.json";
const RESOURCE: &str = "https://api.openai.com/v1";
const MODELS: &str = "https://api.openai.com/v1/models";
const RESPONSES: &str = "https://api.openai.com/v1/responses";
const DYNAMIC_CLIENT: &str = "dynamic_agent_client";
const CALLBACK: &str = "/auth/callback";
const SCOPES: &str = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const SHARING: &str = "chatgpt.tokens.use.direct";
const KEYCHAIN_SERVICE: &str = "app.robloxstorystudio.desktop.siwc";
const KEYCHAIN_ACCOUNT: &str = "registrations-v1";
const MAX_BODY: usize = 4 * 1024 * 1024;
const MAX_STREAM: usize = 16 * 1024 * 1024;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SiwcError {
    code: String,
    message: String,
    status: Option<u16>,
    request_id: Option<String>,
    param: Option<String>,
    shape: Option<&'static str>,
    mime: Option<&'static str>,
    step: Option<&'static str>,
}
type Result<T> = std::result::Result<T, SiwcError>;
fn err(code: &str, message: &str) -> SiwcError {
    SiwcError { code: code.into(), message: message.into(), status: None, request_id: None, param: None, shape: None, mime: None, step: None }
}
fn clock() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs() }
fn random_bytes<const N: usize>() -> Result<[u8; N]> {
    let mut bytes = [0; N];
    SystemRandom::new().fill(&mut bytes).map_err(|_| err("crypto", "Secure random generator failed"))?;
    Ok(bytes)
}
fn random_value() -> Result<String> { Ok(B64.encode(random_bytes::<32>()?)) }
fn new_host_id() -> Result<String> {
    let mut b = random_bytes::<16>()?;
    b[6] = (b[6] & 15) | 64;
    b[8] = (b[8] & 63) | 128;
    let h = b.iter().map(|x| format!("{x:02x}")).collect::<String>();
    Ok(format!("urn:uuid:{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..]))
}
fn challenge(verifier: &str) -> String { B64.encode(Sha256::digest(verifier.as_bytes())) }
fn http() -> Result<Client> {
    Client::builder().connect_timeout(Duration::from_secs(15)).timeout(Duration::from_secs(180))
        .redirect(reqwest::redirect::Policy::none()).build()
        .map_err(|_| err("network", "Could not initialize OpenAI connection"))
}
fn neterr(_: reqwest::Error) -> SiwcError { err("network", "Could not complete the OpenAI connection") }
// Only known-safe machine-readable tokens, never arbitrary server text or credentials.
fn diagnostic(v: Option<&str>) -> Option<String> {
    v.filter(|s| !s.is_empty() && s.len() <= 100 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"_-.[]".contains(&b))).map(str::to_owned)
}
fn api_error(status: Option<u16>, request_id: Option<String>, v: &Value) -> SiwcError {
    let raw = v.pointer("/error/code").and_then(Value::as_str)
        .or_else(|| v.get("error").and_then(Value::as_str))
        .or_else(|| v.get("code").and_then(Value::as_str));
    let known = match raw.unwrap_or("") {
        "subscription_sharing_user_not_eligible" => ("subscription_sharing_user_not_eligible", "ChatGPT plan usage is unavailable for this account or workspace."),
        "subscription_sharing_usage_limit_exceeded" => ("subscription_sharing_usage_limit_exceeded", "ChatGPT plan usage limit reached. Check ChatGPT Settings → Usage."),
        "subscription_sharing_usage_unavailable" => ("subscription_sharing_usage_unavailable", "ChatGPT plan usage could not be checked. Try again later."),
        "subscription_sharing_unsupported_capability" => ("subscription_sharing_unsupported_capability", "The selected model or request capability is not supported."),
        "subscription_sharing_route_not_supported" => ("subscription_sharing_route_not_supported", "This ChatGPT plan request route is not supported."),
        "subscription_sharing_invalid_user" => ("subscription_sharing_invalid_user", "ChatGPT credentials were rejected. Sign in again."),
        "chatpass_v2_scope_not_authorized" => ("chatpass_v2_scope_not_authorized", "ChatGPT plan sharing permission is missing."),
        "chatpass_v2_invalid_authorization_context" => ("chatpass_v2_invalid_authorization_context", "ChatGPT authorization context is invalid."),
        "subscription_sharing_user_unavailable" => ("subscription_sharing_user_unavailable", "ChatGPT account information is temporarily unavailable."),
        "invalid_client" => ("invalid_client", "ChatGPT client registration was rejected."),
        "invalid_grant" | "invalid_refresh_token" | "token_expired" | "refresh_token_expired" | "refresh_token_invalidated" | "refresh_token_reused" =>
            ("invalid_grant", "ChatGPT authorization has expired or was revoked. Sign in again."),
        "invalid_request_error" | "invalid_value" | "unsupported_parameter" | "unsupported_value" |
        "model_not_found" | "context_length_exceeded" | "rate_limit_exceeded" | "server_error" |
        "invalid_type" | "missing_required_parameter" => (raw.unwrap(), "Request rejected by OpenAI."),
        _ => match status {
            Some(401) => ("auth", "ChatGPT authorization was rejected."),
            Some(403) => ("forbidden", "ChatGPT denied this request. Check account, policy and plan permission."),
            Some(429) => ("quota", "ChatGPT request limit reached. Check ChatGPT Settings → Usage."),
            Some(503) => ("unavailable", "ChatGPT plan routing is temporarily unavailable."),
            Some(500..=599) => ("server", "OpenAI service error. Try later."),
            _ => ("api_error", "OpenAI did not complete the request."),
        }
    };
    SiwcError { shape: None, mime: None, step: None, code: known.0.into(), message: known.1.into(), status, request_id,
        param: diagnostic(v.pointer("/error/param").and_then(Value::as_str)) }
}
async fn limited_body(mut r: reqwest::Response) -> Result<Value> {
    let mut data = Vec::new();
    while let Some(chunk) = r.chunk().await.map_err(neterr)? {
        if data.len() + chunk.len() > MAX_BODY { return Err(err("protocol", "OpenAI response exceeded the size limit")); }
        data.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&data).map_err(|_| err("protocol", "Invalid OpenAI response"))
}
fn request_id(r: &reqwest::Response) -> Option<String> {
    diagnostic(r.headers().get("x-request-id").and_then(|v| v.to_str().ok()))
}
async fn json_response(r: reqwest::Response) -> Result<Value> {
    let status = r.status().as_u16();
    let id = request_id(&r);
    if !(200..300).contains(&status) {
        let v = limited_body(r).await.unwrap_or(Value::Null);
        return Err(api_error(Some(status), id, &v));
    }
    limited_body(r).await
}

#[derive(Default)]
pub struct SiwcState(Mutex<()>);
// The same lock covers Keychain load/read/rotate/save, sign-in and inference.
// A separate OS advisory lock prevents another process racing refresh-token rotation.
#[cfg(target_os = "macos")]
fn process_lock(app: &AppHandle) -> Result<std::fs::File> {
    use std::os::unix::{fs::OpenOptionsExt, io::AsRawFd};
    let dir = app.path().app_local_data_dir().map_err(|_| err("storage", "Cannot locate app data folder"))?;
    std::fs::create_dir_all(&dir).map_err(|_| err("storage", "Cannot prepare app data folder"))?;
    let f = std::fs::OpenOptions::new().read(true).write(true).create(true).mode(0o600)
        .custom_flags(libc::O_NOFOLLOW).open(dir.join("siwc.lock"))
        .map_err(|_| err("storage", "Cannot open the ChatGPT session lock"))?;
    // SAFETY: fd is valid for the lifetime of f. Closing f releases the advisory lock.
    if unsafe { libc::flock(f.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err(err("busy", "Another ChatGPT operation is in progress"));
    }
    Ok(f)
}
#[cfg(not(target_os = "macos"))]
fn process_lock(_: &AppHandle) -> Result<std::fs::File> {
    Err(err("unsupported", "Secure ChatGPT sign-in is currently available only on macOS"))
}
#[derive(Serialize, Deserialize)]
struct Credentials {
    access_token: String,
    refresh_token: Option<String>,
    id_token: String,
    scopes: Vec<String>,
    expires_at: u64,
    earliest_refresh_at: Option<u64>,
}
impl Credentials {
    fn sharing(&self) -> bool {
        [SHARING, "resource.invoke"].iter().all(|s| self.scopes.iter().any(|scope| scope == s))
    }
}
#[derive(Serialize, Deserialize)]
struct Profile {
    id: String,
    client_id: String,
    subject: String,
    email: Option<String>,
    credentials: Option<Credentials>,
}
#[derive(Serialize, Deserialize)]
struct Registry {
    host_id: String,
    active_account_id: Option<String>,
    profiles: Vec<Profile>,
}
#[cfg(target_os = "macos")]
fn keychain() -> Result<keyring::Entry> {
    keyring::Entry::new(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT).map_err(|_| err("storage", "Cannot access macOS Keychain"))
}
#[cfg(target_os = "macos")]
fn load() -> Result<Registry> {
    match keychain()?.get_password() {
        Ok(v) => serde_json::from_str(&v).map_err(|_| err("storage", "ChatGPT registry is unreadable; credentials were not overwritten")),
        Err(keyring::Error::NoEntry) => Ok(Registry { host_id: new_host_id()?, active_account_id: None, profiles: vec![] }),
        Err(_) => Err(err("storage", "Cannot read ChatGPT credentials from macOS Keychain")),
    }
}
#[cfg(target_os = "macos")]
fn save(r: &Registry) -> Result<()> {
    let s = serde_json::to_string(r).map_err(|_| err("storage", "Cannot serialize ChatGPT registration"))?;
    keychain()?.set_password(&s).map_err(|_| err("storage", "Cannot save ChatGPT credentials in macOS Keychain"))
}
#[cfg(not(target_os = "macos"))]
fn load() -> Result<Registry> { Err(err("unsupported", "Secure ChatGPT sign-in is currently available only on macOS")) }
#[cfg(not(target_os = "macos"))]
fn save(_: &Registry) -> Result<()> { Err(err("unsupported", "Secure ChatGPT sign-in is currently available only on macOS")) }

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountStatus {
    id: String,
    email: Option<String>,
    connected: bool,
    sharing: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    active_account_id: Option<String>,
    accounts: Vec<AccountStatus>,
}
fn status(r: &Registry) -> Status {
    Status { active_account_id: r.active_account_id.clone(), accounts: r.profiles.iter().map(|p| AccountStatus {
        id: p.id.clone(), email: p.email.clone(), connected: p.credentials.is_some(),
        sharing: p.credentials.as_ref().is_some_and(Credentials::sharing),
    }).collect() }
}
fn profile_index(r: &Registry, id: &str) -> Result<usize> {
    r.profiles.iter().position(|p| p.id == id).ok_or_else(|| err("account", "ChatGPT account not found"))
}

#[derive(Deserialize)]
struct Identity {
    iss: String,
    aud: Value,
    exp: u64,
    sub: String,
    nonce: Option<String>,
    email: Option<String>,
    azp: Option<String>,
    nbf: Option<u64>,
}
fn verify_identity(token: &str, client_id: &str, nonce: Option<&str>, keys: &Value, now: u64) -> Result<Identity> {
    let invalid = || err("identity", "Could not verify the OpenAI ID token");
    if token.len() > 32768 { return Err(invalid()); }
    let parts: Vec<_> = token.split('.').collect();
    if parts.len() != 3 { return Err(invalid()); }
    let header: Value = serde_json::from_slice(&B64.decode(parts[0]).map_err(|_| invalid())?).map_err(|_| invalid())?;
    if header["alg"] != "RS256" || header.get("crit").is_some() { return Err(invalid()); }
    let kid = header["kid"].as_str().ok_or_else(invalid)?;
    let jwk = keys["keys"].as_array().and_then(|ks| ks.iter().find(|k| k["kid"].as_str() == Some(kid) && k["kty"] == "RSA"))
        .ok_or_else(invalid)?;
    if jwk.get("alg").is_some_and(|a| a != "RS256") || jwk.get("use").is_some_and(|u| u != "sig") { return Err(invalid()); }
    let n = B64.decode(jwk["n"].as_str().ok_or_else(invalid)?).map_err(|_| invalid())?;
    let e = B64.decode(jwk["e"].as_str().ok_or_else(invalid)?).map_err(|_| invalid())?;
    let sig = B64.decode(parts[2]).map_err(|_| invalid())?;
    signature::RsaPublicKeyComponents { n: &n, e: &e }
        .verify(&signature::RSA_PKCS1_2048_8192_SHA256, format!("{}.{}", parts[0], parts[1]).as_bytes(), &sig)
        .map_err(|_| invalid())?;
    let claims: Identity = serde_json::from_slice(&B64.decode(parts[1]).map_err(|_| invalid())?).map_err(|_| invalid())?;
    validate_claims(&claims, client_id, nonce, now)?;
    Ok(claims)
}
fn validate_claims(c: &Identity, client_id: &str, nonce: Option<&str>, now: u64) -> Result<()> {
    let audiences = match &c.aud {
        Value::String(s) => vec![s.as_str()],
        Value::Array(a) => a.iter().map(Value::as_str).collect::<Option<Vec<_>>>().unwrap_or_default(),
        _ => vec![],
    };
    if c.iss != ISSUER || !audiences.contains(&client_id) ||
        (audiences.len() > 1 && c.azp.as_deref() != Some(client_id)) ||
        c.azp.as_deref().is_some_and(|azp| azp != client_id) ||
        c.exp <= now || c.nbf.is_some_and(|n| n > now + 60) || c.sub.is_empty() ||
        nonce.is_some_and(|n| c.nonce.as_deref() != Some(n)) {
        return Err(err("identity", "OpenAI ID token claims did not match this sign-in"));
    }
    Ok(())
}
async fn verified(client: &Client, token: &str, client_id: &str, nonce: Option<&str>) -> Result<Identity> {
    let keys = json_response(client.get(JWKS).send().await.map_err(neterr)?).await?;
    verify_identity(token, client_id, nonce, &keys, clock())
}
fn valid_client(id: &str) -> bool { id.starts_with("oaiapp_") && id.len() <= 256 && id.len() > 7 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') }
struct Callback { code: String, client_id: String }
fn parse_callback(target: &str, redirect: &str, state: &str, saved_client: Option<&str>) -> Result<Callback> {
    let invalid = || err("callback", "Invalid ChatGPT authorization callback");
    if !target.starts_with("/auth/callback?") || target.len() > 8192 { return Err(invalid()); }
    let callback = Url::parse(&format!("http://127.0.0.1{target}")).map_err(|_| invalid())?;
    if callback.path() != CALLBACK || callback.fragment().is_some() || !redirect.ends_with(CALLBACK) { return Err(invalid()); }
    let mut map = HashMap::new();
    for (k,v) in callback.query_pairs() {
        if map.insert(k.into_owned(),v.into_owned()).is_some() { return Err(invalid()); }
    }
    if map.get("state").map(String::as_str) != Some(state) { return Err(invalid()); }
    if map.contains_key("error") { return Err(err("consent_denied", "ChatGPT sign-in was declined or interrupted")); }
    let code = map.remove("code").filter(|c| !c.is_empty()).ok_or_else(invalid)?;
    let returned_client = map.remove("client_id");
    let client_id = match (saved_client, returned_client) {
        (Some(existing), Some(returned)) if existing != returned => return Err(invalid()),
        (Some(existing), _) => existing.to_owned(),
        (None, Some(returned)) if valid_client(&returned) => returned,
        _ => return Err(invalid()),
    };
    Ok(Callback { code, client_id })
}
async fn await_callback(listener: TcpListener, redirect: &str, state: &str, saved_client: Option<&str>) -> Result<Callback> {
    timeout(Duration::from_secs(600), async {
        loop {
            let (mut stream, peer) = listener.accept().await.map_err(|_| err("callback", "Could not receive ChatGPT callback"))?;
            if !peer.ip().is_loopback() { continue; }
            let request = timeout(Duration::from_secs(3), async {
                let mut buf = vec![];
                let mut chunk = [0_u8; 1024];
                loop {
                    let n = stream.read(&mut chunk).await.ok()?;
                    if n == 0 { return None; }
                    buf.extend_from_slice(&chunk[..n]);
                    if buf.len() > 16384 { return None; }
                    if buf.windows(4).any(|x| x == b"\r\n\r\n") { break; }
                }
                let s = std::str::from_utf8(&buf).ok()?;
                let mut parts = s.lines().next()?.split_whitespace();
                if parts.next()? != "GET" { return None; }
                Some(parts.next()?.to_owned())
            }).await.ok().flatten();
            let result = request.as_deref().map(|r| parse_callback(r, redirect, state, saved_client));
            let terminal = result.as_ref().is_some_and(|r| match r {
                Ok(_) => true, Err(e) => e.code == "consent_denied"
            });
            let body = if terminal { "Authorization received. Return to Roblox Story Studio." } else { "Invalid request." };
            let code = if terminal { "200 OK" } else { "400 Bad Request" };
            let reply = format!("HTTP/1.1 {code}\r\nContent-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}", body.len());
            let _ = timeout(Duration::from_secs(2), stream.write_all(reply.as_bytes())).await;
            if terminal { return result.unwrap(); }
        }
    }).await.map_err(|_| err("timeout", "ChatGPT sign-in timed out. Start again."))?
}
#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    refresh_token: Option<String>,
    id_token: Option<String>,
    scope: Option<String>,
    token_type: String,
    expires_in: u64,
    earliest_refresh_at: Option<u64>,
}
fn parse_tokens(v: Value, previous: Option<&Credentials>, now: u64) -> Result<Credentials> {
    let t: TokenResponse = serde_json::from_value(v).map_err(|_| err("token", "OpenAI returned an invalid token response"))?;
    if t.access_token.is_empty() || !t.token_type.eq_ignore_ascii_case("bearer") || t.expires_in == 0 {
        return Err(err("token", "OpenAI returned an invalid access token"));
    }
    let id_token = t.id_token.or_else(|| previous.map(|p| p.id_token.clone())).filter(|s| !s.is_empty())
        .ok_or_else(|| err("token", "OpenAI did not return an ID token"))?;
    let scopes: Vec<String> = t.scope.map(|s| s.split_whitespace().map(str::to_owned).collect())
        .or_else(|| previous.map(|p| p.scopes.clone())).unwrap_or_default();
    if !scopes.iter().any(|s| s == "openid") { return Err(err("token", "OpenAI did not grant identity permission")); }
    let refresh_token = t.refresh_token.filter(|s| !s.is_empty());
    if scopes.iter().any(|s| s == "offline_access") && refresh_token.is_none() {
        return Err(err("token", "OpenAI did not return a replacement refresh token"));
    }
    Ok(Credentials { access_token: t.access_token, refresh_token, id_token, scopes, expires_at: now.saturating_add(t.expires_in), earliest_refresh_at: t.earliest_refresh_at })
}
#[tauri::command]
pub async fn siwc_status(app: AppHandle, state: State<'_, SiwcState>) -> Result<Status> {
    let _guard = state.0.try_lock().map_err(|_| err("busy", "A ChatGPT operation is in progress"))?;
    let _lock = process_lock(&app)?;
    Ok(status(&load()?))
}
#[tauri::command]
pub async fn siwc_sign_in(app: AppHandle, state: State<'_, SiwcState>, account_id: Option<String>, enable_usage: Option<bool>) -> Result<Status> {
    let _guard = state.0.try_lock().map_err(|_| err("busy", "A ChatGPT operation is in progress"))?;
    let _lock = process_lock(&app)?;
    let mut registry = load()?;
    // Persist host identity before any authorization attempt.
    save(&registry)?;
    let index = account_id.as_deref().map(|id| profile_index(&registry, id)).transpose()?;
    let existing = index.map(|i| &registry.profiles[i]);
    let saved_client = existing.map(|p| p.client_id.as_str());
    let verifier = B64.encode(random_bytes::<64>()?);
    let pkce = challenge(&verifier);
    let csrf = random_value()?;
    let nonce = random_value()?;
    let listener = TcpListener::bind("127.0.0.1:0").await.map_err(|_| err("callback", "Cannot open ChatGPT loopback callback"))?;
    let port = listener.local_addr().map_err(|_| err("callback", "Cannot read callback address"))?.port();
    let redirect = format!("http://127.0.0.1:{port}{CALLBACK}");
    let mut url = Url::parse(AUTH).map_err(|_| err("config", "Invalid authorization endpoint"))?;
    {
        let mut q = url.query_pairs_mut();
        q.append_pair("client_id", saved_client.unwrap_or(DYNAMIC_CLIENT))
            .append_pair("ext_agent_host_id", &registry.host_id)
            .append_pair("response_type", "code").append_pair("redirect_uri", &redirect)
            .append_pair("scope", SCOPES).append_pair("resource", RESOURCE)
            .append_pair("state", &csrf).append_pair("nonce", &nonce)
            .append_pair("code_challenge_method", "S256").append_pair("code_challenge", &pkce);
        if existing.is_none() { q.append_pair("agent_name_hint", "Roblox Story Studio"); }
        if let Some(p) = existing {
            if let Some(c) = &p.credentials {
                q.append_pair("id_token_hint", &c.id_token);
            }
            if let Some(email) = &p.email { q.append_pair("login_hint", email); }
        }
        if enable_usage.unwrap_or(false) && existing.is_some() { q.append_pair("prompt", "consent"); }
    }
    app.opener().open_url(url.as_str(), None::<&str>).map_err(|_| err("browser", "Could not open the system browser"))?;
    let cb = await_callback(listener, &redirect, &csrf, saved_client).await?;
    let client = http()?;
    let value = json_response(client.post(TOKEN).form(&[
        ("grant_type", "authorization_code"), ("client_id", &cb.client_id), ("code", &cb.code),
        ("code_verifier", &verifier), ("redirect_uri", &redirect), ("resource", RESOURCE)
    ]).send().await.map_err(neterr)?).await?;
    let credentials = parse_tokens(value, None, clock())?;
    let identity = verified(&client, &credentials.id_token, &cb.client_id, Some(&nonce)).await?;
    let id = if let Some(i) = index {
        let p = &mut registry.profiles[i];
        if p.subject != identity.sub { return Err(err("identity", "The account did not match the saved registration")); }
        p.email = identity.email;
        p.credentials = Some(credentials);
        p.id.clone()
    } else {
        if registry.profiles.iter().any(|p| p.client_id == cb.client_id) { return Err(err("identity", "Registration already exists; choose the saved account")); }
        let id = random_value()?;
        registry.profiles.push(Profile { id: id.clone(), client_id: cb.client_id, subject: identity.sub, email: identity.email, credentials: Some(credentials) });
        id
    };
    registry.active_account_id = Some(id);
    save(&registry)?;
    Ok(status(&registry))
}
#[tauri::command]
pub async fn siwc_select_account(app: AppHandle, state: State<'_, SiwcState>, account_id: String) -> Result<Status> {
    let _guard = state.0.try_lock().map_err(|_| err("busy", "A ChatGPT operation is in progress"))?;
    let _lock = process_lock(&app)?;
    let mut r = load()?;
    profile_index(&r, &account_id)?;
    r.active_account_id = Some(account_id);
    save(&r)?;
    Ok(status(&r))
}
async fn refresh(client: &Client, r: &mut Registry, i: usize) -> Result<()> {
    let p = &r.profiles[i];
    let c = p.credentials.as_ref().ok_or_else(|| err("auth", "Sign in with ChatGPT first"))?;
    let now = clock();
    if c.expires_at > now + 90 || (c.expires_at > now + 10 && c.earliest_refresh_at.is_some_and(|e| e > now)) { return Ok(()); }
    if c.earliest_refresh_at.is_some_and(|e| e > now) { return Err(err("refresh_wait", "ChatGPT session renewal is temporarily unavailable")); }
    let refresh_token = c.refresh_token.as_ref().ok_or_else(|| err("auth", "ChatGPT session expired. Sign in again."))?;
    let result = json_response(client.post(TOKEN).form(&[
        ("grant_type", "refresh_token"), ("client_id", &p.client_id),
        ("refresh_token", refresh_token), ("resource", RESOURCE),
    ]).send().await.map_err(neterr)?).await;
    let value = match result {
        Ok(v) => v,
        Err(e) if e.code == "invalid_grant" => {
            r.profiles[i].credentials = None;
            save(r)?;
            return Err(e);
        },
        Err(e) => return Err(e),
    };
    let has_new_id = value.get("id_token").and_then(Value::as_str).is_some();
    // A successful HTTP exchange consumes the old rotating token. If parsing or
    // identity verification fails, terminate the local session rather than reuse it.
    let verified_next = async {
        let next = parse_tokens(value, Some(c), now)?;
        if has_new_id {
            let identity = verified(client, &next.id_token, &p.client_id, None).await?;
            if identity.sub != p.subject { return Err(err("identity", "Renewed account identity did not match")); }
        }
        Ok(next)
    }.await;
    let next = match verified_next {
        Ok(next) => next,
        Err(e) => {
            r.profiles[i].credentials = None;
            save(r)?;
            return Err(e);
        }
    };
    r.profiles[i].credentials = Some(next);
    save(r)?;
    Ok(())
}
fn authorized(r: &Registry, i: usize) -> Result<&Credentials> {
    let c = r.profiles[i].credentials.as_ref().ok_or_else(|| err("auth", "Sign in with ChatGPT first"))?;
    if !c.sharing() { return Err(err("sharing_disabled", "Enable ChatGPT plan usage in Settings before requesting AI output")); }
    Ok(c)
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisconnectResult { status: Status, remote_revoked: bool }
#[tauri::command]
pub async fn siwc_disconnect(app: AppHandle, state: State<'_, SiwcState>, account_id: String) -> Result<DisconnectResult> {
    let _guard = state.0.try_lock().map_err(|_| err("busy", "A ChatGPT operation is in progress"))?;
    let _lock = process_lock(&app)?;
    let mut r = load()?;
    let i = profile_index(&r, &account_id)?;
    let p = &r.profiles[i];
    let remote_revoked = if let Some(c) = &p.credentials {
        if let Some(token) = &c.refresh_token {
            async {
                let client = http()?;
                let v = json_response(client.get(DISCOVERY).send().await.map_err(neterr)?).await?;
                let endpoint = v["revocation_endpoint"].as_str().and_then(|s| Url::parse(s).ok())
                    .filter(|u| u.scheme() == "https" && u.host_str() == Some("auth.openai.com") && u.port().is_none() && u.username().is_empty() && u.password().is_none() && u.fragment().is_none())
                    .ok_or_else(|| err("config", "Invalid OpenAI revocation endpoint"))?;
                if v["issuer"] != ISSUER { return Err(err("config", "Invalid OpenAI discovery issuer")); }
                for attempt in 0..3 {
                    let send = client.post(endpoint.clone()).form(&[
                        ("token", token.as_str()), ("token_type_hint", "refresh_token"), ("client_id", &p.client_id)
                    ]).send().await;
                    match send {
                        Ok(r) if r.status().as_u16() == 200 => return Ok(true),
                        Ok(r) if !r.status().is_server_error() => return Ok(false),
                        _ if attempt < 2 => tokio::time::sleep(Duration::from_secs(1 << attempt)).await,
                        _ => break,
                    }
                }
                Ok(false)
            }.await.unwrap_or(false)
        } else { false }
    } else { true };
    r.profiles[i].credentials = None;
    save(&r)?;
    Ok(DisconnectResult { status: status(&r), remote_revoked })
}
#[derive(Serialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Model { slug: String, display_name: String }
fn listed_models(v: &Value) -> Result<Vec<Model>> {
    let a = v["models"].as_array().ok_or_else(|| err("protocol", "Invalid ChatGPT model catalog"))?;
    Ok(a.iter().filter(|v| v["visibility"] == "list").filter_map(|v| Some(Model {
        slug: v["slug"].as_str()?.to_owned(), display_name: v["display_name"].as_str()?.to_owned()
    })).filter(|m| !m.slug.is_empty() && !m.display_name.is_empty()).collect())
}
async fn catalog(client: &Client, token: &str) -> Result<Vec<Model>> {
    listed_models(&json_response(client.get(MODELS).bearer_auth(token).send().await.map_err(neterr)?).await?)
}
#[tauri::command]
pub async fn siwc_models(app: AppHandle, state: State<'_, SiwcState>, account_id: String) -> Result<Vec<Model>> {
    let _guard = state.0.try_lock().map_err(|_| err("busy", "A ChatGPT operation is in progress"))?;
    let _lock = process_lock(&app)?;
    let mut r = load()?;
    let i = profile_index(&r, &account_id)?;
    authorized(&r, i)?;
    let client = http()?;
    refresh(&client, &mut r, i).await?;
    catalog(&client, &authorized(&r, i)?.access_token).await
}
#[derive(Default)]
struct Sse { strict: bool, event_name: Option<String>, after_cr: bool, started: bool, seen_event: bool, pending: Vec<u8>, data: Vec<String>, text: String, completed: bool, bytes: usize }
impl Sse {
    fn event(&mut self, rid: &Option<String>) -> Result<()> {
        let name = self.event_name.take();
        if self.data.is_empty() { return Ok(()); }
        let data = std::mem::take(&mut self.data).join("\n");
        if !self.strict && data == "[DONE]" { return Ok(()); }
        let v: Value = serde_json::from_str(&data).map_err(|_| err("malformed_sse", "Invalid ChatGPT stream event"))?;
        if self.strict {
            let kind = v["type"].as_str().unwrap_or("");
            if !(kind.starts_with("response.") || kind == "error")
                || name.as_deref().is_some_and(|n| n != kind && n != "message") {
                return Err(err("malformed_sse", "Invalid response event"));
            }
            if kind == "response.completed" && (v["response"]["status"] != "completed"
                || !v["response"]["error"].is_null() || !v["response"]["incomplete_details"].is_null()) {
                return Err(err("incomplete", "Invalid completion status"));
            }
        }
        self.seen_event = true;
        match v["type"].as_str() {
            None => return Err(err("malformed_sse", "Missing event type")),
            Some("response.output_text.delta") => self.text.push_str(v["delta"].as_str().ok_or_else(|| err("missing_delta", "Missing ChatGPT text delta"))?),
            Some("response.completed") => self.completed = true,
            Some("response.failed") => return Err(api_error(None, rid.clone(), &v["response"])),
            Some("error") => return Err(api_error(None, rid.clone(), &v)),
            Some("response.incomplete") => return Err(err("incomplete", "ChatGPT response was incomplete")),
            _ => {}
        }
        Ok(())
    }
    fn feed(&mut self, b: &[u8], rid: &Option<String>) -> Result<()> {
        self.bytes = self.bytes.saturating_add(b.len());
        if self.bytes > MAX_STREAM { return Err(err("limit", "ChatGPT stream exceeded the size limit")); }
        for &byte in b {
            if self.after_cr && byte == b'\n' { self.after_cr = false; continue; }
            self.after_cr = byte == b'\r';
            if !self.after_cr && byte != b'\n' { self.pending.push(byte); continue; }
            let line = std::str::from_utf8(&self.pending).map_err(|_| err("invalid_utf8", "Invalid stream encoding"))?;
            let line = if self.started { line } else { line.trim_start_matches('\u{feff}') };
            self.started = true;
            if line.is_empty() {
                self.event(rid)?;
                if self.completed { break; }
            } else if let Some(data) = line.strip_prefix("data:") {
                self.data.push(data.strip_prefix(' ').unwrap_or(data).to_owned());
            } else if let Some(name) = line.strip_prefix("event:") {
                self.event_name = Some(name.trim().to_owned());
            } else if self.strict && !line.starts_with(':') && !line.starts_with("id:") && !line.starts_with("retry:") {
                return Err(err("malformed_sse", "Invalid SSE field"));
            }
            self.pending.clear();
        }
        Ok(())
    }
    fn finish(self) -> Result<String> {
        if std::str::from_utf8(&self.pending).is_err() { return Err(err("invalid_utf8", "Invalid stream encoding")); }
        if !self.seen_event { return Err(err("malformed_sse", "No complete stream events")); }
        if !self.completed { return Err(err("incomplete", "ChatGPT stream ended without a completed response")); }
        if self.text.trim().is_empty() { return Err(err("empty", "ChatGPT completed without text output")); }
        Ok(self.text)
    }
}
fn response_body(model: &str, system: &str, prompt: &str, schema: Option<Value>) -> Value {
    // SIWC docs permit instructions and user input. Do not send unsupported Gemini parameters.
    let mut instructions = system.to_owned();
    if let Some(schema) = schema { instructions.push_str("\nReturn valid JSON conforming to this schema. Do not include surrounding markdown.\n"); instructions.push_str(&schema.to_string()); }
    let mut body = json!({ "model": model, "input": [{"role":"user","content":prompt}], "store":false, "stream":true });
    if !instructions.is_empty() { body["instructions"] = Value::String(instructions); }
    body
}
#[tauri::command]
pub async fn siwc_generate(app: AppHandle, state: State<'_, SiwcState>, account_id: String, model: String, system: String, prompt: String, schema: Option<Value>) -> Result<String> {
    let _guard = state.0.try_lock().map_err(|_| err("busy", "A ChatGPT operation is in progress"))?;
    let _lock = process_lock(&app)?;
    let mut r = load()?;
    let i = profile_index(&r, &account_id)?;
    authorized(&r, i)?;
    let client = http()?;
    refresh(&client, &mut r, i).await.map_err(|e| SiwcError { step: Some("refresh"), ..e })?;
    let token = &authorized(&r, i)?.access_token;
    if !catalog(&client, token).await.map_err(|e| SiwcError { step: Some("catalog"), ..e })?.iter().any(|m| m.slug == model) {
        return Err(err("model", "Choose an available ChatGPT model from the account catalog"));
    }
    let body = response_body(&model, &system, &prompt, schema);
    let response = client.post(RESPONSES).header("Accept", "text/event-stream").bearer_auth(token).json(&body).send().await.map_err(|e| SiwcError { step: Some("responses"), ..neterr(e) })?;
    read_stream(response).await
}

async fn read_stream(mut response: reqwest::Response) -> Result<String> {
    let rid = request_id(&response);
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        let error = api_error(Some(status), rid, &limited_body(response).await.unwrap_or(Value::Null));
        return Err(SiwcError { step: Some("responses"), ..error });
    }
    // Never expose arbitrary header values or response bodies to the UI.
    let mime = match response.headers().get("content-type") {
        None => "missing",
        Some(raw) => match raw.to_str().unwrap_or("").split(';').next().unwrap_or("").trim().to_ascii_lowercase().as_str() {
            "text/event-stream" => "text/event-stream",
            "text/html" => "text/html",
            "application/json" => "application/json",
            _ => "other",
        },
    };
    let stream_error = |e: SiwcError| SiwcError {
        mime: Some(mime), step: Some("stream"), status: Some(status), request_id: rid.clone(), ..e
    };
    // Only the exact TLS endpoint may omit MIME. Redirects are disabled in http().
    let strict = mime == "missing" && response.url().as_str() == RESPONSES;
    if !strict && mime != "text/event-stream" {
        return Err(stream_error(err("unexpected_content_type", "Expected an event stream")));
    }
    let mut parser = Sse { strict, ..Default::default() };
    let mut prefix = Vec::new();
    let mut shape = None;
    while let Some(chunk) = response.chunk().await.map_err(neterr).map_err(stream_error)? {
        if strict && shape != Some("sse") {
            if prefix.len() + chunk.len() > MAX_STREAM { return Err(stream_error(err("limit","Response too large"))); }
            prefix.extend_from_slice(&chunk);
            let bytes = prefix.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&prefix);
            let start = bytes.trim_ascii_start();
            if start.is_empty() || b"\xef\xbb\xbf".starts_with(bytes) { continue; }
            if matches!(start[0], b'{' | b'[') {
                shape = Some("json");
                if prefix.len() > MAX_BODY { return Err(stream_error(SiwcError { shape, ..err("limit","Response too large") })); }
                continue;
            }
            if start[0] == b'<' { return Err(stream_error(SiwcError { shape: Some("html"), ..err("malformed_sse","Expected SSE") })); }
            let fields: &[&[u8]] = &[b":", b"event:", b"data:", b"id:", b"retry:"];
            if !fields.iter().any(|f| start.starts_with(f)) {
                if fields.iter().any(|f| f.starts_with(start)) { continue; }
                return Err(stream_error(SiwcError { shape: Some("other"), ..err("malformed_sse","Expected SSE") }));
            }
            shape = Some("sse");
            parser.feed(&prefix, &rid).map_err(|e| stream_error(SiwcError { shape, ..e }))?;
            prefix = Vec::new();
        } else {
            parser.feed(&chunk, &rid).map_err(|e| stream_error(SiwcError { shape, ..e }))?;
        }
        if parser.completed { break; }
    }
    if strict && shape != Some("sse") {
        let bytes = prefix.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&prefix);
        let mut failure = err("malformed_sse", "Expected SSE");
        if shape == Some("json") {
            if let Ok(value) = serde_json::from_slice::<Value>(bytes) {
                if value.get("error").is_some() { failure.code = api_error(None,None,&value).code; }
            }
        } else { shape = Some(if bytes.trim_ascii().is_empty() { "empty" } else { "other" }); }
        return Err(stream_error(SiwcError { shape, ..failure }));
    }
    parser.finish().map_err(|e| stream_error(SiwcError { shape, ..e }))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pkce_and_opaque_host() {
        assert_eq!(challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
        let s = new_host_id().unwrap();
        assert_eq!(s.len(), 45);
        assert!(s.starts_with("urn:uuid:"));
        assert_ne!(s, new_host_id().unwrap());
        assert_ne!(random_value().unwrap(), random_value().unwrap());
    }
    #[test]
    fn callback_requires_exact_path_state_and_client() {
        let redirect = "http://127.0.0.1:42/auth/callback";
        let a = parse_callback("/auth/callback?state=state&code=code&client_id=oaiapp_mock",redirect,"state",None).unwrap();
        assert_eq!(a.code,"code"); assert_eq!(a.client_id,"oaiapp_mock");
        assert_eq!(parse_callback("/auth/callback?state=state&code=code",redirect,"state",Some("oaiapp_saved")).unwrap().client_id,"oaiapp_saved");
        for bad in ["/callback?state=state&code=code","/auth/callback?state=bad&code=code","/auth/callback?state=state&state=state&code=x","/auth/callback?state=state&code=x&client_id=dynamic_agent_client","/auth/callback?state=state&code=x&client_id=oaiapp_mismatch"] {
            assert!(parse_callback(bad,redirect,"state",Some("oaiapp_saved")).is_err());
        }
        assert_eq!(parse_callback("/auth/callback?state=state&error=access_denied",redirect,"state",None).err().unwrap().code,"consent_denied");
    }
    #[test]
    fn signed_fixture_rejects_bad_claims_and_signature() {
        let fixture: Value = serde_json::from_str(include_str!("siwc_fixture.json")).unwrap();
        let token = fixture["token"].as_str().unwrap();
        let keys = &fixture["jwks"];
        assert_eq!(verify_identity(token,"oaiapp_mock",Some("nonce"),keys,1900000000).unwrap().sub,"mock-sub");
        assert!(verify_identity(token,"oaiapp_other",Some("nonce"),keys,1900000000).is_err());
        assert!(verify_identity(token,"oaiapp_mock",Some("other"),keys,1900000000).is_err());
        assert!(verify_identity(token,"oaiapp_mock",Some("nonce"),keys,2000000000).is_err());
        let mut parts = token.split('.').collect::<Vec<_>>();
        let mut sig = B64.decode(parts[2]).unwrap(); sig[0] ^= 1;
        let new_sig = B64.encode(sig); parts[2] = &new_sig;
        assert!(verify_identity(&parts.join("."),"oaiapp_mock",Some("nonce"),keys,1900000000).is_err());
    }
    fn mock_tokens(scope: &str) -> Value {
        json!({"access_token":"fake-access","refresh_token":"fake-refresh","id_token":"fake-id","scope":scope,"token_type":"Bearer","expires_in":3600,"earliest_refresh_at":100})
    }
    #[test]
    fn scope_denial_and_rotation() {
        let identity = parse_tokens(mock_tokens("openid profile email"),None,0).unwrap();
        assert!(!identity.sharing());
        let c = parse_tokens(mock_tokens(SCOPES),None,100).unwrap();
        assert!(c.sharing()); assert_eq!(c.expires_at,3700);
        let next = parse_tokens(json!({"access_token":"next","refresh_token":"replacement","token_type":"Bearer","expires_in":3600}),Some(&c),200).unwrap();
        assert_eq!(next.refresh_token.as_deref(),Some("replacement"));
        assert_eq!(next.id_token,"fake-id"); assert!(next.sharing());
        assert!(parse_tokens(json!({"access_token":"next","token_type":"Bearer","expires_in":3600}),Some(&c),200).is_err());
    }
    #[test]
    fn only_listed_models_and_documented_request() {
        let models = listed_models(&json!({"models":[{"slug":"good","display_name":"Good","visibility":"list"},{"slug":"hide","display_name":"Hidden","visibility":"hide"},{"slug":"missing"}]})).unwrap();
        assert_eq!(models,vec![Model{slug:"good".into(),display_name:"Good".into()}]);
        let request = response_body("good","instructions","prompt",Some(json!({"type":"object"})));
        assert_eq!(request["store"],false); assert_eq!(request["stream"],true);
        assert_eq!(request["input"][0]["role"],"user");
        assert!(request["instructions"].as_str().unwrap().contains("JSON"));
        assert!(request.get("temperature").is_none());
        assert_eq!(response_body("mock", "", "Say exactly: OK", None),
            json!({"model":"mock","input":[{"role":"user","content":"Say exactly: OK"}],"stream":true,"store":false}));
        let failure = api_error(Some(400),Some("req_mock".into()),&json!({"error":{"code":"unsupported_parameter","message":"private"}}));
        assert_eq!(failure.code, "unsupported_parameter");
        assert!(!serde_json::to_string(&failure).unwrap().contains("private"));
    }
    #[test]
    fn split_sse_text_and_completed() {
        let mut s = Sse::default();
        for piece in "\u{feff}: ping\r\n\r\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"hello 🌍\"}\r\n\r\ndata: {\"type\":\"response.completed\"}\n\n".as_bytes().chunks(1) {
            s.feed(piece,&None).unwrap();
        }
        assert_eq!(s.finish().unwrap(),"hello 🌍");
    }
    #[test]
    fn incomplete_error_and_no_text_are_not_success() {
        let mut s = Sse::default(); s.feed(b"data: {\"type\":\"response.output_text.delta\",\"delta\":\"partial\"}\n\n",&None).unwrap();
        assert_eq!(s.finish().unwrap_err().code,"incomplete");
        let mut s = Sse::default(); s.feed(b"data: {\"type\":\"response.completed\"}\n\n",&None).unwrap();
        assert_eq!(s.finish().unwrap_err().code,"empty");
        let mut s = Sse::default();
        let e = s.feed(b"data: {\"type\":\"response.failed\",\"response\":{\"error\":{\"code\":\"subscription_sharing_usage_limit_exceeded\",\"message\":\"secret\",\"param\":\"model\"}}}\n\n",&Some("req_mock".into())).unwrap_err();
        assert_eq!(e.code,"subscription_sharing_usage_limit_exceeded"); assert_eq!(e.request_id.as_deref(),Some("req_mock"));
        assert!(!e.message.contains("secret"));
    }
    #[test]
    fn direct_admission_errors_do_not_echo_secret_body() {
        let e = api_error(Some(403),Some("req_mock".into()),&json!({"detail":"private token abc"}));
        assert_eq!(e.status,Some(403)); assert_eq!(e.code,"forbidden"); assert!(!e.message.contains("private"));
    }

    fn mock_http(mime: Option<&str>, body: &[u8]) -> Result<String> {
        use reqwest::ResponseBuilderExt;
        let mut builder = tauri::http::Response::builder().status(200).url(RESPONSES.parse().unwrap());
        if let Some(m) = mime { builder = builder.header("Content-Type", m); }
        tauri::async_runtime::block_on(read_stream(builder.body(body.to_vec()).unwrap().into()))
    }
    #[test]
    fn http_mime_and_safe_diagnostics() {
        let body = b"data: {\"type\":\"response.output_text.delta\",\"delta\":\"OK\"}\r\rdata: {\"type\":\"response.completed\"}\r\r";
        assert_eq!(mock_http(Some("Text/Event-Stream ; charset=utf-8"), body).unwrap(), "OK");
        for (header, expected) in [(Some("text/html; private"),"text/html"),
            (Some("application/json"),"application/json"), (Some("text/event-stream-private"),"other")] {
            let e = mock_http(header, b"private").unwrap_err();
            assert_eq!(e.code,"unexpected_content_type");
            assert_eq!((e.mime,e.step,e.status),(Some(expected),Some("stream"),Some(200)));
            assert!(!serde_json::to_string(&e).unwrap().contains("private"));
        }
    }
    #[test]
    fn stream_failure_types() {
        let cases: &[(&[u8], &str)] = &[(b"{}", "malformed_sse"),(b"<html>\n\n","malformed_sse"),
            (b"data: private\n\n","malformed_sse"),(b"data: \xff\n","invalid_utf8"),
            (b"data: {\"type\":\"response.output_text.delta\"}\n\n","missing_delta")];
        for (body, code) in cases {
            assert_eq!(mock_http(Some("text/event-stream"),body).unwrap_err().code,*code);
        }
        let mut s = Sse { bytes: MAX_STREAM, ..Default::default() };
        assert_eq!(s.feed(b"x",&None).unwrap_err().code,"limit");
    }

    #[test]
    fn missing_mime_requires_official_endpoint_and_complete_events() {
        let body = "\u{feff}: ping\r\nevent: response.output_text.delta\r\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"OK\"}\r\n\r\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\r\n\r\n";
        for mime in [None, Some("text/event-stream")] {
            assert_eq!(mock_http(mime,body.as_bytes()).unwrap(),"OK");
        }
        let mut parser = Sse { strict:true, ..Default::default() };
        for part in body.as_bytes().chunks(1) { parser.feed(part,&None).unwrap(); }
        assert_eq!(parser.finish().unwrap(),"OK");
        let foreign = tauri::http::Response::builder().body(body.as_bytes().to_vec()).unwrap();
        assert_eq!(tauri::async_runtime::block_on(read_stream(foreign.into())).unwrap_err().code,"unexpected_content_type");
        assert!(mock_http(Some("application/json"),body.as_bytes()).is_err());
        for bad in [body.replace("\"completed\"","\"failed\""),body.replace("OK"," "),body.replace("response.completed","response.incomplete"),format!(": hi\n<html>\n{body}")] {
            assert_eq!(mock_http(None,bad.as_bytes()).unwrap_err().shape,Some("sse"));
        }
    }
    #[test]
    fn missing_mime_diagnostics_are_redacted() {
        for (body,shape) in [("","empty"),("  <html>private","html"),("{}", "json"),("private","other"),("data: private\n\n","sse")] {
            let e = mock_http(None,body.as_bytes()).unwrap_err();
            assert_eq!((e.mime,e.shape),(Some("missing"),Some(shape)));
            assert!(!serde_json::to_string(&e).unwrap().contains("private"));
        }
        for (raw,expected) in [("unsupported_parameter","unsupported_parameter"),("private","api_error")] {
            let e = mock_http(None,json!({"error":{"code":raw,"message":"private"}}).to_string().as_bytes()).unwrap_err();
            assert_eq!(e.code,expected);
            assert!(!serde_json::to_string(&e).unwrap().contains("private"));
        }
    }
}
