// @vitest-environment jsdom
import { promises as fsp } from "node:fs";
import path from "node:path";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { App } from "../src/app/App";
import { AppProvider } from "../src/app/context";
import { GeminiError } from "../src/core/analysis/gemini";
import { generateStoryPlan, generateStoryScript } from "../src/core/generator/engine";
import { ProjectRepository } from "../src/core/repository";
import { nodeFs, tempRoot, fixture } from "./helpers/nodeFs";
import { fakePlatform, type FakePlatform } from "./helpers/platform";

function mount(p: FakePlatform, lang: "ru" | "en" = "ru") {
  return render(
    <AppProvider platform={p} initialLang={lang}>
      <App />
    </AppProvider>,
  );
}

const PLAN_JSON = JSON.stringify({
  title: "Тайный замок",
  synopsis: "Аня и Лена попадают в старинный замок.",
  characters: [
    { name: "Аня", aliases: [], role: "героиня", traits: "смелая", relationships: "подруга Лены", speechStyle: "живая" },
    { name: "Лена", aliases: [], role: "подруга", traits: "осторожная", relationships: "подруга Ани", speechStyle: "спокойная" },
  ],
  locations: [
    { name: "Зал", description: "высокие своды и факелы" },
    { name: "Башня", description: "винтовая лестница и окно" },
  ],
  scenes: [
    { index: 1, title: "Вход", location: "Зал", participants: ["Аня", "Лена"], summary: "Входят в зал", transition: "cut", targetDurationSec: 30 },
    { index: 2, title: "Шорох", location: "Зал", participants: ["Аня", "Лена"], summary: "Слышат шаги", transition: "cut", targetDurationSec: 30 },
    { index: 3, title: "Лестница", location: "Башня", participants: ["Аня", "Лена"], summary: "Поднимаются наверх", transition: "fade", targetDurationSec: 30 },
    { index: 4, title: "Развязка", location: "Башня", participants: ["Аня", "Лена"], summary: "Находят выход", transition: "fade", targetDurationSec: 30 },
  ],
});

const BATCH1_JSON = JSON.stringify({
  lines: [
    { kind: "dialogue", speaker: "Аня", text: "Какой огромный зал!", emotion: "surprised", intonation: "шёпотом", action: "оглядывается", location: "Зал", transition: "cut" },
    { kind: "dialogue", speaker: "Лена", text: "Мне здесь не по себе.", emotion: "scared", intonation: "тихо", action: "жмётся к стене", location: "Зал", transition: "cut" },
    { kind: "dialogue", speaker: "Аня", text: "Пошли наверх в башню.", emotion: "excited", intonation: "решительно", action: "указывает вверх", location: "Башня", transition: "fade" },
  ],
  stateUpdate: ["Подруги вошли в зал и поднялись в башню."],
});

const BATCH2_JSON = JSON.stringify({
  lines: [
    { kind: "dialogue", speaker: "Лена", text: "Смотри, вот выход наружу!", emotion: "happy", intonation: "радостно", action: "открывает дверь", location: "Башня", transition: "fade" },
  ],
  stateUpdate: ["Подруги нашли выход из башни."],
});

describe("UI: AI story generator (Stage B)", () => {
  it("shows missing API key notice and navigates to Settings", async () => {
    const user = userEvent.setup();
    const p = fakePlatform(tempRoot());
    mount(p, "ru");

    const createButtons = await screen.findAllByRole("button", { name: "Создать с AI" });
    await user.click(createButtons[0]!);

    expect(await screen.findByText(/нужен API-ключ Gemini/i)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Создать план истории" }) as HTMLButtonElement).disabled).toBe(true);

    await user.click(screen.getByRole("button", { name: "Открыть настройки" }));
    expect(await screen.findByText(/Gemini API/i)).toBeTruthy();
  });

  it("links the confirmed Maya image to an exact generated role and leaves TTS untouched", async () => {
    const p = fakePlatform(tempRoot());
    await p.secrets.set("gemini_api_key", "test-key");
    p.geminiAnswers.push(...[PLAN_JSON, BATCH1_JSON, BATCH2_JSON].map(raw => raw.replaceAll("Аня", "Maya")));
    const user = userEvent.setup();
    mount(p);
    await user.click((await screen.findAllByRole("button", { name: "Создать с AI" }))[0]!);
    await user.click(screen.getByText(/Применить шаблон/));
    p.queue.push([fixture("hero.png")]);
    await user.click(screen.getByText("Выбрать аватар Maya"));
    await user.click(await screen.findByText("OK"));
    await user.type(screen.getByLabelText("Идея истории"), "A locked room");
    await user.click(screen.getByRole("button", { name: "Создать план истории" }));
    await user.click(await screen.findByRole("button", { name: "Сгенерировать сценарий" }));
    await screen.findByRole("tab", { name: "Анализ" });
    const repo = new ProjectRepository(nodeFs, p.projectsRoot);
    const dir = (await repo.list())[0]!.dir;
    const { data } = await repo.load(dir);
    expect(data.characters[0]?.name).toBe("Maya");
    expect(p.geminiCalls.every(c => c.prompt.includes("seconds 1–3"))).toBe(true);
    expect((await repo.loadAnalysis(dir))?.characters.find(c => c.name === "Maya")?.imageCharacterId).toBe(data.characters[0]!.id);
    expect((await repo.loadStoryBible(dir))?.bible.params).toMatchObject({ language: "en", targetDurationSec: 360, format: "16:9" });
    expect(p.ttsCalls).toHaveLength(0);
  });

  it("runs full flow: setup -> editable Story Bible -> script generation -> opens normal project with synced sha256", async () => {
    const user = userEvent.setup();
    const p = fakePlatform(tempRoot());
    await p.secrets.set("gemini_api_key", "test-key");

    let calls = 0;
    p.gemini = {
      async generate() {
        calls++;
        if (calls === 1) return PLAN_JSON;
        if (calls === 2) return BATCH1_JSON;
        return BATCH2_JSON;
      },
    };

    mount(p, "ru");
    const createButtons = await screen.findAllByRole("button", { name: "Создать с AI" });
    await user.click(createButtons[0]!);

    await user.type(screen.getByLabelText("Идея истории"), "Две подруги исследуют тайный замок.");
    await user.click(screen.getByRole("button", { name: "Создать план истории" }));

    // Preview step: Story Bible is shown, script generation has NOT started automatically.
    const titleInput = (await screen.findByLabelText("Название истории")) as HTMLInputElement;
    expect(titleInput.value).toBe("Тайный замок");
    expect(calls).toBe(1);

    // Edit title before confirming.
    await user.clear(titleInput);
    await user.type(titleInput, "Замок тайн");

    await user.click(screen.getByRole("button", { name: "Сгенерировать сценарий" }));

    // ProjectScreen opens automatically once complete.
    const projectTitle = (await screen.findByLabelText("Название проекта")) as HTMLInputElement;
    expect(projectTitle.value).toBe("Замок тайн");
    expect(calls).toBe(3);

    // Verify synced SHA-256 and persistence across reopen.
    const repo = new ProjectRepository(nodeFs, p.projectsRoot);
    const listed = await repo.list();
    expect(listed).toHaveLength(1);
    const loaded = await repo.load(listed[0]!.dir);
    const analysis = await repo.loadAnalysis(listed[0]!.dir);
    const bibleState = await repo.loadStoryBible(listed[0]!.dir);

    expect(loaded.data.script.source).toBe("generated");
    expect(loaded.data.script.textSha256).toBe(analysis!.basedOnScriptSha256);
    expect(bibleState?.status).toBe("completed");
    expect(analysis!.lines).toHaveLength(4);
    expect(analysis!.characters.some((c) => c.kind === "narrator")).toBe(false);

    // Open Analysis tab and verify no stale banner and lines are shown.
    await user.click(screen.getByRole("tab", { name: "Анализ" }));
    expect(await screen.findByText(/Какой огромный зал!/i)).toBeTruthy();
    expect(screen.queryByText(/История изменилась/i)).toBeNull();
  });

  it("allows cancelling in-progress generation and keeps completed scenes saved", async () => {
    const user = userEvent.setup();
    const p = fakePlatform(tempRoot());
    await p.secrets.set("gemini_api_key", "test-key");

    let releaseBatch2!: () => void;
    let calls = 0;
    p.gemini = {
      async generate() {
        calls++;
        if (calls === 1) return PLAN_JSON;
        if (calls === 2) return BATCH1_JSON;
        await new Promise<void>((resolve) => {
          releaseBatch2 = resolve;
        });
        return BATCH2_JSON;
      },
    };

    mount(p, "ru");
    await user.click((await screen.findAllByRole("button", { name: "Создать с AI" }))[0]!);
    await user.type(screen.getByLabelText("Идея истории"), "Замок");
    await user.click(screen.getByRole("button", { name: "Создать план истории" }));
    await screen.findByLabelText("Название истории");
    await user.click(screen.getByRole("button", { name: "Сгенерировать сценарий" }));

    // Wait until batch 1 completes (3 of 4 scenes) and batch 2 is pending.
    await screen.findByText(/Готово 3 из 4 сцен/i);
    await user.click(screen.getByRole("button", { name: "Остановить" }));
    releaseBatch2();

    expect(await screen.findByText(/Генерация остановлена/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Продолжить" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Открыть проект" })).toBeTruthy();
  });

  it("shows resume banner in ProjectScreen after an interrupted generation and resumes only remaining scenes", async () => {
    const user = userEvent.setup();
    const p = fakePlatform(tempRoot());
    await p.secrets.set("gemini_api_key", "test-key");
    const repo = new ProjectRepository(nodeFs, p.projectsRoot);

    const bible = await generateStoryPlan({
      params: { idea: "Замок", genre: "fantasy", language: "ru", format: "16:9", targetDurationSec: 120, characterCount: 2 },
      transport: { async generate() { return PLAN_JSON; } },
    });
    const proj = await repo.create({
      name: bible.title,
      language: "ru",
      format: "16:9",
      scriptText: "",
      scriptSource: "generated",
      characters: [],
    });

    let seedCalls = 0;
    await expect(
      generateStoryScript({
        bible,
        transport: {
          async generate() {
            seedCalls++;
            if (seedCalls === 1) return BATCH1_JSON;
            throw new GeminiError("quota", "Quota reached", 429);
          },
        },
        onBatchComplete: async (s) => {
          await repo.saveGeneratedSnapshot(proj.dir, s.scriptText, s.analysis, s.state);
        },
        onInterrupted: async (s) => {
          await repo.saveGeneratedSnapshot(proj.dir, s.scriptText, s.analysis, s.state);
        },
      }),
    ).rejects.toThrow();

    let resumeCalls = 0;
    p.gemini = {
      async generate() {
        resumeCalls++;
        return BATCH2_JSON;
      },
    };

    mount(p, "ru");
    await user.click(await screen.findByRole("button", { name: "Тайный замок" }));

    // Resume banner appears with 3 of 4 scenes ready.
    expect(await screen.findByText(/Генерация не завершена — готово 3 из 4 сцен/i)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Продолжить" }));

    await waitFor(() => {
      expect(screen.queryByText(/Генерация не завершена|Продолжаем генерацию/i)).toBeNull();
    });
    expect(resumeCalls).toBe(1);

    const finalAnalysis = await repo.loadAnalysis(proj.dir);
    expect(finalAnalysis!.lines).toHaveLength(4);
    expect(finalAnalysis!.lines[0]!.text).toBe("Какой огромный зал!");
    expect(finalAnalysis!.lines[3]!.text).toBe("Смотри, вот выход наружу!");
  });

  it("safely reports damaged story-bible.json without overwriting project data", async () => {
    const user = userEvent.setup();
    const p = fakePlatform(tempRoot());
    const repo = new ProjectRepository(nodeFs, p.projectsRoot);
    const proj = await repo.create({
      name: "DamagedBible",
      language: "ru",
      format: "16:9",
      scriptText: "Аня: Привет!",
      scriptSource: "generated",
      characters: [],
    });
    await fsp.writeFile(path.join(proj.dir, "script/story-bible.json"), "{corrupt-json", "utf8");

    mount(p, "ru");
    await user.click(await screen.findByRole("button", { name: "DamagedBible" }));

    expect(await screen.findByText(/снимок Story Bible повреждён/i)).toBeTruthy();
    const loaded = await repo.load(proj.dir);
    expect(loaded.scriptText).toBe("Аня: Привет!");
  });
});
