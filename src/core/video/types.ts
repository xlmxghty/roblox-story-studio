import type { Emotion, Transition } from "../analysis/types";
import type { BackgroundAspectRatio } from "../images";
import type { VideoFormat } from "../types";

export const VIDEO_FPS = 30;

export const VIDEO_RESOLUTIONS: Record<VideoFormat, { width: number; height: number }> = {
  "16:9": { width: 1920, height: 1080 },
  "9:16": { width: 1080, height: 1920 },
};

export type SubtitlePosition = "above_speaker" | "bottom_center";

export interface VideoTimingSettings {
  interLinePauseSec: number;
  sceneTransitionPauseSec: number;
  fps: number;
}

export const DEFAULT_VIDEO_TIMING: VideoTimingSettings = {
  interLinePauseSec: 0.35,
  sceneTransitionPauseSec: 0.7,
  fps: VIDEO_FPS,
};

export type VideoAudioSource = "wav" | "stale_wav" | "missing";

export interface TimelineLineItem {
  /** Shorts only. Null when a clip has no unambiguous source scene. */
  sourcePreviousSpeaker?: string | null;
  sourceOpening?: { offsetMs: number; durationMs: number } | null;
  /** 0-based index across all included lines in the video. */
  lineIndex: number;
  /** 0-based scene index matching TimelineSceneItem.sceneIndex. */
  sceneIndex: number;
  lineId: string;
  speakerId: string | null;
  speakerName: string | null;
  text: string;
  emotion: Emotion;
  locationId: string;
  audioFile: string | null;
  audioSource: VideoAudioSource;
  sampleRate: number | null;
  /** Exact WAV duration in ms (or estimated fallback in ms only when audioSource === "missing"). */
  audioDurationMs: number;
  /** Silence pause after this line (inter-line pause, scene transition pause, or 0 for final line). */
  pauseAfterMs: number;
  /** Exact cumulative start timestamp in integer ms. */
  startMs: number;
  /** Exact end of spoken audio / subtitle cue (`startMs + audioDurationMs`). */
  speechEndMs: number;
  /** Exact end of visual beat (`speechEndMs + pauseAfterMs`). */
  endMs: number;
  startFrame: number;
  endFrame: number;
}

export interface TimelineSceneItem {
  sceneIndex: number;
  locationId: string;
  locationName: string;
  backgroundFile: string | null;
  backgroundAspectRatio: BackgroundAspectRatio | null;
  firstUse: boolean;
  transition: Transition;
  /** Ordered unique speakerIds appearing in this scene's included lines. */
  characterIds: string[];
  lines: TimelineLineItem[];
  startMs: number;
  endMs: number;
  durationMs: number;
}

export type ReadinessSeverity = "blocker" | "warning";
export type ReadinessTargetTab = "script" | "analysis" | "backgrounds" | "audio" | "characters";

export type ReadinessIssueCode =
  | "no_analysis"
  | "no_included_lines"
  | "missing_audio"
  | "stale_audio"
  | "missing_background"
  | "background_format_mismatch"
  | "character_no_image"
  | "character_opaque_background";

export interface ReadinessIssue {
  code: ReadinessIssueCode;
  severity: ReadinessSeverity;
  targetTab: ReadinessTargetTab;
  count?: number;
  names?: string[];
}

export interface VideoTimeline {
  format: VideoFormat;
  width: number;
  height: number;
  fps: number;
  scenes: TimelineSceneItem[];
  lines: TimelineLineItem[];
  totalDurationMs: number;
  /** Unique sorted WAV sample rates found across included lines (e.g. [22050, 24000]). */
  sampleRates: number[];
  hasMissingAudio: boolean;
  hasStaleAudio: boolean;
  issues: ReadinessIssue[];
  /** True when zero blocker issues exist (warnings still allow preview & future render). */
  readyForExport: boolean;
}

export type VideoExportQuality = "draft" | "standard" | "high";

export type VideoExportStage =
  | "checking"
  | "rendering_frames"
  | "mixing_audio"
  | "encoding"
  | "finalizing";

export interface FfmpegStatus {
  available: boolean;
  path?: string;
  version?: string;
  source?: "bundled" | "homebrew" | "system" | "path";
  reason?: string;
}

export interface VideoExportProgress {
  jobId: string;
  stage: VideoExportStage;
  /** Overall export percentage 0..100. */
  percent: number;
  current?: number;
  total?: number;
  detail?: string;
}

export interface VideoExportSegmentSpec {
  /** Path relative to `<projectDir>/cache/export_<jobId>/`, e.g. `frames/f_00000_speech.png`. */
  frameRelPath: string;
  /** Optional opening frames, each held for motionStepMs before the normal still. */
  motionSteps?: number;
  motionStepMs?: number;
  /** Path relative to `<projectDir>`, e.g. `audio/lines/ln-1.wav`, or `null` for a silent pause beat. */
  audioFile: string | null;
  /** Exact duration of this segment in integer ms. */
  durationMs: number;
  /** Line index in `VideoTimeline.lines` that owns this beat. */
  lineIndex: number;
  /** True for spoken dialogue beat (with subtitle & speaker highlight), false for silent pause beat. */
  isSpeech: boolean;
}

export interface VideoExportPlan {
  jobId: string;
  projectDir: string;
  outputPath: string;
  format: VideoFormat;
  width: number;
  height: number;
  fps: number;
  quality: VideoExportQuality;
  totalDurationMs: number;
  segments: VideoExportSegmentSpec[];
  /** Exact timestamps (in ms) where a new scene begins with a `fade` transition. */
  fadeBoundariesMs: number[];
}

export interface VideoExportResult {
  outputPath: string;
  bytes: number;
  durationSec: number;
  width: number;
  height: number;
}

export type VideoExportErrorCode =
  | "ffmpeg_missing"
  | "missing_files"
  | "invalid_timeline"
  | "ffmpeg_failed"
  | "cancelled"
  | "io"
  | "unknown";

export class VideoExportError extends Error {
  constructor(
    public code: VideoExportErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "VideoExportError";
  }
}

/** Host video export transport (implemented via Rust + FFmpeg in `src-tauri/src/video.rs`, fakes in tests). */
export interface VideoExportTransport {
  checkFfmpeg(): Promise<FfmpegStatus>;
  pathExists(path: string): Promise<boolean>;
  renderMp4(
    plan: VideoExportPlan,
    onProgress?: (progress: VideoExportProgress) => void,
  ): Promise<VideoExportResult>;
  cancelExport(jobId: string): Promise<void>;
  cleanupTempJob(projectDir: string, jobId: string): Promise<void>;
}
