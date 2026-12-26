import { buildVideoTimeline } from "../video/timeline";
import { estimateDurationSec } from "../analysis/text";
import { newId, type Analysis } from "../analysis/types";
import type { LineAudioStatus } from "../audio/cache";
import type { AudioManifest } from "../audio/types";
import { inspectBackgroundStatus } from "../backgrounds/engine";
import type { BackgroundManifest } from "../backgrounds/types";
import type { ProjectData } from "../types";
import {
  VIDEO_FPS,
  VIDEO_RESOLUTIONS,
  type ReadinessIssue,
  type TimelineLineItem,
  type TimelineSceneItem,
  type VideoAudioSource,
  type VideoTimeline,
} from "../video/types";
import type { ChapterManifest } from "../chapters/types";
import type { StoryBible } from "../generator/types";
import { analyzeTrailerCandidates } from "./analyzer";
import type {
  ShortsConceptAngle,
  ShortsTrailerPlan,
  TrailerCandidate,
  TrailerClipItem,
  TrailerPhase,
  TrailerScoreDimensions,
} from "./types";

/** Target duration of a YouTube Shorts trailer: 45.0 seconds. */
export const DEFAULT_TRAILER_TARGET_MS = 45_000;
/** Hard upper ceiling so Shorts trailers stay crisp and under 50 seconds. */
export const MAX_TRAILER_DURATION_MS = 49_500;
export const TRAILER_INTER_LINE_PAUSE_MS = 220;
export const TRAILER_CLIP_TRANSITION_PAUSE_MS = 380;

export type DimensionWeights = Partial<Record<keyof TrailerScoreDimensions, number>>;

const ANGLE_WEIGHTS: Record<ShortsConceptAngle, DimensionWeights> = {
  main_trailer: {
    tension: 1.15,
    mystery: 1.15,
    emotion: 1.1,
    conflict: 1.05,
    hookStrength: 1.1,
    curiosityPull: 1.15,
    lineInterest: 1.1,
    visualPotential: 0.9,
    surprise: 1.0,
  },
  central_mystery: {
    mystery: 2.2,
    curiosityPull: 1.6,
    hookStrength: 1.2,
    tension: 1.0,
    lineInterest: 1.0,
  },
  character_conflict: {
    conflict: 2.4,
    emotion: 1.4,
    tension: 1.3,
    lineInterest: 1.1,
  },
  emotional_moment: {
    emotion: 2.3,
    lineInterest: 1.2,
    visualPotential: 1.1,
    conflict: 1.0,
  },
  plot_twist_safe: {
    surprise: 2.3,
    mystery: 1.4,
    curiosityPull: 1.4,
    tension: 1.1,
  },
  high_stakes_danger: {
    tension: 2.3,
    surprise: 1.3,
    hookStrength: 1.3,
    visualPotential: 1.2,
  },
};

export function scoreCandidateForAngle(
  c: TrailerCandidate,
  angle: ShortsConceptAngle,
  phase: TrailerPhase,
  penalizedLineIds?: ReadonlySet<string>,
): number {
  const w = ANGLE_WEIGHTS[angle];
  let total = 0;
  let weightSum = 0;
  for (const [k, val] of Object.entries(c.scores) as [keyof TrailerScoreDimensions, number][]) {
    const mult = w[k] ?? 0.6;
    total += val * mult;
    weightSum += mult;
  }
  let base = weightSum > 0 ? total / weightSum : c.compositeScore;

  // Phase structural affinity matching Part 2.3 (0-3s hook, 3-12s setup, 12-30s intrigue, 30-40s peak, 40-45s cliffhanger)
  switch (phase) {
    case "hook":
      base = base * 0.55 + c.scores.hookStrength * 0.45;
      if (c.speechDurationMs > 4_800) base -= 18;
      break;
    case "setup":
      if (c.storyPosition <= 0.35) base += 16;
      else if (c.storyPosition > 0.5) base -= 26;
      break;
    case "intrigue":
      if (c.storyPosition >= 0.14 && c.storyPosition <= 0.74) base += 12;
      base = base * 0.7 + c.scores.mystery * 0.3;
      break;
    case "peak":
      if (c.storyPosition >= 0.25 && c.storyPosition <= 0.82) base += 12;
      base = base * 0.6 + Math.max(c.scores.emotion, c.scores.tension, c.scores.conflict) * 0.4;
      break;
    case "cliffhanger":
      if (c.storyPosition >= 0.3 && c.storyPosition <= 0.83) base += 14;
      base = base * 0.5 + c.scores.curiosityPull * 0.5;
      break;
  }

  // Prefer single lines or tight 2-line exchanges without overlap against sibling Shorts Factory plans
  if (penalizedLineIds && penalizedLineIds.size > 0) {
    const shared = c.lineIds.filter((id) => penalizedLineIds.has(id)).length;
    if (shared > 0) {
      base -= 38 * (shared / c.lineIds.length);
    }
  }

  return base;
}

function estimateClipBeatMs(c: TrailerCandidate, isLastClip: boolean): number {
  const internalPauses = Math.max(0, c.lineIds.length - 1) * TRAILER_INTER_LINE_PAUSE_MS;
  const tailPause = isLastClip ? 0 : TRAILER_CLIP_TRANSITION_PAUSE_MS;
  return c.speechDurationMs + internalPauses + tailPause;
}

export interface AssembleShortsTrailerOptions {
  analysis: Analysis;
  audioManifest?: AudioManifest | null;
  backgroundManifest?: BackgroundManifest | null;
  audioFileExists?: Record<string, boolean>;
  bible?: StoryBible | null;
  chapterManifest?: ChapterManifest | null;
  title?: string;
  angle?: ShortsConceptAngle;
  targetDurationMs?: number;
  excludedCandidateIds?: string[];
  /** Line IDs already used in other Shorts Factory concepts (penalized for diversity). */
  penalizedLineIds?: ReadonlySet<string>;
  /** Precomputed candidate pool when assembling multiple concepts in Shorts Factory. */
  candidates?: TrailerCandidate[];
  now?: () => string;
}

/**
 * Automatically composes an intriguing ~45-second `9:16` Shorts trailer from the strongest
 * non-spoiler moments of the story following the 5-beat arc:
 * 1. `hook` (0–3s cold open)
 * 2. `setup` (3–12s premise & inciting problem)
 * 3. `intrigue` (12–30s rising mystery & complications)
 * 4. `peak` (30–40s emotional / conflict climax without resolution spoilers)
 * 5. `cliffhanger` (40–45s unresolved tension pulling viewers to the full video)
 *
 * Strictly excludes spoiler-flagged candidates by default and preserves chronological order
 * across `setup -> intrigue -> peak -> cliffhanger` so no false events are fabricated.
 */
export function assembleShortsTrailer(opts: AssembleShortsTrailerOptions): ShortsTrailerPlan {
  const now = opts.now ?? (() => new Date().toISOString());
  const ts = now();
  const angle = opts.angle ?? "main_trailer";
  const targetDurationMs = Math.max(12_000, Math.min(MAX_TRAILER_DURATION_MS, opts.targetDurationMs ?? DEFAULT_TRAILER_TARGET_MS));
  const excludedSet = new Set(opts.excludedCandidateIds ?? []);

  const allCandidates =
    opts.candidates ??
    analyzeTrailerCandidates({
      analysis: opts.analysis,
      audioManifest: opts.audioManifest,
      backgroundManifest: opts.backgroundManifest,
      audioFileExists: opts.audioFileExists,
      bible: opts.bible,
      chapterManifest: opts.chapterManifest,
    });

  // Never auto-select blocked or warning spoilers! Only safe moments enter automatic assembly.
  let safePool = allCandidates.filter(
    (c) =>
      c.spoilerRisk === "safe" &&
      !excludedSet.has(c.candidateId) &&
      !c.lineIds.some((id) => excludedSet.has(id)),
  );

  // Graceful fallback only for tiny 2–3 line test scripts where almost every line is near the end:
  // still strictly exclude "blocked" spoilers, allowing "warning" only if safePool is empty.
  if (safePool.length === 0 && opts.analysis.lines.filter(l => l.included).length <= 3) {
    safePool = allCandidates.filter(
      (c) =>
        c.spoilerRisk !== "blocked" &&
        !excludedSet.has(c.candidateId) &&
        !c.lineIds.some((id) => excludedSet.has(id)),
    );
  }

  const lineOrderMap = new Map(opts.analysis.lines.map((l, idx) => [l.id, idx]));
  const firstLineOrder = (c: TrailerCandidate) => lineOrderMap.get(c.lineIds[0]!) ?? 0;

  const usedLineIds = new Set<string>();
  const selectedByPhase: { phase: TrailerPhase; candidate: TrailerCandidate }[] = [];
  let accumulatedMs = 0;

  let endOrder = Infinity;
  const canTake = (c: TrailerCandidate, maxBudgetMs: number): boolean => {
    if (c.lineIds.some(id => (lineOrderMap.get(id) ?? 0) >= endOrder)) return false;
    if (c.lineIds.some((id) => usedLineIds.has(id))) return false;
    const addMs = estimateClipBeatMs(c, false);
    // Always allow at least the first 2 clips even if individual WAVs are long, while respecting MAX_TRAILER_DURATION_MS
    if (selectedByPhase.length >= 2 && accumulatedMs + addMs > maxBudgetMs) return false;
    return accumulatedMs + addMs <= MAX_TRAILER_DURATION_MS;
  };

  const takeBest = (phase: TrailerPhase, filterFn: (c: TrailerCandidate) => boolean, maxBudgetMs: number): boolean => {
    const eligible = safePool
      .filter((c) => canTake(c, maxBudgetMs) && filterFn(c))
      .sort(
        (a, b) =>
          scoreCandidateForAngle(b, angle, phase, opts.penalizedLineIds) -
          scoreCandidateForAngle(a, angle, phase, opts.penalizedLineIds),
      );
    const winner = eligible[0];
    if (!winner) return false;
    for (const id of winner.lineIds) usedLineIds.add(id);
    selectedByPhase.push({ phase, candidate: winner });
    accumulatedMs += estimateClipBeatMs(winner, false);
    return true;
  };

  // 1. Cold-open Hook (~0–4.5s): avoid taking line 0 if a stronger mid-story hook exists (not a naive start trim!)
  const hasMidStoryCandidates = safePool.some((c) => c.storyPosition > 0.12);
  takeBest(
    "hook",
    (c) => (!hasMidStoryCandidates || c.storyPosition > 0.08) && c.speechDurationMs <= 6_500,
    targetDurationMs,
  ) || takeBest("hook", () => true, targetDurationMs);

  // 2. Cliffhanger (~40–45s closing beat): reserve a strong unresolved moment before filling the middle
  // Prefer a self-contained exchange after the hook, never a warning or a new question.
  const hook = selectedByPhase[0]?.candidate;
  const shortBrief = opts.bible?.params?.qualityBrief && targetDurationMs <= 35000;
  const exchange = shortBrief && hook && takeBest("peak", c =>
    c.spoilerRisk === "safe" && c.lineIds.length === 2 &&
    firstLineOrder(c) > firstLineOrder(hook) && !/[?…]\s*$/.test(c.previewText) &&
    accumulatedMs + estimateClipBeatMs(c, false) <= targetDurationMs, targetDurationMs);
  if (exchange) endOrder = firstLineOrder(selectedByPhase[1]!.candidate);
  else takeBest("cliffhanger", (c) => c.storyPosition >= 0.25, targetDurationMs);

  // 3. Setup (~3–12s): early story context (`storyPosition <= 0.38`)
  takeBest("setup", (c) => c.storyPosition <= 0.38, targetDurationMs);

  // 4. Emotional / Conflict Peak (~30–40s)
  takeBest("peak", (c) => c.storyPosition >= 0.2, targetDurationMs);

  // 5. Intrigue escalation (~12–30s): fill remaining time up to targetDurationMs (`~45s`) with highest-scoring distinct beats
  let guard = 0;
  while (accumulatedMs < targetDurationMs - 2_200 && guard < 14) {
    guard++;
    const added = takeBest("intrigue", () => true, targetDurationMs + 1_800);
    if (!added) break;
  }

  // Order clips coherently:
  // - Keep the cold-open `hook` first (`0–3s`);
  // - Sort all remaining story beats (`setup`, `intrigue`, `peak`, `cliffhanger`) in chronological story order
  //   so dialogue and events never imply false reverse causality!
  const hookItem = selectedByPhase.find((x) => x.phase === "hook") ?? null;
  const bodyItems = selectedByPhase
    .filter((x) => x !== hookItem)
    .sort((a, b) => firstLineOrder(a.candidate) - firstLineOrder(b.candidate));

  // Re-label final body beat as `cliffhanger` if body has >= 2 beats so phase labels match playback order cleanly
  const ordered = [...(hookItem ? [hookItem] : []), ...bodyItems];
  const clips: TrailerClipItem[] = ordered.map((item, idx) => {
    let phase: TrailerPhase = item.phase;
    if (idx === 0 && hookItem) phase = "hook";
    else if (idx === ordered.length - 1 && ordered.length >= 3) phase = "cliffhanger";
    else if (idx === 1 && ordered.length >= 4) phase = "setup";
    else if (idx === ordered.length - 2 && ordered.length >= 5) phase = "peak";
    else if (phase === "hook" || phase === "cliffhanger") phase = "intrigue";

    return candidateToClip(item.candidate, phase, idx > 0);
  });

  return {
    id: newId("tr"),
    title: opts.title?.trim() || defaultTrailerTitle(opts.analysis.language, angle),
    angle,
    targetDurationMs,
    format: "9:16",
    clips,
    excludedCandidateIds: [...excludedSet],
    createdAt: ts,
    updatedAt: ts,
  };
}

function defaultTrailerTitle(lang: Analysis["language"], angle: ShortsConceptAngle): string {
  const ru: Record<ShortsConceptAngle, string> = {
    main_trailer: "Shorts Трейлер (45 сек)",
    central_mystery: "Shorts: Главная загадка",
    character_conflict: "Shorts: Конфликт героев",
    emotional_moment: "Shorts: Эмоциональный пик",
    plot_twist_safe: "Shorts: Неожиданный поворот",
    high_stakes_danger: "Shorts: Опасная ситуация",
  };
  const en: Record<ShortsConceptAngle, string> = {
    main_trailer: "Shorts Trailer (45s)",
    central_mystery: "Shorts: Central Mystery",
    character_conflict: "Shorts: Character Conflict",
    emotional_moment: "Shorts: Emotional Peak",
    plot_twist_safe: "Shorts: Plot Twist",
    high_stakes_danger: "Shorts: High-Stakes Danger",
  };
  return lang === "ru" ? ru[angle] : en[angle];
}

export function candidateToClip(
  c: TrailerCandidate,
  phase: TrailerPhase,
  useFadeOnJump = true,
  spoilerOverrideConfirmed = false,
): TrailerClipItem {
  return {
    clipId: newId("clip"),
    candidateId: c.candidateId,
    phase,
    lineIds: [...c.lineIds],
    sceneIndex: c.sceneIndex,
    locationId: c.locationId,
    transition: useFadeOnJump ? "fade" : "cut",
    selectionReasons: [...c.selectionReasons],
    scores: { ...c.scores },
    spoilerRisk: c.spoilerRisk,
    spoilerReasons: [...c.spoilerReasons],
    ...(spoilerOverrideConfirmed ? { spoilerOverrideConfirmed: true } : {}),
  };
}

// ---------- Trailer Editor immutable mutations (Part 2.5) ----------

export function excludeTrailerClip(
  plan: ShortsTrailerPlan,
  clipId: string,
  now = () => new Date().toISOString(),
): ShortsTrailerPlan {
  const target = plan.clips.find((c) => c.clipId === clipId);
  if (!target) return plan;
  const excluded = new Set(plan.excludedCandidateIds);
  excluded.add(target.candidateId);
  for (const id of target.lineIds) excluded.add(id);
  return {
    ...plan,
    clips: plan.clips.filter((c) => c.clipId !== clipId),
    excludedCandidateIds: [...excluded],
    updatedAt: now(),
  };
}

export class SpoilerConfirmationRequiredError extends Error {
  constructor(public candidate: TrailerCandidate) {
    super("Candidate is flagged for potential spoilers and requires explicit user confirmation");
    this.name = "SpoilerConfirmationRequiredError";
  }
}

export function replaceTrailerClip(
  plan: ShortsTrailerPlan,
  clipId: string,
  replacement: TrailerCandidate,
  opts: { confirmSpoilerOverride?: boolean; now?: () => string } = {},
): ShortsTrailerPlan {
  if (replacement.spoilerRisk !== "safe" && !opts.confirmSpoilerOverride) {
    throw new SpoilerConfirmationRequiredError(replacement);
  }
  const now = opts.now ?? (() => new Date().toISOString());
  const clips = plan.clips.map((c, idx) =>
    c.clipId === clipId
      ? candidateToClip(replacement, c.phase, idx > 0, replacement.spoilerRisk !== "safe")
      : c,
  );
  return {
    ...plan,
    clips,
    updatedAt: now(),
  };
}

export function appendTrailerCandidate(
  plan: ShortsTrailerPlan,
  candidate: TrailerCandidate,
  phase: TrailerPhase = "intrigue",
  opts: { confirmSpoilerOverride?: boolean; now?: () => string } = {},
): ShortsTrailerPlan {
  if (candidate.spoilerRisk !== "safe" && !opts.confirmSpoilerOverride) {
    throw new SpoilerConfirmationRequiredError(candidate);
  }
  const now = opts.now ?? (() => new Date().toISOString());
  const nextClip = candidateToClip(candidate, phase, plan.clips.length > 0, candidate.spoilerRisk !== "safe");
  return {
    ...plan,
    clips: [...plan.clips, nextClip],
    excludedCandidateIds: plan.excludedCandidateIds.filter(
      (id) => id !== candidate.candidateId && !candidate.lineIds.includes(id),
    ),
    updatedAt: now(),
  };
}

export function reorderTrailerClips(
  plan: ShortsTrailerPlan,
  fromIndex: number,
  toIndex: number,
  now = () => new Date().toISOString(),
): ShortsTrailerPlan {
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= plan.clips.length ||
    toIndex >= plan.clips.length ||
    fromIndex === toIndex
  ) {
    return plan;
  }
  const next = [...plan.clips];
  const [moved] = next.splice(fromIndex, 1);
  if (!moved) return plan;
  next.splice(toIndex, 0, moved);
  return {
    ...plan,
    clips: next.map((c, idx) => ({ ...c, transition: idx === 0 ? "cut" : c.transition })),
    updatedAt: now(),
  };
}

// ---------- Direct integration with VideoTimeline, Canvas Compositor, SRT & MP4 Exporter (Part 2.4 & Part 8) ----------

export interface BuildTrailerTimelineOptions {
  project: ProjectData;
  analysis: Analysis | null;
  plan: ShortsTrailerPlan;
  audioManifest?: AudioManifest | null;
  backgroundManifest?: BackgroundManifest | null;
  audioFileExists?: Record<string, boolean>;
  lineAudioStatuses?: Record<string, LineAudioStatus>;
  backgroundFileExists?: Record<string, boolean>;
  characterImageHasAlpha?: Record<string, boolean>;
}

/**
 * Compiles a `ShortsTrailerPlan` into a standard `9:16` (`1080×1920`) `VideoTimeline`
 * referencing the project's existing WAV files, backgrounds, and character assets.
 *
 * This allows 100% reuse of:
 * - `computeFrameLayout` & `renderVideoFrame` (Canvas compositor);
 * - `generateSrt` (dedicated Shorts `.srt` subtitles);
 * - `exportProjectVideo` + Rust FFmpeg (`video_export_mp4`) without touching `analysis.json`!
 */
export function buildTrailerVideoTimeline(opts: BuildTrailerTimelineOptions): VideoTimeline {
  const format = "9:16" as const;
  const { width, height } = VIDEO_RESOLUTIONS[format];
  const fps = VIDEO_FPS;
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
  const lineById = new Map(analysis.lines.map((l) => [l.id, l]));
  const charById = new Map(analysis.characters.map((c) => [c.id, c]));
  const locById = new Map(analysis.locations.map((l) => [l.id, l]));
  const projCharById = new Map(opts.project.characters.map((c) => [c.id, c]));

  // Resolve valid clips whose lines exist in analysis
  const validClips = opts.plan.clips
    .map((clip) => ({
      clip,
      lines: clip.lineIds.map((id) => lineById.get(id)).filter((l): l is NonNullable<typeof l> => Boolean(l)),
    }))
    .filter((x) => x.lines.length > 0);

  if (validClips.length === 0) {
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

  // A location can recur. Resolve by unique source line, never by location or clip order.
  const source = buildVideoTimeline(opts);
  const origins = new Map<string, { scene: TimelineSceneItem; line: TimelineLineItem }>();
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  for (const line of analysis.lines) {
    if (seen.has(line.id)) ambiguous.add(line.id);
    seen.add(line.id);
  }
  for (const scene of source.scenes) {
    if (!scene.locationId || scene.lines.some(l => ambiguous.has(l.lineId))) continue;
    for (const line of scene.lines) origins.set(line.lineId, { scene, line });
  }

  const scenes: TimelineSceneItem[] = [];
  const allLines: TimelineLineItem[] = [];
  const sampleRateSet = new Set<number>();
  const seenLocations = new Set<string>();

  let missingAudioCount = 0;
  let staleAudioCount = 0;
  const missingBgLocations = new Map<string, string>();
  const mismatchBgLocations = new Map<string, string>();
  const charsWithoutImage = new Map<string, string>();
  const charsOpaqueBg = new Map<string, string>();

  let cursorMs = 0;
  let globalLineIndex = 0;

  for (let ci = 0; ci < validClips.length; ci++) {
    const { clip, lines } = validClips[ci]!;
    const locId = lines[0]!.locationId || clip.locationId;
    const loc = locById.get(locId);
    const locName = loc?.name ?? locId;

    const bgEntry = opts.backgroundManifest?.locations[locId];
    const bgExists = opts.backgroundFileExists
      ? Boolean(opts.backgroundFileExists[locId])
      : Boolean(bgEntry?.active);
    const bgStatus = inspectBackgroundStatus(bgEntry, format, bgExists);

    if (bgStatus === "missing") {
      missingBgLocations.set(locId, locName);
    } else if (bgStatus === "format_mismatch") {
      mismatchBgLocations.set(locId, locName);
    }

    const sceneStartMs = cursorMs;
    const sceneLines: TimelineLineItem[] = [];
    const sceneCharIds: string[] = [];
    const seenSceneChars = new Set<string>();

    // Always include active clip speakers first, plus up to 1 co-present scene listener for rich visual staging
    for (const line of lines) {
      const sp = line.speakerId ? charById.get(line.speakerId) : undefined;
      if (sp && sp.kind !== "narrator" && !seenSceneChars.has(sp.id)) {
        seenSceneChars.add(sp.id);
        sceneCharIds.push(sp.id);
      }
    }
    // Mixed or incomplete clips keep just their explicit speakers.
    const first = origins.get(lines[0]!.id)?.scene;
    const sourceScene = first && lines.length === clip.lineIds.length &&
      lines.every(l => origins.get(l.id)?.scene === first) ? first : undefined;
    for (const coCharId of sourceScene?.characterIds ?? []) {
      if (sceneCharIds.length >= 2) break;
      if (!seenSceneChars.has(coCharId)) {
        seenSceneChars.add(coCharId);
        sceneCharIds.push(coCharId);
      }
    }

    for (const charId of sceneCharIds) {
      const sp = charById.get(charId);
      if (!sp) continue;
      const projChar = sp.imageCharacterId ? projCharById.get(sp.imageCharacterId) : undefined;
      if (!projChar) {
        charsWithoutImage.set(sp.id, sp.name);
      } else {
        const alphaKnown = opts.characterImageHasAlpha?.[projChar.id];
        const isOpaque = alphaKnown === false || (alphaKnown === undefined && projChar.image.mime === "image/jpeg");
        if (isOpaque) charsOpaqueBg.set(sp.id, sp.name);
      }
    }

    for (let li = 0; li < lines.length; li++) {
      const line = lines[li]!;
      const speaker = line.speakerId ? charById.get(line.speakerId) : undefined;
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
        audioDurationMs = Math.max(900, Math.round(estimateDurationSec(line.text, analysis.language) * 1000));
      }

      const isLastInClip = li === lines.length - 1;
      const isLastInTrailer = ci === validClips.length - 1 && isLastInClip;
      const pauseAfterMs = isLastInTrailer
        ? 0
        : isLastInClip
          ? TRAILER_CLIP_TRANSITION_PAUSE_MS
          : TRAILER_INTER_LINE_PAUSE_MS;

      const startMs = cursorMs;
      const speechEndMs = startMs + audioDurationMs;
      const endMs = speechEndMs + pauseAfterMs;
      cursorMs = endMs;

      const original = origins.get(line.id);
      const item: TimelineLineItem = {
        sourceOpening: original && sourceScene ? {
          offsetMs: original.line.startMs - sourceScene.startMs,
          // Timeline display rounds tiny WAVs up to 100 ms. Never outlive the actual PCM.
          durationMs: Math.min(sourceScene.lines[0]!.audioDurationMs,
            Math.round((opts.audioManifest?.lines[sourceScene.lines[0]!.lineId]?.durationSec ?? 0) * 1000)),
        } : null,
        lineIndex: globalLineIndex++,
        sceneIndex: ci,
        lineId: line.id,
        speakerId: line.speakerId,
        speakerName: speaker?.name ?? null,
        text: line.text,
        emotion: line.emotion,
        locationId: locId,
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

    const firstUse = !seenLocations.has(locId);
    seenLocations.add(locId);
    const sceneEndMs = cursorMs;

    scenes.push({
      sceneIndex: ci,
      locationId: locId,
      locationName: locName,
      backgroundFile: bgStatus === "missing" ? null : (bgEntry?.active?.file ?? null),
      backgroundAspectRatio: bgStatus === "missing" ? null : (bgEntry?.active?.aspectRatio ?? null),
      firstUse,
      transition: ci === 0 ? "cut" : clip.transition,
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
    readyForExport: !issues.some((i) => i.severity === "blocker"),
  };
}
