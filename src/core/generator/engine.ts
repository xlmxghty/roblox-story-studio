import {
  AnalysisCancelled,
  DEFAULT_GEMINI_MODEL,
  InvalidAiResponse,
  type GeminiTransport,
} from "../analysis/gemini";
import { buildScenes, totalDuration } from "../analysis/scenes";
import { cleanName, nameKey } from "../analysis/text";
import type { Analysis } from "../analysis/types";
import { sha256Hex } from "../hash";
import { computeBatchTarget, computePacingBudget } from "./pacing";
import { batchSystemPrompt, buildBatchPrompt, buildPlanPrompt, planSystemPrompt } from "./prompts";
import { SCENE_BATCH_SCHEMA, STORY_PLAN_SCHEMA } from "./schemas";
import {
  appendGeneratedLines,
  buildAiLineSnapshots,
  createBuilderFromAnalysis,
  createBuilderFromBible,
  renderScriptFromAnalysis,
  resolveRawLineSceneIndices,
  type ValidateSceneIndexOptions,
} from "./serialize";
import type {
  BibleCharacter,
  BibleLocation,
  RawGeneratedLine,
  RawGeneratedSceneBatch,
  ScenePlanItem,
  StoryBible,
  StoryBibleState,
  StoryGenerationParams,
} from "./types";

const MAX_ATTEMPTS = 3;
const PLAN_TEMPERATURE = 0.7;
const SCRIPT_TEMPERATURE = 0.75;
const SCENES_PER_BATCH = 3;
const TAIL_LINES_COUNT = 5;

function isObj(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}
function isStr(x: unknown): x is string {
  return typeof x === "string";
}
function isNum(x: unknown): x is number {
  return typeof x === "number" && Number.isFinite(x);
}

/** Strips markdown code fences if a model ignores the JSON-only instruction. */
function extractJson(raw: string): string {
  const t = raw.trim();
  const fenced = t.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced && fenced[1] !== undefined) return fenced[1];
  const a = t.indexOf("{");
  const b = t.lastIndexOf("}");
  return a !== -1 && b > a ? t.slice(a, b + 1) : t;
}

export function validatePlanResponse(raw: string, params: StoryGenerationParams): StoryBible {
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJson(raw));
  } catch (e) {
    throw new InvalidAiResponse([`Not valid JSON (${e instanceof Error ? e.message : String(e)})`]);
  }
  if (!isObj(parsed)) throw new InvalidAiResponse(["Root must be an object"]);

  const problems: string[] = [];
  const title = isStr(parsed.title) && parsed.title.trim() ? parsed.title.trim() : "";
  if (!title) problems.push("title is missing");
  const synopsis = isStr(parsed.synopsis) && parsed.synopsis.trim() ? parsed.synopsis.trim() : "";
  if (!synopsis) problems.push("synopsis is missing");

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
      // Guard against accidental narrator when not requested.
      if (!params.includeNarrator && (key === "narrator" || key === "рассказчик")) continue;
      seenCharKeys.add(key);
      characters.push({
        name,
        aliases: Array.isArray(c.aliases) ? c.aliases.filter(isStr).map(cleanName).filter(Boolean) : [],
        role: isStr(c.role) ? c.role.trim() : "",
        traits: isStr(c.traits) ? c.traits.trim() : "",
        relationships: isStr(c.relationships) ? c.relationships.trim() : "",
        speechStyle: isStr(c.speechStyle) ? c.speechStyle.trim() : "",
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

  const scenes: ScenePlanItem[] = [];
  if (!Array.isArray(parsed.scenes) || parsed.scenes.length === 0) {
    problems.push("scenes must be a non-empty array");
  } else {
    parsed.scenes.forEach((s, idx) => {
      if (!isObj(s) || !isStr(s.summary) || !s.summary.trim()) {
        problems.push(`scenes[${idx}].summary is missing`);
        return;
      }
      const rawLoc = isStr(s.location) ? cleanName(s.location) : "";
      const matchedLoc = locations.find((l) => nameKey(l.name) === nameKey(rawLoc)) ?? locations[0];
      scenes.push({
        index: idx + 1,
        title: isStr(s.title) && s.title.trim() ? s.title.trim() : `Scene ${idx + 1}`,
        location: matchedLoc ? matchedLoc.name : rawLoc,
        participants: Array.isArray(s.participants) ? s.participants.filter(isStr).map(cleanName).filter(Boolean) : [],
        summary: s.summary.trim(),
        transition: s.transition === "fade" ? "fade" : "cut",
        targetDurationSec: isNum(s.targetDurationSec) && s.targetDurationSec > 0 ? Math.round(s.targetDurationSec) : 35,
      });
    });
  }

  if (problems.length > 0) throw new InvalidAiResponse(problems);

  return {
    version: 1,
    title,
    synopsis,
    params,
    characters,
    locations,
    scenes,
  };
}

export function validateBatchResponse(raw: string, opts?: ValidateSceneIndexOptions): RawGeneratedSceneBatch {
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

  const stateUpdate = Array.isArray(parsed.stateUpdate)
    ? parsed.stateUpdate.filter(isStr).map((s) => s.trim()).filter(Boolean)
    : [];

  return {
    lines,
    stateUpdate,
    hasSceneIndices: idxCheck.hasAnyProvided,
    coveredSceneIndices: idxCheck.coveredSceneIndices,
    missingSceneIndices: idxCheck.missingSceneIndices,
  };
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
        : `${opts.prompt}\n\nYour previous answer failed validation (${lastInvalid!.problems.slice(0, 3).join("; ")}). Return ONLY valid JSON matching the schema.`;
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

export interface GeneratePlanOptions {
  params: StoryGenerationParams;
  transport: GeminiTransport;
  model?: string;
  signal?: AbortSignal;
}

/** Phase 1: generates Story Bible + scene-by-scene outline. */
export async function generateStoryPlan(opts: GeneratePlanOptions): Promise<StoryBible> {
  if (!opts.params.idea.trim()) {
    throw new InvalidAiResponse(["Story idea must not be empty"]);
  }
  const model = opts.model?.trim() || DEFAULT_GEMINI_MODEL;
  const budget = computePacingBudget(opts.params.targetDurationSec, opts.params.language);
  return callWithRetry(
    {
      transport: opts.transport,
      model,
      system: planSystemPrompt(opts.params.language),
      prompt: buildPlanPrompt(opts.params, budget),
      schema: STORY_PLAN_SCHEMA as unknown as Record<string, unknown>,
      temperature: PLAN_TEMPERATURE,
      signal: opts.signal,
    },
    (raw) => validatePlanResponse(raw, opts.params),
  );
}

export interface GenerationBatchSnapshot {
  analysis: Analysis;
  scriptText: string;
  state: StoryBibleState;
  batchIndex: number;
  totalBatches: number;
}

export interface GenerateScriptOptions {
  bible: StoryBible;
  transport: GeminiTransport;
  model?: string;
  /** Number of scenes requested per API call (default 3). */
  scenesPerBatch?: number;
  signal?: AbortSignal;
  now?: () => string;
  /** Optional checkpoint to resume an interrupted or failed generation without losing earlier scenes. */
  resumeFrom?: {
    analysis: Analysis;
    state: StoryBibleState;
  };
  /** Called after EVERY completed batch so the caller can persist progress to disk immediately. */
  onBatchComplete?: (snapshot: GenerationBatchSnapshot) => void | Promise<void>;
  /** Called if a batch fails or is cancelled after earlier batches succeeded, with the latest saved state. */
  onInterrupted?: (snapshot: { analysis: Analysis; scriptText: string; state: StoryBibleState; error: unknown }) => void | Promise<void>;
}

export interface GeneratedStoryResult {
  analysis: Analysis;
  scriptText: string;
  state: StoryBibleState;
}

/**
 * Phase 2 + 3: generates dialogue in batches, maintaining Story Bible consistency,
 * rolling summary, tail window, adaptive pacing, and per-batch checkpoint callbacks.
 */
export async function generateStoryScript(opts: GenerateScriptOptions): Promise<GeneratedStoryResult> {
  const model = opts.model?.trim() || opts.resumeFrom?.state.model || DEFAULT_GEMINI_MODEL;
  const now = opts.now ?? (() => new Date().toISOString());
  const batchSize = Math.max(1, Math.min(5, opts.scenesPerBatch ?? SCENES_PER_BATCH));
  const { bible } = opts;

  const builder = opts.resumeFrom
    ? createBuilderFromAnalysis(opts.resumeFrom.analysis, bible)
    : createBuilderFromBible(bible);

  const completed = new Set<number>(opts.resumeFrom?.state.completedScenes ?? []);
  const rollingSummary = [...(opts.resumeFrom?.state.rollingSummary ?? [])];

  const remainingScenes = bible.scenes.filter((s) => !completed.has(s.index));
  const batches: ScenePlanItem[][] = [];
  for (let i = 0; i < remainingScenes.length; i += batchSize) {
    batches.push(remainingScenes.slice(i, i + batchSize));
  }

  const buildSnapshot = async (status: StoryBibleState["status"], lastError?: string) => {
    const ts = now();
    const draft = builder.build({ method: "gemini-generated", model, scriptSha256: "", now: ts });
    const scriptText = renderScriptFromAnalysis(draft);
    const sha = await sha256Hex(scriptText);
    const analysis: Analysis = {
      ...draft,
      provider: opts.transport.provider ?? "gemini",
      basedOnScriptSha256: sha,
      createdAt: opts.resumeFrom?.analysis.createdAt ?? ts,
      updatedAt: ts,
    };
    const mergedSnapshots: Record<string, string> = {
      ...buildAiLineSnapshots(analysis.lines),
      ...(opts.resumeFrom?.state.aiLineSnapshots ?? {}),
    };
    const state: StoryBibleState = {
      version: 1,
      bible,
      model,
      provider: opts.transport.provider ?? "gemini",
      status,
      completedScenes: [...completed].sort((a, b) => a - b),
      rollingSummary: [...rollingSummary],
      aiLineSnapshots: mergedSnapshots,
      lastError,
      updatedAt: ts,
    };
    return { analysis, scriptText, state };
  };

  if (batches.length === 0) {
    const done = await buildSnapshot("completed");
    return done;
  }

  const system = batchSystemPrompt(bible.params.language, Boolean(bible.params.includeNarrator));

  for (let bIdx = 0; bIdx < batches.length; bIdx++) {
    const batchScenes = batches[bIdx]!;
    const firstScene = batchScenes[0]!;
    const currentDraft = builder.build({ method: "gemini-generated", model, scriptSha256: "", now: now() });
    const generatedDurationSec = totalDuration(buildScenes(currentDraft));
    const pacing = computeBatchTarget({
      lang: bible.params.language,
      targetTotalSec: bible.params.targetDurationSec,
      generatedDurationSec,
      completedSceneCount: completed.size,
      batchSceneCount: batchScenes.length,
      totalSceneCount: bible.scenes.length,
    });

    const charById = new Map(builder.characters.map((c) => [c.id, c.name]));
    const tailLines = builder.lines.slice(-TAIL_LINES_COUNT).map((l) => ({
      speaker: l.speakerId ? charById.get(l.speakerId) ?? "???" : "???",
      text: l.text,
    }));

    const prompt = buildBatchPrompt({
      bible,
      batchScenes,
      rollingSummary,
      tailLines,
      pacing,
    });

    try {
      const batchSceneIndices = batchScenes.map((s) => s.index);
      const result = await callWithRetry(
        {
          transport: opts.transport,
          model,
          system,
          prompt,
          schema: SCENE_BATCH_SCHEMA as unknown as Record<string, unknown>,
          temperature: SCRIPT_TEMPERATURE,
          signal: opts.signal,
        },
        (raw, attempt, maxAttempts) =>
          validateBatchResponse(raw, {
            expectedSceneIndices: batchSceneIndices,
            strictSceneIndex: attempt < maxAttempts,
          }),
      );

      appendGeneratedLines(builder, result.lines, {
        bible,
        fallbackLocationName: firstScene.location,
        startNewScene: builder.lines.length > 0,
        batchScenes,
      });
      for (const note of result.stateUpdate) rollingSummary.push(note);

      if (result.hasSceneIndices && result.missingSceneIndices && result.missingSceneIndices.length > 0) {
        for (const sIdx of result.coveredSceneIndices ?? []) {
          completed.add(sIdx);
        }
        throw new InvalidAiResponse([
          `Incomplete planned scene coverage after ${MAX_ATTEMPTS} attempts: missing sceneIndex [${result.missingSceneIndices.join(",")}]`,
        ]);
      }

      for (const s of batchScenes) completed.add(s.index);

      const isFinal = bIdx === batches.length - 1;
      const snap = await buildSnapshot(isFinal ? "completed" : "in_progress");
      await opts.onBatchComplete?.({
        ...snap,
        batchIndex: bIdx + 1,
        totalBatches: batches.length,
      });

      if (isFinal) return snap;
    } catch (error) {
      const status: StoryBibleState["status"] = error instanceof AnalysisCancelled ? "cancelled" : "failed";
      const msg = error instanceof Error ? error.message : String(error);
      const snap = await buildSnapshot(status, msg);
      await opts.onInterrupted?.({ ...snap, error });
      throw error;
    }
  }

  return buildSnapshot("completed");
}
