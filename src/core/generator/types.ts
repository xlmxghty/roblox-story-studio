import type { Emotion, LineKind, Transition } from "../analysis/types";
import type { ContentMode, Lang, VideoFormat } from "../types";

export type StoryGenre = "drama" | "horror" | "comedy" | "romance" | "mystery" | "adventure" | "fantasy" | "custom";

export type StoryLengthMode = "standard" | "long_20m" | "long_40m";

export type ChapterArcRole =
  | "ch4_1_intro_hook"
  | "ch4_2_rising_conflict"
  | "ch4_3_complications_twists"
  | "ch4_4_climax_resolution"
  | "ch8_1_world_intro"
  | "ch8_2_conflict_start"
  | "ch8_3_first_consequences"
  | "ch8_4_new_obstacles"
  | "ch8_5_converging_subplots"
  | "ch8_6_major_twist"
  | "ch8_7_pre_climax"
  | "ch8_8_climax_finale";

export interface KeyStoryItem {
  name: string;
  description: string;
  holderOrLocation: string;
}

export interface ChapterPlanItem {
  /** 1-based chapter index (1..4 for 20 min, 1..8 for 40 min). */
  index: number;
  role: ChapterArcRole;
  title: string;
  summary: string;
  keyEvents: string[];
  conflictFocus: string;
  /** Explicit forward plot movement required in this chapter (anti-padding guard). */
  newPlotProgress: string;
  /** 1-based scene indices from StoryBible.scenes belonging to this chapter. */
  sceneIndices: number[];
  targetDurationSec: number;
  targetWords: number;
}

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
  qualityBrief?: string;
  notes?: string;
  /** V4 content generation mode (`standard` by default; `long_20m` = 4 chapters, `long_40m` = 8 chapters). */
  contentMode?: StoryLengthMode;
}

export interface BibleCharacter {
  name: string;
  aliases: string[];
  role: string;
  traits: string;
  relationships: string;
  speechStyle: string;
  /** Optional extended V4 Story Bible fields for long-form consistency. */
  motivation?: string;
  secrets?: string;
  knownInfo?: string;
  currentGoal?: string;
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
  /** Extended V4 Story Bible metadata for 20-min and 40-min multi-chapter stories. */
  contentMode?: ContentMode;
  worldDescription?: string;
  centralConflict?: string;
  climaxSummary?: string;
  resolutionSummary?: string;
  initialItems?: KeyStoryItem[];
  chapters?: ChapterPlanItem[];
}

export type GenerationStatus = "planned" | "in_progress" | "completed" | "failed" | "cancelled";

/** Persisted in script/story-bible.json alongside script/analysis.json to allow checkpoint/resume and scene rewrites. */
export interface StoryBibleState {
  provider?: "chatgpt" | "gemini";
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
  /** 1-based planned scene index (`ScenePlanItem.index`) when returned by Gemini. */
  sceneIndex?: number;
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
  /** True when at least one line in the response provided `sceneIndex` (non-legacy indexed response). */
  hasSceneIndices?: boolean;
  /** Valid planned scene indices covered by the response. */
  coveredSceneIndices?: number[];
  /** Expected planned scene indices missing from an indexed response. */
  missingSceneIndices?: number[];
}
