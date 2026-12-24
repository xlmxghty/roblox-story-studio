import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AnalysisCancelled, GeminiError, type GeminiRequest, type GeminiTransport } from "../src/core/analysis/gemini";
import { analyzeLocal } from "../src/core/analysis/local";
import { buildScenes } from "../src/core/analysis/scenes";
import { generateStoryPlan, generateStoryScript } from "../src/core/generator/engine";
import { detectManualEdits, renderScriptFromAnalysis } from "../src/core/generator/serialize";
import type { StoryBible, StoryGenerationParams } from "../src/core/generator/types";
import { ProjectRepository } from "../src/core/repository";
import { nodeFs } from "./helpers/nodeFs";

const tempDirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "rss-gen-"));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const SAMPLE_PARAMS_RU: StoryGenerationParams = {
  idea: "После школы две подруги находят тайный портал в библиотеке.",
  genre: "fantasy",
  language: "ru",
  format: "16:9",
  targetDurationSec: 180,
  characterCount: 3,
  includeNarrator: false,
};

function samplePlanJson() {
  return JSON.stringify({
    title: "Тайный портал",
    synopsis: "Аня и Лена открывают портал в старой библиотеке и встречают хранителя.",
    characters: [
      { name: "Аня", aliases: ["Анечка"], role: "героиня", traits: "смелая", relationships: "подруга Лены", speechStyle: "живая" },
      { name: "Лена", aliases: [], role: "подруга", traits: "осторожная", relationships: "подруга Ани", speechStyle: "спокойная" },
      { name: "Хранитель", aliases: [], role: "страж", traits: "загадочный", relationships: "охраняет портал", speechStyle: "сдержанная" },
      // Accidental Narrator must be stripped when includeNarrator is false.
      { name: "Рассказчик", aliases: [], role: "голос", traits: "нейтральный", relationships: "", speechStyle: "" },
    ],
    locations: [
      { name: "Библиотека", description: "старые шкафы и мягкий свет" },
      { name: "Зал портала", description: "каменный зал с синим свечением" },
    ],
    scenes: [
      { index: 1, title: "Находка", location: "Библиотека", participants: ["Аня", "Лена"], summary: "Находят книгу", transition: "cut", targetDurationSec: 40 },
      { index: 2, title: "Открытие", location: "Библиотека", participants: ["Аня", "Лена"], summary: "Открывают проход", transition: "fade", targetDurationSec: 40 },
      { index: 3, title: "Встреча", location: "Зал портала", participants: ["Аня", "Лена", "Хранитель"], summary: "Говорят со стражем", transition: "cut", targetDurationSec: 50 },
      { index: 4, title: "Возвращение", location: "Библиотека", participants: ["Аня", "Лена"], summary: "Возвращаются назад", transition: "fade", targetDurationSec: 45 },
    ],
  });
}

function makeBatch1Json() {
  return JSON.stringify({
    lines: [
      { kind: "dialogue", speaker: "Аня", text: "Смотри, эта книга светится!", emotion: "surprised", intonation: "шёпотом", action: "поднимает книгу", location: "Библиотека", transition: "cut" },
      { kind: "dialogue", speaker: "Лена", text: "Не трогай её, это опасно.", emotion: "scared", intonation: "тревожно", action: "отступает", location: "Библиотека", transition: "cut" },
      // Unknown speaker must NOT invent a new character; must be flagged for review.
      { kind: "dialogue", speaker: "Незнакомый голос", text: "Кто посмел открыть том?", emotion: "angry", intonation: "гулко", action: "", location: "Библиотека", transition: "cut" },
      // Accidental narration when includeNarrator === false must not create Narrator.
      { kind: "narration", speaker: null, text: "Дверь за шкафом медленно открылась.", emotion: "neutral", intonation: "", action: "", location: "Библиотека", transition: "fade" },
    ],
    stateUpdate: ["Аня и Лена нашли светящуюся книгу.", "За шкафом открылся скрытый проход."],
  });
}

function makeBatch2Json() {
  return JSON.stringify({
    lines: [
      { kind: "dialogue", speaker: "Хранитель", text: "Добро пожаловать в Зал портала.", emotion: "thoughtful", intonation: "торжественно", action: "поднимает посох", location: "Зал портала", transition: "cut" },
      // Alias match ("Анечка" -> "Аня") and unknown location fallback (must not create duplicate location).
      { kind: "dialogue", speaker: "Анечка", text: "Мы хотим вернуться обратно!", emotion: "excited", intonation: "громко", action: "шагает вперёд", location: "Библиотека", transition: "fade" },
    ],
    stateUpdate: ["Хранитель пропустил подруг обратно в библиотеку."],
  });
}

describe("generator engine", () => {
  it("generates Story Bible (Phase 1) and strips unrequested Narrator", async () => {
    const requests: GeminiRequest[] = [];
    const transport: GeminiTransport = {
      async generate(req) {
        requests.push(req);
        return samplePlanJson();
      },
    };

    const bible = await generateStoryPlan({ params: SAMPLE_PARAMS_RU, transport, model: "gemini-3.8-flash" });
    expect(bible.title).toBe("Тайный портал");
    expect(bible.characters.map((c) => c.name)).toEqual(["Аня", "Лена", "Хранитель"]);
    expect(bible.locations.map((l) => l.name)).toEqual(["Библиотека", "Зал портала"]);
    expect(bible.scenes).toHaveLength(4);
    expect(requests[0]?.temperature).toBeGreaterThan(0.2);
  });

  it("generates multi-batch script with rolling summary, tail lines, no duplicate characters/locations, and strict schema fields", async () => {
    const planTransport: GeminiTransport = { async generate() { return samplePlanJson(); } };
    const bible: StoryBible = await generateStoryPlan({ params: SAMPLE_PARAMS_RU, transport: planTransport });

    const prompts: string[] = [];
    let call = 0;
    const scriptTransport: GeminiTransport = {
      async generate(req) {
        prompts.push(req.prompt);
        call++;
        return call === 1 ? makeBatch1Json() : makeBatch2Json();
      },
    };

    const checkpoints: number[] = [];
    const result = await generateStoryScript({
      bible,
      transport: scriptTransport,
      scenesPerBatch: 2,
      now: () => "2026-12-10T10:00:00.000Z",
      onBatchComplete: (snap) => {
        checkpoints.push(snap.state.completedScenes.length);
      },
    });

    expect(call).toBe(2);
    expect(checkpoints).toEqual([2, 4]);
    expect(result.state.status).toBe("completed");
    expect(result.state.completedScenes).toEqual([1, 2, 3, 4]);

    // Second batch prompt must receive rolling summary and tail lines from batch 1.
    expect(prompts[1]).toContain("Аня и Лена нашли светящуюся книгу.");
    expect(prompts[1]).toContain("Не трогай её, это опасно.");

    // Consistency: no duplicate characters, no Narrator, no duplicate locations.
    expect(result.analysis.characters.map((c) => c.name)).toEqual(["Аня", "Лена", "Хранитель"]);
    expect(result.analysis.characters.some((c) => c.kind === "narrator")).toBe(false);
    expect(result.analysis.locations.map((l) => l.name)).toEqual(["Библиотека", "Зал портала"]);
    expect(result.analysis.lines.every((l) => l.kind === "dialogue")).toBe(true);

    // Unknown speaker flagged without guessing.
    const unknownLine = result.analysis.lines.find((l) => l.text.includes("Кто посмел"));
    expect(unknownLine?.speakerId).toBeNull();
    expect(unknownLine?.needsReview).toBe(true);
    expect(unknownLine?.reviewReason).toBe("unknown_speaker");

    // Alias "Анечка" resolved to "Аня".
    const anya = result.analysis.characters.find((c) => c.name === "Аня")!;
    const aliasLine = result.analysis.lines.find((l) => l.text.includes("вернуться обратно"));
    expect(aliasLine?.speakerId).toBe(anya.id);
    expect(aliasLine?.needsReview).toBe(false);

    // Strict AnalysisLine keys check: no arbitrary undocumented fields.
    const allowedKeys = new Set([
      "id", "kind", "speakerId", "text", "emotion", "intonation", "action",
      "locationId", "transition", "sceneBreak", "included", "needsReview", "reviewReason", "origin",
    ]);
    for (const line of result.analysis.lines) {
      for (const k of Object.keys(line)) {
        expect(allowedKeys.has(k)).toBe(true);
      }
    }
  });

  it("saves progress after batch 1, handles API quota error on batch 2, and resumes cleanly from disk", async () => {
    const repo = new ProjectRepository(nodeFs, tempDir());
    const bible = await generateStoryPlan({
      params: SAMPLE_PARAMS_RU,
      transport: { async generate() { return samplePlanJson(); } },
    });

    const project = await repo.create({
      name: bible.title,
      language: bible.params.language,
      format: bible.params.format,
      scriptText: "",
      scriptSource: "generated",
      characters: [],
    });

    let call = 0;
    const failingTransport: GeminiTransport = {
      async generate() {
        call++;
        if (call === 1) return makeBatch1Json();
        throw new GeminiError("quota", "Quota exceeded", 429);
      },
    };

    await expect(
      generateStoryScript({
        bible,
        transport: failingTransport,
        scenesPerBatch: 2,
        onBatchComplete: async (snap) => {
          await repo.saveGeneratedSnapshot(project.dir, snap.scriptText, snap.analysis, snap.state);
        },
        onInterrupted: async (snap) => {
          await repo.saveGeneratedSnapshot(project.dir, snap.scriptText, snap.analysis, snap.state);
        },
      }),
    ).rejects.toThrow(/Quota exceeded/);

    // Verify partial progress persisted to disk and script.txt/analysis.json are in sync.
    const loadedPartial = await repo.load(project.dir);
    const partialAnalysis = await repo.loadAnalysis(project.dir);
    const partialBible = await repo.loadStoryBible(project.dir);

    expect(partialAnalysis).not.toBeNull();
    expect(partialBible?.status).toBe("failed");
    expect(partialBible?.completedScenes).toEqual([1, 2]);
    expect(partialAnalysis!.lines).toHaveLength(4);
    expect(loadedPartial.data.script.textSha256).toBe(partialAnalysis!.basedOnScriptSha256);
    expect(loadedPartial.data.analysis?.basedOnScriptSha256).toBe(loadedPartial.data.script.textSha256);

    // Resume from saved checkpoint: only batch 2 should be requested.
    let resumeCalls = 0;
    const resumeTransport: GeminiTransport = {
      async generate() {
        resumeCalls++;
        return makeBatch2Json();
      },
    };

    const finalResult = await generateStoryScript({
      bible: partialBible!.bible,
      transport: resumeTransport,
      scenesPerBatch: 2,
      resumeFrom: { analysis: partialAnalysis!, state: partialBible! },
      onBatchComplete: async (snap) => {
        await repo.saveGeneratedSnapshot(project.dir, snap.scriptText, snap.analysis, snap.state);
      },
    });

    expect(resumeCalls).toBe(1);
    expect(finalResult.state.status).toBe("completed");
    expect(finalResult.state.completedScenes).toEqual([1, 2, 3, 4]);
    expect(finalResult.analysis.lines).toHaveLength(6);

    const finalProject = await repo.load(project.dir);
    const finalAnalysis = await repo.loadAnalysis(project.dir);
    expect(finalProject.data.script.source).toBe("generated");
    expect(finalProject.data.script.textSha256).toBe(finalAnalysis!.basedOnScriptSha256);
    expect(finalProject.scriptText).toBe(renderScriptFromAnalysis(finalAnalysis!));
  });

  it("retries broken JSON and respects AbortSignal", async () => {
    const bible = await generateStoryPlan({
      params: SAMPLE_PARAMS_RU,
      transport: { async generate() { return samplePlanJson(); } },
    });

    let attempts = 0;
    const flakyTransport: GeminiTransport = {
      async generate() {
        attempts++;
        if (attempts === 1) return "{not-json";
        return makeBatch1Json();
      },
    };

    const res = await generateStoryScript({ bible, transport: flakyTransport, scenesPerBatch: 4 });
    expect(attempts).toBe(2);
    expect(res.analysis.lines.length).toBeGreaterThan(0);

    const controller = new AbortController();
    controller.abort();
    await expect(
      generateStoryScript({ bible, transport: flakyTransport, signal: controller.signal }),
    ).rejects.toBeInstanceOf(AnalysisCancelled);
  });

  it("supports includeNarrator=true when explicitly requested and detects manual edits for safe rewrites", async () => {
    const paramsWithNarrator: StoryGenerationParams = { ...SAMPLE_PARAMS_RU, includeNarrator: true };
    const bible = await generateStoryPlan({
      params: paramsWithNarrator,
      transport: { async generate() { return samplePlanJson(); } },
    });

    const res = await generateStoryScript({
      bible,
      transport: { async generate() { return makeBatch1Json(); } },
      scenesPerBatch: 4,
    });

    expect(res.analysis.characters.some((c) => c.kind === "narrator")).toBe(true);
    const narrationLine = res.analysis.lines.find((l) => l.kind === "narration");
    expect(narrationLine).toBeDefined();
    expect(narrationLine?.included).toBe(false);

    // Mark one line as manually edited and verify detectManualEdits catches it.
    const second = res.analysis.lines[1]!;
    second.origin = "manual";
    const check = detectManualEdits(res.analysis.lines, 0, 2);
    expect(check.hasManualEdits).toBe(true);
    expect(check.manualIndices).toEqual([1]);
    expect(check.manualLineIds).toEqual([second.id]);
  });

  it("handles two planned scenes across locations, unknown-location fallback, and round-trips explicit same-location sceneBreak", async () => {
    const planJson = JSON.stringify({
      title: "Room 404",
      synopsis: "Two friends escape a locked room.",
      characters: [
        { name: "Alex", aliases: [], role: "lead", voiceNote: "" },
        { name: "Mia", aliases: [], role: "co-lead", voiceNote: "" },
      ],
      locations: [
        { name: "Room 404", description: "Dim locked room" },
        { name: "Hallway", description: "Long empty corridor" },
      ],
      scenes: [
        { index: 1, title: "Locked In", location: "Room 404", participants: ["Alex", "Mia"], summary: "Discover lock", transition: "cut" },
        { index: 2, title: "Escape", location: "Hallway", participants: ["Alex", "Mia"], summary: "Step outside", transition: "fade" },
      ],
    });

    const batchJson = JSON.stringify({
      lines: [
        { kind: "dialogue", speaker: "Alex", text: "The door is locked.", emotion: "scared", intonation: "", action: "", location: "Room 404", transition: "cut" },
        { kind: "dialogue", speaker: "Mia", text: "Check the vent.", emotion: "thoughtful", intonation: "", action: "", location: "UnknownPlace", transition: "cut" },
        { kind: "dialogue", speaker: "Alex", text: "We made it out!", emotion: "excited", intonation: "", action: "", location: "Hallway", transition: "fade" },
      ],
      stateUpdate: ["Escaped Room 404."],
    });

    const bible = await generateStoryPlan({
      params: { ...SAMPLE_PARAMS_RU, language: "en", characterCount: 2 },
      transport: { async generate() { return planJson; } },
    });

    const res = await generateStoryScript({
      bible,
      transport: { async generate() { return batchJson; } },
      scenesPerBatch: 2,
    });

    // Direct analysis: unknown location falls back to firstScene.location ("Room 404"), while "Hallway" starts scene 2
    const directScenes = buildScenes(res.analysis);
    expect(directScenes).toHaveLength(2);
    expect(directScenes.map((s) => s.lineIds.length)).toEqual([2, 1]);
    expect(directScenes[1]!.transition).toBe("fade");

    // Re-parsing rendered script preserves the 2 scenes
    const reparsed = analyzeLocal({ text: res.scriptText, language: "en", scriptSha256: "x", projectCharacters: [] });
    expect(buildScenes(reparsed).map((s) => s.lineIds.length)).toEqual([2, 1]);

    // Explicit same-location sceneBreak is rendered with a [Location: ...] header and round-trips through analyzeLocal
    res.analysis.lines[1]!.sceneBreak = true;
    const withBreakText = renderScriptFromAnalysis(res.analysis);
    expect(withBreakText.match(/\[Location: Room 404/g)).toHaveLength(2);
    const reparsedBreak = analyzeLocal({ text: withBreakText, language: "en", scriptSha256: "x", projectCharacters: [] });
    expect(buildScenes(reparsedBreak).map((s) => s.lineIds.length)).toEqual([1, 1, 1]);
  });

  it("preserves explicit scene boundary between separate planned-scene batches in the same location (scenesPerBatch=1) without manual sceneBreak", async () => {
    const planJson = JSON.stringify({
      title: "Room 404",
      synopsis: "Two scenes in the same locked room.",
      characters: [
        { name: "Alex", aliases: [], role: "lead", voiceNote: "" },
        { name: "Mia", aliases: [], role: "co-lead", voiceNote: "" },
      ],
      locations: [{ name: "Room 404", description: "Dim locked room" }],
      scenes: [
        { index: 1, title: "Morning", location: "Room 404", participants: ["Alex", "Mia"], summary: "Discover lock", transition: "cut" },
        { index: 2, title: "Night", location: "Room 404", participants: ["Alex", "Mia"], summary: "Hear footsteps", transition: "fade" },
      ],
    });

    const batch1Json = JSON.stringify({
      lines: [
        { kind: "dialogue", speaker: "Alex", text: "The door won't open.", emotion: "scared", intonation: "", action: "", location: "Room 404", transition: "cut" },
        { kind: "dialogue", speaker: "Mia", text: "We need a key.", emotion: "thoughtful", intonation: "", action: "", location: "Room 404", transition: "cut" },
      ],
      stateUpdate: ["Trapped in Room 404."],
    });

    const batch2Json = JSON.stringify({
      lines: [
        { kind: "dialogue", speaker: "Mia", text: "Listen, footsteps outside!", emotion: "scared", intonation: "", action: "", location: "Room 404", transition: "fade" },
        { kind: "dialogue", speaker: "Alex", text: "Hide behind the desk!", emotion: "angry", intonation: "", action: "", location: "Room 404", transition: "fade" },
      ],
      stateUpdate: ["Footsteps approached."],
    });

    const bible = await generateStoryPlan({
      params: { ...SAMPLE_PARAMS_RU, language: "en", characterCount: 2 },
      transport: { async generate() { return planJson; } },
    });

    let call = 0;
    const res = await generateStoryScript({
      bible,
      scenesPerBatch: 1,
      transport: {
        async generate() {
          call++;
          return call === 1 ? batch1Json : batch2Json;
        },
      },
    });

    // Direct analysis: 2 scenes in the same location, scene 2 keeps fade transition and reuses background (firstUse=false)
    const directScenes = buildScenes(res.analysis);
    expect(directScenes).toHaveLength(2);
    expect(directScenes.map((s) => ({ len: s.lineIds.length, firstUse: s.firstUse, transition: s.transition }))).toEqual([
      { len: 2, firstUse: true, transition: "cut" },
      { len: 2, firstUse: false, transition: "fade" },
    ]);
    expect(directScenes[1]!.locationId).toBe(directScenes[0]!.locationId);

    // story.txt contains two [Location: Room 404...] headers and round-trips cleanly through analyzeLocal
    expect(res.scriptText.match(/\[Location: Room 404/g)).toHaveLength(2);
    const reparsed = analyzeLocal({ text: res.scriptText, language: "en", scriptSha256: "x", projectCharacters: [] });
    expect(buildScenes(reparsed).map((s) => s.lineIds.length)).toEqual([2, 2]);
  });

  it("splits same-location scenes inside a single multi-scene batch via validated sceneIndex and round-trips story.txt", async () => {
    const planJson = JSON.stringify({
      title: "Room 404",
      synopsis: "Two scenes in one batch sharing the same room.",
      characters: [
        { name: "Alex", aliases: [], role: "lead", voiceNote: "" },
        { name: "Mia", aliases: [], role: "co-lead", voiceNote: "" },
      ],
      locations: [{ name: "Room 404", description: "Dim locked room" }],
      scenes: [
        { index: 1, title: "Locked In", location: "Room 404", participants: ["Alex", "Mia"], summary: "Check door", transition: "cut" },
        { index: 2, title: "Hours Later", location: "Room 404", participants: ["Alex", "Mia"], summary: "Lights flicker", transition: "fade" },
      ],
    });

    const singleBatchJson = JSON.stringify({
      lines: [
        { sceneIndex: 1, kind: "dialogue", speaker: "Alex", text: "The handle will not turn.", emotion: "scared", intonation: "", action: "", location: "Room 404", transition: "cut" },
        { sceneIndex: 1, kind: "dialogue", speaker: "Mia", text: "Try the spare key.", emotion: "thoughtful", intonation: "", action: "", location: "Room 404", transition: "cut" },
        { sceneIndex: 2, kind: "dialogue", speaker: "Mia", text: "The lights just went out!", emotion: "surprised", intonation: "", action: "", location: "", transition: "fade" },
        { sceneIndex: 2, kind: "dialogue", speaker: "Alex", text: "Stay close to me.", emotion: "scared", intonation: "", action: "", location: "Room 404", transition: "cut" },
      ],
      stateUpdate: ["Lights went out in Room 404."],
    });

    const bible = await generateStoryPlan({
      params: { ...SAMPLE_PARAMS_RU, language: "en", characterCount: 2 },
      transport: { async generate() { return planJson; } },
    });

    const capturedSchemas: Record<string, unknown>[] = [];
    let calls = 0;
    const res = await generateStoryScript({
      bible,
      scenesPerBatch: 3, // both scenes in ONE batch
      transport: {
        async generate(req) {
          calls++;
          if (req.schema) capturedSchemas.push(req.schema);
          return singleBatchJson;
        },
      },
    });

    expect(calls).toBe(1);
    const lineItemSchema = ((capturedSchemas[0]?.properties as Record<string, unknown>)?.lines as Record<string, unknown>)
      ?.items as { required?: string[] };
    expect(lineItemSchema?.required).toContain("sceneIndex");

    const directScenes = buildScenes(res.analysis);
    expect(directScenes).toHaveLength(2);
    expect(directScenes.map((s) => ({ len: s.lineIds.length, firstUse: s.firstUse, transition: s.transition }))).toEqual([
      { len: 2, firstUse: true, transition: "cut" },
      { len: 2, firstUse: false, transition: "fade" },
    ]);

    expect(res.scriptText.match(/\[Location: Room 404/g)).toHaveLength(2);
    const reparsed = analyzeLocal({ text: res.scriptText, language: "en", scriptSha256: "x", projectCharacters: [] });
    expect(buildScenes(reparsed).map((s) => s.lineIds.length)).toEqual([2, 2]);
  });

  it("selects each planned scene's own fallback location in a multi-scene batch when line location is missing or unknown", async () => {
    const planJson = JSON.stringify({
      title: "Escape 404",
      synopsis: "Room -> Hallway -> Room in one batch.",
      characters: [
        { name: "Alex", aliases: [], role: "lead", voiceNote: "" },
        { name: "Mia", aliases: [], role: "co-lead", voiceNote: "" },
      ],
      locations: [
        { name: "Room 404", description: "Dim locked room" },
        { name: "Hallway", description: "Long dark corridor" },
      ],
      scenes: [
        { index: 1, title: "Start", location: "Room 404", participants: ["Alex", "Mia"], summary: "Open vent", transition: "cut" },
        { index: 2, title: "Corridor Run", location: "Hallway", participants: ["Alex", "Mia"], summary: "Run outside", transition: "fade" },
        { index: 3, title: "Return", location: "Room 404", participants: ["Alex", "Mia"], summary: "Grab map", transition: "cut" },
      ],
    });

    const batchJson = JSON.stringify({
      lines: [
        { sceneIndex: 1, kind: "dialogue", speaker: "Alex", text: "Climb through the vent.", emotion: "excited", intonation: "", action: "", location: "", transition: "cut" },
        // Missing & unknown locations on Scene 2 must fall back to Scene 2's planned "Hallway", NOT Scene 1's "Room 404"
        { sceneIndex: 2, kind: "dialogue", speaker: "Mia", text: "The corridor stretches forever.", emotion: "scared", intonation: "", action: "", location: "", transition: "fade" },
        { sceneIndex: 2, kind: "dialogue", speaker: "Alex", text: "Wait, I forgot the map!", emotion: "surprised", intonation: "", action: "", location: "UnlistedPlace", transition: "cut" },
        // Scene 3 returns to Room 404 even when location is empty
        { sceneIndex: 3, kind: "dialogue", speaker: "Mia", text: "Got it off the desk!", emotion: "happy", intonation: "", action: "", location: "", transition: "cut" },
      ],
      stateUpdate: ["Retrieved the map."],
    });

    const bible = await generateStoryPlan({
      params: { ...SAMPLE_PARAMS_RU, language: "en", characterCount: 2 },
      transport: { async generate() { return planJson; } },
    });

    const res = await generateStoryScript({
      bible,
      scenesPerBatch: 3,
      transport: { async generate() { return batchJson; } },
    });

    const locNameById = new Map(res.analysis.locations.map((l) => [l.id, l.name]));
    const directScenes = buildScenes(res.analysis);
    expect(
      directScenes.map((s) => ({
        loc: locNameById.get(s.locationId),
        len: s.lineIds.length,
        firstUse: s.firstUse,
        transition: s.transition,
      })),
    ).toEqual([
      { loc: "Room 404", len: 1, firstUse: true, transition: "cut" },
      { loc: "Hallway", len: 2, firstUse: true, transition: "fade" },
      { loc: "Room 404", len: 1, firstUse: false, transition: "cut" },
    ]);

    const reparsed = analyzeLocal({ text: res.scriptText, language: "en", scriptSha256: "x", projectCharacters: [] });
    expect(buildScenes(reparsed).map((s) => s.lineIds.length)).toEqual([1, 2, 1]);
  });

  it("retries on invalid or partially missing sceneIndex and recovers cleanly on retry without duplicate breaks", async () => {
    const planJson = JSON.stringify({
      title: "Room 404",
      synopsis: "Retry on malformed sceneIndex.",
      characters: [
        { name: "Alex", aliases: [], role: "lead", voiceNote: "" },
        { name: "Mia", aliases: [], role: "co-lead", voiceNote: "" },
      ],
      locations: [{ name: "Room 404", description: "Dim locked room" }],
      scenes: [
        { index: 1, title: "Part 1", location: "Room 404", participants: ["Alex", "Mia"], summary: "One", transition: "cut" },
        { index: 2, title: "Part 2", location: "Room 404", participants: ["Alex", "Mia"], summary: "Two", transition: "fade" },
      ],
    });

    const badAttemptJson = JSON.stringify({
      lines: [
        { sceneIndex: 1, kind: "dialogue", speaker: "Alex", text: "First try line 1.", emotion: "neutral", intonation: "", action: "", location: "Room 404", transition: "cut" },
        { kind: "dialogue", speaker: "Mia", text: "Missing sceneIndex here.", emotion: "neutral", intonation: "", action: "", location: "Room 404", transition: "cut" },
        { sceneIndex: 99, kind: "dialogue", speaker: "Alex", text: "Out-of-batch sceneIndex 99.", emotion: "scared", intonation: "", action: "", location: "Room 404", transition: "fade" },
      ],
      stateUpdate: ["Bad attempt."],
    });

    const goodAttemptJson = JSON.stringify({
      lines: [
        { sceneIndex: 1, kind: "dialogue", speaker: "Alex", text: "Clean scene 1.", emotion: "neutral", intonation: "", action: "", location: "Room 404", transition: "cut" },
        { sceneIndex: 2, kind: "dialogue", speaker: "Mia", text: "Clean scene 2.", emotion: "scared", intonation: "", action: "", location: "Room 404", transition: "fade" },
      ],
      stateUpdate: ["Clean retry."],
    });

    const bible = await generateStoryPlan({
      params: { ...SAMPLE_PARAMS_RU, language: "en", characterCount: 2 },
      transport: { async generate() { return planJson; } },
    });

    const prompts: string[] = [];
    let attempt = 0;
    const res = await generateStoryScript({
      bible,
      scenesPerBatch: 2,
      transport: {
        async generate(req) {
          attempt++;
          prompts.push(req.prompt);
          return attempt === 1 ? badAttemptJson : goodAttemptJson;
        },
      },
    });

    expect(attempt).toBe(2);
    expect(prompts[1]).toContain("sceneIndex");
    expect(res.analysis.lines).toHaveLength(2);
    const scenes = buildScenes(res.analysis);
    expect(scenes).toHaveLength(2);
    expect(scenes[1]!.transition).toBe("fade");
  });

  it("falls back compatibly on persistent invalid/missing sceneIndex and legacy responses without guessing boundaries by fade", async () => {
    const planJson = JSON.stringify({
      title: "Room 404",
      synopsis: "Fallback safety without fade guessing.",
      characters: [
        { name: "Alex", aliases: [], role: "lead", voiceNote: "" },
        { name: "Mia", aliases: [], role: "co-lead", voiceNote: "" },
      ],
      locations: [{ name: "Room 404", description: "Dim locked room" }],
      scenes: [
        { index: 1, title: "Part 1", location: "Room 404", participants: ["Alex", "Mia"], summary: "One", transition: "cut" },
        { index: 2, title: "Part 2", location: "Room 404", participants: ["Alex", "Mia"], summary: "Two", transition: "fade" },
      ],
    });

    const bible = await generateStoryPlan({
      params: { ...SAMPLE_PARAMS_RU, language: "en", characterCount: 2 },
      transport: { async generate() { return planJson; } },
    });

    // 1) Pure legacy response (no sceneIndex anywhere, even with transition="fade"): 1 call, 1 scene, never splits on fade
    let legacyCalls = 0;
    const legacyJson = JSON.stringify({
      lines: [
        { kind: "dialogue", speaker: "Alex", text: "Legacy line one.", emotion: "neutral", intonation: "", action: "", location: "Room 404", transition: "cut" },
        { kind: "dialogue", speaker: "Mia", text: "Legacy line two with fade.", emotion: "scared", intonation: "", action: "", location: "Room 404", transition: "fade" },
      ],
      stateUpdate: ["Legacy batch."],
    });
    const legacyRes = await generateStoryScript({
      bible,
      scenesPerBatch: 2,
      transport: {
        async generate() {
          legacyCalls++;
          return legacyJson;
        },
      },
    });
    expect(legacyCalls).toBe(1);
    expect(buildScenes(legacyRes.analysis)).toHaveLength(1);

    // 2) Persistent malformed/uncovered sceneIndex across all MAX_ATTEMPTS: does NOT lose dialogue or guess fade boundaries, and does NOT report completed
    let invalidCalls = 0;
    let interruptedSnap: { analysis: { lines: unknown[] }; state: { status: string; completedScenes: number[] } } | null = null;
    const persistentInvalidJson = JSON.stringify({
      lines: [
        { sceneIndex: "bad", kind: "dialogue", speaker: "Alex", text: "Bad string index.", emotion: "neutral", intonation: "", action: "", location: "", transition: "cut" },
        { sceneIndex: 999, kind: "dialogue", speaker: "Mia", text: "Unknown index with fade.", emotion: "scared", intonation: "", action: "", location: "", transition: "fade" },
        { kind: "dialogue", speaker: "Alex", text: "Omitted index with fade.", emotion: "scared", intonation: "", action: "", location: "", transition: "fade" },
      ],
      stateUpdate: ["Partial fallback."],
    });
    await expect(
      generateStoryScript({
        bible,
        scenesPerBatch: 2,
        onInterrupted: (snap) => {
          interruptedSnap = snap;
        },
        transport: {
          async generate() {
            invalidCalls++;
            return persistentInvalidJson;
          },
        },
      }),
    ).rejects.toThrow(/Incomplete planned scene coverage/);
    expect(invalidCalls).toBe(3); // strictly bounded by MAX_ATTEMPTS
    expect(interruptedSnap).not.toBeNull();
    expect(interruptedSnap!.state.status).toBe("failed");
    expect(interruptedSnap!.state.completedScenes).toEqual([]);
    expect(interruptedSnap!.analysis.lines).toHaveLength(3);
    expect(buildScenes(interruptedSnap!.analysis as Parameters<typeof buildScenes>[0])).toHaveLength(1);

    // 3) Regressive sceneIndex (1 -> 2 -> 1) where both planned scenes ARE covered: keeps valid 1 -> 2 split, ignores regressive trailing 1
    const regressiveJson = JSON.stringify({
      lines: [
        { sceneIndex: 1, kind: "dialogue", speaker: "Alex", text: "Scene 1 line.", emotion: "neutral", intonation: "", action: "", location: "Room 404", transition: "cut" },
        { sceneIndex: 2, kind: "dialogue", speaker: "Mia", text: "Scene 2 line.", emotion: "scared", intonation: "", action: "", location: "Room 404", transition: "fade" },
        { sceneIndex: 1, kind: "dialogue", speaker: "Alex", text: "Regressed index stays in scene 2.", emotion: "scared", intonation: "", action: "", location: "Room 404", transition: "fade" },
      ],
      stateUpdate: ["Regressive index handled."],
    });
    const regressiveRes = await generateStoryScript({
      bible,
      scenesPerBatch: 2,
      transport: { async generate() { return regressiveJson; } },
    });
    expect(buildScenes(regressiveRes.analysis).map((s) => s.lineIds.length)).toEqual([1, 2]);
  });

  it("enforces planned scene coverage on partial indexed batches ([1,1] or [2,2] for [1,2]) without losing dialogue, and prioritizes valid sceneIndex over conflicting location", async () => {
    const planJson = JSON.stringify({
      title: "Room 404",
      synopsis: "Two planned scenes in different locations.",
      characters: [
        { name: "Alex", aliases: [], role: "lead", voiceNote: "" },
        { name: "Mia", aliases: [], role: "co-lead", voiceNote: "" },
      ],
      locations: [
        { name: "Room 404", description: "Dim locked room" },
        { name: "Hallway", description: "Long dark corridor" },
      ],
      scenes: [
        { index: 1, title: "Part 1", location: "Room 404", participants: ["Alex", "Mia"], summary: "In room", transition: "cut" },
        { index: 2, title: "Part 2", location: "Hallway", participants: ["Alex", "Mia"], summary: "In hallway", transition: "fade" },
      ],
    });

    const bible = await generateStoryPlan({
      params: { ...SAMPLE_PARAMS_RU, language: "en", characterCount: 2 },
      transport: { async generate() { return planJson; } },
    });

    // A) All lines tagged sceneIndex=1 when [1,2] expected: retries MAX_ATTEMPTS (3), preserves Scene 1 dialogue, marks ONLY [1] completed, rejects
    const onlyScene1Json = JSON.stringify({
      lines: [
        { sceneIndex: 1, kind: "dialogue", speaker: "Alex", text: "Still in scene 1.", emotion: "neutral", intonation: "", action: "", location: "Room 404", transition: "cut" },
        { sceneIndex: 1, kind: "dialogue", speaker: "Mia", text: "Second line of scene 1 with fade.", emotion: "scared", intonation: "", action: "", location: "Room 404", transition: "fade" },
      ],
      stateUpdate: ["Only scene 1 written."],
    });
    let calls1 = 0;
    let snap1: Awaited<ReturnType<typeof generateStoryScript>> | null = null;
    await expect(
      generateStoryScript({
        bible,
        scenesPerBatch: 2,
        onInterrupted: (s) => {
          snap1 = { analysis: s.analysis, scriptText: s.scriptText, state: s.state };
        },
        transport: {
          async generate() {
            calls1++;
            return onlyScene1Json;
          },
        },
      }),
    ).rejects.toThrow(/missing sceneIndex \[2\]/);
    expect(calls1).toBe(3);
    expect(snap1!.state.status).toBe("failed");
    expect(snap1!.state.completedScenes).toEqual([1]); // NOT [1, 2]!
    expect(snap1!.analysis.lines).toHaveLength(2);
    expect(buildScenes(snap1!.analysis)).toHaveLength(1); // no boundary guessed from fade

    // Resuming from snap1 requests ONLY remaining Scene 2, and prioritizes sceneIndex=2 ("Hallway") over conflicting known location "Room 404"!
    const scene2WithConflictingLocJson = JSON.stringify({
      lines: [
        { sceneIndex: 2, kind: "dialogue", speaker: "Alex", text: "We reached the hallway!", emotion: "excited", intonation: "", action: "", location: "Room 404", transition: "fade" },
      ],
      stateUpdate: ["Entered hallway."],
    });
    const resumed = await generateStoryScript({
      bible,
      scenesPerBatch: 2,
      resumeFrom: { analysis: snap1!.analysis, state: snap1!.state },
      transport: { async generate() { return scene2WithConflictingLocJson; } },
    });
    expect(resumed.state.status).toBe("completed");
    expect(resumed.state.completedScenes).toEqual([1, 2]);
    const locNameById = new Map(resumed.analysis.locations.map((l) => [l.id, l.name]));
    expect(buildScenes(resumed.analysis).map((s) => ({ loc: locNameById.get(s.locationId), len: s.lineIds.length, transition: s.transition }))).toEqual([
      { loc: "Room 404", len: 2, transition: "cut" },
      { loc: "Hallway", len: 1, transition: "fade" },
    ]);

    // B) Single multi-scene batch where sceneIndex=2 carries conflicting known location "Room 404" from Scene 1: planned "Hallway" wins
    const singleBatchConflictJson = JSON.stringify({
      lines: [
        { sceneIndex: 1, kind: "dialogue", speaker: "Alex", text: "Door is open.", emotion: "surprised", intonation: "", action: "", location: "Room 404", transition: "cut" },
        { sceneIndex: 2, kind: "dialogue", speaker: "Mia", text: "Out in the corridor now.", emotion: "excited", intonation: "", action: "", location: "Room 404", transition: "fade" },
      ],
      stateUpdate: ["Left Room 404."],
    });
    const conflictRes = await generateStoryScript({
      bible,
      scenesPerBatch: 2,
      transport: { async generate() { return singleBatchConflictJson; } },
    });
    const conflictLocNames = new Map(conflictRes.analysis.locations.map((l) => [l.id, l.name]));
    expect(buildScenes(conflictRes.analysis).map((s) => conflictLocNames.get(s.locationId))).toEqual(["Room 404", "Hallway"]);
    const reparsedConflict = analyzeLocal({ text: conflictRes.scriptText, language: "en", scriptSha256: "x", projectCharacters: [] });
    expect(buildScenes(reparsedConflict).map((s) => reparsedConflict.locations.find((l) => l.id === s.locationId)?.name)).toEqual(["Room 404", "Hallway"]);

    // C) All lines tagged sceneIndex=2 when [1,2] expected: retries MAX_ATTEMPTS (3), preserves dialogue, marks ONLY [2] completed, rejects
    const onlyScene2Json = JSON.stringify({
      lines: [
        { sceneIndex: 2, kind: "dialogue", speaker: "Mia", text: "Skipped straight to scene 2.", emotion: "surprised", intonation: "", action: "", location: "Room 404", transition: "fade" },
      ],
      stateUpdate: ["Only scene 2."],
    });
    let calls2 = 0;
    const captured2: { status?: string; completedScenes?: number[]; lineCount: number } = { lineCount: 0 };
    await expect(
      generateStoryScript({
        bible,
        scenesPerBatch: 2,
        onInterrupted: (s) => {
          captured2.status = s.state.status;
          captured2.completedScenes = s.state.completedScenes;
          captured2.lineCount = s.analysis.lines.length;
        },
        transport: {
          async generate() {
            calls2++;
            return onlyScene2Json;
          },
        },
      }),
    ).rejects.toThrow(/missing sceneIndex \[1\]/);
    expect(calls2).toBe(3);
    expect(captured2.status).toBe("failed");
    expect(captured2.completedScenes).toEqual([2]);
    expect(captured2.lineCount).toBe(1);
  });
});
