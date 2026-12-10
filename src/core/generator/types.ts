import type { Emotion, LineKind, Transition } from "../analysis/types";
import type { Lang, VideoFormat } from "../types";

export type StoryGenre = "drama" | "horror" | "comedy" | "romance" | "mystery" | "adventure" | "fantasy" | "custom";

export interface StoryGenerationParams {
  /** User's story idea or brief premise. */
  idea: string;
  genre: StoryGenre;
  /** Optional custom genre label when genre === "custom" or extra sub-genre note. */
  customGenre?: string;
  language: Lang;
  format: VideoFormat;
  /** Target total video duration in seconds (e.g. 60, 180, 360, 600). */
  targetDurationSec: number;
  /** Desired number of named characters (excluding optional narrator). */
  characterCount: number;
  /** Narrator is disabled by default; only generated when explicitly requested. */
  includeNarrator?: boolean;
  /** Extra user preferences (tone, age rating, specific plot twists, etc.). */
  notes?: string;
}

export interface BibleCharacter {
  name: string;
  aliases: string[];
  role: string;
  traits: string;
  relationships: string;
  speechStyle: string;
}

export interface BibleLocation {
  name: string;
  description: string;
}

export interface ScenePlanItem {
  /** 1-based scene index in the story outline. */
  index: number;
  title: string;
  location: string;
  participants: string[];
  summary: string;
  transition: Transition;
  /** Planned speech duration for this scene in seconds. */
  targetDurationSec: number;
}

export interface StoryBible {
  version: 1;
  title: string;
  synopsis: string;
  params: StoryGenerationParams;
  characters: BibleCharacter[];
  locations: BibleLocation[];
  scenes: ScenePlanItem[];
}

export type GenerationStatus = "planned" | "in_progress" | "completed" | "failed" | "cancelled";

/** Persisted in script/story-bible.json alongside script/analysis.json to allow checkpoint/resume and scene rewrites. */
export interface StoryBibleState {
  version: 1;
  bible: StoryBible;
  model: string;
  status: GenerationStatus;
  /** 1-based scene indices already generated and written to analysis.json. */
  completedScenes: number[];
  /** Rolling summary of events accumulated after each generated batch. */
  rollingSummary: string[];
  /**
   * Map of AnalysisLine.id -> deterministic content fingerprint of the last AI-generated version.
   * Stored here (outside analysis.json) so AnalysisLine stays strictly schema-compliant while
   * allowing reliable detection of user edits even when origin remains "ai".
   */
  aiLineSnapshots?: Record<string, string>;
  lastError?: string;
  updatedAt: string;
}

export interface RawGeneratedLine {
  kind: LineKind;
  speaker: string | null;
  text: string;
  emotion: Emotion | string;
  intonation: string;
  action: string;
  location: string;
  transition: Transition;
}

export interface RawGeneratedSceneBatch {
  lines: RawGeneratedLine[];
  stateUpdate: string[];
}
