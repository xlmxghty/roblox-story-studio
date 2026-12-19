//! Local FFmpeg MP4 video export engine (Stage V3).
//!
//! Architecture & safety guarantees:
//! - Detects FFmpeg reliably on macOS Apple Silicon (bundled app-data path, Homebrew `/opt/homebrew/bin/ffmpeg`,
//!   `/usr/local/bin/ffmpeg`, MacPorts/system paths, and `$PATH`) without relying on Finder-launched `$PATH`.
//! - Never executes a shell (`sh -c`); passes every argument directly via `std::process::Command`.
//! - Streams mixed-rate WAV files (e.g. Gemini 24 kHz + Piper 22.05 kHz) into a single normalized
//!   48 kHz stereo PCM master track (`master_audio.wav`) with exact sample-accurate silence gaps.
//! - Uses FFmpeg `concat` demuxer with relative ASCII frame paths inside `<projectDir>/cache/export_<jobId>/`
//!   so project/user paths with Cyrillic characters, spaces, or quotes never break FFmpeg parsing.
//! - Applies `cut` and `fade` transitions via `-vf` without shifting A/V timestamps.
//! - Writes atomically to a `.part.mp4` file and renames to the final destination only after FFmpeg exits 0
//!   with a valid non-empty output file; cleans up partial MP4 and temp files on error or cancellation.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};

const TARGET_SAMPLE_RATE: u32 = 48_000;
const TARGET_CHANNELS: u16 = 2;
const FADE_DURATION_SEC: f64 = 0.25;

#[derive(Default)]
pub struct VideoExportRuntimeState {
    cancel_flags: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoCmdError {
    code: &'static str,
    message: String,
}

fn fail(code: &'static str, message: impl Into<String>) -> VideoCmdError {
    VideoCmdError {
        code,
        message: message.into(),
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FfmpegStatus {
    pub available: bool,
    pub path: Option<String>,
    pub version: Option<String>,
    pub source: Option<&'static str>,
    pub reason: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct VideoExportProgressEvent {
    pub job_id: String,
    pub stage: &'static str,
    pub percent: u32,
    pub current: Option<u32>,
    pub total: Option<u32>,
    pub detail: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoExportSegmentSpec {
    pub frame_rel_path: String,
    #[serde(default)]
    pub motion_steps: u32,
    #[serde(default)]
    pub motion_step_ms: u32,
    pub audio_file: Option<String>,
    pub duration_ms: u64,
    #[allow(dead_code)]
    pub line_index: u32,
    #[allow(dead_code)]
    pub is_speech: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoExportPlan {
    pub job_id: String,
    pub project_dir: String,
    pub output_path: String,
    #[allow(dead_code)]
    pub format: String,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub quality: String,
    pub total_duration_ms: u64,
    pub segments: Vec<VideoExportSegmentSpec>,
    pub fade_boundaries_ms: Vec<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoExportResult {
    pub output_path: String,
    pub bytes: u64,
    pub duration_sec: f64,
    pub width: u32,
    pub height: u32,
}

fn valid_job_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn validate_safe_rel_path(rel: &str) -> Result<PathBuf, VideoCmdError> {
    if rel.trim().is_empty() {
        return Err(fail("io", "Relative path must not be empty"));
    }
    let p = Path::new(rel);
    if p.is_absolute() {
        return Err(fail("io", format!("Expected relative path, got absolute: {rel}")));
    }
    let mut clean = PathBuf::new();
    for comp in p.components() {
        match comp {
            Component::Normal(c) => clean.push(c),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(fail("io", format!("Unsafe path component in: {rel}")));
            }
        }
    }
    if clean.as_os_str().is_empty() {
        return Err(fail("io", "Empty normalized relative path"));
    }
    Ok(clean)
}

fn probe_ffmpeg_binary(path: &Path) -> Option<String> {
    if !path.is_file() {
        return None;
    }
    let out = Command::new(path)
        .arg("-version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let first = text.lines().next().unwrap_or("").trim();
    if first.is_empty() {
        None
    } else {
        Some(first.chars().take(120).collect())
    }
}

fn find_ffmpeg_binary(app: &AppHandle) -> FfmpegStatus {
    let mut candidates: Vec<(PathBuf, &'static str)> = Vec::new();

    // 1. Future bundled/managed FFmpeg binary inside Application Support or resource dir.
    if let Ok(app_data) = app.path().app_data_dir() {
        candidates.push((app_data.join("ffmpeg").join("ffmpeg"), "bundled"));
    }
    if let Ok(res_dir) = app.path().resource_dir() {
        candidates.push((res_dir.join("ffmpeg").join("ffmpeg"), "bundled"));
        candidates.push((res_dir.join("ffmpeg"), "bundled"));
    }

    // 2. Standard macOS Homebrew & system locations (independent of Finder-launched $PATH).
    candidates.push((PathBuf::from("/opt/homebrew/bin/ffmpeg"), "homebrew"));
    candidates.push((PathBuf::from("/usr/local/bin/ffmpeg"), "homebrew"));
    candidates.push((PathBuf::from("/opt/local/bin/ffmpeg"), "system"));
    candidates.push((PathBuf::from("/usr/bin/ffmpeg"), "system"));

    // 3. Fallback search along $PATH.
    if let Some(path_env) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_env) {
            let p = dir.join("ffmpeg");
            if !candidates.iter().any(|(existing, _)| existing == &p) {
                candidates.push((p, "path"));
            }
        }
    }

    for (path, source) in candidates {
        if let Some(version) = probe_ffmpeg_binary(&path) {
            return FfmpegStatus {
                available: true,
                path: Some(path.to_string_lossy().to_string()),
                version: Some(version),
                source: Some(source),
                reason: None,
            };
        }
    }

    FfmpegStatus {
        available: false,
        path: None,
        version: None,
        source: None,
        reason: Some(
            "FFmpeg was not found in /opt/homebrew/bin, /usr/local/bin, or PATH. Install via `brew install ffmpeg`."
                .to_string(),
        ),
    }
}

struct ParsedWavPcm {
    sample_rate: u32,
    channels: u16,
    samples_i16: Vec<i16>,
}

/// Parses a standard RIFF/WAVE 16-bit PCM WAV file into interleaved `i16` samples.
fn parse_wav_pcm16(bytes: &[u8]) -> Result<ParsedWavPcm, String> {
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err("Invalid WAV header (expected RIFF/WAVE)".to_string());
    }
    let mut offset = 12usize;
    let mut fmt_found = false;
    let mut audio_format = 0u16;
    let mut channels = 0u16;
    let mut sample_rate = 0u32;
    let mut bits_per_sample = 0u16;
    let mut data_slice: Option<&[u8]> = None;

    while offset + 8 <= bytes.len() {
        let tag = &bytes[offset..offset + 4];
        let size = u32::from_le_bytes([
            bytes[offset + 4],
            bytes[offset + 5],
            bytes[offset + 6],
            bytes[offset + 7],
        ]) as usize;
        let start = offset + 8;

        if tag == b"fmt " {
            if size < 16 || start + 16 > bytes.len() {
                return Err("Truncated WAV fmt chunk".to_string());
            }
            audio_format = u16::from_le_bytes([bytes[start], bytes[start + 1]]);
            channels = u16::from_le_bytes([bytes[start + 2], bytes[start + 3]]);
            sample_rate = u32::from_le_bytes([
                bytes[start + 4],
                bytes[start + 5],
                bytes[start + 6],
                bytes[start + 7],
            ]);
            bits_per_sample = u16::from_le_bytes([bytes[start + 14], bytes[start + 15]]);
            fmt_found = true;
        } else if tag == b"data" {
            let avail = bytes.len().saturating_sub(start);
            let actual = if size == 0xffff_ffff { avail } else { size.min(avail) };
            data_slice = Some(&bytes[start..start + actual]);
        }

        if size == 0xffff_ffff {
            break;
        }
        let step = size + (size % 2);
        if start.saturating_add(step) > bytes.len() {
            break;
        }
        offset = start + step;
    }

    if !fmt_found {
        return Err("WAV missing fmt chunk".to_string());
    }
    if audio_format != 1 || bits_per_sample != 16 || (channels != 1 && channels != 2) || sample_rate == 0 {
        return Err(format!(
            "Unsupported WAV format (format={audio_format}, bits={bits_per_sample}, ch={channels}, sr={sample_rate})"
        ));
    }
    let data = data_slice.ok_or_else(|| "WAV missing data chunk".to_string())?;
    let sample_count = data.len() / 2;
    if sample_count == 0 {
        return Err("WAV contains no PCM samples".to_string());
    }
    let mut samples = Vec::with_capacity(sample_count);
    for chunk in data.chunks_exact(2) {
        samples.push(i16::from_le_bytes([chunk[0], chunk[1]]));
    }
    Ok(ParsedWavPcm {
        sample_rate,
        channels,
        samples_i16: samples,
    })
}

/// Resamples 16-bit mono/stereo PCM at any sample rate into 48 kHz stereo interleaved `i16` frames
/// and streams them directly into `writer`. Returns the exact number of output stereo frames written.
fn write_resampled_stereo_48k<W: Write>(wav: &ParsedWavPcm, writer: &mut W) -> Result<u64, std::io::Error> {
    let ch = wav.channels as usize;
    let src_frames = wav.samples_i16.len() / ch;
    if src_frames == 0 {
        return Ok(0);
    }
    let dst_frames =
        ((src_frames as u64 * TARGET_SAMPLE_RATE as u64) + (wav.sample_rate as u64 / 2)) / wav.sample_rate as u64;
    let ratio = wav.sample_rate as f64 / TARGET_SAMPLE_RATE as f64;

    let mut buf = Vec::with_capacity(4096 * 4);
    for i in 0..dst_frames {
        let src_pos = i as f64 * ratio;
        let idx0 = (src_pos.floor() as usize).min(src_frames - 1);
        let idx1 = (idx0 + 1).min(src_frames - 1);
        let frac = src_pos - idx0 as f64;

        let (l, r) = if ch == 1 {
            let s0 = wav.samples_i16[idx0] as f64;
            let s1 = wav.samples_i16[idx1] as f64;
            let v = (s0 + (s1 - s0) * frac).round().clamp(i16::MIN as f64, i16::MAX as f64) as i16;
            (v, v)
        } else {
            let l0 = wav.samples_i16[idx0 * 2] as f64;
            let l1 = wav.samples_i16[idx1 * 2] as f64;
            let r0 = wav.samples_i16[idx0 * 2 + 1] as f64;
            let r1 = wav.samples_i16[idx1 * 2 + 1] as f64;
            let lv = (l0 + (l1 - l0) * frac).round().clamp(i16::MIN as f64, i16::MAX as f64) as i16;
            let rv = (r0 + (r1 - r0) * frac).round().clamp(i16::MIN as f64, i16::MAX as f64) as i16;
            (lv, rv)
        };

        buf.extend_from_slice(&l.to_le_bytes());
        buf.extend_from_slice(&r.to_le_bytes());
        if buf.len() >= 4096 * 4 {
            writer.write_all(&buf)?;
            buf.clear();
        }
    }
    if !buf.is_empty() {
        writer.write_all(&buf)?;
    }
    Ok(dst_frames)
}

fn write_silence_48k<W: Write>(duration_ms: u64, writer: &mut W) -> Result<u64, std::io::Error> {
    let frames = duration_ms * (TARGET_SAMPLE_RATE as u64 / 1000);
    let zeros = [0u8; 4096 * 4];
    let mut remaining = frames;
    while remaining > 0 {
        let take = remaining.min(4096) as usize;
        writer.write_all(&zeros[..take * 4])?;
        remaining -= take as u64;
    }
    Ok(frames)
}

fn write_wav_header<W: Write>(writer: &mut W, data_bytes: u32) -> Result<(), std::io::Error> {
    let byte_rate = TARGET_SAMPLE_RATE * TARGET_CHANNELS as u32 * 2;
    let block_align = TARGET_CHANNELS * 2;
    writer.write_all(b"RIFF")?;
    writer.write_all(&(36u32.saturating_add(data_bytes)).to_le_bytes())?;
    writer.write_all(b"WAVE")?;
    writer.write_all(b"fmt ")?;
    writer.write_all(&16u32.to_le_bytes())?;
    writer.write_all(&1u16.to_le_bytes())?; // PCM
    writer.write_all(&TARGET_CHANNELS.to_le_bytes())?;
    writer.write_all(&TARGET_SAMPLE_RATE.to_le_bytes())?;
    writer.write_all(&byte_rate.to_le_bytes())?;
    writer.write_all(&block_align.to_le_bytes())?;
    writer.write_all(&16u16.to_le_bytes())?;
    writer.write_all(b"data")?;
    writer.write_all(&data_bytes.to_le_bytes())?;
    Ok(())
}

/// Validates that a rendered PNG frame on disk is non-empty and begins with the 8-byte PNG signature.
fn validate_png_file(path: &Path) -> Result<(), String> {
    let mut f = File::open(path).map_err(|e| format!("Cannot open frame: {e}"))?;
    let len = f.metadata().map_err(|e| format!("Cannot stat frame: {e}"))?.len();
    if len < 32 {
        return Err(format!("PNG frame is too small ({len} bytes)"));
    }
    let mut sig = [0u8; 8];
    f.read_exact(&mut sig)
        .map_err(|e| format!("Failed reading PNG signature: {e}"))?;
    const PNG_MAGIC: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    if sig != PNG_MAGIC {
        return Err("Frame file does not have a valid PNG header".to_string());
    }
    Ok(())
}

/// Builds the `-vf` filtergraph string with constant frame rate, yuv420p, and smooth fade transitions
/// at exact scene boundary timestamps without ever shifting A/V sync.
///
/// CRITICAL: FFmpeg's `fade` filter holds solid black outside its active transition window
/// (`t >= out_st + d` for `t=out`, and `t < in_st` for `t=in`). Without timeline editing
/// (`enable='between(t\,start\,end)'`), chaining `fade=t=out` followed by `fade=t=in` on the same
/// stream turns 100% of the video black. Scoping each fade strictly to its `[start, end]` window
/// leaves all frames outside transitions untouched.
fn build_video_filter_graph(fps: u32, fade_boundaries_ms: &[u64], total_duration_ms: u64) -> String {
    let mut filters = vec![format!("fps={fps}"), "format=yuv420p".to_string()];
    let total_sec = total_duration_ms as f64 / 1000.0;

    let mut sorted: Vec<u64> = fade_boundaries_ms.to_vec();
    sorted.sort_unstable();
    sorted.dedup();

    let mut prev_in_end = 0.0_f64;
    for (idx, &boundary_ms) in sorted.iter().enumerate() {
        let t = boundary_ms as f64 / 1000.0;
        if t <= 0.05 || t >= total_sec - 0.05 {
            continue;
        }
        let avail_before = (t - prev_in_end).max(0.0);
        let avail_after = match sorted.get(idx + 1) {
            Some(&next_ms) => ((next_ms as f64 / 1000.0) - t).max(0.0) * 0.5,
            None => (total_sec - t).max(0.0),
        };
        let d = FADE_DURATION_SEC.min(avail_before).min(avail_after);
        if d < 0.05 {
            continue;
        }
        let out_st = (t - d).max(0.0);
        let in_end = (t + d).min(total_sec);
        filters.push(format!(
            "fade=t=out:st={out_st:.3}:d={d:.3}:enable='between(t\\,{out_st:.3}\\,{t:.3})'"
        ));
        filters.push(format!(
            "fade=t=in:st={t:.3}:d={d:.3}:enable='between(t\\,{t:.3}\\,{in_end:.3})'"
        ));
        prev_in_end = in_end;
    }

    filters.join(",")
}

fn quality_params(quality: &str) -> (&'static str, &'static str, &'static str) {
    match quality {
        "draft" => ("veryfast", "26", "128k"),
        "high" => ("slow", "16", "256k"),
        _ => ("medium", "20", "192k"),
    }
}

fn parse_out_time_us(line: &str) -> Option<u64> {
    let rest = line.trim().strip_prefix("out_time_us=")?;
    let v = rest.trim().parse::<i64>().ok()?;
    if v >= 0 {
        Some(v as u64)
    } else {
        None
    }
}

fn make_part_output_path(output_path: &Path, job_id: &str) -> Result<PathBuf, VideoCmdError> {
    let parent = output_path
        .parent()
        .ok_or_else(|| fail("io", "Output path has no parent directory"))?;
    let stem = output_path
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("video");
    Ok(parent.join(format!(".{stem}.{job_id}.part.mp4")))
}

fn emit_progress(app: &AppHandle, ev: VideoExportProgressEvent) {
    let _ = app.emit("video-export-progress", ev);
}

#[tauri::command]
pub fn video_check_ffmpeg(app: AppHandle) -> FfmpegStatus {
    find_ffmpeg_binary(&app)
}

#[tauri::command]
pub fn video_path_exists(path: String) -> bool {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return false;
    }
    Path::new(trimmed).exists()
}

#[tauri::command]
pub fn video_cancel_export(
    state: State<'_, VideoExportRuntimeState>,
    job_id: String,
) -> Result<(), VideoCmdError> {
    if !valid_job_id(&job_id) {
        return Err(fail("io", "Invalid export job id"));
    }
    if let Ok(map) = state.cancel_flags.lock() {
        if let Some(flag) = map.get(&job_id) {
            flag.store(true, Ordering::Relaxed);
        }
    }
    Ok(())
}

#[tauri::command]
pub fn video_cleanup_export_job(project_dir: String, job_id: String) -> Result<(), VideoCmdError> {
    if !valid_job_id(&job_id) {
        return Err(fail("io", "Invalid export job id"));
    }
    let temp_dir = Path::new(&project_dir).join("cache").join(format!("export_{job_id}"));
    if temp_dir.exists() {
        let _ = fs::remove_dir_all(&temp_dir);
    }
    Ok(())
}

#[tauri::command]
pub async fn video_export_mp4(
    app: AppHandle,
    state: State<'_, VideoExportRuntimeState>,
    plan: VideoExportPlan,
) -> Result<VideoExportResult, VideoCmdError> {
    if !valid_job_id(&plan.job_id) {
        return Err(fail("invalid_timeline", "Invalid export job id"));
    }
    if plan.segments.is_empty() || plan.total_duration_ms == 0 {
        return Err(fail("invalid_timeline", "Export plan contains no segments"));
    }
    if plan.width == 0 || plan.height == 0 || plan.fps == 0 {
        return Err(fail("invalid_timeline", "Invalid video dimensions or FPS"));
    }
    if !plan.output_path.to_lowercase().ends_with(".mp4") {
        return Err(fail("io", "Output file must end with .mp4"));
    }

    let ffmpeg_status = find_ffmpeg_binary(&app);
    let ffmpeg_path = ffmpeg_status
        .path
        .ok_or_else(|| fail("ffmpeg_missing", ffmpeg_status.reason.unwrap_or_else(|| "FFmpeg not found".to_string())))?;

    let cancel_flag = Arc::new(AtomicBool::new(false));
    {
        let mut map = state
            .cancel_flags
            .lock()
            .map_err(|_| fail("unknown", "Export state lock poisoned"))?;
        map.insert(plan.job_id.clone(), Arc::clone(&cancel_flag));
    }

    let job_id_cleanup = plan.job_id.clone();
    let app_clone = app.clone();
    let cancel_clone = Arc::clone(&cancel_flag);

    let join_res = tauri::async_runtime::spawn_blocking(move || {
        run_export_blocking(&app_clone, &ffmpeg_path, &plan, &cancel_clone)
    })
    .await;

    if let Ok(mut map) = state.cancel_flags.lock() {
        map.remove(&job_id_cleanup);
    }

    match join_res {
        Ok(res) => res,
        Err(e) => Err(fail("unknown", format!("Export worker crashed: {e}"))),
    }
}

fn run_export_blocking(
    app: &AppHandle,
    ffmpeg_path: &str,
    plan: &VideoExportPlan,
    cancel_flag: &Arc<AtomicBool>,
) -> Result<VideoExportResult, VideoCmdError> {
    let project_root = PathBuf::from(&plan.project_dir);
    let temp_dir = project_root.join("cache").join(format!("export_{}", plan.job_id));
    if !temp_dir.is_dir() {
        return Err(fail("missing_files", "Temporary export frames directory does not exist"));
    }

    let output_path = PathBuf::from(&plan.output_path);
    if let Some(parent) = output_path.parent() {
        fs::create_dir_all(parent).map_err(|e| fail("io", format!("Could not create output folder: {e}")))?;
    }
    let part_path = make_part_output_path(&output_path, &plan.job_id)?;

    // Ensure temp artifacts are cleaned up on every exit path.
    let cleanup = |part: &Path, tmp: &Path| {
        if part.exists() {
            let _ = fs::remove_file(part);
        }
        if tmp.exists() {
            let _ = fs::remove_dir_all(tmp);
        }
    };

    // 1. Mix & normalize all audio WAVs + exact silence pauses into one 48 kHz stereo master WAV.
    emit_progress(
        app,
        VideoExportProgressEvent {
            job_id: plan.job_id.clone(),
            stage: "mixing_audio",
            percent: 36,
            current: Some(0),
            total: Some(plan.segments.len() as u32),
            detail: None,
        },
    );

    let master_wav_path = temp_dir.join("master_audio.wav");
    let concat_path = temp_dir.join("concat.txt");

    let mut wav_file = File::create(&master_wav_path)
        .map_err(|e| fail("io", format!("Failed to create master WAV: {e}")))?;
    {
        let mut wav_writer = BufWriter::new(&mut wav_file);
        write_wav_header(&mut wav_writer, 0).map_err(|e| fail("io", e.to_string()))?;

        let mut concat_lines: Vec<String> = Vec::with_capacity(plan.segments.len() * 2 + 2);
        let mut total_audio_frames: u64 = 0;
        let mut last_frame_rel: Option<String> = None;

        for (idx, seg) in plan.segments.iter().enumerate() {
            if cancel_flag.load(Ordering::Relaxed) {
                drop(wav_writer);
                cleanup(&part_path, &temp_dir);
                return Err(fail("cancelled", "Export cancelled"));
            }

            let safe_frame = validate_safe_rel_path(&seg.frame_rel_path)?;
            let frame_abs = temp_dir.join(&safe_frame);
            if !frame_abs.is_file() {
                drop(wav_writer);
                cleanup(&part_path, &temp_dir);
                return Err(fail(
                    "missing_files",
                    format!("Rendered frame missing on disk: {}", seg.frame_rel_path),
                ));
            }
            if let Err(reason) = validate_png_file(&frame_abs) {
                drop(wav_writer);
                cleanup(&part_path, &temp_dir);
                return Err(fail(
                    "io",
                    format!("Invalid rendered PNG frame '{}': {reason}", seg.frame_rel_path),
                ));
            }

            let written_frames = if let Some(ref audio_rel) = seg.audio_file {
                let safe_audio = validate_safe_rel_path(audio_rel)?;
                let audio_abs = project_root.join(&safe_audio);
                let audio_bytes = fs::read(&audio_abs).map_err(|e| {
                    cleanup(&part_path, &temp_dir);
                    fail("missing_files", format!("Missing audio file '{audio_rel}': {e}"))
                })?;
                let parsed = parse_wav_pcm16(&audio_bytes).map_err(|e| {
                    cleanup(&part_path, &temp_dir);
                    fail("io", format!("Invalid WAV '{audio_rel}': {e}"))
                })?;
                write_resampled_stereo_48k(&parsed, &mut wav_writer).map_err(|e| {
                    cleanup(&part_path, &temp_dir);
                    fail("io", format!("Failed writing audio samples: {e}"))
                })?
            } else {
                write_silence_48k(seg.duration_ms, &mut wav_writer).map_err(|e| {
                    cleanup(&part_path, &temp_dir);
                    fail("io", format!("Failed writing silence samples: {e}"))
                })?
            };

            total_audio_frames += written_frames;
            let exact_seg_sec = (written_frames as f64) / (TARGET_SAMPLE_RATE as f64);
            let rel_posix = safe_frame.to_string_lossy().replace('\\', "/");
            // Split only the visual hold. Audio has already been written once, at its exact length.
            let mut remaining_sec = exact_seg_sec;
            if seg.motion_steps > 0 {
                let step_sec = f64::from(seg.motion_step_ms) / 1000.0;
                if seg.motion_steps > 10 || seg.motion_step_ms != 40
                    || step_sec * f64::from(seg.motion_steps) >= exact_seg_sec
                {
                    return Err(fail("io", "Invalid opening motion duration"));
                }
                for step in 0..seg.motion_steps {
                    let rel = format!("{rel_posix}.{step}.png");
                    validate_png_file(&temp_dir.join(&rel))
                        .map_err(|reason| fail("io", format!("Invalid motion frame: {reason}")))?;
                    concat_lines.push(format!("file '{rel}'"));
                    concat_lines.push(format!("duration {step_sec:.6}"));
                    remaining_sec -= step_sec;
                }
            }
            concat_lines.push(format!("file '{rel_posix}'"));
            concat_lines.push(format!("duration {remaining_sec:.6}"));
            last_frame_rel = Some(rel_posix);

            if idx % 10 == 0 || idx + 1 == plan.segments.len() {
                let pct = 36 + (((idx + 1) as u32 * 9) / (plan.segments.len().max(1) as u32));
                emit_progress(
                    app,
                    VideoExportProgressEvent {
                        job_id: plan.job_id.clone(),
                        stage: "mixing_audio",
                        percent: pct.min(45),
                        current: Some((idx + 1) as u32),
                        total: Some(plan.segments.len() as u32),
                        detail: None,
                    },
                );
            }
        }

        // FFmpeg concat demuxer requires repeating the final file entry without a duration line.
        if let Some(last) = last_frame_rel {
            concat_lines.push(format!("file '{last}'"));
        }

        wav_writer.flush().map_err(|e| fail("io", e.to_string()))?;
        drop(wav_writer);

        let data_bytes = (total_audio_frames.saturating_mul(4)).min(u32::MAX as u64 - 44) as u32;
        wav_file.seek(SeekFrom::Start(0)).map_err(|e| fail("io", e.to_string()))?;
        write_wav_header(&mut wav_file, data_bytes).map_err(|e| fail("io", e.to_string()))?;
        wav_file.flush().map_err(|e| fail("io", e.to_string()))?;
        drop(wav_file);

        fs::write(&concat_path, format!("{}\n", concat_lines.join("\n")))
            .map_err(|e| fail("io", format!("Failed to write concat manifest: {e}")))?;

        // Exact total duration from actual mixed PCM frames.
        let exact_total_ms = (total_audio_frames * 1000) / TARGET_SAMPLE_RATE as u64;

        // 2. Encode final H.264 / AAC MP4 with FFmpeg (no shell, streaming progress, instant cancel).
        emit_progress(
            app,
            VideoExportProgressEvent {
                job_id: plan.job_id.clone(),
                stage: "encoding",
                percent: 45,
                current: None,
                total: None,
                detail: None,
            },
        );

        let vf = build_video_filter_graph(plan.fps, &plan.fade_boundaries_ms, exact_total_ms);
        let (preset, crf, audio_bitrate) = quality_params(&plan.quality);
        let stderr_path = temp_dir.join("ffmpeg_stderr.log");
        let stderr_file = File::create(&stderr_path)
            .map_err(|e| fail("io", format!("Failed to create FFmpeg log file: {e}")))?;

        let mut child = Command::new(ffmpeg_path)
            .current_dir(&temp_dir)
            .arg("-y")
            .arg("-hide_banner")
            .arg("-loglevel")
            .arg("error")
            .arg("-f")
            .arg("concat")
            .arg("-safe")
            .arg("0")
            .arg("-i")
            .arg("concat.txt")
            .arg("-i")
            .arg("master_audio.wav")
            .arg("-vf")
            .arg(&vf)
            .arg("-c:v")
            .arg("libx264")
            .arg("-preset")
            .arg(preset)
            .arg("-crf")
            .arg(crf)
            .arg("-pix_fmt")
            .arg("yuv420p")
            .arg("-c:a")
            .arg("aac")
            .arg("-b:a")
            .arg(audio_bitrate)
            .arg("-ar")
            .arg(TARGET_SAMPLE_RATE.to_string())
            .arg("-ac")
            .arg(TARGET_CHANNELS.to_string())
            .arg("-movflags")
            .arg("+faststart")
            .arg("-shortest")
            .arg("-f")
            .arg("mp4")
            .arg("-progress")
            .arg("pipe:1")
            .arg(&part_path)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::from(stderr_file))
            .spawn()
            .map_err(|e| {
                cleanup(&part_path, &temp_dir);
                fail("ffmpeg_failed", format!("Failed to start FFmpeg: {e}"))
            })?;

        let stdout = child.stdout.take();
        let app_prog = app.clone();
        let job_id_prog = plan.job_id.clone();
        let total_us = (exact_total_ms.max(1)) * 1000;

        let mut reader_handle = Some(thread::spawn(move || {
            if let Some(out) = stdout {
                let reader = BufReader::new(out);
                let mut last_pct = 45u32;
                for line in reader.lines().map_while(Result::ok) {
                    if let Some(us) = parse_out_time_us(&line) {
                        let frac = (us as f64 / total_us as f64).clamp(0.0, 1.0);
                        let pct = 45 + (frac * 50.0).round() as u32;
                        let clamped = pct.min(95);
                        if clamped > last_pct {
                            last_pct = clamped;
                            emit_progress(
                                &app_prog,
                                VideoExportProgressEvent {
                                    job_id: job_id_prog.clone(),
                                    stage: "encoding",
                                    percent: clamped,
                                    current: None,
                                    total: None,
                                    detail: None,
                                },
                            );
                        }
                    }
                }
            }
        }));

        let exit_status = loop {
            if cancel_flag.load(Ordering::Relaxed) {
                let _ = child.kill();
                let _ = child.wait();
                if let Some(h) = reader_handle.take() {
                    let _ = h.join();
                }
                cleanup(&part_path, &temp_dir);
                return Err(fail("cancelled", "Export cancelled"));
            }
            match child.try_wait() {
                Ok(Some(st)) => break st,
                Ok(None) => thread::sleep(Duration::from_millis(80)),
                Err(e) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    if let Some(h) = reader_handle.take() {
                        let _ = h.join();
                    }
                    cleanup(&part_path, &temp_dir);
                    return Err(fail("ffmpeg_failed", format!("Failed waiting for FFmpeg: {e}")));
                }
            }
        };

        if let Some(h) = reader_handle.take() {
            let _ = h.join();
        }

        if cancel_flag.load(Ordering::Relaxed) {
            cleanup(&part_path, &temp_dir);
            return Err(fail("cancelled", "Export cancelled"));
        }

        if !exit_status.success() {
            let err_log = fs::read_to_string(&stderr_path).unwrap_or_default();
            let trimmed: String = err_log.trim().chars().take(400).collect();
            cleanup(&part_path, &temp_dir);
            return Err(fail(
                "ffmpeg_failed",
                if trimmed.is_empty() {
                    format!("FFmpeg exited with status {exit_status}")
                } else {
                    format!("FFmpeg failed: {trimmed}")
                },
            ));
        }

        // 3. Finalize atomically: verify non-empty MP4, move .part.mp4 -> output_path, clean temp dir.
        emit_progress(
            app,
            VideoExportProgressEvent {
                job_id: plan.job_id.clone(),
                stage: "finalizing",
                percent: 98,
                current: None,
                total: None,
                detail: None,
            },
        );

        let meta = fs::metadata(&part_path).map_err(|e| {
            cleanup(&part_path, &temp_dir);
            fail("ffmpeg_failed", format!("Rendered MP4 missing: {e}"))
        })?;
        if meta.len() < 1024 {
            cleanup(&part_path, &temp_dir);
            return Err(fail("ffmpeg_failed", "Rendered MP4 is unexpectedly small or corrupt"));
        }

        if output_path.exists() {
            fs::remove_file(&output_path).map_err(|e| {
                cleanup(&part_path, &temp_dir);
                fail("io", format!("Could not overwrite destination MP4: {e}"))
            })?;
        }
        if let Err(_rename_err) = fs::rename(&part_path, &output_path) {
            fs::copy(&part_path, &output_path).map_err(|e| {
                cleanup(&part_path, &temp_dir);
                fail("io", format!("Could not move MP4 to destination: {e}"))
            })?;
            let _ = fs::remove_file(&part_path);
        }

        let final_bytes = fs::metadata(&output_path).map(|m| m.len()).unwrap_or(meta.len());
        let _ = fs::remove_dir_all(&temp_dir);

        emit_progress(
            app,
            VideoExportProgressEvent {
                job_id: plan.job_id.clone(),
                stage: "finalizing",
                percent: 100,
                current: None,
                total: None,
                detail: None,
            },
        );

        Ok(VideoExportResult {
            output_path: output_path.to_string_lossy().to_string(),
            bytes: final_bytes,
            duration_sec: (exact_total_ms as f64) / 1000.0,
            width: plan.width,
            height: plan.height,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_test_wav(sample_rate: u32, channels: u16, frames: usize) -> Vec<u8> {
        let data_bytes = (frames * channels as usize * 2) as u32;
        let byte_rate = sample_rate * channels as u32 * 2;
        let block_align = channels * 2;
        let mut out = Vec::with_capacity(44 + data_bytes as usize);
        out.extend_from_slice(b"RIFF");
        out.extend_from_slice(&(36 + data_bytes).to_le_bytes());
        out.extend_from_slice(b"WAVEfmt ");
        out.extend_from_slice(&16u32.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&channels.to_le_bytes());
        out.extend_from_slice(&sample_rate.to_le_bytes());
        out.extend_from_slice(&byte_rate.to_le_bytes());
        out.extend_from_slice(&block_align.to_le_bytes());
        out.extend_from_slice(&16u16.to_le_bytes());
        out.extend_from_slice(b"data");
        out.extend_from_slice(&data_bytes.to_le_bytes());
        for i in 0..(frames * channels as usize) {
            let v = ((i % 200) as i16).wrapping_mul(100);
            out.extend_from_slice(&v.to_le_bytes());
        }
        out
    }

    #[test]
    fn rejects_unsafe_paths_and_job_ids() {
        assert!(valid_job_id("exp_m1abc_123456"));
        assert!(!valid_job_id("../escape"));
        assert!(!valid_job_id("a/b"));
        assert!(validate_safe_rel_path("frames/f_00001_speech.png").is_ok());
        assert!(validate_safe_rel_path("../secret.txt").is_err());
        assert!(validate_safe_rel_path("/etc/passwd").is_err());
    }

    #[test]
    fn resamples_24k_and_22050_wavs_to_exact_48k_stereo() {
        let wav24 = parse_wav_pcm16(&make_test_wav(24_000, 1, 24_000)).unwrap();
        let mut buf24 = Vec::new();
        let frames24 = write_resampled_stereo_48k(&wav24, &mut buf24).unwrap();
        assert_eq!(frames24, 48_000);
        assert_eq!(buf24.len(), 48_000 * 4);

        let wav22 = parse_wav_pcm16(&make_test_wav(22_050, 1, 22_050)).unwrap();
        let mut buf22 = Vec::new();
        let frames22 = write_resampled_stereo_48k(&wav22, &mut buf22).unwrap();
        assert_eq!(frames22, 48_000);
    }

    #[test]
    fn builds_fade_filter_graph_and_parses_progress() {
        let vf_cut = build_video_filter_graph(30, &[], 5000);
        assert_eq!(vf_cut, "fps=30,format=yuv420p");

        let vf = build_video_filter_graph(30, &[5000, 2000, 2000], 8000);
        assert!(vf.starts_with("fps=30,format=yuv420p"));
        assert!(vf.contains("fade=t=out:st=1.750:d=0.250:enable='between(t\\,1.750\\,2.000)'"));
        assert!(vf.contains("fade=t=in:st=2.000:d=0.250:enable='between(t\\,2.000\\,2.250)'"));
        assert!(vf.contains("fade=t=out:st=4.750:d=0.250:enable='between(t\\,4.750\\,5.000)'"));
        assert!(vf.contains("fade=t=in:st=5.000:d=0.250:enable='between(t\\,5.000\\,5.250)'"));

        // Tightly spaced fade boundaries clamp cleanly without overlapping enable windows
        let vf_tight = build_video_filter_graph(30, &[2000, 2400], 5000);
        assert!(vf_tight.contains("fade=t=out:st=1.800:d=0.200:enable='between(t\\,1.800\\,2.000)'"));
        assert!(vf_tight.contains("fade=t=in:st=2.000:d=0.200:enable='between(t\\,2.000\\,2.200)'"));
        assert!(vf_tight.contains("fade=t=out:st=2.200:d=0.200:enable='between(t\\,2.200\\,2.400)'"));
        assert!(vf_tight.contains("fade=t=in:st=2.400:d=0.200:enable='between(t\\,2.400\\,2.600)'"));

        assert_eq!(parse_out_time_us("out_time_us=1250000"), Some(1_250_000));
        assert_eq!(parse_out_time_us("out_time_us=N/A"), None);
    }
}
