# Third-party licenses

Status: **stage 3**. Only the components below are in the app today. Components planned for later
stages are listed separately and are **not yet verified or included**.

## Included now

| Component | Version | License |
|---|---|---|
| Tauri (`tauri`, `tauri-build`, plugins `dialog`, `fs`, `opener`) and `@tauri-apps/*` | 2.x | MIT OR Apache-2.0 |
| React, React DOM | 19.x | MIT |
| mammoth (reads `.docx`) | 1.13 | BSD-2-Clause |
| Rust crates pulled in by Tauri (≈450 incl. other platforms) | see `src-tauri/Cargo.lock` | mostly MIT / Apache-2.0; a few MPL-2.0 (file-level copyleft, used unmodified), Unicode-3.0, BSD-3-Clause, Zlib |

Added in v0.2.0 (Rust, macOS build):

| Component | License |
|---|---|
| `keyring` (macOS Keychain access) and `security-framework` | MIT OR Apache-2.0 |
| `reqwest` (HTTP client used for the optional Gemini call) | MIT OR Apache-2.0 |
| `rustls` | Apache-2.0 OR ISC OR MIT |
| `rustls-webpki`, `untrusted` | ISC |
| `ring` | Apache-2.0 AND ISC |
| `webpki-roots` (Mozilla CA list) | CDLA-Permissive-2.0 (permissive; keep its license text when redistributing) |
| `serde`, `serde_json` | MIT OR Apache-2.0 |

Dev-only tools (Vite, Vitest, TypeScript, Testing Library, jsdom) are not shipped in the app.

## Planned — to be checked before they are added

| Component | Stage | What must be checked |
|---|---|---|
| FFmpeg | 6 | Use an LGPL build only (no GPL/nonfree encoders). Record build flags and source offer. |
| Piper TTS engine | 5 | Not bundled in the macOS DMG. Installed separately on user request from a reproducible `OHF-Voice/piper1-gpl` `v1.9.0` (GPL-3.0-or-later) + `espeak-ng` (GPL-3.0) + `onnxruntime` (MIT) build. See [docs/PIPER_LICENSING.md](docs/PIPER_LICENSING.md). |
| Piper voice models (RU) | 5 | Not bundled in the DMG. Allow-list pinned to `rhasspy/piper-voices` commit `b955d4c0b44d917ff51af8cd5710545f874ccc54`: `ru_RU-denis-medium` (Russian dataset CC0 + `rdh` base CC0) and `ru_RU-dmitri-medium` (Russian dataset CC0 + `hifi_tts_92` base from NVIDIA Hi-Fi Multi-Speaker English TTS Dataset, Reader 92 / Cori Samuel, CC BY 4.0: https://creativecommons.org/licenses/by/4.0/). `.onnx`, `.onnx.json`, and `MODEL_CARD` are downloaded on user request. See [docs/PIPER_LICENSING.md](docs/PIPER_LICENSING.md). |
| ONNX Runtime and background-removal model (U²-Net / ISNet / other) | 4 | Runtime license and the model's own license/terms. |
| Fonts for subtitles | 5 | Use only fonts with a redistribution-friendly license (e.g. SIL OFL) or system fonts. |

Nothing in the second table is in the DMG yet.
