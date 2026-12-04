//! API keys live in the macOS Keychain. The web view may store/delete/check a key but never read it:
//! there is deliberately no `secret_get` command.

use keyring::Entry;

const SERVICE: &str = "app.robloxstorystudio.desktop";
const ALLOWED: &[&str] = &["gemini_api_key"];

fn entry(name: &str) -> Result<Entry, String> {
    if !ALLOWED.contains(&name) {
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
pub fn secret_delete(name: String) -> Result<(), String> {
    match entry(&name)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}
