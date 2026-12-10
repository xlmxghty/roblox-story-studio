// The Rust side hosts the window and plugins and holds everything that must not run in the web view:
// Keychain access and the Gemini HTTP call. Project logic lives in the TypeScript core (src/core).
// Later stages add: ONNX background removal, Piper, FFmpeg.

mod gemini;
mod secrets;
mod tts;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            secrets::secret_set,
            secrets::secret_has,
            secrets::secret_delete,
            gemini::gemini_generate,
            tts::gemini_tts
        ])
        .run(tauri::generate_context!())
        .expect("error while running Roblox Story Studio");
}
