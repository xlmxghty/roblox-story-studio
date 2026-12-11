import type { AnalysisLine, Emotion } from "../analysis/types";
import { sha256Hex } from "../hash";
import type { Lang } from "../types";
import {
  DEFAULT_PIPER_SPEED,
  DEFAULT_TTS_SAMPLE_RATE,
  type AudioManifest,
  type LineAudioEntry,
  type TtsEngine,
  type VoiceProfile,
} from "./types";

const EMOTION_STYLE: Record<Emotion, string> = {
  neutral: "",
  happy: "happy and cheerful",
  sad: "sad and melancholic",
  angry: "angry and firm",
  surprised: "surprised",
  scared: "scared and tense",
  excited: "excited and energetic",
  thoughtful: "thoughtful and calm",
};

const PACE_STYLE = {
  slow: "slow pace",
  normal: "",
  fast: "fast energetic pace",
} as const;

/** Combines character voice style, pace, line emotion, and line intonation into a speech_metadata.style string. */
export function buildSpeechStyle(line: Pick<AnalysisLine, "emotion" | "intonation">, voice: VoiceProfile): string {
  const parts: string[] = [];
  if (voice.stylePrompt.trim()) parts.push(voice.stylePrompt.trim());
  const paceHint = voice.pace ? PACE_STYLE[voice.pace] : "";
  if (paceHint) parts.push(paceHint);
  const emoHint = EMOTION_STYLE[line.emotion] ?? "";
  if (emoHint) parts.push(emoHint);
  if (line.intonation.trim()) parts.push(line.intonation.trim());
  return parts.join(", ");
}

export interface TtsCacheKeyInput {
  text: string;
  language: Lang;
  model: string;
  voice: VoiceProfile;
  emotion: Emotion;
  intonation: string;
  sampleRate?: number;
}

/** Backward-compatible engine resolver: legacy VoiceProfiles without `engine` default to "gemini". */
export function resolveVoiceEngine(voice?: VoiceProfile | null): TtsEngine {
  return voice?.engine === "piper" ? "piper" : "gemini";
}

/** Normalizes Piper speaking speed multiplier to [0.5, 2.0] rounded to 2 decimal places. */
export function normalizePiperSpeed(speed?: number): number {
  if (typeof speed !== "number" || !Number.isFinite(speed)) return DEFAULT_PIPER_SPEED;
  return Math.round(Math.max(0.5, Math.min(2.0, speed)) * 100) / 100;
}

/** True when the active engine for this VoiceProfile has its required voice/model configured. */
export function isVoiceConfigured(voice?: VoiceProfile | null): boolean {
  if (!voice) return false;
  if (resolveVoiceEngine(voice) === "piper") {
    return Boolean(voice.piperModelId && voice.piperModelId.trim());
  }
  return Boolean(voice.voiceName && voice.voiceName.trim());
}

/**
 * Computes a deterministic SHA-256 cache key for a single line's synthesis parameters.
 * - Gemini: byte-for-byte compatible with the existing v1 cache key (never invalidates existing Gemini caches).
 * - Piper: distinct schema with `engine: "piper"`, `text`, `language`, `piperModelId`, and `piperSpeed`
 *   so switching engines never reuses a WAV produced by the other engine.
 */
export async function computeTtsCacheKey(input: TtsCacheKeyInput): Promise<string> {
  const engine = resolveVoiceEngine(input.voice);
  if (engine === "piper") {
    const canonical = JSON.stringify({
      v: 1,
      engine: "piper",
      text: input.text.trim(),
      language: input.language,
      piperModelId: (input.voice.piperModelId ?? "").trim(),
      piperSpeed: normalizePiperSpeed(input.voice.piperSpeed),
    });
    return sha256Hex(canonical);
  }

  const canonical = JSON.stringify({
    v: 1,
    text: input.text.trim(),
    language: input.language,
    model: input.model.trim(),
    voiceName: input.voice.voiceName.trim(),
    stylePrompt: input.voice.stylePrompt.trim(),
    pace: input.voice.pace ?? "normal",
    emotion: input.emotion,
    intonation: input.intonation.trim(),
    sampleRate: input.sampleRate ?? DEFAULT_TTS_SAMPLE_RATE,
  });
  return sha256Hex(canonical);
}

export type LineAudioStatus = "ready" | "stale" | "missing" | "excluded" | "no_speaker" | "no_voice";

export function isLineAudioFresh(
  entry: LineAudioEntry | undefined,
  expectedCacheKey: string,
  fileExists: boolean,
): boolean {
  return Boolean(entry && entry.cacheKey === expectedCacheKey && fileExists);
}

export async function inspectLineAudioStatus(opts: {
  line: AnalysisLine;
  language: Lang;
  manifest: AudioManifest;
  fileExists: (relPath: string) => Promise<boolean>;
  sampleRate?: number;
}): Promise<{ status: LineAudioStatus; cacheKey?: string; entry?: LineAudioEntry }> {
  const { line, manifest } = opts;
  if (!line.included) return { status: "excluded" };
  if (!line.speakerId) return { status: "no_speaker" };
  const voice = manifest.characterVoices[line.speakerId];
  if (!voice || !isVoiceConfigured(voice)) return { status: "no_voice" };

  const cacheKey = await computeTtsCacheKey({
    text: line.text,
    language: opts.language,
    model: manifest.model,
    voice,
    emotion: line.emotion,
    intonation: line.intonation,
    sampleRate: opts.sampleRate,
  });
  const entry = manifest.lines[line.id];
  if (!entry) return { status: "missing", cacheKey };
  const exists = await opts.fileExists(entry.file);
  if (!exists) return { status: "missing", cacheKey, entry };
  return entry.cacheKey === cacheKey
    ? { status: "ready", cacheKey, entry }
    : { status: "stale", cacheKey, entry };
}
