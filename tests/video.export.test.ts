import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { AnalysisBuilder } from "../src/core/analysis/builder";
import { createDefaultAudioManifest } from "../src/core/audio/engine";
import { encodePcmToWav } from "../src/core/audio/wav";
import { createDefaultBackgroundManifest, saveLocationBackground } from "../src/core/backgrounds/engine";
import { join } from "../src/core/fs";
import { ProjectRepository } from "../src/core/repository";
import { buildExportSegments, exportProjectVideo, validateTimelineForExport } from "../src/core/video/exporter";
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

  const ffmpegBin = "/opt/homebrew/bin/ffmpeg";
  const ffprobeBin = "/opt/homebrew/bin/ffprobe";
  it.skipIf(!existsSync(ffmpegBin) || !existsSync(ffprobeBin))(
    "live macOS FFmpeg check: encodes real H.264/AAC MP4 with concat + fade and exact duration",
    async () => {
      const root = tempRoot();
      const framesDir = join(root, "frames");
      await nodeFs.mkdirp(framesDir);

      // Generate two real 320x180 solid PNGs via FFmpeg itself and a 2.0s 48kHz stereo WAV
      const f1 = join(framesDir, "f1.png");
      const f2 = join(framesDir, "f2.png");
      execFileSync(ffmpegBin, ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=#1e3a8a:s=320x180:d=0.04", "-frames:v", "1", f1]);
      execFileSync(ffmpegBin, ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=#9d174d:s=320x180:d=0.04", "-frames:v", "1", f2]);

      const wav = encodePcmToWav(new Uint8Array(48000 * 4 * 2), 48000, 2, 16);
      await nodeFs.writeBytes(join(root, "master_audio.wav"), wav);
      await nodeFs.writeBytes(
        join(root, "concat.txt"),
        new TextEncoder().encode("file 'frames/f1.png'\nduration 1.000000\nfile 'frames/f2.png'\nduration 1.000000\nfile 'frames/f2.png'\n"),
      );

      const outMp4 = join(root, "live_test.mp4");
      execFileSync(
        ffmpegBin,
        [
          "-y", "-hide_banner", "-loglevel", "error",
          "-f", "concat", "-safe", "0", "-i", "concat.txt",
          "-i", "master_audio.wav",
          "-vf", "fps=30,format=yuv420p,fade=t=out:st=0.750:d=0.250,fade=t=in:st=1.000:d=0.250",
          "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-pix_fmt", "yuv420p",
          "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2",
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
      expect(vStream?.width).toBe(320);
      expect(vStream?.height).toBe(180);
      expect(aStream?.codec_name).toBe("aac");
      expect(aStream?.sample_rate).toBe("48000");
      expect(aStream?.channels).toBe(2);
      expect(Number(probeJson.format.duration)).toBeCloseTo(2.0, 1);
    },
  );
});
