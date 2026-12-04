import { promises as fsp } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { analyzeLocal } from "../src/core/analysis/local";
import { ProjectRepository } from "../src/core/repository";
import { fixture, nodeFs, tempRoot } from "./helpers/nodeFs";

async function setup() {
  const repo = new ProjectRepository(nodeFs, tempRoot());
  const p = await repo.create({ name: "A", language: "en", format: "16:9", scriptText: "Alex: Hi!\nMia: Hello!", scriptSource: "paste", characters: [{ name: "Alex", file: fixture("hero.png") }] });
  const analysis = analyzeLocal({ text: p.scriptText, language: "en", scriptSha256: p.data.script.textSha256, projectCharacters: p.data.characters.map((c) => ({ id: c.id, name: c.name })) });
  return { repo, p, analysis };
}

describe("analysis storage", () => {
  it("save, summary in project.json, status, reload after restart", async () => {
    const { repo, p, analysis } = await setup();
    const d = await repo.saveAnalysis(p.dir, structuredClone(analysis));
    expect(d.status).toBe("analyzed");
    expect(d.analysis).toMatchObject({ method: "rules-a", lineCount: 2, needsReviewCount: 0, file: "script/analysis.json" });
    const again = await new ProjectRepository(nodeFs, repo.root).loadAnalysis(p.dir);
    expect(again?.lines.map((l) => l.text)).toEqual(["Hi!", "Hello!"]);
    expect(again?.characters.find((c) => c.name === "Alex")!.imageCharacterId).toBe(p.data.characters[0]!.id);
  });

  it("does not touch the script, characters or their files", async () => {
    const { repo, p, analysis } = await setup();
    const before = await fsp.readFile(path.join(p.dir, "script/story.txt"), "utf8");
    const d = await repo.saveAnalysis(p.dir, structuredClone(analysis));
    expect(await fsp.readFile(path.join(p.dir, "script/story.txt"), "utf8")).toBe(before);
    expect(d.characters).toEqual(p.data.characters);
    expect(d.script.textSha256).toBe(p.data.script.textSha256);
  });

  it("falls back to the backup if analysis.json is damaged", async () => {
    const { repo, p, analysis } = await setup();
    await repo.saveAnalysis(p.dir, structuredClone(analysis));
    analysis.lines[0]!.text = "Edited";
    await repo.saveAnalysis(p.dir, structuredClone(analysis)); // creates .bak with the first version
    await fsp.writeFile(path.join(p.dir, "script/analysis.json"), "{broken");
    const loaded = await repo.loadAnalysis(p.dir);
    expect(loaded?.lines[0]!.text).toBe("Hi!");
  });

  it("returns null when nothing was analysed", async () => {
    const { repo, p } = await setup();
    expect(await repo.loadAnalysis(p.dir)).toBeNull();
  });

  it("an older project.json without the analysis field still loads", async () => {
    const { repo, p } = await setup();
    const meta = JSON.parse(await fsp.readFile(path.join(p.dir, "project.json"), "utf8"));
    expect(meta.analysis).toBeUndefined();
    expect((await repo.load(p.dir)).data.analysis).toBeUndefined();
  });
});
