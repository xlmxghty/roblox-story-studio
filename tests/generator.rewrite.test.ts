import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AnalysisCancelled, GeminiError, type GeminiRequest } from "../src/core/analysis/gemini";
import { generateStoryPlan, generateStoryScript } from "../src/core/generator/engine";
import {
  continueStory,
  inspectEndingForEdits,
  inspectLineForEdits,
  inspectSceneForEdits,
  ManualEditsProtectedError,
  regenerateLine,
  regenerateScene,
  rewriteEnding,
} from "../src/core/generator/rewrite";
import type { StoryGenerationParams } from "../src/core/generator/types";
import { ProjectRepository } from "../src/core/repository";
import { nodeFs } from "./helpers/nodeFs";

const tempDirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "rss-rew-"));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const PARAMS: StoryGenerationParams = {
  idea: "Две подруги ищут ключ в школе.",
  genre: "mystery",
  language: "ru",
  format: "16:9",
  targetDurationSec: 120,
  characterCount: 2,
  includeNarrator: false,
};

const PLAN_JSON = JSON.stringify({
  title: "Школьный ключ",
  synopsis: "Аня и Лена ищут потерянный ключ от актового зала.",
  characters: [
    { name: "Аня", aliases: [], role: "героиня", traits: "смелая", relationships: "подруга Лены", speechStyle: "живая" },
    { name: "Лена", aliases: [], role: "подруга", traits: "внимательная", relationships: "подруга Ани", speechStyle: "спокойная" },
  ],
  locations: [
    { name: "Коридор", description: "пустой школьный коридор" },
    { name: "Класс", description: "кабинет с доской" },
    { name: "Зал", description: "большой актовый зал" },
  ],
  scenes: [
    { index: 1, title: "Пропажа", location: "Коридор", participants: ["Аня", "Лена"], summary: "Обнаруживают пропажу", transition: "cut", targetDurationSec: 30 },
    { index: 2, title: "Поиски", location: "Класс", participants: ["Аня", "Лена"], summary: "Ищут в классе", transition: "cut", targetDurationSec: 30 },
    { index: 3, title: "Финал", location: "Зал", participants: ["Аня", "Лена"], summary: "Открывают зал", transition: "fade", targetDurationSec: 30 },
  ],
});

const INITIAL_SCRIPT_JSON = JSON.stringify({
  lines: [
    { kind: "dialogue", speaker: "Аня", text: "Ключ пропал!", emotion: "surprised", intonation: "громко", action: "", location: "Коридор", transition: "cut" },
    { kind: "dialogue", speaker: "Лена", text: "Проверь в классе.", emotion: "thoughtful", intonation: "спокойно", action: "", location: "Коридор", transition: "cut" },
    { kind: "dialogue", speaker: "Аня", text: "Смотрю под партой.", emotion: "neutral", intonation: "", action: "наклоняется", location: "Класс", transition: "cut" },
    { kind: "dialogue", speaker: "Лена", text: "А я проверю шкаф.", emotion: "neutral", intonation: "", action: "", location: "Класс", transition: "cut" },
    { kind: "dialogue", speaker: "Аня", text: "Нашла ключ!", emotion: "happy", intonation: "радостно", action: "показывает ключ", location: "Класс", transition: "cut" },
    { kind: "dialogue", speaker: "Лена", text: "Успели вовремя!", emotion: "happy", intonation: "с облегчением", action: "", location: "Зал", transition: "fade" },
    { kind: "dialogue", speaker: "Аня", text: "Концерт спасён.", emotion: "excited", intonation: "весело", action: "", location: "Зал", transition: "cut" },
  ],
  stateUpdate: ["Подруги нашли ключ в классе и открыли актовый зал."],
});

async function seedGenerated() {
  const bible = await generateStoryPlan({
    params: PARAMS,
    transport: { async generate() { return PLAN_JSON; } },
  });
  return generateStoryScript({
    bible,
    scenesPerBatch: 3,
    transport: { async generate() { return INITIAL_SCRIPT_JSON; } },
  });
}

describe("Stage C: AI rewrite operations & manual edit protection", () => {
  it("detects edited AI line even when origin stays 'ai' and supports preserve_manual vs replace_all", async () => {
    const seeded = await seedGenerated();
    // Scene 2 (index 1) has lines 2, 3, 4 ("Смотрю под партой.", "А я проверю шкаф.", "Нашла ключ!").
    // User edits line 3 text WITHOUT changing origin (origin remains "ai")!
    const editedLine = seeded.analysis.lines[3]!;
    expect(editedLine.origin).toBe("ai");
    editedLine.text = "Я проверила шкаф — он заперт!";

    const { inspection } = inspectSceneForEdits(seeded.analysis, 1, seeded.state);
    expect(inspection.status).toBe("manual_edits");
    expect(inspection.requiresConfirmation).toBe(true);
    expect(inspection.modifiedLineIds).toEqual([editedLine.id]);
    expect(inspection.unmodifiedLineIds).toEqual([seeded.analysis.lines[2]!.id, seeded.analysis.lines[4]!.id]);

    // Without confirmMode, regenerateScene MUST refuse to overwrite.
    await expect(
      regenerateScene({
        analysis: seeded.analysis,
        sceneIndex: 1,
        bibleState: seeded.state,
        transport: { async generate() { throw new Error("should not be called"); } },
      }),
    ).rejects.toBeInstanceOf(ManualEditsProtectedError);

    // Preserve-manual mode: keeps editedLine verbatim with same ID, replaces only the 2 unmodified AI lines.
    const untouchedScene1Ids = [seeded.analysis.lines[0]!.id, seeded.analysis.lines[1]!.id];
    const untouchedScene3Ids = [seeded.analysis.lines[5]!.id, seeded.analysis.lines[6]!.id];

    const preserveRes = await regenerateScene({
      analysis: seeded.analysis,
      sceneIndex: 1,
      instruction: "Сделай поиски напряжённее",
      bibleState: seeded.state,
      confirmMode: "preserve_manual",
      transport: {
        async generate() {
          return JSON.stringify({
            lines: [
              { kind: "dialogue", speaker: "Аня", text: "Тут темно, ничего не видно!", emotion: "scared", intonation: "шёпотом", action: "", location: "Класс", transition: "cut" },
              { kind: "dialogue", speaker: "Аня", text: "Вот он, блестит под доской!", emotion: "excited", intonation: "громко", action: "", location: "Класс", transition: "cut" },
            ],
            stateUpdate: [],
          });
        },
      },
    });

    expect(preserveRes.changed).toBe(true);
    // Untouched scenes keep exact IDs.
    expect([preserveRes.analysis.lines[0]!.id, preserveRes.analysis.lines[1]!.id]).toEqual(untouchedScene1Ids);
    expect([preserveRes.analysis.lines[5]!.id, preserveRes.analysis.lines[6]!.id]).toEqual(untouchedScene3Ids);
    // Protected edited line is preserved verbatim with original ID.
    expect(preserveRes.analysis.lines[3]!.id).toBe(editedLine.id);
    expect(preserveRes.analysis.lines[3]!.text).toBe("Я проверила шкаф — он заперт!");
    // Unmodified slots were replaced.
    expect(preserveRes.analysis.lines[2]!.text).toBe("Тут темно, ничего не видно!");
    expect(preserveRes.analysis.lines[4]!.text).toBe("Вот он, блестит под доской!");

    // Replace-all mode: replaces entire scene 2 when explicitly confirmed.
    const replaceRes = await regenerateScene({
      analysis: seeded.analysis,
      sceneIndex: 1,
      bibleState: seeded.state,
      confirmMode: "replace_all",
      transport: {
        async generate() {
          return JSON.stringify({
            lines: [
              { kind: "dialogue", speaker: "Лена", text: "Ключ лежал прямо на столе.", emotion: "surprised", intonation: "", action: "", location: "Класс", transition: "cut" },
            ],
            stateUpdate: ["Ключ нашли на учительском столе."],
          });
        },
      },
    });
    expect(replaceRes.analysis.lines).toHaveLength(5);
    expect(replaceRes.analysis.lines[2]!.text).toBe("Ключ лежал прямо на столе.");
    expect(replaceRes.state.aiLineSnapshots?.[replaceRes.analysis.lines[2]!.id]).toBeDefined();
    expect(replaceRes.state.aiLineSnapshots?.[editedLine.id]).toBeUndefined();
  });

  it("treats missing AI baseline snapshot as unknown_baseline requiring confirmation", async () => {
    const seeded = await seedGenerated();
    const { inspection } = inspectSceneForEdits(seeded.analysis, 0, null);
    expect(inspection.status).toBe("unknown_baseline");
    expect(inspection.requiresConfirmation).toBe(true);

    await expect(
      regenerateScene({
        analysis: seeded.analysis,
        sceneIndex: 0,
        bibleState: null,
        transport: { async generate() { throw new Error("should not be called"); } },
      }),
    ).rejects.toBeInstanceOf(ManualEditsProtectedError);
  });

  it("regenerates a single line with >=3 lines before/after context, keeps ID, and flags unknown speaker", async () => {
    const seeded = await seedGenerated();
    const targetLine = seeded.analysis.lines[3]!; // index 3 has 3 lines before (0,1,2) and 3 lines after (4,5,6)
    const requests: GeminiRequest[] = [];

    const res = await regenerateLine({
      analysis: seeded.analysis,
      lineId: targetLine.id,
      instruction: "Сделай реплику короче",
      bibleState: seeded.state,
      transport: {
        async generate(req) {
          requests.push(req);
          return JSON.stringify({
            speaker: "Лена",
            text: "Проверю шкаф.",
            emotion: "thoughtful",
            intonation: "быстро",
            action: "открывает дверцу",
          });
        },
      },
    });

    // Context before & after (all 3 lines on each side) included in prompt.
    expect(requests[0]!.prompt).toContain("Ключ пропал!");
    expect(requests[0]!.prompt).toContain("Смотрю под партой.");
    expect(requests[0]!.prompt).toContain("Нашла ключ!");
    expect(requests[0]!.prompt).toContain("Концерт спасён.");
    // Same line ID and untouched neighbors.
    expect(res.analysis.lines[3]!.id).toBe(targetLine.id);
    expect(res.analysis.lines[3]!.text).toBe("Проверю шкаф.");
    expect(res.analysis.lines[2]!.id).toBe(seeded.analysis.lines[2]!.id);
    expect(res.analysis.lines[4]!.id).toBe(seeded.analysis.lines[4]!.id);

    // Unknown speaker returned by AI -> speakerId: null, needsReview: true, no invented character.
    const unknownRes = await regenerateLine({
      analysis: res.analysis,
      lineId: targetLine.id,
      bibleState: res.state,
      transport: {
        async generate() {
          return JSON.stringify({
            speaker: "Тайный директор",
            text: "Кто там в классе?",
            emotion: "angry",
            intonation: "строго",
            action: "",
          });
        },
      },
    });
    expect(unknownRes.analysis.lines[3]!.speakerId).toBeNull();
    expect(unknownRes.analysis.lines[3]!.needsReview).toBe(true);
    expect(unknownRes.analysis.lines[3]!.reviewReason).toBe("unknown_speaker");
    expect(unknownRes.analysis.characters).toHaveLength(2);

    // Inspecting a line edited with origin="ai" catches it.
    res.analysis.lines[3]!.text = "Моя правка";
    const lineCheck = inspectLineForEdits(res.analysis, targetLine.id, res.state);
    expect(lineCheck.status).toBe("manual_edits");
    expect(lineCheck.requiresConfirmation).toBe(true);
  });

  it("continues story by appending new scenes without modifying existing IDs and syncs SHA-256 on disk", async () => {
    const repo = new ProjectRepository(nodeFs, tempDir());
    const seeded = await seedGenerated();
    const proj = await repo.create({
      name: "Школьный ключ",
      language: "ru",
      format: "16:9",
      scriptText: seeded.scriptText,
      scriptSource: "generated",
      characters: [],
    });
    await repo.saveGeneratedSnapshot(proj.dir, seeded.scriptText, seeded.analysis, seeded.state);

    const originalIds = seeded.analysis.lines.map((l) => l.id);
    const cont = await continueStory({
      analysis: seeded.analysis,
      sceneCount: 1,
      instruction: "Добавь неожиданный финал после концерта",
      bibleState: seeded.state,
      transport: {
        async generate() {
          return JSON.stringify({
            lines: [
              { kind: "dialogue", speaker: "Аня", text: "Подожди, это был не тот ключ!", emotion: "surprised", intonation: "вскрикнув", action: "", location: "Коридор", transition: "fade" },
            ],
            stateUpdate: ["Выяснилось, что ключ открывает другую дверь."],
          });
        },
      },
    });

    expect(cont.analysis.lines.slice(0, originalIds.length).map((l) => l.id)).toEqual(originalIds);
    expect(cont.analysis.lines).toHaveLength(originalIds.length + 1);
    expect(cont.analysis.characters).toHaveLength(2);
    expect(cont.analysis.locations).toHaveLength(3);

    await repo.saveGeneratedSnapshot(proj.dir, cont.scriptText, cont.analysis, cont.state);
    const loaded = await repo.load(proj.dir);
    const savedAnalysis = await repo.loadAnalysis(proj.dir);
    expect(loaded.data.script.textSha256).toBe(savedAnalysis!.basedOnScriptSha256);
  });

  it("rewrites ending from chosen scene, preserves earlier scenes, and keeps project intact on API error or abort", async () => {
    const seeded = await seedGenerated();
    const { affectedScenes, inspection } = inspectEndingForEdits(seeded.analysis, 2, seeded.state);
    expect(affectedScenes.map((s) => s.index)).toEqual([2]);
    expect(inspection.status).toBe("clean");

    // API error must leave original analysis untouched.
    await expect(
      rewriteEnding({
        analysis: seeded.analysis,
        fromSceneIndex: 2,
        bibleState: seeded.state,
        transport: {
          async generate() {
            throw new GeminiError("quota", "Quota reached", 429);
          },
        },
      }),
    ).rejects.toThrow(/Quota reached/);
    expect(seeded.analysis.lines).toHaveLength(7);

    // AbortSignal cancels cleanly.
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(
      rewriteEnding({
        analysis: seeded.analysis,
        fromSceneIndex: 2,
        bibleState: seeded.state,
        signal: ctrl.signal,
        transport: { async generate() { return INITIAL_SCRIPT_JSON; } },
      }),
    ).rejects.toBeInstanceOf(AnalysisCancelled);

    // Successful ending rewrite keeps scenes 1 & 2 exact IDs.
    const earlierIds = seeded.analysis.lines.slice(0, 5).map((l) => l.id);
    const rewritten = await rewriteEnding({
      analysis: seeded.analysis,
      fromSceneIndex: 2,
      instruction: "Сделай финал загадочным",
      bibleState: seeded.state,
      transport: {
        async generate() {
          return JSON.stringify({
            lines: [
              { kind: "dialogue", speaker: "Аня", text: "Дверь зала открылась сама…", emotion: "scared", intonation: "шёпотом", action: "", location: "Зал", transition: "fade" },
            ],
            stateUpdate: ["Зал открылся сам по себе."],
          });
        },
      },
    });
    expect(rewritten.analysis.lines.slice(0, 5).map((l) => l.id)).toEqual(earlierIds);
    expect(rewritten.analysis.lines).toHaveLength(6);
    expect(rewritten.analysis.lines[5]!.text).toBe("Дверь зала открылась сама…");
  });
});
