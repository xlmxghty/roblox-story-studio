// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { App } from "../src/app/App";
import { AppProvider } from "../src/app/context";
import { AnalysisBuilder } from "../src/core/analysis/builder";
import { createDefaultAudioManifest } from "../src/core/audio/engine";
import { encodePcmToWav } from "../src/core/audio/wav";
import { createDefaultBackgroundManifest, saveLocationBackground } from "../src/core/backgrounds/engine";
import { createInitialChapterManifest, generateLongStoryPlan, runChapterProduction } from "../src/core/chapters/manager";
import { ProjectRepository } from "../src/core/repository";
import { nodeFs, tempRoot } from "./helpers/nodeFs";
import { fakePlatform, type FakePlatform } from "./helpers/platform";

function mount(p: FakePlatform, lang: "ru" | "en" = "ru") {
  return render(
    <AppProvider platform={p} initialLang={lang}>
      <App />
    </AppProvider>,
  );
}

function makePng(width: number, height: number, tag = 1): Uint8Array {
  const b = new Uint8Array(32);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  b.set([0x00, 0x00, 0x00, 0x0d], 8);
  b.set([0x49, 0x48, 0x44, 0x52], 12);
  const dv = new DataView(b.buffer);
  dv.setUint32(16, width, false);
  dv.setUint32(20, height, false);
  b[31] = tag & 0xff;
  return b;
}

const PLAN_20M_JSON = JSON.stringify({
  title: "Код Полуночи",
  synopsis: "Четырёхглавная история о тайне станции.",
  worldDescription: "Ночной город Roblox",
  centralConflict: "Герои ищут ключ от башни",
  climaxSummary: "Встреча на вершине",
  resolutionSummary: "Тайна раскрыта",
  characters: [
    {
      name: "Арина",
      aliases: [],
      role: "героиня",
      traits: "смелая",
      motivation: "найти брата",
      relationships: "друзья с Максом",
      secrets: "знает шифр",
      knownInfo: "видела карту",
      currentGoal: "открыть зал",
      speechStyle: "живая",
    },
    {
      name: "Макс",
      aliases: [],
      role: "друг",
      traits: "умный",
      motivation: "помочь Арине",
      relationships: "друг Арины",
      secrets: "нет",
      knownInfo: "знает тоннель",
      currentGoal: "найти вход",
      speechStyle: "спокойная",
    },
  ],
  locations: [
    { name: "Платформа", description: "Пустая ночная платформа" },
    { name: "Башня часов", description: "Механизмы и шестерни" },
  ],
  initialItems: [{ name: "Медный ключ", description: "Старинный ключ", holderOrLocation: "Арина" }],
  chapters: [1, 2, 3, 4].map((idx) => ({
    index: idx,
    title: `Глава ${idx}`,
    summary: `План главы ${idx}`,
    keyEvents: [`Событие ${idx}`],
    conflictFocus: `Фокус ${idx}`,
    newPlotProgress: `Прогресс ${idx}`,
    scenes: [
      {
        title: `Сцена ${idx}.1`,
        location: idx % 2 === 1 ? "Платформа" : "Башня часов",
        participants: ["Арина", "Макс"],
        summary: `Цель сцены ${idx}.1`,
        transition: "fade",
      },
    ],
  })),
});

function makeChapterBatchJson(ch: number) {
  return JSON.stringify({
    lines: [
      {
        kind: "dialogue",
        speaker: "Арина",
        text: `Реплика главы ${ch}: осторожно, кто здесь в темноте?!`,
        emotion: "scared",
        intonation: "шёпотом",
        action: "светит фонарём",
        location: ch % 2 === 1 ? "Платформа" : "Башня часов",
        transition: "fade",
      },
      {
        kind: "dialogue",
        speaker: "Макс",
        text: `Ответ главы ${ch}: смотри, дверь заперта — это ловушка!`,
        emotion: "surprised",
        intonation: "громко",
        action: "проверяет замок",
        location: ch % 2 === 1 ? "Платформа" : "Башня часов",
        transition: "cut",
      },
    ],
    memoryUpdate: {
      chapterSummary: `Итог главы ${ch}`,
      newEvents: [`Событие главы ${ch}`],
      newlyResolvedThreads: [],
      newOpenThreads: [`Загадка ${ch}`],
      knowledgeUpdates: [{ character: "Арина", learned: `Факт ${ch}` }],
      relationshipUpdates: [],
      itemUpdates: [],
      nextGoals: [`Цель после ${ch}`],
    },
  });
}

describe("UI: V4 YouTube Content Production System", () => {
  it("creates a 20-min (4-chapter) story after user plan approval, displays Chapters tab & Story Bible memory, and regenerates a single chapter", async () => {
    const user = userEvent.setup();
    const p = fakePlatform(tempRoot());
    await p.secrets.set("gemini_api_key", "test-key");

    let call = 0;
    p.gemini = {
      async generate() {
        call++;
        if (call === 1) return PLAN_20M_JSON;
        if (call <= 5) return makeChapterBatchJson(call - 1);
        return makeChapterBatchJson(99);
      },
    };

    mount(p, "ru");
    await user.click((await screen.findAllByRole("button", { name: "Создать с AI" }))[0]!);

    // Select 20-minute Long Story mode
    await user.click(screen.getByTestId("mode-long_20m"));
    await user.type(screen.getByLabelText("Идея истории"), "Ночная станция и башня часов");
    await user.click(screen.getByRole("button", { name: "Создать план истории" }));

    // Review master plot plan & 4 chapters before generating dialogue
    expect(await screen.findByTestId("long-plan-overview")).toBeTruthy();
    expect(screen.getByTestId("plan-chapter-1")).toBeTruthy();
    expect(screen.getByTestId("plan-chapter-4")).toBeTruthy();
    expect(call).toBe(1);

    await user.click(screen.getByRole("button", { name: "Утвердить план и начать генерацию глав" }));

    // Opens ProjectScreen with dedicated "Главы (4)" tab
    const chaptersTabBtn = await screen.findByRole("tab", { name: /Главы \(4\)/i });
    await user.click(chaptersTabBtn);

    const chaptersTab = await screen.findByTestId("chapters-tab");
    expect(within(chaptersTab).getByText(/Глав готово: 4 \/ 4/i)).toBeTruthy();
    expect(within(chaptersTab).getByText(/Целостность проекта подтверждена/i)).toBeTruthy();

    // Inspect Living Story Bible Memory
    await user.click(within(chaptersTab).getByRole("button", { name: "Показать контекст Story Bible" }));
    const memBox = within(chaptersTab).getByTestId("story-bible-memory");
    expect(within(memBox).getByText(/Событие главы 1/i)).toBeTruthy();
    expect(within(memBox).getByText(/Медный ключ/i)).toBeTruthy();

    // Regenerate Chapter 2 individually
    const ch2Card = within(chaptersTab).getByTestId("chapter-card-2");
    await user.click(within(ch2Card).getByRole("button", { name: "Перегенерировать главу" }));
    await waitFor(() => {
      expect(call).toBe(6);
    });
  });

  it("opens Shorts Trailer Maker (45s, 9:16) & Shorts Factory in VideoTab, edits clips, and exports 9:16 Shorts MP4", async () => {
    const getCtxSpy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const toBlobSpy = vi
      .spyOn(HTMLCanvasElement.prototype, "toBlob")
      .mockImplementation((cb) => cb(new Blob([makePng(1080, 1920, 9) as BlobPart], { type: "image/png" })));

    try {
      const user = userEvent.setup();
      const p = fakePlatform(tempRoot());
      p.ffmpegStatus = { available: true, path: "/opt/homebrew/bin/ffmpeg", source: "homebrew" };
      const repo = new ProjectRepository(nodeFs, p.projectsRoot);

      const proj = await repo.create({
        name: "ШортсПроект",
        language: "ru",
        format: "16:9",
        scriptText: "Арина: Слышишь шаги?!",
        scriptSource: "generated",
        characters: [{ name: "Арина", file: { name: "arina.png", bytes: makePng(500, 800, 1) } }],
      });

      const b = new AnalysisBuilder("ru");
      const arina = b.character("Арина");
      arina.imageCharacterId = proj.data.characters[0]!.id;
      const max = b.character("Макс");

      b.setLocation("Тёмный коридор", "Длинный коридор с мигающим светом");
      const l1 = b.line({ kind: "dialogue", speakerId: arina.id, text: "Слышишь шаги за дверью?! Это ловушка!", emotion: "scared", origin: "ai" });
      const l2 = b.line({ kind: "dialogue", speakerId: max.id, text: "Ты скрываешь тайну этого ключа!", emotion: "angry", origin: "ai" });
      b.setLocation("Башня", "Высокая башня");
      const l3 = b.line({ kind: "dialogue", speakerId: arina.id, text: "Кто оставил этот загадочный шифр на стене?", emotion: "surprised", transition: "fade", origin: "ai" });
      const l4 = b.line({ kind: "dialogue", speakerId: max.id, text: "Проклятие снято, мы спасены и всё закончилось!", emotion: "happy", origin: "ai" });

      const analysis = b.build({ method: "gemini-generated", scriptSha256: proj.data.script.textSha256, now: "2026-12-14T12:00:00Z" });
      await repo.saveAnalysis(proj.dir, analysis);

      const audioMf = createDefaultAudioManifest(() => "2026-12-14T12:00:00Z");
      for (const line of [l1, l2, l3, l4]) {
        const wav = encodePcmToWav(new Uint8Array(24000 * 2 * 3), 24000, 1, 16);
        audioMf.lines[line.id] = {
          lineId: line.id,
          engine: "gemini",
          file: `audio/lines/${line.id}.wav`,
          cacheKey: line.id,
          durationSec: 3.0,
          sampleRate: 24000,
          channels: 1,
          bitsPerSample: 16,
          bytes: wav.byteLength,
          model: "gemini-3.8-flash-tts",
          voiceName: "Aoede",
          createdAt: "2026-12-14T12:00:00Z",
        };
        await repo.saveLineAudio(proj.dir, `audio/lines/${line.id}.wav`, wav, audioMf);
      }

      let bgMf = createDefaultBackgroundManifest("2026-12-14T12:00:00Z");
      for (const loc of analysis.locations) {
        const saved = await saveLocationBackground({
          dir: proj.dir,
          manifest: bgMf,
          location: loc,
          file: { name: `${loc.id}.png`, bytes: makePng(1080, 1920, 4) },
          repo,
          now: () => "2026-12-14T12:00:00Z",
        });
        bgMf = saved.manifest;
      }

      mount(p, "ru");

      // Test jumping into Trailer Editor directly from Create with AI -> Shorts Trailer mode
      await user.click((await screen.findAllByRole("button", { name: "Создать с AI" }))[0]!);
      await user.click(screen.getByTestId("mode-shorts_trailer"));
      const setupPanel = await screen.findByTestId("shorts-setup-panel");
      await user.click(within(setupPanel).getByRole("button", { name: "Открыть в редакторе трейлера" }));

      const trailerPanel = await screen.findByTestId("shorts-trailer-panel");
      const canvas = (await within(trailerPanel).findByTestId("shorts-preview-canvas")) as HTMLCanvasElement;
      expect(canvas.width).toBe(1080);
      expect(canvas.height).toBe(1920);

      // Spoiler line l4 ("Проклятие снято, мы спасены...") must NOT be in any auto-assembled clip text
      const editor = within(trailerPanel).getByTestId("shorts-clips-editor");
      const clipTexts = within(editor).getAllByTestId("trailer-clip-text").map((el) => el.textContent ?? "");
      expect(clipTexts.length).toBeGreaterThanOrEqual(2);
      for (const ct of clipTexts) {
        expect(ct).not.toMatch(/Проклятие снято/i);
      }
      // Manual replacement dropdown explicitly marks the spoiler candidate as guarded
      expect(within(editor).getAllByText(/\[Спойлер развязки \(защищено\)\]/i).length).toBeGreaterThan(0);

      // Export 9:16 Shorts MP4
      await user.click(within(trailerPanel).getByRole("button", { name: "Экспортировать Shorts MP4 (9:16)" }));
      const exportStatus = await within(trailerPanel).findByTestId("shorts-export-status");
      expect(within(exportStatus).getByText(/Видео готово:/i)).toBeTruthy();
      expect(p.videoExportCalls[0]?.format).toBe("9:16");
      expect(p.videoExportCalls[0]?.width).toBe(1080);
      expect(p.videoExportCalls[0]?.height).toBe(1920);

      // Switch to Shorts Factory mode and inspect generated distinct concepts
      await user.click(screen.getByRole("radio", { name: "Shorts Factory" }));
      const factoryPanel = await screen.findByTestId("shorts-factory-panel");
      const mysteryCard = within(factoryPanel).getByTestId("factory-concept-central_mystery");
      expect(within(mysteryCard).getByText("Главная загадка")).toBeTruthy();

      // Adopt concept into Trailer Editor and verify independent MP4 filename & no duplicate angle tabs on re-adopt
      await user.click(within(mysteryCard).getByRole("button", { name: "Открыть в редакторе и экспорте" }));
      const adoptedPanel = await screen.findByTestId("shorts-trailer-panel");
      await user.click(within(adoptedPanel).getByRole("button", { name: "Экспортировать Shorts MP4 (9:16)" }));
      await waitFor(() => {
        expect(p.videoExportCalls).toHaveLength(2);
      });
      expect(p.videoExportCalls[1]?.outputPath).toContain("central_mystery_9x16.mp4");
    } finally {
      toBlobSpy.mockRestore();
      getCtxSpy.mockRestore();
    }
  });

  it("resumes all remaining chapters (6–8 of a 40-min story) inside ChaptersTab without aborting after chapter 6 and preserves failed-audio retry in AudioTab", async () => {
    const user = userEvent.setup();
    const p = fakePlatform(tempRoot());
    await p.secrets.set("gemini_api_key", "test-key");
    const repo = new ProjectRepository(nodeFs, p.projectsRoot);

    const plan40Json = JSON.stringify({
      ...JSON.parse(PLAN_20M_JSON),
      title: "Хроника 40 минут",
      chapters: [1, 2, 3, 4, 5, 6, 7, 8].map((idx) => ({
        index: idx,
        title: `Глава ${idx}`,
        summary: `План главы ${idx}`,
        keyEvents: [`Событие ${idx}`],
        conflictFocus: `Фокус ${idx}`,
        newPlotProgress: `Прогресс ${idx}`,
        scenes: [
          {
            title: `Сцена ${idx}.1`,
            location: idx % 2 === 1 ? "Платформа" : "Башня часов",
            participants: ["Арина", "Макс"],
            summary: `Цель сцены ${idx}.1`,
            transition: "fade",
          },
        ],
      })),
    });

    const bible = await generateLongStoryPlan({
      params: {
        idea: "Хроника 40 минут",
        genre: "mystery",
        language: "ru",
        format: "16:9",
        targetDurationSec: 2400,
        characterCount: 2,
      },
      mode: "long_40m",
      transport: { async generate() { return plan40Json; } },
    });

    const proj = await repo.create({
      name: bible.title,
      language: "ru",
      format: "16:9",
      contentMode: "long_40m",
      scriptText: "",
      scriptSource: "generated",
      characters: [],
    });

    // Seed chapters 1–5 completed, chapter 6 failed, chapters 7–8 pending
    let seedCall = 0;
    await expect(
      runChapterProduction({
        bible,
        chapterManifest: createInitialChapterManifest(bible),
        transport: {
          async generate() {
            seedCall++;
            if (seedCall <= 5) return makeChapterBatchJson(seedCall);
            throw new Error("Quota reached on chapter 6");
          },
        },
        onChapterComplete: async (snap) => {
          await repo.saveLongStorySnapshot(proj.dir, snap.scriptText, snap.analysis, snap.bibleState, snap.chapterManifest);
        },
        onInterrupted: async (snap) => {
          await repo.saveLongStorySnapshot(proj.dir, snap.scriptText, snap.analysis, snap.bibleState, snap.chapterManifest);
        },
      }),
    ).rejects.toThrow();

    // Seed a completed audio queue that had 1 failed line -> Retry button MUST appear on reopening AudioTab!
    const partialAnalysis = (await repo.loadAnalysis(proj.dir))!;
    await repo.saveAudioQueue(proj.dir, {
      version: 1,
      queueId: "q_failed_test",
      mode: "missing_or_stale",
      lineIds: [partialAnalysis.lines[0]!.id, partialAnalysis.lines[1]!.id],
      completedLineIds: [partialAnalysis.lines[0]!.id],
      pendingLineIds: [],
      failedLines: { [partialAnalysis.lines[1]!.id]: "Transient error" },
      status: "completed",
      createdAt: "2026-12-14T12:00:00Z",
      updatedAt: "2026-12-14T12:00:00Z",
    });

    let resumeCalls = 0;
    p.gemini = {
      async generate() {
        resumeCalls++;
        return makeChapterBatchJson(5 + resumeCalls);
      },
    };

    mount(p, "ru");
    await user.click(await screen.findByRole("button", { name: "Хроника 40 минут" }));

    // Resume banner appears with 5 of 8 chapters ready -> jump into ChaptersTab and click Continue
    expect(await screen.findByText(/готово 5 из 8 глав/i)).toBeTruthy();
    await user.click(screen.getByRole("tab", { name: /Главы \(8\)/i }));

    const chaptersTab = await screen.findByTestId("chapters-tab");
    await user.click(within(chaptersTab).getByRole("button", { name: "Продолжить генерацию глав" }));

    // MUST finish ALL 3 remaining chapters (6, 7, 8) without unmounting/aborting after chapter 6!
    await waitFor(() => {
      expect(within(chaptersTab).getByText(/Глав готово: 8 \/ 8/i)).toBeTruthy();
    });
    expect(resumeCalls).toBe(3);

    // Switch to Audio tab and verify per-chapter progress + Retry Failed button persisted across reopen
    await user.click(screen.getByRole("tab", { name: "Озвучка" }));
    expect(await screen.findByTestId("audio-chapters-progress")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Повторить только сбойные \(1\)/i })).toBeTruthy();
  });
});
