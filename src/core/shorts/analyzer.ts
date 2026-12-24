import { buildScenes } from "../analysis/scenes";
import { estimateDurationSec } from "../analysis/text";
import type { Analysis, AnalysisLine, Emotion } from "../analysis/types";
import type { AudioManifest } from "../audio/types";
import type { BackgroundManifest } from "../backgrounds/types";
import type { ChapterManifest } from "../chapters/types";
import type { StoryBible } from "../generator/types";
import { evaluateSpoilerRisk, spoilerContext } from "./spoilers";
import type { TrailerCandidate, TrailerPhase, TrailerScoreDimensions } from "./types";

const EMOTION_INTENSITY: Record<Emotion, number> = {
  scared: 92,
  angry: 90,
  surprised: 84,
  excited: 80,
  sad: 76,
  thoughtful: 55,
  happy: 48,
  neutral: 22,
};

const MUNDANE_GREETING_RE =
  /^(привет|здравствуй(?:те)?|пока|ладно|окей|хорошо|да|нет|пошли|идём|ну что|hi|hello|hey|okay|ok|yes|no|let's go|bye)[.!,?\s]*$/iu;

const DANGLING_REPLY_START_RE =
  /^(но\s|а\s|потому что\s|зато\s|значит\s|тогда\s|и\s|да,\s|нет,\s|but\s|because\s|so\s|then\s|yes,\s|no,\s)/iu;

function unicodeCueRe(cues: string[]): RegExp {
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])(?:${cues.join("|")})(?=$|[^\\p{L}\\p{N}])`, "iu");
}

const DANGER_OR_TENSION_CUES_RE = unicodeCueRe([
  "опасно", "беги", "бежим", "стой", "тихо", "слышишь", "кто здесь", "ловушка",
  "заперто", "заперлась", "заперта", "тень", "шаги", "исчез", "пропал", "не трогай",
  "помогите", "скорее", "нельзя", "крик", "огонь", "тьма", "темноте", "рушится",
  "run", "stop", "quiet", "listen", "trap", "locked", "shadow", "footsteps",
  "vanished", "missing", "don't touch", "help", "hurry", "danger", "scream", "darkness",
]);

const MYSTERY_CUES_RE = unicodeCueRe([
  "тайна", "тайну", "секрет", "странно", "странный", "откуда", "кто это", "что это",
  "почему", "загадка", "загадочный", "шифр", "шифром", "ключ", "портал", "портала",
  "шёпот", "шёпотом", "знак", "не может быть", "скрывает", "скрывают", "след",
  "mystery", "secret", "strange", "who is", "what is", "impossible", "hiding",
  "clue", "portal", "whisper", "cipher", "symbol",
]);

const CONFLICT_CUES_RE = unicodeCueRe([
  "ты обещал", "ты солгал", "ты врёшь", "не верю", "прекрати", "хватит",
  "ни за что", "отойди", "отдай", "как ты мог", "ты скрываешь", "не смей", "не смейте",
  "против", "враг", "обман", "слишком далеко",
  "you lied", "i don't trust", "stop it", "enough", "never", "step back",
  "give it back", "how could you", "you're hiding", "don't dare", "betray",
]);

function clamp100(n: number): number {
  return Math.max(0, Math.min(100, Math.round(n)));
}

function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function resolveLineDurationMs(
  line: AnalysisLine,
  lang: Analysis["language"],
  audioManifest?: AudioManifest | null,
  audioFileExists?: Record<string, boolean>,
): { durationMs: number; hasRealWav: boolean } {
  const entry = audioManifest?.lines[line.id];
  const exists = entry
    ? audioFileExists
      ? Boolean(audioFileExists[entry.file] ?? audioFileExists[line.id])
      : entry.durationSec > 0
    : false;
  if (entry && exists && entry.durationSec > 0) {
    return { durationMs: Math.max(250, Math.round(entry.durationSec * 1000)), hasRealWav: true };
  }
  return {
    durationMs: Math.max(900, Math.round(estimateDurationSec(line.text, lang) * 1000)),
    hasRealWav: false,
  };
}

export interface AnalyzeTrailerCandidatesOptions {
  analysis: Analysis;
  audioManifest?: AudioManifest | null;
  backgroundManifest?: BackgroundManifest | null;
  audioFileExists?: Record<string, boolean>;
  bible?: StoryBible | null;
  chapterManifest?: ChapterManifest | null;
}

/**
 * Analyzes the entire story in context and builds ranked candidate trailer moments (1-line hooks
 * and 2-line conversational exchanges within the same scene) evaluated across 9 dimensions
 * with full 6-category spoiler protection.
 */
export function analyzeTrailerCandidates(opts: AnalyzeTrailerCandidatesOptions): TrailerCandidate[] {
  const { analysis, audioManifest, backgroundManifest, audioFileExists, bible, chapterManifest } = opts;
  const scenes = buildScenes(analysis);
  if (scenes.length === 0) return [];

  const lineById = new Map(analysis.lines.map((l) => [l.id, l]));
  const charById = new Map(analysis.characters.map((c) => [c.id, c]));
  const locById = new Map(analysis.locations.map((l) => [l.id, l]));

  const context = spoilerContext(analysis);
  const includedLines = analysis.lines.filter((l) => l.included);
  if (includedLines.length === 0) return [];
  const globalIndexById = new Map(includedLines.map((l, idx) => [l.id, idx]));
  const totalIncluded = includedLines.length;

  const candidates: TrailerCandidate[] = [];

  for (let sIdx = 0; sIdx < scenes.length; sIdx++) {
    const scene = scenes[sIdx]!;
    const sceneLines = scene.lineIds
      .map((id) => lineById.get(id))
      .filter((l): l is AnalysisLine => Boolean(l && l.included));
    if (sceneLines.length === 0) continue;

    const loc = locById.get(scene.locationId);
    const locName = loc?.name ?? scene.locationId;
    const hasBg = Boolean(backgroundManifest?.locations[scene.locationId]?.active);
    const uniqueSceneSpeakers = new Set(sceneLines.map((l) => l.speakerId).filter(Boolean));
    const mappedSceneSpeakers = [...uniqueSceneSpeakers].filter((id) => Boolean(charById.get(id!)?.imageCharacterId));

    // Build candidate units:
    // 1) Every crisp single line;
    // 2) Conversational 2-line exchange `[line_i, line_{i+1}]` when speakers alternate or line_{i+1} is a direct reply,
    //    preserving dialogue context without ever reversing chronological line order.
    const units: AnalysisLine[][] = [];
    for (let i = 0; i < sceneLines.length; i++) {
      const curr = sceneLines[i]!;
      units.push([curr]);
      const next = sceneLines[i + 1];
      if (next) {
        const differentSpeakers = curr.speakerId !== next.speakerId;
        const replyNeedsContext = DANGLING_REPLY_START_RE.test(next.text.trim()) || curr.text.trim().endsWith("?");
        if (differentSpeakers || replyNeedsContext) {
          units.push([curr, next]);
        }
      }
    }

    for (const unitLines of units) {
      const firstLine = unitLines[0]!;
      const lastLine = unitLines[unitLines.length - 1]!;
      const globalIdx = globalIndexById.get(firstLine.id) ?? 0;
      const prevGlobalLine = globalIdx > 0 ? includedLines[globalIdx - 1] : null;
      const storyPosition = totalIncluded <= 1 ? 0 : globalIdx / (totalIncluded - 1);
      const lastGlobalIdx = globalIndexById.get(lastLine.id) ?? globalIdx;
      const endStoryPosition = totalIncluded <= 1 ? 0 : lastGlobalIdx / (totalIncluded - 1);

      let speechDurationMs = 0;
      let allRealWav = true;
      for (const l of unitLines) {
        const d = resolveLineDurationMs(l, analysis.language, audioManifest, audioFileExists);
        speechDurationMs += d.durationMs;
        if (!d.hasRealWav) allRealWav = false;
      }
      // Skip beats that are way too long (> 13s) for a dynamic 45-second Shorts trailer
      if (speechDurationMs > 13_500 && totalIncluded > 3) continue;

      const combinedText = unitLines.map((l) => l.text.trim()).join(" ");
      const words = wordCount(combinedText);
      const isMundane = unitLines.length === 1 && MUNDANE_GREETING_RE.test(combinedText);

      const speakerIds: string[] = [];
      const speakerNames: string[] = [];
      for (const l of unitLines) {
        if (l.speakerId && !speakerIds.includes(l.speakerId)) {
          speakerIds.push(l.speakerId);
          const nm = charById.get(l.speakerId)?.name;
          if (nm) speakerNames.push(nm);
        }
      }

      // Dominant emotion = highest-intensity emotion in the beat
      let dominantEmotion: Emotion = firstLine.emotion;
      let maxEmoScore = EMOTION_INTENSITY[firstLine.emotion];
      for (const l of unitLines) {
        if (EMOTION_INTENSITY[l.emotion] > maxEmoScore) {
          maxEmoScore = EMOTION_INTENSITY[l.emotion];
          dominantEmotion = l.emotion;
        }
      }

      const hasExclamation = combinedText.includes("!");
      const hasQuestion = combinedText.includes("?");
      const hasEllipsis = combinedText.includes("...") || combinedText.includes("…");
      const hasAction = unitLines.some((l) => l.action.trim().length > 2);
      const hasIntonation = unitLines.some((l) => l.intonation.trim().length > 2);
      const dangerCue = DANGER_OR_TENSION_CUES_RE.test(combinedText);
      const mysteryCue = MYSTERY_CUES_RE.test(combinedText);
      const conflictCue = CONFLICT_CUES_RE.test(combinedText);

      // 1. Tension (напряжение)
      const midArcBoost = storyPosition >= 0.15 && storyPosition <= 0.78 ? 14 : 4;
      const tension = clamp100(
        (dominantEmotion === "scared" || dominantEmotion === "angry" ? 48 : maxEmoScore * 0.35) +
          (dangerCue ? 26 : 0) +
          (hasExclamation ? 10 : 0) +
          (hasAction ? 8 : 0) +
          midArcBoost -
          (isMundane ? 35 : 0),
      );

      // 2. Conflict (конфликт)
      const twoSpeakerClash = unitLines.length === 2 && speakerIds.length === 2;
      const conflict = clamp100(
        (twoSpeakerClash ? 34 : uniqueSceneSpeakers.size >= 2 ? 16 : 4) +
          (conflictCue ? 34 : 0) +
          (dominantEmotion === "angry" ? 24 : dominantEmotion === "scared" ? 12 : 0) +
          (hasExclamation ? 8 : 0) -
          (isMundane ? 30 : 0),
      );

      // 3. Emotion (эмоциональность)
      const emotion = clamp100(
        maxEmoScore * 0.72 +
          (hasIntonation ? 14 : 0) +
          (hasExclamation ? 10 : 0) +
          (hasEllipsis ? 6 : 0) -
          (isMundane ? 30 : 0),
      );

      // 4. Mystery (загадочность)
      const openThreadBoost =
        chapterManifest?.worldMemory.openPlotThreads.some((th) => {
          const stems = th.toLowerCase().match(/[\p{L}]{5,}/gu) ?? [];
          return stems.some((st) => combinedText.toLowerCase().includes(st.slice(0, 5)));
        }) ?? false;
      const mystery = clamp100(
        (mysteryCue ? 36 : 0) +
          (hasQuestion ? 24 : 0) +
          (hasEllipsis ? 12 : 0) +
          (dominantEmotion === "surprised" || dominantEmotion === "thoughtful" || dominantEmotion === "scared" ? 18 : 4) +
          (openThreadBoost ? 14 : 0) -
          (isMundane ? 30 : 0),
      );

      // 5. Surprise / unexpected shift (неожиданные события)
      const prevEmo = prevGlobalLine ? EMOTION_INTENSITY[prevGlobalLine.emotion] : 22;
      const emoJump = Math.max(0, maxEmoScore - prevEmo);
      const newSceneEntry = sceneLines[0]?.id === firstLine.id && sIdx > 0;
      const surprise = clamp100(
        (dominantEmotion === "surprised" ? 38 : 10) +
          emoJump * 0.45 +
          (newSceneEntry ? 14 : 0) +
          (hasAction ? 12 : 0) +
          (dangerCue || mysteryCue ? 12 : 0),
      );

      // 6. Line interest (интересность реплик)
      const wordSweetSpot = words >= 5 && words <= 22 ? 36 : words >= 3 && words <= 30 ? 22 : 8;
      const lineInterest = clamp100(
        wordSweetSpot +
          (dangerCue || mysteryCue || conflictCue ? 26 : 8) +
          (hasQuestion || hasExclamation ? 16 : 0) +
          (twoSpeakerClash ? 14 : 0) -
          (isMundane ? 48 : 0),
      );

      // 7. Visual potential (визуальный потенциал сцены)
      const visualPotential = clamp100(
        (hasBg ? 28 : 12) +
          Math.min(28, uniqueSceneSpeakers.size * 12) +
          Math.min(18, mappedSceneSpeakers.length * 9) +
          (hasAction ? 18 : 0) +
          ((loc?.description.trim().length ?? 0) > 12 ? 10 : 0),
      );

      // 8. Hook strength (сила начала 0–3s)
      const startsWithDangling = unitLines.length === 1 && DANGLING_REPLY_START_RE.test(firstLine.text.trim());
      const hookDurationFit = speechDurationMs >= 1_100 && speechDurationMs <= 4_600 ? 24 : speechDurationMs <= 6_500 ? 12 : 0;
      const hookStrength = clamp100(
        hookDurationFit +
          Math.max(tension, mystery) * 0.48 +
          lineInterest * 0.28 -
          (startsWithDangling ? 28 : 0) -
          (isMundane ? 45 : 0),
      );

      // 9. Curiosity pull / cliffhanger (желание узнать продолжение)
      const endsWithQuestionOrEllipsis = /[?…]$|\.\.\.$/.test(lastLine.text.trim());
      const curiosityPull = clamp100(
        (endsWithQuestionOrEllipsis ? 30 : 8) +
          mystery * 0.36 +
          tension * 0.32 +
          (dangerCue || mysteryCue ? 14 : 0) -
          (isMundane ? 40 : 0),
      );

      const scores: TrailerScoreDimensions = {
        tension,
        conflict,
        emotion,
        mystery,
        surprise,
        lineInterest,
        visualPotential,
        hookStrength,
        curiosityPull,
      };

      const spoiler = evaluateSpoilerRisk({
        lines: unitLines,
        storyPosition,
        endStoryPosition,
        context,
        sceneIndex: sIdx,
        totalScenes: scenes.length,
        analysis,
        bible,
        chapterManifest,
      });

      const compositeScore = clamp100(
        tension * 0.16 +
          conflict * 0.12 +
          emotion * 0.14 +
          mystery * 0.15 +
          surprise * 0.09 +
          lineInterest * 0.12 +
          visualPotential * 0.08 +
          hookStrength * 0.07 +
          curiosityPull * 0.07,
      );

      const recommendedPhase = classifyRecommendedPhase(storyPosition, scores, speechDurationMs);
      const selectionReasons = deriveSelectionReasons(scores, twoSpeakerClash, hasBg);

      const candidateId = unitLines.length === 1 ? firstLine.id : `beat_${firstLine.id}_${lastLine.id}`;
      candidates.push({
        candidateId,
        lineIds: unitLines.map((l) => l.id),
        sceneIndex: sIdx,
        locationId: scene.locationId,
        locationName: locName,
        speakerIds,
        speakerNames,
        previewText: unitLines
          .map((l) => {
            const nm = l.speakerId ? charById.get(l.speakerId)?.name : null;
            return nm ? `${nm}: ${l.text}` : l.text;
          })
          .join(" — "),
        dominantEmotion,
        storyPosition,
        speechDurationMs,
        hasRealWav: allRealWav,
        scores,
        compositeScore,
        recommendedPhase,
        selectionReasons,
        spoilerRisk: spoiler.spoilerRisk,
        spoilerScore: spoiler.spoilerScore,
        spoilerReasons: spoiler.spoilerReasons,
      });
    }
  }

  return candidates.sort((a, b) => b.compositeScore - a.compositeScore);
}

function classifyRecommendedPhase(
  pos: number,
  s: TrailerScoreDimensions,
  speechDurationMs: number,
): TrailerPhase {
  if (s.hookStrength >= 72 && speechDurationMs <= 4_800) return "hook";
  if (pos <= 0.28) return "setup";
  if (s.curiosityPull >= 72 && pos >= 0.35 && pos <= 0.82) return "cliffhanger";
  if (s.emotion >= 72 || s.conflict >= 70 || s.tension >= 74) return "peak";
  return "intrigue";
}

function deriveSelectionReasons(
  s: TrailerScoreDimensions,
  twoSpeakerClash: boolean,
  hasBg: boolean,
): string[] {
  const out: string[] = [];
  if (s.hookStrength >= 68) out.push("strong_hook");
  if (s.mystery >= 62) out.push("deep_mystery");
  if (s.tension >= 64) out.push("high_tension");
  if (s.conflict >= 60 || twoSpeakerClash) out.push("character_clash");
  if (s.emotion >= 66) out.push("emotional_peak");
  if (s.surprise >= 62) out.push("unexpected_turn");
  if (s.curiosityPull >= 65) out.push("cliffhanger_pull");
  if (s.visualPotential >= 65 && hasBg) out.push("rich_visual_scene");
  if (out.length === 0) out.push("story_context");
  return out.slice(0, 3);
}
