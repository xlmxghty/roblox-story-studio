import { promises as fsp } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AnalysisBuilder } from "../src/core/analysis/builder";
import {
  computeTtsCacheKey,
  inspectLineAudioStatus,
  resolveVoiceEngine,
} from "../src/core/audio/cache";
import { createDefaultAudioManifest, synthesizeAll, synthesizeLine } from "../src/core/audio/engine";
import { findPiperCatalogModel, PIPER_VOICE_CATALOG, PIPER_VOICES_REVISION } from "../src/core/audio/piperCatalog";
import {
  DEFAULT_TTS_MODEL,
  DEFAULT_TTS_SAMPLE_RATE,
  PiperError,
  type PiperSynthesisRequest,
  type PiperTransport,
  type TtsRequest,
  type TtsTransport,
  type VoiceProfile,
} from "../src/core/audio/types";
import { encodePcmToWav } from "../src/core/audio/wav";
import { sha256Hex } from "../src/core/hash";
import { ProjectRepository } from "../src/core/repository";
import { nodeFs } from "./helpers/nodeFs";

const tempDirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(path.join(tmpdir(), "rss-piper-p1-"));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function fakeWav(durationSec = 1.0, sampleRate = 22050): Uint8Array {
  return encodePcmToWav(new Uint8Array(Math.round(durationSec * sampleRate * 2)), sampleRate, 1, 16);
}

function makeFakePiper(onSynth: (req: PiperSynthesisRequest) => Promise<Uint8Array>): PiperTransport {
  return {
    async checkStatus() {
      return { installed: true, binaryPath: "/mock/piper", version: "1.0.0" };
    },
    async installEngine() {
      return { installed: true, binaryPath: "/mock/piper", version: "1.0.0" };
    },
    async uninstallEngine() {},
    async listInstalledModels() {
      return [];
    },
    async downloadModel() {
      throw new Error("not used in P1");
    },
    async getDownloadStatus() {
      return { state: "idle", downloadedBytes: 0 };
    },
    async cancelDownload() {},
    async deleteModel() {},
    synthesize: onSynth,
  };
}

describe("Stage P1: Piper catalog, backward compatibility, cache keys, and engine routing", () => {
  it("contains only the two approved Russian models (dmitri & denis) pinned to immutable revision b955d4c0 with verified digests", () => {
    expect(PIPER_VOICE_CATALOG).toHaveLength(2);
    expect(PIPER_VOICE_CATALOG.map((m) => m.id)).toEqual(["ru_RU-dmitri-medium", "ru_RU-denis-medium"]);
    expect(PIPER_VOICES_REVISION).toBe("b955d4c0b44d917ff51af8cd5710545f874ccc54");

    // Restricted/undocumented voices are intentionally excluded.
    expect(findPiperCatalogModel("ru_RU-irina-medium")).toBeUndefined();
    expect(findPiperCatalogModel("ru_RU-ruslan-medium")).toBeUndefined();

    const dmitri = findPiperCatalogModel("ru_RU-dmitri-medium")!;
    const denis = findPiperCatalogModel("ru_RU-denis-medium")!;

    expect(dmitri.onnxMd5).toBe("3f68914893fb107c454fd05e80196981");
    expect(dmitri.onnxSha256).toBe("9ed9941bac7373f2ec1be36627e0e71a349a59ca5522d4363fd50701db05193a");
    expect(dmitri.configBytes).toBe(6_197);
    expect(dmitri.configMd5).toBe("7ba9b8c1470022d238b09c997bd46a9f");
    expect(dmitri.baseModelLicense).toBe("CC BY 4.0");

    expect(denis.onnxMd5).toBe("0fdddcfaf23c01e9804bab8004e7d725");
    expect(denis.onnxSha256).toBe("879bc365cb14d1380e3f5ed6044162ccf54c99f6161871569b7f830aec3ce841");
    expect(denis.configBytes).toBe(6_196);
    expect(denis.configMd5).toBe("f4932d114829349b68007cbf4ee5147e");
    expect(denis.baseModelLicense).toBe("CC0");

    for (const model of PIPER_VOICE_CATALOG) {
      expect(model.language).toBe("ru");
      expect(model.sampleRate).toBe(22050);
      expect(model.sizeBytes).toBe(63_221_984);
      expect(model.revision).toBe(PIPER_VOICES_REVISION);
      expect(model.minPiperVersion).toBe("1.5.0");
      expect(model.datasetLicense).toBe("CC0");
      expect(model.commercialUseAllowed).toBe(true);
      // Never point to floating `main` or legacy `v1.0.0`
      expect(model.onnxUrl).toContain(`/resolve/${PIPER_VOICES_REVISION}/`);
      expect(model.configUrl).toContain(`/resolve/${PIPER_VOICES_REVISION}/`);
      expect(model.modelCardUrl).toContain(`/resolve/${PIPER_VOICES_REVISION}/`);
      expect(model.sourceUrl).toContain(`/tree/${PIPER_VOICES_REVISION}/`);
      expect(model.onnxUrl).not.toContain("/main/");
    }
  });

  it("loads legacy manifest.json without engine field as Gemini and preserves old settings", async () => {
    const repo = new ProjectRepository(nodeFs, tempDir());
    const proj = await repo.create({
      name: "LegacyAudio",
      language: "ru",
      format: "16:9",
      scriptText: "Арина: Привет!",
      scriptSource: "paste",
      characters: [],
    });

    // Write a legacy v1 manifest with NO `engine`, `piperModelId`, or `piperSpeed` fields.
    const legacyJson = {
      version: 1,
      model: DEFAULT_TTS_MODEL,
      characterVoices: {
        "ch-1": { voiceName: "Kore", stylePrompt: "warm", pace: "fast" },
      },
      lines: {},
      timing: { interLinePauseSec: 0.35, sceneTransitionPauseSec: 0.7 },
      updatedAt: "2026-12-11T00:00:00Z",
    };
    await fsp.mkdir(path.join(proj.dir, "audio"), { recursive: true });
    await fsp.writeFile(path.join(proj.dir, "audio/manifest.json"), JSON.stringify(legacyJson), "utf8");

    const loaded = await repo.loadAudioManifest(proj.dir);
    expect(loaded).not.toBeNull();
    const profile = loaded!.characterVoices["ch-1"]!;
    expect(resolveVoiceEngine(profile)).toBe("gemini");
    expect(profile.voiceName).toBe("Kore");
    expect(profile.stylePrompt).toBe("warm");
    expect(profile.pace).toBe("fast");
  });

  it("keeps Gemini cacheKey byte-for-byte compatible and uses a distinct cacheKey for Piper", async () => {
    const legacyVoice: VoiceProfile = { voiceName: "Kore", stylePrompt: "warm", pace: "normal" };
    const explicitGeminiVoice: VoiceProfile = { ...legacyVoice, engine: "gemini", piperModelId: "ru_RU-dmitri-medium", piperSpeed: 1.2 };
    const piperVoice: VoiceProfile = { ...legacyVoice, engine: "piper", piperModelId: "ru_RU-dmitri-medium", piperSpeed: 1.0 };

    // Exact canonical v1 Gemini JSON from Stage 1
    const expectedLegacyHash = await sha256Hex(
      JSON.stringify({
        v: 1,
        text: "Привет!",
        language: "ru",
        model: DEFAULT_TTS_MODEL,
        voiceName: "Kore",
        stylePrompt: "warm",
        pace: "normal",
        emotion: "happy",
        intonation: "весело",
        sampleRate: DEFAULT_TTS_SAMPLE_RATE,
      }),
    );

    const kLegacy = await computeTtsCacheKey({
      text: "Привет!",
      language: "ru",
      model: DEFAULT_TTS_MODEL,
      voice: legacyVoice,
      emotion: "happy",
      intonation: "весело",
    });
    const kExplicitGemini = await computeTtsCacheKey({
      text: "Привет!",
      language: "ru",
      model: DEFAULT_TTS_MODEL,
      voice: explicitGeminiVoice,
      emotion: "happy",
      intonation: "весело",
    });
    const kPiper = await computeTtsCacheKey({
      text: "Привет!",
      language: "ru",
      model: DEFAULT_TTS_MODEL,
      voice: piperVoice,
      emotion: "happy",
      intonation: "весело",
    });

    expect(kLegacy).toBe(expectedLegacyHash);
    expect(kExplicitGemini).toBe(expectedLegacyHash);
    expect(kPiper).not.toBe(kLegacy);

    // Changing Piper model, speed, text, or language changes Piper cacheKey
    expect(
      await computeTtsCacheKey({
        text: "Привет!",
        language: "ru",
        model: DEFAULT_TTS_MODEL,
        voice: { ...piperVoice, piperModelId: "ru_RU-denis-medium" },
        emotion: "happy",
        intonation: "весело",
      }),
    ).not.toBe(kPiper);

    expect(
      await computeTtsCacheKey({
        text: "Привет!",
        language: "ru",
        model: DEFAULT_TTS_MODEL,
        voice: { ...piperVoice, piperSpeed: 1.25 },
        emotion: "happy",
        intonation: "весело",
      }),
    ).not.toBe(kPiper);
  });

  it("routes per character between Gemini and Piper, marks WAV stale on engine switch, and never falls back to Gemini when Piper is missing", async () => {
    const repo = new ProjectRepository(nodeFs, tempDir());
    const proj = await repo.create({
      name: "DualEngine",
      language: "ru",
      format: "16:9",
      scriptText: "Арина: Привет!\nАртём: Пойдём.",
      scriptSource: "paste",
      characters: [],
    });

    const b = new AnalysisBuilder("ru");
    const arina = b.character("Арина");
    const artem = b.character("Артём");
    b.setLocation("Улица");
    const l1 = b.line({ kind: "dialogue", speakerId: arina.id, text: "Привет!", emotion: "happy", origin: "ai" });
    const l2 = b.line({ kind: "dialogue", speakerId: artem.id, text: "Пойдём.", emotion: "neutral", origin: "ai" });
    const analysis = b.build({ method: "gemini-generated", scriptSha256: proj.data.script.textSha256, now: "2026-12-11T00:00:00Z" });
    await repo.saveAnalysis(proj.dir, analysis);

    const manifest = createDefaultAudioManifest(() => "2026-12-11T00:00:00Z");
    manifest.characterVoices[arina.id] = { engine: "gemini", voiceName: "Kore", stylePrompt: "warm", pace: "normal" };
    manifest.characterVoices[artem.id] = { engine: "piper", voiceName: "Charon", stylePrompt: "deep", piperModelId: "ru_RU-dmitri-medium", piperSpeed: 1.1 };

    const geminiCalls: TtsRequest[] = [];
    const piperCalls: PiperSynthesisRequest[] = [];
    const geminiTransport: TtsTransport = {
      async synthesize(req) {
        geminiCalls.push(req);
        return fakeWav(1.0, 24000);
      },
    };
    const piperTransport = makeFakePiper(async (req) => {
      piperCalls.push(req);
      return fakeWav(1.4, 22050);
    });

    // 1. If Piper transport is NOT provided, Piper character MUST fail with PiperError("not_installed") and NEVER fall back to Gemini!
    await expect(
      synthesizeLine({
        dir: proj.dir,
        analysis,
        lineId: l2.id,
        manifest,
        repo,
        fs: nodeFs,
        transport: geminiTransport,
      }),
    ).rejects.toMatchObject({ name: "PiperError", code: "not_installed" });
    expect(geminiCalls).toHaveLength(0);

    // 2. Mixed synthesizeAll routes l1 -> Gemini (24kHz) and l2 -> Piper (22.05kHz).
    const all = await synthesizeAll({
      dir: proj.dir,
      analysis,
      manifest,
      repo,
      fs: nodeFs,
      transport: geminiTransport,
      piper: piperTransport,
    });
    expect(all.synthesizedCount).toBe(2);
    expect(geminiCalls).toHaveLength(1);
    expect(geminiCalls[0]!.voice).toBe("Kore");
    expect(piperCalls).toHaveLength(1);
    expect(piperCalls[0]!.modelId).toBe("ru_RU-dmitri-medium");
    expect(piperCalls[0]!.speed).toBe(1.1);
    expect(all.manifest.lines[l1.id]?.engine).toBe("gemini");
    expect(all.manifest.lines[l1.id]?.sampleRate).toBe(24000);
    expect(all.manifest.lines[l2.id]?.engine).toBe("piper");
    expect(all.manifest.lines[l2.id]?.sampleRate).toBe(22050);

    // 3. Switching Артём from Piper back to Gemini preserves his saved Gemini voice ("Charon") and marks Piper WAV as stale!
    const switchedManifest = {
      ...all.manifest,
      characterVoices: {
        ...all.manifest.characterVoices,
        [artem.id]: { ...all.manifest.characterVoices[artem.id]!, engine: "gemini" as const },
      },
    };
    expect(switchedManifest.characterVoices[artem.id]!.voiceName).toBe("Charon");
    expect(switchedManifest.characterVoices[artem.id]!.piperModelId).toBe("ru_RU-dmitri-medium");

    const statusAfterSwitch = await inspectLineAudioStatus({
      line: l2,
      language: "ru",
      manifest: switchedManifest,
      fileExists: async () => true,
    });
    expect(statusAfterSwitch.status).toBe("stale");

    // 4. Verify PiperError propagates without falling back to Gemini.
    const failingPiper = makeFakePiper(async () => {
      throw new PiperError("model_missing", "Model ru_RU-dmitri-medium is not downloaded");
    });
    await expect(
      synthesizeLine({
        dir: proj.dir,
        analysis,
        lineId: l2.id,
        manifest: all.manifest,
        repo,
        fs: nodeFs,
        transport: geminiTransport,
        piper: failingPiper,
        force: true,
      }),
    ).rejects.toMatchObject({ name: "PiperError", code: "model_missing" });
    expect(geminiCalls).toHaveLength(1);
  });
});
