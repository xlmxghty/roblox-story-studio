// @vitest-environment jsdom
import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it } from "vitest";
import { ProjectScreen } from "../src/app/ProjectScreen";
import { AppProvider } from "../src/app/context";
import { AnalysisBuilder } from "../src/core/analysis/builder";
import { checkProject, defaultMoviePath } from "../src/core/projectCheck";
import { ProjectRepository } from "../src/core/repository";
import { join, writeText } from "../src/core/fs";
import { emptyBook } from "../src/core/youtube";
import { fakePlatform } from "./helpers/platform";
import { tempRoot } from "./helpers/nodeFs";

async function setup() {
  const p = fakePlatform(tempRoot());
  const repo = new ProjectRepository(p.fs, p.projectsRoot);
  const { dir, data } = await repo.create({ name: "Pilot", language: "en", format: "16:9",
    scriptText: "Sky: Wait!\nSky: Look!", scriptSource: "paste", characters: [] });
  const b = new AnalysisBuilder("en");
  const sky = b.character("Sky");
  b.setLocation("Pier");
  for (const text of ["Wait!", "Look!", "Unused"]) {
    b.line({ kind: "dialogue", speakerId: sky.id, text, emotion: "neutral", intonation: "", origin: "ai" });
  }
  const a = b.build({ method: "gemini-generated", scriptSha256: data.script.textSha256, now: new Date().toISOString() });
  a.lines[1]!.sceneBreak = true;
  a.lines[2]!.included = false;
  await repo.saveAnalysis(dir, a);
  return { p, repo, dir, data };
}

it("opens the next manual step from the project without starting a provider", async () => {
  const { p, dir } = await setup();
  render(<AppProvider platform={p} initialLang="ru"><ProjectScreen dir={dir} onBack={() => {}} /></AppProvider>);
  fireEvent.click(await screen.findByRole("button", { name: /Проверка проекта/ }));
  const check = within(screen.getByTestId("project-check"));
  await check.findByText(/Сцен: 2 · локаций: 1/);
  expect(check.getByText(/Импортируйте фоны · Pier/)).toBeTruthy();
  expect(check.getByText(/Выберите голоса · Sky/)).toBeTruthy();
  expect(check.getByText(/0\/2/)).toBeTruthy();
  fireEvent.click(check.getByText(/Добавьте аватары · Sky/));
  expect(screen.getByRole("button", { name: /Добавить изображения/ })).toBeTruthy();
  expect(p.geminiCalls).toHaveLength(0);
  expect(p.ttsCalls).toHaveLength(0);
});

it("checks only the current format, distinguishes invalid drafts and flags changed scripts", async () => {
  const { p, dir, repo, data } = await setup();
  const path = join(dir, "script/youtube.json");
  const book = emptyBook();
  book["16:9"].title = "One";
  book["9:16"].tags = "Short";
  await writeText(p.fs, path, JSON.stringify(book));
  expect(await checkProject(repo, p.fs, dir, data)).toMatchObject({ metadata: 1, movie: false, outdated: false });
  await writeText(p.fs, path, "invalid");
  await writeText(p.fs, defaultMoviePath(dir, data), "placeholder");
  const changed = await repo.saveScript(dir, "New script");
  expect(await checkProject(repo, p.fs, dir, changed)).toMatchObject({ metadata: -1, movie: true, outdated: true, exportInfo: { state: "unknown" } });
  expect(await p.fs.readBytes(path)).toHaveLength(7);
});

it("omits disabled close framing from both legacy export fingerprints", async () => {
  const {movieInputs, shortInputs} = await import("../src/core/video/movieStamp");
  const {data,repo,dir} = await setup();
  const analysis = await repo.loadAnalysis(dir);
  const original = await movieInputs(data,analysis,null,null);
  const off = await movieInputs({...data,closeFraming:false},analysis,null,null);
  expect(original).toBe(off);
  const timeline = {scenes:[]} as unknown as import("../src/core/video/types").VideoTimeline;
  expect(await shortInputs(original,timeline,"bottom_center","standard")).toBe(await shortInputs(off,timeline,"bottom_center","standard"));
});
