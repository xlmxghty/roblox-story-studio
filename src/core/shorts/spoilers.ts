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
  sceneIndex: number;
  totalScenes: number;
  analysis: Analysis;
  bible?: StoryBible | null;
  chapterManifest?: ChapterManifest | null;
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
  const { lines, storyPosition, sceneIndex, totalScenes, bible, chapterManifest } = input;
  const combinedText = lines.map((l) => l.text).join(" ");
  const openQuestionOnly = lines.every((l) => isPureOpenQuestion(l.text));

  const reasons = new Set<SpoilerCategory>();
  let score = 0;

  // 1. Structural ending zone check (never just grab final scenes or final chapter resolution)
  const isFinalScene = totalScenes >= 4 && sceneIndex >= totalScenes - 1;
  const isLateResolutionPos = totalScenes >= 3 && storyPosition >= 0.85;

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
  } else if (totalScenes >= 5 && storyPosition >= 0.78) {
    // Late pre-finale warning zone
    score += 22;
  }

  // 2. Discourse-aware semantic reveal checks (open questions without declarative statements do NOT count as reveals)
  if (!openQuestionOnly) {
    if (matchesAny(combinedText, MYSTERY_REVEAL_PATTERNS)) {
      reasons.add("mystery_reveal");
      score += storyPosition >= 0.45 ? 65 : 42;
    }
    if (matchesAny(combinedText, HIDDEN_CULPRIT_PATTERNS)) {
      reasons.add("hidden_culprit");
      score += 72;
    }
    if (matchesAny(combinedText, CONFLICT_OUTCOME_PATTERNS)) {
      reasons.add("conflict_outcome");
      score += 75;
    }
    if (matchesAny(combinedText, FINAL_CONFESSION_PATTERNS)) {
      reasons.add("final_confession");
      score += 68;
    }
    if (matchesAny(combinedText, RESOLUTION_EXPLANATION_PATTERNS)) {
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
