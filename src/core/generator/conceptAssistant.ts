import {
  AnalysisCancelled,
  DEFAULT_GEMINI_MODEL,
  extractJson,
  InvalidAiResponse,
  type GeminiTransport,
} from "../analysis/gemini";
import type { ContentMode, Lang, VideoFormat } from "../types";
import type { StoryGenre } from "./types";

const MAX_ATTEMPTS = 2;
const CONCEPT_TEMPERATURE = 0.8;
const IMPROVE_TEMPERATURE = 0.55;

export const VALID_STORY_GENRES: readonly StoryGenre[] = [
  "drama",
  "horror",
  "comedy",
  "romance",
  "mystery",
  "adventure",
  "fantasy",
  "custom",
] as const;

const GENRE_SET = new Set<string>(VALID_STORY_GENRES);

export type ConceptAssistantMode = "from_scratch" | "expand_idea" | "improve_settings";

export const CONCEPT_SECTION_KEYS = [
  "idea_premise",
  "genre_subgenres",
  "world_setting",
  "conflict_mystery",
  "characters",
  "plot_threads",
  "style_notes",
] as const;

export type ConceptSectionKey = (typeof CONCEPT_SECTION_KEYS)[number];

export interface ConceptCharacterItem {
  name: string;
  role: "main" | "supporting";
  description: string;
  motivation: string;
  relationships: string;
}

export interface StoryConceptDraft {
  titleOptions: string[];
  selectedTitle: string;
  coreIdea: string;
  premise: string;
  genre: StoryGenre;
  subgenres: string[];
  targetAudience: string;
  settingPlaceTime: string;
  worldDescription: string;
  centralConflict: string;
  centralMystery: string;
  mainCharacterCount: number;
  supportingCharacterCount: number;
  characters: ConceptCharacterItem[];
  plotThreads: string[];
  styleNotes: string;
}

export interface ConceptCritique {
  weaknesses: string[];
  contradictions: string[];
  genreAlignmentNote: string;
  characterConflictLogicNote: string;
  intrigueBoostSuggestions: string[];
  summary: string;
}

export interface ConceptAssistantResult {
  mode: ConceptAssistantMode;
  contentMode: ContentMode;
  language: Lang;
  concepts: StoryConceptDraft[];
  critique?: ConceptCritique;
}

export interface StorySetupFormState {
  idea: string;
  genre: StoryGenre;
  customGenre: string;
  characterCount: number;
  includeNarrator: boolean;
  notes: string;
  contentMode: ContentMode;
  durationMin: number;
  language: Lang;
  format: VideoFormat;
}

// ---------- Strict JSON Schemas (reused directly by Rust gemini_generate responseSchema) ----------

const CONCEPT_OBJECT_SCHEMA = {
  type: "object",
  properties: {
    titleOptions: { type: "array", items: { type: "string" } },
    coreIdea: { type: "string" },
    premise: { type: "string" },
    genre: { type: "string", enum: [...VALID_STORY_GENRES] },
    subgenres: { type: "array", items: { type: "string" } },
    targetAudience: { type: "string" },
    settingPlaceTime: { type: "string" },
    worldDescription: { type: "string" },
    centralConflict: { type: "string" },
    centralMystery: { type: "string" },
    mainCharacterCount: { type: "integer" },
    supportingCharacterCount: { type: "integer" },
    characters: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          role: { type: "string", enum: ["main", "supporting"] },
          description: { type: "string" },
          motivation: { type: "string" },
          relationships: { type: "string" },
        },
        required: ["name", "role", "description", "motivation", "relationships"],
      },
    },
    plotThreads: { type: "array", items: { type: "string" } },
    styleNotes: { type: "string" },
  },
  required: [
    "titleOptions",
    "coreIdea",
    "premise",
    "genre",
    "subgenres",
    "targetAudience",
    "settingPlaceTime",
    "worldDescription",
    "centralConflict",
    "centralMystery",
    "mainCharacterCount",
    "supportingCharacterCount",
    "characters",
    "plotThreads",
    "styleNotes",
  ],
} as const;

export const CONCEPT_FROM_SCRATCH_SCHEMA = {
  type: "object",
  properties: {
    concepts: {
      type: "array",
      items: CONCEPT_OBJECT_SCHEMA,
    },
  },
  required: ["concepts"],
} as const;

export const CONCEPT_EXPAND_SCHEMA = {
  type: "object",
  properties: {
    concept: CONCEPT_OBJECT_SCHEMA,
  },
  required: ["concept"],
} as const;

export const CONCEPT_IMPROVE_SCHEMA = {
  type: "object",
  properties: {
    critique: {
      type: "object",
      properties: {
        weaknesses: { type: "array", items: { type: "string" } },
        contradictions: { type: "array", items: { type: "string" } },
        genreAlignmentNote: { type: "string" },
        characterConflictLogicNote: { type: "string" },
        intrigueBoostSuggestions: { type: "array", items: { type: "string" } },
        summary: { type: "string" },
      },
      required: [
        "weaknesses",
        "contradictions",
        "genreAlignmentNote",
        "characterConflictLogicNote",
        "intrigueBoostSuggestions",
        "summary",
      ],
    },
    concept: CONCEPT_OBJECT_SCHEMA,
  },
  required: ["critique", "concept"],
} as const;

// ---------- ContentMode Guidance (Section 6) ----------

export function buildContentModeGuidance(contentMode: ContentMode, durationMin: number, format: VideoFormat): string {
  switch (contentMode) {
    case "long_20m":
      return [
        `Target content mode: Long Story 20 minutes (4 chapters, ~2400–3000 words, video format ${format}).`,
        "Structure the concept for a 4-chapter dramatic arc:",
        "- Chapter 1: world & hero introduction + hook;",
        "- Chapter 2: rising central conflict;",
        "- Chapter 3: complications, new twists, and deeper mystery;",
        "- Chapter 4: climax and resolution.",
        "Ensure conflict sustains tension across all 4 chapters and does NOT resolve the central intrigue too early.",
      ].join("\n");
    case "long_40m":
      return [
        `Target content mode: Long Story 40 minutes (8 chapters, ~4800–6000 words, video format ${format}).`,
        "Structure the concept for an 8-chapter multi-arc story:",
        "- Provide 2–4 interconnected plot threads (main arc + character subplots);",
        "- Create real room for character evolution and secondary character agency across all 8 chapters;",
        "- Avoid repetition, circular conflicts, and artificial padding.",
      ].join("\n");
    case "shorts_trailer":
      return [
        "Target content mode: Shorts Trailer (45s, 9:16) derived from a full story.",
        "IMPORTANT: Do NOT write a tiny standalone 45-second micro-script. Design a rich full-story concept packed with strong visual hooks, high-stakes mysteries, and cliffhanger moments that will later make an intriguing 45-second non-spoiler trailer once the full story is generated.",
      ].join("\n");
    case "standard":
    default:
      return [
        `Target content mode: Standard Story (~${Math.max(1, Math.round(durationMin))} minutes, video format ${format}).`,
        "Keep the concept compact, vivid, and tightly focused with a clear hook, escalating conflict, and satisfying payoff suitable for a short Roblox story video.",
      ].join("\n");
  }
}

// ---------- Validation & Safe Parsing ----------

function isObj(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}
function isStr(x: unknown): x is string {
  return typeof x === "string";
}
function isNum(x: unknown): x is number {
  return typeof x === "number" && Number.isFinite(x);
}

function cleanStrArr(val: unknown, maxItems = 12): string[] {
  if (!Array.isArray(val)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of val) {
    if (!isStr(item)) continue;
    const t = item.trim();
    if (!t || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t);
    if (out.length >= maxItems) break;
  }
  return out;
}

function normalizeGenre(raw: unknown): StoryGenre {
  if (isStr(raw)) {
    const k = raw.trim().toLowerCase();
    if (GENRE_SET.has(k)) return k as StoryGenre;
  }
  return "custom";
}

export function validateConceptDraft(rawObj: unknown, prefix = "concept"): StoryConceptDraft {
  if (!isObj(rawObj)) {
    throw new InvalidAiResponse([`${prefix} must be an object`]);
  }
  const problems: string[] = [];

  const titleOptions = cleanStrArr(rawObj.titleOptions, 5);
  if (titleOptions.length === 0) problems.push(`${prefix}.titleOptions must contain at least 1 title`);

  const coreIdea = isStr(rawObj.coreIdea) ? rawObj.coreIdea.trim() : "";
  if (!coreIdea) problems.push(`${prefix}.coreIdea is missing`);

  const premise = isStr(rawObj.premise) ? rawObj.premise.trim() : "";
  if (!premise) problems.push(`${prefix}.premise is missing`);

  const genre = normalizeGenre(rawObj.genre);
  const subgenres = cleanStrArr(rawObj.subgenres, 5);
  const targetAudience = isStr(rawObj.targetAudience) ? rawObj.targetAudience.trim() : "";
  const settingPlaceTime = isStr(rawObj.settingPlaceTime) ? rawObj.settingPlaceTime.trim() : "";
  const worldDescription = isStr(rawObj.worldDescription) ? rawObj.worldDescription.trim() : "";
  const centralConflict = isStr(rawObj.centralConflict) ? rawObj.centralConflict.trim() : "";
  if (!centralConflict) problems.push(`${prefix}.centralConflict is missing`);
  const centralMystery = isStr(rawObj.centralMystery) ? rawObj.centralMystery.trim() : "";

  const characters: ConceptCharacterItem[] = [];
  if (!Array.isArray(rawObj.characters) || rawObj.characters.length === 0) {
    problems.push(`${prefix}.characters must be a non-empty array`);
  } else {
    for (const c of rawObj.characters) {
      if (!isObj(c) || !isStr(c.name) || !c.name.trim()) continue;
      characters.push({
        name: c.name.trim(),
        role: c.role === "supporting" ? "supporting" : "main",
        description: isStr(c.description) ? c.description.trim() : "",
        motivation: isStr(c.motivation) ? c.motivation.trim() : "",
        relationships: isStr(c.relationships) ? c.relationships.trim() : "",
      });
    }
    if (characters.length === 0) problems.push(`${prefix}.characters has no valid entries`);
  }

  const plotThreads = cleanStrArr(rawObj.plotThreads, 8);
  const styleNotes = isStr(rawObj.styleNotes) ? rawObj.styleNotes.trim() : "";

  if (problems.length > 0) throw new InvalidAiResponse(problems);

  const actualMain = characters.filter((c) => c.role === "main").length;
  const actualSupp = characters.filter((c) => c.role === "supporting").length;
  const mainCharacterCount =
    isNum(rawObj.mainCharacterCount) && rawObj.mainCharacterCount > 0
      ? Math.max(1, Math.min(10, Math.round(rawObj.mainCharacterCount)))
      : Math.max(1, actualMain);
  const supportingCharacterCount =
    isNum(rawObj.supportingCharacterCount) && rawObj.supportingCharacterCount >= 0
      ? Math.max(0, Math.min(10, Math.round(rawObj.supportingCharacterCount)))
      : actualSupp;

  return {
    titleOptions,
    selectedTitle: titleOptions[0]!,
    coreIdea,
    premise,
    genre,
    subgenres,
    targetAudience,
    settingPlaceTime,
    worldDescription,
    centralConflict,
    centralMystery,
    mainCharacterCount,
    supportingCharacterCount,
    characters,
    plotThreads,
    styleNotes,
  };
}

export function validateFromScratchResponse(raw: string): StoryConceptDraft[] {
  let parsed: unknown;
  try {
    parsed = extractJson(raw);
  } catch (e) {
    throw new InvalidAiResponse([`Not valid JSON (${e instanceof Error ? e.message : String(e)})`]);
  }
  if (!isObj(parsed)) throw new InvalidAiResponse(["Root must be an object"]);

  // Accept { concepts: [...] } (primary) or single { concept: {...} } gracefully
  if (Array.isArray(parsed.concepts) && parsed.concepts.length > 0) {
    const out: StoryConceptDraft[] = [];
    const errors: string[] = [];
    parsed.concepts.slice(0, 3).forEach((item, idx) => {
      try {
        out.push(validateConceptDraft(item, `concepts[${idx}]`));
      } catch (e) {
        if (e instanceof InvalidAiResponse) errors.push(...e.problems);
      }
    });
    if (out.length === 0) {
      throw new InvalidAiResponse(errors.length > 0 ? errors : ["concepts array contained no valid entries"]);
    }
    return out;
  }

  if (isObj(parsed.concept)) {
    return [validateConceptDraft(parsed.concept, "concept")];
  }
  throw new InvalidAiResponse(["concepts must be a non-empty array"]);
}

export function validateExpandResponse(raw: string): StoryConceptDraft {
  let parsed: unknown;
  try {
    parsed = extractJson(raw);
  } catch (e) {
    throw new InvalidAiResponse([`Not valid JSON (${e instanceof Error ? e.message : String(e)})`]);
  }
  if (!isObj(parsed)) throw new InvalidAiResponse(["Root must be an object"]);
  const target = isObj(parsed.concept) ? parsed.concept : parsed;
  return validateConceptDraft(target, "concept");
}

export function validateImproveResponse(raw: string): { critique: ConceptCritique; concept: StoryConceptDraft } {
  let parsed: unknown;
  try {
    parsed = extractJson(raw);
  } catch (e) {
    throw new InvalidAiResponse([`Not valid JSON (${e instanceof Error ? e.message : String(e)})`]);
  }
  if (!isObj(parsed)) throw new InvalidAiResponse(["Root must be an object"]);
  if (!isObj(parsed.critique)) throw new InvalidAiResponse(["critique object is missing"]);

  const c = parsed.critique;
  const concept = validateConceptDraft(parsed.concept, "concept");
  const critique: ConceptCritique = {
    weaknesses: cleanStrArr(c.weaknesses, 8),
    contradictions: cleanStrArr(c.contradictions, 8),
    genreAlignmentNote: isStr(c.genreAlignmentNote) ? c.genreAlignmentNote.trim() : "",
    characterConflictLogicNote: isStr(c.characterConflictLogicNote) ? c.characterConflictLogicNote.trim() : "",
    intrigueBoostSuggestions: cleanStrArr(c.intrigueBoostSuggestions, 8),
    summary: isStr(c.summary) ? c.summary.trim() : "",
  };
  return { critique, concept };
}

async function callConceptJson<T>(
  opts: {
    transport: GeminiTransport;
    model: string;
    system: string;
    prompt: string;
    schema: Record<string, unknown>;
    temperature: number;
    signal?: AbortSignal;
  },
  validate: (raw: string) => T,
): Promise<T> {
  let lastInvalid: InvalidAiResponse | null = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (opts.signal?.aborted) throw new AnalysisCancelled();
    const prompt =
      attempt === 1
        ? opts.prompt
        : `${opts.prompt}\n\nYour previous answer failed JSON validation (${lastInvalid!.problems.slice(0, 3).join("; ")}). Return ONLY valid JSON matching the schema.`;
    const raw = await opts.transport.generate({
      model: opts.model,
      system: opts.system,
      prompt,
      schema: opts.schema,
      temperature: opts.temperature,
    });
    if (opts.signal?.aborted) throw new AnalysisCancelled();
    try {
      return validate(raw);
    } catch (e) {
      if (e instanceof InvalidAiResponse) lastInvalid = e;
      else throw e;
    }
  }
  throw lastInvalid!;
}

// ---------- Mode 1, Mode 2, Mode 3 & Section Improvement Operations ----------

function baseSystemInstruction(lang: Lang): string {
  const langName = lang === "ru" ? "Russian" : "English";
  return [
    "You are a senior Roblox YouTube story developer and creative consultant.",
    `Write EVERY text field in natural, vivid ${langName}.`,
    `genre MUST be one of: ${VALID_STORY_GENRES.join(", ")}.`,
    "Do NOT write a full dialogue script yet — deliver only structured story concept & production settings.",
    "Include 3 compelling titleOptions, 2–4 fitting subgenres, clear target audience, setting (place & time), world description, central conflict, central mystery/intrigue, distinct main & supporting characters with motivations and relationships, plotThreads, and practical styleNotes.",
    "Return JSON only matching the schema.",
  ].join("\n");
}

export async function generateConceptFromScratch(opts: {
  language: Lang;
  contentMode: ContentMode;
  durationMin: number;
  format: VideoFormat;
  extraWishes?: string;
  transport: GeminiTransport;
  model?: string;
  signal?: AbortSignal;
}): Promise<ConceptAssistantResult> {
  const model = opts.model?.trim() || DEFAULT_GEMINI_MODEL;
  const system = [
    baseSystemInstruction(opts.language),
    "MODE: Generate 3 genuinely DIFFERENT, original Roblox story concepts in a single JSON response (`concepts` array of 3 items).",
    "Each concept must have a distinct genre/tone, world, cast, and central intrigue (never 3 minor variations of the same plot).",
  ].join("\n");

  const promptParts = [
    "Create 3 distinct original Roblox YouTube story concepts.",
    buildContentModeGuidance(opts.contentMode, opts.durationMin, opts.format),
    opts.extraWishes?.trim() ? `Additional user wishes/themes: ${opts.extraWishes.trim()}` : "",
  ].filter(Boolean);

  const concepts = await callConceptJson(
    {
      transport: opts.transport,
      model,
      system,
      prompt: promptParts.join("\n\n"),
      schema: CONCEPT_FROM_SCRATCH_SCHEMA as unknown as Record<string, unknown>,
      temperature: CONCEPT_TEMPERATURE,
      signal: opts.signal,
    },
    validateFromScratchResponse,
  );

  return {
    mode: "from_scratch",
    contentMode: opts.contentMode,
    language: opts.language,
    concepts,
  };
}

export async function expandUserIdea(opts: {
  idea: string;
  extraWishes?: string;
  currentGenre?: StoryGenre;
  language: Lang;
  contentMode: ContentMode;
  durationMin: number;
  format: VideoFormat;
  transport: GeminiTransport;
  model?: string;
  signal?: AbortSignal;
}): Promise<ConceptAssistantResult> {
  if (!opts.idea.trim()) {
    throw new InvalidAiResponse(["User idea is empty"]);
  }
  const model = opts.model?.trim() || DEFAULT_GEMINI_MODEL;
  const system = [
    baseSystemInstruction(opts.language),
    "MODE: Expand the user's own story idea into a complete, rich concept.",
    "CRITICAL RULE: Preserve the user's original core premise, heroes, and authorial intent. Deepen and structure their idea — NEVER replace it with an unrelated story.",
  ].join("\n");

  const promptParts = [
    `User's original idea (MUST BE PRESERVED as the core):\n"""\n${opts.idea.trim()}\n"""`,
    opts.currentGenre ? `Current selected genre hint: ${opts.currentGenre}` : "",
    buildContentModeGuidance(opts.contentMode, opts.durationMin, opts.format),
    opts.extraWishes?.trim() ? `User's extra wishes for expanding the idea: ${opts.extraWishes.trim()}` : "",
  ].filter(Boolean);

  const concept = await callConceptJson(
    {
      transport: opts.transport,
      model,
      system,
      prompt: promptParts.join("\n\n"),
      schema: CONCEPT_EXPAND_SCHEMA as unknown as Record<string, unknown>,
      temperature: CONCEPT_TEMPERATURE,
      signal: opts.signal,
    },
    validateExpandResponse,
  );

  return {
    mode: "expand_idea",
    contentMode: opts.contentMode,
    language: opts.language,
    concepts: [concept],
  };
}

export async function improveStorySettings(opts: {
  form: StorySetupFormState;
  extraWishes?: string;
  transport: GeminiTransport;
  model?: string;
  signal?: AbortSignal;
}): Promise<ConceptAssistantResult> {
  const { form } = opts;
  if (!form.idea.trim() && !form.notes.trim()) {
    throw new InvalidAiResponse(["Form has no idea or notes to review"]);
  }
  const model = opts.model?.trim() || DEFAULT_GEMINI_MODEL;
  const system = [
    baseSystemInstruction(form.language),
    "MODE: Analyze and improve the user's existing story setup.",
    "1. In `critique`, honestly diagnose weaknesses, plot/character contradictions, genre-vs-plot fit, character & conflict logic, and concrete ways to heighten intrigue.",
    "2. In `concept`, provide an upgraded, coherent version of the user's settings that fixes the weaknesses while respecting the user's core premise.",
  ].join("\n");

  const promptParts = [
    "Current user form settings:",
    `- Idea: ${form.idea.trim() || "(empty)"}`,
    `- Genre: ${form.genre}${form.customGenre.trim() ? ` (subgenres/custom: ${form.customGenre.trim()})` : ""}`,
    `- Character count: ${form.characterCount}`,
    `- Narrator enabled: ${form.includeNarrator ? "yes" : "no"}`,
    `- Additional notes:\n${form.notes.trim() || "(empty)"}`,
    buildContentModeGuidance(form.contentMode, form.durationMin, form.format),
    opts.extraWishes?.trim() ? `Specific improvement focus requested by user: ${opts.extraWishes.trim()}` : "",
  ].filter(Boolean);

  const { critique, concept } = await callConceptJson(
    {
      transport: opts.transport,
      model,
      system,
      prompt: promptParts.join("\n\n"),
      schema: CONCEPT_IMPROVE_SCHEMA as unknown as Record<string, unknown>,
      temperature: IMPROVE_TEMPERATURE,
      signal: opts.signal,
    },
    validateImproveResponse,
  );

  return {
    mode: "improve_settings",
    contentMode: form.contentMode,
    language: form.language,
    concepts: [concept],
    critique,
  };
}

/**
 * Re-improves a SINGLE selected section of an existing `StoryConceptDraft` while keeping all other
 * sections 100% untouched.
 */
export async function improveConceptSection(opts: {
  concept: StoryConceptDraft;
  section: ConceptSectionKey;
  language: Lang;
  contentMode: ContentMode;
  durationMin: number;
  format: VideoFormat;
  instruction?: string;
  transport: GeminiTransport;
  model?: string;
  signal?: AbortSignal;
}): Promise<StoryConceptDraft> {
  const model = opts.model?.trim() || DEFAULT_GEMINI_MODEL;
  const sectionDescriptions: Record<ConceptSectionKey, string> = {
    idea_premise: "titleOptions, coreIdea, and premise",
    genre_subgenres: "genre, subgenres, and targetAudience",
    world_setting: "settingPlaceTime and worldDescription",
    conflict_mystery: "centralConflict and centralMystery",
    characters: "mainCharacterCount, supportingCharacterCount, and characters (names, roles, descriptions, motivations, relationships)",
    plot_threads: "plotThreads",
    style_notes: "styleNotes",
  };

  const system = [
    baseSystemInstruction(opts.language),
    `MODE: Refine ONLY the "${opts.section}" section (${sectionDescriptions[opts.section]}) of the provided concept to make it sharper, more intriguing, and better tailored to the target length.`,
    "Keep all other sections consistent with the provided concept.",
  ].join("\n");

  const prompt = [
    `Current concept JSON:\n${JSON.stringify(opts.concept, null, 2)}`,
    buildContentModeGuidance(opts.contentMode, opts.durationMin, opts.format),
    `Target section to upgrade: ${opts.section} (${sectionDescriptions[opts.section]}).`,
    opts.instruction?.trim() ? `User note: ${opts.instruction.trim()}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const updated = await callConceptJson(
    {
      transport: opts.transport,
      model,
      system,
      prompt,
      schema: CONCEPT_EXPAND_SCHEMA as unknown as Record<string, unknown>,
      temperature: CONCEPT_TEMPERATURE,
      signal: opts.signal,
    },
    validateExpandResponse,
  );

  // Merge strictly the requested section back onto `opts.concept` so other manually edited sections are never overwritten!
  const merged: StoryConceptDraft = { ...opts.concept };
  switch (opts.section) {
    case "idea_premise":
      merged.titleOptions = updated.titleOptions;
      merged.selectedTitle = updated.titleOptions[0] ?? opts.concept.selectedTitle;
      merged.coreIdea = updated.coreIdea;
      merged.premise = updated.premise;
      break;
    case "genre_subgenres":
      merged.genre = updated.genre;
      merged.subgenres = updated.subgenres;
      merged.targetAudience = updated.targetAudience;
      break;
    case "world_setting":
      merged.settingPlaceTime = updated.settingPlaceTime;
      merged.worldDescription = updated.worldDescription;
      break;
    case "conflict_mystery":
      merged.centralConflict = updated.centralConflict;
      merged.centralMystery = updated.centralMystery;
      break;
    case "characters":
      merged.mainCharacterCount = updated.mainCharacterCount;
      merged.supportingCharacterCount = updated.supportingCharacterCount;
      merged.characters = updated.characters;
      break;
    case "plot_threads":
      merged.plotThreads = updated.plotThreads;
      break;
    case "style_notes":
      merged.styleNotes = updated.styleNotes;
      break;
  }
  return merged;
}

// ---------- Selective Application into Existing GenerateStoryScreen Form ----------

type NotesSectionKey = Exclude<ConceptSectionKey, "idea_premise" | "genre_subgenres">;

const SECTION_HEADINGS: Record<NotesSectionKey, { ru: string; en: string }> = {
  world_setting: { ru: "Мир и сеттинг", en: "World & Setting" },
  conflict_mystery: { ru: "Конфликт и загадка", en: "Conflict & Mystery" },
  characters: { ru: "Персонажи", en: "Characters" },
  plot_threads: { ru: "Сюжетные линии", en: "Plot Threads" },
  style_notes: { ru: "Стиль и пожелания", en: "Style & Guidelines" },
};

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Replaces or removes a labeled `[Heading]` block inside `notes`, matching BOTH RU and EN aliases
 * of that section so repeated edits or language switches never leave stale or duplicate blocks.
 * Preserves unrelated user text and all other sections verbatim.
 */
function upsertNotesSection(
  existingNotes: string,
  sectionKey: NotesSectionKey,
  lang: Lang,
  body: string,
): string {
  const pair = SECTION_HEADINGS[sectionKey];
  const heading = pair[lang];
  const cleanBody = body.trim();
  const replacementBlock = cleanBody ? `[${heading}]\n${cleanBody}` : "";

  const trimmed = existingNotes.trim();
  if (!trimmed) return replacementBlock;

  const ruEsc = escapeRegExp(pair.ru);
  const enEsc = escapeRegExp(pair.en);
  // Match every occurrence of `[RU Heading]` or `[EN Heading]` from its start up to the next `[...]` section header or EOF.
  const re = new RegExp(`(^|\\n+)\\[(?:${ruEsc}|${enEsc})\\][\\s\\S]*?(?=\\n+\\[[^\\]]+\\]|$)`, "gu");

  let replacedFirst = false;
  const updated = trimmed.replace(re, (_match, leading: string) => {
    if (!replacementBlock) return "";
    if (!replacedFirst) {
      replacedFirst = true;
      return `${leading ? "\n\n" : ""}${replacementBlock}`;
    }
    // Strip any extra duplicate blocks of the same section
    return "";
  });

  const normalized = updated.replace(/\n{3,}/g, "\n\n").trim();
  if (replacedFirst || !replacementBlock) {
    return normalized;
  }
  return normalized ? `${normalized}\n\n${replacementBlock}` : replacementBlock;
}

export interface AppliedFormPatch {
  idea: string;
  genre: StoryGenre;
  customGenre: string;
  characterCount: number;
  notes: string;
}

/**
 * Pure, non-destructive helper applying all or selected sections of a `StoryConceptDraft`
 * into the existing `GenerateStoryScreen` fields. Any unselected section stays 100% untouched.
 */
export function applyConceptSectionsToForm(
  current: AppliedFormPatch,
  concept: StoryConceptDraft,
  sections: readonly ConceptSectionKey[],
  lang: Lang,
): AppliedFormPatch {
  const chosen = new Set(sections);
  let nextIdea = current.idea;
  let nextGenre = current.genre;
  let nextCustomGenre = current.customGenre;
  let nextCharCount = current.characterCount;
  let nextNotes = current.notes;

  if (chosen.has("idea_premise")) {
    const titlePrefix = concept.selectedTitle.trim()
      ? lang === "ru"
        ? `Название: ${concept.selectedTitle.trim()}\n`
        : `Title: ${concept.selectedTitle.trim()}\n`
      : "";
    nextIdea = `${titlePrefix}${concept.coreIdea.trim()}\n\n${concept.premise.trim()}`.trim();
  }

  if (chosen.has("genre_subgenres")) {
    nextGenre = concept.genre;
    const parts: string[] = [];
    if (concept.subgenres.length > 0) parts.push(concept.subgenres.join(", "));
    if (concept.targetAudience.trim()) {
      parts.push(lang === "ru" ? `Аудитория: ${concept.targetAudience.trim()}` : `Audience: ${concept.targetAudience.trim()}`);
    }
    nextCustomGenre = parts.join(" · ");
  }

  if (chosen.has("world_setting")) {
    const lines = [
      concept.settingPlaceTime.trim()
        ? `${lang === "ru" ? "Место и время" : "Place & time"}: ${concept.settingPlaceTime.trim()}`
        : "",
      concept.worldDescription.trim()
        ? `${lang === "ru" ? "Мир" : "World"}: ${concept.worldDescription.trim()}`
        : "",
    ].filter(Boolean);
    nextNotes = upsertNotesSection(nextNotes, "world_setting", lang, lines.join("\n"));
  }

  if (chosen.has("conflict_mystery")) {
    const lines = [
      concept.centralConflict.trim()
        ? `${lang === "ru" ? "Центральный конфликт" : "Central conflict"}: ${concept.centralConflict.trim()}`
        : "",
      concept.centralMystery.trim()
        ? `${lang === "ru" ? "Главная загадка / интрига" : "Central mystery / intrigue"}: ${concept.centralMystery.trim()}`
        : "",
    ].filter(Boolean);
    nextNotes = upsertNotesSection(nextNotes, "conflict_mystery", lang, lines.join("\n"));
  }

  if (chosen.has("characters")) {
    const count =
      concept.characters.length > 0
        ? concept.characters.length
        : concept.mainCharacterCount + concept.supportingCharacterCount;
    nextCharCount = Math.max(1, Math.min(12, count));
    const lines: string[] = [
      lang === "ru"
        ? `Главных: ${concept.mainCharacterCount}, второстепенных: ${concept.supportingCharacterCount}`
        : `Main: ${concept.mainCharacterCount}, supporting: ${concept.supportingCharacterCount}`,
      ...concept.characters.map((c) => {
        const roleTag =
          c.role === "supporting"
            ? lang === "ru"
              ? "второстепенный"
              : "supporting"
            : lang === "ru"
              ? "главный"
              : "main";
        const details = [
          c.description,
          c.motivation ? `${lang === "ru" ? "Мотивация" : "Motivation"}: ${c.motivation}` : "",
          c.relationships ? `${lang === "ru" ? "Отношения" : "Relationships"}: ${c.relationships}` : "",
        ]
          .filter(Boolean)
          .join(" | ");
        return `- ${c.name} (${roleTag}): ${details}`;
      }),
    ];
    nextNotes = upsertNotesSection(nextNotes, "characters", lang, lines.join("\n"));
  }

  if (chosen.has("plot_threads")) {
    const body = concept.plotThreads.map((th, i) => `${i + 1}. ${th}`).join("\n");
    nextNotes = upsertNotesSection(nextNotes, "plot_threads", lang, body);
  }

  if (chosen.has("style_notes")) {
    nextNotes = upsertNotesSection(nextNotes, "style_notes", lang, concept.styleNotes.trim());
  }

  return {
    idea: nextIdea,
    genre: nextGenre,
    customGenre: nextCustomGenre,
    characterCount: nextCharCount,
    notes: nextNotes,
  };
}
