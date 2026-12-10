//! Gemini 3.8 Flash TTS request made from Rust via the official Interactions API
//! (https://ai.google.dev/gemini-api/docs/speech-generation).
//! Reads the existing `gemini_api_key` from the macOS Keychain so the key never enters the web view.

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Serialize;
use serde_json::{json, Value};
use std::time::Duration;

use crate::secrets;

#[derive(Serialize)]
pub struct TtsError {
    code: &'static str,
    message: String,
    status: Option<u16>,
}

fn fail(code: &'static str, message: impl Into<String>, status: Option<u16>) -> TtsError {
    TtsError { code, message: message.into(), status }
}

fn valid_model(m: &str) -> bool {
    !m.is_empty() && m.len() <= 64 && m.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_')
}

fn valid_voice(v: &str) -> bool {
    !v.is_empty() && v.len() <= 128 && v.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn short(s: &str) -> String {
    s.chars().take(300).collect()
}

fn api_message(v: &Value) -> String {
    v.pointer("/error/message").and_then(Value::as_str).map(short).unwrap_or_default()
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
    // Secondary check for `outputs[]` audio block if returned in that shape.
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

#[tauri::command]
pub async fn gemini_tts(
    model: String,
    text: String,
    voice: String,
    style: Option<String>,
    sample_rate: Option<u32>,
) -> Result<Vec<u8>, TtsError> {
    if !valid_model(&model) {
        return Err(fail("bad_request", "Invalid TTS model name", None));
    }
    if !valid_voice(&voice) {
        return Err(fail("bad_request", "Invalid TTS voice name", None));
    }
    if text.trim().is_empty() {
        return Err(fail("bad_request", "TTS text must not be empty", None));
    }
    let rate = sample_rate.unwrap_or(24000);
    if rate != 8000 && rate != 16000 && rate != 24000 {
        return Err(fail("bad_request", "Unsupported sample rate (use 8000, 16000, or 24000)", None));
    }

    let key = secrets::read("gemini_api_key")
        .map_err(|e| fail("unknown", format!("Keychain error: {e}"), None))?
        .ok_or_else(|| fail("no_key", "No Gemini API key saved", None))?;

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|e| fail("unknown", e.to_string(), None))?;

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
            )
        })?;

    let status = resp.status().as_u16();
    let value: Value = resp.json().await.unwrap_or(Value::Null);

    if (200..300).contains(&status) {
        if let Some(reason) = value.pointer("/status").and_then(Value::as_str) {
            if reason.eq_ignore_ascii_case("failed") {
                let msg = api_message(&value);
                return Err(fail("server", if msg.is_empty() { "TTS interaction failed".to_string() } else { msg }, Some(status)));
            }
        }
        let b64 = extract_audio_base64(&value)
            .ok_or_else(|| fail("empty", "Gemini TTS returned no audio data", Some(status)))?;
        let bytes = STANDARD
            .decode(b64.trim())
            .map_err(|e| fail("unknown", format!("Failed to decode TTS base64 audio: {e}"), Some(status)))?;
        if bytes.is_empty() {
            return Err(fail("empty", "Decoded TTS audio is empty", Some(status)));
        }
        return Ok(bytes);
    }

    let msg = api_message(&value);
    let err = match status {
        400 | 404 => fail("bad_request", if msg.is_empty() { "TTS request rejected".to_string() } else { msg }, Some(status)),
        401 | 403 => fail("auth", if msg.is_empty() { "The API key was rejected".to_string() } else { msg }, Some(status)),
        429 => fail("quota", if msg.is_empty() { "Free-tier quota or rate limit reached".to_string() } else { msg }, Some(status)),
        500..=599 => fail("server", if msg.is_empty() { "Gemini TTS server error".to_string() } else { msg }, Some(status)),
        _ => fail("unknown", if msg.is_empty() { format!("HTTP {status}") } else { msg }, Some(status)),
    };
    Err(err)
}
