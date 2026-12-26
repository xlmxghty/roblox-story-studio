import { EMOTIONS } from "../analysis/types";
import type { BatchPacingTarget, PacingBudget } from "./pacing";
import type { ScenePlanItem, StoryBible, StoryGenerationParams } from "./types";

const GENRE_LABELS: Record<StoryGenerationParams["genre"], { ru: string; en: string }> = {
  drama: { ru: "драма", en: "drama" },
  horror: { ru: "хоррор / мистика", en: "horror / supernatural" },
  comedy: { ru: "комедия", en: "comedy" },
  romance: { ru: "романтика", en: "romance" },
  mystery: { ru: "детектив / тайна", en: "mystery" },
  adventure: { ru: "приключения", en: "adventure" },
  fantasy: { ru: "фэнтези", en: "fantasy" },
  custom: { ru: "свободный жанр", en: "custom genre" },
};

function genreText(params: StoryGenerationParams): string {
  if (params.genre === "custom" && params.customGenre?.trim()) return params.customGenre.trim();
  const base = GENRE_LABELS[params.genre][params.language];
  return params.customGenre?.trim() ? `${base} (${params.customGenre.trim()})` : base;
}

export function planSystemPrompt(lang: StoryGenerationParams["language"]): string {
  const langName = lang === "ru" ? "Russian" : "English";
  return [
    "You are a professional screenwriter for Roblox story videos (YouTube, Shorts, TikTok, Reels).",
    "Create a structured Story Bible and a scene-by-scene outline as JSON matching the schema.",
    `Write all titles, names, descriptions, and summaries in ${langName}.`,
    "Rules:",
    "1. Every character must have a distinct name, clear role, personality traits, relationships, and speech style.",
    "2. Do NOT include a Narrator character unless explicitly requested.",
    "3. Reuse locations across scenes when the story returns to an earlier place; keep location names identical.",
    "4. Each scene's participants MUST be chosen from the characters list, and each scene's location MUST match one of the locations.",
    "5. Scene indices must start at 1 and increment by 1 without gaps.",
    "6. Return JSON only, no markdown fences or commentary.",
  ].join("\n");
}

export function buildPlanPrompt(params: StoryGenerationParams, budget: PacingBudget): string {
  const parts = [
    `Story idea: ${params.idea.trim()}`,
    `Genre: ${genreText(params)}`,
    `Language: ${params.language === "ru" ? "Russian (ru)" : "English (en)"}`,
    `Content mode: ${params.contentMode ?? "standard"}`,
    `Video format: ${params.format}`,
    `Target duration: ~${budget.targetDurationSec} seconds (~${budget.targetSpeechSec}s of speech).`,
    `Recommended scene count: ${budget.recommendedScenes} scenes (~${budget.wordsPerScene} words / ~${budget.linesPerScene} lines per scene).`,
    `Named characters: ${Math.max(1, Math.min(12, Math.round(params.characterCount)))}.`,
    `Narrator: ${params.includeNarrator ? "allowed when helpful" : "DO NOT use a narrator — 100% character dialogue (including solo monologues)."}`,
  ];
  if (params.qualityBrief) parts.push(params.qualityBrief);
  if (params.notes?.trim()) parts.push(`Additional user notes: ${params.notes.trim()}`);
  return parts.join("\n");
}

export function batchSystemPrompt(lang: StoryGenerationParams["language"], includeNarrator: boolean): string {
  const langName = lang === "ru" ? "Russian" : "English";
  return [
    "You are a professional screenwriter writing dialogue for a Roblox story video.",
    "Return JSON matching the schema: an array of script lines and a short stateUpdate summarizing what happened.",
    `Write all dialogue, intonation hints, actions, and stateUpdate bullets in ${langName}.`,
    "Strict rules:",
    "1. Use ONLY character names from the provided Story Bible. Never invent new named characters.",
    "2. Use ONLY location names from the provided Story Bible.",
    "3. Set sceneIndex on every line to the integer Scene index from 'Scenes to write in this batch' in non-decreasing order, and set location to that scene's Story Bible location.",
    includeNarrator
      ? "4. Narration lines are allowed only for brief transitions; set kind='narration' and speaker=null for narration."
      : "4. DO NOT generate narration or a Narrator. Every line MUST have kind='dialogue'. Solo character thoughts/monologues are dialogue spoken by that character.",
    `5. emotion must be one of: ${EMOTIONS.join(", ")}.`,
    "6. emotion, intonation, and action are independent: emotion = feeling ID, intonation = vocal delivery hint (short phrase, can be empty), action = physical gesture/movement (short phrase, can be empty).",
    "7. Keep dialogue natural, lively, and emotionally engaging for Roblox story viewers.",
    "8. stateUpdate must be 2-5 concise bullet strings capturing plot events, reveals, and relationship shifts from this batch.",
    "9. Return JSON only.",
  ].join("\n");
}

export function buildBatchPrompt(opts: {
  bible: StoryBible;
  batchScenes: ScenePlanItem[];
  rollingSummary: string[];
  tailLines: { speaker: string; text: string }[];
  pacing: BatchPacingTarget;
}): string {
  const { bible, batchScenes, rollingSummary, tailLines, pacing } = opts;
  const parts: string[] = [];

  parts.push(`Title: ${bible.title}`);
  parts.push(`Synopsis: ${bible.synopsis}`);
  parts.push(`Genre: ${genreText(bible.params)} | Content mode: ${bible.params.contentMode ?? bible.contentMode ?? "standard"}`);
  if (bible.params.qualityBrief) parts.push(bible.params.qualityBrief);
  if (bible.params.notes?.trim()) {
    parts.push(`Story concept & style guidelines (follow faithfully):\n${bible.params.notes.trim()}`);
  }

  parts.push(
    "Characters (use exact names):\n" +
      bible.characters
        .map((c) => `- ${c.name} (${c.role}): ${c.traits}. Relationships: ${c.relationships}. Speech: ${c.speechStyle}`)
        .join("\n"),
  );

  parts.push(
    "Locations (use exact names):\n" + bible.locations.map((l) => `- ${l.name}: ${l.description}`).join("\n"),
  );

  const batchIndices = new Set(batchScenes.map((s) => s.index));
  const firstBatchIndex = batchScenes[0]?.index ?? 1;
  parts.push(
    "Full outline:\n" +
      bible.scenes
        .map((s) => {
          const mark = batchIndices.has(s.index) ? "[WRITE NOW]" : s.index < firstBatchIndex ? "[DONE]" : "[UPCOMING]";
          return `${s.index}. ${mark} (${s.location}) ${s.title}: ${s.summary}`;
        })
        .join("\n"),
  );

  if (rollingSummary.length > 0) {
    parts.push("Story so far (events established in earlier scenes):\n" + rollingSummary.map((b) => `- ${b}`).join("\n"));
  }

  if (tailLines.length > 0) {
    parts.push(
      "Last lines of the previous scene (continue smoothly from here, do not repeat them):\n" +
        tailLines.map((l) => `${l.speaker}: ${l.text}`).join("\n"),
    );
  }

  parts.push(
    "Scenes to write in this batch:\n" +
      batchScenes
        .map(
          (s) =>
            `Scene ${s.index} — "${s.title}" | Location: ${s.location} | Transition: ${s.transition} | Participants: ${s.participants.join(", ")} | Goal: ${s.summary}`,
        )
        .join("\n"),
  );

  parts.push(
    `Target volume for this batch: roughly ${pacing.targetWords} words (${pacing.minLines}–${pacing.maxLines} lines).` +
      (pacing.adjustmentNote ? ` ${pacing.adjustmentNote}` : ""),
  );

  return parts.join("\n\n");
}
