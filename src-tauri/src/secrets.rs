//! API keys live in the macOS Keychain. The web view may store/delete/check/mask a key but never read it:
//! there is deliberately no `secret_get` command.

use keyring::Entry;

const SERVICE: &str = "app.robloxstorystudio.desktop";
const LEGACY_GEMINI_KEY: &str = "gemini_api_key";
const GEMINI_KEY_PREFIX: &str = "gemini_api_key_";

pub fn is_allowed_secret_name(name: &str) -> bool {
    if name == LEGACY_GEMINI_KEY {
        return true;
    }
    if let Some(suffix) = name.strip_prefix(GEMINI_KEY_PREFIX) {
        return !suffix.is_empty()
            && suffix.len() <= 48
            && suffix
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    }
    false
}

/// Returns a non-reversible masked representation of an API key (e.g. `AIza…x9fQ`).
pub fn mask_secret(raw: &str) -> String {
    let trimmed = raw.trim();
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 8 {
        return "****".to_string();
    }
    let head: String = chars[..4].iter().collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{head}…{tail}")
}

fn entry(name: &str) -> Result<Entry, String> {
    if !is_allowed_secret_name(name) {
        return Err("unknown secret name".into());
    }
    Entry::new(SERVICE, name).map_err(|e| e.to_string())
}

/// Used by Rust-side network code only.
pub fn read(name: &str) -> Result<Option<String>, String> {
    match entry(name)?.get_password() {
        Ok(v) if !v.trim().is_empty() => Ok(Some(v)),
        Ok(_) => Ok(None),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub fn secret_set(name: String, value: String) -> Result<(), String> {
    let v = value.trim();
    if v.is_empty() {
        return Err("empty value".into());
    }
    entry(&name)?.set_password(v).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn secret_has(name: String) -> Result<bool, String> {
    Ok(read(&name)?.is_some())
}

#[tauri::command]
pub fn secret_mask(name: String) -> Result<Option<String>, String> {
    Ok(read(&name)?.map(|v| mask_secret(&v)))
}

#[tauri::command]
pub fn secret_delete(name: String) -> Result<(), String> {
    match entry(&name)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_legacy_and_scoped_project_secret_names_only() {
        assert!(is_allowed_secret_name("gemini_api_key"));
        assert!(is_allowed_secret_name("gemini_api_key_proj_1"));
        assert!(is_allowed_secret_name("gemini_api_key_p-abc123"));
        assert!(!is_allowed_secret_name("gemini_api_key_"));
        assert!(!is_allowed_secret_name("gemini_api_key_../etc"));
        assert!(!is_allowed_secret_name("other_secret"));
        assert!(!is_allowed_secret_name(""));
    }

    #[test]
    fn masks_api_keys_without_exposing_middle() {
        assert_eq!(mask_secret("AIzaSyD1234567890abcdefXYZ9"), "AIza…XYZ9");
        assert_eq!(mask_secret("short"), "****");
        assert_eq!(mask_secret("12345678"), "****");
    }
}
