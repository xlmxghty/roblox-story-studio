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
});
