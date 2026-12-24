// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ProjectScreen } from "../src/app/ProjectScreen";
import { AppProvider } from "../src/app/context";
import { ProjectRepository } from "../src/core/repository";
import { parsePublication, readBook } from "../src/core/youtube";
import { fakePlatform } from "./helpers/platform";
import { fixture, tempRoot } from "./helpers/nodeFs";

it("rejects incomplete answers and incompatible saved files", () => {
  expect(() => parsePublication('{"title":"Only"}')).toThrow();
  expect(() => readBook('{"version":2}')).toThrow();
});

it("project tab generates, protects edits, opens Edge with no media and persists both formats", async () => {
  const root = tempRoot();
  const p = fakePlatform(root);
  const open = vi.spyOn(p, "openExternalUrl");
  const { dir } = await new ProjectRepository(p.fs, root).create({
    name: "Test", format: "16:9", language: "en", scriptSource: "paste",
    scriptText: "The locked library opens at midnight. A secret ending.",
    characters: [{ name: "Sky", file: fixture("hero.png") }],
  });
  p.secretStore.set("gemini_api_key", "test");
  const answer = JSON.stringify({ title: "Midnight", tags: "#Roblox, library, Roblox", description: "A lock", thumbnail: "Sky at the door" });
  p.geminiAnswers.push("{}", answer, answer);
  const mount = () => render(<AppProvider platform={p} initialLang="ru"><ProjectScreen dir={dir} onBack={() => {}} /></AppProvider>);
  const view = mount();
  const enter = async () => fireEvent.click(await screen.findByRole("tab", { name: "YouTube" }));
  await enter();
  const generate = await screen.findByText("Создать с Gemini");
  fireEvent.click(generate);
  await screen.findByText(/Генерация не удалась/);
  fireEvent.click(generate);
  const title = await screen.findByDisplayValue("Midnight");
  expect(p.geminiCalls[0]!.prompt).toContain("Sky");
  expect(p.geminiCalls[0]!.prompt).not.toContain("secret ending");
  expect(screen.getByDisplayValue("Roblox, library")).toBeTruthy();
  fireEvent.change(title, { target: { value: "Manual" } });
  fireEvent.click(generate);
  await screen.findAllByText("Принять вариант");
  expect(screen.getByDisplayValue("Manual")).toBeTruthy();
  fireEvent.click(screen.getByText(/Скопировать промпт/));
  await waitFor(() => expect(open).toHaveBeenCalledWith(expect.stringMatching(/^https:\/\/aistudio.google.com\//), "Microsoft Edge"));
  expect(p.copiedTexts).toEqual(["Sky at the door"]);
  fireEvent.click(screen.getByText("Shorts 9:16"));
  fireEvent.change(screen.getByLabelText("Название"), { target: { value: "Short" } });
  await screen.findByText("Сохранено");
  view.unmount();
  mount();
  await enter();
  await screen.findByDisplayValue("Manual");
  fireEvent.click(screen.getByText("Shorts 9:16"));
  expect(screen.getByDisplayValue("Short")).toBeTruthy();
});
