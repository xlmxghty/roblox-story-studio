import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AnalysisBuilder } from "../src/core/analysis/builder";
import {
  buildAudioTimeline,
  createDefaultAudioManifest,
  synthesizeAll,
  synthesizeLine,
} from "../src/core/audio/engine";
import {
  DEFAULT_TTS_MODEL,
  TtsCancelled,
  TtsError,
  TtsSpeakerMissingError,
  TtsValidationError,
  type TtsRequest,
  type TtsTransport,
} from "../src/core/audio/types";
import { encodePcmToWav } from "../src/core/audio/wav";
import { ProjectRepository } from "../src/core/repository";
import { nodeFs } from "./helpers/nodeFs";

const tempDirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(path.join(tmpdir(), "rss-audio-eng-"));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function fakeWav(durationSec = 1.0): Uint8Array {
  const bytes = Math.round(durationSec * 24000 * 2);
  return encodePcmToWav(new Uint8Array(bytes), 24000, 1, 16);
}

async function seedProject() {
  const repo = new ProjectRepository(nodeFs, tempDir());
  const proj = await repo.create({
    name: "AudioStory",
    language: "ru",
    format: "16:9",
    scriptText: "Арина: Привет!\nЛиза: Как дела?",
    scriptSource: "paste",
    characters: [],
  });

  const b = new AnalysisBuilder("ru");
  const arina = b.character("Арина");
  const liza = b.character("Лиза");
  b.setLocation("Кинотеатр");
  const l1 = b.line({ kind: "dialogue", speakerId: arina.id, text: "Привет!", emotion: "happy", intonation: "весело", origin: "ai" });
  const l2 = b.line({ kind: "dialogue", speakerId: liza.id, text: "Как дела?", emotion: "neutral", intonation: "", origin: "ai" });
  const lExcluded = b.line({ kind: "narration", speakerId: null, text: "Пауза.", included: false, origin: "ai" });
  const lUnknown = b.line({ kind: "dialogue", speakerId: null, text: "Кто там?", included: true, origin: "ai" });
  const analysis = b.build({ method: "gemini-generated", scriptSha256: proj.data.script.textSha256, now: "2026-12-11T00:00:00Z" });
  await repo.saveAnalysis(proj.dir, analysis);

  const manifest = createDefaultAudioManifest(() => "2026-12-11T00:00:00Z");
  manifest.characterVoices[arina.id] = { voiceName: "Kore", stylePrompt: "friendly" };
  manifest.characterVoices[liza.id] = { voiceName: "Aoede", stylePrompt: "calm" };

  return { repo, proj, analysis, manifest, l1, l2, lExcluded, lUnknown };
}

describe("TTS engine (Stage 1)", () => {
  it("synthesizes a single line, caches on repeat, and force-regenerates only that line", async () => {
    const { repo, proj, analysis, manifest, l1 } = await seedProject();
    const calls: TtsRequest[] = [];
    const transport: TtsTransport = {
      async synthesize(req) {
        calls.push(req);
        return fakeWav(calls.length === 1 ? 1.2 : 1.8);
      },
    };

    // 1. First synthesis -> calls gemini-3.8-flash-tts and writes WAV + manifest
    const r1 = await synthesizeLine({ dir: proj.dir, analysis, lineId: l1.id, manifest, repo, fs: nodeFs, transport });
    expect(r1.cached).toBe(false);
    expect(r1.entry.durationSec).toBe(1.2);
    expect(r1.entry.file).toBe(`audio/lines/${l1.id}.wav`);
    expect(calls[0]!.model).toBe(DEFAULT_TTS_MODEL);
    expect(calls[0]!.voice).toBe("Kore");
    expect(calls[0]!.style).toContain("friendly");
    expect(calls[0]!.style).toContain("весело");

    // 2. Second synthesis with same inputs -> cache hit, 0 API calls
    const r2 = await synthesizeLine({ dir: proj.dir, analysis, lineId: l1.id, manifest: r1.manifest, repo, fs: nodeFs, transport });
    expect(r2.cached).toBe(true);
    expect(calls).toHaveLength(1);

    // 3. Force regenerate -> bypasses cache and updates WAV + duration
    const r3 = await synthesizeLine({ dir: proj.dir, analysis, lineId: l1.id, manifest: r2.manifest, repo, fs: nodeFs, transport, force: true });
    expect(r3.cached).toBe(false);
    expect(r3.entry.durationSec).toBe(1.8);
    expect(calls).toHaveLength(2);

    const diskManifest = await repo.loadAudioManifest(proj.dir);
    expect(diskManifest?.lines[l1.id]?.durationSec).toBe(1.8);
  });

  it("refuses to synthesize included=false lines and refuses random voice for speakerId=null", async () => {
    const { repo, proj, analysis, manifest, lExcluded, lUnknown } = await seedProject();
    const neverCalled: TtsTransport = {
      async synthesize() {
        throw new Error("transport must not be called");
      },
    };

    await expect(
      synthesizeLine({ dir: proj.dir, analysis, lineId: lExcluded.id, manifest, repo, fs: nodeFs, transport: neverCalled }),
    ).rejects.toBeInstanceOf(TtsValidationError);

    await expect(
      synthesizeLine({ dir: proj.dir, analysis, lineId: lUnknown.id, manifest, repo, fs: nodeFs, transport: neverCalled }),
    ).rejects.toBeInstanceOf(TtsSpeakerMissingError);
  });

  it("synthesizes sequentially, saves each line immediately, stops cleanly on free-tier quota error, and resumes via cache", async () => {
    const { repo, proj, analysis, manifest, l1, l2, lExcluded, lUnknown } = await seedProject();

    let attempt = 0;
    const quotaTransport: TtsTransport = {
      async synthesize() {
        attempt++;
        if (attempt === 1) return fakeWav(1.0);
        throw new TtsError("quota", "Free-tier quota reached", 429);
      },
    };

    await expect(
      synthesizeAll({ dir: proj.dir, analysis, manifest, repo, fs: nodeFs, transport: quotaTransport }),
    ).rejects.toMatchObject({ code: "quota", status: 429 });

    // Line 1 was persisted immediately before line 2 hit quota!
    const savedAfterError = await repo.loadAudioManifest(proj.dir);
    expect(savedAfterError?.lines[l1.id]?.durationSec).toBe(1.0);
    expect(savedAfterError?.lines[l2.id]).toBeUndefined();

    // Resume later: line 1 is reused from cache, only line 2 hits API.
    let resumeCalls = 0;
    const resumeTransport: TtsTransport = {
      async synthesize() {
        resumeCalls++;
        return fakeWav(1.5);
      },
    };
    const done = await synthesizeAll({
      dir: proj.dir,
      analysis,
      manifest: savedAfterError!,
      repo,
      fs: nodeFs,
      transport: resumeTransport,
    });
    expect(resumeCalls).toBe(1);
    expect(done.cachedCount).toBe(1);
    expect(done.synthesizedCount).toBe(1);
    expect(done.skippedExcludedIds).toEqual([lExcluded.id]);
    expect(done.skippedNoSpeakerIds).toEqual([lUnknown.id]);

    // Timeline uses exact WAV durations for l1 and l2, fallback estimate for lUnknown.
    const timeline = buildAudioTimeline(analysis, done.manifest);
    const seg1 = timeline.find((s) => s.lineId === l1.id)!;
    const seg2 = timeline.find((s) => s.lineId === l2.id)!;
    const segUnknown = timeline.find((s) => s.lineId === lUnknown.id)!;
    expect(seg1.isExact).toBe(true);
    expect(seg1.startSec).toBe(0);
    expect(seg1.endSec).toBe(1.0);
    expect(seg2.isExact).toBe(true);
    expect(seg2.startSec).toBe(1.35); // 1.0 + 0.35 interLinePauseSec
    expect(seg2.endSec).toBe(2.85);
    expect(segUnknown.isExact).toBe(false);
    expect(segUnknown.file).toBeNull();
  });

  it("handles AbortSignal, invalid WAV, no_key, and network errors cleanly", async () => {
    const { repo, proj, analysis, manifest, l1 } = await seedProject();

    const ctrl = new AbortController();
    ctrl.abort();
    await expect(
      synthesizeAll({
        dir: proj.dir,
        analysis,
        manifest,
        repo,
        fs: nodeFs,
        transport: { async synthesize() { return fakeWav(1.0); } },
        signal: ctrl.signal,
      }),
    ).rejects.toBeInstanceOf(TtsCancelled);

    await expect(
      synthesizeLine({
        dir: proj.dir,
        analysis,
        lineId: l1.id,
        manifest,
        repo,
        fs: nodeFs,
        transport: { async synthesize() { return new Uint8Array([1, 2, 3, 4]); } },
      }),
    ).rejects.toBeInstanceOf(TtsValidationError);

    await expect(
      synthesizeLine({
        dir: proj.dir,
        analysis,
        lineId: l1.id,
        manifest,
        repo,
        fs: nodeFs,
        transport: { async synthesize() { throw new TtsError("no_key", "No Gemini API key saved"); } },
      }),
    ).rejects.toMatchObject({ code: "no_key" });

    await expect(
      synthesizeLine({
        dir: proj.dir,
        analysis,
        lineId: l1.id,
        manifest,
        repo,
        fs: nodeFs,
        transport: { async synthesize() { throw new TtsError("network", "Could not reach API"); } },
      }),
    ).rejects.toMatchObject({ code: "network" });
  });
});
