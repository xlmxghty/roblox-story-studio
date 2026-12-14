import type { GeminiErrorCode } from "../analysis/gemini";

/** Dedicated TTS model; does not affect the story-generation/analysis model (gemini-3.8-flash). */
export const DEFAULT_TTS_MODEL = "gemini-3.8-flash-tts";
export const DEFAULT_TTS_SAMPLE_RATE = 24000;
export const DEFAULT_PIPER_SPEED = 1.0;

export type TtsEngine = "gemini" | "piper";

/** Curated subset of official Gemini prebuilt voices for Russian and English stories. */
export const PRESET_TTS_VOICES = [
  "Kore",
  "Puck",
  "Charon",
  "Fenrir",
  "Aoede",
  "Leda",
  "Orus",
  "Zephyr",
] as const;

export type SpeakingPace = "slow" | "normal" | "fast";

export interface VoiceProfile {
  /** Selected TTS engine for this character. Omitted in legacy manifests -> defaults to "gemini". */
  engine?: TtsEngine;
  /** Prebuilt Gemini voice name (e.g. "Kore", "Puck") or voice ID. Preserved when switching to Piper. */
  voiceName: string;
  /** Persistent style direction for Gemini (can be empty). */
  stylePrompt: string;
  pace?: SpeakingPace;
  /** Local Piper voice model ID (e.g. "ru_RU-dmitri-medium"). Preserved when switching to Gemini. */
  piperModelId?: string;
  /** Local Piper speaking speed multiplier (0.5..2.0, default 1.0; maps to length_scale = 1 / speed). */
  piperSpeed?: number;
}

export interface LineAudioEntry {
  lineId: string;
  /** Engine that produced this WAV. Omitted in legacy manifests -> "gemini". */
  engine?: TtsEngine;
  /** Relative path inside the project folder, e.g. "audio/lines/ln-a1b2c3d4.wav". */
  file: string;
  /** SHA-256 of canonical synthesis inputs (text, language, model, voice, style, emotion, intonation). */
  cacheKey: string;
  /** Exact duration in seconds parsed from the WAV header. */
  durationSec: number;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  bytes: number;
  model: string;
  voiceName: string;
  createdAt: string;
}

export interface AudioTimingConfig {
  interLinePauseSec: number;
  sceneTransitionPauseSec: number;
}

/** Stored in `audio/manifest.json` alongside `audio/lines/*.wav` without modifying `analysis.json`. */
export interface AudioManifest {
  version: 1;
  model: string;
  /** Map of AnalysisCharacter.id -> VoiceProfile. */
  characterVoices: Record<string, VoiceProfile>;
  /** Map of AnalysisLine.id -> synthesized audio metadata. */
  lines: Record<string, LineAudioEntry>;
  timing: AudioTimingConfig;
  updatedAt: string;
}

export type TtsErrorScope =
  | "project_auth"
  | "project_quota"
  | "account_or_model"
  | "rate_limit"
  | "transient"
  | "bad_request"
  | "line_error";

export interface TtsRequest {
  model: string;
  text: string;
  voice: string;
  style?: string;
  sampleRate?: number;
  /** Optional Keychain secret name (defaults to legacy `"gemini_api_key"`). */
  secretName?: string;
}

/** Host Gemini TTS transport. Real implementation lives in Rust (`gemini_tts`), fakes in tests. */
export interface TtsTransport {
  synthesize(req: TtsRequest): Promise<Uint8Array>;
  /** Optional lightweight check via `GET /v1beta/models/{model}` that validates key & model availability without spending TTS quota. */
  checkKey?(secretName?: string, model?: string): Promise<string>;
}

export interface PiperSynthesisRequest {
  modelId: string;
  text: string;
  /** Speed multiplier (0.5..2.0, default 1.0). */
  speed?: number;
}

export interface PiperInstallStatus {
  installed: boolean;
  binaryPath?: string;
  version?: string;
  reason?: string;
}

export interface PiperInstalledModel {
  modelId: string;
  onnxPath: string;
  configPath: string;
  modelCardPath?: string;
  bytes: number;
  /** Installed rhasspy/piper-voices revision (e.g. "v1.0.0" or pinned commit SHA). */
  revision?: string;
  /** True when an older compatible revision is installed and the pinned revision is available. */
  updateAvailable?: boolean;
}

export interface PiperDownloadProgress {
  modelId: string;
  downloadedBytes: number;
  totalBytes?: number;
  file: "onnx" | "config" | "model_card";
}

export interface PiperDownloadStatus {
  state: "idle" | "downloading" | "verifying" | "cancelled" | "failed";
  modelId?: string;
  downloadedBytes: number;
  totalBytes?: number;
  file?: string;
  error?: string;
}

/** Host local Piper transport (implemented in Rust `src-tauri/src/piper.rs`, fakes in tests). */
export interface PiperTransport {
  checkStatus(): Promise<PiperInstallStatus>;
  installEngine(): Promise<PiperInstallStatus>;
  uninstallEngine(confirmed: boolean): Promise<void>;
  listInstalledModels(): Promise<PiperInstalledModel[]>;
  downloadModel(modelId: string, onProgress?: (p: PiperDownloadProgress) => void): Promise<PiperInstalledModel>;
  getDownloadStatus(): Promise<PiperDownloadStatus>;
  cancelDownload(): Promise<void>;
  deleteModel(modelId: string): Promise<void>;
  synthesize(req: PiperSynthesisRequest): Promise<Uint8Array>;
}

export type PiperErrorCode =
  | "not_installed"
  | "model_missing"
  | "invalid_model"
  | "process_failed"
  | "timeout"
  | "io"
  | "network"
  | "unknown";

export class PiperError extends Error {
  constructor(
    public code: PiperErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PiperError";
  }
}

export class TtsError extends Error {
  constructor(
    public code: GeminiErrorCode,
    message: string,
    public status?: number,
    public retryAfterSec?: number,
    public errorScope?: TtsErrorScope,
  ) {
    super(message);
    this.name = "TtsError";
  }
}

export class TtsCancelled extends Error {
  constructor() {
    super("cancelled");
    this.name = "TtsCancelled";
  }
}

export class TtsValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TtsValidationError";
  }
}

export class TtsSpeakerMissingError extends Error {
  constructor(public lineId: string, public reason: "no_speaker" | "no_voice_assigned") {
    super(
      reason === "no_speaker"
        ? `Line ${lineId} has no assigned character; refusing to pick a random voice.`
        : `No voice profile configured for the speaker of line ${lineId}.`,
    );
    this.name = "TtsSpeakerMissingError";
  }
}
