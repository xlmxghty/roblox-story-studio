# Status — v0.1.0 (stage 1: foundation)

## Implemented
- Project list, new project, project workspace (Script / Characters tabs), Settings (interface language, projects folder, reveal in Finder).
- Per-project language (RU/EN) and format (16:9 / 9:16), editable after creation.
- Script: paste, `.txt` (UTF-8/BOM/UTF-16/Windows-1251), `.docx`; autosave; re-import with confirmation (earlier imported original kept).
- Characters: add (PNG/JPG/WEBP checked by file content), rename, replace image (old original kept), remove from project (file kept).
- Storage: fixed folder layout, atomic writes, `project.json.bak`, automatic recovery, refusal of newer-schema projects.
- GitHub Actions workflow for arm64 and Intel DMG.

## Tests actually run (Linux container, not on a Mac)
- `tsc --noEmit` — OK.
- `vitest` — 39 tests, all passing: script import (encodings, RU/EN docx, empty/broken files), image validation,
  repository (create/reopen/edit/concurrency/crash recovery), i18n key parity, UI flow in jsdom (create project,
  import docx, add/replace/remove characters, autosave, reopen).
- `vite build` — OK.
- `cargo check` of the Tauri crate on Linux — OK (this also validated the capability permission names).

## NOT verified
- The macOS app itself: no `tauri build`, no DMG, no launch on a Mac was possible in my environment.
- Native file dialogs and the fs-scope permissions at runtime (they compile, but were never executed).
- Gatekeeper behaviour, Intel build, Universal binary (not attempted).
- Real-world look of the UI (only tested in jsdom).

## Not implemented yet
Story analysis (format A and B, Gemini), scenes/locations, background removal, backgrounds, voices/TTS, subtitles,
animation, timeline, FFmpeg preview/export, Keychain storage, SQLite index, deleting a whole project from the UI.
