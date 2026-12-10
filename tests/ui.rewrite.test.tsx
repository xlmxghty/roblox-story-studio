// @vitest-environment jsdom
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { App } from "../src/app/App";
import { AppProvider } from "../src/app/context";
import { generateStoryPlan, generateStoryScript } from "../src/core/generator/engine";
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

const PLAN_JSON = JSON.stringify({
  title: "Школьный ключ",
  synopsis: "Аня и Лена ищут ключ.",
  characters: [
    { name: "Аня", aliases: [], role: "героиня", traits: "смелая", relationships: "подруга", speechStyle: "живая" },
    { name: "Лена", aliases: [], role: "подруга", traits: "спокойная", relationships: "подруга", speechStyle: "ровная" },
  ],
  locations: [
    { name: "Коридор", description: "школьный коридор" },
    { name: "Зал", description: "актовый зал" },
  ],
  scenes: [
    { index: 1, title: "Поиск", location: "Коридор", participants: ["Аня", "Лена"], summary: "Ищут ключ", transition: "cut", targetDurationSec: 30 },
    { index: 2, title: "Финал", location: "Зал", participants: ["Аня", "Лена"], summary: "Находят ключ", transition: "fade", targetDurationSec: 30 },
  ],
});

const SCRIPT_JSON = JSON.stringify({
  lines: [
    { kind: "dialogue", speaker: "Аня", text: "Где же ключ?", emotion: "surprised", intonation: "", action: "", location: "Коридор", transition: "cut" },
    { kind: "dialogue", speaker: "Лена", text: "Ищем у шкафчиков.", emotion: "neutral", intonation: "", action: "", location: "Коридор", transition: "cut" },
    { kind: "dialogue", speaker: "Аня", text: "Мы успели!", emotion: "happy", intonation: "", action: "", location: "Зал", transition: "fade" },
  ],
  stateUpdate: ["Подруги нашли ключ."],
});

async function seedProject(p: FakePlatform) {
  const repo = new ProjectRepository(nodeFs, p.projectsRoot);
  const bible = await generateStoryPlan({
    params: { idea: "Ключ", genre: "mystery", language: "ru", format: "16:9", targetDurationSec: 60, characterCount: 2 },
    transport: { async generate() { return PLAN_JSON; } },
  });
  const gen = await generateStoryScript({
    bible,
    scenesPerBatch: 2,
    transport: { async generate() { return SCRIPT_JSON; } },
  });
  const proj = await repo.create({
    name: bible.title,
    language: "ru",
    format: "16:9",
    scriptText: gen.scriptText,
    scriptSource: "generated",
    characters: [],
  });
  await repo.saveGeneratedSnapshot(proj.dir, gen.scriptText, gen.analysis, gen.state);
  return { repo, proj };
}

describe("UI: Stage C AI scene & line editing", () => {
  it("warns on edited AI line (with origin still 'ai') and supports Cancel, Keep my changes, and Replace", async () => {
    const user = userEvent.setup();
    const p = fakePlatform(tempRoot());
    await p.secrets.set("gemini_api_key", "test-key");
    const { repo, proj } = await seedProject(p);

    p.gemini = {
      async generate() {
        return JSON.stringify({
          lines: [
            { kind: "dialogue", speaker: "Лена", text: "Заглянем под скамейку.", emotion: "thoughtful", intonation: "", action: "", location: "Коридор", transition: "cut" },
          ],
          stateUpdate: [],
        });
      },
    };

    mount(p, "ru");
    await user.click(await screen.findByRole("button", { name: "Школьный ключ" }));
    await user.click(await screen.findByRole("tab", { name: "Анализ" }));

    // Edit first AI line directly in the textarea (AnalysisTab keeps origin === "ai"!).
    const lineTextareas = await screen.findAllByLabelText("Реплики", { selector: "textarea" });
    await user.clear(lineTextareas[0]!);
    await user.type(lineTextareas[0]!, "Моя ручная реплика!");

    // Click "Переписать сцену" (primary button inside SceneAiControls).
    const rewriteButtons = screen.getAllByRole("button", { name: "Переписать сцену" });
    await user.click(rewriteButtons[rewriteButtons.length - 1]!);

    // Warning appears with all 3 choices.
    expect(await screen.findByText(/Обнаружены ручные изменения/i)).toBeTruthy();

    // 1) Cancel does nothing.
    await user.click(screen.getByRole("button", { name: "Отмена" }));
    expect(screen.queryByText(/Обнаружены ручные изменения/i)).toBeNull();

    // 2) Keep my changes preserves the edited line and replaces only the unmodified AI line.
    await user.click(rewriteButtons[rewriteButtons.length - 1]!);
    await screen.findByText(/Обнаружены ручные изменения/i);
    await user.click(screen.getByRole("button", { name: "Сохранить мои изменения" }));

    await waitFor(() => {
      expect(screen.getByText(/Изменения применены и сохранены/i)).toBeTruthy();
    });
    const saved = await repo.loadAnalysis(proj.dir);
    expect(saved!.lines[0]!.text).toBe("Моя ручная реплика!");
    expect(saved!.lines[1]!.text).toBe("Заглянем под скамейку.");
    const loaded = await repo.load(proj.dir);
    expect(loaded.data.script.textSha256).toBe(saved!.basedOnScriptSha256);
  });

  it("shows affected scenes before rewriting ending and supports rewriting a single line", async () => {
    const user = userEvent.setup();
    const p = fakePlatform(tempRoot());
    await p.secrets.set("gemini_api_key", "test-key");
    const { repo, proj } = await seedProject(p);

    let call = 0;
    p.gemini = {
      async generate() {
        call++;
        if (call === 1) {
          return JSON.stringify({
            speaker: "Аня",
            text: "Мы всё-таки успели на концерт!",
            emotion: "excited",
            intonation: "радостно",
            action: "",
          });
        }
        return JSON.stringify({
          lines: [
            { kind: "dialogue", speaker: "Лена", text: "Новый загадочный финал.", emotion: "thoughtful", intonation: "", action: "", location: "Зал", transition: "fade" },
          ],
          stateUpdate: ["Финал изменён."],
        });
      },
    };

    mount(p, "ru");
    await user.click(await screen.findByRole("button", { name: "Школьный ключ" }));
    await user.click(await screen.findByRole("tab", { name: "Анализ" }));

    // Single line rewrite on line #3 ("Мы успели!").
    const lineAiButtons = await screen.findAllByRole("button", { name: "Переписать с AI" });
    await user.click(lineAiButtons[2]!);
    await user.click(screen.getByRole("button", { name: "Переписать реплику" }));

    await waitFor(async () => {
      const a = await repo.loadAnalysis(proj.dir);
      expect(a!.lines[2]!.text).toBe("Мы всё-таки успели на концерт!");
    });

    // Switch to "Изменить концовку" -> shows affected scenes list.
    await user.click(screen.getByRole("radio", { name: "Изменить концовку" }));
    expect(screen.getByText(/Будут затронуты сцены: #2/i)).toBeTruthy();

    const endingBtns = screen.getAllByRole("button", { name: "Изменить концовку" });
    await user.click(endingBtns[endingBtns.length - 1]!);

    await waitFor(async () => {
      const a = await repo.loadAnalysis(proj.dir);
      expect(a!.lines[2]!.text).toBe("Новый загадочный финал.");
    });
  });
});
