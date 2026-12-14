import { describe, expect, it } from "vitest";
import { GeminiError, InvalidAiResponse, type GeminiRequest, type GeminiTransport } from "../src/core/analysis/gemini";
import {
  createInitialChapterManifest,
  generateLongStoryPlan,
  runChapterProduction,
} from "../src/core/chapters/manager";
import {
  applyConceptSectionsToForm,
  buildContentModeGuidance,
  CONCEPT_SECTION_KEYS,
  expandUserIdea,
  generateConceptFromScratch,
  improveConceptSection,
  improveStorySettings,
  validateExpandResponse,
  validateFromScratchResponse,
  validateImproveResponse,
  type StoryConceptDraft,
} from "../src/core/generator/conceptAssistant";
import { generateStoryPlan, generateStoryScript } from "../src/core/generator/engine";

function makeRawConcept(tag: string, genre = "mystery") {
  return {
    titleOptions: [`Тайна ${tag}`, `Секрет ${tag}`, `Ночь в ${tag}`],
    coreIdea: `Герои раскрывают тайну исчезновения в локации ${tag}.`,
    premise: `После странного сигнала в ${tag} двое друзей обнаруживают скрытый механизм, который меняет правила мира.`,
    genre,
    subgenres: ["детектив", "школьная мистика", "выживание"],
    targetAudience: "Игроки Roblox 10–16 лет, любители загадок",
    settingPlaceTime: `Старая академия ${tag}, дождливая осень`,
    worldDescription: `Стилизованный город Roblox с подземными переходами вокруг ${tag}.`,
    centralConflict: `Нужно найти пропавший артефакт ${tag} до рассвета, пока стражи не закрыли портал.`,
    centralMystery: `Кто подменил карту ${tag} и почему часы остановились в полночь?`,
    mainCharacterCount: 2,
    supportingCharacterCount: 1,
    characters: [
      {
        name: "Арина",
        role: "main",
        description: "Смелая исследовательница",
        motivation: "Найти пропавшего брата",
        relationships: "Лучшая подруга Макса",
      },
      {
        name: "Макс",
        role: "main",
        description: "Изобретательный механик",
        motivation: "Защитить друзей и починить портал",
        relationships: "Доверяет Арине, не доверяет Хранителю",
      },
      {
        name: "Хранитель",
        role: "supporting",
        description: "Загадочный смотритель башни",
        motivation: "Скрыть правду о прошлом школы",
        relationships: "Следит за Ариной и Максом",
      },
    ],
    plotThreads: [
      `Поиск ключа в ${tag}`,
      "Тайна прошлого Хранителя",
      "Испытание дружбы Арины и Макса",
    ],
    styleNotes: "Динамичные диалоги, клиффхэнгеры в конце сцен, без резких скримеров.",
  };
}

describe("V5 — Gemini Story Concept Assistant (core engine)", () => {
  it("Mode 1 (from_scratch): generates 3 distinct concepts in ONE structured API call", async () => {
    const reqs: GeminiRequest[] = [];
    const transport: GeminiTransport = {
      async generate(req) {
        reqs.push(req);
        return JSON.stringify({
          concepts: [
            makeRawConcept("Башни", "mystery"),
            makeRawConcept("Лаборатории", "horror"),
            makeRawConcept("Космопорта", "adventure"),
          ],
        });
      },
    };

    const res = await generateConceptFromScratch({
      language: "ru",
      contentMode: "long_20m",
      durationMin: 20,
      format: "16:9",
      extraWishes: "Больше неожиданных поворотов",
      transport,
    });

    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.prompt).toContain("4 chapters");
    expect(reqs[0]!.prompt).toContain("Больше неожиданных поворотов");
    expect(res.mode).toBe("from_scratch");
    expect(res.concepts).toHaveLength(3);
    expect(res.concepts[0]!.titleOptions).toHaveLength(3);
    expect(res.concepts[0]!.subgenres).toHaveLength(3);
    expect(res.concepts[0]!.characters).toHaveLength(3);
    expect(res.concepts[1]!.genre).toBe("horror");
    expect(res.concepts[2]!.genre).toBe("adventure");
  });

  it("Mode 2 (expand_idea): preserves user's core premise and passes extra wishes", async () => {
    const reqs: GeminiRequest[] = [];
    const transport: GeminiTransport = {
      async generate(req) {
        reqs.push(req);
        return JSON.stringify({ concept: makeRawConcept("Экспресса", "fantasy") });
      },
    };

    const res = await expandUserIdea({
      idea: "Кот-механик чинит летающий поезд в небесах Roblox",
      extraWishes: "Добавить дружелюбный юмор",
      currentGenre: "fantasy",
      language: "ru",
      contentMode: "standard",
      durationMin: 6,
      format: "16:9",
      transport,
    });

    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.system).toContain("Preserve the user's original core premise");
    expect(reqs[0]!.prompt).toContain("Кот-механик чинит летающий поезд");
    expect(reqs[0]!.prompt).toContain("Добавить дружелюбный юмор");
    expect(res.concepts).toHaveLength(1);
    expect(res.concepts[0]!.genre).toBe("fantasy");
  });

  it("Mode 3 (improve_settings): returns structured diagnostic critique + upgraded concept without mutating input", async () => {
    const form = {
      idea: "Два героя идут в замок и сразу находят выход",
      genre: "horror" as const,
      customGenre: "комедия",
      characterCount: 2,
      includeNarrator: false,
      notes: "Быстрый финал",
      contentMode: "long_40m" as const,
      durationMin: 40,
      language: "ru" as const,
      format: "16:9" as const,
    };

    const reqs: GeminiRequest[] = [];
    const transport: GeminiTransport = {
      async generate(req) {
        reqs.push(req);
        return JSON.stringify({
          critique: {
            weaknesses: ["Конфликт разрешается слишком быстро для 40 минут."],
            contradictions: ["Хоррор конфликтует с лёгким быстрым финалом без угрозы."],
            genreAlignmentNote: "Рекомендуется детективный триллер или мистическое приключение.",
            characterConflictLogicNote: "Не хватает личной мотивации каждого героя.",
            intrigueBoostSuggestions: ["Добавить скрытого саботажника среди союзников."],
            summary: "Идея перспективна, но требует углубления ставок для 8 глав.",
          },
          concept: makeRawConcept("Замка", "mystery"),
        });
      },
    };

    const res = await improveStorySettings({ form, transport });
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.prompt).toContain("8 chapters");
    expect(reqs[0]!.prompt).toContain("Два героя идут в замок");
    expect(res.critique?.weaknesses).toHaveLength(1);
    expect(res.critique?.contradictions).toHaveLength(1);
    expect(res.critique?.intrigueBoostSuggestions).toHaveLength(1);
    expect(res.concepts[0]!.centralConflict).toContain("Замка");
  });

  it("validates JSON (including markdown fences), rejects malformed Gemini responses, and propagates API/quota errors", async () => {
    // Markdown-fenced valid JSON succeeds
    const fenced = "```json\n" + JSON.stringify({ concept: makeRawConcept("Острова", "unknown_genre_xyz") }) + "\n```";
    const parsed = validateExpandResponse(fenced);
    expect(parsed.genre).toBe("custom"); // unknown genre safely normalized to "custom"
    expect(parsed.selectedTitle).toBe("Тайна Острова");

    // Malformed / missing required fields fail strictly
    expect(() => validateFromScratchResponse("not json at all")).toThrowError(InvalidAiResponse);
    expect(() => validateFromScratchResponse(JSON.stringify({ concepts: [] }))).toThrowError(InvalidAiResponse);
    expect(() => validateImproveResponse(JSON.stringify({ concept: makeRawConcept("A") }))).toThrowError(InvalidAiResponse);

    // Invalid response from transport retries and then throws InvalidAiResponse (never fake success)
    let badCalls = 0;
    await expect(
      generateConceptFromScratch({
        language: "ru",
        contentMode: "standard",
        durationMin: 3,
        format: "16:9",
        transport: {
          async generate() {
            badCalls++;
            return "{broken";
          },
        },
      }),
    ).rejects.toThrowError(InvalidAiResponse);
    expect(badCalls).toBe(2);

    // API quota error propagates immediately without retry loops
    let quotaCalls = 0;
    await expect(
      generateConceptFromScratch({
        language: "ru",
        contentMode: "standard",
        durationMin: 3,
        format: "16:9",
        transport: {
          async generate() {
            quotaCalls++;
            throw new GeminiError("quota", "429 quota exceeded", 429);
          },
        },
      }),
    ).rejects.toMatchObject({ code: "quota" });
    expect(quotaCalls).toBe(1);
  });

  it("supports all 4 ContentModes (standard, shorts_trailer, long_20m, long_40m) with tailored guidance", () => {
    expect(buildContentModeGuidance("standard", 3, "16:9")).toContain("Standard Story (~3 minutes");
    expect(buildContentModeGuidance("long_20m", 20, "16:9")).toContain("4 chapters");
    expect(buildContentModeGuidance("long_40m", 40, "16:9")).toContain("8 chapters");
    const shortsGuide = buildContentModeGuidance("shorts_trailer", 1, "9:16");
    expect(shortsGuide).toContain("Shorts Trailer (45s, 9:16)");
    expect(shortsGuide).toContain("Do NOT write a tiny standalone 45-second micro-script");
  });

  it("applies selected sections selectively without clobbering untouched fields and refines single sections cleanly", async () => {
    const concept: StoryConceptDraft = validateExpandResponse(JSON.stringify({ concept: makeRawConcept("Портала", "mystery") }));

    const baseForm = {
      idea: "Моя исходная идея",
      genre: "drama" as const,
      customGenre: "старый поджанр",
      characterCount: 2,
      notes: "Личная заметка пользователя",
    };

    // Apply ONLY genre_subgenres -> idea, characterCount, notes stay untouched!
    const partial = applyConceptSectionsToForm(baseForm, concept, ["genre_subgenres"], "ru");
    expect(partial.idea).toBe("Моя исходная идея");
    expect(partial.characterCount).toBe(2);
    expect(partial.notes).toBe("Личная заметка пользователя");
    expect(partial.genre).toBe("mystery");
    expect(partial.customGenre).toContain("детектив");

    // Apply conflict_mystery + characters -> preserves user's personal note and updates characterCount
    const partial2 = applyConceptSectionsToForm(partial, concept, ["conflict_mystery", "characters"], "ru");
    expect(partial2.idea).toBe("Моя исходная идея");
    expect(partial2.characterCount).toBe(3);
    expect(partial2.notes).toContain("Личная заметка пользователя");
    expect(partial2.notes).toContain("[Конфликт и загадка]");
    expect(partial2.notes).toContain("[Персонажи]");

    // Re-improving ONLY "conflict_mystery" keeps manually edited coreIdea untouched
    const manuallyEdited: StoryConceptDraft = { ...concept, coreIdea: "Моё ручное ядро" };
    const upgraded = await improveConceptSection({
      concept: manuallyEdited,
      section: "conflict_mystery",
      language: "ru",
      contentMode: "long_20m",
      durationMin: 20,
      format: "16:9",
      transport: {
        async generate() {
          return JSON.stringify({
            concept: {
              ...makeRawConcept("НовойЗагадки", "horror"),
              centralConflict: "Усиленный конфликт до полуночи",
              centralMystery: "Кто спрятал второй ключ?",
            },
          });
        },
      },
    });
    expect(upgraded.coreIdea).toBe("Моё ручное ядро");
    expect(upgraded.genre).toBe("mystery");
    expect(upgraded.centralConflict).toBe("Усиленный конфликт до полуночи");
    expect(upgraded.centralMystery).toBe("Кто спрятал второй ключ?");
  });

  it("delivers ALL concept elements end-to-end into Standard Story plan & batch prompts and Long Story (20m/40m) plan & chapter prompts", async () => {
    const concept: StoryConceptDraft = validateExpandResponse(
      JSON.stringify({ concept: makeRawConcept("ЧасовойБашни", "mystery") }),
    );

    const applied = applyConceptSectionsToForm(
      { idea: "", genre: "drama", customGenre: "", characterCount: 3, notes: "Авторская заметка: держать темп" },
      concept,
      [...CONCEPT_SECTION_KEYS],
      "ru",
    );

    // 1. Standard Story: Plan prompt + Batch prompt
    const stdPrompts: string[] = [];
    const stdPlanJson = JSON.stringify({
      title: "Тайна ЧасовойБашни",
      synopsis: "Синопсис",
      characters: [
        { name: "Арина", aliases: [], role: "героиня", traits: "смелая", relationships: "подруга Макса", speechStyle: "живая" },
      ],
      locations: [{ name: "Башня", description: "высокая башня" }],
      scenes: [
        { index: 1, title: "Старт", location: "Башня", participants: ["Арина"], summary: "Вход", transition: "cut", targetDurationSec: 30 },
      ],
    });
    const stdBatchJson = JSON.stringify({
      lines: [
        { kind: "dialogue", speaker: "Арина", text: "Часы остановились!", emotion: "surprised", intonation: "", action: "", location: "Башня", transition: "cut" },
      ],
      stateUpdate: ["Арина вошла в башню."],
    });

    const stdBible = await generateStoryPlan({
      params: {
        idea: applied.idea,
        genre: applied.genre,
        customGenre: applied.customGenre,
        language: "ru",
        format: "16:9",
        targetDurationSec: 180,
        characterCount: applied.characterCount,
        notes: applied.notes,
        contentMode: "standard",
      },
      transport: {
        async generate(req) {
          stdPrompts.push(req.prompt);
          return stdPlanJson;
        },
      },
    });
    await generateStoryScript({
      bible: stdBible,
      transport: {
        async generate(req) {
          stdPrompts.push(req.prompt);
          return stdBatchJson;
        },
      },
    });

    // Plan prompt carries every single concept element
    const stdPlanPrompt = stdPrompts[0]!;
    expect(stdPlanPrompt).toContain("После странного сигнала в ЧасовойБашни двое друзей обнаруживают скрытый механизм");
    expect(stdPlanPrompt).toContain("Старая академия ЧасовойБашни");
    expect(stdPlanPrompt).toContain("Стилизованный город Roblox");
    expect(stdPlanPrompt).toContain("пропавший артефакт ЧасовойБашни");
    expect(stdPlanPrompt).toContain("Кто подменил карту ЧасовойБашни");
    expect(stdPlanPrompt).toContain("Найти пропавшего брата");
    expect(stdPlanPrompt).toContain("Лучшая подруга Макса");
    expect(stdPlanPrompt).toContain("Поиск ключа в ЧасовойБашни");
    expect(stdPlanPrompt).toContain("без резких скримеров");
    expect(stdPlanPrompt).toContain("Content mode: standard");
    expect(stdPlanPrompt).toContain("детектив");

    // Batch dialogue prompt ALSO receives concept & style guidelines + genre/subgenres!
    const stdBatchPrompt = stdPrompts[1]!;
    expect(stdBatchPrompt).toContain("Кто подменил карту ЧасовойБашни");
    expect(stdBatchPrompt).toContain("без резких скримеров");
    expect(stdBatchPrompt).toContain("Content mode: standard");

    // 2. Long Story (long_20m and long_40m): Plan prompt + EVERY chapter prompt
    for (const mode of ["long_20m", "long_40m"] as const) {
      const chCount = mode === "long_40m" ? 8 : 4;
      const longPrompts: string[] = [];
      const mockLongPlan = JSON.stringify({
        title: "Тайна ЧасовойБашни",
        synopsis: "Синопсис",
        worldDescription: concept.worldDescription,
        centralConflict: concept.centralConflict,
        climaxSummary: "Решающая схватка на вершине",
        resolutionSummary: "Портал стабилизирован",
        characters: [
          {
            name: "Арина",
            aliases: [],
            role: "героиня",
            traits: "смелая",
            motivation: "Найти пропавшего брата",
            relationships: "Лучшая подруга Макса",
            secrets: "Знает шифр",
            knownInfo: "Видела карту",
            currentGoal: "Открыть башню",
            speechStyle: "живая",
          },
        ],
        locations: [{ name: "Башня", description: "Часовая башня" }],
        initialItems: [{ name: "Ключ", description: "Старый ключ", holderOrLocation: "Арина" }],
        chapters: Array.from({ length: chCount }, (_, i) => ({
          index: i + 1,
          title: `Глава ${i + 1}`,
          summary: `События главы ${i + 1}`,
          keyEvents: [`Событие ${i + 1}`],
          conflictFocus: `Конфликт ${i + 1}`,
          newPlotProgress: `Прогресс ${i + 1}`,
          scenes: [
            { title: `Сцена ${i + 1}`, location: "Башня", participants: ["Арина"], summary: "Цель", transition: "fade" },
          ],
        })),
      });

      const longBible = await generateLongStoryPlan({
        params: {
          idea: applied.idea,
          genre: applied.genre,
          customGenre: applied.customGenre,
          language: "ru",
          format: "16:9",
          targetDurationSec: mode === "long_40m" ? 2400 : 1200,
          characterCount: applied.characterCount,
          notes: applied.notes,
          contentMode: mode,
        },
        mode,
        transport: {
          async generate(req) {
            longPrompts.push(req.prompt);
            return mockLongPlan;
          },
        },
      });

      let chNum = 0;
      await runChapterProduction({
        bible: longBible,
        chapterManifest: createInitialChapterManifest(longBible),
        transport: {
          async generate(req) {
            longPrompts.push(req.prompt);
            chNum++;
            return JSON.stringify({
              lines: [
                {
                  kind: "dialogue",
                  speaker: "Арина",
                  text: `Уникальная реплика главы номер ${chNum} в режиме ${mode}!`,
                  emotion: "excited",
                  intonation: "",
                  action: "",
                  location: "Башня",
                  transition: "cut",
                },
              ],
              memoryUpdate: {
                chapterSummary: `Итог главы ${chNum}`,
                newEvents: [`Открытие ${chNum}`],
                newlyResolvedThreads: [],
                newOpenThreads: [],
                knowledgeUpdates: [],
                relationshipUpdates: [],
                itemUpdates: [],
                nextGoals: [],
              },
            });
          },
        },
      });

      // Plan prompt preserves BOTH primary genre AND subgenres + content mode + full concept
      expect(longPrompts[0]).toContain("Genre: mystery (детектив");
      expect(longPrompts[0]).toContain(mode === "long_40m" ? "40 minutes (8 chapters)" : "20 minutes (4 chapters)");
      expect(longPrompts[0]).toContain("Кто подменил карту ЧасовойБашни");
      expect(longPrompts[0]).toContain("без резких скримеров");

      // EVERY generated chapter prompt (1..4 or 1..8) receives concept guidelines, genre, contentMode & planned climax!
      expect(longPrompts).toHaveLength(1 + chCount);
      for (let ci = 1; ci <= chCount; ci++) {
        const cp = longPrompts[ci]!;
        expect(cp).toContain(`Content mode: ${mode}`);
        expect(cp).toContain("Genre: mystery (детектив");
        expect(cp).toContain("Кто подменил карту ЧасовойБашни");
        expect(cp).toContain("Найти пропавшего брата");
        expect(cp).toContain("Лучшая подруга Макса");
        expect(cp).toContain("Поиск ключа в ЧасовойБашни");
        expect(cp).toContain("без резких скримеров");
        expect(cp).toContain("Решающая схватка на вершине");
      }
    }
  });

  it("prevents stale or duplicate blocks in notes across repeated concept edits, language switches (ru <-> en), and cleared sections", () => {
    const concept1 = validateExpandResponse(JSON.stringify({ concept: makeRawConcept("ПервойВерсии", "mystery") }));
    const concept2 = validateExpandResponse(JSON.stringify({ concept: makeRawConcept("ВторойВерсии", "adventure") }));

    // 1. Apply v1 in Russian alongside manual user notes
    const afterV1 = applyConceptSectionsToForm(
      { idea: "", genre: "drama", customGenre: "", characterCount: 2, notes: "Своя заметка автора" },
      concept1,
      [...CONCEPT_SECTION_KEYS],
      "ru",
    );
    expect(afterV1.notes).toContain("Своя заметка автора");
    expect(afterV1.notes.match(/\[Мир и сеттинг\]/g)).toHaveLength(1);

    // 2. Re-apply v2 in Russian -> zero stale v1 text, zero duplicate section headers
    const afterV2 = applyConceptSectionsToForm(afterV1, concept2, [...CONCEPT_SECTION_KEYS], "ru");
    expect(afterV2.notes).toContain("Своя заметка автора");
    expect(afterV2.notes).not.toContain("ПервойВерсии");
    expect(afterV2.notes).toContain("ВторойВерсии");
    expect(afterV2.notes.match(/\[Мир и сеттинг\]/g)).toHaveLength(1);
    expect(afterV2.notes.match(/\[Конфликт и загадка\]/g)).toHaveLength(1);
    expect(afterV2.notes.match(/\[Персонажи\]/g)).toHaveLength(1);
    expect(afterV2.notes.match(/\[Сюжетные линии\]/g)).toHaveLength(1);
    expect(afterV2.notes.match(/\[Стиль и пожелания\]/g)).toHaveLength(1);

    // 3. Switch language to English and re-apply -> replaces RU headings with EN headings (no mixed RU+EN duplicates!)
    const afterEn = applyConceptSectionsToForm(afterV2, concept2, [...CONCEPT_SECTION_KEYS], "en");
    expect(afterEn.notes).toContain("Своя заметка автора");
    expect(afterEn.notes).not.toContain("[Мир и сеттинг]");
    expect(afterEn.notes).not.toContain("[Персонажи]");
    expect(afterEn.notes.match(/\[World & Setting\]/g)).toHaveLength(1);
    expect(afterEn.notes.match(/\[Characters\]/g)).toHaveLength(1);

    // 4. Clear styleNotes & plotThreads and re-apply those sections -> removes stale blocks completely
    const clearedConcept: StoryConceptDraft = { ...concept2, styleNotes: "", plotThreads: [] };
    const afterClear = applyConceptSectionsToForm(afterEn, clearedConcept, ["style_notes", "plot_threads"], "en");
    expect(afterClear.notes).not.toContain("[Style & Guidelines]");
    expect(afterClear.notes).not.toContain("[Plot Threads]");
    expect(afterClear.notes).toContain("[World & Setting]");
    expect(afterClear.notes).toContain("Своя заметка автора");
  });
});
