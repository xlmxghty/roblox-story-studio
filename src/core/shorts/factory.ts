import type { Analysis } from "../analysis/types";
import type { AudioManifest } from "../audio/types";
import type { BackgroundManifest } from "../backgrounds/types";
import type { ChapterManifest } from "../chapters/types";
import type { StoryBible } from "../generator/types";
import { analyzeTrailerCandidates } from "./analyzer";
import { assembleShortsTrailer, DEFAULT_TRAILER_TARGET_MS } from "./assembler";
import type { ShortsConceptAngle, ShortsManifest, ShortsTrailerPlan } from "./types";

export const SHORTS_FACTORY_ANGLES: readonly ShortsConceptAngle[] = [
  "central_mystery",
  "character_conflict",
  "emotional_moment",
  "plot_twist_safe",
  "high_stakes_danger",
] as const;

export function computePlanLineOverlap(a: ShortsTrailerPlan, b: ShortsTrailerPlan): number {
  const setA = new Set(a.clips.flatMap((c) => c.lineIds));
  const setB = new Set(b.clips.flatMap((c) => c.lineIds));
  if (setA.size === 0 || setB.size === 0) return 0;
  let shared = 0;
  for (const id of setA) {
    if (setB.has(id)) shared++;
  }
  return shared / Math.min(setA.size, setB.size);
}

export interface GenerateShortsFactoryOptions {
  analysis: Analysis;
  audioManifest?: AudioManifest | null;
  backgroundManifest?: BackgroundManifest | null;
  audioFileExists?: Record<string, boolean>;
  bible?: StoryBible | null;
  chapterManifest?: ChapterManifest | null;
  angles?: readonly ShortsConceptAngle[];
  targetDurationMs?: number;
  now?: () => string;
}

/**
 * V4.5 Shorts Factory: generates up to 5 distinct 45-second `9:16` Shorts concepts from one story
 * (`central_mystery`, `character_conflict`, `emotional_moment`, `plot_twist_safe`, `high_stakes_danger`).
 *
 * Tracks already-selected lines across concepts and penalizes reuse so long stories yield
 * genuinely independent Shorts compositions rather than near-identical cuts.
 */
export function generateShortsFactoryConcepts(opts: GenerateShortsFactoryOptions): ShortsTrailerPlan[] {
  const now = opts.now ?? (() => new Date().toISOString());
  const angles = opts.angles ?? SHORTS_FACTORY_ANGLES;
  const candidates = analyzeTrailerCandidates({
    analysis: opts.analysis,
    audioManifest: opts.audioManifest,
    backgroundManifest: opts.backgroundManifest,
    audioFileExists: opts.audioFileExists,
    bible: opts.bible,
    chapterManifest: opts.chapterManifest,
  });

  if (candidates.length === 0) return [];

  const plans: ShortsTrailerPlan[] = [];
  const cumulativeUsedLines = new Set<string>();

  for (const angle of angles) {
    const plan = assembleShortsTrailer({
      ...opts,
      angle,
      targetDurationMs: opts.targetDurationMs ?? DEFAULT_TRAILER_TARGET_MS,
      penalizedLineIds: cumulativeUsedLines,
      candidates,
      now,
    });
    if (plan.clips.length === 0) continue;

    let maxOverlap = 0;
    for (const prev of plans) {
      maxOverlap = Math.max(maxOverlap, computePlanLineOverlap(prev, plan));
    }
    // Skip emitting near-duplicate plans (> 80% identical lines) on tiny 2-3 line stories
    if (plans.length > 0 && maxOverlap > 0.85) {
      continue;
    }

    const enriched: ShortsTrailerPlan = {
      ...plan,
      overlapRatio: Math.round(maxOverlap * 100) / 100,
    };
    plans.push(enriched);
    for (const clip of enriched.clips) {
      for (const lid of clip.lineIds) cumulativeUsedLines.add(lid);
    }
  }

  return plans;
}

export function createDefaultShortsManifest(now = () => new Date().toISOString()): ShortsManifest {
  return {
    version: 1,
    activePlanId: null,
    plans: [],
    updatedAt: now(),
  };
}
