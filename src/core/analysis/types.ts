import type { Lang } from "../types";

export const EMOTIONS = ["neutral", "happy", "sad", "angry", "surprised", "scared", "excited", "thoughtful"] as const;
export type Emotion = (typeof EMOTIONS)[number];

export type AnalysisMethod = "rules-a" | "rules-b" | "gemini" | "gemini-generated";
export type LineKind = "dialogue" | "narration";
export type Transition = "cut" | "fade";
export type Origin = "rule" | "ai" | "manual";

export type ReviewReason =
  | "unknown_speaker" // speaker could not be determined
  | "pronoun" // only a pronoun (he/she/он/она) points at the speaker
  | "not_in_source" // AI line text was not found in the story
  | "low_confidence" // AI reported low confidence
  | "rare_name"; // a speaker name that occurs only once

export interface AnalysisCharacter {
  id: string;
  name: string;
  aliases: string[];
  kind: "character" | "narrator";
  /** id of the project character (uploaded image) this story character is mapped to. */
  imageCharacterId: string | null;
}

export interface AnalysisLocation {
  id: string;
  name: string;
  /** Visual description of the background (used by background generation in a later stage). */
  description: string;
}

export interface AnalysisLine {
  id: string;
  kind: LineKind;
  speakerId: string | null;
  text: string;
  emotion: Emotion;
  intonation: string;
  action: string;
  locationId: string;
  /** Transition used when this line starts a new scene. */
  transition: Transition;
  /** Explicit scene boundary (e.g. a repeated scene marker in the same location). */
  sceneBreak?: boolean;
  /** Narration is not voiced unless the user includes it. */
  included: boolean;
  needsReview: boolean;
  reviewReason: ReviewReason | null;
  origin: Origin;
}

export interface Analysis {
  provider?: "chatgpt" | "gemini";
  version: 1;
  method: AnalysisMethod;
  model?: string;
  language: Lang;
  basedOnScriptSha256: string;
  createdAt: string;
  updatedAt: string;
  characters: AnalysisCharacter[];
  locations: AnalysisLocation[];
  lines: AnalysisLine[];
}

export interface AnalysisSummary {
  file: string;
  method: AnalysisMethod;
  basedOnScriptSha256: string;
  updatedAt: string;
  lineCount: number;
  needsReviewCount: number;
}

export function newId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}
