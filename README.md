# Roblox Story Studio

A macOS app that turns a written story into a Roblox-style video (YouTube, Shorts, TikTok, Reels).

> **Status: v0.2.0 — stage 3 (story analysis).** Projects, script/character import and story analysis work.
> Background removal, backgrounds, voices, subtitles and video export are **not implemented yet**.
> See [STATUS.md](STATUS.md) for the exact list of what is and is not verified.

## What works in v0.2.0
- Create, save, close and reopen projects (stored in `~/Documents/Roblox Story Studio/Projects`).
- Story language (Russian / English) and video format (16:9 / 9:16) per project; Russian and English interface.
- Story text: paste, import `.txt` (UTF-8, UTF-16, Windows-1251) or `.docx`; autosave.
- Character images (PNG / JPG / WEBP): stored byte-for-byte unchanged; rename, replace (old original kept), remove from project (file kept).
- Crash-safe saving with automatic backup/restore of `project.json`.
- **Story analysis** (tab *Analysis*): characters, lines, speakers, emotions, locations, scenes, estimated speech time.
  - Format A (`Name: line`) is analysed fully locally, no key needed. Location markers: `[Location: School | description]`.
  - Literary text: locally, only when a name stands next to the speech (everything else is flagged for review), or with **Gemini** (optional API key stored in the macOS Keychain).
  - Unclear speakers are never guessed: they are flagged "needs review". Everything can be edited by hand; edits autosave.
  - Several lines in one place form one scene; returning to a place reuses its location (and later its background).
  - Details: [docs/SCRIPT_FORMATS.md](docs/SCRIPT_FORMATS.md).

## Install
1. Download the DMG for your Mac from the Releases page or the GitHub Actions artifact:
   `RobloxStoryStudio-<version>-arm64.dmg` (Apple Silicon: M1/M2/M3/M4) or `-x86_64.dmg` (Intel).
2. Open the DMG and drag **Roblox Story Studio** to **Applications**.
3. First launch: the app is **not signed with an Apple Developer ID and not notarized**, so macOS Gatekeeper
   will block it. Right-click the app → **Open** → **Open**. If that is not offered:
   System Settings → Privacy & Security → scroll down → **Open Anyway**.

Requires macOS 12 or newer.

## Build from source
Needs Node 22+, Rust (stable) and Xcode command line tools.
```
npm ci
npm test            # unit + UI tests
npm run tauri build # produces .app and .dmg under src-tauri/target/release/bundle
```
Normal users do not need this: GitHub Actions builds the DMGs (`.github/workflows/build-macos.yml`).

## Releasing
Push a tag like `v0.1.0` (or run the workflow manually). The workflow tests, builds arm64 and Intel DMGs on
`macos-15` / `macos-15-intel`, uploads them as artifacts and, for tags, attaches them to the GitHub Release.

## Signing
Builds are ad-hoc signed only (required for Apple Silicon to run the app). Developer ID signing and notarization
need a paid Apple Developer account and are not configured.

## Docs
[Architecture](docs/ARCHITECTURE.md) · [Third-party licenses](THIRD_PARTY_LICENSES.md) · [Status](STATUS.md)

License: MIT (see LICENSE). Never commit API keys; see `.env.example`.
