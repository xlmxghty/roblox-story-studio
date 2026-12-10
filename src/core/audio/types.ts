import type { GeminiErrorCode } from "../analysis/gemini";

/** Dedicated TTS model; does not affect the story-generation/analysis model (gemini-3.8-flash). */
export const DEFAULT_TTS_MODEL = "gemini-3.8-flash-tts";
export const DEFAULT_TTS_SAMPLE_RATE = 24000;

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
  /** Prebuilt Gemini voice name (e.g. "Kore", "Puck") or voice ID. */
  voiceName: string;
  /** Persistent style direction for this character (can be empty). */
  stylePrompt: string;
  pace?: SpeakingPace;
}

export interface LineAudioEntry {
  lineId: string;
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

export interface TtsRequest {
  model: string;
  text: string;
  voice: string;
  style?: string;
  sampleRate?: number;
}

/** Host TTS transport. Real implementation lives in Rust (`gemini_tts`), fakes in tests. */
export interface TtsTransport {
  synthesize(req: TtsRequest): Promise<Uint8Array>;
}

export class TtsError extends Error {
  constructor(
    public code: GeminiErrorCode,
    message: string,
    public status?: number,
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
