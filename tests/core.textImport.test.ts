import { describe, expect, it } from "vitest";
import { importScriptFile } from "../src/core/textImport";
import { fixture } from "./helpers/nodeFs";

describe("script import", () => {
  it("reads UTF-8 Russian .txt", async () => {
    const f = fixture("story-ru-utf8.txt");
    const r = await importScriptFile(f.name, f.bytes);
    expect(r.source).toBe("txt");
    expect(r.text).toBe("Алекс: Привет, Мия!\nМия: Привет, Алекс!");
  });
  it("reads Windows-1251 Russian .txt and normalizes CRLF", async () => {
    const f = fixture("story-ru-cp1251.txt");
    const r = await importScriptFile(f.name, f.bytes);
    expect(r.text).toBe("Алекс: Привет, Мия!\nМия: Привет, Алекс!");
  });
  it("strips UTF-8 BOM", async () => {
    const f = fixture("story-en-bom.txt");
    expect((await importScriptFile(f.name, f.bytes)).text).toBe("Alex: Hi!\nMia: Hello!");
  });
  it("reads UTF-16 with BOM", async () => {
    const f = fixture("story-ru-utf16.txt");
    expect((await importScriptFile(f.name, f.bytes)).text).toBe("Алекс: Привет!\nМия: Здравствуй!");
  });
  it("reads English .docx", async () => {
    const f = fixture("story-en.docx");
    const r = await importScriptFile(f.name, f.bytes);
    expect(r.source).toBe("docx");
    expect(r.text).toContain("Alex: Hi, Mia! Where are you going?");
    expect(r.text).toContain("Alex: Wait for me!");
  });
  it("reads Russian .docx (Cyrillic preserved)", async () => {
    const f = fixture("story-ru.docx");
    const r = await importScriptFile(f.name, f.bytes);
    expect(r.text).toContain("Алекс: Привет, Мия! Куда ты идёшь?");
    expect(r.text).toContain("Мия: Я иду в школу.");
  });
  it("rejects an empty .docx", async () => {
    const f = fixture("empty.docx");
    await expect(importScriptFile(f.name, f.bytes)).rejects.toMatchObject({ code: "empty_file" });
  });
  it("rejects a broken .docx with a docx error", async () => {
    const f = fixture("broken.docx");
    await expect(importScriptFile(f.name, f.bytes)).rejects.toMatchObject({ code: "docx_failed", detail: "broken.docx" });
  });
  it("rejects an empty file", async () => {
    await expect(importScriptFile("a.txt", new Uint8Array())).rejects.toMatchObject({ code: "empty_file" });
  });
});
