import { openingMotion, pushInScale } from "../src/core/video/motion";
import { reactionsByLine } from "../src/core/video/reactions";
import { unlink } from "node:fs/promises";
import { loadCharacterImage } from "../src/app/characterImage";
import { deflateSync } from "node:zlib";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { AnalysisBuilder } from "../src/core/analysis/builder";
import { createDefaultAudioManifest } from "../src/core/audio/engine";
import { encodePcmToWav } from "../src/core/audio/wav";
import { createDefaultBackgroundManifest, saveLocationBackground } from "../src/core/backgrounds/engine";
import { join } from "../src/core/fs";
import { ProjectRepository } from "../src/core/repository";
import {
  buildExportSegments,
  canvasHasVisiblePixels,
  exportProjectVideo,
  isValidPngBytes,
  validateTimelineForExport,
} from "../src/core/video/exporter";
import { generateSrt } from "../src/core/video/srt";
import { buildVideoTimeline } from "../src/core/video/timeline";
import { VideoExportError, type VideoExportProgress } from "../src/core/video/types";
import { nodeFs, tempRoot } from "./helpers/nodeFs";
import { fakePlatform } from "./helpers/platform";

function makePng(width: number, height: number, tag = 1): Uint8Array {
  const b = new Uint8Array(32);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  b.set([0x00, 0x00, 0x00, 0x0d], 8);
  b.set([0x49, 0x48, 0x44, 0x52], 12);
  b[16] = (width >>> 24) & 0xff;
  b[17] = (width >>> 16) & 0xff;
  b[18] = (width >>> 8) & 0xff;
  b[19] = width & 0xff;
  b[20] = (height >>> 24) & 0xff;
  b[21] = (height >>> 16) & 0xff;
  b[22] = (height >>> 8) & 0xff;
  b[23] = height & 0xff;
  b[31] = tag & 0xff;
  return b;
}

async function seedReadyProject(format: "16:9" | "9:16" = "16:9") {
  const root = tempRoot();
  const p = fakePlatform(root);
  const repo = new ProjectRepository(nodeFs, root);
  const proj = await repo.create({
    name: "ЭкспортТест",
    language: "ru",
    format,
    scriptText: "Арина: Привет, мир!\nАртём: Погнали в замок!",
    scriptSource: "paste",
    characters: [{ name: "Арина", file: { name: "arina.png", bytes: makePng(500, 800, 1) } }],
  });

  const b = new AnalysisBuilder("ru");
  const arina = b.character("Арина");
  arina.imageCharacterId = proj.data.characters[0]!.id;
  const artem = b.character("Артём"); // unmapped warning (non-blocking)

  b.setLocation("Площадь", "Яркая площадь");
  const l1 = b.line({ kind: "dialogue", speakerId: arina.id, text: "Привет, мир!", origin: "ai" });
  b.setLocation("Замок", "Готический замок");
  const l2 = b.line({ kind: "dialogue", speakerId: artem.id, text: "Погнали в замок!", transition: "fade", origin: "ai" });
  const analysis = b.build({ method: "gemini-generated", scriptSha256: proj.data.script.textSha256, now: "2026-12-14T00:00:00Z" });
  await repo.saveAnalysis(proj.dir, analysis);

  // Mixed WAV sample rates (24 kHz Gemini + 22.05 kHz Piper)
  const audioManifest = createDefaultAudioManifest(() => "2026-12-14T00:00:00Z");
  audioManifest.timing = { interLinePauseSec: 0.35, sceneTransitionPauseSec: 0.6 };
  const wav1 = encodePcmToWav(new Uint8Array(24000 * 2 * 2), 24000, 1, 16); // 2.0s
  const wav2 = encodePcmToWav(new Uint8Array(22050 * 2 * 1), 22050, 1, 16); // 1.0s
  audioManifest.lines[l1.id] = {
    lineId: l1.id,
    engine: "gemini",
    file: `audio/lines/${l1.id}.wav`,
    cacheKey: "k1",
    durationSec: 2.0,
    sampleRate: 24000,
    channels: 1,
    bitsPerSample: 16,
    bytes: wav1.byteLength,
    model: "gemini-3.8-flash-tts",
    voiceName: "Aoede",
    createdAt: "2026-12-14T00:00:00Z",
  };
  audioManifest.lines[l2.id] = {
    lineId: l2.id,
    engine: "piper",
    file: `audio/lines/${l2.id}.wav`,
    cacheKey: "k2",
    durationSec: 1.0,
    sampleRate: 22050,
    channels: 1,
    bitsPerSample: 16,
    bytes: wav2.byteLength,
    model: "ru_RU-dmitri-medium",
    voiceName: "ru_RU-dmitri-medium",
    createdAt: "2026-12-14T00:00:00Z",
  };
  await repo.saveLineAudio(proj.dir, `audio/lines/${l1.id}.wav`, wav1, audioManifest);
  await repo.saveLineAudio(proj.dir, `audio/lines/${l2.id}.wav`, wav2, audioManifest);

  let bgManifest = createDefaultBackgroundManifest("2026-12-14T00:00:00Z");
  const bgW = format === "9:16" ? 1080 : 1920;
  const bgH = format === "9:16" ? 1920 : 1080;
  for (let i = 0; i < analysis.locations.length; i++) {
    const loc = analysis.locations[i]!;
    const saved = await saveLocationBackground({
      dir: proj.dir,
      manifest: bgManifest,
      location: loc,
      file: { name: `bg_${i}.png`, bytes: makePng(bgW, bgH, i + 2) },
      repo,
      now: () => "2026-12-14T00:00:00Z",
    });
    bgManifest = saved.manifest;
  }

  const timeline = buildVideoTimeline({
    project: proj.data,
    analysis,
    audioManifest,
    backgroundManifest: bgManifest,
  });

  return { p, repo, proj, analysis, audioManifest, bgManifest, timeline, wav1, wav2, l1, l2 };
}

describe("Scene opening motion", () => {
  it("keeps the anchor inside the original slot and caps motion to the first beat", async () => {
    const { timeline } = await seedReadyProject();
    const ids = new Set(["test"]);
    const line = timeline.lines[0]!;
    expect(openingMotion(undefined, line)).toBeUndefined();
    expect(openingMotion(ids, { ...line, audioDurationMs: 79 })).toBeUndefined();
    expect(openingMotion(ids, { ...line, audioDurationMs: 120 })?.steps).toBe(2);
    expect([0, 5, 10, 11].map(step => pushInScale(step, 10))).toEqual([0.88, 0.97, 1, 1]);
  });

  it.each(["16:9", "9:16"] as const)("only animates the selected opening and retains the WAV and pause in %s", async fmt => {
    const { p, proj, analysis, timeline, l1 } = await seedReadyProject(fmt);
    const steps: (number | undefined)[] = [];
    const png = makePng(timeline.width, timeline.height, 42);
    await exportProjectVideo({
      dir: proj.dir,
      project: { ...proj.data, scenePushIns: [{ firstLineId: l1.id, characterId: l1.speakerId! }] },
      analysis, timeline, outputPath: join(proj.dir, "renders", "zoom.mp4"),
      quality: "standard", subtitlePosition: "above_speaker", fs: nodeFs,
      transport: p.videoExport!, bgAssets: {}, charAssets: {}, charHasAlpha: {},
      renderSegmentPng: async (_, step) => { steps.push(step); return png; },
    });
    expect(steps).toEqual([0,1,2,3,4,5,6,7,8,9,undefined,undefined,undefined]);
    const plan = p.videoExportCalls[0]!;
    expect(plan.segments.map(s => [s.durationMs, s.motionSteps, Boolean(s.audioFile)])).toEqual([
      [2000, 10, true], [600, undefined, false], [1000, undefined, true],
    ]);
    expect(plan.segments[0]?.motionStepMs).toBe(40);
    expect(plan.fadeBoundariesMs).toEqual([2600]);
  });
});

describe("Video MP4 export engine (Stage V3)", () => {
  it("exports 16:9 and 9:16 with exact segment durations, fade boundaries, Cyrillic SRT sync, and cleans up temp dir", async () => {
    for (const fmt of ["16:9", "9:16"] as const) {
      const { p, proj, analysis, timeline, wav1, l1 } = await seedReadyProject(fmt);
      const analysisBefore = new TextDecoder().decode(await nodeFs.readBytes(join(proj.dir, "script/analysis.json")));
      const progressEvents: VideoExportProgress[] = [];

      const outPath = join(proj.dir, "renders", `out_${fmt.replace(":", "x")}.mp4`);
      const res = await exportProjectVideo({
        dir: proj.dir,
        project: proj.data,
        analysis,
        timeline,
        outputPath: outPath,
        quality: "standard",
        subtitlePosition: "above_speaker",
        fs: nodeFs,
        transport: p.videoExport!,
        bgAssets: {},
        charAssets: {},
        charHasAlpha: {},
        onProgress: (ev) => progressEvents.push(ev),
        renderSegmentPng: async () => makePng(timeline.width, timeline.height, 42),
      });

      expect(res.outputPath).toBe(outPath);
      expect(res.width).toBe(fmt === "9:16" ? 1080 : 1920);
      expect(res.height).toBe(fmt === "9:16" ? 1920 : 1080);
      expect(res.durationSec).toBeCloseTo(3.6, 3); // 2.0s + 0.6s scene pause + 1.0s
      expect(await nodeFs.exists(outPath)).toBe(true);

      // Verify exact plan passed to FFmpeg backend
      const plan = p.videoExportCalls[0]!;
      expect(plan.format).toBe(fmt);
      expect(plan.totalDurationMs).toBe(3600);
      expect(plan.fadeBoundariesMs).toEqual([2600]); // Scene 2 starts at 2600ms with fade
      expect(plan.segments.map((s) => ({ audio: Boolean(s.audioFile), ms: s.durationMs }))).toEqual([
        { audio: true, ms: 2000 },
        { audio: false, ms: 600 },
        { audio: true, ms: 1000 },
      ]);

      // Verify SRT matches exact export timestamps and preserves Cyrillic
      const srt = generateSrt(timeline);
      expect(srt).toContain("00:00:00,000 --> 00:00:02,000\nПривет, мир!");
      expect(srt).toContain("00:00:02,600 --> 00:00:03,600\nПогнали в замок!");

      // Verify progress stages & cleanup occurred
      expect(progressEvents.some((e) => e.stage === "rendering_frames")).toBe(true);
      expect(progressEvents.some((e) => e.stage === "encoding")).toBe(true);
      expect(p.videoExportCleanedIds).toEqual([plan.jobId]);

      // Original project files completely untouched
      expect(new TextDecoder().decode(await nodeFs.readBytes(join(proj.dir, "script/analysis.json")))).toBe(analysisBefore);
      expect(await nodeFs.readBytes(join(proj.dir, `audio/lines/${l1.id}.wav`))).toEqual(wav1);
    }
  });

  it("rejects when FFmpeg is missing, when required files are missing, or when FFmpeg fails — always preserving project files", async () => {
    const { p, proj, analysis, timeline, wav1, l1 } = await seedReadyProject("16:9");

    // 1. Missing FFmpeg
    p.ffmpegStatus = { available: false, reason: "FFmpeg not installed" };
    await expect(
      exportProjectVideo({
        dir: proj.dir,
        project: proj.data,
        analysis,
        timeline,
        outputPath: join(proj.dir, "renders/fail.mp4"),
        quality: "standard",
        subtitlePosition: "above_speaker",
        fs: nodeFs,
        transport: p.videoExport!,
        bgAssets: {},
        charAssets: {},
        charHasAlpha: {},
        renderSegmentPng: async () => makePng(1920, 1080, 1),
      }),
    ).rejects.toMatchObject({ code: "ffmpeg_missing" });
    expect(p.videoExportCalls).toHaveLength(0);

    // 2. Missing required files (blocker in timeline)
    p.ffmpegStatus = { available: true, path: "/opt/homebrew/bin/ffmpeg", source: "homebrew" };
    const brokenTimeline = buildVideoTimeline({
      project: proj.data,
      analysis,
      audioManifest: createDefaultAudioManifest(),
      backgroundManifest: createDefaultBackgroundManifest(),
    });
    expect(() => validateTimelineForExport(brokenTimeline)).toThrowError(VideoExportError);

    // 3. FFmpeg process error -> surfaces error and still runs cleanup without corrupting original WAVs
    p.videoExportAnswers.push(new VideoExportError("ffmpeg_failed", "Encoder error exit code 1"));
    await expect(
      exportProjectVideo({
        dir: proj.dir,
        project: proj.data,
        analysis,
        timeline,
        outputPath: join(proj.dir, "renders/err.mp4"),
        quality: "high",
        subtitlePosition: "bottom_center",
        fs: nodeFs,
        transport: p.videoExport!,
        bgAssets: {},
        charAssets: {},
        charHasAlpha: {},
        renderSegmentPng: async () => makePng(1920, 1080, 1),
      }),
    ).rejects.toMatchObject({ code: "ffmpeg_failed" });
    expect(p.videoExportCleanedIds).toHaveLength(1);
    expect(await nodeFs.readBytes(join(proj.dir, `audio/lines/${l1.id}.wav`))).toEqual(wav1);
  });

  it("cancels export cleanly during frame rendering and during FFmpeg encoding and triggers cleanup", async () => {
    const { p, proj, analysis, timeline } = await seedReadyProject("16:9");
    const ctrl = new AbortController();

    let rendered = 0;
    await expect(
      exportProjectVideo({
        dir: proj.dir,
        project: proj.data,
        analysis,
        timeline,
        outputPath: join(proj.dir, "renders/cancel.mp4"),
        quality: "draft",
        subtitlePosition: "above_speaker",
        fs: nodeFs,
        transport: p.videoExport!,
        bgAssets: {},
        charAssets: {},
        charHasAlpha: {},
        signal: ctrl.signal,
        renderSegmentPng: async () => {
          rendered += 1;
          if (rendered === 1) ctrl.abort();
          return makePng(1920, 1080, rendered);
        },
      }),
    ).rejects.toMatchObject({ code: "cancelled" });

    expect(p.videoExportCalls).toHaveLength(0); // Never even reached FFmpeg
    expect(p.videoExportCleanedIds).toHaveLength(1);
    expect(buildExportSegments(timeline).segments).toHaveLength(3);
  });

  it("validates rendered PNG headers and detects blank/transparent canvases before FFmpeg", async () => {
    expect(isValidPngBytes(new Uint8Array(0))).toBe(false);
    expect(isValidPngBytes(new Uint8Array(64))).toBe(false);
    expect(isValidPngBytes(makePng(1920, 1080, 1))).toBe(true);

    const blankCanvas = { width: 1920, height: 1080 } as HTMLCanvasElement;
    const blankCtx = {
      getImageData: () => ({ data: new Uint8ClampedArray([0, 0, 0, 0]) }),
    } as unknown as CanvasRenderingContext2D;
    const paintedCtx = {
      getImageData: () => ({ data: new Uint8ClampedArray([210, 50, 50, 255]) }),
    } as unknown as CanvasRenderingContext2D;

    expect(canvasHasVisiblePixels(blankCanvas, blankCtx)).toBe(false);
    expect(canvasHasVisiblePixels(blankCanvas, paintedCtx)).toBe(true);

    const { p, proj, analysis, timeline } = await seedReadyProject("16:9");
    await expect(
      exportProjectVideo({
        dir: proj.dir,
        project: proj.data,
        analysis,
        timeline,
        outputPath: join(proj.dir, "renders/bad_png.mp4"),
        quality: "draft",
        subtitlePosition: "above_speaker",
        fs: nodeFs,
        transport: p.videoExport!,
        bgAssets: {},
        charAssets: {},
        charHasAlpha: {},
        renderSegmentPng: async () => new Uint8Array([1, 2, 3, 4]),
      }),
    ).rejects.toMatchObject({ code: "io" });
    expect(p.videoExportCalls).toHaveLength(0);
    expect(p.videoExportCleanedIds).toHaveLength(1);
  });

  const ffmpegBin = "/opt/homebrew/bin/ffmpeg";
  const ffprobeBin = "/opt/homebrew/bin/ffprobe";

  function crc32(buf: Uint8Array): number {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c ^= buf[i]!;
      for (let k = 0; k < 8; k++) {
        c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
      }
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  function makeRgbaPng(width: number, height: number, rgba: [number, number, number, number]): Uint8Array {
    const [r, g, b, a] = rgba;
    const rowLen = 1 + width * 4;
    const raw = new Uint8Array(rowLen * height);
    for (let y = 0; y < height; y++) {
      const base = y * rowLen;
      raw[base] = 0;
      for (let x = 0; x < width; x++) {
        const px = base + 1 + x * 4;
        raw[px] = r;
        raw[px + 1] = g;
        raw[px + 2] = b;
        raw[px + 3] = a;
      }
    }
    const chunk = (tag: string, data: Uint8Array): Uint8Array => {
      const out = new Uint8Array(12 + data.length);
      const dv = new DataView(out.buffer);
      dv.setUint32(0, data.length, false);
      for (let i = 0; i < 4; i++) out[4 + i] = tag.charCodeAt(i);
      out.set(data, 8);
      dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
      return out;
    };
    const ihdr = new Uint8Array(13);
    const idv = new DataView(ihdr.buffer);
    idv.setUint32(0, width, false);
    idv.setUint32(4, height, false);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // RGBA (matches HTML5 Canvas toBlob("image/png"))
    const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const c1 = chunk("IHDR", ihdr);
    const c2 = chunk("IDAT", new Uint8Array(deflateSync(raw, { level: 1 })));
    const c3 = chunk("IEND", new Uint8Array(0));
    const png = new Uint8Array(sig.length + c1.length + c2.length + c3.length);
    let off = 0;
    for (const part of [sig, c1, c2, c3]) {
      png.set(part, off);
      off += part.length;
    }
    return png;
  }

  function decodeMp4FrameCenterRgb(mp4Path: string, width: number, height: number, timeSec: number): [number, number, number] {
    const raw = execFileSync(ffmpegBin, [
      "-v", "error",
      "-ss", timeSec.toFixed(3),
      "-i", mp4Path,
      "-frames:v", "1",
      "-f", "rawvideo",
      "-pix_fmt", "rgb24",
      "pipe:1",
    ]);
    expect(raw.byteLength).toBe(width * height * 3);
    const idx = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 3;
    return [raw[idx]!, raw[idx + 1]!, raw[idx + 2]!];
  }

  it("keeps reactions local to a source scene, including clips and repeated locations", async () => {
    const { proj, repo, analysis, audioManifest, bgManifest, l1, l2 } = await seedReadyProject();
    const listener = { ...l1, id: "reply", speakerId: l2.speakerId };
    const back = { ...l1, id: "return" };
    analysis.lines = [l1, listener, l2, back];
    const build = (project: typeof proj.data) =>
      buildVideoTimeline({ project, analysis, audioManifest, backgroundManifest: bgManifest });
    const before = build(proj.data);
    expect(reactionsByLine(proj.data, analysis).size).toBe(0);
    await repo.setSceneReaction(proj.dir, l1.id, l1.speakerId!, "!");
    const { data } = await repo.load(proj.dir);
    const marks = reactionsByLine(data, analysis);
    expect(marks.get(l1.id)?.get(l1.speakerId!)).toBe("!");
    expect(marks.get(listener.id)?.get(l1.speakerId!)).toBe("!");
    expect(marks.has(l2.id)).toBe(false);
    expect(marks.has(back.id)).toBe(false);
    expect(build(data)).toEqual(before);
    expect(generateSrt(build(data))).toEqual(generateSrt(before));
    await repo.setSceneReaction(proj.dir, l1.id, l1.speakerId!, null);
    expect((await repo.load(proj.dir)).data).not.toHaveProperty("sceneReactions");
  });

  it("round-trips a PNG by stable id across two scenes without changing timing or SRT", async () => {
    const { repo, proj, analysis, audioManifest, bgManifest } = await seedReadyProject();
    const original = proj.data.characters[0]!;
    const { dir } = proj;
    analysis.characters[1]!.imageCharacterId = original.id;
    const build = (project: typeof proj.data) =>
      buildVideoTimeline({ project, analysis, audioManifest, backgroundManifest: bgManifest });
    const before = build(proj.data);
    expect(before.scenes).toHaveLength(2);
    const bytes = makeRgbaPng(32, 32, [255, 20, 10, 128]);
    const decode = async (input: Uint8Array) => ({
      asset: { element: {} as HTMLImageElement, width: 32, height: 32, hasAlpha: input.length === bytes.length },
      revoke: () => {},
    });
    const selected = async (c: typeof original) => (await loadCharacterImage(repo, dir, c, decode)).asset.hasAlpha;
    expect(await selected(original)).toBe(false);
    delete original.cutout;
    expect(await selected(original)).toBe(false);
    await repo.setCharacterCutout(dir, original.id, { name: "pose.png", bytes });
    await repo.renameCharacter(dir, original.id, "Renamed");
    const { data } = await repo.load(dir);
    const c = data.characters[0]!;
    expect(c).toMatchObject({ id: original.id, image: original.image, previousImages: original.previousImages });
    expect(await repo.readBytes(dir, c.cutout!.file)).toEqual(bytes);
    expect(await selected(c)).toBe(true);
    const after = build(data);
    expect(after.scenes).toEqual(before.scenes);
    expect(generateSrt(after)).toEqual(generateSrt(before));
    const fallback = await loadCharacterImage(repo, dir, c, async (input) => {
      if (input.length === bytes.length) throw new Error("decode failed");
      return decode(input);
    });
    expect(fallback.asset.hasAlpha).toBe(false);
    await unlink(join(dir, c.cutout!.file));
    expect(await selected(c)).toBe(false);
    await repo.setCharacterCutout(dir, c.id, null);
    expect((await repo.load(dir)).data.characters[0]!.cutout).toBeNull();
  });

  it.skipIf(!existsSync(ffmpegBin) || !existsSync(ffprobeBin))(
    "live macOS FFmpeg regression: 16:9 and 9:16 RGBA PNGs with multi-scene fade transitions decode to bright non-black scene pixels",
    async () => {
      for (const { label, width, height } of [
        { label: "16x9", width: 640, height: 360 },
        { label: "9x16", width: 360, height: 640 },
      ]) {
        const root = tempRoot();
        const framesDir = join(root, "frames");
        await nodeFs.mkdirp(framesDir);

        // 3 distinct brightly colored RGBA PNG scenes (2.0s each, 6.0s total) with fade transitions at 2.0s and 4.0s.
        const pngRed = makeRgbaPng(width, height, [220, 40, 40, 255]);
        const pngGreen = makeRgbaPng(width, height, [40, 210, 60, 255]);
        const pngBlue = makeRgbaPng(width, height, [40, 80, 230, 255]);
        expect(isValidPngBytes(pngRed)).toBe(true);
        expect(isValidPngBytes(pngGreen)).toBe(true);
        expect(isValidPngBytes(pngBlue)).toBe(true);

        await nodeFs.writeBytes(join(framesDir, "f_00000_speech.png"), pngRed);
        await nodeFs.writeBytes(join(framesDir, "f_00001_speech.png"), pngGreen);
        await nodeFs.writeBytes(join(framesDir, "f_00002_speech.png"), pngBlue);

        const wav = encodePcmToWav(new Uint8Array(48000 * 4 * 6), 48000, 2, 16);
        await nodeFs.writeBytes(join(root, "master_audio.wav"), wav);
        await nodeFs.writeBytes(
          join(root, "concat.txt"),
          new TextEncoder().encode(
            [
              "file 'frames/f_00000_speech.png'",
              "duration 2.000000",
              "file 'frames/f_00001_speech.png'",
              "duration 2.000000",
              "file 'frames/f_00002_speech.png'",
              "duration 2.000000",
              "file 'frames/f_00002_speech.png'",
            ].join("\n") + "\n",
          ),
        );

        // Exact `-vf` filtergraph generated by `src-tauri/src/video.rs::build_video_filter_graph`
        const vf = [
          "fps=30",
          "format=yuv420p",
          "fade=t=out:st=1.750:d=0.250:enable='between(t\\,1.750\\,2.000)'",
          "fade=t=in:st=2.000:d=0.250:enable='between(t\\,2.000\\,2.250)'",
          "fade=t=out:st=3.750:d=0.250:enable='between(t\\,3.750\\,4.000)'",
          "fade=t=in:st=4.000:d=0.250:enable='between(t\\,4.000\\,4.250)'",
        ].join(",");

        const outMp4 = join(root, `live_test_${label}.mp4`);
        execFileSync(
          ffmpegBin,
          [
            "-y", "-hide_banner", "-loglevel", "error",
            "-f", "concat", "-safe", "0", "-i", "concat.txt",
            "-i", "master_audio.wav",
            "-vf", vf,
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2",
            "-movflags", "+faststart", "-shortest",
            outMp4,
          ],
          { cwd: root },
        );

        const probeJson = JSON.parse(
          execFileSync(ffprobeBin, [
            "-v", "error",
            "-show_entries", "format=duration:stream=codec_type,codec_name,width,height,sample_rate,channels",
            "-of", "json",
            outMp4,
          ]).toString("utf8"),
        ) as {
          streams: { codec_type: string; codec_name: string; width?: number; height?: number; sample_rate?: string; channels?: number }[];
          format: { duration: string };
        };

        const vStream = probeJson.streams.find((s) => s.codec_type === "video");
        const aStream = probeJson.streams.find((s) => s.codec_type === "audio");
        expect(vStream?.codec_name).toBe("h264");
        expect(vStream?.width).toBe(width);
        expect(vStream?.height).toBe(height);
        expect(aStream?.codec_name).toBe("aac");
        expect(aStream?.sample_rate).toBe("48000");
        expect(aStream?.channels).toBe(2);
        expect(Number(probeJson.format.duration)).toBeCloseTo(6.0, 1);

        // CRITICAL PIXEL CHECK: verify decoded MP4 frames are bright scene colors, NOT solid black (0,0,0)!
        const [r1, g1, b1] = decodeMp4FrameCenterRgb(outMp4, width, height, 0.5);
        expect(r1).toBeGreaterThan(180);
        expect(g1).toBeLessThan(70);
        expect(b1).toBeLessThan(70);

        const [rf, gf, bf] = decodeMp4FrameCenterRgb(outMp4, width, height, 2.0);
        expect(Math.max(rf, gf, bf)).toBeLessThan(20); // smooth fade-to-black dip right at boundary

        const [r2, g2, b2] = decodeMp4FrameCenterRgb(outMp4, width, height, 3.0);
        expect(g2).toBeGreaterThan(175);
        expect(r2).toBeLessThan(70);
        expect(b2).toBeLessThan(90);

        const [r3, g3, b3] = decodeMp4FrameCenterRgb(outMp4, width, height, 5.2);
        expect(b3).toBeGreaterThan(185);
        expect(r3).toBeLessThan(70);
        expect(g3).toBeLessThan(110);
      }
    },
  );
});
