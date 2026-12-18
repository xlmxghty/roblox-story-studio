// @vitest-environment jsdom
import { promises as fsp } from "node:fs";
import path from "node:path";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { App } from "../src/app/App";
import { AppProvider } from "../src/app/context";
import type { PickedFile } from "../src/core/types";
import type { Platform } from "../src/platform/types";
import { fakePlatform } from "./helpers/platform";
import { fixture, tempRoot } from "./helpers/nodeFs";

function makePlatform(root: string, queue: PickedFile[][]): Platform {
  const p = fakePlatform(root);
  p.queue = queue;
  return p;
}

function mount(platform: Platform, lang: "ru" | "en") {
  return render(
    <AppProvider platform={platform} initialLang={lang}>
      <App />
    </AppProvider>,
  );
}

vi.mock("../src/app/characterImage", async (original) => ({
  ...(await original<typeof import("../src/app/characterImage")>()),
  isTransparentPng: async () => true, // jsdom has no native image decoder
}));

describe("UI: full foundation flow (Russian interface)", () => {
  it("create project with DOCX + image, reopen it, edit text with autosave, add and replace characters", async () => {
    const root = tempRoot();
    const queue: PickedFile[][] = [];
    const platform = makePlatform(root, queue);
    const user = userEvent.setup();
    const view = mount(platform, "ru");

    // empty state
    expect(await screen.findByText("Проектов пока нет")).toBeTruthy();
    await user.click(screen.getAllByRole("button", { name: /Новый проект/ })[0]!);

    // validation messages
    await user.click(screen.getByRole("button", { name: "Создать проект" }));
    expect(screen.getByText("Введите название проекта.")).toBeTruthy();
    expect(screen.getByText(/Добавьте текст истории/)).toBeTruthy();

    // import a Russian .docx
    queue.push([fixture("story-ru.docx")]);
    await user.click(screen.getByRole("button", { name: /Импорт/ }));
    const script = (await screen.findByLabelText("Текст истории")) as HTMLTextAreaElement;
    await waitFor(() => expect(script.value).toContain("Алекс: Привет, Мия!"));
    expect((screen.getByLabelText("Название проекта") as HTMLInputElement).value).toBe("story-ru"); // filled from file name

    // vertical format + one valid and one invalid image
    await user.click(screen.getByRole("radio", { name: /Вертикальный/ }));
    queue.push([fixture("hero.png"), fixture("fake.png")]);
    await user.click(screen.getByRole("button", { name: "Добавить изображения" }));
    expect(await screen.findByText(/«fake.png» — неподдерживаемое изображение/)).toBeTruthy();
    expect(screen.getAllByLabelText("Имя персонажа")).toHaveLength(1);
    await user.clear(screen.getByLabelText("Название проекта"));
    await user.type(screen.getByLabelText("Название проекта"), "Урок");
    await user.click(screen.getByRole("button", { name: "Создать проект" }));

    // workspace opens, data on disk
    await screen.findByRole("tab", { name: /Сценарий/ });
    const textArea = (await screen.findByLabelText("Текст истории")) as HTMLTextAreaElement;
    expect(textArea.value).toContain("Куда ты идёшь?");
    const dirs = await fsp.readdir(root);
    expect(dirs).toHaveLength(1);
    const meta = JSON.parse(await fsp.readFile(path.join(root, dirs[0]!, "project.json"), "utf8"));
    expect(meta).toMatchObject({ name: "Урок", format: "9:16", language: "ru" });
    expect(meta.script.source).toBe("docx");

    // autosave of an edit
    await user.type(textArea, " Конец.");
    await waitFor(async () => {
      expect(await fsp.readFile(path.join(root, dirs[0]!, "script/story.txt"), "utf8")).toMatch(/Конец\.$/);
    });
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Сохранено"));

    // characters tab: add, rename, replace
    await user.click(screen.getByRole("tab", { name: /Персонажи/ }));
    queue.push([fixture("hero.webp")]);
    await user.click(screen.getByRole("button", { name: /Добавить изображения/ }));
    await waitFor(() => expect(screen.getAllByLabelText("Имя персонажа")).toHaveLength(2));
    const second = screen.getAllByLabelText("Имя персонажа")[1]!;
    await user.clear(second);
    await user.type(second, "Мия");
    await user.tab();
    await waitFor(async () => {
      const m = JSON.parse(await fsp.readFile(path.join(root, dirs[0]!, "project.json"), "utf8"));
      expect(m.characters[1].name).toBe("Мия");
    });
    queue.push([fixture("hero.jpg")]);
    await user.click(screen.getAllByRole("button", { name: "Заменить изображение" })[0]!);
    await screen.findByText(/Прежних оригиналов на диске: 1/);
    queue.push([fixture("hero.jpg")], [fixture("hero.png")]);
    const importButton = screen.getAllByRole("button", { name: "Загрузить прозрачный PNG" })[0]!;
    await user.click(importButton);
    await screen.findByText(/Выберите PNG/);
    await user.click(importButton);
    await screen.findByRole("button", { name: "Вернуть оригинал" });
    // remove with confirmation keeps the file
    await user.click(screen.getAllByRole("button", { name: "Убрать" })[1]!);
    await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "OK" }));
    await waitFor(() => expect(screen.getAllByLabelText("Имя персонажа")).toHaveLength(1));
    expect(await fsp.readdir(path.join(root, dirs[0]!, "characters/originals"))).toHaveLength(3);

    // back to list shows the project; reopen after "restart"
    await user.click(screen.getByRole("button", { name: /← Проекты/ }));
    expect(await screen.findByRole("button", { name: "Урок" })).toBeTruthy();
    view.unmount();

    const again = mount(makePlatform(root, []), "ru");
    await user.click(await screen.findByRole("button", { name: "Урок" }));
    await screen.findByRole("tab", { name: /Сценарий/ });
    const reopened = (await screen.findByLabelText("Текст истории")) as HTMLTextAreaElement;
    expect(reopened.value).toMatch(/Конец\.$/);
    await user.click(screen.getByRole("tab", { name: /Персонажи/ }));
    await user.click(await screen.findByRole("button", { name: "Вернуть оригинал" }));
    await waitFor(() => expect(screen.queryByText("Вернуть оригинал")).toBeNull());
    again.unmount();
  });

  it("English interface works and project language can differ from the UI language", async () => {
    const root = tempRoot();
    const user = userEvent.setup();
    mount(makePlatform(root, []), "en");
    await user.click((await screen.findAllByRole("button", { name: /New project/ }))[0]!);
    await user.type(screen.getByLabelText("Project name"), "Story");
    await user.click(screen.getByRole("radio", { name: "Русский" }));
    await user.type(screen.getByLabelText("Story text"), "Алекс: Привет!");
    await user.click(screen.getByRole("button", { name: "Create project" }));
    await screen.findByRole("tab", { name: /Characters/ });
    const dir = (await fsp.readdir(root))[0]!;
    const meta = JSON.parse(await fsp.readFile(path.join(root, dir, "project.json"), "utf8"));
    expect(meta).toMatchObject({ language: "ru", format: "16:9" });
  });
});
