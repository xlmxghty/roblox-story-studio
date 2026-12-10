import { promises as fsp } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AnalysisBuilder } from "../src/core/analysis/builder";
import { buildSpeechStyle, computeTtsCacheKey, inspectLineAudioStatus } from "../src/core/audio/cache";
import { createDefaultAudioManifest } from "../src/core/audio/engine";
import { DEFAULT_TTS_MODEL, type VoiceProfile } from "../src/core/audio/types";
import { ProjectRepository } from "../src/core/repository";
import { nodeFs } from "./helpers/nodeFs";

const tempDirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(path.join(tmpdir(), "rss-audio-cache-"));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("TTS cache key, staleness detection, and manifest persistence", () => {
  it("computes deterministic SHA-256 cacheKey and invalidates when any input changes", async () => {
    const voice: VoiceProfile = { voiceName: "Kore", stylePrompt: "warm", pace: "normal" };
    const base = {
      text: "Привет, мир!",
      language: "ru" as const,
      model: DEFAULT_TTS_MODEL,
      voice,
      emotion: "happy" as const,
      intonation: "оживлённо",
    };

    const k1 = await computeTtsCacheKey(base);
    const k2 = await computeTtsCacheKey({ ...base });
    expect(k1).toBe(k2);
    expect(k1).toMatch(/^[0-9a-f]{64}$/);

    // Changing any field changes cacheKey
    expect(await computeTtsCacheKey({ ...base, text: "Привет, друзья!" })).not.toBe(k1);
    expect(await computeTtsCacheKey({ ...base, language: "en" })).not.toBe(k1);
    expect(await computeTtsCacheKey({ ...base, model: "gemini-3.8-flash-lite-tts" })).not.toBe(k1);
    expect(await computeTtsCacheKey({ ...base, voice: { ...voice, voiceName: "Puck" } })).not.toBe(k1);
    expect(await computeTtsCacheKey({ ...base, voice: { ...voice, stylePrompt: "whispered" } })).not.toBe(k1);
    expect(await computeTtsCacheKey({ ...base, emotion: "sad" })).not.toBe(k1);
    expect(await computeTtsCacheKey({ ...base, intonation: "тихо" })).not.toBe(k1);

    expect(buildSpeechStyle({ emotion: "excited", intonation: "шёпотом" }, voice)).toContain("warm");
    expect(buildSpeechStyle({ emotion: "excited", intonation: "шёпотом" }, voice)).toContain("шёпотом");
  });

  it("detects ready, stale, missing, excluded, no_speaker, and no_voice statuses", async () => {
    const b = new AnalysisBuilder("ru");
    const hero = b.character("Арина");
    const friend = b.character("Лиза");
    b.setLocation("Кинотеатр");
    const lReady = b.line({ kind: "dialogue", speakerId: hero.id, text: "Привет!", emotion: "happy", origin: "ai" });
    const lExcluded = b.line({ kind: "narration", speakerId: null, text: "Тишина.", included: false, origin: "ai" });
    const lNoSpeaker = b.line({ kind: "dialogue", speakerId: null, text: "Кто здесь?", origin: "ai" });
    const lNoVoice = b.line({ kind: "dialogue", speakerId: friend.id, text: "Я тут.", origin: "ai" });

    const manifest = createDefaultAudioManifest(() => "2026-12-11T00:00:00Z");
    manifest.characterVoices[hero.id] = { voiceName: "Kore", stylePrompt: "" };

    const key = await computeTtsCacheKey({
      text: lReady.text,
      language: "ru",
      model: manifest.model,
      voice: manifest.characterVoices[hero.id]!,
      emotion: lReady.emotion,
      intonation: lReady.intonation,
    });

    manifest.lines[lReady.id] = {
      lineId: lReady.id,
      file: `audio/lines/${lReady.id}.wav`,
      cacheKey: key,
      durationSec: 1.2,
      sampleRate: 24000,
      channels: 1,
      bitsPerSample: 16,
      bytes: 57644,
      model: manifest.model,
      voiceName: "Kore",
      createdAt: "2026-12-11T00:00:00Z",
    };

    expect((await inspectLineAudioStatus({ line: lReady, language: "ru", manifest, fileExists: async () => true })).status).toBe("ready");
    expect((await inspectLineAudioStatus({ line: lReady, language: "ru", manifest, fileExists: async () => false })).status).toBe("missing");
    expect((await inspectLineAudioStatus({ line: { ...lReady, text: "Изменённый текст" }, language: "ru", manifest, fileExists: async () => true })).status).toBe("stale");
    expect((await inspectLineAudioStatus({ line: lExcluded, language: "ru", manifest, fileExists: async () => true })).status).toBe("excluded");
    expect((await inspectLineAudioStatus({ line: lNoSpeaker, language: "ru", manifest, fileExists: async () => true })).status).toBe("no_speaker");
    expect((await inspectLineAudioStatus({ line: lNoVoice, language: "ru", manifest, fileExists: async () => true })).status).toBe("no_voice");
  });

  it("saves and loads audio/manifest.json with backup recovery", async () => {
    const repo = new ProjectRepository(nodeFs, tempDir());
    const proj = await repo.create({
      name: "VoiceProj",
      language: "ru",
      format: "16:9",
      scriptText: "Арина: Привет!",
      scriptSource: "paste",
      characters: [],
    });

    const m1 = createDefaultAudioManifest(() => "2026-12-11T00:00:00Z");
    m1.characterVoices["ch-1"] = { voiceName: "Kore", stylePrompt: "warm" };
    await repo.saveAudioManifest(proj.dir, m1);

    const m2 = { ...m1, characterVoices: { ...m1.characterVoices, "ch-2": { voiceName: "Puck", stylePrompt: "" } } };
    await repo.saveAudioManifest(proj.dir, m2);

    const loaded = await repo.loadAudioManifest(proj.dir);
    expect(loaded?.characterVoices["ch-1"]?.voiceName).toBe("Kore");
    expect(loaded?.characterVoices["ch-2"]?.voiceName).toBe("Puck");

    // Corrupt main manifest.json -> falls back to manifest.json.bak (m1)
    await fsp.writeFile(path.join(proj.dir, "audio/manifest.json"), "{broken", "utf8");
    const recovered = await repo.loadAudioManifest(proj.dir);
    expect(recovered?.characterVoices["ch-1"]?.voiceName).toBe("Kore");
  });
});
