// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it } from "vitest";
import { App } from "../src/app/App";
import { AppProvider } from "../src/app/context";
import { ProjectRepository } from "../src/core/repository";
import { fakePlatform } from "./helpers/platform";
import { fixture, tempRoot } from "./helpers/nodeFs";

function mount(p: ReturnType<typeof fakePlatform>) {
  return render(<AppProvider platform={p} initialLang="ru"><App /></AppProvider>);
}
const click = async (name: string | RegExp) => fireEvent.click((await screen.findAllByRole("button", { name }))[0]!);

it("explicitly imports Maya for a manual EN film without assigning a voice", async () => {
  const p = fakePlatform(tempRoot());
  p.settings.set("cast.v1", JSON.stringify([{name:"Maya",voice:{engine:"gemini",voiceName:"Kore",stylePrompt:""}}]));
  mount(p);
  await click(/Новый проект/);
  await click(/Применить шаблон/);
  await screen.findByText(/Maya · Kore доступен/);
  p.queue.push([fixture("hero.png")]);
  await click("Выбрать аватар Maya");
  await click("OK");
  fireEvent.change(screen.getByLabelText("Название проекта"), {target:{value:"Lantern"}});
  fireEvent.change(screen.getByLabelText("Текст истории"), {target:{value:"Maya: Hello!"}});
  await click("Создать проект");
  await screen.findByRole("tab", {name:"Сценарий"});
  const repo = new ProjectRepository(p.fs, p.projectsRoot);
  const dir = (await repo.list())[0]!.dir;
  expect((await repo.load(dir)).data).toMatchObject({language:"en",format:"16:9",characters:[{name:"Maya"}]});
  expect(await repo.loadAudioManifest(dir)).toBeNull();
  expect(p.ttsCalls).toHaveLength(0);
});

it("keeps an editable AI brief without a profile or any automatic requests", async () => {
  const p = fakePlatform(tempRoot());
  mount(p);
  await click("Создать с AI");
  fireEvent.change(screen.getByLabelText("Дополнительные пожелания (необязательно)"),{target:{value:"My notes"}});
  await click(/Применить шаблон/);
  await screen.findByText(/Профиля Maya · Kore нет/);
  expect((screen.getByLabelText("Дополнительные пожелания (необязательно)") as HTMLTextAreaElement).value).toContain("My notes\nMaya");
  await click("8 мин");
  expect(p.geminiCalls).toHaveLength(0);
});

it("leaves legacy projects alone until opted in and restores navigation including Shorts", async () => {
  const p = fakePlatform(tempRoot());
  const repo = new ProjectRepository(p.fs, p.projectsRoot);
  const {dir, data} = await repo.create({name:"Legacy",language:"ru",format:"16:9",scriptSource:"paste",scriptText:"A: Hi",characters:[]});
  const view = mount(p);
  await click("Legacy");
  const key = "guide.v1." + data.id;
  await screen.findByRole("tab",{name:"Сценарий"});
  expect(p.settings.get(key)).toBeNull();
  await click("Пошаговый режим");
  await click(/Далее · Персонажи/);
  await click(/Далее · Анализ/);
  fireEvent.click(screen.getByRole("tab",{name:"Видео"}));
  await click(/Далее · Shorts/);
  await waitFor(() => expect(p.settings.get(key)).toBe("shorts"));
  view.unmount();
  mount(p);
  await click("Legacy");
  await screen.findByText("7/8 · Shorts");
  await click("← Видео");
  await screen.findByText("6/8 · Видео");
  await click(/Далее · Shorts/);
  await click(/Далее · YouTube/);
  await click("Пошаговый режим");
  expect(p.settings.get(key)).toBe("");
  expect((await repo.load(dir)).data).toEqual(data);
  expect(p.geminiCalls).toHaveLength(0);
});
