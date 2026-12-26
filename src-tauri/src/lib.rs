// The Rust side hosts the window and plugins and holds everything that must not run in the web view:
// Keychain access and the Gemini HTTP call. Project logic lives in the TypeScript core (src/core).
// Later stages add: ONNX background removal, Piper, FFmpeg.

mod gemini;
mod piper;
mod poses;
mod secrets;
mod siwc;
mod tts;
mod video;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(siwc::SiwcState::default())
        .manage(piper::PiperRuntimeState::default())
        .manage(video::VideoExportRuntimeState::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            siwc::siwc_status,
            siwc::siwc_sign_in,
            siwc::siwc_select_account,
            siwc::siwc_disconnect,
            siwc::siwc_models,
            siwc::siwc_generate,
            secrets::secret_set,
            secrets::secret_has,
            secrets::secret_mask,
            secrets::secret_delete,
            gemini::gemini_generate,
            tts::gemini_tts,
            tts::gemini_tts_check_key,
            piper::piper_status,
            piper::piper_install_engine,
            piper::piper_uninstall_engine,
            piper::piper_list_models,
            piper::piper_download_model,
            piper::piper_download_status,
            piper::piper_cancel_download,
            piper::piper_delete_model,
            piper::piper_synthesize,
            video::video_check_ffmpeg,
            video::video_path_exists,
            video::video_export_mp4,
            video::video_cancel_export,
            video::video_cleanup_export_job,
            poses::read_pose_folder
        ])
        .run(tauri::generate_context!())
        .expect("error while running Roblox Story Studio");
}
