import {
  AnalysisCancelled,
  DEFAULT_GEMINI_MODEL,
  InvalidAiResponse,
  type GeminiTransport,
} from "../analysis/gemini";
import { cleanName, estimateDurationSec, nameKey } from "../analysis/text";
import { EMOTIONS, type Analysis, type AnalysisLine } from "../analysis/types";
import type { LineAudioStatus } from "../audio/cache";
import type { AudioManifest } from "../audio/types";
import { sha256Hex } from "../hash";
import { computeChapterPacingTarget, computeLongStoryBudget, type LongStoryBudget } from "../generator/pacing";
import {
  appendGeneratedLines,
  buildAiLineSnapshots,
  createBuilderFromAnalysis,
  createBuilderFromBible,
  inspectLinesForManualEdits,
  lineFingerprint,
  renderScriptFromAnalysis,
  resolveRawLineSceneIndices,
  type ValidateSceneIndexOptions,
} from "../generator/serialize";
import type {
  BibleCharacter,
  BibleLocation,
  ChapterArcRole,
  ChapterPlanItem,
  KeyStoryItem,
  RawGeneratedLine,
  ScenePlanItem,
  StoryBible,
  StoryBibleState,
  StoryGenerationParams,
} from "../generator/types";
import type { ProjectData } from "../types";
import type {
  ChapterAudioStat,
  ChapterIntegrityIssue,
  ChapterIntegrityReport,
  ChapterManifest,
  ChapterMemoryDelta,
  ChapterProductionItem,
  StoryWorldMemory,
} from "./types";

const MAX_ATTEMPTS = 3;
const PLAN_TEMPERATURE = 0.68;
const CHAPTER_TEMPERATURE = 0.72;
const TAIL_LINES_COUNT = 6;

export const CHAPTER_ROLES_20M: readonly ChapterArcRole[] = [
  "ch4_1_intro_hook",
  "ch4_2_rising_conflict",
  "ch4_3_complications_twists",
  "ch4_4_climax_resolution",
] as const;

export const CHAPTER_ROLES_40M: readonly ChapterArcRole[] = [
  "ch8_1_world_intro",
  "ch8_2_conflict_start",
  "ch8_3_first_consequences",
  "ch8_4_new_obstacles",
  "ch8_5_converging_subplots",
  "ch8_6_major_twist",
  "ch8_7_pre_climax",
  "ch8_8_climax_finale",
] as const;

export const CHAPTER_ROLE_DESCRIPTION: Record<ChapterArcRole, { ru: string; en: string }> = {
  ch4_1_intro_hook: {
    ru: "Глава 1: Знакомство с героями, миром и завязка",
    en: "Chapter 1: World & Character Introduction + Inciting Hook",
  },
  ch4_2_rising_conflict: {
    ru: "Глава 2: Развитие основного конфликта",
    en: "Chapter 2: Escalating the Central Conflict",
  },
  ch4_3_complications_twists: {
    ru: "Глава 3: Осложнения, новые события и сюжетные повороты",
    en: "Chapter 3: Complications, New Events & Twists",
  },
  ch4_4_climax_resolution: {
    ru: "Глава 4: Кульминация и развязка",
    en: "Chapter 4: Climax & Resolution",
  },
  ch8_1_world_intro: {
    ru: "Глава 1: Знакомство с миром и героями",
    en: "Chapter 1: Introduction to the World & Heroes",
  },
  ch8_2_conflict_start: {
    ru: "Глава 2: Начало конфликта",
    en: "Chapter 2: Onset of the Central Conflict",
  },
  ch8_3_first_consequences: {
    ru: "Глава 3: Первые последствия",
    en: "Chapter 3: First Consequences & Raising Stakes",
  },
  ch8_4_new_obstacles: {
    ru: "Глава 4: Новые препятствия",
    en: "Chapter 4: New Obstacles & Rising Pressure",
  },
  ch8_5_converging_subplots: {
    ru: "Глава 5: Развитие нескольких сюжетных линий",
    en: "Chapter 5: Developing & Interweaving Subplots",
  },
  ch8_6_major_twist: {
    ru: "Глава 6: Большой сюжетный поворот",
    en: "Chapter 6: Major Plot Twist & Reversal",
  },
  ch8_7_pre_climax: {
    ru: "Глава 7: Подготовка к развязке",
    en: "Chapter 7: Point of No Return & Pre-Climax",
  },
  ch8_8_climax_finale: {
    ru: "Глава 8: Кульминация и финал",
    en: "Chapter 8: Climax & Finale",
  },
};

export const LONG_STORY_PLAN_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string" },
    synopsis: { type: "string" },
    worldDescription: { type: "string" },
    centralConflict: { type: "string" },
    climaxSummary: { type: "string" },
    resolutionSummary: { type: "string" },
    characters: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          aliases: { type: "array", items: { type: "string" } },
          role: { type: "string" },
          traits: { type: "string" },
          motivation: { type: "string" },
          relationships: { type: "string" },
          secrets: { type: "string" },
          knownInfo: { type: "string" },
          currentGoal: { type: "string" },
          speechStyle: { type: "string" },
        },
        required: [
          "name",
          "aliases",
          "role",
          "traits",
          "motivation",
          "relationships",
          "secrets",
          "knownInfo",
          "currentGoal",
          "speechStyle",
        ],
      },
    },
    locations: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          description: { type: "string" },
        },
        required: ["name", "description"],
      },
    },
    initialItems: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          description: { type: "string" },
          holderOrLocation: { type: "string" },
        },
        required: ["name", "description", "holderOrLocation"],
      },
    },
    chapters: {
      type: "array",
      items: {
        type: "object",
        properties: {
          index: { type: "integer" },
          title: { type: "string" },
          summary: { type: "string" },
          keyEvents: { type: "array", items: { type: "string" } },
          conflictFocus: { type: "string" },
          newPlotProgress: { type: "string" },
          scenes: {
            type: "array",
            items: {
              type: "object",
              properties: {
                title: { type: "string" },
                location: { type: "string" },
                participants: { type: "array", items: { type: "string" } },
                summary: { type: "string" },
                transition: { type: "string", enum: ["cut", "fade"] },
              },
              required: ["title", "location", "participants", "summary", "transition"],
            },
          },
        },
        required: ["index", "title", "summary", "keyEvents", "conflictFocus", "newPlotProgress", "scenes"],
      },
    },
  },
  required: [
    "title",
    "synopsis",
    "worldDescription",
    "centralConflict",
    "climaxSummary",
    "resolutionSummary",
    "characters",
    "locations",
    "initialItems",
    "chapters",
  ],
} as const;

export const CHAPTER_SCRIPT_SCHEMA = {
  type: "object",
  properties: {
    lines: {
      type: "array",
      items: {
        type: "object",
        properties: {
          sceneIndex: { type: "integer" },
          kind: { type: "string", enum: ["dialogue", "narration"] },
          speaker: { type: ["string", "null"] },
          text: { type: "string" },
          emotion: { type: "string", enum: [...EMOTIONS] },
          intonation: { type: "string" },
          action: { type: "string" },
          location: { type: "string" },
          transition: { type: "string", enum: ["cut", "fade"] },
        },
        required: ["sceneIndex", "kind", "speaker", "text", "emotion", "intonation", "action", "location", "transition"],
      },
    },
    memoryUpdate: {
      type: "object",
      properties: {
        chapterSummary: { type: "string" },
        newEvents: { type: "array", items: { type: "string" } },
        newlyResolvedThreads: { type: "array", items: { type: "string" } },
        newOpenThreads: { type: "array", items: { type: "string" } },
        knowledgeUpdates: {
          type: "array",
          items: {
            type: "object",
            properties: {
              character: { type: "string" },
              learned: { type: "string" },
            },
            required: ["character", "learned"],
          },
        },
        relationshipUpdates: {
          type: "array",
          items: {
            type: "object",
            properties: {
              characters: { type: "string" },
              state: { type: "string" },
            },
            required: ["characters", "state"],
          },
        },
        itemUpdates: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              description: { type: "string" },
              holderOrLocation: { type: "string" },
            },
            required: ["name", "description", "holderOrLocation"],
          },
        },
        nextGoals: { type: "array", items: { type: "string" } },
      },
      required: [
        "chapterSummary",
        "newEvents",
        "newlyResolvedThreads",
        "newOpenThreads",
        "knowledgeUpdates",
        "relationshipUpdates",
        "itemUpdates",
        "nextGoals",
      ],
    },
  },
  required: ["lines", "memoryUpdate"],
} as const;

function isObj(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}
function isStr(x: unknown): x is string {
  return typeof x === "string";
}

function extractJson(raw: string): string {
  const t = raw.trim();
  const fenced = t.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced && fenced[1] !== undefined) return fenced[1];
  const a = t.indexOf("{");
  const b = t.lastIndexOf("}");
  return a !== -1 && b > a ? t.slice(a, b + 1) : t;
}

export function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

export function countLinesWords(lines: AnalysisLine[]): number {
  let total = 0;
  for (const l of lines) {
    if (l.included) total += countWords(l.text);
  }
  return total;
}

async function callWithRetry<T>(
  opts: {
    transport: GeminiTransport;
    model: string;
    system: string;
    prompt: string;
    schema: Record<string, unknown>;
    temperature: number;
    signal?: AbortSignal;
  },
  validate: (raw: string, attempt: number, maxAttempts: number) => T,
): Promise<T> {
  let lastInvalid: InvalidAiResponse | null = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (opts.signal?.aborted) throw new AnalysisCancelled();
    const prompt =
      attempt === 1
        ? opts.prompt
        : `${opts.prompt}\n\nYour previous response failed validation (${lastInvalid!.problems.slice(0, 3).join("; ")}). Return ONLY valid JSON matching the schema.`;
    const raw = await opts.transport.generate({
      model: opts.model,
      system: opts.system,
      prompt,
      schema: opts.schema,
      temperature: opts.temperature,
    });
    if (opts.signal?.aborted) throw new AnalysisCancelled();
    try {
      return validate(raw, attempt, MAX_ATTEMPTS);
    } catch (e) {
      if (e instanceof InvalidAiResponse) lastInvalid = e;
      else throw e;
    }
  }
  throw lastInvalid!;
}

// ---------- Phase 1: Long Story Master Plan (20 min = 4 chapters, 40 min = 8 chapters) ----------

function longPlanSystemPrompt(lang: StoryGenerationParams["language"], mode: "long_20m" | "long_40m"): string {
  const langName = lang === "ru" ? "Russian" : "English";
  const roles = mode === "long_40m" ? CHAPTER_ROLES_40M : CHAPTER_ROLES_20M;
  const roleLines = roles
    .map((r, i) => `  ${i + 1}. ${CHAPTER_ROLE_DESCRIPTION[r][lang]}`)
    .join("\n");

  return [
    "You are a showrunner and head screenwriter for long-form Roblox story movies on YouTube.",
    `Design ONE unified, cohesive ${mode === "long_40m" ? "40-minute (8-chapter)" : "20-minute (4-chapter)"} story plan and rich Story Bible in ${langName}.`,
    "Mandatory architecture rules:",
    `1. Create EXACTLY ${roles.length} chapters forming ONE continuous novelistic story (NEVER ${roles.length} disconnected mini-stories):`,
    roleLines,
    "2. Every character MUST have distinct motivation, relationships, secrets, initial knownInfo, currentGoal, and speechStyle.",
    "3. Do NOT include a Narrator character unless explicitly requested.",
    "4. Reuse locations naturally when characters return; keep location names identical.",
    "5. Each chapter MUST contain 2 to 5 concrete scenes and define distinct `newPlotProgress` that genuinely advances the plot.",
    mode === "long_40m"
      ? "6. ANTI-PADDING RULE FOR 40-MIN STORIES: Every single chapter 1..8 must introduce real plot progression, consequences, or subplot turns. Never repeat earlier discoveries, never pad with empty small talk, and keep secondary characters active across acts."
      : "6. Keep dramatic momentum tight across all 4 chapters.",
    "7. Return JSON only.",
  ].join("\n");
}

function buildLongPlanPrompt(params: StoryGenerationParams, budget: LongStoryBudget): string {
  const genreLine =
    params.genre === "custom" && params.customGenre?.trim()
      ? params.customGenre.trim()
      : params.customGenre?.trim()
        ? `${params.genre} (${params.customGenre.trim()})`
        : params.genre;
  const parts = [
    `Story premise: ${params.idea.trim()}`,
    `Genre: ${genreLine}`,
    `Language: ${params.language === "ru" ? "Russian (ru)" : "English (en)"}`,
    `Primary video format: ${params.format}`,
    `Content mode: ${budget.mode === "long_40m" ? "Long Story 40 minutes (8 chapters)" : "Long Story 20 minutes (4 chapters)"}`,
    `Target total word count: ${budget.targetWordRange[0]}–${budget.targetWordRange[1]} words (~${budget.wordsPerChapter} words per chapter).`,
    `Recommended scenes per chapter: ${budget.scenesPerChapter} (${budget.totalScenes} scenes total).`,
    `Named characters: ${Math.max(2, Math.min(12, Math.round(params.characterCount)))}.`,
    `Narrator: ${params.includeNarrator ? "allowed sparingly for transitions" : "DO NOT use a narrator — 100% character dialogue."}`,
  ];
  if (params.notes?.trim()) parts.push(`Additional user notes: ${params.notes.trim()}`);
  return parts.join("\n");
}

export function validateLongPlanResponse(
  raw: string,
  params: StoryGenerationParams,
  mode: "long_20m" | "long_40m",
): StoryBible {
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJson(raw));
  } catch (e) {
    throw new InvalidAiResponse([`Not valid JSON (${e instanceof Error ? e.message : String(e)})`]);
  }
  if (!isObj(parsed)) throw new InvalidAiResponse(["Root must be an object"]);

  const roles = mode === "long_40m" ? CHAPTER_ROLES_40M : CHAPTER_ROLES_20M;
  const budget = computeLongStoryBudget(mode, params.language);
  const problems: string[] = [];

  const title = isStr(parsed.title) && parsed.title.trim() ? parsed.title.trim() : "";
  if (!title) problems.push("title is missing");
  const synopsis = isStr(parsed.synopsis) && parsed.synopsis.trim() ? parsed.synopsis.trim() : "";
  if (!synopsis) problems.push("synopsis is missing");

  const worldDescription = isStr(parsed.worldDescription) ? parsed.worldDescription.trim() : "";
  const centralConflict = isStr(parsed.centralConflict) ? parsed.centralConflict.trim() : "";
  const climaxSummary = isStr(parsed.climaxSummary) ? parsed.climaxSummary.trim() : "";
  const resolutionSummary = isStr(parsed.resolutionSummary) ? parsed.resolutionSummary.trim() : "";

  const characters: BibleCharacter[] = [];
  const seenCharKeys = new Set<string>();
  if (!Array.isArray(parsed.characters) || parsed.characters.length === 0) {
    problems.push("characters must be a non-empty array");
  } else {
    for (const c of parsed.characters) {
      if (!isObj(c) || !isStr(c.name) || !c.name.trim()) continue;
      const name = cleanName(c.name);
      const key = nameKey(name);
      if (!key || seenCharKeys.has(key)) continue;
      if (!params.includeNarrator && (key === "narrator" || key === "рассказчик")) continue;
      seenCharKeys.add(key);
      characters.push({
        name,
        aliases: Array.isArray(c.aliases) ? c.aliases.filter(isStr).map(cleanName).filter(Boolean) : [],
        role: isStr(c.role) ? c.role.trim() : "",
        traits: isStr(c.traits) ? c.traits.trim() : "",
        relationships: isStr(c.relationships) ? c.relationships.trim() : "",
        speechStyle: isStr(c.speechStyle) ? c.speechStyle.trim() : "",
        motivation: isStr(c.motivation) ? c.motivation.trim() : "",
        secrets: isStr(c.secrets) ? c.secrets.trim() : "",
        knownInfo: isStr(c.knownInfo) ? c.knownInfo.trim() : "",
        currentGoal: isStr(c.currentGoal) ? c.currentGoal.trim() : "",
      });
    }
    if (characters.length === 0) problems.push("characters has no valid entries");
  }

  const locations: BibleLocation[] = [];
  const seenLocKeys = new Set<string>();
  if (!Array.isArray(parsed.locations) || parsed.locations.length === 0) {
    problems.push("locations must be a non-empty array");
  } else {
    for (const l of parsed.locations) {
      if (!isObj(l) || !isStr(l.name) || !l.name.trim()) continue;
      const name = cleanName(l.name);
      const key = nameKey(name);
      if (!key || seenLocKeys.has(key)) continue;
      seenLocKeys.add(key);
      locations.push({ name, description: isStr(l.description) ? l.description.trim() : "" });
    }
    if (locations.length === 0) problems.push("locations has no valid entries");
  }

  const initialItems: KeyStoryItem[] = Array.isArray(parsed.initialItems)
    ? parsed.initialItems
        .filter(isObj)
        .filter((it) => isStr(it.name) && it.name.trim().length > 0)
        .map((it) => ({
          name: (it.name as string).trim(),
          description: isStr(it.description) ? it.description.trim() : "",
          holderOrLocation: isStr(it.holderOrLocation) ? it.holderOrLocation.trim() : "",
        }))
    : [];

  const scenes: ScenePlanItem[] = [];
  const chapters: ChapterPlanItem[] = [];

  if (!Array.isArray(parsed.chapters) || parsed.chapters.length !== roles.length) {
    problems.push(`chapters must have exact length ${roles.length}`);
  } else {
    let globalSceneIdx = 1;
    parsed.chapters.forEach((ch, idx) => {
      if (!isObj(ch) || !isStr(ch.summary) || !ch.summary.trim()) {
        problems.push(`chapters[${idx}].summary is missing`);
        return;
      }
      const rawScenes = Array.isArray(ch.scenes) && ch.scenes.length > 0 ? ch.scenes : [];
      if (rawScenes.length === 0) {
        problems.push(`chapters[${idx}].scenes must be non-empty`);
        return;
      }
      const perChapterDuration = Math.round(budget.targetDurationSec / roles.length);
      const perSceneDuration = Math.max(30, Math.round(perChapterDuration / rawScenes.length));
      const sceneIndices: number[] = [];

      rawScenes.forEach((s, sIdx) => {
        if (!isObj(s)) return;
        const rawLoc = isStr(s.location) ? cleanName(s.location) : "";
        const matchedLoc = locations.find((l) => nameKey(l.name) === nameKey(rawLoc)) ?? locations[0];
        const sNum = globalSceneIdx++;
        sceneIndices.push(sNum);
        scenes.push({
          index: sNum,
          title: isStr(s.title) && s.title.trim() ? s.title.trim() : `Ch ${idx + 1}.${sIdx + 1}`,
          location: matchedLoc ? matchedLoc.name : rawLoc,
          participants: Array.isArray(s.participants)
            ? s.participants.filter(isStr).map(cleanName).filter(Boolean)
            : characters.slice(0, 2).map((c) => c.name),
          summary: isStr(s.summary) && s.summary.trim() ? s.summary.trim() : (ch.summary as string).trim(),
          transition: s.transition === "fade" || sIdx === 0 ? "fade" : "cut",
          targetDurationSec: perSceneDuration,
        });
      });

      const role = roles[idx]!;
      chapters.push({
        index: idx + 1,
        role,
        title:
          isStr(ch.title) && ch.title.trim()
            ? ch.title.trim()
            : CHAPTER_ROLE_DESCRIPTION[role][params.language],
        summary: (ch.summary as string).trim(),
        keyEvents: Array.isArray(ch.keyEvents)
          ? ch.keyEvents.filter(isStr).map((e) => e.trim()).filter(Boolean)
          : [],
        conflictFocus: isStr(ch.conflictFocus) ? ch.conflictFocus.trim() : centralConflict,
        newPlotProgress: isStr(ch.newPlotProgress) && ch.newPlotProgress.trim()
          ? ch.newPlotProgress.trim()
          : (ch.summary as string).trim(),
        sceneIndices,
        targetDurationSec: perChapterDuration,
        targetWords: budget.wordsPerChapter,
      });
    });
  }

  if (problems.length > 0) throw new InvalidAiResponse(problems);

  return {
    version: 1,
    title,
    synopsis,
    params: {
      ...params,
      targetDurationSec: budget.targetDurationSec,
      contentMode: mode,
    },
    characters,
    locations,
    scenes,
    contentMode: mode,
    worldDescription,
    centralConflict,
    climaxSummary,
    resolutionSummary,
    initialItems,
    chapters,
  };
}

export async function generateLongStoryPlan(opts: {
  params: StoryGenerationParams;
  mode: "long_20m" | "long_40m";
  transport: GeminiTransport;
  model?: string;
  signal?: AbortSignal;
}): Promise<StoryBible> {
  if (!opts.params.idea.trim()) {
    throw new InvalidAiResponse(["Story idea must not be empty"]);
  }
  const model = opts.model?.trim() || DEFAULT_GEMINI_MODEL;
  const budget = computeLongStoryBudget(opts.mode, opts.params.language);
  return callWithRetry(
    {
      transport: opts.transport,
      model,
      system: longPlanSystemPrompt(opts.params.language, opts.mode),
      prompt: buildLongPlanPrompt(opts.params, budget),
      schema: LONG_STORY_PLAN_SCHEMA as unknown as Record<string, unknown>,
      temperature: PLAN_TEMPERATURE,
      signal: opts.signal,
    },
    (raw) => validateLongPlanResponse(raw, opts.params, opts.mode),
  );
}

// ---------- Living Story Bible Memory & Chapter Manifest Initialization ----------

export function cloneWorldMemory(mem: StoryWorldMemory): StoryWorldMemory {
  const characterKnowledge: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(mem.characterKnowledge)) {
    characterKnowledge[k] = [...v];
  }
  return {
    worldDescription: mem.worldDescription,
    centralConflict: mem.centralConflict,
    characterMotivations: { ...mem.characterMotivations },
    characterSecrets: { ...mem.characterSecrets },
    characterKnowledge,
    relationshipState: { ...mem.relationshipState },
    occurredEvents: [...mem.occurredEvents],
    openPlotThreads: [...mem.openPlotThreads],
    resolvedPlotThreads: [...mem.resolvedPlotThreads],
    keyItems: mem.keyItems.map((it) => ({ ...it })),
    currentGoals: [...mem.currentGoals],
    timelineLog: mem.timelineLog.map((t) => ({ ...t })),
  };
}

export function createInitialWorldMemory(bible: StoryBible): StoryWorldMemory {
  const characterMotivations: Record<string, string> = {};
  const characterSecrets: Record<string, string> = {};
  const characterKnowledge: Record<string, string[]> = {};
  const relationshipState: Record<string, string> = {};
  const currentGoals: string[] = [];

  for (const ch of bible.characters) {
    if (ch.motivation?.trim()) characterMotivations[ch.name] = ch.motivation.trim();
    if (ch.secrets?.trim()) characterSecrets[ch.name] = ch.secrets.trim();
    characterKnowledge[ch.name] = ch.knownInfo?.trim() ? [ch.knownInfo.trim()] : [];
    if (ch.relationships.trim()) relationshipState[ch.name] = ch.relationships.trim();
    if (ch.currentGoal?.trim()) currentGoals.push(`${ch.name}: ${ch.currentGoal.trim()}`);
  }

  const openPlotThreads: string[] = [];
  if (bible.centralConflict?.trim()) openPlotThreads.push(bible.centralConflict.trim());

  return {
    worldDescription: bible.worldDescription?.trim() || bible.synopsis,
    centralConflict: bible.centralConflict?.trim() || bible.synopsis,
    characterMotivations,
    characterSecrets,
    characterKnowledge,
    relationshipState,
    occurredEvents: [],
    openPlotThreads,
    resolvedPlotThreads: [],
    keyItems: (bible.initialItems ?? []).map((it) => ({ ...it })),
    currentGoals,
    timelineLog: [],
  };
}

export function createInitialChapterManifest(
  bible: StoryBible,
  now = () => new Date().toISOString(),
): ChapterManifest {
  const mode: "long_20m" | "long_40m" = bible.contentMode === "long_40m" ? "long_40m" : "long_20m";
  const budget = computeLongStoryBudget(mode, bible.params.language);
  const roles = mode === "long_40m" ? CHAPTER_ROLES_40M : CHAPTER_ROLES_20M;
  const ts = now();

  const plannedChapters: ChapterPlanItem[] =
    bible.chapters && bible.chapters.length > 0
      ? bible.chapters
      : roles.map((role, idx) => {
          const perChap = Math.max(1, Math.ceil(bible.scenes.length / roles.length));
          const slice = bible.scenes.slice(idx * perChap, (idx + 1) * perChap);
          return {
            index: idx + 1,
            role,
            title: CHAPTER_ROLE_DESCRIPTION[role][bible.params.language],
            summary: slice.map((s) => s.summary).join(" "),
            keyEvents: slice.map((s) => s.title),
            conflictFocus: bible.centralConflict ?? bible.synopsis,
            newPlotProgress: slice[0]?.summary ?? bible.synopsis,
            sceneIndices: slice.map((s) => s.index),
            targetDurationSec: Math.round(budget.targetDurationSec / roles.length),
            targetWords: budget.wordsPerChapter,
          };
        });

  const chapters: ChapterProductionItem[] = plannedChapters.map((ch) => ({
    index: ch.index,
    role: ch.role,
    title: ch.title,
    summary: ch.summary,
    keyEvents: [...ch.keyEvents],
    conflictFocus: ch.conflictFocus,
    newPlotProgress: ch.newPlotProgress,
    sceneIndices: [...ch.sceneIndices],
    targetDurationSec: ch.targetDurationSec,
    targetWords: ch.targetWords,
    status: "pending",
    lineIds: [],
    wordCount: 0,
    estimatedSpeechSec: 0,
  }));

  return {
    version: 1,
    mode,
    targetDurationSec: budget.targetDurationSec,
    targetWordRange: budget.targetWordRange,
    chapters,
    worldMemory: createInitialWorldMemory(bible),
    createdAt: ts,
    updatedAt: ts,
  };
}

/**
 * Normalizes a `ChapterManifest` after an unexpected app restart or crash:
 * resets any chapter stuck in `"generating"` back to `"pending"` while preserving all `"completed"` chapters.
 */
export function normalizeRecoveredChapters(
  manifest: ChapterManifest,
  now = () => new Date().toISOString(),
): ChapterManifest {
  let touched = false;
  const chapters = manifest.chapters.map((ch) => {
    if (ch.status !== "generating") return ch;
    touched = true;
    return {
      ...ch,
      status: "pending" as const,
      lastError: ch.lastError ?? "Interrupted before completion",
    };
  });
  return touched ? { ...manifest, chapters, updatedAt: now() } : manifest;
}

export function applyChapterMemoryUpdate(
  prev: StoryWorldMemory,
  chapter: { index: number; title: string },
  delta: ChapterMemoryDelta,
): StoryWorldMemory {
  const next = cloneWorldMemory(prev);

  for (const ev of delta.newEvents) {
    const clean = ev.trim();
    if (clean && !next.occurredEvents.includes(clean)) {
      next.occurredEvents.push(clean);
    }
  }

  const resolvedSet = new Set(delta.newlyResolvedThreads.map((t) => t.trim().toLowerCase()).filter(Boolean));
  if (resolvedSet.size > 0) {
    next.openPlotThreads = next.openPlotThreads.filter((th) => !resolvedSet.has(th.toLowerCase()));
    for (const r of delta.newlyResolvedThreads) {
      const clean = r.trim();
      if (clean && !next.resolvedPlotThreads.includes(clean)) {
        next.resolvedPlotThreads.push(clean);
      }
    }
  }

  for (const th of delta.newOpenThreads) {
    const clean = th.trim();
    if (clean && !next.openPlotThreads.includes(clean) && !next.resolvedPlotThreads.includes(clean)) {
      next.openPlotThreads.push(clean);
    }
  }

  for (const ku of delta.knowledgeUpdates) {
    const charName = ku.character.trim();
    const learned = ku.learned.trim();
    if (!charName || !learned) continue;
    const matchedKey =
      Object.keys(next.characterKnowledge).find((k) => nameKey(k) === nameKey(charName)) ?? charName;
    const list = next.characterKnowledge[matchedKey] ?? [];
    if (!list.includes(learned)) {
      next.characterKnowledge[matchedKey] = [...list, learned];
    }
  }

  for (const ru of delta.relationshipUpdates) {
    const pair = ru.characters.trim();
    const state = ru.state.trim();
    if (pair && state) next.relationshipState[pair] = state;
  }

  for (const iu of delta.itemUpdates) {
    const itemName = iu.name.trim();
    if (!itemName) continue;
    const existingIdx = next.keyItems.findIndex((x) => nameKey(x.name) === nameKey(itemName));
    const entry: KeyStoryItem = {
      name: itemName,
      description: iu.description.trim() || (existingIdx >= 0 ? next.keyItems[existingIdx]!.description : ""),
      holderOrLocation: iu.holderOrLocation.trim(),
    };
    if (existingIdx >= 0) next.keyItems[existingIdx] = entry;
    else next.keyItems.push(entry);
  }

  if (delta.nextGoals.length > 0) {
    next.currentGoals = delta.nextGoals.map((g) => g.trim()).filter(Boolean);
  }

  const summary = delta.chapterSummary.trim();
  const existingLogIdx = next.timelineLog.findIndex((t) => t.chapterIndex === chapter.index);
  const logEntry = { chapterIndex: chapter.index, title: chapter.title, summary };
  if (existingLogIdx >= 0) next.timelineLog[existingLogIdx] = logEntry;
  else next.timelineLog.push(logEntry);
  next.timelineLog.sort((a, b) => a.chapterIndex - b.chapterIndex);

  return next;
}

// ---------- Chapter Generation Prompting & Validation ----------

function chapterSystemPrompt(
  lang: StoryGenerationParams["language"],
  includeNarrator: boolean,
  mode: "long_20m" | "long_40m",
): string {
  const langName = lang === "ru" ? "Russian" : "English";
  return [
    "You are writing one full chapter of a feature-length Roblox story movie for YouTube.",
    `Write all dialogue, intonation hints, physical actions, and memoryUpdate fields in ${langName}.`,
    "Strict continuity & anti-padding rules:",
    "1. Use ONLY exact character names and exact location names from the Story Bible, and set sceneIndex on every line to the integer Scene index from 'Scenes in this chapter' in non-decreasing order.",
    includeNarrator
      ? "2. Narration lines are allowed only sparingly for time/place transitions (kind='narration', speaker=null)."
      : "2. DO NOT generate narration or a Narrator. Every line MUST have kind='dialogue'.",
    `3. emotion must be one of: ${EMOTIONS.join(", ")}. Keep emotion, intonation, and action independent.`,
    "4. CHARACTER MEMORY: Respect what each character currently knows (`characterKnowledge`) and hides (`characterSecrets`). Never make a character forget prior events or suddenly change personality without cause.",
    mode === "long_40m"
      ? "5. 40-MINUTE ANTI-PADDING RULE: Every scene MUST drive new events, decisions, or consequences (`newPlotProgress`). NEVER repeat already occurred events, NEVER re-explain already resolved threads, NEVER pad with empty greetings or circular small talk, and give scheduled secondary characters meaningful agency."
      : "5. Drive the chapter's conflict and newPlotProgress cleanly from opening scene to chapter cliffhanger/turn.",
    "6. Return JSON only matching the schema.",
  ].join("\n");
}

function buildChapterPrompt(opts: {
  bible: StoryBible;
  chapter: ChapterProductionItem;
  allChapters: ChapterProductionItem[];
  memory: StoryWorldMemory;
  tailLines: { speaker: string; text: string }[];
  targetWords: number;
  minLines: number;
  maxLines: number;
  adjustmentNote: string | null;
  lookaheadSummary?: string;
  userInstruction?: string;
}): string {
  const { bible, chapter, allChapters, memory, tailLines } = opts;
  const parts: string[] = [];

  const genreLine =
    bible.params.genre === "custom" && bible.params.customGenre?.trim()
      ? bible.params.customGenre.trim()
      : bible.params.customGenre?.trim()
        ? `${bible.params.genre} (${bible.params.customGenre.trim()})`
        : bible.params.genre;

  parts.push(
    `Story Title: ${bible.title}\n` +
      `Genre: ${genreLine} | Content mode: ${bible.contentMode ?? bible.params.contentMode ?? "long_20m"}\n` +
      `Synopsis: ${bible.synopsis}\n` +
      `World: ${memory.worldDescription}\n` +
      `Central Conflict: ${memory.centralConflict}` +
      (bible.climaxSummary?.trim() ? `\nPlanned Climax: ${bible.climaxSummary.trim()}` : "") +
      (bible.resolutionSummary?.trim() ? `\nPlanned Resolution: ${bible.resolutionSummary.trim()}` : ""),
  );

  if (bible.params.notes?.trim()) {
    parts.push(`Story Concept & Style Guidelines (maintain across all chapters):\n${bible.params.notes.trim()}`);
  }

  parts.push(
    "Characters & Living State (use exact names):\n" +
      bible.characters
        .map((c) => {
          const mot = memory.characterMotivations[c.name] || c.motivation || "";
          const sec = memory.characterSecrets[c.name] || c.secrets || "";
          const rel = memory.relationshipState[c.name] || c.relationships || "";
          const known = (memory.characterKnowledge[c.name] ?? []).join("; ");
          return `- ${c.name} (${c.role}): ${c.traits}. Speech: ${c.speechStyle}` +
            (mot ? ` | Motivation: ${mot}` : "") +
            (rel ? ` | Relationships: ${rel}` : "") +
            (sec ? ` | Secret: ${sec}` : "") +
            (known ? ` | Knows: ${known}` : "");
        })
        .join("\n"),
  );

  parts.push("Locations (use exact names):\n" + bible.locations.map((l) => `- ${l.name}: ${l.description}`).join("\n"));

  if (memory.keyItems.length > 0) {
    parts.push(
      "Important Items & Current Holders/Locations:\n" +
        memory.keyItems.map((it) => `- ${it.name} [${it.holderOrLocation}]: ${it.description}`).join("\n"),
    );
  }

  parts.push(
    "Master Chapter Arc:\n" +
      allChapters
        .map((ch) => {
          const tag = ch.index === chapter.index ? "[WRITE THIS CHAPTER NOW]" : ch.index < chapter.index ? "[COMPLETED]" : "[UPCOMING]";
          return `Chapter ${ch.index} ${tag} — "${ch.title}" (${CHAPTER_ROLE_DESCRIPTION[ch.role][bible.params.language]}): ${ch.summary}`;
        })
        .join("\n"),
  );

  if (memory.timelineLog.length > 0) {
    parts.push(
      "Chronology of Completed Chapters:\n" +
        memory.timelineLog.map((t) => `- Ch ${t.chapterIndex} (${t.title}): ${t.summary}`).join("\n"),
    );
  }

  if (memory.occurredEvents.length > 0 || memory.resolvedPlotThreads.length > 0) {
    const established = [
      ...memory.occurredEvents.map((e) => `- [Occurred] ${e}`),
      ...memory.resolvedPlotThreads.map((r) => `- [Already Resolved — DO NOT re-explain] ${r}`),
    ];
    parts.push("ALREADY ESTABLISHED EVENTS (maintain continuity, NEVER repeat these beats):\n" + established.join("\n"));
  }

  if (memory.openPlotThreads.length > 0) {
    parts.push("Active Open Plot Threads:\n" + memory.openPlotThreads.map((t) => `- ${t}`).join("\n"));
  }

  if (memory.currentGoals.length > 0) {
    parts.push("Current Character Goals Entering This Chapter:\n" + memory.currentGoals.map((g) => `- ${g}`).join("\n"));
  }

  if (tailLines.length > 0) {
    parts.push(
      "Final lines of previous chapter (continue naturally, do NOT repeat):\n" +
        tailLines.map((l) => `${l.speaker}: ${l.text}`).join("\n"),
    );
  }

  const chapterScenes = bible.scenes.filter((s) => chapter.sceneIndices.includes(s.index));
  parts.push(
    `CHAPTER ${chapter.index} SPECIFICATION:\n` +
      `Title: "${chapter.title}"\n` +
      `Narrative Role: ${CHAPTER_ROLE_DESCRIPTION[chapter.role][bible.params.language]}\n` +
      `Conflict Focus: ${chapter.conflictFocus}\n` +
      `Mandatory New Plot Progress: ${chapter.newPlotProgress}\n` +
      (chapter.keyEvents.length > 0 ? `Key Events to Cover: ${chapter.keyEvents.join("; ")}\n` : "") +
      "Scenes in this chapter:\n" +
      chapterScenes
        .map(
          (s) =>
            `  - Scene ${s.index} "${s.title}" | Location: ${s.location} | Transition: ${s.transition} | Participants: ${s.participants.join(", ")} | Goal: ${s.summary}`,
        )
        .join("\n"),
  );

  if (opts.lookaheadSummary) {
    parts.push(
      `Bridge smoothly into the start of Chapter ${chapter.index + 1} (do NOT write Chapter ${chapter.index + 1} yet, just end Chapter ${chapter.index} compatibly): ${opts.lookaheadSummary}`,
    );
  }

  if (opts.userInstruction?.trim()) {
    parts.push(`User revision note for this chapter: ${opts.userInstruction.trim()}`);
  }

  parts.push(
    `Target volume for Chapter ${chapter.index}: ~${opts.targetWords} words (${opts.minLines}–${opts.maxLines} dialogue lines).` +
      (opts.adjustmentNote ? ` ${opts.adjustmentNote}` : ""),
  );

  return parts.join("\n\n");
}

export function validateChapterScriptResponse(
  raw: string,
  opts?: ValidateSceneIndexOptions,
): {
  lines: RawGeneratedLine[];
  memoryUpdate: ChapterMemoryDelta;
  hasSceneIndices: boolean;
  coveredSceneIndices: number[];
  missingSceneIndices: number[];
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJson(raw));
  } catch (e) {
    throw new InvalidAiResponse([`Not valid JSON (${e instanceof Error ? e.message : String(e)})`]);
  }
  if (!isObj(parsed)) throw new InvalidAiResponse(["Root must be an object"]);
  if (!Array.isArray(parsed.lines) || parsed.lines.length === 0) {
    throw new InvalidAiResponse(["lines must be a non-empty array"]);
  }

  const problems: string[] = [];
  const rawSceneIndices: unknown[] = [];
  const lines: RawGeneratedLine[] = [];
  parsed.lines.forEach((r, i) => {
    if (!isObj(r)) return void problems.push(`lines[${i}] must be an object`);
    if (!isStr(r.text) || !r.text.trim()) return void problems.push(`lines[${i}].text is missing`);
    if (r.kind !== "dialogue" && r.kind !== "narration") return void problems.push(`lines[${i}].kind is invalid`);
    rawSceneIndices.push(r.sceneIndex);
    lines.push({
      kind: r.kind,
      speaker: isStr(r.speaker) && r.speaker.trim() ? r.speaker.trim() : null,
      text: r.text.trim(),
      emotion: isStr(r.emotion) ? r.emotion : "neutral",
      intonation: isStr(r.intonation) ? r.intonation : "",
      action: isStr(r.action) ? r.action : "",
      location: isStr(r.location) ? r.location : "",
      transition: r.transition === "fade" ? "fade" : "cut",
    });
  });
  if (problems.length > 0) throw new InvalidAiResponse(problems);

  const idxCheck = resolveRawLineSceneIndices(rawSceneIndices, opts);
  if (idxCheck.problems.length > 0) throw new InvalidAiResponse(idxCheck.problems);
  idxCheck.sceneIndices.forEach((sceneIdx, idx) => {
    if (sceneIdx !== undefined) {
      lines[idx]!.sceneIndex = sceneIdx;
    }
  });

  const mu = isObj(parsed.memoryUpdate) ? parsed.memoryUpdate : {};
  const strArr = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter(isStr).map((s) => s.trim()).filter(Boolean) : [];

  const memoryUpdate: ChapterMemoryDelta = {
    chapterSummary: isStr(mu.chapterSummary) ? mu.chapterSummary.trim() : "",
    newEvents: strArr(mu.newEvents),
    newlyResolvedThreads: strArr(mu.newlyResolvedThreads),
    newOpenThreads: strArr(mu.newOpenThreads),
    knowledgeUpdates: Array.isArray(mu.knowledgeUpdates)
      ? mu.knowledgeUpdates
          .filter(isObj)
          .filter((x) => isStr(x.character) && isStr(x.learned))
          .map((x) => ({ character: (x.character as string).trim(), learned: (x.learned as string).trim() }))
      : [],
    relationshipUpdates: Array.isArray(mu.relationshipUpdates)
      ? mu.relationshipUpdates
          .filter(isObj)
          .filter((x) => isStr(x.characters) && isStr(x.state))
          .map((x) => ({ characters: (x.characters as string).trim(), state: (x.state as string).trim() }))
      : [],
    itemUpdates: Array.isArray(mu.itemUpdates)
      ? mu.itemUpdates
          .filter(isObj)
          .filter((x) => isStr(x.name))
          .map((x) => ({
            name: (x.name as string).trim(),
            description: isStr(x.description) ? x.description.trim() : "",
            holderOrLocation: isStr(x.holderOrLocation) ? x.holderOrLocation.trim() : "",
          }))
      : [],
    nextGoals: strArr(mu.nextGoals),
  };

  return {
    lines,
    memoryUpdate,
    hasSceneIndices: idxCheck.hasAnyProvided,
    coveredSceneIndices: idxCheck.coveredSceneIndices,
    missingSceneIndices: idxCheck.missingSceneIndices,
  };
}

/**
 * Anti-repetition filter for 20-min and 40-min stories: removes accidental verbatim echo lines
 * (`>= 5` words) that already appeared identically in earlier chapters while always keeping at least 1 line.
 */
function filterRepeatedDialogueLines(
  newRawLines: RawGeneratedLine[],
  priorTextsNormalized: ReadonlySet<string>,
): RawGeneratedLine[] {
  const seenInChapter = new Set<string>();
  const filtered: RawGeneratedLine[] = [];
  for (const line of newRawLines) {
    const norm = line.text.trim().toLowerCase().replace(/\s+/g, " ");
    const words = countWords(norm);
    if (words >= 5 && (priorTextsNormalized.has(norm) || seenInChapter.has(norm))) {
      continue;
    }
    if (words >= 5) seenInChapter.add(norm);
    filtered.push(line);
  }
  return filtered.length > 0 ? filtered : newRawLines.slice(0, 1);
}

// ---------- Chapter Production Assembly & Duration / Audio Helpers ----------

export function computeChapterAudioStats(
  chapterManifest: ChapterManifest,
  analysis: Analysis | null,
  audioManifest?: AudioManifest | null,
  audioFileExists?: Record<string, boolean>,
  lineStatuses?: Record<string, LineAudioStatus>,
): ChapterAudioStat[] {
  const lineById = new Map((analysis?.lines ?? []).map((l) => [l.id, l]));
  const lang = analysis?.language ?? "ru";

  return chapterManifest.chapters.map((ch) => {
    let totalVoicedTargets = 0;
    let readyWavCount = 0;
    let staleWavCount = 0;
    let missingWavCount = 0;
    let actualWavDurationSec = 0;
    let estimatedRemainingSec = 0;

    for (const lid of ch.lineIds) {
      const line = lineById.get(lid);
      if (!line || !line.included) continue;
      totalVoicedTargets++;
      const entry = audioManifest?.lines[lid];
      const knownStatus = lineStatuses?.[lid];
      const exists = entry
        ? knownStatus !== undefined
          ? knownStatus === "ready" || knownStatus === "stale"
          : audioFileExists
            ? Boolean(audioFileExists[entry.file] ?? audioFileExists[lid])
            : entry.durationSec > 0
        : false;
      if (entry && exists && entry.durationSec > 0) {
        if (knownStatus === "stale") {
          staleWavCount++;
        } else {
          readyWavCount++;
        }
        actualWavDurationSec += entry.durationSec;
      } else {
        missingWavCount++;
        estimatedRemainingSec += estimateDurationSec(line.text, lang);
      }
    }

    const roundedActual = Math.round(actualWavDurationSec * 10) / 10;
    const roundedRem = Math.round(estimatedRemainingSec * 10) / 10;
    return {
      chapterIndex: ch.index,
      totalVoicedTargets,
      readyWavCount,
      staleWavCount,
      missingWavCount,
      actualWavDurationSec: roundedActual,
      estimatedRemainingSec: roundedRem,
      effectiveDurationSec: Math.round((actualWavDurationSec + estimatedRemainingSec) * 10) / 10,
      isFullyVoiced: totalVoicedTargets > 0 && missingWavCount === 0 && staleWavCount === 0,
    };
  });
}

async function buildSyncedLongStorySnapshot(opts: {
  provider?: "gemini" | "chatgpt";
  bible: StoryBible;
  existingAnalysis: Analysis | null;
  existingBibleState?: StoryBibleState | null;
  chapterLinesByIndex: Map<number, AnalysisLine[]>;
  chapterManifest: ChapterManifest;
  model: string;
  bibleStatus: StoryBibleState["status"];
  extraCompletedSceneIndices?: readonly number[];
  lastError?: string;
  ts: string;
}): Promise<{
  analysis: Analysis;
  scriptText: string;
  bibleState: StoryBibleState;
  chapterManifest: ChapterManifest;
}> {
  const {
    bible,
    existingAnalysis,
    existingBibleState,
    chapterLinesByIndex,
    chapterManifest,
    model,
    extraCompletedSceneIndices,
    ts,
  } = opts;

  const builder = existingAnalysis ? createBuilderFromAnalysis(existingAnalysis, bible) : createBuilderFromBible(bible);
  // Assemble `builder.lines` in strict chapter order 1..N while keeping EVERY untouched chapter's `AnalysisLine`
  // objects (and exact `line.id`s!) byte-identical so existing WAVs in `audio/manifest.json` stay 100% valid!
  const orderedLines: AnalysisLine[] = [];
  for (const ch of chapterManifest.chapters) {
    const chLines = chapterLinesByIndex.get(ch.index) ?? [];
    for (const l of chLines) orderedLines.push(l);
  }
  builder.lines = orderedLines;

  const draft = builder.build({ method: "gemini-generated", model, scriptSha256: "", now: ts });
  const scriptText = renderScriptFromAnalysis(draft);
  const sha = await sha256Hex(scriptText);
  const analysis: Analysis = {
    ...draft,
    provider: opts.provider ?? "gemini",
    basedOnScriptSha256: sha,
    createdAt: existingAnalysis?.createdAt ?? ts,
    updatedAt: ts,
  };

  const completedScenes: number[] = [];
  for (const ch of chapterManifest.chapters) {
    if (ch.status === "completed") {
      for (const sIdx of ch.sceneIndices) {
        if (!completedScenes.includes(sIdx)) completedScenes.push(sIdx);
      }
    }
  }
  if (extraCompletedSceneIndices) {
    for (const sIdx of extraCompletedSceneIndices) {
      if (!completedScenes.includes(sIdx)) completedScenes.push(sIdx);
    }
  }
  completedScenes.sort((a, b) => a - b);

  const prevSnapshots = existingBibleState?.aiLineSnapshots ?? {};
  const freshSnapshots = buildAiLineSnapshots(analysis.lines);
  const mergedSnapshots: Record<string, string> = {};
  for (const l of analysis.lines) {
    mergedSnapshots[l.id] = prevSnapshots[l.id] ?? freshSnapshots[l.id] ?? lineFingerprint(l);
  }

  const bibleState: StoryBibleState = {
    version: 1,
    bible,
    model,
    provider: opts.provider ?? "gemini",
    status: opts.bibleStatus,
    completedScenes,
    rollingSummary: chapterManifest.worldMemory.timelineLog.map(
      (t) => `Ch ${t.chapterIndex} (${t.title}): ${t.summary}`,
    ),
    aiLineSnapshots: mergedSnapshots,
    ...(opts.lastError ? { lastError: opts.lastError } : {}),
    updatedAt: ts,
  };

  return {
    analysis,
    scriptText,
    bibleState,
    chapterManifest: { ...chapterManifest, updatedAt: ts },
  };
}

function extractChapterLinesMap(
  chapterManifest: ChapterManifest,
  analysis: Analysis | null,
): Map<number, AnalysisLine[]> {
  const map = new Map<number, AnalysisLine[]>();
  const lineById = new Map((analysis?.lines ?? []).map((l) => [l.id, l]));
  for (const ch of chapterManifest.chapters) {
    const lines = ch.lineIds.map((id) => lineById.get(id)).filter((l): l is AnalysisLine => Boolean(l));
    map.set(ch.index, lines);
  }
  return map;
}

// ---------- V4.4 Sequential Chapter Production & Resume ----------

export interface ChapterProductionSnapshot {
  analysis: Analysis;
  scriptText: string;
  bibleState: StoryBibleState;
  chapterManifest: ChapterManifest;
  completedChapterCount: number;
  totalChapters: number;
  activeChapterIndex?: number;
}

export interface RunChapterProductionOptions {
  bible: StoryBible;
  chapterManifest: ChapterManifest;
  existingAnalysis?: Analysis | null;
  existingBibleState?: StoryBibleState | null;
  audioManifest?: AudioManifest | null;
  transport: GeminiTransport;
  model?: string;
  signal?: AbortSignal;
  now?: () => string;
  onChapterComplete?: (snapshot: ChapterProductionSnapshot) => void | Promise<void>;
  onInterrupted?: (snapshot: ChapterProductionSnapshot & { error: unknown }) => void | Promise<void>;
}

/**
 * Generates remaining `"pending"` or `"failed"` chapters sequentially (`1 -> N`),
 * passing the cumulative `StoryWorldMemory` and tail dialogue from chapter `k` into chapter `k+1`,
 * and checkpointing after EVERY completed chapter so a failure on chapter 6 of 8 never loses chapters 1–5.
 */
export async function runChapterProduction(
  opts: RunChapterProductionOptions,
): Promise<ChapterProductionSnapshot> {
  const now = opts.now ?? (() => new Date().toISOString());
  const model = opts.model?.trim() || opts.existingBibleState?.model || DEFAULT_GEMINI_MODEL;
  const { bible } = opts;

  let manifest = normalizeRecoveredChapters(opts.chapterManifest, now);
  let currentAnalysis = opts.existingAnalysis ?? null;
  let currentBibleState = opts.existingBibleState ?? null;
  const chapterLinesMap = extractChapterLinesMap(manifest, currentAnalysis);

  const totalChapters = manifest.chapters.length;
  const system = chapterSystemPrompt(bible.params.language, Boolean(bible.params.includeNarrator), manifest.mode);

  for (let i = 0; i < manifest.chapters.length; i++) {
    const chapter = manifest.chapters[i]!;
    if (chapter.status === "completed" && (chapterLinesMap.get(chapter.index)?.length ?? 0) > 0) {
      continue;
    }

    if (opts.signal?.aborted) {
      const snap = await buildSyncedLongStorySnapshot({
      provider: opts.transport.provider,
        bible,
        existingAnalysis: currentAnalysis,
        existingBibleState: currentBibleState,
        chapterLinesByIndex: chapterLinesMap,
        chapterManifest: manifest,
        model,
        bibleStatus: "cancelled",
        ts: now(),
      });
      const out: ChapterProductionSnapshot = {
        ...snap,
        completedChapterCount: manifest.chapters.filter((c) => c.status === "completed").length,
        totalChapters,
      };
      await opts.onInterrupted?.({ ...out, error: new AnalysisCancelled() });
      throw new AnalysisCancelled();
    }

    // Compute adaptive target duration using actual WAV durations (where voiced) + speech estimates of completed chapters
    const stats = computeChapterAudioStats(manifest, currentAnalysis, opts.audioManifest);
    const completedChapters = manifest.chapters.filter((c) => c.status === "completed");
    const accumulatedDurationSec = stats
      .filter((st) => completedChapters.some((c) => c.index === st.chapterIndex))
      .reduce((acc, st) => acc + st.effectiveDurationSec, 0);

    const pacing = computeChapterPacingTarget({
      mode: manifest.mode,
      lang: bible.params.language,
      completedChapterCount: completedChapters.length,
      accumulatedDurationSec,
    });

    // Tail lines from the latest completed prior chapter
    const charById = new Map((currentAnalysis?.characters ?? []).map((c) => [c.id, c.name]));
    let priorLines: AnalysisLine[] = [];
    for (let p = i - 1; p >= 0; p--) {
      const pl = chapterLinesMap.get(manifest.chapters[p]!.index) ?? [];
      if (pl.length > 0) {
        priorLines = pl;
        break;
      }
    }
    const tailLines = priorLines.slice(-TAIL_LINES_COUNT).map((l) => ({
      speaker: (l.speakerId ? charById.get(l.speakerId) : null) ?? "Narrator",
      text: l.text,
    }));

    const priorTextsNormalized = new Set<string>();
    for (const [, lines] of chapterLinesMap) {
      for (const l of lines) {
        priorTextsNormalized.add(l.text.trim().toLowerCase().replace(/\s+/g, " "));
      }
    }

    const memoryBefore = cloneWorldMemory(manifest.worldMemory);
    const prompt = buildChapterPrompt({
      bible,
      chapter,
      allChapters: manifest.chapters,
      memory: memoryBefore,
      tailLines,
      targetWords: pacing.targetWords,
      minLines: pacing.minLines,
      maxLines: pacing.maxLines,
      adjustmentNote: pacing.adjustmentNote,
    });

    const chapterScenes = bible.scenes.filter((s) => chapter.sceneIndices.includes(s.index));
    const chapterSceneIndices = chapterScenes.map((s) => s.index);
    let partialCoveredIndices: number[] | undefined;

    try {
      const generated = await callWithRetry(
        {
          transport: opts.transport,
          model,
          system,
          prompt,
          schema: CHAPTER_SCRIPT_SCHEMA as unknown as Record<string, unknown>,
          temperature: CHAPTER_TEMPERATURE,
          signal: opts.signal,
        },
        (raw, attempt, maxAttempts) =>
          validateChapterScriptResponse(raw, {
            expectedSceneIndices: chapterSceneIndices,
            strictSceneIndex: attempt < maxAttempts,
          }),
      );

      const dedupedRaw = filterRepeatedDialogueLines(generated.lines, priorTextsNormalized);
      const tempBuilder = currentAnalysis
        ? createBuilderFromAnalysis(currentAnalysis, bible)
        : createBuilderFromBible(bible);
      const firstChapterScene = chapterScenes[0];
      const fallbackLoc = firstChapterScene?.location ?? bible.locations[0]?.name ?? "";
      const newChapterLines = appendGeneratedLines(tempBuilder, dedupedRaw, {
        bible,
        fallbackLocationName: fallbackLoc,
        startNewScene: tempBuilder.lines.length > 0,
        batchScenes: chapterScenes,
      });

      chapterLinesMap.set(chapter.index, newChapterLines);
      const wordCount = countLinesWords(newChapterLines);
      const estimatedSpeechSec =
        Math.round(
          newChapterLines
            .filter((l) => l.included)
            .reduce((sum, l) => sum + estimateDurationSec(l.text, bible.params.language), 0) * 10,
        ) / 10;

      if (generated.hasSceneIndices && generated.missingSceneIndices.length > 0) {
        partialCoveredIndices = generated.coveredSceneIndices;
        currentAnalysis = tempBuilder.build({ method: "gemini-generated", model, scriptSha256: "", now: now() });
        manifest = {
          ...manifest,
          chapters: manifest.chapters.map((c, idx) =>
            idx === i
              ? {
                  ...c,
                  lineIds: newChapterLines.map((l) => l.id),
                  wordCount,
                  estimatedSpeechSec,
                }
              : c,
          ),
        };
        throw new InvalidAiResponse([
          `Incomplete chapter scene coverage after ${MAX_ATTEMPTS} attempts: missing sceneIndex [${generated.missingSceneIndices.join(",")}]`,
        ]);
      }

      const memoryAfter = applyChapterMemoryUpdate(memoryBefore, chapter, generated.memoryUpdate);

      const ts = now();
      const updatedChapters = manifest.chapters.map((c, idx) =>
        idx === i
          ? {
              ...c,
              status: "completed" as const,
              lineIds: newChapterLines.map((l) => l.id),
              wordCount,
              estimatedSpeechSec,
              memoryBefore,
              memoryAfter,
              lastError: undefined,
              generatedAt: ts,
            }
          : c,
      );
      manifest = {
        ...manifest,
        chapters: updatedChapters,
        worldMemory: memoryAfter,
        updatedAt: ts,
      };

      const allDone = manifest.chapters.every((c) => c.status === "completed");
      const snap = await buildSyncedLongStorySnapshot({
      provider: opts.transport.provider,
        bible,
        existingAnalysis: tempBuilder.build({ method: "gemini-generated", model, scriptSha256: "", now: ts }),
        existingBibleState: currentBibleState,
        chapterLinesByIndex: chapterLinesMap,
        chapterManifest: manifest,
        model,
        bibleStatus: allDone ? "completed" : "in_progress",
        ts,
      });
      currentAnalysis = snap.analysis;
      currentBibleState = snap.bibleState;

      await opts.onChapterComplete?.({
        ...snap,
        completedChapterCount: manifest.chapters.filter((c) => c.status === "completed").length,
        totalChapters,
        activeChapterIndex: chapter.index,
      });
    } catch (err) {
      const isCancel = err instanceof AnalysisCancelled || Boolean(opts.signal?.aborted);
      const errMsg = err instanceof Error ? err.message : String(err);
      const ts = now();
      const updatedChapters = manifest.chapters.map((c, idx) =>
        idx === i
          ? {
              ...c,
              status: isCancel ? ("pending" as const) : ("failed" as const),
              lastError: isCancel ? undefined : errMsg,
            }
          : c,
      );
      manifest = { ...manifest, chapters: updatedChapters, updatedAt: ts };

      const snap = await buildSyncedLongStorySnapshot({
      provider: opts.transport.provider,
        bible,
        existingAnalysis: currentAnalysis,
        existingBibleState: currentBibleState,
        chapterLinesByIndex: chapterLinesMap,
        chapterManifest: manifest,
        model,
        bibleStatus: isCancel ? "cancelled" : "failed",
        extraCompletedSceneIndices: partialCoveredIndices,
        lastError: isCancel ? undefined : errMsg,
        ts,
      });
      await opts.onInterrupted?.({
        ...snap,
        completedChapterCount: manifest.chapters.filter((c) => c.status === "completed").length,
        totalChapters,
        activeChapterIndex: chapter.index,
        error: err,
      });
      throw err;
    }
  }

  const finalSnap = await buildSyncedLongStorySnapshot({
      provider: opts.transport.provider,
    bible,
    existingAnalysis: currentAnalysis,
    existingBibleState: currentBibleState,
    chapterLinesByIndex: chapterLinesMap,
    chapterManifest: manifest,
    model,
    bibleStatus: "completed",
    ts: now(),
  });
  return {
    ...finalSnap,
    completedChapterCount: manifest.chapters.filter((c) => c.status === "completed").length,
    totalChapters,
  };
}

// ---------- V4.4 Surgical Single-Chapter Regeneration (Preserving Other Chapters' WAVs & Manual Edits) ----------

export class ChapterOverwriteConfirmationError extends Error {
  constructor(
    public details: {
      chapterIndex: number;
      manualLineIds: string[];
      voicedLineIds: string[];
    },
  ) {
    super(`Chapter ${details.chapterIndex} has manual edits or voiced WAV files and requires confirmation`);
    this.name = "ChapterOverwriteConfirmationError";
  }
}

export interface RegenerateSingleChapterOptions {
  chapterIndex: number;
  bible: StoryBible;
  chapterManifest: ChapterManifest;
  analysis: Analysis;
  bibleState?: StoryBibleState | null;
  audioManifest?: AudioManifest | null;
  transport: GeminiTransport;
  model?: string;
  userInstruction?: string;
  /** Must be true when the chapter contains manual edits or already synthesized WAVs. */
  confirmOverwrite?: boolean;
  /** When `"preserve_manual"`, keeps user-edited lines inside this chapter intact (default: `"replace_all"`). */
  conflictMode?: "replace_all" | "preserve_manual";
  signal?: AbortSignal;
  now?: () => string;
}

export async function regenerateSingleChapter(
  opts: RegenerateSingleChapterOptions,
): Promise<ChapterProductionSnapshot> {
  const now = opts.now ?? (() => new Date().toISOString());
  const model = opts.model?.trim() || opts.bibleState?.model || DEFAULT_GEMINI_MODEL;
  const { bible, chapterManifest, analysis } = opts;

  const targetIdx = chapterManifest.chapters.findIndex((c) => c.index === opts.chapterIndex);
  if (targetIdx === -1) {
    throw new Error(`Chapter ${opts.chapterIndex} does not exist in manifest`);
  }
  const targetChapter = chapterManifest.chapters[targetIdx]!;
  const targetIdSet = new Set(targetChapter.lineIds);

  // Check for manual user edits and already-synthesized WAVs in this chapter
  const editInspection =
    targetIdSet.size > 0
      ? inspectLinesForManualEdits(analysis.lines, targetIdSet, opts.bibleState?.aiLineSnapshots)
      : null;
  const manualLineIds = editInspection?.modifiedLineIds ?? [];
  const voicedLineIds = targetChapter.lineIds.filter((id) => Boolean(opts.audioManifest?.lines[id]));

  if ((manualLineIds.length > 0 || voicedLineIds.length > 0) && !opts.confirmOverwrite) {
    throw new ChapterOverwriteConfirmationError({
      chapterIndex: opts.chapterIndex,
      manualLineIds,
      voicedLineIds,
    });
  }

  const chapterLinesMap = extractChapterLinesMap(chapterManifest, analysis);

  // Reconstruct exact pre-chapter memory snapshot
  const memoryBefore =
    targetChapter.memoryBefore
      ? cloneWorldMemory(targetChapter.memoryBefore)
      : targetIdx > 0 && chapterManifest.chapters[targetIdx - 1]?.memoryAfter
        ? cloneWorldMemory(chapterManifest.chapters[targetIdx - 1]!.memoryAfter!)
        : createInitialWorldMemory(bible);

  const charById = new Map(analysis.characters.map((c) => [c.id, c.name]));
  const prevChapterLines = targetIdx > 0 ? (chapterLinesMap.get(chapterManifest.chapters[targetIdx - 1]!.index) ?? []) : [];
  const tailLines = prevChapterLines.slice(-TAIL_LINES_COUNT).map((l) => ({
    speaker: (l.speakerId ? charById.get(l.speakerId) : null) ?? "Narrator",
    text: l.text,
  }));

  const otherTextsNormalized = new Set<string>();
  for (const [chIdx, lines] of chapterLinesMap) {
    if (chIdx === opts.chapterIndex) continue;
    for (const l of lines) {
      otherTextsNormalized.add(l.text.trim().toLowerCase().replace(/\s+/g, " "));
    }
  }

  const nextChapter = chapterManifest.chapters[targetIdx + 1];
  const budget = computeLongStoryBudget(chapterManifest.mode, bible.params.language);
  const system = chapterSystemPrompt(bible.params.language, Boolean(bible.params.includeNarrator), chapterManifest.mode);
  const prompt = buildChapterPrompt({
    bible,
    chapter: targetChapter,
    allChapters: chapterManifest.chapters,
    memory: memoryBefore,
    tailLines,
    targetWords: targetChapter.targetWords || budget.wordsPerChapter,
    minLines: Math.max(24, Math.round(budget.linesPerChapter * 0.8)),
    maxLines: Math.min(90, Math.round(budget.linesPerChapter * 1.2)),
    adjustmentNote: null,
    lookaheadSummary: nextChapter ? `${nextChapter.title}: ${nextChapter.summary}` : undefined,
    userInstruction: opts.userInstruction,
  });

  const chapterScenes = bible.scenes.filter((s) => targetChapter.sceneIndices.includes(s.index));
  const chapterSceneIndices = chapterScenes.map((s) => s.index);

  const generated = await callWithRetry(
    {
      transport: opts.transport,
      model,
      system,
      prompt,
      schema: CHAPTER_SCRIPT_SCHEMA as unknown as Record<string, unknown>,
      temperature: CHAPTER_TEMPERATURE,
      signal: opts.signal,
    },
    (raw, attempt, maxAttempts) =>
      validateChapterScriptResponse(raw, {
        expectedSceneIndices: chapterSceneIndices,
        strictSceneIndex: attempt < maxAttempts,
      }),
  );

  if (generated.hasSceneIndices && generated.missingSceneIndices.length > 0) {
    throw new InvalidAiResponse([
      `Incomplete chapter scene coverage after ${MAX_ATTEMPTS} attempts: missing sceneIndex [${generated.missingSceneIndices.join(",")}]`,
    ]);
  }

  const dedupedRaw = filterRepeatedDialogueLines(generated.lines, otherTextsNormalized);
  const priorChapterLines: AnalysisLine[] = [];
  for (let idx = 0; idx < targetIdx; idx++) {
    const chLines = chapterLinesMap.get(chapterManifest.chapters[idx]!.index) ?? [];
    for (const l of chLines) priorChapterLines.push(l);
  }
  const tempBuilder = createBuilderFromAnalysis({ ...analysis, lines: priorChapterLines }, bible);
  const firstScene = chapterScenes[0];
  const newLines = appendGeneratedLines(tempBuilder, dedupedRaw, {
    bible,
    fallbackLocationName: firstScene?.location ?? bible.locations[0]?.name ?? "",
    startNewScene: priorChapterLines.length > 0,
    batchScenes: chapterScenes,
  });

  let finalChapterLines = newLines;
  if (opts.conflictMode === "preserve_manual" && manualLineIds.length > 0) {
    const manualSet = new Set(manualLineIds);
    const preservedManual = (chapterLinesMap.get(opts.chapterIndex) ?? []).filter((l) => manualSet.has(l.id));
    finalChapterLines = [...preservedManual, ...newLines];
  }

  chapterLinesMap.set(opts.chapterIndex, finalChapterLines);
  const memoryAfter = applyChapterMemoryUpdate(memoryBefore, targetChapter, generated.memoryUpdate);
  const wordCount = countLinesWords(finalChapterLines);
  const estimatedSpeechSec =
    Math.round(
      finalChapterLines
        .filter((l) => l.included)
        .reduce((sum, l) => sum + estimateDurationSec(l.text, bible.params.language), 0) * 10,
    ) / 10;

  const ts = now();
  const updatedChapters = chapterManifest.chapters.map((c, idx) =>
    idx === targetIdx
      ? {
          ...c,
          status: "completed" as const,
          lineIds: finalChapterLines.map((l) => l.id),
          wordCount,
          estimatedSpeechSec,
          memoryBefore,
          memoryAfter,
          lastError: undefined,
          generatedAt: ts,
        }
      : c,
  );

  // Merge updated memory into cumulative worldMemory when regenerating latest completed chapter,
  // or refresh timelineLog entry when regenerating an earlier middle chapter
  const updatedWorldMemory =
    targetIdx === chapterManifest.chapters.length - 1 ||
    chapterManifest.chapters.slice(targetIdx + 1).every((c) => c.status !== "completed")
      ? memoryAfter
      : applyChapterMemoryUpdate(chapterManifest.worldMemory, targetChapter, generated.memoryUpdate);

  const nextManifest: ChapterManifest = {
    ...chapterManifest,
    chapters: updatedChapters,
    worldMemory: updatedWorldMemory,
    updatedAt: ts,
  };

  const allDone = nextManifest.chapters.every((c) => c.status === "completed");
  const snap = await buildSyncedLongStorySnapshot({
      provider: opts.transport.provider,
    bible,
    existingAnalysis: tempBuilder.build({ method: "gemini-generated", model, scriptSha256: "", now: ts }),
    existingBibleState: opts.bibleState,
    chapterLinesByIndex: chapterLinesMap,
    chapterManifest: nextManifest,
    model,
    bibleStatus: allDone ? "completed" : "in_progress",
    ts,
  });

  // Update snapshots explicitly for newly generated lines in this chapter
  for (const nl of newLines) {
    if (snap.bibleState.aiLineSnapshots) {
      snap.bibleState.aiLineSnapshots[nl.id] = lineFingerprint(nl);
    }
  }

  return {
    ...snap,
    completedChapterCount: nextManifest.chapters.filter((c) => c.status === "completed").length,
    totalChapters: nextManifest.chapters.length,
    activeChapterIndex: opts.chapterIndex,
  };
}

// ---------- V4.4 Project Integrity Verification ----------

export function verifyChapterProjectIntegrity(opts: {
  project: ProjectData;
  analysis: Analysis | null;
  chapterManifest: ChapterManifest;
  audioManifest?: AudioManifest | null;
  audioFileExists?: Record<string, boolean>;
}): ChapterIntegrityReport {
  const { project, analysis, chapterManifest, audioManifest, audioFileExists } = opts;
  const issues: ChapterIntegrityIssue[] = [];

  const completedChapters = chapterManifest.chapters.filter((c) => c.status === "completed").length;

  if (!analysis && completedChapters > 0) {
    issues.push({
      code: "missing_analysis",
      severity: "error",
      detail: "analysis.json is missing even though chapters are marked completed",
    });
    return {
      healthy: false,
      totalChapters: chapterManifest.chapters.length,
      completedChapters,
      totalWords: 0,
      totalEffectiveDurationSec: 0,
      targetDurationSec: chapterManifest.targetDurationSec,
      issues,
    };
  }

  if (analysis && analysis.basedOnScriptSha256 !== project.script.textSha256) {
    issues.push({
      code: "script_hash_mismatch",
      severity: "warning",
      detail: "story.txt sha256 differs from analysis.json basedOnScriptSha256",
    });
  }

  const analysisLineIds = new Set((analysis?.lines ?? []).map((l) => l.id));
  const assignedIds = new Set<string>();

  for (const ch of chapterManifest.chapters) {
    if (ch.status === "generating" || ch.status === "failed") {
      issues.push({
        code: "interrupted_chapter",
        severity: "warning",
        chapterIndex: ch.index,
        detail: ch.lastError ?? `Chapter ${ch.index} is incomplete (${ch.status})`,
      });
    }
    for (const lid of ch.lineIds) {
      if (!analysisLineIds.has(lid)) {
        issues.push({
          code: "orphan_chapter_line",
          severity: "error",
          chapterIndex: ch.index,
          detail: `Line ${lid} referenced by Chapter ${ch.index} is missing in analysis.json`,
        });
      }
      if (assignedIds.has(lid)) {
        issues.push({
          code: "duplicate_chapter_line",
          severity: "error",
          chapterIndex: ch.index,
          detail: `Line ${lid} is assigned to multiple chapters`,
        });
      }
      assignedIds.add(lid);

      if (audioManifest?.lines[lid] && audioFileExists) {
        const entry = audioManifest.lines[lid]!;
        const exists = Boolean(audioFileExists[entry.file] ?? audioFileExists[lid]);
        if (!exists) {
          issues.push({
            code: "missing_wav_file",
            severity: "warning",
            chapterIndex: ch.index,
            detail: `Synthesized WAV ${entry.file} is missing on disk`,
          });
        }
      }
    }
  }

  if (analysis && completedChapters > 0) {
    const unassigned = analysis.lines.filter((l) => !assignedIds.has(l.id));
    if (unassigned.length > 0) {
      issues.push({
        code: "unassigned_analysis_line",
        severity: "warning",
        detail: `${unassigned.length} line(s) in analysis.json are not linked to any chapter`,
      });
    }
  }

  const audioStats = computeChapterAudioStats(chapterManifest, analysis, audioManifest, audioFileExists);
  const totalEffectiveDurationSec =
    Math.round(audioStats.reduce((sum, st) => sum + st.effectiveDurationSec, 0) * 10) / 10;
  const totalWords = analysis ? countLinesWords(analysis.lines) : 0;

  return {
    healthy: !issues.some((i) => i.severity === "error"),
    totalChapters: chapterManifest.chapters.length,
    completedChapters,
    totalWords,
    totalEffectiveDurationSec,
    targetDurationSec: chapterManifest.targetDurationSec,
    issues,
  };
}
