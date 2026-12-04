# Status — v0.2.0 (stage 3: story analysis)

## Implemented
**Stage 1 (unchanged):** projects (create/open/autosave/recovery), RU/EN story language and interface, 16:9 / 9:16 setting,
script paste / `.txt` (UTF-8, UTF-16, Windows-1251) / `.docx`, character images stored unchanged, crash-safe `project.json`.

**Stage 3 (new):**
- Analysis tab: characters, lines (speaker, text, emotion, intonation, action, location, transition), locations with background descriptions, derived scenes, estimated speech time.
- Format A analysed locally; format auto-detection (or manual A/B).
- Literary text: local rules (conservative, flags unclear speakers) and Gemini (chunked, JSON-validated, 3 attempts, anti-hallucination check, low-confidence flag).
- Manual editing: speaker, text, emotion, location, voiced yes/no, order, add/delete lines, characters (name, image mapping), locations (name, description). Autosave.
- Uploaded character images are matched to story characters by exact name; editable.
- Scenes: consecutive lines in one location = one scene; returning to a location marks its background as reused.
- Stale-analysis banner when the story text changes after analysis; re-running asks before replacing manual edits.
- Gemini key in macOS Keychain (Rust side; the web view cannot read it back), model name setting, connection test, stop button.

## Tests actually run (Linux container, not on a Mac)
- `tsc --noEmit` OK; `vite build` OK; `cargo check` of the Tauri crate OK (Linux; keyring uses its in-memory mock there).
- `vitest`: 74 tests passing, including: format A (EN/RU, ё, case, emotion tags, markers, scene reuse, false-positive guards),
  literary rules (quotes, Russian dashes, guillemets, split attribution, pronouns flagged), Gemini logic with a **mock transport**
  (valid output, fenced JSON, retry on broken JSON, give-up after 3, hallucinated text, unknown speaker, low confidence, chunking and context carry-over, API errors),
  analysis storage (summary, backup fallback, no change to script/characters), UI flows in jsdom (analyse, edit, autosave, reopen, filter, mark checked, Gemini success/failure keeping old data, stale banner, RU UI, key save/remove, connection test).

## NOT verified
- **No real Gemini request was ever made**: no API key and no access to Google from my environment. The request format follows Google's current REST docs
  (`generationConfig.responseFormat`, with a fallback to the older `responseMimeType`/`responseJsonSchema` on HTTP 400), but it is untested against the live API.
  The default model name `gemini-3.8-flash` is what Google's docs list now; free-tier quotas and data terms were **not** checked.
- Keychain on a real Mac (the `apple-native` keyring backend and `reqwest`/rustls only compile on macOS in CI) and the macOS build of this version.
- Quality of Gemini's analysis on real stories (the mock only tests the app's handling of answers).
- Real-world look of the UI.

## Known limitations
- Local literary rules need exact names; inflected Russian names are flagged, not matched.
- Narration is not voiced by default; the narrator is a separate character.
- Without a key, literary text will have many "needs review" lines by design.
- Locations from local analysis come only from markers; otherwise there is one default location.

## Not implemented yet
Background removal, backgrounds (generation/upload), voices/TTS, subtitles, animation, timeline, FFmpeg preview/export, SQLite index, deleting a whole project from the UI.
