import { promises as fsp } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../src/core/hash";
import { ProjectRepository, slugify } from "../src/core/repository";
import type { LoadedProject } from "../src/core/types";
import { fixture, nodeFs, tempRoot } from "./helpers/nodeFs";

let root: string;
let repo: ProjectRepository;
let tick: number;

beforeEach(() => {
  root = tempRoot();
  tick = 0;
  // Strictly increasing clock so ordering assertions are deterministic.
  repo = new ProjectRepository(nodeFs, root, { now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, ++tick)) });
});

async function make(name = "Story One"): Promise<LoadedProject> {
  return repo.create({
    name,
    language: "ru",
    format: "9:16",
    scriptText: "Алекс: Привет!\nМия: Привет!",
    scriptSource: "paste",
    characters: [{ name: "Алекс", file: fixture("hero.png") }],
  });
}

describe("project creation and reopening", () => {
  it("creates the full folder layout and project.json", async () => {
    const p = await make();
    for (const d of ["script", "characters/originals", "characters/cutouts", "backgrounds", "audio", "subtitles", "scenes", "renders", "cache"]) {
      expect((await fsp.stat(path.join(p.dir, d))).isDirectory(), d).toBe(true);
    }
    const meta = JSON.parse(await fsp.readFile(path.join(p.dir, "project.json"), "utf8"));
    expect(meta).toMatchObject({ name: "Story One", language: "ru", format: "9:16", status: "draft", schemaVersion: 1 });
    expect(meta.characters).toHaveLength(1);
  });

  it("closing and reopening loses nothing (Cyrillic text, settings, characters)", async () => {
    const created = await make("Моя история");
    const fresh = new ProjectRepository(nodeFs, root); // simulates an app restart
    const [summary] = await fresh.list();
    expect(summary).toMatchObject({ name: "Моя история", language: "ru", format: "9:16", characterCount: 1 });
    const loaded = await fresh.load(summary!.dir);
    expect(loaded.scriptText).toBe("Алекс: Привет!\nМия: Привет!");
    expect(loaded.data).toEqual(created.data);
    expect(loaded.recovered).toBe(false);
  });

  it("stores the original character image byte-for-byte", async () => {
    const src = fixture("hero.png");
    const p = await make();
    const stored = await fsp.readFile(path.join(p.dir, p.data.characters[0]!.image.file));
    expect(await sha256Hex(new Uint8Array(stored))).toBe(await sha256Hex(src.bytes));
    expect(p.data.characters[0]!.image.sha256).toBe(await sha256Hex(src.bytes));
  });

  it("keeps imported .docx unchanged next to the editable text", async () => {
    const docx = fixture("story-ru.docx");
    const p = await repo.create({
      name: "Docx", language: "ru", format: "16:9", scriptText: "text", scriptSource: "docx", scriptOriginal: docx, characters: [],
    });
    const kept = await fsp.readFile(path.join(p.dir, p.data.script.originalFile!));
    expect(await sha256Hex(new Uint8Array(kept))).toBe(await sha256Hex(docx.bytes));
  });

  it("does not create anything on disk if an image is invalid", async () => {
    await expect(
      repo.create({ name: "Bad", language: "en", format: "16:9", scriptText: "x", scriptSource: "paste", characters: [{ name: "a", file: fixture("fake.png") }] }),
    ).rejects.toMatchObject({ code: "unsupported_image" });
    expect(await repo.list()).toEqual([]);
  });

  it("lists newest first and skips foreign folders", async () => {
    await make("First");
    await make("Second");
    await fsp.mkdir(path.join(root, "random-folder"));
    expect((await repo.list()).map((s) => s.name)).toEqual(["Second", "First"]);
  });

  it("slugifies unicode names and falls back for symbols", () => {
    expect(slugify("Моя история!")).toBe("Моя_история");
    expect(slugify("???")).toBe("Project");
  });
});

describe("targeted edits", () => {
  it("saveScript changes only the script, hash and counters", async () => {
    const p = await make();
    const d = await repo.saveScript(p.dir, "Новый текст");
    expect(d.script.charCount).toBe(11);
    expect(d.script.textSha256).toBe(await sha256Hex("Новый текст"));
    expect(d.characters).toEqual(p.data.characters);
    expect((await repo.load(p.dir)).scriptText).toBe("Новый текст");
  });

  it("changing settings does not touch script or character files", async () => {
    const p = await make();
    const before = await fsp.readFile(path.join(p.dir, "script/story.txt"), "utf8");
    const d = await repo.updateSettings(p.dir, { format: "16:9", language: "en", name: "Renamed" });
    expect(d).toMatchObject({ format: "16:9", language: "en", name: "Renamed" });
    expect(await fsp.readFile(path.join(p.dir, "script/story.txt"), "utf8")).toBe(before);
    expect(d.characters).toEqual(p.data.characters);
  });

  it("renaming the project keeps its folder", async () => {
    const p = await make();
    await repo.updateSettings(p.dir, { name: "Другое имя" });
    const [s] = await repo.list();
    expect(s!.dir).toBe(p.dir);
    expect(s!.name).toBe("Другое имя");
  });

  it("replacing a character image keeps the old original on disk", async () => {
    const p = await make();
    const c = p.data.characters[0]!;
    const d = await repo.replaceCharacterImage(p.dir, c.id, fixture("hero.jpg"));
    const nc = d.characters[0]!;
    expect(nc.image.mime).toBe("image/jpeg");
    expect(nc.previousImages).toHaveLength(1);
    expect(nc.previousImages[0]!.file).toBe(c.image.file);
    expect(await nodeFs.exists(path.join(p.dir, c.image.file))).toBe(true);
    expect(await nodeFs.exists(path.join(p.dir, nc.image.file))).toBe(true);
  });

  it("replacing with the identical image is a no-op for history", async () => {
    const p = await make();
    const d = await repo.replaceCharacterImage(p.dir, p.data.characters[0]!.id, fixture("hero.png"));
    expect(d.characters[0]!.previousImages).toHaveLength(0);
  });

  it("removing a character keeps its image file", async () => {
    const p = await make();
    const c = p.data.characters[0]!;
    const d = await repo.removeCharacter(p.dir, c.id);
    expect(d.characters).toHaveLength(0);
    expect(await nodeFs.exists(path.join(p.dir, c.image.file))).toBe(true);
  });

  it("add and rename character", async () => {
    const p = await make();
    let d = await repo.addCharacter(p.dir, " Мия ", fixture("hero.webp"));
    expect(d.characters.map((c) => c.name)).toEqual(["Алекс", "Мия"]);
    d = await repo.renameCharacter(p.dir, d.characters[1]!.id, "Mia");
    expect(d.characters[1]!.name).toBe("Mia");
  });

  it("re-importing a script keeps the earlier imported original", async () => {
    const p = await repo.create({ name: "R", language: "en", format: "16:9", scriptText: "a", scriptSource: "docx", scriptOriginal: fixture("story-en.docx"), characters: [] });
    const first = p.data.script.originalFile!;
    const d = await repo.saveScript(p.dir, "b", { source: "docx", original: fixture("story-ru.docx") });
    expect(d.script.originalFile).not.toBe(first);
    expect(await nodeFs.exists(path.join(p.dir, first))).toBe(true);
    expect(await nodeFs.exists(path.join(p.dir, d.script.originalFile!))).toBe(true);
  });

  it("40 concurrent mixed writes end in a consistent state", async () => {
    const p = await make();
    const jobs: Promise<unknown>[] = [];
    for (let i = 0; i < 20; i++) {
      jobs.push(repo.saveScript(p.dir, `text ${i}`));
      jobs.push(repo.renameCharacter(p.dir, p.data.characters[0]!.id, `name ${i}`));
    }
    await Promise.all(jobs);
    const loaded = await repo.load(p.dir);
    expect(loaded.scriptText).toBe("text 19");
    expect(loaded.data.characters[0]!.name).toBe("name 19");
    expect(loaded.data.script.textSha256).toBe(await sha256Hex("text 19"));
  });
});

describe("crash safety", () => {
  it("restores project.json from the backup when it is damaged", async () => {
    const p = await make("Safe");
    await repo.saveScript(p.dir, "version 2"); // creates project.json.bak
    await fsp.writeFile(path.join(p.dir, "project.json"), "{ broken json");
    const loaded = await new ProjectRepository(nodeFs, root).load(p.dir);
    expect(loaded.recovered).toBe(true);
    expect(loaded.data.name).toBe("Safe");
    expect(loaded.data.characters).toHaveLength(1);
    // the damaged file is preserved for inspection, and project.json is valid again
    const files = await fsp.readdir(p.dir);
    expect(files.some((f) => f.startsWith("project.json.corrupt-"))).toBe(true);
    expect(JSON.parse(await fsp.readFile(path.join(p.dir, "project.json"), "utf8")).name).toBe("Safe");
  });

  it("a later save after recovery does not overwrite the good backup with garbage", async () => {
    const p = await make("Safe");
    await repo.saveScript(p.dir, "v2");
    await fsp.writeFile(path.join(p.dir, "project.json"), "garbage");
    await repo.load(p.dir);
    await repo.saveScript(p.dir, "v3");
    const bak = JSON.parse(await fsp.readFile(path.join(p.dir, "project.json.bak"), "utf8"));
    expect(bak.name).toBe("Safe");
  });

  it("recovers when project.json is missing but the backup exists", async () => {
    const p = await make();
    await repo.saveScript(p.dir, "x");
    await fsp.rm(path.join(p.dir, "project.json"));
    expect((await repo.load(p.dir)).recovered).toBe(true);
  });

  it("reports an error when both files are damaged", async () => {
    const p = await make();
    await repo.saveScript(p.dir, "x");
    await fsp.writeFile(path.join(p.dir, "project.json"), "bad");
    await fsp.writeFile(path.join(p.dir, "project.json.bak"), "bad");
    await expect(repo.load(p.dir)).rejects.toThrow();
  });

  it("refuses projects from a newer schema instead of corrupting them", async () => {
    const p = await make();
    const file = path.join(p.dir, "project.json");
    const meta = JSON.parse(await fsp.readFile(file, "utf8"));
    meta.schemaVersion = 99;
    await fsp.writeFile(file, JSON.stringify(meta));
    await expect(repo.load(p.dir)).rejects.toMatchObject({ code: "project_newer_version" });
    expect(JSON.parse(await fsp.readFile(file, "utf8")).schemaVersion).toBe(99);
  });

  it("leaves no .tmp files behind after saving", async () => {
    const p = await make();
    await repo.saveScript(p.dir, "abc");
    const all = [...(await fsp.readdir(p.dir)), ...(await fsp.readdir(path.join(p.dir, "script")))];
    expect(all.filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});
