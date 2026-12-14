import { buildScenes } from "../analysis/scenes";
import { estimateDurationSec } from "../analysis/text";
import type { Analysis } from "../analysis/types";
import type { LineAudioStatus } from "../audio/cache";
import type { AudioManifest } from "../audio/types";
import { inspectBackgroundStatus } from "../backgrounds/engine";
import type { BackgroundManifest } from "../backgrounds/types";
import type { ProjectData } from "../types";
import {
  DEFAULT_VIDEO_TIMING,
  VIDEO_RESOLUTIONS,
  type ReadinessIssue,
  type TimelineLineItem,
  type TimelineSceneItem,
  type VideoAudioSource,
  type VideoTimeline,
  type VideoTimingSettings,
} from "./types";

export interface BuildVideoTimelineOptions {
  project: ProjectData;
  analysis: Analysis | null;
  audioManifest?: AudioManifest | null;
  backgroundManifest?: BackgroundManifest | null;
  /** Map of relative audio path (or lineId) -> whether the WAV file exists on disk. */
  audioFileExists?: Record<string, boolean>;
  /** Optional precomputed freshness statuses from `inspectLineAudioStatus` (`ready`, `stale`, etc.). */
  lineAudioStatuses?: Record<string, LineAudioStatus>;
  /** Map of locationId -> whether the active background file exists on disk. */
  backgroundFileExists?: Record<string, boolean>;
  /**
   * Map of Project Character ID -> whether its uploaded image has real alpha transparency.
   * `false` marks an opaque background (e.g. JPEG or solid-background PNG) so the user gets a clear warning.
   */
  characterImageHasAlpha?: Record<string, boolean>;
  timing?: Partial<VideoTimingSettings>;
}

function clampNonNegativeMs(sec: number): number {
  if (!Number.isFinite(sec) || sec <= 0) return 0;
  return Math.round(sec * 1000);
}

/** Formats milliseconds cleanly as `MM:SS` or `MM:SS.s` for display in UI. */
export function formatDurationMs(ms: number, withTenths = false): string {
  const safe = Math.max(0, Math.round(ms));
  const totalSec = Math.floor(safe / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  const base = `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  if (!withTenths) return base;
  const tenths = Math.floor((safe % 1000) / 100);
  return `${base}.${tenths}`;
}

/**
 * Builds a single deterministic, integer-millisecond video timeline from real project assets:
 * - Uses `buildScenes(analysis)` (consecutive included lines per location; excluded lines skipped);
 * - Uses real WAV `durationSec` from `audio/manifest.json` (never drifts on rounding);
 * - Handles mixed sample rates (e.g. Gemini 24 kHz + Piper 22.05 kHz);
 * - Produces full pre-flight readiness diagnostics without blocking visual preview.
 */
export function buildVideoTimeline(opts: BuildVideoTimelineOptions): VideoTimeline {
  const format = opts.project.format;
  const { width, height } = VIDEO_RESOLUTIONS[format];
  const fps =
    typeof opts.timing?.fps === "number" && Number.isFinite(opts.timing.fps) && opts.timing.fps > 0
      ? Math.round(opts.timing.fps)
      : DEFAULT_VIDEO_TIMING.fps;

  const interLinePauseMs = clampNonNegativeMs(
    opts.timing?.interLinePauseSec ?? opts.audioManifest?.timing?.interLinePauseSec ?? DEFAULT_VIDEO_TIMING.interLinePauseSec,
  );
  const sceneTransitionPauseMs = clampNonNegativeMs(
    opts.timing?.sceneTransitionPauseSec ??
      opts.audioManifest?.timing?.sceneTransitionPauseSec ??
      DEFAULT_VIDEO_TIMING.sceneTransitionPauseSec,
  );

  const issues: ReadinessIssue[] = [];

  if (!opts.analysis) {
    issues.push({ code: "no_analysis", severity: "blocker", targetTab: "analysis" });
    return {
      format,
      width,
      height,
      fps,
      scenes: [],
      lines: [],
      totalDurationMs: 0,
      sampleRates: [],
      hasMissingAudio: false,
      hasStaleAudio: false,
      issues,
      readyForExport: false,
    };
  }

  const analysis = opts.analysis;
  const rawScenes = buildScenes(analysis);
  if (rawScenes.length === 0) {
    issues.push({ code: "no_included_lines", severity: "blocker", targetTab: "analysis" });
    return {
      format,
      width,
      height,
      fps,
      scenes: [],
      lines: [],
      totalDurationMs: 0,
      sampleRates: [],
      hasMissingAudio: false,
      hasStaleAudio: false,
      issues,
      readyForExport: false,
    };
  }

  const lineById = new Map(analysis.lines.map((l) => [l.id, l]));
  const charById = new Map(analysis.characters.map((c) => [c.id, c]));
  const locById = new Map(analysis.locations.map((l) => [l.id, l]));
  const projCharById = new Map(opts.project.characters.map((c) => [c.id, c]));

  const scenes: TimelineSceneItem[] = [];
  const allLines: TimelineLineItem[] = [];
  const sampleRateSet = new Set<number>();

  let missingAudioCount = 0;
  let staleAudioCount = 0;
  const missingBgLocations = new Map<string, string>();
  const mismatchBgLocations = new Map<string, string>();
  const charsWithoutImage = new Map<string, string>();
  const charsOpaqueBg = new Map<string, string>();

  // Single cumulative integer-millisecond cursor prevents floating-point rounding drift.
  let cursorMs = 0;
  let globalLineIndex = 0;

  for (let si = 0; si < rawScenes.length; si++) {
    const raw = rawScenes[si]!;
    const loc = locById.get(raw.locationId);
    const locName = loc?.name ?? raw.locationId;
    const bgEntry = opts.backgroundManifest?.locations[raw.locationId];
    const bgExists = opts.backgroundFileExists
      ? Boolean(opts.backgroundFileExists[raw.locationId])
      : Boolean(bgEntry?.active);
    const bgStatus = inspectBackgroundStatus(bgEntry, format, bgExists);

    if (bgStatus === "missing") {
      missingBgLocations.set(raw.locationId, locName);
    } else if (bgStatus === "format_mismatch") {
      mismatchBgLocations.set(raw.locationId, locName);
    }

    const sceneStartMs = cursorMs;
    const sceneLines: TimelineLineItem[] = [];
    const sceneCharIds: string[] = [];
    const seenSceneChars = new Set<string>();

    for (let li = 0; li < raw.lineIds.length; li++) {
      const lineId = raw.lineIds[li]!;
      const line = lineById.get(lineId);
      if (!line || !line.included) continue;

      const speaker = line.speakerId ? charById.get(line.speakerId) : undefined;
      if (speaker && speaker.kind !== "narrator" && !seenSceneChars.has(speaker.id)) {
        seenSceneChars.add(speaker.id);
        sceneCharIds.push(speaker.id);

        const projChar = speaker.imageCharacterId ? projCharById.get(speaker.imageCharacterId) : undefined;
        if (!projChar) {
          charsWithoutImage.set(speaker.id, speaker.name);
        } else {
          const alphaKnown = opts.characterImageHasAlpha?.[projChar.id];
          const isOpaque = alphaKnown === false || (alphaKnown === undefined && projChar.image.mime === "image/jpeg");
          if (isOpaque) {
            charsOpaqueBg.set(speaker.id, speaker.name);
          }
        }
      }

      const audioEntry = opts.audioManifest?.lines[line.id];
      const wavExists = audioEntry
        ? opts.audioFileExists
          ? Boolean(opts.audioFileExists[audioEntry.file] ?? opts.audioFileExists[line.id])
          : true
        : false;
      const precomputedStatus = opts.lineAudioStatuses?.[line.id];

      let audioSource: VideoAudioSource = "missing";
      let audioDurationMs: number;
      let sampleRate: number | null = null;
      let audioFile: string | null = null;

      if (audioEntry && wavExists && audioEntry.durationSec > 0) {
        audioSource = precomputedStatus === "stale" ? "stale_wav" : "wav";
        audioDurationMs = Math.max(100, Math.round(audioEntry.durationSec * 1000));
        sampleRate = audioEntry.sampleRate > 0 ? audioEntry.sampleRate : null;
        audioFile = audioEntry.file;
        if (sampleRate !== null) sampleRateSet.add(sampleRate);
        if (audioSource === "stale_wav") staleAudioCount += 1;
      } else {
        audioSource = "missing";
        missingAudioCount += 1;
        // Fallback duration ONLY for visual preview scrubbing; flagged as a blocker issue.
        audioDurationMs = Math.max(1000, Math.round(estimateDurationSec(line.text, analysis.language) * 1000));
      }

      const isLastInScene = li === raw.lineIds.length - 1;
      const isLastInVideo = si === rawScenes.length - 1 && isLastInScene;
      const pauseAfterMs = isLastInVideo ? 0 : isLastInScene ? sceneTransitionPauseMs : interLinePauseMs;

      const startMs = cursorMs;
      const speechEndMs = startMs + audioDurationMs;
      const endMs = speechEndMs + pauseAfterMs;
      cursorMs = endMs;

      const item: TimelineLineItem = {
        lineIndex: globalLineIndex++,
        sceneIndex: si,
        lineId: line.id,
        speakerId: line.speakerId,
        speakerName: speaker?.name ?? null,
        text: line.text,
        emotion: line.emotion,
        locationId: line.locationId,
        audioFile,
        audioSource,
        sampleRate,
        audioDurationMs,
        pauseAfterMs,
        startMs,
        speechEndMs,
        endMs,
        startFrame: Math.round((startMs * fps) / 1000),
        endFrame: Math.round((endMs * fps) / 1000),
      };
      sceneLines.push(item);
      allLines.push(item);
    }

    const sceneEndMs = cursorMs;
    scenes.push({
      sceneIndex: si,
      locationId: raw.locationId,
      locationName: locName,
      backgroundFile: bgStatus === "missing" ? null : (bgEntry?.active?.file ?? null),
      backgroundAspectRatio: bgStatus === "missing" ? null : (bgEntry?.active?.aspectRatio ?? null),
      firstUse: raw.firstUse,
      transition: raw.transition,
      characterIds: sceneCharIds,
      lines: sceneLines,
      startMs: sceneStartMs,
      endMs: sceneEndMs,
      durationMs: sceneEndMs - sceneStartMs,
    });
  }

  if (missingAudioCount > 0) {
    issues.push({ code: "missing_audio", severity: "blocker", targetTab: "audio", count: missingAudioCount });
  }
  if (staleAudioCount > 0) {
    issues.push({ code: "stale_audio", severity: "warning", targetTab: "audio", count: staleAudioCount });
  }
  if (missingBgLocations.size > 0) {
    issues.push({
      code: "missing_background",
      severity: "blocker",
      targetTab: "backgrounds",
      count: missingBgLocations.size,
      names: [...missingBgLocations.values()],
    });
  }
  if (mismatchBgLocations.size > 0) {
    issues.push({
      code: "background_format_mismatch",
      severity: "warning",
      targetTab: "backgrounds",
      count: mismatchBgLocations.size,
      names: [...mismatchBgLocations.values()],
    });
  }
  if (charsWithoutImage.size > 0) {
    issues.push({
      code: "character_no_image",
      severity: "warning",
      targetTab: "analysis",
      count: charsWithoutImage.size,
      names: [...charsWithoutImage.values()],
    });
  }
  if (charsOpaqueBg.size > 0) {
    issues.push({
      code: "character_opaque_background",
      severity: "warning",
      targetTab: "characters",
      count: charsOpaqueBg.size,
      names: [...charsOpaqueBg.values()],
    });
  }

  const readyForExport = !issues.some((i) => i.severity === "blocker");

  return {
    format,
    width,
    height,
    fps,
    scenes,
    lines: allLines,
    totalDurationMs: cursorMs,
    sampleRates: [...sampleRateSet].sort((a, b) => a - b),
    hasMissingAudio: missingAudioCount > 0,
    hasStaleAudio: staleAudioCount > 0,
    issues,
    readyForExport,
  };
}
