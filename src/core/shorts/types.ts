import type { Emotion, Transition } from "../analysis/types";

/** 5 narrative beats of a 45-second YouTube Shorts trailer. */
export type TrailerPhase = "hook" | "setup" | "intrigue" | "peak" | "cliffhanger";

/** 6 spoiler categories guarded by the V4.1 Spoiler Protection engine. */
export type SpoilerCategory =
  | "ending_zone"
  | "mystery_reveal"
  | "hidden_culprit"
  | "conflict_outcome"
  | "final_confession"
  | "resolution_explanation";

export type SpoilerRisk = "safe" | "warning" | "blocked";

/** 9 narrative & visual scoring dimensions (`0..100` each) evaluated in full story context. */
export interface TrailerScoreDimensions {
  tension: number;
  conflict: number;
  emotion: number;
  mystery: number;
  surprise: number;
  lineInterest: number;
  visualPotential: number;
  hookStrength: number;
  curiosityPull: number;
}

/** 5 distinct narrative angles supported by V4.5 Shorts Factory. */
export type ShortsConceptAngle =
  | "main_trailer"
  | "central_mystery"
  | "character_conflict"
  | "emotional_moment"
  | "plot_twist_safe"
  | "high_stakes_danger";

export interface TrailerCandidate {
  /** Primary anchor line ID (or beat ID `beat_<firstLineId>`). */
  candidateId: string;
  /** Ordered line IDs from `analysis.lines` included in this candidate beat (1–2 consecutive lines in same scene). */
  lineIds: string[];
  sceneIndex: number;
  locationId: string;
  locationName: string;
  speakerIds: string[];
  speakerNames: string[];
  previewText: string;
  dominantEmotion: Emotion;
  /** Normalized position in the full story (`0.0` = start, `1.0` = ending). */
  storyPosition: number;
  /** Duration of spoken audio (from real WAV when available, or speech estimate fallback) in integer ms. */
  speechDurationMs: number;
  hasRealWav: boolean;
  scores: TrailerScoreDimensions;
  compositeScore: number;
  recommendedPhase: TrailerPhase;
  selectionReasons: string[];
  spoilerRisk: SpoilerRisk;
  spoilerScore: number;
  spoilerReasons: SpoilerCategory[];
}

export interface TrailerClipItem {
  clipId: string;
  candidateId: string;
  phase: TrailerPhase;
  /** Ordered line IDs from `analysis.lines` (chronological within the beat). */
  lineIds: string[];
  sceneIndex: number;
  locationId: string;
  transition: Transition;
  selectionReasons: string[];
  scores: TrailerScoreDimensions;
  spoilerRisk: SpoilerRisk;
  spoilerReasons: SpoilerCategory[];
  /** True only when the user explicitly confirmed including a warning/blocked spoiler fragment. */
  spoilerOverrideConfirmed?: boolean;
}

export interface ShortsTrailerPlan {
  id: string;
  title: string;
  angle: ShortsConceptAngle;
  /** Target trailer duration in ms (default: 45_000 ms). */
  targetDurationMs: number;
  /** Always `"9:16"` (`1080×1920`) for YouTube Shorts. */
  format: "9:16";
  clips: TrailerClipItem[];
  /** Line IDs or candidate IDs manually excluded by the user so rebuild respects user choices. */
  excludedCandidateIds: string[];
  /** Fraction of lines shared with sibling Shorts Factory concepts (`0..1`). */
  overlapRatio?: number;
  createdAt: string;
  updatedAt: string;
}

/**
 * Stored atomically in `<project>/shorts/manifest.json` (with `.bak` backup).
 * Never mutates `analysis.json`, `story.txt`, or the main project timeline.
 */
export interface ShortsManifest {
  version: 1;
  activePlanId: string | null;
  plans: ShortsTrailerPlan[];
  updatedAt: string;
}
