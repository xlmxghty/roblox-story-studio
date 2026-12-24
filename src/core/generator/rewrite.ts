import {
  AnalysisCancelled,
  DEFAULT_GEMINI_MODEL,
  InvalidAiResponse,
  type GeminiTransport,
} from "../analysis/gemini";
import { buildScenes, totalDuration, type Scene } from "../analysis/scenes";
import { cleanName, nameKey } from "../analysis/text";
import { EMOTIONS, type Analysis, type AnalysisLine, type Emotion, type ReviewReason, type Transition } from "../analysis/types";
import { sha256Hex } from "../hash";
import { computeBatchTarget } from "./pacing";
import { REWRITE_BATCH_SCHEMA } from "./schemas";
import {
  appendGeneratedLines,
  createBuilderFromAnalysis,
  inspectLinesForManualEdits,
  lineFingerprint,
  renderScriptFromAnalysis,
  type RangeEditInspection,
} from "./serialize";
import type { RawGeneratedLine, StoryBible, StoryBibleState } from "./types";

const MAX_ATTEMPTS = 3;
const REWRITE_TEMPERATURE = 0.72;
const EMOTION_SET = new Set<string>(EMOTIONS);

export type RewriteConflictMode = "replace_all" | "preserve_manual";

export class ManualEditsProtectedError extends Error {
  constructor(public inspection: RangeEditInspection) {
    super("Target range contains protected manual edits or lacks an AI baseline snapshot.");
    this.name = "ManualEditsProtectedError";
  }
}

export interface RewriteResult {
  analysis: Analysis;
  scriptText: string;
  state: StoryBibleState;
  changed: boolean;
}

const SINGLE_LINE_SCHEMA = {
  type: "object",
  properties: {
    speaker: { type: ["string", "null"] },
    text: { type: "string" },
    emotion: { type: "string", enum: [...EMOTIONS] },
    intonation: { type: "string" },
    action: { type: "string" },
  },
  required: ["speaker", "text", "emotion", "intonation", "action"],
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

function asEmotion(s: string): Emotion {
  const k = s.trim().toLowerCase();
  return EMOTION_SET.has(k) ? (k as Emotion) : "neutral";
}

function asTransition(s: string): Transition {
  return s === "fade" ? "fade" : "cut";
}

async function callJson<T>(
  opts: {
    transport: GeminiTransport;
    model: string;
    system: string;
    prompt: string;
    schema: Record<string, unknown>;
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
        : `${opts.prompt}\n\nYour previous answer failed validation (${lastInvalid!.problems.slice(0, 3).join("; ")}). Return ONLY valid JSON matching the schema.`;
    const raw = await opts.transport.generate({
      model: opts.model,
      system: opts.system,
      prompt,
      schema: opts.schema,
      temperature: REWRITE_TEMPERATURE,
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

function validateBatch(raw: string): { lines: RawGeneratedLine[]; stateUpdate: string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJson(raw));
  } catch (e) {
    throw new InvalidAiResponse([`Not valid JSON (${e instanceof Error ? e.message : String(e)})`]);
  }
  if (!isObj(parsed) || !Array.isArray(parsed.lines) || parsed.lines.length === 0) {
    throw new InvalidAiResponse(["lines must be a non-empty array"]);
  }
  const problems: string[] = [];
  const lines: RawGeneratedLine[] = [];
  parsed.lines.forEach((r, i) => {
    if (!isObj(r)) return void problems.push(`lines[${i}] must be an object`);
    if (!isStr(r.text) || !r.text.trim()) return void problems.push(`lines[${i}].text is missing`);
    if (r.kind !== "dialogue" && r.kind !== "narration") return void problems.push(`lines[${i}].kind is invalid`);
    lines.push({
      kind: r.kind,
      speaker: isStr(r.speaker) && r.speaker.trim() ? r.speaker.trim() : null,
      text: r.text.trim(),
      emotion: isStr(r.emotion) ? r.emotion : "neutral",
      intonation: isStr(r.intonation) ? r.intonation : "",
      action: isStr(r.action) ? r.action : "",
      location: isStr(r.location) ? r.location : "",
      transition: asTransition(isStr(r.transition) ? r.transition : "cut"),
    });
  });
  if (problems.length > 0) throw new InvalidAiResponse(problems);
  const stateUpdate = Array.isArray(parsed.stateUpdate)
    ? parsed.stateUpdate.filter(isStr).map((s) => s.trim()).filter(Boolean)
    : [];
  return { lines, stateUpdate };
}

function validateSingleLine(raw: string): {
  speaker: string | null;
  text: string;
  emotion: Emotion;
  intonation: string;
  action: string;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJson(raw));
  } catch (e) {
    throw new InvalidAiResponse([`Not valid JSON (${e instanceof Error ? e.message : String(e)})`]);
  }
  if (!isObj(parsed) || !isStr(parsed.text) || !parsed.text.trim()) {
    throw new InvalidAiResponse(["text is missing"]);
  }
  return {
    speaker: isStr(parsed.speaker) && parsed.speaker.trim() ? parsed.speaker.trim() : null,
    text: parsed.text.trim(),
    emotion: asEmotion(isStr(parsed.emotion) ? parsed.emotion : "neutral"),
    intonation: isStr(parsed.intonation) ? parsed.intonation.trim() : "",
    action: isStr(parsed.action) ? parsed.action.trim() : "",
  };
}

/** Synthesizes a minimal StoryBible from Analysis when an imported project has no story-bible.json yet. */
function synthesizeBibleFromAnalysis(analysis: Analysis): StoryBible {
  const scenes = buildScenes(analysis);
  const locById = new Map(analysis.locations.map((l) => [l.id, l.name]));
  const charById = new Map(analysis.characters.map((c) => [c.id, c.name]));
  return {
    version: 1,
    title: "Story",
    synopsis: "",
    params: {
      idea: "",
      genre: "custom",
      language: analysis.language,
      format: "16:9",
      targetDurationSec: Math.max(60, Math.round(totalDuration(scenes))),
      characterCount: analysis.characters.filter((c) => c.kind === "character").length,
      includeNarrator: analysis.characters.some((c) => c.kind === "narrator"),
    },
    characters: analysis.characters
      .filter((c) => c.kind === "character")
      .map((c) => ({ name: c.name, aliases: [...c.aliases], role: "", traits: "", relationships: "", speechStyle: "" })),
    locations: analysis.locations.map((l) => ({ name: l.name, description: l.description })),
    scenes: scenes.map((s) => ({
      index: s.index + 1,
      title: `Scene ${s.index + 1}`,
      location: locById.get(s.locationId) ?? "",
      participants: [
        ...new Set(
          s.lineIds
            .map((id) => analysis.lines.find((l) => l.id === id)?.speakerId)
            .filter((id): id is string => Boolean(id))
            .map((id) => charById.get(id) ?? "")
            .filter(Boolean),
        ),
      ],
      summary: "",
      transition: s.transition,
      targetDurationSec: Math.max(15, Math.round(s.durationSec)),
    })),
  };
}

function formatStoryContext(analysis: Analysis, bibleState?: StoryBibleState | null): string {
  const parts: string[] = [];
  if (bibleState?.bible.title) parts.push(`Title: ${bibleState.bible.title}`);
  if (bibleState?.bible.synopsis) parts.push(`Synopsis: ${bibleState.bible.synopsis}`);

  const chars =
    bibleState?.bible.characters.length
      ? bibleState.bible.characters
          .map((c) => `- ${c.name}${c.role ? ` (${c.role})` : ""}${c.traits ? `: ${c.traits}` : ""}${c.relationships ? `. Relationships: ${c.relationships}` : ""}${c.speechStyle ? `. Speech: ${c.speechStyle}` : ""}`)
          .join("\n")
      : analysis.characters
          .filter((c) => c.kind === "character")
          .map((c) => `- ${c.name}`)
          .join("\n");
  parts.push(`Characters (use ONLY these exact names):\n${chars}`);

  const locs = analysis.locations.map((l) => `- ${l.name}${l.description ? `: ${l.description}` : ""}`).join("\n");
  parts.push(`Locations (use ONLY these exact names):\n${locs}`);

  if (bibleState?.rollingSummary.length) {
    parts.push("Established plot events:\n" + bibleState.rollingSummary.map((b) => `- ${b}`).join("\n"));
  }
  return parts.join("\n\n");
}

function formatLines(lines: AnalysisLine[], analysis: Analysis): string {
  const charById = new Map(analysis.characters.map((c) => [c.id, c.name]));
  return lines.map((l) => `${l.speakerId ? charById.get(l.speakerId) ?? "???" : "???"}: ${l.text}`).join("\n");
}

function systemRewritePrompt(lang: Analysis["language"], includeNarrator: boolean): string {
  const langName = lang === "ru" ? "Russian" : "English";
  return [
    "You are editing or extending a Roblox story video script.",
    `Write all dialogue, intonation hints, actions, and stateUpdate bullets in ${langName}.`,
    "Strict rules:",
    "1. Use ONLY existing character names from the provided list. Do NOT invent new characters unless explicitly asked in the user instruction.",
    "2. Use ONLY existing location names from the provided list.",
    includeNarrator
      ? "3. Narration is allowed when appropriate (kind='narration', speaker=null)."
      : "3. DO NOT generate narration or a Narrator. Every line MUST have kind='dialogue'.",
    `4. emotion must be one of: ${EMOTIONS.join(", ")}.`,
    "5. Keep emotion, intonation, and action independent.",
    "6. Return JSON only matching the schema.",
  ].join("\n");
}

async function finalizeResult(opts: {
  nextAnalysis: Analysis;
  prevBibleState?: StoryBibleState | null;
  model: string;
  newAiLines: AnalysisLine[];
  removedLineIds: Set<string>;
  stateUpdate: string[];
  now: () => string;
  changed: boolean;
}): Promise<RewriteResult> {
  const ts = opts.now();
  const scriptText = renderScriptFromAnalysis(opts.nextAnalysis);
  const sha = await sha256Hex(scriptText);
  const analysis: Analysis = {
    ...opts.nextAnalysis,
    basedOnScriptSha256: sha,
    updatedAt: ts,
  };

  const baseState: StoryBibleState = opts.prevBibleState
    ? {
        ...opts.prevBibleState,
        rollingSummary: [...opts.prevBibleState.rollingSummary],
        aiLineSnapshots: { ...(opts.prevBibleState.aiLineSnapshots ?? {}) },
      }
    : {
        version: 1,
        bible: synthesizeBibleFromAnalysis(analysis),
        model: opts.model,
        status: "completed",
        completedScenes: buildScenes(analysis).map((s) => s.index + 1),
        rollingSummary: [],
        aiLineSnapshots: {},
        updatedAt: ts,
      };

  const snapshots = baseState.aiLineSnapshots ?? {};
  for (const id of opts.removedLineIds) delete snapshots[id];
  for (const l of opts.newAiLines) {
    if (l.origin === "ai") snapshots[l.id] = lineFingerprint(l);
  }
  baseState.aiLineSnapshots = snapshots;
  if (opts.stateUpdate.length > 0) {
    baseState.rollingSummary = [...baseState.rollingSummary, ...opts.stateUpdate];
  }
  baseState.updatedAt = ts;

  return { analysis, scriptText, state: baseState, changed: opts.changed };
}

// ---------- Inspection helpers (safe manual-edit detection) ----------

export function inspectSceneForEdits(
  analysis: Analysis,
  sceneIndex: number,
  bibleState?: StoryBibleState | null,
): { scene: Scene; inspection: RangeEditInspection } {
  const scenes = buildScenes(analysis);
  const scene = scenes[sceneIndex];
  if (!scene) throw new Error(`Scene ${sceneIndex + 1} not found`);
  const targetIds = new Set(scene.lineIds);
  return {
    scene,
    inspection: inspectLinesForManualEdits(analysis.lines, targetIds, bibleState?.aiLineSnapshots),
  };
}

export function inspectLineForEdits(
  analysis: Analysis,
  lineId: string,
  bibleState?: StoryBibleState | null,
): RangeEditInspection {
  return inspectLinesForManualEdits(analysis.lines, new Set([lineId]), bibleState?.aiLineSnapshots);
}

export function inspectEndingForEdits(
  analysis: Analysis,
  fromSceneIndex: number,
  bibleState?: StoryBibleState | null,
): { affectedScenes: Scene[]; inspection: RangeEditInspection } {
  const scenes = buildScenes(analysis);
  const start = Math.max(0, Math.min(scenes.length - 1, fromSceneIndex));
  const affectedScenes = scenes.slice(start);
  const targetIds = new Set(affectedScenes.flatMap((s) => s.lineIds));
  return {
    affectedScenes,
    inspection: inspectLinesForManualEdits(analysis.lines, targetIds, bibleState?.aiLineSnapshots),
  };
}

// ---------- Core range replacement helper (shared by regenerateScene & rewriteEnding) ----------

async function rewriteLineRange(opts: {
  analysis: Analysis;
  targetLineIds: Set<string>;
  fallbackLocationName: string;
  taskDescription: string;
  instruction?: string;
  bibleState?: StoryBibleState | null;
  confirmMode?: RewriteConflictMode;
  transport: GeminiTransport;
  model?: string;
  signal?: AbortSignal;
  now?: () => string;
}): Promise<RewriteResult> {
  const model = opts.model?.trim() || opts.bibleState?.model || opts.analysis.model || DEFAULT_GEMINI_MODEL;
  const now = opts.now ?? (() => new Date().toISOString());

  const inspection = inspectLinesForManualEdits(opts.analysis.lines, opts.targetLineIds, opts.bibleState?.aiLineSnapshots);
  if (inspection.requiresConfirmation && !opts.confirmMode) {
    throw new ManualEditsProtectedError(inspection);
  }
  const mode: RewriteConflictMode = opts.confirmMode ?? "replace_all";

  // Preserve-manual mode when ALL target lines are protected: nothing to regenerate.
  if (mode === "preserve_manual" && inspection.unmodifiedLineIds.length === 0) {
    return finalizeResult({
      nextAnalysis: {
        ...opts.analysis,
        characters: opts.analysis.characters.map((c) => ({ ...c, aliases: [...c.aliases] })),
        locations: opts.analysis.locations.map((l) => ({ ...l })),
        lines: opts.analysis.lines.map((l) => ({ ...l })),
      },
      prevBibleState: opts.bibleState,
      model,
      newAiLines: [],
      removedLineIds: new Set(),
      stateUpdate: [],
      now,
      changed: false,
    });
  }

  // Locate span in analysis.lines.
  const indices: number[] = [];
  opts.analysis.lines.forEach((l, i) => {
    if (opts.targetLineIds.has(l.id)) indices.push(i);
  });
  if (indices.length === 0) throw new Error("No target lines found in analysis");
  const firstIdx = indices[0]!;
  const lastIdx = indices[indices.length - 1]!;

  const beforeLines = opts.analysis.lines.slice(Math.max(0, firstIdx - 3), firstIdx);
  const afterLines = opts.analysis.lines.slice(lastIdx + 1, lastIdx + 4);
  const currentTargetLines = indices.map((i) => opts.analysis.lines[i]!);
  const protectedIds = new Set([...inspection.modifiedLineIds, ...inspection.missingBaselineLineIds]);

  const includeNarrator = opts.bibleState?.bible.params.includeNarrator ?? opts.analysis.characters.some((c) => c.kind === "narrator");
  const effectiveBible = opts.bibleState?.bible ?? synthesizeBibleFromAnalysis(opts.analysis);

  const promptParts = [
    formatStoryContext(opts.analysis, opts.bibleState),
    `Task: ${opts.taskDescription}`,
  ];
  if (beforeLines.length > 0) {
    promptParts.push("Lines immediately BEFORE this section (keep continuity, do not repeat):\n" + formatLines(beforeLines, opts.analysis));
  }
  promptParts.push("Current lines in the target section:\n" + formatLines(currentTargetLines, opts.analysis));
  if (mode === "preserve_manual") {
    const protectedLines = currentTargetLines.filter((l) => protectedIds.has(l.id));
    promptParts.push(
      `IMPORTANT: The user manually edited some lines. Generate exactly ${inspection.unmodifiedLineIds.length} replacement line(s) ONLY for the unedited slots while respecting these fixed user lines:\n` +
        formatLines(protectedLines, opts.analysis),
    );
  }
  if (afterLines.length > 0) {
    promptParts.push("Lines immediately AFTER this section (connect smoothly into them, do not repeat):\n" + formatLines(afterLines, opts.analysis));
  }
  if (opts.instruction?.trim()) {
    promptParts.push(`User instruction: ${opts.instruction.trim()}`);
  }

  const response = await callJson(
    {
      transport: opts.transport,
      model,
      system: systemRewritePrompt(opts.analysis.language, includeNarrator),
      prompt: promptParts.join("\n\n"),
      schema: REWRITE_BATCH_SCHEMA as unknown as Record<string, unknown>,
      signal: opts.signal,
    },
    validateBatch,
  );

  // Convert raw lines into schema-compliant AnalysisLines using existing characters/locations only.
  const tempBuilder = createBuilderFromAnalysis({ ...opts.analysis, lines: [] }, effectiveBible);
  const generatedLines = appendGeneratedLines(tempBuilder, response.lines, {
    bible: effectiveBible,
    fallbackLocationName: opts.fallbackLocationName,
  });

  // Build updated lines array without mutating opts.analysis or touching untouched line IDs.
  const nextLines: AnalysisLine[] = [];
  const removedIds = new Set<string>();
  const keptAiLines: AnalysisLine[] = [];

  if (mode === "replace_all") {
    let inserted = false;
    for (const line of opts.analysis.lines) {
      if (opts.targetLineIds.has(line.id)) {
        removedIds.add(line.id);
        if (!inserted) {
          for (const g of generatedLines) {
            nextLines.push(g);
            keptAiLines.push(g);
          }
          inserted = true;
        }
      } else {
        nextLines.push({ ...line });
      }
    }
  } else {
    // preserve_manual: keep every protected line verbatim; replace only unmodified AI slots.
    let genCursor = 0;
    const unmodifiedSet = new Set(inspection.unmodifiedLineIds);
    for (const line of opts.analysis.lines) {
      if (unmodifiedSet.has(line.id)) {
        const replacement = generatedLines[genCursor++];
        if (replacement) {
          removedIds.add(line.id);
          nextLines.push(replacement);
          keptAiLines.push(replacement);
        } else {
          nextLines.push({ ...line });
        }
      } else {
        nextLines.push({ ...line });
      }
    }
  }

  const nextAnalysis: Analysis = {
    ...opts.analysis,
    characters: tempBuilder.characters,
    locations: tempBuilder.locations,
    lines: nextLines,
  };

  return finalizeResult({
    nextAnalysis,
    prevBibleState: opts.bibleState,
    model,
    newAiLines: keptAiLines,
    removedLineIds: removedIds,
    stateUpdate: response.stateUpdate,
    now,
    changed: keptAiLines.length > 0,
  });
}

// ---------- Public Stage C operations ----------

export async function regenerateScene(opts: {
  analysis: Analysis;
  sceneIndex: number;
  instruction?: string;
  bibleState?: StoryBibleState | null;
  confirmMode?: RewriteConflictMode;
  transport: GeminiTransport;
  model?: string;
  signal?: AbortSignal;
  now?: () => string;
}): Promise<RewriteResult> {
  const { scene } = inspectSceneForEdits(opts.analysis, opts.sceneIndex, opts.bibleState);
  const locName = opts.analysis.locations.find((l) => l.id === scene.locationId)?.name ?? "";
  return rewriteLineRange({
    analysis: opts.analysis,
    targetLineIds: new Set(scene.lineIds),
    fallbackLocationName: locName,
    taskDescription: `Rewrite Scene ${scene.index + 1} (location: ${locName}). Preserve continuity with surrounding scenes.`,
    instruction: opts.instruction,
    bibleState: opts.bibleState,
    confirmMode: opts.confirmMode,
    transport: opts.transport,
    model: opts.model,
    signal: opts.signal,
    now: opts.now,
  });
}

export async function regenerateLine(opts: {
  analysis: Analysis;
  lineId: string;
  instruction?: string;
  bibleState?: StoryBibleState | null;
  confirmReplace?: boolean;
  transport: GeminiTransport;
  model?: string;
  signal?: AbortSignal;
  now?: () => string;
}): Promise<RewriteResult> {
  const idx = opts.analysis.lines.findIndex((l) => l.id === opts.lineId);
  if (idx === -1) throw new Error(`Line ${opts.lineId} not found`);

  const inspection = inspectLineForEdits(opts.analysis, opts.lineId, opts.bibleState);
  if (inspection.requiresConfirmation && !opts.confirmReplace) {
    throw new ManualEditsProtectedError(inspection);
  }

  const target = opts.analysis.lines[idx]!;
  const model = opts.model?.trim() || opts.bibleState?.model || opts.analysis.model || DEFAULT_GEMINI_MODEL;
  const now = opts.now ?? (() => new Date().toISOString());

  const before = opts.analysis.lines.slice(Math.max(0, idx - 3), idx);
  const after = opts.analysis.lines.slice(idx + 1, idx + 4);
  const charById = new Map(opts.analysis.characters.map((c) => [c.id, c]));
  const currentSpeakerName = target.speakerId ? charById.get(target.speakerId)?.name ?? null : null;
  const locName = opts.analysis.locations.find((l) => l.id === target.locationId)?.name ?? "";

  const langName = opts.analysis.language === "ru" ? "Russian" : "English";
  const system = [
    "You are rewriting a single line of dialogue in a Roblox story video.",
    `Write text, intonation, and action in ${langName}.`,
    "Keep the same speaker unless the user instruction explicitly asks to change it.",
    "Use ONLY character names from the Story Bible. Never invent new characters.",
    `emotion must be one of: ${EMOTIONS.join(", ")}.`,
    "Return JSON only matching the schema.",
  ].join("\n");

  const promptParts = [
    formatStoryContext(opts.analysis, opts.bibleState),
    `Current location: ${locName}`,
    before.length > 0 ? "Context BEFORE (up to 3 lines):\n" + formatLines(before, opts.analysis) : "",
    `Line to rewrite:\n${currentSpeakerName ?? "???"}: ${target.text}`,
    after.length > 0 ? "Context AFTER (up to 3 lines):\n" + formatLines(after, opts.analysis) : "",
    opts.instruction?.trim() ? `User instruction: ${opts.instruction.trim()}` : "Improve phrasing and emotional impact while preserving meaning.",
  ].filter(Boolean);

  const rewritten = await callJson(
    {
      transport: opts.transport,
      model,
      system,
      prompt: promptParts.join("\n\n"),
      schema: SINGLE_LINE_SCHEMA as unknown as Record<string, unknown>,
      signal: opts.signal,
    },
    validateSingleLine,
  );

  // Resolve speaker strictly against existing Story Bible / Analysis characters.
  let nextSpeakerId: string | null = target.speakerId;
  let reviewReason: ReviewReason | null = null;
  if (rewritten.speaker !== null) {
    const key = nameKey(cleanName(rewritten.speaker));
    const matched = opts.analysis.characters.find(
      (c) => c.kind === "character" && (nameKey(c.name) === key || c.aliases.some((a) => nameKey(a) === key)),
    );
    if (matched) {
      nextSpeakerId = matched.id;
    } else {
      // Model returned an unknown character name: do not invent a character or guess silently.
      nextSpeakerId = null;
      reviewReason = "unknown_speaker";
    }
  } else if (target.kind === "dialogue" && !nextSpeakerId) {
    reviewReason = "unknown_speaker";
  }

  const updatedLine: AnalysisLine = {
    ...target,
    speakerId: nextSpeakerId,
    text: rewritten.text,
    emotion: rewritten.emotion,
    intonation: rewritten.intonation,
    action: rewritten.action,
    needsReview: reviewReason !== null,
    reviewReason,
    origin: "ai",
  };

  const nextLines = opts.analysis.lines.map((l, i) => (i === idx ? updatedLine : { ...l }));
  const nextAnalysis: Analysis = {
    ...opts.analysis,
    characters: opts.analysis.characters.map((c) => ({ ...c, aliases: [...c.aliases] })),
    locations: opts.analysis.locations.map((l) => ({ ...l })),
    lines: nextLines,
  };

  return finalizeResult({
    nextAnalysis,
    prevBibleState: opts.bibleState,
    model,
    newAiLines: [updatedLine],
    removedLineIds: new Set(),
    stateUpdate: [],
    now,
    changed: true,
  });
}

export async function continueStory(opts: {
  analysis: Analysis;
  additionalDurationSec?: number;
  sceneCount?: number;
  instruction?: string;
  bibleState?: StoryBibleState | null;
  transport: GeminiTransport;
  model?: string;
  signal?: AbortSignal;
  now?: () => string;
}): Promise<RewriteResult> {
  const model = opts.model?.trim() || opts.bibleState?.model || opts.analysis.model || DEFAULT_GEMINI_MODEL;
  const now = opts.now ?? (() => new Date().toISOString());
  const scenes = buildScenes(opts.analysis);
  const currentDurationSec = totalDuration(scenes);
  const addSec = Math.max(30, Math.min(300, Math.round(opts.additionalDurationSec ?? 60)));
  const addScenes = Math.max(1, Math.min(4, Math.round(opts.sceneCount ?? Math.max(1, Math.round(addSec / 38)))));

  const pacing = computeBatchTarget({
    lang: opts.analysis.language,
    targetTotalSec: currentDurationSec + addSec,
    generatedDurationSec: currentDurationSec,
    completedSceneCount: scenes.length,
    batchSceneCount: addScenes,
    totalSceneCount: scenes.length + addScenes,
  });

  const tailLines = opts.analysis.lines.slice(-5);
  const lastLoc =
    opts.analysis.locations.find((l) => l.id === opts.analysis.lines[opts.analysis.lines.length - 1]?.locationId)?.name ??
    opts.analysis.locations[0]?.name ??
    "";
  const includeNarrator = opts.bibleState?.bible.params.includeNarrator ?? opts.analysis.characters.some((c) => c.kind === "narrator");
  const effectiveBible = opts.bibleState?.bible ?? synthesizeBibleFromAnalysis(opts.analysis);

  const promptParts = [
    formatStoryContext(opts.analysis, opts.bibleState),
    `Current story already has ${scenes.length} scene(s) (~${currentDurationSec}s of speech).`,
    tailLines.length > 0 ? "Last lines of the story (continue directly from here, do not repeat them):\n" + formatLines(tailLines, opts.analysis) : "",
    `Write ${addScenes} new continuation scene(s) (~${pacing.targetWords} words, ${pacing.minLines}–${pacing.maxLines} lines).`,
    opts.instruction?.trim() ? `User direction: ${opts.instruction.trim()}` : "Continue the story arc naturally.",
  ].filter(Boolean);

  const response = await callJson(
    {
      transport: opts.transport,
      model,
      system: systemRewritePrompt(opts.analysis.language, includeNarrator),
      prompt: promptParts.join("\n\n"),
      schema: REWRITE_BATCH_SCHEMA as unknown as Record<string, unknown>,
      signal: opts.signal,
    },
    validateBatch,
  );

  // Append strictly to the end; existing lines and their IDs remain completely untouched.
  const builder = createBuilderFromAnalysis(opts.analysis, effectiveBible);
  const appended = appendGeneratedLines(builder, response.lines, {
    bible: effectiveBible,
    fallbackLocationName: lastLoc,
  });

  const nextAnalysis: Analysis = {
    ...opts.analysis,
    characters: builder.characters,
    locations: builder.locations,
    lines: builder.lines,
  };

  return finalizeResult({
    nextAnalysis,
    prevBibleState: opts.bibleState,
    model,
    newAiLines: appended,
    removedLineIds: new Set(),
    stateUpdate: response.stateUpdate,
    now,
    changed: appended.length > 0,
  });
}

export async function rewriteEnding(opts: {
  analysis: Analysis;
  fromSceneIndex: number;
  instruction?: string;
  bibleState?: StoryBibleState | null;
  confirmMode?: RewriteConflictMode;
  transport: GeminiTransport;
  model?: string;
  signal?: AbortSignal;
  now?: () => string;
}): Promise<RewriteResult> {
  const { affectedScenes } = inspectEndingForEdits(opts.analysis, opts.fromSceneIndex, opts.bibleState);
  const targetLineIds = new Set(affectedScenes.flatMap((s) => s.lineIds));
  const firstScene = affectedScenes[0]!;
  const locName = opts.analysis.locations.find((l) => l.id === firstScene.locationId)?.name ?? "";
  const sceneNumbers = affectedScenes.map((s) => s.index + 1).join(", ");

  return rewriteLineRange({
    analysis: opts.analysis,
    targetLineIds,
    fallbackLocationName: locName,
    taskDescription: `Rewrite the ending starting from Scene ${firstScene.index + 1} (replacing scene(s): ${sceneNumbers}) so it resolves the whole story cleanly.`,
    instruction: opts.instruction,
    bibleState: opts.bibleState,
    confirmMode: opts.confirmMode,
    transport: opts.transport,
    model: opts.model,
    signal: opts.signal,
    now: opts.now,
  });
}
