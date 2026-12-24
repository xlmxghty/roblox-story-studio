import type { Analysis, AnalysisLine } from "../analysis/types";
import type { ChapterManifest } from "../chapters/types";
import type { StoryBible } from "../generator/types";
import type { SpoilerCategory, SpoilerRisk } from "./types";

function unicodePhraseRe(phrases: string[]): RegExp {
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])(?:${phrases.join("|")})(?=$|[^\\p{L}\\p{N}])`, "iu");
}

const MYSTERY_REVEAL_PATTERNS: RegExp[] = [
  unicodePhraseRe([
    "на самом деле",
    "правда в том",
    "главная тайна",
    "секрет в том",
    "вот в чём секрет",
    "разгадка",
    "всё это время был",
    "всё это время была",
    "вот что скрывал",
    "вот кто стоял за",
    "the truth is",
    "the real secret",
    "all along it was",
    "the real reason",
    "what was really hiding",
    "behind everything was",
  ]),
];

const HIDDEN_CULPRIT_PATTERNS: RegExp[] = [
  unicodePhraseRe([
    "это был ты",
    "это была ты",
    "предатель\\s*[—:-]",
    "ты предатель",
    "виновник\\s*[—:-]",
    "ты всё подстроил",
    "ты всё подстроила",
    "под маской был",
    "под маской была",
    "оказался злодеем",
    "это ты украл",
    "это ты запер",
    "it was you all along",
    "you(?:'re| are) the traitor",
    "the culprit is",
    "you set this up",
    "behind the mask was",
    "you stole it",
  ]),
];

const CONFLICT_OUTCOME_PATTERNS: RegExp[] = [
  unicodePhraseRe([
    "мы спасены",
    "наконец(?:-то)? мы свободны",
    "проклятие снято",
    "мы победили",
    "всё закончилось",
    "опасность миновала",
    "выход найден",
    "теперь мы в безопасности",
    "зло побеждено",
    "кошмар позади",
    "we(?:'re| are) finally safe",
    "the curse is broken",
    "we won",
    "it(?:'s| is) finally over",
    "danger has passed",
    "we found the way out",
    "nightmare is over",
  ]),
];

const FINAL_CONFESSION_PATTERNS: RegExp[] = [
  unicodePhraseRe([
    "я признаюсь",
    "признаю свою вину",
    "прости(?:те)?,\\s*это я",
    "я больше не буду скрывать",
    "это моих рук дело",
    "да,\\s*это сделал я",
    "да,\\s*это сделала я",
    "я во всём виноват",
    "я во всём виновата",
    "i confess",
    "i admit it",
    "forgive me,\\s*i did it",
    "it was my fault all along",
    "i can(?:'t| not) hide it anymore",
    "yes,\\s*i was the one",
  ]),
];

const RESOLUTION_EXPLANATION_PATTERNS: RegExp[] = [
  unicodePhraseRe([
    "теперь всё встало на свои места",
    "значит,?\\s*вот почему",
    "теперь понятно,?\\s*почему",
    "вот как всё объясняется",
    "теперь тайна раскрыта",
    "всё объяснилось",
    "everything makes sense now",
    "so that(?:'s| is) why",
    "now we know why",
    "that explains everything",
    "the mystery is solved",
  ]),
  // Generic twist explanations: "it was all just a test/trick/setup..." (declares what the whole situation really was).
  unicodePhraseRe([
    "(?:это|всё это|все это)\\s+(?:было|была|был)\\s+(?:всего лишь\\s+|лишь\\s+|просто\\s+|только\\s+)?(?:\\p{L}+\\s+)?(?:проверк\\p{L}*|испытани\\p{L}*|ловушк\\p{L}*|розыгрыш\\p{L}*|подстав\\p{L}*|спектакл\\p{L}*|инсценировк\\p{L}*|учени\\p{L}*|тест\\p{L}*)",
    "(?:it|this|that|the whole thing)\\s+(?:was|were)\\s+(?:all\\s+)?(?:just\\s+|only\\s+|never\\s+anything\\s+but\\s+)?(?:a|an)\\s+(?:[\\p{L}-]+\\s+){0,2}(?:test|trick|setup|set-up|prank|ruse|drill|act|hoax|experiment|staged\\s+\\p{L}+)",
  ]),
];

function extractSignificantStems(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}]{5,}/gu) ?? [])
    .map((w) => w.slice(0, 6))
    .filter((s) => s.length >= 5);
}

function matchesAny(text: string, patterns: RegExp[]): boolean {
  return patterns.some((re) => re.test(text));
}

function isPureOpenQuestion(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.endsWith("?")) return false;
  // A short single-sentence question ("Кто предатель?", "Who is behind the mask?") raises intrigue rather than answering it,
  // unless an earlier sentence in the same line makes a declarative reveal before asking.
  const sentences = trimmed.split(/[.!]+/).map((s) => s.trim()).filter(Boolean);
  return sentences.length <= 1;
}

export interface EvaluateSpoilerInput {
  lines: AnalysisLine[];
  storyPosition: number;
  /** Normalized position of the LAST line of the beat (defaults to `storyPosition`). */
  endStoryPosition?: number;
  context?: ReturnType<typeof spoilerContext>;
  sceneIndex: number;
  totalScenes: number;
  analysis: Analysis;
  bible?: StoryBible | null;
  chapterManifest?: ChapterManifest | null;
}

/** Minimum included lines before position-only ending protection applies (keeps tiny 2–3 line scripts usable). */
const MIN_LINES_FOR_POSITION_ZONE = 4;
/** Final share of the story treated as the resolution zone regardless of how many scenes/locations it has. */
const ENDING_ZONE_START = 0.85;
/** Pre-resolution approach zone: never auto-selected and never reported as spoiler-free. */
const APPROACH_ZONE_START = 0.70;
const MIN_LINES_FOR_APPROACH_ZONE = 6;
/** A speaker who first talks this late in a multi-speaker story is likely a reveal (culprit / mastermind / twist). */
const LATE_SPEAKER_START = 0.65;

export function spoilerContext(analysis: Analysis) {
  const included = analysis.lines.filter(l => l.included);
  return { totalIncluded: included.length, lateSpeakers: lateIntroducedSpeakers(analysis, included) };
}

function lateIntroducedSpeakers(analysis: Analysis, included: AnalysisLine[]): Set<string> {
  const out = new Set<string>();
  if (included.length < MIN_LINES_FOR_APPROACH_ZONE) return out;
  const firstIdx = new Map<string, number>();
  included.forEach((l, idx) => {
    if (l.speakerId && !firstIdx.has(l.speakerId)) firstIdx.set(l.speakerId, idx);
  });
  const narratorIds = new Set(analysis.characters.filter((c) => c.kind === "narrator").map((c) => c.id));
  const earlySpeakers = [...firstIdx.entries()].filter(
    ([id, idx]) => !narratorIds.has(id) && idx / (included.length - 1) < LATE_SPEAKER_START,
  );
  if (earlySpeakers.length < 1) return out;
  for (const [id, idx] of firstIdx) {
    if (narratorIds.has(id)) continue;
    if (idx / (included.length - 1) >= LATE_SPEAKER_START) out.add(id);
  }
  return out;
}

export interface SpoilerEvaluation {
  spoilerRisk: SpoilerRisk;
  spoilerScore: number;
  spoilerReasons: SpoilerCategory[];
}

/**
 * Evaluates a candidate beat (1–2 lines) for spoiler risk using:
 * 1. Structural act/chapter/scene position (protecting final resolution scenes & chapters);
 * 2. Declarative vs open-question discourse analysis (open questions create mystery; answers spoil);
 * 3. Six semantic spoiler categories (`ending_zone`, `mystery_reveal`, `hidden_culprit`,
 *    `conflict_outcome`, `final_confession`, `resolution_explanation`);
 * 4. Cross-checking against `StoryBible` secrets, climax/resolution summaries, and `ChapterManifest` resolved threads.
 */
export function evaluateSpoilerRisk(input: EvaluateSpoilerInput): SpoilerEvaluation {
  const { lines, storyPosition, sceneIndex, totalScenes, bible, chapterManifest, analysis } = input;
  const endPos = Math.max(storyPosition, input.endStoryPosition ?? storyPosition);
  const combinedText = lines.map((l) => l.text).join(" ");
  // Stage directions can also reveal (e.g. "unmasks", "reveals the plan"), so semantic checks include them.
  const semanticText = lines
    .map((l) => [l.text, l.action, l.intonation].filter((s) => s && s.trim()).join(" "))
    .join(" ");
  const openQuestionOnly = lines.every((l) => isPureOpenQuestion(l.text));
  const { totalIncluded, lateSpeakers } = input.context ?? spoilerContext(analysis);

  const reasons = new Set<SpoilerCategory>();
  let score = 0;

  // 1. Structural ending zone check (never just grab final scenes or final chapter resolution).
  // Position-based protection is independent of scene count, so single-location stories are guarded too.
  const isFinalScene = totalScenes >= 4 && sceneIndex >= totalScenes - 1;
  const isLateResolutionPos =
    (totalScenes >= 3 || totalIncluded >= MIN_LINES_FOR_POSITION_ZONE) && endPos >= ENDING_ZONE_START;
  const isApproachZone = totalIncluded >= MIN_LINES_FOR_APPROACH_ZONE && endPos >= APPROACH_ZONE_START;

  let isFinalChapter = false;
  if (chapterManifest && chapterManifest.chapters.length >= 4) {
    const lineIdSet = new Set(lines.map((l) => l.id));
    for (const ch of chapterManifest.chapters) {
      if (ch.index === chapterManifest.chapters.length && ch.lineIds.some((id) => lineIdSet.has(id))) {
        isFinalChapter = true;
        break;
      }
    }
  }

  if (isFinalScene || isLateResolutionPos || isFinalChapter) {
    reasons.add("ending_zone");
    score += isFinalScene || isFinalChapter ? 68 : 55;
  } else if (isApproachZone) {
    // Pre-resolution approach: uncertain, so it is reported as a risk (warning) and excluded from auto-assembly.
    reasons.add("ending_zone");
    score += 30;
  }

  // 1b. Late-introduced speaker (first speaks in the last third of a multi-speaker story): likely a hidden culprit/twist.
  if (lines.some((l) => l.speakerId && lateSpeakers.has(l.speakerId))) {
    reasons.add("hidden_culprit");
    score += 32;
  }

  // 2. Discourse-aware semantic reveal checks (open questions without declarative statements do NOT count as reveals)
  if (!openQuestionOnly) {
    if (matchesAny(semanticText, MYSTERY_REVEAL_PATTERNS)) {
      reasons.add("mystery_reveal");
      score += storyPosition >= 0.45 ? 65 : 42;
    }
    if (matchesAny(semanticText, HIDDEN_CULPRIT_PATTERNS)) {
      reasons.add("hidden_culprit");
      score += 72;
    }
    if (matchesAny(semanticText, CONFLICT_OUTCOME_PATTERNS)) {
      reasons.add("conflict_outcome");
      score += 75;
    }
    if (matchesAny(semanticText, FINAL_CONFESSION_PATTERNS)) {
      reasons.add("final_confession");
      score += 68;
    }
    if (matchesAny(semanticText, RESOLUTION_EXPLANATION_PATTERNS)) {
      reasons.add("resolution_explanation");
      score += 64;
    }
  }

  // 3. Cross-check against Story Bible secrets, resolution summary, and ChapterManifest resolved threads
  if (!openQuestionOnly && (bible || chapterManifest)) {
    const candidateStems = new Set(extractSignificantStems(combinedText));
    if (candidateStems.size >= 2) {
      // Resolution summary match
      if (bible?.resolutionSummary) {
        const resStems = extractSignificantStems(bible.resolutionSummary);
        const hits = resStems.filter((s) => candidateStems.has(s));
        if (hits.length >= 3 && storyPosition >= 0.6) {
          reasons.add("conflict_outcome");
          score += 50;
        }
      }

      // Character secret leak check
      const secretTexts: string[] = [];
      for (const ch of bible?.characters ?? []) {
        if (ch.secrets?.trim()) secretTexts.push(ch.secrets);
      }
      if (chapterManifest) {
        for (const sec of Object.values(chapterManifest.worldMemory.characterSecrets)) {
          if (sec.trim()) secretTexts.push(sec);
        }
        for (const resolved of chapterManifest.worldMemory.resolvedPlotThreads) {
          if (resolved.trim()) secretTexts.push(resolved);
        }
      }
      for (const sec of secretTexts) {
        const secStems = [...new Set(extractSignificantStems(sec))];
        if (secStems.length < 2) continue;
        const hits = secStems.filter((s) => candidateStems.has(s));
        if (hits.length >= Math.min(3, secStems.length) && storyPosition >= 0.4) {
          reasons.add("mystery_reveal");
          score += 55;
          break;
        }
      }
    }
  }

  const clampedScore = Math.min(100, Math.round(score));
  const spoilerRisk: SpoilerRisk =
    clampedScore >= 60 ? "blocked" : clampedScore >= 30 ? "warning" : "safe";

  if (spoilerRisk !== "safe" && reasons.size === 0) {
    reasons.add("ending_zone");
  }

  return {
    spoilerRisk,
    spoilerScore: clampedScore,
    spoilerReasons: [...reasons],
  };
}

const RISK_RANK: Record<SpoilerRisk, number> = { safe: 0, warning: 1, blocked: 2 };

/**
 * Honest display risk for a saved trailer clip: the more severe of the stored risk and the live re-evaluation
 * of the same candidate. Never downgrades a stored warning, and never mutates saved plans (old projects keep
 * their manifest byte-identical while the UI stops claiming "no spoilers" for moments now detected as risky).
 */
export function resolveDisplayedSpoiler(
  stored: { spoilerRisk: SpoilerRisk; spoilerReasons: SpoilerCategory[] },
  live?: { spoilerRisk: SpoilerRisk; spoilerReasons: SpoilerCategory[] } | null,
): { spoilerRisk: SpoilerRisk; spoilerReasons: SpoilerCategory[] } {
  if (!live || RISK_RANK[live.spoilerRisk] <= RISK_RANK[stored.spoilerRisk]) {
    return { spoilerRisk: stored.spoilerRisk, spoilerReasons: [...stored.spoilerReasons] };
  }
  return {
    spoilerRisk: live.spoilerRisk,
    spoilerReasons: [...new Set([...stored.spoilerReasons, ...live.spoilerReasons])],
  };
}
