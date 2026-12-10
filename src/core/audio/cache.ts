import type { AnalysisLine, Emotion } from "../analysis/types";
import { sha256Hex } from "../hash";
import type { Lang } from "../types";
import { DEFAULT_TTS_SAMPLE_RATE, type AudioManifest, type LineAudioEntry, type VoiceProfile } from "./types";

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

/**
 * Computes a deterministic SHA-256 cache key for a single line's synthesis parameters.
 * Any change to text, language, model, voice settings, emotion, or intonation yields a new key.
 */
export async function computeTtsCacheKey(input: TtsCacheKeyInput): Promise<string> {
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
  if (!voice || !voice.voiceName.trim()) return { status: "no_voice" };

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
