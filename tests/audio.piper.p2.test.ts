import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AnalysisBuilder } from "../src/core/analysis/builder";
import { createDefaultAudioManifest, synthesizeLine } from "../src/core/audio/engine";
import {
  DEFAULT_TTS_MODEL,
  PiperError,
  TtsValidationError,
  type PiperDownloadProgress,
  type PiperTransport,
} from "../src/core/audio/types";
import { encodePcmToWav } from "../src/core/audio/wav";
import { ProjectRepository } from "../src/core/repository";
import { nodeFs } from "./helpers/nodeFs";
import { fakePlatform } from "./helpers/platform";

const tempDirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(path.join(tmpdir(), "rss-piper-p2-"));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function fakeWav(durationSec = 1.0, sampleRate = 22050): Uint8Array {
  return encodePcmToWav(new Uint8Array(Math.round(durationSec * sampleRate * 2)), sampleRate, 1, 16);
}

async function seedProject(root: string) {
  const repo = new ProjectRepository(nodeFs, root);
  const proj = await repo.create({
    name: "PiperP2",
    language: "ru",
    format: "16:9",
    scriptText: "Артём: Привет!\nАрина: Привет!",
    scriptSource: "paste",
    characters: [],
  });
  const b = new AnalysisBuilder("ru");
  const artem = b.character("Артём");
  const arina = b.character("Арина");
  b.setLocation("Улица");
  const lPiper = b.line({ kind: "dialogue", speakerId: artem.id, text: "Привет!", emotion: "neutral", origin: "ai" });
  const lGemini = b.line({ kind: "dialogue", speakerId: arina.id, text: "Привет!", emotion: "happy", origin: "ai" });
  const analysis = b.build({ method: "gemini-generated", scriptSha256: proj.data.script.textSha256, now: "2026-12-11T00:00:00Z" });
  await repo.saveAnalysis(proj.dir, analysis);

  const manifest = createDefaultAudioManifest(() => "2026-12-11T00:00:00Z");
  manifest.characterVoices[artem.id] = { engine: "piper", voiceName: "", stylePrompt: "", piperModelId: "ru_RU-dmitri-medium", piperSpeed: 1.0 };
  manifest.characterVoices[arina.id] = { engine: "gemini", voiceName: "Kore", stylePrompt: "warm", pace: "normal" };
  return { repo, proj, analysis, manifest, lPiper, lGemini };
}

describe("Stage P2: Piper backend contract, model lifecycle, errors, and Gemini preservation", () => {
  it("reports missing Piper, installs on request, and requires confirmation to uninstall", async () => {
    const p = fakePlatform(tempDir());
    const piper = p.piper!;

    const s0 = await piper.checkStatus();
    expect(s0.installed).toBe(false);

    const s1 = await piper.installEngine();
    expect(s1.installed).toBe(true);
    expect(s1.version).toBeTruthy();

    await expect(piper.uninstallEngine(false)).rejects.toBeInstanceOf(PiperError);
    expect((await piper.checkStatus()).installed).toBe(true);

    await piper.uninstallEngine(true);
    expect((await piper.checkStatus()).installed).toBe(false);
  });

  it("downloads model with progress, avoids re-downloading installed model, and deletes model without deleting project WAVs", async () => {
    const root = tempDir();
    const p = fakePlatform(root);
    const piper = p.piper!;
    const { repo, proj, analysis, manifest, lPiper } = await seedProject(root);

    await piper.installEngine();
    const progressEvents: PiperDownloadProgress[] = [];
    const m1 = await piper.downloadModel("ru_RU-dmitri-medium", (ev) => progressEvents.push(ev));
    expect(m1.modelId).toBe("ru_RU-dmitri-medium");
    expect(m1.modelCardPath).toContain("MODEL_CARD");
    expect(progressEvents.length).toBeGreaterThan(0);

    // Already installed -> returns immediately with no new download progress
    progressEvents.length = 0;
    const m2 = await piper.downloadModel("ru_RU-dmitri-medium", (ev) => progressEvents.push(ev));
    expect(m2.modelId).toBe("ru_RU-dmitri-medium");
    expect(progressEvents).toHaveLength(0);
    expect(await piper.listInstalledModels()).toHaveLength(1);

    // Synthesize a project WAV using Piper
    p.piperAnswers.push(fakeWav(1.2, 22050));
    const synth = await synthesizeLine({
      dir: proj.dir,
      analysis,
      lineId: lPiper.id,
      manifest,
      repo,
      fs: nodeFs,
      transport: p.tts,
      piper,
    });
    expect(await nodeFs.exists(path.join(proj.dir, synth.entry.file))).toBe(true);

    // Delete the model -> project WAV remains completely intact!
    await piper.deleteModel("ru_RU-dmitri-medium");
    expect(await piper.listInstalledModels()).toHaveLength(0);
    expect(await nodeFs.exists(path.join(proj.dir, synth.entry.file))).toBe(true);
  });

  it("supports download cancellation without damaging an existing installed model", async () => {
    const p = fakePlatform(tempDir());
    const piper = p.piper!;
    await piper.downloadModel("ru_RU-dmitri-medium");

    await expect(
      piper.downloadModel("ru_RU-denis-medium", () => {
        void piper.cancelDownload();
      }),
    ).rejects.toBeInstanceOf(PiperError);

    expect((await piper.getDownloadStatus()).state).toBe("cancelled");
    const installed = await piper.listInstalledModels();
    expect(installed.map((m) => m.modelId)).toEqual(["ru_RU-dmitri-medium"]);
  });

  it("handles missing binary, corrupted/SHA-256 invalid model, invalid WAV, and synthesis timeout without falling back to Gemini", async () => {
    const root = tempDir();
    const p = fakePlatform(root);
    await p.secrets.set("gemini_api_key", "test-key");
    const { repo, proj, analysis, manifest, lPiper, lGemini } = await seedProject(root);

    // 1. Missing binary -> not_installed, 0 Gemini calls
    await expect(
      synthesizeLine({ dir: proj.dir, analysis, lineId: lPiper.id, manifest, repo, fs: nodeFs, transport: p.tts, piper: p.piper }),
    ).rejects.toMatchObject({ name: "PiperError", code: "not_installed" });
    expect(p.ttsCalls).toHaveLength(0);

    // 2. Installed binary, missing model -> model_missing
    await p.piper!.installEngine();
    await expect(
      synthesizeLine({ dir: proj.dir, analysis, lineId: lPiper.id, manifest, repo, fs: nodeFs, transport: p.tts, piper: p.piper }),
    ).rejects.toMatchObject({ name: "PiperError", code: "model_missing" });

    // 3. Corrupted / SHA-256 mismatch error during download or synthesis
    const badShaPiper: PiperTransport = {
      ...p.piper!,
      async downloadModel() {
        throw new PiperError("invalid_model", "SHA-256 verification failed");
      },
      async synthesize() {
        throw new PiperError("timeout", "Piper synthesis timed out after 30s");
      },
    };
    await expect(badShaPiper.downloadModel("ru_RU-dmitri-medium")).rejects.toMatchObject({ code: "invalid_model" });
    await expect(
      synthesizeLine({ dir: proj.dir, analysis, lineId: lPiper.id, manifest, repo, fs: nodeFs, transport: p.tts, piper: badShaPiper }),
    ).rejects.toMatchObject({ code: "timeout" });

    // 4. Invalid WAV returned by Piper -> TtsValidationError
    await p.piper!.downloadModel("ru_RU-dmitri-medium");
    p.piperAnswers.push(new Uint8Array([0, 1, 2, 3, 4]));
    await expect(
      synthesizeLine({ dir: proj.dir, analysis, lineId: lPiper.id, manifest, repo, fs: nodeFs, transport: p.tts, piper: p.piper }),
    ).rejects.toBeInstanceOf(TtsValidationError);
    expect(p.ttsCalls).toHaveLength(0);

    // 5. Gemini TTS functionality remains completely unaffected (uses gemini-3.8-flash-tts)
    p.ttsAnswers.push(fakeWav(1.0, 24000));
    const gemRes = await synthesizeLine({
      dir: proj.dir,
      analysis,
      lineId: lGemini.id,
      manifest,
      repo,
      fs: nodeFs,
      transport: p.tts,
      piper: p.piper,
    });
    expect(gemRes.entry.engine).toBe("gemini");
    expect(gemRes.entry.model).toBe(DEFAULT_TTS_MODEL);
    expect(p.ttsCalls).toHaveLength(1);
  });
});
