// @vitest-environment jsdom
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { App } from "../src/app/App";
import { AppProvider } from "../src/app/context";
import { GeminiError } from "../src/core/analysis/gemini";
import { tempRoot } from "./helpers/nodeFs";
import { fakePlatform, type FakePlatform } from "./helpers/platform";

function mount(p: FakePlatform, lang: "ru" | "en" = "ru") {
  return render(
    <AppProvider platform={p} initialLang={lang}>
      <App />
    </AppProvider>,
  );
}

function makeConceptJson(tag: string, genre = "mystery") {
  return {
    titleOptions: [`Тайна ${tag}`, `Шифр ${tag}`, `Последний час ${tag}`],
    coreIdea: `Главная идея про ${tag}.`,
    premise: `Подробная завязка в ${tag} с неожиданной находкой.`,
    genre,
    subgenres: ["мистика", "детектив"],
    targetAudience: "Подростки 11–16 лет",
    settingPlaceTime: `Школа ${tag}, вечер пятницы`,
    worldDescription: `Стилизованный кампус Roblox в ${tag}.`,
    centralConflict: `Успеть остановить таймер ${tag}.`,
    centralMystery: `Кто запер главный зал ${tag}?`,
    mainCharacterCount: 2,
    supportingCharacterCount: 2,
    characters: [
      { name: "Арина", role: "main", description: "Лидер", motivation: "Спасти класс", relationships: "Друг Макса" },
      { name: "Макс", role: "main", description: "Техник", motivation: "Найти код", relationships: "Друг Арины" },
      { name: "Директор", role: "supporting", description: "Строгий", motivation: "Скрыть архив", relationships: "Подозрителен" },
      { name: "Лиза", role: "supporting", description: "Свидетель", motivation: "Узнать правду", relationships: "Одноклассница" },
    ],
    plotThreads: [`Загадка ключа ${tag}`, "Тайна старого директора"],
    styleNotes: "Быстрый ритм, интрига в каждой сцене.",
  };
}

describe("UI: V5 — Gemini Story Concept Assistant inside GenerateStoryScreen", () => {
  it("supports Mode 1 (3 concepts -> switch option -> edit -> selective apply & regenerate), cancel, and discard in Russian UI", async () => {
    const user = userEvent.setup();
    const p = fakePlatform(tempRoot());
    await p.secrets.set("gemini_api_key", "test-key");

    let calls = 0;
    p.gemini = {
      async generate() {
        calls++;
        return JSON.stringify({
          concepts: [
            makeConceptJson("Башни", "mystery"),
            makeConceptJson("Острова", "adventure"),
            makeConceptJson("Подземелья", "horror"),
          ],
        });
      },
    };

    mount(p, "ru");
    await user.click((await screen.findAllByRole("button", { name: "Создать с AI" }))[0]!);

    const panel = await screen.findByTestId("concept-assistant-panel");
    expect(within(panel).getByText("Gemini — помощник по созданию истории")).toBeTruthy();

    // User already typed a custom idea before opening assistant
    const ideaInput = screen.getByLabelText("Идея истории") as HTMLTextAreaElement;
    await user.type(ideaInput, "Моя прежняя идея");

    // Run Mode 1: From Scratch
    await user.click(within(panel).getByTestId("concept-mode-from_scratch"));
    const preview = await within(panel).findByTestId("concept-preview-panel");
    expect(calls).toBe(1);

    // Switch to Option 2 ("Острова" / adventure)
    await user.click(within(preview).getByTestId("concept-option-1"));
    const coreInput = within(preview).getByLabelText("Основная идея") as HTMLTextAreaElement;
    expect(coreInput.value).toContain("Острова");

    // Edit core idea directly in preview
    await user.clear(coreInput);
    await user.type(coreInput, "Отредактированная идея Острова");

    // Apply ONLY Genre & Subgenres section -> original user Idea MUST NOT change!
    const genreSection = within(preview).getByTestId("concept-section-genre_subgenres");
    await user.click(within(genreSection).getByRole("button", { name: "Применить раздел" }));
    expect(ideaInput.value).toBe("Моя прежняя идея");
    expect((screen.getByLabelText("Жанр") as HTMLSelectElement).value).toBe("adventure");

    // Now apply full concept -> populates idea, characters count (4), and structured notes!
    await user.click(within(preview).getByRole("button", { name: "Применить всю концепцию" }));
    expect(ideaInput.value).toContain("Отредактированная идея Острова");
    expect((screen.getByLabelText("Количество персонажей") as HTMLInputElement).value).toBe("4");
    expect((screen.getByLabelText("Дополнительные пожелания (необязательно)") as HTMLTextAreaElement).value).toContain(
      "[Конфликт и загадка]",
    );

    // Regenerate triggers a second Gemini call while preserving current form inputs
    await user.click(within(preview).getByRole("button", { name: "Сгенерировать заново" }));
    expect(calls).toBe(2);

    // Discard closes preview cleanly without erasing form inputs
    await user.click(within(preview).getByRole("button", { name: "Отказаться" }));
    expect(within(panel).queryByTestId("concept-preview-panel")).toBeNull();
    expect(ideaInput.value).toContain("Отредактированная идея Острова");
  });

  it("supports Mode 3 (Improve my settings) critique without auto-mutating fields, preserves user input on Gemini quota error, and works in English UI", async () => {
    const user = userEvent.setup();
    const p = fakePlatform(tempRoot());
    await p.secrets.set("gemini_api_key", "test-key");

    let attempt = 0;
    p.gemini = {
      async generate() {
        attempt++;
        if (attempt === 1) {
          throw new GeminiError("quota", "429 quota exceeded", 429);
        }
        return JSON.stringify({
          critique: {
            weaknesses: ["Stakes feel too mild in Act 2."],
            contradictions: [],
            genreAlignmentNote: "Mystery fits the premise better than comedy.",
            characterConflictLogicNote: "Give Max a hidden motive.",
            intrigueBoostSuggestions: ["Add a countdown clock."],
            summary: "Strong seed; sharpen the central mystery.",
          },
          concept: makeConceptJson("Tower", "mystery"),
        });
      },
    };

    mount(p, "en");
    await user.click((await screen.findAllByRole("button", { name: "Create with AI" }))[0]!);

    const ideaInput = screen.getByLabelText("Story idea") as HTMLTextAreaElement;
    await user.type(ideaInput, "Original user mystery premise");

    const panel = await screen.findByTestId("concept-assistant-panel");
    expect(within(panel).getByText("Gemini — Story Concept Assistant")).toBeTruthy();

    // First click hits 429 quota error -> shows clear quota message + Retry, keeps user's idea 100% intact!
    await user.click(within(panel).getByTestId("concept-mode-improve_settings"));
    const errBox = await within(panel).findByTestId("concept-assistant-error");
    expect(within(errBox).getByText(/quota exceeded/i)).toBeTruthy();
    expect(ideaInput.value).toBe("Original user mystery premise");

    // Click Retry -> opens critique + preview WITHOUT auto-modifying user's form field yet!
    await user.click(within(errBox).getByRole("button", { name: "Retry" }));
    const critique = await within(panel).findByTestId("concept-critique-panel");
    expect(within(critique).getByText(/Stakes feel too mild/i)).toBeTruthy();
    expect(ideaInput.value).toBe("Original user mystery premise");
  });

  it("supports canceling an in-flight assistant request without losing user inputs and keeps manual flow working without assistant", async () => {
    const user = userEvent.setup();
    const p = fakePlatform(tempRoot());
    await p.secrets.set("gemini_api_key", "test-key");

    let release!: () => void;
    p.gemini = {
      async generate() {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return JSON.stringify({ concepts: [makeConceptJson("Late")] });
      },
    };

    mount(p, "ru");
    await user.click((await screen.findAllByRole("button", { name: "Создать с AI" }))[0]!);

    const ideaInput = screen.getByLabelText("Идея истории") as HTMLTextAreaElement;
    await user.type(ideaInput, "Ручной ввод без помощника");

    const panel = await screen.findByTestId("concept-assistant-panel");
    await user.click(within(panel).getByTestId("concept-mode-expand_idea"));

    const stopBtn = await within(panel).findByRole("button", { name: "Остановить подбор" });
    await user.click(stopBtn);
    release();

    // No preview opened, no error shown, user's manual idea 100% preserved, normal plan button still enabled!
    expect(within(panel).queryByTestId("concept-preview-panel")).toBeNull();
    expect(ideaInput.value).toBe("Ручной ввод без помощника");
    expect((screen.getByRole("button", { name: "Создать план истории" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("transfers the full applied concept from GenerateStoryScreen into the 20-minute Long Story plan prompt without loss", async () => {
    const user = userEvent.setup();
    const p = fakePlatform(tempRoot());
    await p.secrets.set("gemini_api_key", "test-key");

    const capturedPrompts: string[] = [];
    let callIdx = 0;
    p.gemini = {
      async generate(req) {
        capturedPrompts.push(req.prompt);
        callIdx++;
        if (callIdx === 1) {
          return JSON.stringify({ concepts: [makeConceptJson("Академии", "mystery")] });
        }
        return JSON.stringify({
          title: "Тайна Академии",
          synopsis: "Синопсис",
          worldDescription: "Кампус Академии",
          centralConflict: "Остановить таймер",
          climaxSummary: "Кульминация",
          resolutionSummary: "Финал",
          characters: [
            {
              name: "Арина",
              aliases: [],
              role: "лидер",
              traits: "смелая",
              motivation: "Спасти класс",
              relationships: "Друг Макса",
              secrets: "Знает код",
              knownInfo: "Видела ключ",
              currentGoal: "Открыть зал",
              speechStyle: "быстрая",
            },
          ],
          locations: [{ name: "Зал", description: "Школьный зал" }],
          initialItems: [],
          chapters: [1, 2, 3, 4].map((idx) => ({
            index: idx,
            title: `Глава ${idx}`,
            summary: `План ${idx}`,
            keyEvents: [`Событие ${idx}`],
            conflictFocus: `Конфликт ${idx}`,
            newPlotProgress: `Прогресс ${idx}`,
            scenes: [{ title: `Сцена ${idx}`, location: "Зал", participants: ["Арина"], summary: "Цель", transition: "fade" }],
          })),
        });
      },
    };

    mount(p, "ru");
    await user.click((await screen.findAllByRole("button", { name: "Создать с AI" }))[0]!);
    await user.click(screen.getByTestId("mode-long_20m"));

    const panel = await screen.findByTestId("concept-assistant-panel");
    await user.click(within(panel).getByTestId("concept-mode-from_scratch"));
    const preview = await within(panel).findByTestId("concept-preview-panel");
    await user.click(within(preview).getByRole("button", { name: "Применить всю концепцию" }));

    // Trigger real Phase 1 long-story plan generation from GenerateStoryScreen
    await user.click(screen.getByRole("button", { name: "Создать план истории" }));
    expect(await screen.findByTestId("long-plan-overview")).toBeTruthy();

    expect(capturedPrompts).toHaveLength(2);
    const planPrompt = capturedPrompts[1]!;
    expect(planPrompt).toContain("Подробная завязка в Академии");
    expect(planPrompt).toContain("Школа Академии, вечер пятницы");
    expect(planPrompt).toContain("Стилизованный кампус Roblox в Академии");
    expect(planPrompt).toContain("Успеть остановить таймер Академии");
    expect(planPrompt).toContain("Кто запер главный зал Академии?");
    expect(planPrompt).toContain("Спасти класс");
    expect(planPrompt).toContain("Друг Макса");
    expect(planPrompt).toContain("Загадка ключа Академии");
    expect(planPrompt).toContain("Быстрый ритм, интрига в каждой сцене.");
    expect(planPrompt).toContain("Genre: mystery (мистика, детектив");
    expect(planPrompt).toContain("Long Story 20 minutes (4 chapters)");
  });
});
