import { buildScenes, totalDuration } from "../analysis/scenes";
import type { Analysis } from "../analysis/types";
import type { Lang } from "../types";

/** Speaking rate aligned with src/core/analysis/text.ts. */
const WORDS_PER_SEC: Record<Lang, number> = { en: 2.7, ru: 2.3 };

/** Speech typically occupies ~82% of a story video; the rest is transitions, beats, and SFX/BGM. */
const SPEECH_FILL_RATIO = 0.82;
const AVG_WORDS_PER_LINE = 10;
const PAUSE_PER_LINE_SEC = 0.35;

export interface PacingBudget {
  targetDurationSec: number;
  targetSpeechSec: number;
  recommendedScenes: number;
  targetWords: number;
  targetLines: number;
  wordsPerScene: number;
  linesPerScene: number;
}

/** Calculates scene count, line count, and word budget for a target duration. */
export function computePacingBudget(targetDurationSec: number, lang: Lang): PacingBudget {
  const clamped = Math.max(30, Math.min(3600, Math.round(targetDurationSec)));
  const targetSpeechSec = Math.round(clamped * SPEECH_FILL_RATIO);

  // Roughly 1 scene per 35-45s, minimum 2 scenes, maximum 24 for standard stories (up to 48 for 20m/40m long stories).
  const sceneCap = clamped > 900 ? 48 : 24;
  const recommendedScenes = Math.max(2, Math.min(sceneCap, Math.round(clamped / 38)));

  const secPerLine = AVG_WORDS_PER_LINE / WORDS_PER_SEC[lang] + PAUSE_PER_LINE_SEC;
  const targetLines = Math.max(recommendedScenes * 3, Math.round(targetSpeechSec / secPerLine));
  const targetWords = Math.max(targetLines * 5, Math.round(targetSpeechSec * WORDS_PER_SEC[lang] * 0.9));

  return {
    targetDurationSec: clamped,
    targetSpeechSec,
    recommendedScenes,
    targetWords,
    targetLines,
    wordsPerScene: Math.max(25, Math.round(targetWords / recommendedScenes)),
    linesPerScene: Math.max(3, Math.round(targetLines / recommendedScenes)),
  };
}

export interface BatchPacingTarget {
  targetWords: number;
  minLines: number;
  maxLines: number;
  adjustmentNote: string | null;
}

/**
 * Computes the word/line target for the next batch of scenes, adapting if earlier batches
 * ran significantly shorter or longer than planned (outside ±20%).
 */
export function computeBatchTarget(opts: {
  lang: Lang;
  targetTotalSec: number;
  generatedDurationSec: number;
  completedSceneCount: number;
  batchSceneCount: number;
  totalSceneCount: number;
}): BatchPacingTarget {
  const remainingScenes = Math.max(1, opts.totalSceneCount - opts.completedSceneCount);
  const targetSpeechTotal = opts.targetTotalSec * SPEECH_FILL_RATIO;
  const remainingSpeechSec = Math.max(opts.batchSceneCount * 12, targetSpeechTotal - opts.generatedDurationSec);
  const batchShare = Math.min(1, opts.batchSceneCount / remainingScenes);
  const batchSpeechSec = remainingSpeechSec * batchShare;

  const secPerLine = AVG_WORDS_PER_LINE / WORDS_PER_SEC[opts.lang] + PAUSE_PER_LINE_SEC;
  const targetLines = Math.max(opts.batchSceneCount * 3, Math.min(48, Math.round(batchSpeechSec / secPerLine)));
  const targetWords = Math.max(targetLines * 5, Math.round(batchSpeechSec * WORDS_PER_SEC[opts.lang] * 0.9));

  let adjustmentNote: string | null = null;
  if (opts.completedSceneCount > 0) {
    const expectedSoFar = (targetSpeechTotal * opts.completedSceneCount) / opts.totalSceneCount;
    const ratio = expectedSoFar > 0 ? opts.generatedDurationSec / expectedSoFar : 1;
    if (ratio < 0.8) {
      adjustmentNote =
        opts.lang === "ru"
          ? "Предыдущие сцены получились короче плана: раскрой диалоги чуть подробнее, чтобы попасть в целевую длительность."
          : "Earlier scenes ran shorter than planned: expand dialogue slightly to stay on target duration.";
    } else if (ratio > 1.2) {
      adjustmentNote =
        opts.lang === "ru"
          ? "Предыдущие сцены получились длиннее плана: сделай диалоги компактнее и динамичнее."
          : "Earlier scenes ran longer than planned: keep dialogue tighter and more concise.";
    }
  }

  return {
    targetWords,
    minLines: Math.max(opts.batchSceneCount * 2, Math.round(targetLines * 0.8)),
    maxLines: Math.min(55, Math.max(opts.batchSceneCount * 4, Math.round(targetLines * 1.2))),
    adjustmentNote,
  };
}

export interface DurationCheck {
  estimatedSpeechSec: number;
  targetDurationSec: number;
  targetSpeechSec: number;
  /** Estimated / targetSpeechSec. 1.0 = exact match. */
  ratio: number;
  withinTolerance: boolean;
}

export function evaluateDurationMatch(analysis: Analysis, targetDurationSec: number): DurationCheck {
  const estimatedSpeechSec = totalDuration(buildScenes(analysis));
  const targetSpeechSec = Math.round(targetDurationSec * SPEECH_FILL_RATIO);
  const ratio = targetSpeechSec > 0 ? Math.round((estimatedSpeechSec / targetSpeechSec) * 100) / 100 : 0;
  return {
    estimatedSpeechSec,
    targetDurationSec,
    targetSpeechSec,
    ratio,
    withinTolerance: ratio >= 0.75 && ratio <= 1.25,
  };
}

export interface LongStoryBudget {
  mode: "long_20m" | "long_40m";
  targetDurationSec: number;
  targetSpeechSec: number;
  chapterCount: 4 | 8;
  scenesPerChapter: number;
  totalScenes: number;
  targetWordRange: [number, number];
  targetWords: number;
  wordsPerChapter: number;
  linesPerChapter: number;
}

/**
 * Computes chapter, scene, line, and word budgets for V4 20-minute (4 chapters, 2400–3000 words)
 * and 40-minute (8 chapters, 4800–6000 words) long-form stories.
 */
export function computeLongStoryBudget(mode: "long_20m" | "long_40m", lang: Lang): LongStoryBudget {
  const is40 = mode === "long_40m";
  const targetDurationSec = is40 ? 2400 : 1200;
  const targetSpeechSec = Math.round(targetDurationSec * SPEECH_FILL_RATIO);
  const chapterCount: 4 | 8 = is40 ? 8 : 4;
  const scenesPerChapter = 4;
  const totalScenes = chapterCount * scenesPerChapter;
  const targetWordRange: [number, number] = is40 ? [4800, 6000] : [2400, 3000];
  const baseWords = is40 ? (lang === "ru" ? 5200 : 5600) : lang === "ru" ? 2600 : 2800;
  const wordsPerChapter = Math.round(baseWords / chapterCount);
  const linesPerChapter = Math.max(40, Math.round(wordsPerChapter / 11));

  return {
    mode,
    targetDurationSec,
    targetSpeechSec,
    chapterCount,
    scenesPerChapter,
    totalScenes,
    targetWordRange,
    targetWords: baseWords,
    wordsPerChapter,
    linesPerChapter,
  };
}

/**
 * Computes adaptive word/line target for a single chapter `chapterIndex` (1-based),
 * calibrating against actual WAV / speech duration accumulated in earlier chapters
 * without allowing artificial filler padding.
 */
export function computeChapterPacingTarget(opts: {
  mode: "long_20m" | "long_40m";
  lang: Lang;
  completedChapterCount: number;
  accumulatedDurationSec: number;
}): BatchPacingTarget {
  const budget = computeLongStoryBudget(opts.mode, opts.lang);
  const remainingChapters = Math.max(1, budget.chapterCount - opts.completedChapterCount);
  const remainingDurationSec = Math.max(
    remainingChapters * 180,
    budget.targetDurationSec - opts.accumulatedDurationSec,
  );
  const perChapterTotalSec = remainingDurationSec / remainingChapters;
  const idealPerChapterSec = budget.targetDurationSec / budget.chapterCount; // 300s (5m) per chapter
  const ratioToIdeal = Math.max(0.75, Math.min(1.25, perChapterTotalSec / idealPerChapterSec));

  const targetWords = Math.round(budget.wordsPerChapter * ratioToIdeal);
  const targetLines = Math.max(32, Math.round(budget.linesPerChapter * ratioToIdeal));

  let adjustmentNote: string | null = null;
  if (opts.completedChapterCount > 0) {
    const expectedSoFar = idealPerChapterSec * opts.completedChapterCount;
    const paceRatio = expectedSoFar > 0 ? opts.accumulatedDurationSec / expectedSoFar : 1;
    if (paceRatio < 0.82) {
      adjustmentNote =
        opts.lang === "ru"
          ? "Предыдущие главы по фактическому темпу короче плана: раскрой ключевые сцены глубже через действие и диалог (без повторов и пустой болтовни)."
          : "Earlier chapters ran shorter than target pace: develop key dramatic beats in fuller detail through action and dialogue (no filler or repetition).";
    } else if (paceRatio > 1.18) {
      adjustmentNote =
        opts.lang === "ru"
          ? "Предыдущие главы получились длиннее плана: держи реплики динамичными и ёмкими."
          : "Earlier chapters ran longer than target pace: keep dialogue punchy and tightly focused.";
    }
  }

  return {
    targetWords,
    minLines: Math.max(24, Math.round(targetLines * 0.8)),
    maxLines: Math.min(90, Math.max(36, Math.round(targetLines * 1.2))),
    adjustmentNote,
  };
}
