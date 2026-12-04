# Architecture

## Principle
All project logic is **TypeScript in `src/core`**, behind a small `FileSystem` interface. The Tauri/Rust side
is a thin host (window + fs/dialog/opener plugins). This keeps the logic unit-testable without a Mac, and later
heavy tools (ONNX, Piper, FFmpeg) are added as Rust commands / sidecars without touching the project model.

## Layers
- `src/core` — project model (`types.ts`), crash-safe repository (`repository.ts`), image sniffing (`images.ts`),
  TXT/DOCX import (`textImport.ts`), hashing.
- `src/platform` — `Platform` interface (file system, native file pickers, reveal in Finder); `tauri.ts` is the real one,
  tests inject a temp-directory version.
- `src/app` — React UI (Projects, New project, Project workspace, Settings). `src/i18n` — RU/EN dictionaries
  (compile-time key parity + a test).
- `src-tauri` — Rust host, capabilities (fs scope limited to `Documents/Roblox Story Studio`).

## Project on disk (`~/Documents/Roblox Story Studio/Projects/<Name>_<id8>/`)
```
project.json (+ .bak, atomic temp-rename writes)
script/story.txt, script/original.(txt|docx)
characters/originals/<charId>-<sha8>.png|jpg|webp   <- never modified
characters/cutouts/        (stage 4: transparent PNGs, separate files)
backgrounds/ audio/ subtitles/ scenes/ renders/ cache/   (reserved)
```
`project.json` has `schemaVersion`; newer versions are refused rather than overwritten. A damaged file is restored
from `project.json.bak`; the damaged copy is kept as `project.json.corrupt-<time>`.

## Story analysis (stage 3)
`src/core/analysis`: `rulesA` / `rulesB` (local), `gemini` (prompt, schema, chunking, validation, flags), `builder` (shared model builder),
`scenes` (derived scenes). The analysis is one JSON file (`script/analysis.json`) with `basedOnScriptSha256`, so a changed script is detectable.
Scenes are never stored: they are computed from lines + locations, so editing a line or location cannot leave them out of sync.
The Gemini HTTP call and the Keychain live in Rust (`src-tauri/src/gemini.rs`, `secrets.rs`); there is intentionally no command that returns the key.

## Targeted regeneration (planned design, stage 3+)
Every generated artifact (audio of one line, one background, one cutout) will record the SHA-256 of its inputs
(text + voice + speed; location description + style; source image). Editing one input invalidates only artifacts whose
recorded hash no longer matches. Stage 1 already stores the hashes of script text and character originals for this.

## Storage decision
Metadata is JSON files, not SQLite, in stage 1: simpler to recover, diff and test. SQLite can be added later as a
rebuildable index/cache without changing the on-disk project format.

## Build
GitHub Actions (`.github/workflows/build-macos.yml`): tests on Linux, then separate arm64 (`macos-15`) and Intel
(`macos-15-intel`) DMG builds. A Universal build is not attempted until sidecar binaries exist.
