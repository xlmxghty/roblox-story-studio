import type { Lang } from "../types";
import { AnalysisBuilder, flagRareNames, matchImages } from "./builder";
import { looseKey, nameKey, paragraphs } from "./text";
import { EMOTIONS, type Analysis, type Emotion, type Transition } from "./types";

/** Newest Flash model on Google's structured-output list when this was written. Editable in Settings: model names change. */
export const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
export const CHUNK_CHARS = 4500;
export const LOW_CONFIDENCE = 0.7;
const MAX_ATTEMPTS = 3;

export type GeminiErrorCode = "no_key" | "network" | "auth" | "quota" | "bad_request" | "blocked" | "server" | "empty" | "unknown";

export class GeminiError extends Error {
  constructor(
    public code: GeminiErrorCode,
    message: string,
    public status?: number,
  ) {
    super(message);
    this.name = "GeminiError";
  }
}

export class AnalysisCancelled extends Error {
  constructor() {
    super("cancelled");
    this.name = "AnalysisCancelled";
  }
}

export class InvalidAiResponse extends Error {
  constructor(public problems: string[]) {
    super(`The model returned invalid data: ${problems.slice(0, 3).join("; ")}`);
    this.name = "InvalidAiResponse";
  }
}

export interface GeminiRequest {
  model: string;
  system: string;
  prompt: string;
  schema: Record<string, unknown>;
  /** Optional sampling temperature. Defaults to 0.2 on the Rust side when omitted. */
  temperature?: number;
}

/** The real implementation lives in Rust (the API key never reaches the web view). */
export interface GeminiTransport {
  provider?: "chatgpt" | "gemini";
  generate(req: GeminiRequest): Promise<string>;
}

export const RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    characters: {
      type: "array",
      items: {
        type: "object",
        properties: { name: { type: "string" }, aliases: { type: "array", items: { type: "string" } } },
        required: ["name", "aliases"],
      },
    },
    locations: {
      type: "array",
      items: {
        type: "object",
        properties: { name: { type: "string" }, description: { type: "string" } },
        required: ["name", "description"],
      },
    },
    lines: {
      type: "array",
      items: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["dialogue", "narration"] },
          speaker: { type: ["string", "null"] },
          text: { type: "string" },
          emotion: { type: "string", enum: [...EMOTIONS] },
          intonation: { type: "string" },
          action: { type: "string" },
          location: { type: "string" },
          transition: { type: "string", enum: ["cut", "fade"] },
          confidence: { type: "number" },
        },
        required: ["kind", "speaker", "text", "emotion", "intonation", "action", "location", "transition", "confidence"],
      },
    },
  },
  required: ["characters", "locations", "lines"],
} as const;

export function buildSystemPrompt(lang: Lang): string {
  const langName = lang === "ru" ? "Russian" : "English";
  return [
    `You convert a story written in ${langName} into a structured script for a Roblox-style video.`,
    "Rules:",
    "1. Copy every spoken line EXACTLY as written in the story (same words, no quotation marks, no speaker label, no dash). Never invent, translate, rewrite or add lines.",
    "2. kind = dialogue for direct speech, narration for everything else (short narration is fine, keep the original wording).",
    "3. speaker = the character's name exactly as used in the story, or null when you cannot tell who speaks. Do not guess. Use a low confidence (below 0.7) when unsure.",
    "4. confidence is a number from 0 to 1 for the speaker assignment.",
    "5. Use ONE consistent spelling per character and put other spellings/nicknames into aliases.",
    "6. location = the place where the line happens. Reuse exactly the same location name when the story returns to a place. Merge lines of one place into one location; do not create a new location per line.",
    "7. For each location give a short visual description of the background in English (bright, colourful, Roblox-inspired, no people).",
    "8. emotion must be one of the allowed values. intonation is a short free-text hint (can be empty). action is a short phrase of what the character does (can be empty).",
    "9. transition is fade only when the story clearly jumps in time or place; otherwise cut.",
    "Return only JSON that matches the schema.",
  ].join("\n");
}

interface ChunkContext {
  characters: string[];
  locations: string[];
  lastLocation: string | null;
  hintNames: string[];
}

export function buildPrompt(chunk: string, ctx: ChunkContext, index: number, total: number): string {
  const parts = [`Story part ${index + 1} of ${total}:`, '"""', chunk, '"""'];
  if (ctx.hintNames.length) parts.push(`Character names chosen by the user (use exactly these spellings when they match): ${ctx.hintNames.join(", ")}.`);
  if (ctx.characters.length) parts.push(`Characters found in earlier parts: ${ctx.characters.join(", ")}.`);
  if (ctx.locations.length) parts.push(`Locations found in earlier parts (reuse names): ${ctx.locations.join(", ")}.`);
  if (ctx.lastLocation) parts.push(`This part starts in: ${ctx.lastLocation} (unless the text says otherwise).`);
  return parts.join("\n");
}

/** Splits at paragraph borders so no line is cut in half. */
export function chunkText(text: string, maxChars = CHUNK_CHARS): string[] {
  const out: string[] = [];
  let cur = "";
  for (const p of paragraphs(text)) {
    if (cur && cur.length + p.length + 1 > maxChars) {
      out.push(cur);
      cur = "";
    }
    if (p.length > maxChars) {
      // one huge paragraph: cut at sentence ends
      const sentences = p.match(/[^.!?…]+[.!?…]*\s*/gu) ?? [p];
      for (const s of sentences) {
        if (cur && cur.length + s.length > maxChars) {
          out.push(cur.trim());
          cur = "";
        }
        cur += s;
      }
      cur += "\n";
      continue;
    }
    cur += (cur ? "\n" : "") + p;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

// ---------- parsing and validation ----------

export interface AiLine {
  kind: "dialogue" | "narration";
  speaker: string | null;
  text: string;
  emotion: string;
  intonation: string;
  action: string;
  location: string;
  transition: string;
  confidence: number;
}
export interface AiResult {
  characters: { name: string; aliases: string[] }[];
  locations: { name: string; description: string }[];
  lines: AiLine[];
}

/** Accepts plain JSON, JSON in ```fences```, or JSON surrounded by chatter. */
export function extractJson(raw: string): unknown {
  let s = raw.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
  if (fence) s = fence[1]!.trim();
  try {
    return JSON.parse(s);
  } catch {
    const a = s.indexOf("{");
    const b = s.lastIndexOf("}");
    if (a >= 0 && b > a) return JSON.parse(s.slice(a, b + 1));
    throw new SyntaxError("no JSON object found");
  }
}

const isStr = (x: unknown): x is string => typeof x === "string";

export function validateAiResult(x: unknown): { ok: true; value: AiResult } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  if (typeof x !== "object" || x === null) return { ok: false, problems: ["root is not an object"] };
  const o = x as Record<string, unknown>;
  if (!Array.isArray(o.lines)) problems.push("lines is not an array");
  const chars = Array.isArray(o.characters) ? o.characters : [];
  const locs = Array.isArray(o.locations) ? o.locations : [];
  const lines: AiLine[] = [];
  (Array.isArray(o.lines) ? o.lines : []).forEach((l, i) => {
    if (typeof l !== "object" || l === null) return void problems.push(`lines[${i}] is not an object`);
    const r = l as Record<string, unknown>;
    if (!isStr(r.text) || r.text.trim() === "") return void problems.push(`lines[${i}].text is missing`);
    const kind = r.kind === "narration" ? "narration" : r.kind === "dialogue" ? "dialogue" : null;
    if (!kind) return void problems.push(`lines[${i}].kind must be dialogue or narration`);
    lines.push({
      kind,
      speaker: isStr(r.speaker) && r.speaker.trim() !== "" ? r.speaker.trim() : null,
      text: r.text.trim(),
      emotion: isStr(r.emotion) ? r.emotion : "neutral",
      intonation: isStr(r.intonation) ? r.intonation : "",
      action: isStr(r.action) ? r.action : "",
      location: isStr(r.location) ? r.location : "",
      transition: isStr(r.transition) ? r.transition : "cut",
      confidence: typeof r.confidence === "number" && Number.isFinite(r.confidence) ? Math.min(1, Math.max(0, r.confidence)) : 0,
    });
  });
  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    value: {
      characters: chars.flatMap((c) => (typeof c === "object" && c && isStr((c as Record<string, unknown>).name) ? [{ name: (c as { name: string }).name, aliases: Array.isArray((c as { aliases?: unknown }).aliases) ? ((c as { aliases: unknown[] }).aliases.filter(isStr)) : [] }] : [])),
      locations: locs.flatMap((l) => (typeof l === "object" && l && isStr((l as Record<string, unknown>).name) ? [{ name: (l as { name: string }).name, description: isStr((l as { description?: unknown }).description) ? (l as { description: string }).description : "" }] : [])),
      lines,
    },
  };
}

function asEmotion(s: string): Emotion {
  return (EMOTIONS as readonly string[]).includes(s) ? (s as Emotion) : "neutral";
}

/** Merges validated model output into the builder. Anything the model could not support gets flagged, not trusted. */
export function applyAiResult(b: AnalysisBuilder, r: AiResult, sourceKey: string): void {
  for (const c of r.characters) {
    const ch = b.character(c.name);
    for (const a of c.aliases) if (nameKey(a) !== nameKey(ch.name) && !ch.aliases.some((x) => nameKey(x) === nameKey(a))) ch.aliases.push(a.trim());
  }
  for (const l of r.locations) b.location(l.name, l.description);
  for (const l of r.lines) {
    if (l.location.trim()) b.setLocation(l.location);
    const dialogue = l.kind === "dialogue";
    const known = l.speaker ? b.characters.some((c) => c.kind === "character" && (nameKey(c.name) === nameKey(l.speaker!) || c.aliases.some((a) => nameKey(a) === nameKey(l.speaker!)))) : false;
    let reason: "unknown_speaker" | "low_confidence" | "not_in_source" | null = null;
    if (dialogue) {
      if (!sourceKey.includes(looseKey(l.text))) reason = "not_in_source";
      else if (!l.speaker || !known) reason = "unknown_speaker";
      else if (l.confidence < LOW_CONFIDENCE) reason = "low_confidence";
    }
    const speaker = dialogue ? (l.speaker ? b.character(l.speaker) : null) : b.narrator();
    b.line({
      kind: l.kind,
      speakerId: speaker?.id ?? null,
      text: l.text,
      emotion: asEmotion(l.emotion),
      intonation: l.intonation.trim(),
      action: l.action.trim(),
      transition: (l.transition === "fade" ? "fade" : "cut") as Transition,
      included: dialogue,
      needsReview: reason !== null,
      reviewReason: reason,
      origin: "ai",
    });
  }
}

export interface GeminiOptions {
  text: string;
  language: Lang;
  model: string;
  scriptSha256: string;
  projectCharacters: { id: string; name: string }[];
  transport: GeminiTransport;
  onProgress?: (done: number, total: number) => void;
  /** Checked between parts; the request already in flight is allowed to finish. */
  isCancelled?: () => boolean;
  now?: Date;
}

async function requestChunk(o: GeminiOptions, chunk: string, ctx: ChunkContext, i: number, total: number): Promise<AiResult> {
  const system = buildSystemPrompt(o.language);
  let prompt = buildPrompt(chunk, ctx, i, total);
  let lastProblems: string[] = [];
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const raw = await o.transport.generate({ model: o.model, system, prompt, schema: RESPONSE_SCHEMA as unknown as Record<string, unknown> });
    try {
      const v = validateAiResult(extractJson(raw));
      if (v.ok) return v.value;
      lastProblems = v.problems;
    } catch (e) {
      lastProblems = [`not valid JSON (${e instanceof Error ? e.message : "parse error"})`];
    }
    prompt = `${buildPrompt(chunk, ctx, i, total)}\n\nYour previous answer was rejected: ${lastProblems.slice(0, 5).join("; ")}. Return ONLY valid JSON that matches the schema.`;
  }
  throw new InvalidAiResponse(lastProblems);
}

/** Literary text (or any text) → structured script via Gemini. Throws without touching existing data on failure. */
export async function analyzeWithGemini(o: GeminiOptions): Promise<Analysis> {
  const chunks = chunkText(o.text);
  if (chunks.length === 0) throw new InvalidAiResponse(["story is empty"]);
  const b = new AnalysisBuilder(o.language);
  const hintNames = o.projectCharacters.map((c) => c.name);
  const sourceKey = looseKey(o.text);
  let lastLocation: string | null = null;
  for (let i = 0; i < chunks.length; i++) {
    if (o.isCancelled?.()) throw new AnalysisCancelled();
    o.onProgress?.(i, chunks.length);
    const ctx: ChunkContext = {
      characters: b.characters.filter((c) => c.kind === "character").map((c) => c.name),
      locations: b.locations.map((l) => l.name),
      lastLocation,
      hintNames,
    };
    const result = await requestChunk(o, chunks[i]!, ctx, i, chunks.length);
    applyAiResult(b, result, sourceKey);
    lastLocation = b.activeLocation().name;
  }
  o.onProgress?.(chunks.length, chunks.length);
  const analysis = b.build({ method: "gemini", model: o.model, scriptSha256: o.scriptSha256, now: (o.now ?? new Date()).toISOString() });
  flagRareNames(analysis, hintNames);
  matchImages(analysis, o.projectCharacters);
  return analysis;
}

/** Cheap check used by Settings → "Test connection". */
export async function testGemini(transport: GeminiTransport, model: string): Promise<void> {
  const raw = await transport.generate({
    model,
    system: "Reply with JSON only.",
    prompt: 'Return {"ok": true}.',
    schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
  });
  const j = extractJson(raw) as { ok?: unknown };
  if (j.ok !== true) throw new GeminiError("unknown", "Unexpected answer from the model");
}
