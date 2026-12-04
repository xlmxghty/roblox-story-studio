// Stage 1: the Rust side only hosts the window and the file/dialog/opener plugins.
// All project logic lives in the TypeScript core (src/core) so it can be unit-tested.
// Later stages add commands here: keychain, ONNX background removal, Piper, FFmpeg.

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_opener::init())
        .run(tauri::generate_context!())
        .expect("error while running Roblox Story Studio");
}
