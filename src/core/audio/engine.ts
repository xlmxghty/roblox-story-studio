import { buildScenes } from "../analysis/scenes";
import { estimateDurationSec } from "../analysis/text";
import type { Analysis, AnalysisLine } from "../analysis/types";
import { join, type FileSystem } from "../fs";
import type { ProjectRepository } from "../repository";
import {
  buildSpeechStyle,
  computeTtsCacheKey,
  isLineAudioFresh,
  isVoiceConfigured,
  normalizePiperSpeed,
  resolveVoiceEngine,
} from "./cache";
import {
  DEFAULT_TTS_MODEL,
  DEFAULT_TTS_SAMPLE_RATE,
  PiperError,
  TtsCancelled,
  TtsSpeakerMissingError,
  TtsValidationError,
  type AudioManifest,
  type LineAudioEntry,
  type PiperTransport,
  type TtsTransport,
  type VoiceProfile,
} from "./types";
import { parseWav } from "./wav";

export function createDefaultAudioManifest(now: () => string = () => new Date().toISOString()): AudioManifest {
  return {
    version: 1,
    model: DEFAULT_TTS_MODEL,
    characterVoices: {},
    lines: {},
    timing: {
      interLinePauseSec: 0.35,
      sceneTransitionPauseSec: 0.7,
    },
    updatedAt: now(),
  };
}

/**
 * Resolves the configured VoiceProfile for a line strictly by AnalysisLine.speakerId.
 * Never assigns a random voice to a line with speakerId === null or unconfigured speaker.
 */
export function resolveVoiceForLine(line: AnalysisLine, manifest: AudioManifest): VoiceProfile | null {
  if (!line.speakerId) return null;
  const v = manifest.characterVoices[line.speakerId];
  return v && isVoiceConfigured(v) ? v : null;
}

/**
 * Races an in-flight async operation (such as a Tauri IPC TTS HTTP request) against an `AbortSignal`
 * so Stop / Pause / unmount immediately releases the caller instead of waiting for a network timeout.
 */
export function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(new TtsCancelled());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new TtsCancelled());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export interface SynthesizeLineOptions {
  dir: string;
  analysis: Analysis;
  lineId: string;
  manifest: AudioManifest;
  repo: ProjectRepository;
  fs: FileSystem;
  transport: TtsTransport;
  /** Optional Keychain secret name for Gemini TTS (defaults to legacy `"gemini_api_key"`). */
  secretName?: string;
  /** Optional local Piper transport; required only for characters configured with engine === "piper". */
  piper?: PiperTransport;
  /** When true, bypasses the SHA-256 cache and re-synthesizes only this line. */
  force?: boolean;
  sampleRate?: number;
  signal?: AbortSignal;
  now?: () => string;
}

export interface SynthesizeLineResult {
  entry: LineAudioEntry;
  manifest: AudioManifest;
  cached: boolean;
}

/**
 * Synthesizes (or reuses cached) WAV audio for a single included line and persists it
 * immediately under `audio/lines/<lineId>.wav` + `audio/manifest.json`.
 */
export async function synthesizeLine(opts: SynthesizeLineOptions): Promise<SynthesizeLineResult> {
  if (opts.signal?.aborted) throw new TtsCancelled();

  const line = opts.analysis.lines.find((l) => l.id === opts.lineId);
  if (!line) throw new TtsValidationError(`Line ${opts.lineId} not found in analysis`);
  if (!line.included) {
    throw new TtsValidationError(`Line ${line.id} has included=false and must not be synthesized`);
  }
  if (!line.text.trim()) {
    throw new TtsValidationError(`Line ${line.id} has empty text`);
  }
  if (!line.speakerId) {
    throw new TtsSpeakerMissingError(line.id, "no_speaker");
  }
  const voice = resolveVoiceForLine(line, opts.manifest);
  if (!voice) {
    throw new TtsSpeakerMissingError(line.id, "no_voice_assigned");
  }

  const sampleRate = opts.sampleRate ?? DEFAULT_TTS_SAMPLE_RATE;
  const model = opts.manifest.model.trim() || DEFAULT_TTS_MODEL;
  const cacheKey = await computeTtsCacheKey({
    text: line.text,
    language: opts.analysis.language,
    model,
    voice,
    emotion: line.emotion,
    intonation: line.intonation,
    sampleRate,
  });

  const existing = opts.manifest.lines[line.id];
  if (!opts.force && existing) {
    const fileExists = await opts.fs.exists(join(opts.dir, existing.file));
    if (isLineAudioFresh(existing, cacheKey, fileExists)) {
      return { entry: existing, manifest: opts.manifest, cached: true };
    }
  }

  if (opts.signal?.aborted) throw new TtsCancelled();

  const engine = resolveVoiceEngine(voice);
  let wavBytes: Uint8Array;
  let entryModel: string;
  let entryVoiceName: string;

  if (engine === "piper") {
    // Strict rule: never silently fall back to Gemini if Piper is unavailable or not installed.
    if (!opts.piper) {
      throw new PiperError("not_installed", "Local Piper engine is not installed or unavailable.");
    }
    const piperModelId = voice.piperModelId!.trim();
    wavBytes = await raceWithAbort(
      opts.piper.synthesize({
        modelId: piperModelId,
        text: line.text.trim(),
        speed: normalizePiperSpeed(voice.piperSpeed),
      }),
      opts.signal,
    );
    entryModel = "piper";
    entryVoiceName = piperModelId;
  } else {
    const style = buildSpeechStyle(line, voice);
    wavBytes = await raceWithAbort(
      opts.transport.synthesize({
        model,
        text: line.text.trim(),
        voice: voice.voiceName.trim(),
        style: style || undefined,
        sampleRate,
        secretName: opts.secretName,
      }),
      opts.signal,
    );
    entryModel = model;
    entryVoiceName = voice.voiceName.trim();
  }

  if (opts.signal?.aborted) throw new TtsCancelled();

  const wavInfo = parseWav(wavBytes);
  const ts = (opts.now ?? (() => new Date().toISOString()))();
  const relFile = `audio/lines/${line.id}.wav`;

  const entry: LineAudioEntry = {
    lineId: line.id,
    engine,
    file: relFile,
    cacheKey,
    durationSec: wavInfo.durationSec,
    sampleRate: wavInfo.sampleRate,
    channels: wavInfo.channels,
    bitsPerSample: wavInfo.bitsPerSample,
    bytes: wavBytes.byteLength,
    model: entryModel,
    voiceName: entryVoiceName,
    createdAt: ts,
  };

  const nextManifest: AudioManifest = {
    ...opts.manifest,
    model,
    characterVoices: { ...opts.manifest.characterVoices },
    lines: { ...opts.manifest.lines, [line.id]: entry },
    timing: { ...opts.manifest.timing },
    updatedAt: ts,
  };

  await opts.repo.saveLineAudio(opts.dir, relFile, wavBytes, nextManifest);
  return { entry, manifest: nextManifest, cached: false };
}

export interface SynthesizeAllProgress {
  index: number;
  total: number;
  lineId: string;
  cached: boolean;
  manifest: AudioManifest;
}

export interface SynthesizeAllResult {
  manifest: AudioManifest;
  synthesizedCount: number;
  cachedCount: number;
  skippedExcludedIds: string[];
  skippedNoSpeakerIds: string[];
  skippedNoVoiceIds: string[];
}

/**
 * Sequentially synthesizes all eligible (`included === true`, speaker & voice assigned) lines.
 * - Reuses cached WAVs when text and voice settings have not changed (unless `force` is true).
 * - Persists every synthesized line immediately to disk so partial progress is never lost.
 * - Stops immediately on AbortSignal or any API/quota/network error (never retries into paid billing).
 */
export async function synthesizeAll(opts: {
  dir: string;
  analysis: Analysis;
  manifest: AudioManifest;
  repo: ProjectRepository;
  fs: FileSystem;
  transport: TtsTransport;
  piper?: PiperTransport;
  force?: boolean;
  sampleRate?: number;
  signal?: AbortSignal;
  now?: () => string;
  onProgress?: (p: SynthesizeAllProgress) => void | Promise<void>;
}): Promise<SynthesizeAllResult> {
  const skippedExcludedIds: string[] = [];
  const skippedNoSpeakerIds: string[] = [];
  const skippedNoVoiceIds: string[] = [];
  const eligible: AnalysisLine[] = [];

  for (const line of opts.analysis.lines) {
    if (!line.included) {
      skippedExcludedIds.push(line.id);
      continue;
    }
    if (!line.speakerId) {
      skippedNoSpeakerIds.push(line.id);
      continue;
    }
    if (!resolveVoiceForLine(line, opts.manifest)) {
      skippedNoVoiceIds.push(line.id);
      continue;
    }
    eligible.push(line);
  }

  let currentManifest = opts.manifest;
  let synthesizedCount = 0;
  let cachedCount = 0;

  for (let i = 0; i < eligible.length; i++) {
    if (opts.signal?.aborted) throw new TtsCancelled();
    const line = eligible[i]!;
    const res = await synthesizeLine({
      dir: opts.dir,
      analysis: opts.analysis,
      lineId: line.id,
      manifest: currentManifest,
      repo: opts.repo,
      fs: opts.fs,
      transport: opts.transport,
      piper: opts.piper,
      force: opts.force,
      sampleRate: opts.sampleRate,
      signal: opts.signal,
      now: opts.now,
    });
    currentManifest = res.manifest;
    if (res.cached) cachedCount++;
    else synthesizedCount++;

    await opts.onProgress?.({
      index: i + 1,
      total: eligible.length,
      lineId: line.id,
      cached: res.cached,
      manifest: currentManifest,
    });
  }

  return {
    manifest: currentManifest,
    synthesizedCount,
    cachedCount,
    skippedExcludedIds,
    skippedNoSpeakerIds,
    skippedNoVoiceIds,
  };
}

export interface TimelineAudioSegment {
  lineId: string;
  sceneIndex: number;
  startSec: number;
  endSec: number;
  durationSec: number;
  file: string | null;
  /** True when durationSec comes from a synthesized WAV file rather than word-rate estimation. */
  isExact: boolean;
}

/**
 * Builds a deterministic audio timeline for future video rendering and subtitle synchronization.
 * Uses exact WAV durations where available and falls back to estimateDurationSec otherwise.
 */
export function buildAudioTimeline(analysis: Analysis, manifest?: AudioManifest | null): TimelineAudioSegment[] {
  const scenes = buildScenes(analysis);
  const lineById = new Map(analysis.lines.map((l) => [l.id, l]));
  const interLinePause = manifest?.timing.interLinePauseSec ?? 0.35;
  const scenePause = manifest?.timing.sceneTransitionPauseSec ?? 0.7;

  const segments: TimelineAudioSegment[] = [];
  let cursor = 0;

  for (let sIdx = 0; sIdx < scenes.length; sIdx++) {
    const scene = scenes[sIdx]!;
    if (sIdx > 0) cursor += scenePause;
    for (let lIdx = 0; lIdx < scene.lineIds.length; lIdx++) {
      const lineId = scene.lineIds[lIdx]!;
      const line = lineById.get(lineId);
      if (!line) continue;
      if (lIdx > 0) cursor += interLinePause;

      const entry = manifest?.lines[lineId];
      const durationSec = entry ? entry.durationSec : estimateDurationSec(line.text, analysis.language);
      const startSec = Math.round(cursor * 1000) / 1000;
      const endSec = Math.round((cursor + durationSec) * 1000) / 1000;

      segments.push({
        lineId,
        sceneIndex: scene.index,
        startSec,
        endSec,
        durationSec,
        file: entry ? entry.file : null,
        isExact: Boolean(entry),
      });
      cursor = endSec;
    }
  }

  return segments;
}
