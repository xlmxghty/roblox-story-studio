//! Gemini 3.8 Flash TTS request made from Rust via the official Interactions API
//! (https://ai.google.dev/gemini-api/docs/speech-generation).
//! Reads the requested Gemini API key from the macOS Keychain so secrets never enter the web view.

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Serialize;
use serde_json::{json, Value};
use std::time::Duration;

use crate::secrets;

const DEFAULT_TTS_MODEL: &str = "gemini-3.8-flash-tts";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TtsError {
    code: &'static str,
    message: String,
    status: Option<u16>,
    retry_after_sec: Option<u64>,
    error_scope: Option<&'static str>,
}

fn fail(
    code: &'static str,
    message: impl Into<String>,
    status: Option<u16>,
    retry_after_sec: Option<u64>,
    error_scope: Option<&'static str>,
) -> TtsError {
    TtsError {
        code,
        message: message.into(),
        status,
        retry_after_sec,
        error_scope,
    }
}

fn valid_model(m: &str) -> bool {
    !m.is_empty() && m.len() <= 64 && m.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_')
}

fn valid_voice(v: &str) -> bool {
    !v.is_empty() && v.len() <= 128 && v.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn sanitize_message(s: &str, secret: &str) -> String {
    let cleaned = if !secret.is_empty() && s.contains(secret) {
        s.replace(secret, "[REDACTED]")
    } else {
        s.to_string()
    };
    cleaned.chars().take(300).collect()
}

fn api_message(v: &Value, secret: &str) -> String {
    v.pointer("/error/message")
        .and_then(Value::as_str)
        .map(|s| sanitize_message(s, secret))
        .unwrap_or_default()
}

/// Parses an integer `Retry-After` header or Google `RetryInfo.retryDelay` (e.g. `"25s"` or `"1.5s"`).
fn parse_retry_after_sec(header_val: Option<&str>, body: &Value) -> Option<u64> {
    if let Some(h) = header_val.map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(sec) = h.parse::<u64>() {
            return Some(sec);
        }
    }
    if let Some(details) = body.pointer("/error/details").and_then(Value::as_array) {
        for item in details {
            if let Some(delay) = item.get("retryDelay").and_then(Value::as_str) {
                let num = delay.trim().trim_end_matches('s');
                if let Ok(f) = num.parse::<f64>() {
                    if f.is_finite() && f >= 0.0 {
                        return Some(f.ceil() as u64);
                    }
                }
            }
        }
    }
    None
}

/// Strips `http://...` and `https://...` URLs so boilerplate help links like
/// `https://ai.dev/usage?tab=rate-limit` or `.../docs/rate-limits` never trigger false rate-limit matches.
fn strip_urls(s: &str) -> String {
    s.split_whitespace()
        .filter(|tok| {
            let clean = tok.trim_matches(|c: char| c == '(' || c == ')' || c == '[' || c == ']' || c == '<' || c == '>');
            !clean.starts_with("http://") && !clean.starts_with("https://")
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// Collects lowercased reason/violation strings from Google API error responses for scope classification.
fn collect_error_signals(body: &Value, msg: &str) -> String {
    let mut parts = Vec::new();
    let msg_no_urls = strip_urls(msg);
    if !msg_no_urls.is_empty() {
        parts.push(msg_no_urls.to_lowercase());
    }
    if let Some(st) = body.pointer("/error/status").and_then(Value::as_str) {
        parts.push(st.to_lowercase());
    }
    if let Some(details) = body.pointer("/error/details").and_then(Value::as_array) {
        for item in details {
            if let Some(r) = item.get("reason").and_then(Value::as_str) {
                parts.push(r.to_lowercase());
            }
            if let Some(violations) = item.get("violations").and_then(Value::as_array) {
                for v in violations {
                    if let Some(qid) = v.get("quotaId").and_then(Value::as_str) {
                        parts.push(qid.to_lowercase());
                    }
                    if let Some(qm) = v.get("quotaMetric").and_then(Value::as_str) {
                        parts.push(qm.to_lowercase());
                    }
                    if let Some(desc) = v.get("description").and_then(Value::as_str) {
                        parts.push(strip_urls(desc).to_lowercase());
                    }
                }
            }
        }
    }
    parts.join(" | ")
}

/// Distinguishes local project/key issues from global account/organization/model/billing restrictions.
fn classify_http_error(status: u16, body: &Value, msg: &str, retry_after_sec: Option<u64>) -> TtsError {
    let sig = collect_error_signals(body, msg);
    match status {
        400 | 404 => fail(
            "bad_request",
            if msg.is_empty() { "TTS request rejected".to_string() } else { msg.to_string() },
            Some(status),
            None,
            Some("bad_request"),
        ),
        401 => fail(
            "auth",
            if msg.is_empty() { "The API key was rejected".to_string() } else { msg.to_string() },
            Some(status),
            None,
            Some("project_auth"),
        ),
        403 => {
            // Do NOT blindly treat every HTTP 403 as an invalid key.
            let is_global = sig.contains("billing_disabled")
                || sig.contains("billing")
                || sig.contains("account_suspended")
                || sig.contains("region_not_supported")
                || sig.contains("user_location_unsupported")
                || sig.contains("user location is not supported")
                || sig.contains("location_not_supported")
                || sig.contains("org_policy")
                || sig.contains("organization");
            let is_local_key = sig.contains("api_key_invalid")
                || sig.contains("api_key_expired")
                || sig.contains("api_key_revoked")
                || sig.contains("api_key_service_blocked")
                || sig.contains("api_key_http_referrer_blocked")
                || sig.contains("api_key_ip_address_blocked")
                || sig.contains("service_disabled")
                || sig.contains("access_not_configured")
                || sig.contains("consumer_suspended")
                || sig.contains("consumer_invalid")
                || sig.contains("project_deleted")
                || sig.contains("project_invalid")
                || sig.contains("api key not valid")
                || sig.contains("api key expired")
                || sig.contains("has not been used in project")
                || sig.contains("caller does not have permission");
            let scope = if is_global {
                "account_or_model"
            } else if is_local_key {
                "project_auth"
            } else {
                // Conservative default: pause the queue rather than silently rotating on an ambiguous 403.
                "account_or_model"
            };
            fail(
                "auth",
                if msg.is_empty() { "Access denied by Gemini API".to_string() } else { msg.to_string() },
                Some(status),
                retry_after_sec,
                Some(scope),
            )
        }
        429 => {
            // Note: Do NOT match bare "global" because Google's QuotaFailure descriptions routinely
            // contain "in location 'global'" (the standard Gemini endpoint region) for per-project quotas.
            let is_global = sig.contains("organization")
                || sig.contains("org_policy")
                || sig.contains("account_suspended")
                || sig.contains("account_quota")
                || sig.contains("account quota")
                || sig.contains("model_overloaded")
                || sig.contains("model overloaded")
                || sig.contains("service overloaded")
                || sig.contains("server overloaded")
                || sig.contains("capacity")
                || sig.contains("global_quota")
                || sig.contains("global quota");
            // Explicit daily or zero-limit allowance on this project must always trigger project rotation
            // with progressive cooldown, even if the message also mentions requests/rates.
            let is_daily_or_zero_quota = !is_global
                && (sig.contains("perday")
                    || sig.contains("per_day")
                    || sig.contains("per day")
                    || sig.contains("daily")
                    || sig.contains("limit: 0")
                    || sig.contains("limit=0"));
            // Check per-minute / per-second rate limits (RPM/TPM/RPS) before general project quota,
            // because Google's RPM quota IDs such as `GenerateRequestsPerMinutePerProjectPerModel`
            // also contain `PerProject`.
            let is_rate_limit = !is_global
                && !is_daily_or_zero_quota
                && (sig.contains("rate_limit")
                    || sig.contains("rate limit")
                    || sig.contains("per minute")
                    || sig.contains("perminute")
                    || sig.contains("per_minute")
                    || sig.contains("per second")
                    || sig.contains("persecond")
                    || sig.contains("per_second")
                    || sig.contains("rpm")
                    || sig.contains("tpm")
                    || sig.contains("rps")
                    || sig.contains("too many requests"));
            // In Gemini Developer API (AI Studio), API keys belong to Google Cloud Projects and
            // HTTP 429 RESOURCE_EXHAUSTED responses (including `/v1beta/interactions` responses without
            // detailed violation arrays) represent project-level quota exhaustion unless marked global above.
            let scope = if is_global {
                "account_or_model"
            } else if is_rate_limit {
                "rate_limit"
            } else {
                "project_quota"
            };
            fail(
                "quota",
                if msg.is_empty() { "Free-tier quota or rate limit reached".to_string() } else { msg.to_string() },
                Some(status),
                retry_after_sec,
                Some(scope),
            )
        }
        500..=599 => fail(
            "server",
            if msg.is_empty() { "Gemini TTS server error".to_string() } else { msg.to_string() },
            Some(status),
            retry_after_sec,
            Some("transient"),
        ),
        _ => fail(
            "unknown",
            if msg.is_empty() { format!("HTTP {status}") } else { msg.to_string() },
            Some(status),
            retry_after_sec,
            None,
        ),
    }
}

/// Official Interactions API single-speaker TTS payload returning complete WAV (`audio/wav`, 24 kHz).
fn build_body(model: &str, text: &str, voice: &str, style: Option<&str>, sample_rate: u32) -> Value {
    let mut text_part = json!({
        "type": "text",
        "text": text
    });
    if let Some(s) = style.map(str::trim).filter(|s| !s.is_empty()) {
        text_part["annotations"] = json!([{
            "type": "speech_metadata",
            "style": s
        }]);
    }
    json!({
        "model": model,
        "input": [{
            "type": "user_input",
            "content": [text_part]
        }],
        "response_format": {
            "type": "audio",
            "mime_type": "audio/wav",
            "sample_rate": sample_rate
        },
        "generation_config": {
            "speech_config": [
                { "voice": voice }
            ]
        }
    })
}

/// Extracts the last base64 audio payload from the Interactions API REST response:
/// `steps[]` where `type == "model_output"` -> `content[]` where `type == "audio"` -> `.data`.
fn extract_audio_base64(v: &Value) -> Option<&str> {
    if let Some(steps) = v.get("steps").and_then(Value::as_array) {
        let mut last_audio: Option<&str> = None;
        for step in steps {
            if step.get("type").and_then(Value::as_str) != Some("model_output") {
                continue;
            }
            if let Some(contents) = step.get("content").and_then(Value::as_array) {
                for item in contents {
                    if item.get("type").and_then(Value::as_str) == Some("audio") {
                        if let Some(data) = item.get("data").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                            last_audio = Some(data);
                        }
                    }
                }
            }
        }
        if last_audio.is_some() {
            return last_audio;
        }
    }
    if let Some(outputs) = v.get("outputs").and_then(Value::as_array) {
        let mut last_audio: Option<&str> = None;
        for item in outputs {
            if item.get("type").and_then(Value::as_str) == Some("audio") {
                if let Some(data) = item.get("data").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                    last_audio = Some(data);
                }
            }
        }
        if last_audio.is_some() {
            return last_audio;
        }
    }
    None
}

fn validate_model_get_response(value: &Value, expected_model: &str) -> Result<String, String> {
    let name = value
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Model metadata response is missing model name".to_string())?;
    let expected_suffix = format!("models/{expected_model}");
    if name != expected_suffix && !name.ends_with(&format!("/{expected_model}")) {
        return Err(format!("Unexpected model returned: {name}"));
    }
    // Check supportedGenerationMethods / supportedActions if provided; reject empty capabilities.
    if let Some(methods) = value
        .get("supportedGenerationMethods")
        .or_else(|| value.get("supportedActions"))
        .and_then(Value::as_array)
    {
        if methods.is_empty() {
            return Err("Target TTS model reports no supported generation methods".to_string());
        }
    }
    Ok(name.to_string())
}

#[tauri::command]
pub async fn gemini_tts_check_key(
    secret_name: Option<String>,
    model: Option<String>,
) -> Result<String, TtsError> {
    let target_model = model.unwrap_or_else(|| DEFAULT_TTS_MODEL.to_string());
    if !valid_model(&target_model) {
        return Err(fail("bad_request", "Invalid TTS model name", None, None, Some("bad_request")));
    }
    let key_name = secret_name.unwrap_or_else(|| "gemini_api_key".to_string());
    let key = secrets::read(&key_name)
        .map_err(|e| fail("auth", format!("Keychain error: {e}"), None, None, Some("project_auth")))?
        .ok_or_else(|| fail("no_key", "No Gemini API key saved for this project", None, None, Some("project_auth")))?;

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| fail("unknown", e.to_string(), None, None, None))?;

    let url = format!("https://generativelanguage.googleapis.com/v1beta/models/{target_model}");
    let resp = client
        .get(&url)
        .header("x-goog-api-key", &key)
        .send()
        .await
        .map_err(|e| {
            fail(
                "network",
                if e.is_timeout() { "Key check timed out" } else { "Could not reach the Gemini API" },
                None,
                None,
                Some("transient"),
            )
        })?;

    let status = resp.status().as_u16();
    let retry_header = resp
        .headers()
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let value: Value = resp.json().await.unwrap_or(Value::Null);

    if (200..300).contains(&status) {
        return validate_model_get_response(&value, &target_model)
            .map_err(|reason| fail("bad_request", reason, Some(status), None, Some("bad_request")));
    }

    let retry_after_sec = parse_retry_after_sec(retry_header.as_deref(), &value);
    let msg = api_message(&value, &key);
    Err(classify_http_error(status, &value, &msg, retry_after_sec))
}

#[tauri::command]
pub async fn gemini_tts(
    model: String,
    text: String,
    voice: String,
    style: Option<String>,
    sample_rate: Option<u32>,
    secret_name: Option<String>,
) -> Result<Vec<u8>, TtsError> {
    if !valid_model(&model) {
        return Err(fail("bad_request", "Invalid TTS model name", None, None, Some("bad_request")));
    }
    if !valid_voice(&voice) {
        return Err(fail("bad_request", "Invalid TTS voice name", None, None, Some("bad_request")));
    }
    if text.trim().is_empty() {
        return Err(fail("bad_request", "TTS text must not be empty", None, None, Some("bad_request")));
    }
    let rate = sample_rate.unwrap_or(24000);
    if rate != 8000 && rate != 16000 && rate != 24000 {
        return Err(fail(
            "bad_request",
            "Unsupported sample rate (use 8000, 16000, or 24000)",
            None,
            None,
            Some("bad_request"),
        ));
    }

    let key_name = secret_name.unwrap_or_else(|| "gemini_api_key".to_string());
    let key = secrets::read(&key_name)
        .map_err(|e| fail("auth", format!("Keychain error: {e}"), None, None, Some("project_auth")))?
        .ok_or_else(|| fail("no_key", "No Gemini API key saved", None, None, Some("project_auth")))?;

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| fail("unknown", e.to_string(), None, None, None))?;

    let url = "https://generativelanguage.googleapis.com/v1beta/interactions";
    let resp = client
        .post(url)
        .header("x-goog-api-key", &key)
        .json(&build_body(&model, &text, &voice, style.as_deref(), rate))
        .send()
        .await
        .map_err(|e| {
            fail(
                "network",
                if e.is_timeout() { "The TTS request timed out" } else { "Could not reach the Gemini TTS API" },
                None,
                None,
                Some("transient"),
            )
        })?;

    let status = resp.status().as_u16();
    let retry_header = resp
        .headers()
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let value: Value = resp.json().await.unwrap_or(Value::Null);

    if (200..300).contains(&status) {
        if let Some(reason) = value.pointer("/status").and_then(Value::as_str) {
            if reason.eq_ignore_ascii_case("failed") {
                let msg = api_message(&value, &key);
                return Err(fail(
                    "server",
                    if msg.is_empty() { "TTS interaction failed".to_string() } else { msg },
                    Some(status),
                    None,
                    Some("transient"),
                ));
            }
        }
        let b64 = extract_audio_base64(&value)
            .ok_or_else(|| fail("empty", "Gemini TTS returned no audio data", Some(status), None, Some("line_error")))?;
        let bytes = STANDARD
            .decode(b64.trim())
            .map_err(|e| fail("unknown", format!("Failed to decode TTS base64 audio: {e}"), Some(status), None, Some("line_error")))?;
        if bytes.is_empty() {
            return Err(fail("empty", "Decoded TTS audio is empty", Some(status), None, Some("line_error")));
        }
        return Ok(bytes);
    }

    let retry_after_sec = parse_retry_after_sec(retry_header.as_deref(), &value);
    let msg = api_message(&value, &key);
    Err(classify_http_error(status, &value, &msg, retry_after_sec))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_api_key_from_error_messages() {
        let key = "AIzaSySecretKey1234567890";
        let out = sanitize_message("Request failed for key AIzaSySecretKey1234567890 in project", key);
        assert!(!out.contains(key));
        assert!(out.contains("[REDACTED]"));
    }

    #[test]
    fn parses_retry_after_from_header_and_google_retry_info() {
        assert_eq!(parse_retry_after_sec(Some("45"), &Value::Null), Some(45));
        let body = json!({
            "error": {
                "details": [{ "retryDelay": "23.2s" }]
            }
        });
        assert_eq!(parse_retry_after_sec(None, &body), Some(24));
    }

    #[test]
    fn classifies_403_local_vs_global_and_429_project_vs_account() {
        let local_403 = json!({ "error": { "details": [{ "reason": "API_KEY_INVALID" }] } });
        assert_eq!(
            classify_http_error(403, &local_403, "API key not valid", None).error_scope,
            Some("project_auth")
        );

        let billing_403 = json!({ "error": { "details": [{ "reason": "BILLING_DISABLED" }] } });
        assert_eq!(
            classify_http_error(403, &billing_403, "Billing disabled", None).error_scope,
            Some("account_or_model")
        );

        let ambiguous_403 = json!({ "error": { "message": "Forbidden" } });
        assert_eq!(
            classify_http_error(403, &ambiguous_403, "Forbidden", None).error_scope,
            Some("account_or_model")
        );

        let rpm_per_project_429 = json!({
            "error": {
                "details": [{
                    "violations": [{ "quotaId": "GenerateRequestsPerMinutePerProjectPerModel" }]
                }]
            }
        });
        assert_eq!(
            classify_http_error(429, &rpm_per_project_429, "Quota exceeded", Some(25)).error_scope,
            Some("rate_limit")
        );

        let tpm_per_project_429 = json!({
            "error": {
                "details": [{
                    "violations": [{ "quotaId": "GenerateContentInputTokensPerModelPerMinutePerProject" }]
                }]
            }
        });
        assert_eq!(
            classify_http_error(429, &tpm_per_project_429, "Tokens per minute exceeded", Some(30)).error_scope,
            Some("rate_limit")
        );

        let project_429 = json!({
            "error": {
                "details": [{
                    "violations": [{
                        "quotaId": "GenerateRequestsPerDayPerProjectPerModel-FreeTier",
                        "description": "Quota exceeded for consumer 'project_number:123' in location 'global'."
                    }]
                }]
            }
        });
        assert_eq!(
            classify_http_error(
                429,
                &project_429,
                "You exceeded your current quota, please check your plan and billing details. Head to: https://ai.dev/usage?tab=rate-limit",
                Some(3600)
            )
            .error_scope,
            Some("project_quota")
        );

        let interactions_429 = json!({
            "error": {
                "code": 429,
                "message": "Resource has been exhausted (e.g. check quota).",
                "status": "RESOURCE_EXHAUSTED"
            }
        });
        assert_eq!(
            classify_http_error(429, &interactions_429, "Resource has been exhausted (e.g. check quota).", None).error_scope,
            Some("project_quota")
        );

        let overloaded_429 = json!({ "error": { "message": "Model overloaded, please try again later" } });
        assert_eq!(
            classify_http_error(429, &overloaded_429, "Model overloaded, please try again later", Some(15)).error_scope,
            Some("account_or_model")
        );
    }

    #[test]
    fn validates_models_get_payload_beyond_http_200() {
        let ok = json!({ "name": "models/gemini-3.8-flash-tts", "supportedGenerationMethods": ["generateContent"] });
        assert!(validate_model_get_response(&ok, "gemini-3.8-flash-tts").is_ok());

        let empty_methods = json!({ "name": "models/gemini-3.8-flash-tts", "supportedGenerationMethods": [] });
        assert!(validate_model_get_response(&empty_methods, "gemini-3.8-flash-tts").is_err());

        let wrong_model = json!({ "name": "models/other-model" });
        assert!(validate_model_get_response(&wrong_model, "gemini-3.8-flash-tts").is_err());
    }
}
