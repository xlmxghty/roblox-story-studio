import type { ChapterArcRole, ChapterPlanItem, KeyStoryItem, StoryLengthMode } from "../generator/types";

export type ChapterGenerationStatus = "pending" | "generating" | "completed" | "failed";

export interface TimelineLogEntry {
  chapterIndex: number;
  title: string;
  summary: string;
}

/**
 * Persistent living Story Bible memory accumulated chapter by chapter across 20-min (4 ch)
 * and 40-min (8 ch) stories so characters never forget past events, secrets, items, or relationships.
 */
export interface StoryWorldMemory {
  worldDescription: string;
  centralConflict: string;
  /** Map of character name -> current motivation & goal. */
  characterMotivations: Record<string, string>;
  /** Map of character name -> hidden secret(s). */
  characterSecrets: Record<string, string>;
  /** Map of character name -> facts currently known by that character. */
  characterKnowledge: Record<string, string[]>;
  /** Map of pair/character label -> current relationship status. */
  relationshipState: Record<string, string>;
  /** Chronological list of important events that have already occurred (anti-repetition guard). */
  occurredEvents: string[];
  /** Active unresolved subplots & mysteries that upcoming chapters must carry forward. */
  openPlotThreads: string[];
  /** Already resolved plot questions (must NOT be re-explained as new discoveries). */
  resolvedPlotThreads: string[];
  /** Important story objects and who holds them or where they are located. */
  keyItems: KeyStoryItem[];
  /** Current active objectives of the characters entering the next chapter. */
  currentGoals: string[];
  /** Chapter-by-chapter chronological log. */
  timelineLog: TimelineLogEntry[];
}

/** Structured memory delta returned by Gemini at the end of each generated chapter. */
export interface ChapterMemoryDelta {
  chapterSummary: string;
  newEvents: string[];
  newlyResolvedThreads: string[];
  newOpenThreads: string[];
  knowledgeUpdates: { character: string; learned: string }[];
  relationshipUpdates: { characters: string; state: string }[];
  itemUpdates: KeyStoryItem[];
  nextGoals: string[];
}

export interface ChapterProductionItem {
  /** 1-based chapter index. */
  index: number;
  role: ChapterArcRole;
  title: string;
  summary: string;
  keyEvents: string[];
  conflictFocus: string;
  newPlotProgress: string;
  sceneIndices: number[];
  targetDurationSec: number;
  targetWords: number;
  status: ChapterGenerationStatus;
  /** Exact ordered `AnalysisLine.id`s belonging to this chapter in `analysis.json`. */
  lineIds: string[];
  wordCount: number;
  estimatedSpeechSec: number;
  /**
   * Immutable snapshot of `StoryWorldMemory` immediately BEFORE this chapter was generated.
   * Allows surgical single-chapter regeneration with exact pre-chapter continuity.
   */
  memoryBefore?: StoryWorldMemory;
  /** Snapshot of `StoryWorldMemory` right AFTER this chapter finished. */
  memoryAfter?: StoryWorldMemory;
  lastError?: string;
  generatedAt?: string;
}

/**
 * Stored atomically in `<project>/script/chapters-manifest.json` (with `.bak` backup).
 * Completely optional — absent on standard short stories so old projects stay 100% compatible.
 */
export interface ChapterManifest {
  version: 1;
  mode: "long_20m" | "long_40m";
  targetDurationSec: number;
  targetWordRange: [number, number];
  chapters: ChapterProductionItem[];
  /** Current cumulative living Story Bible memory after the latest completed chapter. */
  worldMemory: StoryWorldMemory;
  createdAt: string;
  updatedAt: string;
}

export interface ChapterAudioStat {
  chapterIndex: number;
  totalVoicedTargets: number;
  readyWavCount: number;
  staleWavCount: number;
  missingWavCount: number;
  actualWavDurationSec: number;
  estimatedRemainingSec: number;
  /** `actualWavDurationSec` for ready/stale WAVs + `estimatedRemainingSec` for unvoiced lines. */
  effectiveDurationSec: number;
  isFullyVoiced: boolean;
}

export type ChapterIntegrityCode =
  | "script_hash_mismatch"
  | "missing_analysis"
  | "orphan_chapter_line"
  | "duplicate_chapter_line"
  | "unassigned_analysis_line"
  | "missing_wav_file"
  | "interrupted_chapter";

export interface ChapterIntegrityIssue {
  code: ChapterIntegrityCode;
  severity: "warning" | "error";
  chapterIndex?: number;
  detail: string;
}

export interface ChapterIntegrityReport {
  healthy: boolean;
  totalChapters: number;
  completedChapters: number;
  totalWords: number;
  totalEffectiveDurationSec: number;
  targetDurationSec: number;
  issues: ChapterIntegrityIssue[];
}

export type { ChapterPlanItem, StoryLengthMode };
