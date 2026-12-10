//! Gemini request made from Rust so the API key never enters the web view and never appears in logs.

use serde::Serialize;
use serde_json::{json, Value};
use std::time::Duration;

use crate::secrets;

#[derive(Serialize)]
pub struct GeminiError {
    code: &'static str,
    message: String,
    status: Option<u16>,
}

fn fail(code: &'static str, message: impl Into<String>, status: Option<u16>) -> GeminiError {
    GeminiError { code, message: message.into(), status }
}

fn valid_model(m: &str) -> bool {
    !m.is_empty() && m.len() <= 64 && m.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_')
}

fn short(s: &str) -> String {
    s.chars().take(300).collect()
}

/// Two request shapes: the documented `responseFormat` one first, the older
/// `responseMimeType` + `responseJsonSchema` one as a fallback if the API rejects the first.
fn body(system: &str, prompt: &str, schema: &Value, temperature: f32, legacy: bool) -> Value {
    let generation = if legacy {
        json!({ "temperature": temperature, "responseMimeType": "application/json", "responseJsonSchema": schema })
    } else {
        json!({ "temperature": temperature, "responseFormat": { "text": { "mimeType": "APPLICATION_JSON", "schema": schema } } })
    };
    json!({
        "systemInstruction": { "parts": [{ "text": system }] },
        "contents": [{ "role": "user", "parts": [{ "text": prompt }] }],
        "generationConfig": generation
    })
}

fn api_message(v: &Value) -> String {
    v.pointer("/error/message").and_then(Value::as_str).map(short).unwrap_or_default()
}

#[tauri::command]
pub async fn gemini_generate(
    model: String,
    system: String,
    prompt: String,
    schema: Value,
    temperature: Option<f32>,
) -> Result<String, GeminiError> {
    if !valid_model(&model) {
        return Err(fail("bad_request", "Invalid model name", None));
    }
    let temp = temperature.unwrap_or(0.2).clamp(0.0, 2.0);
    let key = secrets::read("gemini_api_key")
        .map_err(|e| fail("unknown", format!("Keychain error: {e}"), None))?
        .ok_or_else(|| fail("no_key", "No Gemini API key saved", None))?;

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(180))
        .build()
        .map_err(|e| fail("unknown", e.to_string(), None))?;
    let url = format!("https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent");

    let mut first_error: Option<GeminiError> = None;
    for legacy in [false, true] {
        let resp = client
            .post(&url)
            .header("x-goog-api-key", &key)
            .json(&body(&system, &prompt, &schema, temp, legacy))
            .send()
            .await
            .map_err(|e| fail("network", if e.is_timeout() { "The request timed out" } else { "Could not reach the Gemini API" }, None))?;
        let status = resp.status().as_u16();
        let value: Value = resp.json().await.unwrap_or(Value::Null);

        if (200..300).contains(&status) {
            if let Some(reason) = value.pointer("/promptFeedback/blockReason").and_then(Value::as_str) {
                return Err(fail("blocked", format!("Request blocked: {reason}"), Some(status)));
            }
            let text: String = value
                .pointer("/candidates/0/content/parts")
                .and_then(Value::as_array)
                .map(|parts| parts.iter().filter_map(|p| p.get("text").and_then(Value::as_str)).collect::<Vec<_>>().join(""))
                .unwrap_or_default();
            if text.trim().is_empty() {
                let finish = value.pointer("/candidates/0/finishReason").and_then(Value::as_str).unwrap_or("unknown");
                return Err(fail("empty", format!("Empty answer (finish reason: {finish})"), Some(status)));
            }
            return Ok(text);
        }

        let msg = api_message(&value);
        let err = match status {
            400 | 404 => fail("bad_request", if msg.is_empty() { "Request rejected".to_string() } else { msg }, Some(status)),
            401 | 403 => fail("auth", if msg.is_empty() { "The API key was rejected".to_string() } else { msg }, Some(status)),
            429 => fail("quota", if msg.is_empty() { "Rate limit or quota reached".to_string() } else { msg }, Some(status)),
            500..=599 => fail("server", if msg.is_empty() { "Gemini server error".to_string() } else { msg }, Some(status)),
            _ => fail("unknown", if msg.is_empty() { format!("HTTP {status}") } else { msg }, Some(status)),
        };
        // Only a 400 can mean "unknown field": retry once with the older request shape.
        if status == 400 && !legacy {
            first_error = Some(err);
            continue;
        }
        return Err(first_error.unwrap_or(err));
    }
    Err(first_error.unwrap_or_else(|| fail("unknown", "Request failed", None)))
}
