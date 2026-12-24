import { describe, expect, it } from "vitest";
import { GeminiError, type GeminiRequest, type GeminiTransport } from "../src/core/analysis/gemini";
import { analyzeLocal } from "../src/core/analysis/local";
import { buildScenes } from "../src/core/analysis/scenes";
import { createDefaultAudioManifest } from "../src/core/audio/engine";
import { buildFailedLinesRetryQueue, buildQueueLineIds, runAudioQueue } from "../src/core/audio/queue";
import { encodePcmToWav } from "../src/core/audio/wav";
import {
  CHAPTER_ROLES_20M,
  CHAPTER_ROLES_40M,
  ChapterOverwriteConfirmationError,
  computeChapterAudioStats,
  createInitialChapterManifest,
  generateLongStoryPlan,
  normalizeRecoveredChapters,
  regenerateSingleChapter,
  runChapterProduction,
  verifyChapterProjectIntegrity,
} from "../src/core/chapters/manager";
import { computeChapterPacingTarget, computeLongStoryBudget } from "../src/core/generator/pacing";
import { ProjectRepository } from "../src/core/repository";
import { nodeFs, tempRoot } from "./helpers/nodeFs";
import { fakePlatform } from "./helpers/platform";

function buildMockLongPlanJson(chapterCount: 4 | 8) {
  return JSON.stringify({
    title: chapterCount === 8 ? "Хроники Затерянного Города" : "Тайна Подземного Экспресса",
    synopsis: "Герои расследуют исчезновение поезда и раскрывают заговор хранителей.",
    worldDescription: "Стилизованный мегаполис Roblox с заброшенными ветками метро и древними механизмами.",
    centralConflict: "Арина и Денис должны остановить запуск реактора до полуночи.",
    climaxSummary: "Схватка у центрального пульта реактора.",
    resolutionSummary: "Реактор остановлен, город спасён.",
    characters: [
      {
        name: "Арина",
        aliases: [],
        role: "главная героиня",
        traits: "решительная, наблюдательная",
        motivation: "найти пропавшего отца-инженера",
        relationships: "доверяет Денису, подозревает Командора",
        secrets: "хранит чертёж главного шлюза",
        knownInfo: "знает код депо",
        currentGoal: "попасть на станцию Контур",
        speechStyle: "короткие уверенные фразы",
      },
      {
        name: "Денис",
        aliases: [],
        role: "напарник-механик",
        traits: "осторожный, изобретательный",
        motivation: "защитить друзей",
        relationships: "лучший друг Арины",
        secrets: "вчера видел Командора у шлюза",
        knownInfo: "умеет чинить реле",
        currentGoal: "открыть гермодверь",
        speechStyle: "технические сравнения",
      },
      {
        name: "Командор",
        aliases: [],
        role: "антагонист",
        traits: "холодный, расчётливый",
        motivation: "запустить реактор любой ценой",
        relationships: "противостоит героям",
        secrets: "скрывает поломку контура охлаждения",
        knownInfo: "знает маршрут героев",
        currentGoal: "перехватить чертёж",
        speechStyle: "властная",
      },
    ],
    locations: [
      { name: "Старое депо", description: "Ржавые рельсы и синие прожекторы" },
      { name: "Зал реактора", description: "Высокий купол с энергетическими кольцами" },
    ],
    initialItems: [
      { name: "Чертёж шлюза", description: "Карта обходного туннеля", holderOrLocation: "Арина" },
    ],
    chapters: Array.from({ length: chapterCount }, (_, i) => ({
      index: i + 1,
      title: `Глава ${i + 1}: Этап ${i + 1}`,
      summary: `События главы ${i + 1} продвигают историю вперёд.`,
      keyEvents: [`Событие ${i + 1}А`, `Событие ${i + 1}Б`],
      conflictFocus: `Конфликт этапа ${i + 1}`,
      newPlotProgress: `Новое открытие №${i + 1}`,
      scenes: [
        {
          title: `Сцена ${i + 1}.1`,
          location: i % 2 === 0 ? "Старое депо" : "Зал реактора",
          participants: ["Арина", "Денис"],
          summary: `Герои действуют в главе ${i + 1}`,
          transition: "fade",
        },
        {
          title: `Сцена ${i + 1}.2`,
          location: "Зал реактора",
          participants: ["Арина", "Денис", "Командор"],
          summary: `Столкновение в главе ${i + 1}`,
          transition: "cut",
        },
      ],
    })),
  });
}

function buildMockChapterScriptJson(chIdx: number, variant = "orig") {
  return JSON.stringify({
    lines: [
      {
        kind: "dialogue",
        speaker: "Арина",
        text: `В главе ${chIdx} (${variant}) мы нашли новый рычаг управления контуром номер ${chIdx}!`,
        emotion: "excited",
        intonation: "решительно",
        action: "нажимает рычаг",
        location: "Старое депо",
        transition: "fade",
      },
      {
        kind: "dialogue",
        speaker: "Денис",
        text: `Осторожно, давление в секторе ${chIdx} (${variant}) растёт слишком быстро!`,
        emotion: "scared",
        intonation: "тревожно",
        action: "смотрит на датчик",
        location: "Зал реактора",
        transition: "cut",
      },
      {
        kind: "dialogue",
        speaker: "Командор",
        text: `Вы не успеете перекрыть шлюз сектора ${chIdx} (${variant}) до запуска!`,
        emotion: "angry",
        intonation: "властно",
        action: "блокирует консоль",
        location: "Зал реактора",
        transition: "cut",
      },
    ],
    memoryUpdate: {
      chapterSummary: `В главе ${chIdx} (${variant}) герои прошли сектор ${chIdx}.`,
      newEvents: [`Открыт сектор ${chIdx} (${variant})`],
      newlyResolvedThreads: chIdx === 2 ? ["Арина и Денис должны остановить запуск реактора до полуночи."] : [],
      newOpenThreads: [`Тайна контура ${chIdx}`],
      knowledgeUpdates: [{ character: "Арина", learned: `Код уровня ${chIdx}` }],
      relationshipUpdates: [{ characters: "Арина и Денис", state: `Союз укреплён на этапе ${chIdx}` }],
      itemUpdates: [
        { name: "Ключ реактора", description: "Магнитный пропуск", holderOrLocation: `Денис (гл.${chIdx})` },
      ],
      nextGoals: [`Прорваться в сектор ${chIdx + 1}`],
    },
  });
}

describe("V4.2, V4.3 & V4.4 — 20m/40m Long Story Engine, Story Bible & Chapter Production Manager", () => {
  it("computes accurate 20-min (4 ch, 2400–3000w) and 40-min (8 ch, 4800–6000w) budgets and adapts chapter targets", () => {
    const b20 = computeLongStoryBudget("long_20m", "ru");
    expect(b20.chapterCount).toBe(4);
    expect(b20.targetDurationSec).toBe(1200);
    expect(b20.targetWords).toBeGreaterThanOrEqual(2400);
    expect(b20.targetWords).toBeLessThanOrEqual(3000);

    const b40 = computeLongStoryBudget("long_40m", "ru");
    expect(b40.chapterCount).toBe(8);
    expect(b40.targetDurationSec).toBe(2400);
    expect(b40.targetWords).toBeGreaterThanOrEqual(4800);
    expect(b40.targetWords).toBeLessThanOrEqual(6000);

    const shortPace = computeChapterPacingTarget({
      mode: "long_20m",
      lang: "ru",
      completedChapterCount: 2,
      accumulatedDurationSec: 320, // well below expected 600s after 2 chapters
    });
    expect(shortPace.targetWords).toBeGreaterThan(b20.wordsPerChapter);
    expect(shortPace.adjustmentNote).toContain("короче плана");
  });

  it("validates 20m (4-chapter) plan, propagates Living Story Bible memory across chapters, and keeps strict AnalysisLine schema", async () => {
    const plan = await generateLongStoryPlan({
      params: {
        idea: "Подземный экспресс",
        genre: "mystery",
        language: "ru",
        format: "16:9",
        targetDurationSec: 1200,
        characterCount: 3,
      },
      mode: "long_20m",
      transport: { async generate() { return buildMockLongPlanJson(4); } },
    });

    expect(plan.chapters).toHaveLength(4);
    expect(plan.chapters!.map((c) => c.role)).toEqual([...CHAPTER_ROLES_20M]);
    expect(plan.worldDescription).toContain("мегаполис");
    expect(plan.characters[0]!.motivation).toContain("отца");

    const initManifest = createInitialChapterManifest(plan, () => "2026-12-14T10:00:00Z");
    const prompts: string[] = [];
    let chCall = 0;
    const transport: GeminiTransport = {
      async generate(req: GeminiRequest) {
        prompts.push(req.prompt);
        chCall++;
        return buildMockChapterScriptJson(chCall);
      },
    };

    const res = await runChapterProduction({
      bible: plan,
      chapterManifest: initManifest,
      transport,
      now: () => "2026-12-14T10:05:00Z",
    });

    expect(chCall).toBe(4);
    expect(res.completedChapterCount).toBe(4);
    expect(res.analysis.lines).toHaveLength(12);

    // Chapter 2 prompt MUST contain occurred events, learned character knowledge, and updated items from Chapter 1!
    expect(prompts[1]).toContain("Открыт сектор 1");
    expect(prompts[1]).toContain("Код уровня 1");
    expect(prompts[1]).toContain("Ключ реактора [Денис (гл.1)]");

    // Living Story Bible memory at the end of Chapter 4 contains full chronology & items
    expect(res.chapterManifest.worldMemory.timelineLog).toHaveLength(4);
    expect(res.chapterManifest.worldMemory.characterKnowledge["Арина"]).toContain("Код уровня 4");
  });

  it("handles 40m (8-chapter) failure at chapter 6 of 8 without losing chapters 1–5, recovers after restart, and resumes chapters 6–8", async () => {
    const root = tempRoot();
    const repo = new ProjectRepository(nodeFs, root);

    const plan = await generateLongStoryPlan({
      params: {
        idea: "Затерянный город",
        genre: "adventure",
        language: "ru",
        format: "16:9",
        targetDurationSec: 2400,
        characterCount: 3,
      },
      mode: "long_40m",
      transport: { async generate() { return buildMockLongPlanJson(8); } },
    });
    expect(plan.chapters).toHaveLength(8);
    expect(plan.chapters!.map((c) => c.role)).toEqual([...CHAPTER_ROLES_40M]);

    const proj = await repo.create({
      name: plan.title,
      language: "ru",
      format: "16:9",
      contentMode: "long_40m",
      scriptText: "",
      scriptSource: "generated",
      characters: [],
    });

    const initManifest = createInitialChapterManifest(plan, () => "2026-12-14T11:00:00Z");
    await repo.saveChapterManifest(proj.dir, initManifest);

    // Run 1: Chapters 1–5 succeed, Chapter 6 fails with Gemini quota 429!
    let run1Calls = 0;
    await expect(
      runChapterProduction({
        bible: plan,
        chapterManifest: initManifest,
        transport: {
          async generate() {
            run1Calls++;
            if (run1Calls <= 5) return buildMockChapterScriptJson(run1Calls);
            throw new GeminiError("quota", "Quota reached on ch 6", 429);
          },
        },
        onChapterComplete: async (snap) => {
          await repo.saveLongStorySnapshot(
            proj.dir,
            snap.scriptText,
            snap.analysis,
            snap.bibleState,
            snap.chapterManifest,
          );
        },
        onInterrupted: async (snap) => {
          await repo.saveLongStorySnapshot(
            proj.dir,
            snap.scriptText,
            snap.analysis,
            snap.bibleState,
            snap.chapterManifest,
          );
        },
      }),
    ).rejects.toThrow(/Quota reached/);

    // Simulate closing and reopening the app with a fresh ProjectRepository instance
    const reopenedRepo = new ProjectRepository(nodeFs, root);
    const savedProj = await reopenedRepo.load(proj.dir);
    const savedAnalysis = (await reopenedRepo.loadAnalysis(proj.dir))!;
    const savedBibleState = (await reopenedRepo.loadStoryBible(proj.dir))!;
    const savedChapMf = normalizeRecoveredChapters((await reopenedRepo.loadChapterManifest(proj.dir))!);

    expect(savedProj.data.contentMode).toBe("long_40m");
    expect(savedProj.data.script.textSha256).toBe(savedAnalysis.basedOnScriptSha256);
    expect(savedChapMf.chapters.filter((c) => c.status === "completed")).toHaveLength(5);
    expect(savedChapMf.chapters[5]!.status).toBe("failed");
    expect(savedAnalysis.lines).toHaveLength(15); // 5 chapters * 3 lines

    const ch1Through5IdsBefore = savedAnalysis.lines.map((l) => l.id);

    // Run 2 (Resume): must call Gemini ONLY 3 times (for chapters 6, 7, 8) and keep chapters 1–5 line IDs untouched!
    let resumeCalls = 0;
    const completed = await runChapterProduction({
      bible: savedBibleState.bible,
      chapterManifest: savedChapMf,
      existingAnalysis: savedAnalysis,
      existingBibleState: savedBibleState,
      transport: {
        async generate() {
          resumeCalls++;
          return buildMockChapterScriptJson(5 + resumeCalls);
        },
      },
      onChapterComplete: async (snap) => {
        await reopenedRepo.saveLongStorySnapshot(
          proj.dir,
          snap.scriptText,
          snap.analysis,
          snap.bibleState,
          snap.chapterManifest,
        );
      },
    });

    expect(resumeCalls).toBe(3);
    expect(completed.completedChapterCount).toBe(8);
    expect(completed.analysis.lines).toHaveLength(24);
    expect(completed.analysis.lines.slice(0, 15).map((l) => l.id)).toEqual(ch1Through5IdsBefore);

    const finalLoaded = await reopenedRepo.load(proj.dir);
    const integrity = verifyChapterProjectIntegrity({
      project: finalLoaded.data,
      analysis: completed.analysis,
      chapterManifest: completed.chapterManifest,
    });
    expect(integrity.healthy).toBe(true);
    expect(integrity.issues).toHaveLength(0);
  });

  it("regenerates a single middle chapter with overwrite confirmation while preserving other chapters' synthesized WAVs and supporting per-chapter TTS + failed-only retry", async () => {
    const root = tempRoot();
    const p = fakePlatform(root);
    await p.secrets.set("gemini_api_key", "test-key");
    const repo = new ProjectRepository(nodeFs, root);

    const plan = await generateLongStoryPlan({
      params: {
        idea: "Экспресс",
        genre: "mystery",
        language: "ru",
        format: "16:9",
        targetDurationSec: 1200,
        characterCount: 3,
      },
      mode: "long_20m",
      transport: { async generate() { return buildMockLongPlanJson(4); } },
    });
    const proj = await repo.create({
      name: plan.title,
      language: "ru",
      format: "16:9",
      contentMode: "long_20m",
      scriptText: "",
      scriptSource: "generated",
      characters: [],
    });

    let cIdx = 0;
    const prod = await runChapterProduction({
      bible: plan,
      chapterManifest: createInitialChapterManifest(plan),
      transport: { async generate() { cIdx++; return buildMockChapterScriptJson(cIdx); } },
    });
    await repo.saveLongStorySnapshot(
      proj.dir,
      prod.scriptText,
      prod.analysis,
      prod.bibleState,
      prod.chapterManifest,
    );

    // Assign Gemini voices to all characters
    let audioManifest = createDefaultAudioManifest(() => "2026-12-14T12:00:00Z");
    for (const ch of prod.analysis.characters) {
      audioManifest.characterVoices[ch.id] = {
        engine: "gemini",
        voiceName: "Aoede",
        stylePrompt: "",
        pace: "normal",
      };
    }
    await repo.saveAudioManifest(proj.dir, audioManifest);

    // Voice ONLY Chapter 1 & Chapter 2 via chapter-scoped queue (6 lines total, leaving Ch 3 & Ch 4 unvoiced)
    const ch1Ids = [...prod.chapterManifest.chapters[0]!.lineIds];
    const ch2Ids = [...prod.chapterManifest.chapters[1]!.lineIds];

    let ttsSynthCount = 0;
    p.tts = {
      async synthesize() {
        ttsSynthCount++;
        return encodePcmToWav(new Uint8Array(24000 * 2 * 2), 24000, 1, 16);
      },
    };

    const q1 = await runAudioQueue({
      dir: proj.dir,
      analysis: prod.analysis,
      manifest: audioManifest,
      repo,
      fs: nodeFs,
      settings: p.settings,
      secrets: p.secrets,
      transport: p.tts,
      scopeLineIds: new Set([...ch1Ids, ...ch2Ids]),
      chapterIndex: 1,
      sleep: async () => undefined,
    });
    audioManifest = q1.manifest;
    expect(ttsSynthCount).toBe(6);

    // Re-running queue on Chapter 1 MUST synthesize 0 lines (no re-voicing ready WAVs!)
    const eligibleRepeat = await buildQueueLineIds({
      dir: proj.dir,
      analysis: prod.analysis,
      manifest: audioManifest,
      fs: nodeFs,
      mode: "missing_or_stale",
      scopeLineIds: new Set(ch1Ids),
    });
    expect(eligibleRepeat).toHaveLength(0);

    // Regenerating Chapter 2 (which has voiced WAVs!) without confirmation MUST throw ChapterOverwriteConfirmationError
    await expect(
      regenerateSingleChapter({
        chapterIndex: 2,
        bible: plan,
        chapterManifest: prod.chapterManifest,
        analysis: prod.analysis,
        bibleState: prod.bibleState,
        audioManifest,
        transport: { async generate() { return buildMockChapterScriptJson(2, "rewritten"); } },
      }),
    ).rejects.toThrowError(ChapterOverwriteConfirmationError);

    // Confirmed regeneration of Chapter 2 replaces Chapter 2 lines while keeping Chapter 1's line IDs & WAVs 100% intact!
    const regen = await regenerateSingleChapter({
      chapterIndex: 2,
      bible: plan,
      chapterManifest: prod.chapterManifest,
      analysis: prod.analysis,
      bibleState: prod.bibleState,
      audioManifest,
      confirmOverwrite: true,
      transport: { async generate() { return buildMockChapterScriptJson(2, "rewritten"); } },
    });

    expect(regen.chapterManifest.chapters[0]!.lineIds).toEqual(ch1Ids);
    expect(regen.analysis.lines.some((l) => l.text.includes("rewritten"))).toBe(true);

    const statsAfterRegen = computeChapterAudioStats(regen.chapterManifest, regen.analysis, audioManifest);
    expect(statsAfterRegen[0]!.isFullyVoiced).toBe(true); // Chapter 1 WAVs 100% preserved!
    expect(statsAfterRegen[0]!.actualWavDurationSec).toBeCloseTo(6.0, 1);
    expect(statsAfterRegen[1]!.readyWavCount).toBe(0); // Chapter 2 now needs voicing

    // Failed-only retry helper targets strictly failed lines without touching completed ones
    const failedQueue = buildFailedLinesRetryQueue({
      ...q1.state,
      lineIds: ["ln-a", "ln-b", "ln-c"],
      completedLineIds: ["ln-a", "ln-b"],
      pendingLineIds: [],
      failedLines: { "ln-c": "Bad request" },
      status: "completed",
    });
    expect(failedQueue.pendingLineIds).toEqual(["ln-c"]);
  });

  it("preserves 100% backward compatibility with legacy v1 projects lacking V4 fields or manifests", async () => {
    const root = tempRoot();
    const repo = new ProjectRepository(nodeFs, root);
    const legacy = await repo.create({
      name: "СтарыйПроект",
      language: "ru",
      format: "16:9",
      scriptText: "Аня: Привет!",
      scriptSource: "paste",
      characters: [],
    });

    expect(legacy.data.contentMode).toBeUndefined();
    expect(await repo.loadChapterManifest(legacy.dir)).toBeNull();
    expect(await repo.loadShortsManifest(legacy.dir)).toBeNull();
    const reopened = await repo.load(legacy.dir);
    expect(reopened.data).toEqual(legacy.data);
  });

  it("resolves intra-chapter sceneIndex boundaries (same-location & missing-location fallback) and round-trips story.txt", async () => {
    const plan = await generateLongStoryPlan({
      params: {
        idea: "Подземный экспресс",
        genre: "mystery",
        language: "ru",
        format: "16:9",
        targetDurationSec: 1200,
        characterCount: 3,
      },
      mode: "long_20m",
      transport: { async generate() { return buildMockLongPlanJson(4); } },
    });
    // Force Chapter 2 (scenes 3 and 4, which are both in "Зал реактора" in buildMockLongPlanJson) to test same-location split,
    // while Chapter 1 has scene 1 ("Старое депо") and scene 2 ("Зал реактора") to test missing-location fallback.
    const initManifest = createInitialChapterManifest(plan, () => "2026-12-14T10:00:00Z");

    let calls = 0;
    const res = await runChapterProduction({
      bible: plan,
      chapterManifest: initManifest,
      now: () => "2026-12-14T10:05:00Z",
      transport: {
        async generate() {
          calls++;
          if (calls === 1) {
            // Chapter 1 (scenes 1="Старое депо", 2="Зал реактора") with conflicting known location "Старое депо" on sceneIndex=2
            return JSON.stringify({
              lines: [
                { sceneIndex: 1, kind: "dialogue", speaker: "Арина", text: "Глава 1 сцена 1 в депо.", emotion: "excited", intonation: "", action: "", location: "", transition: "cut" },
                { sceneIndex: 2, kind: "dialogue", speaker: "Денис", text: "Глава 1 сцена 2 в реакторе вопреки старому location.", emotion: "scared", intonation: "", action: "", location: "Старое депо", transition: "fade" },
              ],
              memoryUpdate: { chapterSummary: "Гл 1", newEvents: [], newlyResolvedThreads: [], newOpenThreads: [], knowledgeUpdates: [], relationshipUpdates: [], itemUpdates: [], nextGoals: [] },
            });
          }
          if (calls === 2) {
            // Chapter 2 (scenes 3="Зал реактора", 4="Зал реактора") — same location both against Ch1 tail and intra-chapter!
            return JSON.stringify({
              lines: [
                { sceneIndex: 3, kind: "dialogue", speaker: "Арина", text: "Глава 2 сцена 3 в том же реакторе.", emotion: "thoughtful", intonation: "", action: "", location: "Зал реактора", transition: "fade" },
                { sceneIndex: 4, kind: "dialogue", speaker: "Командор", text: "Глава 2 сцена 4 снова в реакторе.", emotion: "angry", intonation: "", action: "", location: "Зал реактора", transition: "fade" },
              ],
              memoryUpdate: { chapterSummary: "Гл 2", newEvents: [], newlyResolvedThreads: [], newOpenThreads: [], knowledgeUpdates: [], relationshipUpdates: [], itemUpdates: [], nextGoals: [] },
            });
          }
          return buildMockChapterScriptJson(calls);
        },
      },
    });

    const locNameById = new Map(res.analysis.locations.map((l) => [l.id, l.name]));
    const firstFourScenes = buildScenes(res.analysis).slice(0, 4);
    expect(firstFourScenes.map((s) => ({ loc: locNameById.get(s.locationId), len: s.lineIds.length, transition: s.transition }))).toEqual([
      { loc: "Старое депо", len: 1, transition: "cut" },
      { loc: "Зал реактора", len: 1, transition: "fade" },
      { loc: "Зал реактора", len: 1, transition: "fade" },
      { loc: "Зал реактора", len: 1, transition: "fade" },
    ]);

    const reparsed = analyzeLocal({ text: res.scriptText, language: "ru", scriptSha256: "x", projectCharacters: [] });
    expect(buildScenes(reparsed).length).toBe(buildScenes(res.analysis).length);

    // Incomplete chapter coverage (only sceneIndex=1 when [1,2] expected): bounded MAX_ATTEMPTS=3, preserves dialogue, never marks chapter completed
    let incompleteCalls = 0;
    let interruptedChapterSnap: Awaited<ReturnType<typeof runChapterProduction>> | null = null;
    await expect(
      runChapterProduction({
        bible: plan,
        chapterManifest: createInitialChapterManifest(plan, () => "2026-12-14T10:00:00Z"),
        onInterrupted: (snap) => {
          interruptedChapterSnap = snap;
        },
        transport: {
          async generate() {
            incompleteCalls++;
            return JSON.stringify({
              lines: [
                { sceneIndex: 1, kind: "dialogue", speaker: "Арина", text: "Только первая сцена главы.", emotion: "excited", intonation: "", action: "", location: "Старое депо", transition: "cut" },
              ],
              memoryUpdate: { chapterSummary: "Неполная", newEvents: [], newlyResolvedThreads: [], newOpenThreads: [], knowledgeUpdates: [], relationshipUpdates: [], itemUpdates: [], nextGoals: [] },
            });
          },
        },
      }),
    ).rejects.toThrow(/missing sceneIndex \[2\]/);
    expect(incompleteCalls).toBe(3);
    expect(interruptedChapterSnap!.chapterManifest.chapters[0]!.status).toBe("failed");
    expect(interruptedChapterSnap!.bibleState.status).toBe("failed");
    expect(interruptedChapterSnap!.bibleState.completedScenes).toEqual([1]);
    expect(interruptedChapterSnap!.analysis.lines).toHaveLength(1);
  });
});
