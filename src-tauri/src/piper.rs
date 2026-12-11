//! Local Piper TTS backend and model manager (Stage P2 — audited & hardened).
//!
//! Architecture & security guarantees:
//! - Piper binaries are NOT bundled inside the macOS DMG; installed on user request into
//!   `~/Library/Application Support/app.robloxstorystudio.desktop/piper/`.
//! - Strict allow-list of models (`ru_RU-dmitri-medium`, `ru_RU-denis-medium`, both CC0).
//! - Frontend can NEVER pass arbitrary URLs or filesystem paths (no path traversal).
//! - Model integrity is verified against the official `rhasspy/piper-voices` v1.0.0 `voices.json`
//!   registry (`size_bytes` + `md5_digest` for `.onnx`, `.onnx.json`, AND `MODEL_CARD`), and local
//!   SHA-256 digests are persisted in `meta.json` and re-checked before every synthesis.
//! - Synthesis executes the native ARM64 `piper` CLI directly via `std::process::Command`
//!   (no shell, no Python), passes text via stdin, redirects stderr to a temp file (no pipe deadlock),
//!   enforces a 30s timeout, validates RIFF/WAVE PCM, and cleans up all temp files.

use md5::Md5;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};

const PIPER_SUBDIR: &str = "piper";
const SYNTH_TIMEOUT_SECS: u64 = 30;

/// Reproducible macOS ARM64 native CLI archive produced by `.github/workflows/build-piper-macos.yml`
/// from official `OHF-Voice/piper1-gpl` sources.
const ENGINE_RELEASE_TAG: &str = "piper-macos-arm64-v1";
const ENGINE_ARCHIVE_URL: &str =
    "https://github.com/xlmxghty/roblox-story-studio/releases/download/piper-macos-arm64-v1/piper-macos-arm64.tar.gz";
const ENGINE_CHECKSUMS_URL: &str =
    "https://github.com/xlmxghty/roblox-story-studio/releases/download/piper-macos-arm64-v1/SHA256SUMS.txt";

/// Official Rhasspy Piper voices registry pinned to v1.0.0 (contains authoritative `size_bytes` and `md5_digest`).
const OFFICIAL_VOICES_JSON_URL: &str =
    "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/voices.json";

struct ModelSpec {
    id: &'static str,
    onnx_rel: &'static str,
    config_rel: &'static str,
    model_card_rel: &'static str,
    onnx_url: &'static str,
    config_url: &'static str,
    model_card_url: &'static str,
    expected_onnx_bytes: u64,
}

/// Strictly approved Stage P1/P2 catalog (CC0 Russian voices only, pinned to rhasspy/piper-voices v1.0.0).
const APPROVED_MODELS: &[ModelSpec] = &[
    ModelSpec {
        id: "ru_RU-dmitri-medium",
        onnx_rel: "ru/ru_RU/dmitri/medium/ru_RU-dmitri-medium.onnx",
        config_rel: "ru/ru_RU/dmitri/medium/ru_RU-dmitri-medium.onnx.json",
        model_card_rel: "ru/ru_RU/dmitri/medium/MODEL_CARD",
        onnx_url: "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/ru/ru_RU/dmitri/medium/ru_RU-dmitri-medium.onnx",
        config_url: "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/ru/ru_RU/dmitri/medium/ru_RU-dmitri-medium.onnx.json",
        model_card_url: "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/ru/ru_RU/dmitri/medium/MODEL_CARD",
        expected_onnx_bytes: 63_201_294,
    },
    ModelSpec {
        id: "ru_RU-denis-medium",
        onnx_rel: "ru/ru_RU/denis/medium/ru_RU-denis-medium.onnx",
        config_rel: "ru/ru_RU/denis/medium/ru_RU-denis-medium.onnx.json",
        model_card_rel: "ru/ru_RU/denis/medium/MODEL_CARD",
        onnx_url: "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/ru/ru_RU/denis/medium/ru_RU-denis-medium.onnx",
        config_url: "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/ru/ru_RU/denis/medium/ru_RU-denis-medium.onnx.json",
        model_card_url: "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/ru/ru_RU/denis/medium/MODEL_CARD",
        expected_onnx_bytes: 63_201_294,
    },
];

#[derive(Serialize)]
pub struct PiperCmdError {
    code: &'static str,
    message: String,
}

fn fail(code: &'static str, message: impl Into<String>) -> PiperCmdError {
    PiperCmdError { code, message: message.into() }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PiperInstallStatus {
    pub installed: bool,
    pub binary_path: Option<String>,
    pub version: Option<String>,
    pub reason: Option<String>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct EngineMeta {
    version: String,
    binary_sha256: String,
    source_tag: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ModelMeta {
    model_id: String,
    onnx_sha256: String,
    config_sha256: String,
    model_card_sha256: String,
    onnx_md5: String,
    config_md5: String,
    model_card_md5: String,
    onnx_bytes: u64,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PiperInstalledModel {
    pub model_id: String,
    pub onnx_path: String,
    pub config_path: String,
    pub model_card_path: Option<String>,
    pub bytes: u64,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PiperDownloadProgress {
    pub model_id: String,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub file: String,
}

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct PiperDownloadStatus {
    pub state: String, // "idle" | "downloading" | "verifying" | "cancelled" | "failed"
    pub model_id: Option<String>,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub file: Option<String>,
    pub error: Option<String>,
}

pub struct PiperRuntimeState {
    pub cancel_flag: Arc<AtomicBool>,
    pub download_status: Mutex<PiperDownloadStatus>,
}

impl Default for PiperRuntimeState {
    fn default() -> Self {
        Self {
            cancel_flag: Arc::new(AtomicBool::new(false)),
            download_status: Mutex::new(PiperDownloadStatus {
                state: "idle".to_string(),
                ..Default::default()
            }),
        }
    }
}

struct ExpectedFileDigest {
    size_bytes: u64,
    md5_digest: String,
}

fn unique_nanos() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

fn find_spec(model_id: &str) -> Result<&'static ModelSpec, PiperCmdError> {
    APPROVED_MODELS
        .iter()
        .find(|m| m.id == model_id)
        .ok_or_else(|| fail("invalid_model", format!("Model '{model_id}' is not in the approved CC0 catalog")))
}

fn verify_https_allowed(url: &str) -> Result<(), PiperCmdError> {
    let allowed = url.starts_with("https://huggingface.co/rhasspy/piper-voices/")
        || url.starts_with("https://github.com/xlmxghty/roblox-story-studio/releases/");
    if !allowed {
        return Err(fail("network", "Blocked download from non-approved URL"));
    }
    Ok(())
}

fn piper_root(app: &AppHandle) -> Result<PathBuf, PiperCmdError> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| fail("io", format!("Could not resolve Application Support directory: {e}")))?;
    Ok(base.join(PIPER_SUBDIR))
}

fn ensure_within(root: &Path, candidate: &Path) -> Result<(), PiperCmdError> {
    for comp in candidate.components() {
        if matches!(comp, Component::ParentDir) {
            return Err(fail("io", "Path traversal rejected"));
        }
    }
    if !candidate.starts_with(root) {
        return Err(fail("io", "Target path escapes Piper directory"));
    }
    Ok(())
}

fn sha256_file(path: &Path) -> Result<String, PiperCmdError> {
    let mut f = fs::File::open(path).map_err(|e| fail("io", format!("Failed to read file for SHA-256: {e}")))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        let n = f.read(&mut buf).map_err(|e| fail("io", format!("Read error: {e}")))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

fn is_hex_len(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Fetches authoritative `size_bytes` and `md5_digest` for `.onnx`, `.onnx.json`, and `MODEL_CARD`
/// from the official `rhasspy/piper-voices` v1.0.0 `voices.json` registry.
async fn fetch_official_model_digests(
    client: &reqwest::Client,
    spec: &ModelSpec,
) -> Result<(ExpectedFileDigest, ExpectedFileDigest, ExpectedFileDigest), PiperCmdError> {
    verify_https_allowed(OFFICIAL_VOICES_JSON_URL)?;
    let resp = client
        .get(OFFICIAL_VOICES_JSON_URL)
        .send()
        .await
        .map_err(|e| fail("network", format!("Failed to fetch official voices.json: {e}")))?;
    if !resp.status().is_success() {
        return Err(fail(
            "network",
            format!("Official voices.json request failed with HTTP {}", resp.status().as_u16()),
        ));
    }
    let root: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| fail("invalid_model", format!("Invalid official voices.json: {e}")))?;

    let files = root
        .get(spec.id)
        .and_then(|v| v.get("files"))
        .and_then(|v| v.as_object())
        .ok_or_else(|| fail("invalid_model", format!("Model '{}' missing from official voices.json", spec.id)))?;

    let parse_entry = |rel: &str| -> Result<ExpectedFileDigest, PiperCmdError> {
        let obj = files
            .get(rel)
            .and_then(|v| v.as_object())
            .ok_or_else(|| fail("invalid_model", format!("Entry '{rel}' missing from official voices.json")))?;
        let size_bytes = obj
            .get("size_bytes")
            .and_then(|v| v.as_u64())
            .ok_or_else(|| fail("invalid_model", format!("Missing size_bytes for '{rel}'")))?;
        let md5_digest = obj
            .get("md5_digest")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_lowercase())
            .filter(|s| is_hex_len(s, 32))
            .ok_or_else(|| fail("invalid_model", format!("Missing or invalid md5_digest for '{rel}'")))?;
        Ok(ExpectedFileDigest { size_bytes, md5_digest })
    };

    let onnx = parse_entry(spec.onnx_rel)?;
    if onnx.size_bytes != spec.expected_onnx_bytes {
        return Err(fail(
            "invalid_model",
            format!("Official voices.json ONNX size {} differs from expected {}", onnx.size_bytes, spec.expected_onnx_bytes),
        ));
    }
    let cfg = parse_entry(spec.config_rel)?;
    let card = parse_entry(spec.model_card_rel)?;
    Ok((onnx, cfg, card))
}

struct DownloadedFile {
    sha256: String,
    md5: String,
    bytes: u64,
}

async fn download_to_part(
    client: &reqwest::Client,
    url: &str,
    part_path: &Path,
    expected: Option<&ExpectedFileDigest>,
    cancel: &AtomicBool,
    mut on_chunk: impl FnMut(u64, Option<u64>),
) -> Result<DownloadedFile, PiperCmdError> {
    verify_https_allowed(url)?;
    if cancel.load(Ordering::Relaxed) {
        return Err(fail("unknown", "Download cancelled"));
    }
    if let Some(parent) = part_path.parent() {
        fs::create_dir_all(parent).map_err(|e| fail("io", e.to_string()))?;
    }

    let mut resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| fail("network", format!("Download failed: {e}")))?;

    if !resp.status().is_success() {
        return Err(fail("network", format!("Download rejected with HTTP {}", resp.status().as_u16())));
    }

    let total = resp.content_length().or(expected.map(|e| e.size_bytes));
    let mut file = fs::File::create(part_path).map_err(|e| fail("io", format!("Cannot create temp file: {e}")))?;
    let mut sha_hasher = Sha256::new();
    let mut md5_hasher = Md5::new();
    let mut written: u64 = 0;

    while let Some(chunk) = resp.chunk().await.map_err(|e| {
        let _ = fs::remove_file(part_path);
        fail("network", format!("Stream interrupted: {e}"))
    })? {
        if cancel.load(Ordering::Relaxed) {
            drop(file);
            let _ = fs::remove_file(part_path);
            return Err(fail("unknown", "Download cancelled"));
        }
        file.write_all(&chunk).map_err(|e| {
            let _ = fs::remove_file(part_path);
            fail("io", format!("Write failed: {e}"))
        })?;
        sha_hasher.update(&chunk);
        md5_hasher.update(&chunk);
        written += chunk.len() as u64;
        on_chunk(written, total);
    }

    file.flush().map_err(|e| fail("io", e.to_string()))?;
    drop(file);

    let sha256 = format!("{:x}", sha_hasher.finalize());
    let md5 = format!("{:x}", md5_hasher.finalize());

    if let Some(exp) = expected {
        if written != exp.size_bytes {
            let _ = fs::remove_file(part_path);
            return Err(fail(
                "invalid_model",
                format!("Size mismatch: expected {} bytes, downloaded {written} bytes", exp.size_bytes),
            ));
        }
        if md5 != exp.md5_digest {
            let _ = fs::remove_file(part_path);
            return Err(fail(
                "invalid_model",
                format!("Official MD5 checksum mismatch (expected {}, got {md5})", exp.md5_digest),
            ));
        }
    }

    Ok(DownloadedFile { sha256, md5, bytes: written })
}

fn validate_wav_pcm(bytes: &[u8]) -> Result<(), PiperCmdError> {
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err(fail("process_failed", "Piper output is not a valid RIFF/WAVE file"));
    }
    let mut off = 12usize;
    let mut fmt_ok = false;
    let mut data_ok = false;
    while off + 8 <= bytes.len() {
        let id = &bytes[off..off + 4];
        let size = u32::from_le_bytes([bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]]) as usize;
        let start = off + 8;
        if id == b"fmt " && size >= 16 && start + 16 <= bytes.len() {
            let audio_fmt = u16::from_le_bytes([bytes[start], bytes[start + 1]]);
            if audio_fmt != 1 {
                return Err(fail("process_failed", format!("Piper WAV is not PCM (format {audio_fmt})")));
            }
            fmt_ok = true;
        } else if id == b"data" && size > 0 && start + size <= bytes.len() {
            data_ok = true;
        }
        let step = size + (size % 2);
        if start.saturating_add(step) > bytes.len() {
            break;
        }
        off = start + step;
    }
    if !fmt_ok || !data_ok {
        return Err(fail("process_failed", "Piper WAV missing PCM fmt or non-empty data chunk"));
    }
    Ok(())
}

fn check_engine_inner(root: &Path) -> PiperInstallStatus {
    let bin_dir = root.join("bin");
    let bin = bin_dir.join("piper");
    if !bin.exists() {
        return PiperInstallStatus {
            installed: false,
            binary_path: None,
            version: None,
            reason: Some("Piper binary is not installed".to_string()),
        };
    }

    let espeak_dir = bin_dir.join("espeak-ng-data");
    if !espeak_dir.is_dir() {
        return PiperInstallStatus {
            installed: false,
            binary_path: Some(bin.to_string_lossy().to_string()),
            version: None,
            reason: Some("Missing espeak-ng-data runtime directory".to_string()),
        };
    }

    let meta_path = bin_dir.join("engine.json");
    let mut version: Option<String> = None;
    if let Ok(raw) = fs::read_to_string(&meta_path) {
        if let Ok(meta) = serde_json::from_str::<EngineMeta>(&raw) {
            version = Some(meta.version);
            match sha256_file(&bin) {
                Ok(actual) if actual == meta.binary_sha256 => {}
                _ => {
                    return PiperInstallStatus {
                        installed: false,
                        binary_path: Some(bin.to_string_lossy().to_string()),
                        version,
                        reason: Some("Piper binary SHA-256 integrity check failed".to_string()),
                    };
                }
            }
        }
    }

    // Verify the native binary actually launches (catches missing libpiper.dylib / libonnxruntime.dylib / Gatekeeper).
    match Command::new(&bin).arg("--version").output() {
        Ok(out) if out.status.success() => {
            if version.is_none() {
                let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !s.is_empty() {
                    version = Some(s);
                }
            }
        }
        Ok(out) => {
            let err_txt = String::from_utf8_lossy(&out.stderr).trim().chars().take(160).collect::<String>();
            return PiperInstallStatus {
                installed: false,
                binary_path: Some(bin.to_string_lossy().to_string()),
                version,
                reason: Some(format!("Piper binary failed to start (missing runtime libraries or blocked): {err_txt}")),
            };
        }
        Err(e) => {
            return PiperInstallStatus {
                installed: false,
                binary_path: Some(bin.to_string_lossy().to_string()),
                version,
                reason: Some(format!("Could not execute Piper binary: {e}")),
            };
        }
    }

    PiperInstallStatus {
        installed: true,
        binary_path: Some(bin.to_string_lossy().to_string()),
        version,
        reason: None,
    }
}

fn verify_installed_model(root: &Path, spec: &ModelSpec) -> Option<PiperInstalledModel> {
    let model_dir = root.join("models").join(spec.id);
    let onnx = model_dir.join(format!("{}.onnx", spec.id));
    let config = model_dir.join(format!("{}.onnx.json", spec.id));
    let card = model_dir.join("MODEL_CARD");
    let meta_path = model_dir.join("meta.json");

    if !onnx.exists() || !config.exists() || !card.exists() || !meta_path.exists() {
        return None;
    }
    let onnx_meta = fs::metadata(&onnx).ok()?;
    if onnx_meta.len() != spec.expected_onnx_bytes {
        return None;
    }
    let raw_meta = fs::read_to_string(&meta_path).ok()?;
    let meta = serde_json::from_str::<ModelMeta>(&raw_meta).ok()?;
    if sha256_file(&onnx).ok().as_deref() != Some(meta.onnx_sha256.as_str()) {
        return None;
    }
    if sha256_file(&config).ok().as_deref() != Some(meta.config_sha256.as_str()) {
        return None;
    }
    if sha256_file(&card).ok().as_deref() != Some(meta.model_card_sha256.as_str()) {
        return None;
    }

    Some(PiperInstalledModel {
        model_id: spec.id.to_string(),
        onnx_path: onnx.to_string_lossy().to_string(),
        config_path: config.to_string_lossy().to_string(),
        model_card_path: Some(card.to_string_lossy().to_string()),
        bytes: onnx_meta.len(),
    })
}

fn set_dl_status(state: &PiperRuntimeState, next: PiperDownloadStatus) {
    if let Ok(mut guard) = state.download_status.lock() {
        *guard = next;
    }
}

#[tauri::command]
pub fn piper_status(app: AppHandle) -> Result<PiperInstallStatus, PiperCmdError> {
    let root = piper_root(&app)?;
    Ok(check_engine_inner(&root))
}

#[tauri::command]
pub async fn piper_install_engine(
    app: AppHandle,
    rt: tauri::State<'_, PiperRuntimeState>,
) -> Result<PiperInstallStatus, PiperCmdError> {
    let root = piper_root(&app)?;
    let existing = check_engine_inner(&root);
    if existing.installed {
        return Ok(existing);
    }

    rt.cancel_flag.store(false, Ordering::Relaxed);
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(300))
        .build()
        .map_err(|e| fail("unknown", e.to_string()))?;

    verify_https_allowed(ENGINE_CHECKSUMS_URL)?;
    verify_https_allowed(ENGINE_ARCHIVE_URL)?;

    // 1. Download SHA256SUMS.txt from the reproducible GitHub Actions release.
    let sums_resp = client
        .get(ENGINE_CHECKSUMS_URL)
        .send()
        .await
        .map_err(|e| fail("network", format!("Could not fetch Piper checksums: {e}")))?;
    if !sums_resp.status().is_success() {
        return Err(fail(
            "not_installed",
            format!(
                "Official macOS ARM64 Piper release ({ENGINE_RELEASE_TAG}) is not published yet (HTTP {}). Build it first via GitHub Actions workflow build-piper-macos.yml.",
                sums_resp.status().as_u16()
            ),
        ));
    }
    let sums_text = sums_resp.text().await.map_err(|e| fail("network", e.to_string()))?;
    let expected_archive_sha = sums_text
        .lines()
        .find_map(|line| {
            let mut parts = line.split_whitespace();
            let hash = parts.next()?;
            let file = parts.next()?;
            if file.ends_with("piper-macos-arm64.tar.gz") && is_hex_len(hash, 64) {
                Some(hash.to_lowercase())
            } else {
                None
            }
        })
        .ok_or_else(|| fail("invalid_model", "SHA256SUMS.txt did not contain a valid digest for piper-macos-arm64.tar.gz"))?;

    // 2. Download archive to temporary `.part` file and verify SHA-256.
    let tmp_dir = root.join("tmp");
    let archive_part = tmp_dir.join("piper-macos-arm64.tar.gz.part");
    let dl = download_to_part(&client, ENGINE_ARCHIVE_URL, &archive_part, None, &rt.cancel_flag, |_, _| {}).await?;
    if dl.sha256 != expected_archive_sha {
        let _ = fs::remove_file(&archive_part);
        return Err(fail("invalid_model", "Piper archive SHA-256 checksum mismatch"));
    }

    // 3. Inspect archive entries before extracting to block any path traversal (`..` or absolute paths).
    let list_out = Command::new("/usr/bin/tar")
        .args(["-tzf"])
        .arg(&archive_part)
        .output()
        .map_err(|e| fail("io", format!("Failed to inspect archive: {e}")))?;
    if !list_out.status.success() {
        let _ = fs::remove_file(&archive_part);
        return Err(fail("invalid_model", "Piper archive is corrupted"));
    }
    for entry in String::from_utf8_lossy(&list_out.stdout).lines() {
        let p = Path::new(entry);
        if p.is_absolute() || p.components().any(|c| matches!(c, Component::ParentDir)) {
            let _ = fs::remove_file(&archive_part);
            return Err(fail("invalid_model", "Unsafe path detected inside Piper archive"));
        }
    }

    // 4. Extract to staging dir, verify binary + espeak-ng-data exist, record SHA-256, and swap atomically.
    let stage_dir = tmp_dir.join(format!("engine-stage-{}", unique_nanos()));
    let _ = fs::remove_dir_all(&stage_dir);
    fs::create_dir_all(&stage_dir).map_err(|e| fail("io", e.to_string()))?;

    let extract = Command::new("/usr/bin/tar")
        .args(["-xzf"])
        .arg(&archive_part)
        .arg("-C")
        .arg(&stage_dir)
        .status()
        .map_err(|e| fail("io", format!("Failed to extract archive: {e}")))?;
    let _ = fs::remove_file(&archive_part);
    if !extract.success() {
        let _ = fs::remove_dir_all(&stage_dir);
        return Err(fail("io", "Archive extraction failed"));
    }

    let staged_bin = stage_dir.join("piper");
    let staged_espeak = stage_dir.join("espeak-ng-data");
    if !staged_bin.exists() || !staged_espeak.is_dir() {
        let _ = fs::remove_dir_all(&stage_dir);
        return Err(fail("invalid_model", "Extracted archive is missing piper binary or espeak-ng-data"));
    }

    let bin_sha = sha256_file(&staged_bin)?;
    let version = fs::read_to_string(stage_dir.join("VERSION"))
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|_| ENGINE_RELEASE_TAG.to_string());
    let meta = EngineMeta {
        version,
        binary_sha256: bin_sha,
        source_tag: ENGINE_RELEASE_TAG.to_string(),
    };
    fs::write(
        stage_dir.join("engine.json"),
        serde_json::to_vec_pretty(&meta).map_err(|e| fail("io", e.to_string()))?,
    )
    .map_err(|e| fail("io", e.to_string()))?;

    let bin_dir = root.join("bin");
    ensure_within(&root, &bin_dir)?;
    if bin_dir.exists() {
        fs::remove_dir_all(&bin_dir).map_err(|e| fail("io", e.to_string()))?;
    }
    fs::rename(&stage_dir, &bin_dir).map_err(|e| fail("io", e.to_string()))?;

    let installed = check_engine_inner(&root);
    if !installed.installed {
        return Err(fail(
            "process_failed",
            installed.reason.unwrap_or_else(|| "Installed Piper binary failed verification".to_string()),
        ));
    }
    Ok(installed)
}

#[tauri::command]
pub fn piper_uninstall_engine(app: AppHandle, confirmed: bool) -> Result<(), PiperCmdError> {
    if !confirmed {
        return Err(fail("unknown", "Engine uninstall requires explicit user confirmation"));
    }
    let root = piper_root(&app)?;
    let bin_dir = root.join("bin");
    ensure_within(&root, &bin_dir)?;
    if bin_dir.exists() {
        fs::remove_dir_all(&bin_dir).map_err(|e| fail("io", e.to_string()))?;
    }
    Ok(())
}

#[tauri::command]
pub fn piper_list_models(app: AppHandle) -> Result<Vec<PiperInstalledModel>, PiperCmdError> {
    let root = piper_root(&app)?;
    let mut out = Vec::new();
    for spec in APPROVED_MODELS {
        if let Some(m) = verify_installed_model(&root, spec) {
            out.push(m);
        }
    }
    Ok(out)
}

#[tauri::command]
pub fn piper_download_status(rt: tauri::State<'_, PiperRuntimeState>) -> PiperDownloadStatus {
    rt.download_status.lock().map(|g| g.clone()).unwrap_or_default()
}

#[tauri::command]
pub fn piper_cancel_download(rt: tauri::State<'_, PiperRuntimeState>) {
    rt.cancel_flag.store(true, Ordering::Relaxed);
}

#[tauri::command]
pub async fn piper_download_model(
    app: AppHandle,
    rt: tauri::State<'_, PiperRuntimeState>,
    model_id: String,
) -> Result<PiperInstalledModel, PiperCmdError> {
    let spec = find_spec(&model_id)?;
    let root = piper_root(&app)?;

    // Never re-download an already installed and verified model.
    if let Some(existing) = verify_installed_model(&root, spec) {
        return Ok(existing);
    }

    rt.cancel_flag.store(false, Ordering::Relaxed);
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(300))
        .build()
        .map_err(|e| fail("unknown", e.to_string()))?;

    let tmp_dir = root.join("tmp");
    let stage_dir = tmp_dir.join(format!("model-{}-{}", spec.id, unique_nanos()));
    let _ = fs::remove_dir_all(&stage_dir);
    fs::create_dir_all(&stage_dir).map_err(|e| fail("io", e.to_string()))?;

    let onnx_part = stage_dir.join(format!("{}.onnx.part", spec.id));
    let cfg_part = stage_dir.join(format!("{}.onnx.json.part", spec.id));
    let card_part = stage_dir.join("MODEL_CARD.part");

    let emit_progress = |file: &str, downloaded: u64, total: Option<u64>| {
        set_dl_status(
            &rt,
            PiperDownloadStatus {
                state: "downloading".to_string(),
                model_id: Some(spec.id.to_string()),
                downloaded_bytes: downloaded,
                total_bytes: total,
                file: Some(file.to_string()),
                error: None,
            },
        );
        let _ = app.emit(
            "piper-download-progress",
            PiperDownloadProgress {
                model_id: spec.id.to_string(),
                downloaded_bytes: downloaded,
                total_bytes: total,
                file: file.to_string(),
            },
        );
    };

    let res: Result<PiperInstalledModel, PiperCmdError> = async {
        // 1. Fetch authoritative size_bytes + md5_digest for all 3 files from official voices.json.
        let (exp_onnx, exp_cfg, exp_card) = fetch_official_model_digests(&client, spec).await?;

        // 2. Download and verify all 3 files (.onnx, .onnx.json, MODEL_CARD) into `.part` files.
        let onnx_dl = download_to_part(&client, spec.onnx_url, &onnx_part, Some(&exp_onnx), &rt.cancel_flag, |d, t| {
            emit_progress("onnx", d, t)
        })
        .await?;

        let cfg_dl = download_to_part(&client, spec.config_url, &cfg_part, Some(&exp_cfg), &rt.cancel_flag, |d, t| {
            emit_progress("config", d, t)
        })
        .await?;

        let card_dl = download_to_part(&client, spec.model_card_url, &card_part, Some(&exp_card), &rt.cancel_flag, |d, t| {
            emit_progress("model_card", d, t)
        })
        .await?;

        // 3. Validate config JSON is parseable before promoting.
        let cfg_raw = fs::read_to_string(&cfg_part).map_err(|e| fail("io", e.to_string()))?;
        serde_json::from_str::<serde_json::Value>(&cfg_raw)
            .map_err(|_| fail("invalid_model", "Downloaded .onnx.json config is not valid JSON"))?;

        // 4. Rename `.part` files and write SHA-256 + MD5 metadata inside stage dir.
        fs::rename(&onnx_part, stage_dir.join(format!("{}.onnx", spec.id))).map_err(|e| fail("io", e.to_string()))?;
        fs::rename(&cfg_part, stage_dir.join(format!("{}.onnx.json", spec.id))).map_err(|e| fail("io", e.to_string()))?;
        fs::rename(&card_part, stage_dir.join("MODEL_CARD")).map_err(|e| fail("io", e.to_string()))?;

        let meta = ModelMeta {
            model_id: spec.id.to_string(),
            onnx_sha256: onnx_dl.sha256,
            config_sha256: cfg_dl.sha256,
            model_card_sha256: card_dl.sha256,
            onnx_md5: onnx_dl.md5,
            config_md5: cfg_dl.md5,
            model_card_md5: card_dl.md5,
            onnx_bytes: onnx_dl.bytes,
        };
        fs::write(
            stage_dir.join("meta.json"),
            serde_json::to_vec_pretty(&meta).map_err(|e| fail("io", e.to_string()))?,
        )
        .map_err(|e| fail("io", e.to_string()))?;

        // 5. Atomically swap stage dir into `piper/models/<model_id>/`.
        let models_root = root.join("models");
        fs::create_dir_all(&models_root).map_err(|e| fail("io", e.to_string()))?;
        let final_dir = models_root.join(spec.id);
        ensure_within(&root, &final_dir)?;
        if final_dir.exists() {
            fs::remove_dir_all(&final_dir).map_err(|e| fail("io", e.to_string()))?;
        }
        fs::rename(&stage_dir, &final_dir).map_err(|e| fail("io", e.to_string()))?;

        verify_installed_model(&root, spec)
            .ok_or_else(|| fail("invalid_model", "Model verification failed after installation"))
    }
    .await;

    match res {
        Ok(installed) => {
            set_dl_status(
                &rt,
                PiperDownloadStatus {
                    state: "idle".to_string(),
                    ..Default::default()
                },
            );
            Ok(installed)
        }
        Err(e) => {
            let _ = fs::remove_dir_all(&stage_dir);
            let cancelled = rt.cancel_flag.load(Ordering::Relaxed);
            set_dl_status(
                &rt,
                PiperDownloadStatus {
                    state: if cancelled { "cancelled" } else { "failed" }.to_string(),
                    model_id: Some(spec.id.to_string()),
                    error: Some(e.message.clone()),
                    ..Default::default()
                },
            );
            Err(e)
        }
    }
}

#[tauri::command]
pub fn piper_delete_model(app: AppHandle, model_id: String) -> Result<(), PiperCmdError> {
    let spec = find_spec(&model_id)?;
    let root = piper_root(&app)?;
    let target = root.join("models").join(spec.id);
    ensure_within(&root, &target)?;
    if target.exists() {
        fs::remove_dir_all(&target).map_err(|e| fail("io", e.to_string()))?;
    }
    Ok(())
}

#[tauri::command]
pub async fn piper_synthesize(
    app: AppHandle,
    model_id: String,
    text: String,
    speed: Option<f64>,
) -> Result<Vec<u8>, PiperCmdError> {
    let spec = find_spec(&model_id)?;
    if text.trim().is_empty() {
        return Err(fail("unknown", "Text for Piper synthesis must not be empty"));
    }

    let root = piper_root(&app)?;
    let status = check_engine_inner(&root);
    if !status.installed {
        return Err(fail(
            "not_installed",
            status.reason.unwrap_or_else(|| "Piper engine is not installed".to_string()),
        ));
    }
    let installed_model = verify_installed_model(&root, spec)
        .ok_or_else(|| fail("model_missing", format!("Piper model '{}' is not installed or corrupted", spec.id)))?;

    let bin_path = PathBuf::from(status.binary_path.unwrap());
    let espeak_dir = root.join("bin").join("espeak-ng-data");
    let onnx_path = PathBuf::from(installed_model.onnx_path);
    let config_path = PathBuf::from(installed_model.config_path);
    let tmp_dir = root.join("tmp");
    fs::create_dir_all(&tmp_dir).map_err(|e| fail("io", e.to_string()))?;

    let clamped_speed = speed.unwrap_or(1.0).clamp(0.5, 2.0);
    let length_scale = format!("{:.3}", 1.0 / clamped_speed);
    let input_text = text.trim().to_string();

    tauri::async_runtime::spawn_blocking(move || {
        let stamp = format!("{}-{}", std::process::id(), unique_nanos());
        let out_wav = tmp_dir.join(format!("synth-{stamp}.wav"));
        let err_log = tmp_dir.join(format!("synth-{stamp}.err"));

        let err_file = fs::File::create(&err_log).map_err(|e| fail("io", format!("Cannot create stderr log: {e}")))?;

        let mut child = Command::new(&bin_path)
            .args(["--model"])
            .arg(&onnx_path)
            .args(["--config"])
            .arg(&config_path)
            .args(["--espeak_data"])
            .arg(&espeak_dir)
            .args(["--output_file"])
            .arg(&out_wav)
            .args(["--length_scale", &length_scale])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::from(err_file))
            .spawn()
            .map_err(|e| {
                let _ = fs::remove_file(&err_log);
                fail("process_failed", format!("Failed to launch Piper: {e}"))
            })?;

        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(input_text.as_bytes());
            let _ = stdin.write_all(b"\n");
        }

        let deadline = Instant::now() + Duration::from_secs(SYNTH_TIMEOUT_SECS);
        let exit_status = loop {
            match child.try_wait() {
                Ok(Some(st)) => break st,
                Ok(None) => {
                    if Instant::now() >= deadline {
                        let _ = child.kill();
                        let _ = child.wait();
                        let _ = fs::remove_file(&out_wav);
                        let _ = fs::remove_file(&err_log);
                        return Err(fail("timeout", format!("Piper synthesis timed out after {SYNTH_TIMEOUT_SECS}s")));
                    }
                    std::thread::sleep(Duration::from_millis(25));
                }
                Err(e) => {
                    let _ = child.kill();
                    let _ = fs::remove_file(&out_wav);
                    let _ = fs::remove_file(&err_log);
                    return Err(fail("process_failed", format!("Failed while waiting for Piper: {e}")));
                }
            }
        };

        if !exit_status.success() {
            let stderr_buf = fs::read_to_string(&err_log).unwrap_or_default();
            let _ = fs::remove_file(&out_wav);
            let _ = fs::remove_file(&err_log);
            return Err(fail(
                "process_failed",
                format!("Piper exited with {}: {}", exit_status, stderr_buf.chars().take(200).collect::<String>()),
            ));
        }

        let _ = fs::remove_file(&err_log);
        let wav_bytes = fs::read(&out_wav).map_err(|e| {
            let _ = fs::remove_file(&out_wav);
            fail("io", format!("Failed to read Piper WAV output: {e}"))
        })?;
        let _ = fs::remove_file(&out_wav);

        validate_wav_pcm(&wav_bytes)?;
        Ok(wav_bytes)
    })
    .await
    .map_err(|e| fail("process_failed", format!("Piper worker failed: {e}")))?
}
