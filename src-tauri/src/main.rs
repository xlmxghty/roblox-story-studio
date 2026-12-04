// Prevents an extra console window on Windows release builds (harmless on macOS).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    roblox_story_studio_lib::run()
}
