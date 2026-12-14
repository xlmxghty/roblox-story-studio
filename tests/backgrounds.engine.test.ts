import { describe, expect, it } from "vitest";
import { AnalysisBuilder } from "../src/core/analysis/builder";
import {
  AI_STUDIO_FALLBACK_URL,
  buildAiStudioUrl,
  buildBackgroundPrompt,
  createDefaultBackgroundManifest,
  generateLocationBackground,
  inspectBackgroundStatus,
  inspectCandidateImage,
  NANO_BANANA_MODEL_ID,
  removeLocationBackground,
  restoreLocationBackgroundVersion,
  saveLocationBackground,
} from "../src/core/backgrounds/engine";
import type { BackgroundImageGenerator } from "../src/core/backgrounds/types";
import { join } from "../src/core/fs";
import { classifyAspectRatio, readImageDimensions } from "../src/core/images";
import { ProjectRepository } from "../src/core/repository";
import { nodeFs, tempRoot } from "./helpers/nodeFs";

/** Minimal valid PNG header with exact IHDR width/height and unique payload byte so sha256 differs. */
function makePng(width: number, height: number, tag = 1): Uint8Array {
  const b = new Uint8Array(32);
  // PNG signature
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  // IHDR length = 13
  b.set([0x00, 0x00, 0x00, 0x0d], 8);
  // "IHDR"
  b.set([0x49, 0x48, 0x44, 0x52], 12);
  // width (big-endian)
  b[16] = (width >>> 24) & 0xff;
  b[17] = (width >>> 16) & 0xff;
  b[18] = (width >>> 8) & 0xff;
  b[19] = width & 0xff;
  // height (big-endian)
  b[20] = (height >>> 24) & 0xff;
  b[21] = (height >>> 16) & 0xff;
  b[22] = (height >>> 8) & 0xff;
  b[23] = height & 0xff;
  b[31] = tag & 0xff;
  return b;
}

/** Minimal JPEG with SOF0 frame encoding exact height & width. */
function makeJpeg(width: number, height: number): Uint8Array {
  const b = new Uint8Array(16);
  b[0] = 0xff;
  b[1] = 0xd8; // SOI
  b[2] = 0xff;
  b[3] = 0xc0; // SOF0
  b[4] = 0x00;
  b[5] = 0x0b; // segment length 11
  b[6] = 0x08; // precision
  b[7] = (height >>> 8) & 0xff;
  b[8] = height & 0xff;
  b[9] = (width >>> 8) & 0xff;
  b[10] = width & 0xff;
  return b;
}

/** Minimal WebP VP8X header encoding exact width & height. */
function makeWebpVp8x(width: number, height: number): Uint8Array {
  const b = new Uint8Array(30);
  b.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  b.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  b.set([0x56, 0x50, 0x38, 0x58], 12); // VP8X
  const w1 = width - 1;
  const h1 = height - 1;
  b[24] = w1 & 0xff;
  b[25] = (w1 >>> 8) & 0xff;
  b[26] = (w1 >>> 16) & 0xff;
  b[27] = h1 & 0xff;
  b[28] = (h1 >>> 8) & 0xff;
  b[29] = (h1 >>> 16) & 0xff;
  return b;
}

describe("Scene background images engine & storage", () => {
  it("parses PNG, JPEG, and WebP pixel dimensions and classifies 16:9 / 9:16 / other aspect ratios", () => {
    expect(readImageDimensions(makePng(1920, 1080))).toEqual({ width: 1920, height: 1080 });
    expect(readImageDimensions(makeJpeg(720, 1280))).toEqual({ width: 720, height: 1280 });
    expect(readImageDimensions(makeWebpVp8x(1024, 1024))).toEqual({ width: 1024, height: 1024 });

    expect(classifyAspectRatio(1920, 1080)).toBe("16:9");
    expect(classifyAspectRatio(1344, 768)).toBe("16:9");
    expect(classifyAspectRatio(1080, 1920)).toBe("9:16");
    expect(classifyAspectRatio(768, 1344)).toBe("9:16");
    expect(classifyAspectRatio(1024, 1024)).toBe("other");
  });

  it("uploads, replaces, keeps history, restores previous versions, removes safely, and never alters other locations or analysis.json", async () => {
    const root = tempRoot();
    const repo = new ProjectRepository(nodeFs, root);
    const proj = await repo.create({
      name: "BgProject",
      language: "ru",
      format: "16:9",
      scriptText: "Арина: Привет!",
      scriptSource: "paste",
      characters: [],
    });

    const b = new AnalysisBuilder("ru");
    const arina = b.character("Арина");
    b.setLocation("Кинотеатр", "Тёмный зал с большим экраном");
    b.line({ kind: "dialogue", speakerId: arina.id, text: "Привет!", origin: "ai" });
    b.setLocation("Школа", "Светлый школьный коридор");
    b.line({ kind: "dialogue", speakerId: arina.id, text: "Идём на урок!", origin: "ai" });
    const analysis = b.build({
      method: "gemini-generated",
      scriptSha256: proj.data.script.textSha256,
      now: "2026-12-14T00:00:00Z",
    });
    const loc1 = analysis.locations[0]!;
    const loc2 = analysis.locations[1]!;
    await repo.saveAnalysis(proj.dir, analysis);
    const analysisBefore = new TextDecoder().decode(await nodeFs.readBytes(join(proj.dir, "script/analysis.json")));
    const projectBefore = new TextDecoder().decode(await nodeFs.readBytes(join(proj.dir, "project.json")));

    let manifest = createDefaultBackgroundManifest("2026-12-14T10:00:00Z");

    // Upload 16:9 background for loc1 and 9:16 background for loc2
    const up1 = await saveLocationBackground({
      dir: proj.dir,
      manifest,
      location: loc1,
      file: { name: "cinema_v1.png", bytes: makePng(1920, 1080, 1) },
      repo,
      now: () => "2026-12-14T10:01:00Z",
    });
    manifest = up1.manifest;
    expect(up1.asset.aspectRatio).toBe("16:9");
    expect(up1.asset.width).toBe(1920);
    expect(up1.asset.height).toBe(1080);
    expect(await nodeFs.exists(join(proj.dir, up1.asset.file))).toBe(true);

    const up2 = await saveLocationBackground({
      dir: proj.dir,
      manifest,
      location: loc2,
      file: { name: "school_v1.jpg", bytes: makeJpeg(720, 1280) },
      repo,
      now: () => "2026-12-14T10:02:00Z",
    });
    manifest = up2.manifest;
    expect(up2.asset.aspectRatio).toBe("9:16");

    // Status checks relative to 16:9 vs 9:16 project format
    expect(inspectBackgroundStatus(manifest.locations[loc1.id], "16:9", true)).toBe("ready");
    expect(inspectBackgroundStatus(manifest.locations[loc2.id], "16:9", true)).toBe("format_mismatch");
    expect(inspectBackgroundStatus(manifest.locations[loc1.id], "9:16", true)).toBe("format_mismatch");
    expect(inspectBackgroundStatus(manifest.locations[loc2.id], "9:16", true)).toBe("ready");

    // Replace loc1 background -> old v1 moves to history[], loc2 remains completely untouched
    const up1v2 = await saveLocationBackground({
      dir: proj.dir,
      manifest,
      location: loc1,
      file: { name: "cinema_v2.png", bytes: makePng(1280, 720, 2) },
      repo,
      now: () => "2026-12-14T10:03:00Z",
    });
    manifest = up1v2.manifest;
    expect(manifest.locations[loc1.id]?.active?.id).toBe(up1v2.asset.id);
    expect(manifest.locations[loc1.id]?.history.map((h) => h.id)).toEqual([up1.asset.id]);
    expect(manifest.locations[loc2.id]?.active?.id).toBe(up2.asset.id);

    // Restore v1 from history -> v2 moves to history[]
    manifest = await restoreLocationBackgroundVersion({
      dir: proj.dir,
      manifest,
      locationId: loc1.id,
      assetId: up1.asset.id,
      repo,
      fs: nodeFs,
      now: () => "2026-12-14T10:04:00Z",
    });
    expect(manifest.locations[loc1.id]?.active?.id).toBe(up1.asset.id);
    expect(manifest.locations[loc1.id]?.history.map((h) => h.id)).toEqual([up1v2.asset.id]);

    // Remove active background for loc1 -> active becomes null, old active kept in history, loc2 untouched
    manifest = await removeLocationBackground({
      dir: proj.dir,
      manifest,
      locationId: loc1.id,
      repo,
      now: () => "2026-12-14T10:05:00Z",
    });
    expect(manifest.locations[loc1.id]?.active).toBeNull();
    expect(manifest.locations[loc1.id]?.history).toHaveLength(2);
    expect(inspectBackgroundStatus(manifest.locations[loc1.id], "16:9", false)).toBe("missing");
    expect(manifest.locations[loc2.id]?.active?.id).toBe(up2.asset.id);

    // Persisted in backgrounds/manifest.json across reload, while analysis.json and project.json are untouched
    const reloaded = await repo.loadBackgroundManifest(proj.dir);
    expect(reloaded?.locations[loc2.id]?.active?.file).toBe(up2.asset.file);
    expect(reloaded?.locations[loc1.id]?.history).toHaveLength(2);

    const analysisAfter = new TextDecoder().decode(await nodeFs.readBytes(join(proj.dir, "script/analysis.json")));
    const projectAfter = new TextDecoder().decode(await nodeFs.readBytes(join(proj.dir, "project.json")));
    expect(analysisAfter).toBe(analysisBefore);
    expect(projectAfter).toBe(projectBefore);
  });

  it("supports pluggable free AI BackgroundImageGenerator without changing storage layout", async () => {
    const root = tempRoot();
    const repo = new ProjectRepository(nodeFs, root);
    const proj = await repo.create({
      name: "AiBgHook",
      language: "ru",
      format: "9:16",
      scriptText: "Арина: Привет!",
      scriptSource: "paste",
      characters: [],
    });

    const fakeLocalGenerator: BackgroundImageGenerator = {
      id: "local-mlx-mock",
      label: "Local MLX Mock",
      async isAvailable() {
        return true;
      },
      async generate(req) {
        expect(req.format).toBe("9:16");
        expect(req.width).toBe(768);
        expect(req.height).toBe(1344);
        return {
          bytes: makePng(768, 1344, 7),
          provider: "local-mlx-mock",
          prompt: req.prompt,
        };
      },
    };

    const loc = { id: "loc_park", name: "Ночной парк", description: "Фонари и скамейки" };
    expect(buildBackgroundPrompt(loc, "9:16")).toContain("9:16");

    const res = await generateLocationBackground({
      dir: proj.dir,
      manifest: createDefaultBackgroundManifest("2026-12-14T10:00:00Z"),
      location: loc,
      format: "9:16",
      generator: fakeLocalGenerator,
      repo,
      now: () => "2026-12-14T10:10:00Z",
    });

    expect(res.asset.source).toBe("ai");
    expect(res.asset.provider).toBe("local-mlx-mock");
    expect(res.asset.aspectRatio).toBe("9:16");
    expect(await nodeFs.exists(join(proj.dir, res.asset.file))).toBe(true);
  });

  it("builds Nano Banana 3 English prompt forbidding all characters/people/reflections for both 16:9 and 9:16 and builds AI Studio URL with fallback", () => {
    const loc = { id: "loc_mall", name: "Торговый центр", description: "Яркий атриум с фонтаном и витринами" };
    const prompt16 = buildBackgroundPrompt(loc, "16:9");
    const prompt9 = buildBackgroundPrompt(loc, "9:16");

    // Location name, description, Roblox 3D style, lighting, backdrop composition
    expect(prompt16).toContain("Торговый центр");
    expect(prompt16).toContain("Яркий атриум с фонтаном и витринами");
    expect(prompt16).toMatch(/Roblox/i);
    expect(prompt16).toMatch(/cinematic lighting/i);
    expect(prompt16).toMatch(/characters can be placed on top/i);

    // Format specificity
    expect(prompt16).toMatch(/16:9.*horizontal widescreen/i);
    expect(prompt9).toMatch(/9:16.*vertical portrait/i);

    // Strict prohibitions
    for (const forbidden of [
      "NO people",
      "NO Roblox avatars",
      "NO NPCs",
      "NO humanoid figures",
      "NO silhouettes",
      "NO crowds",
      "NO faces",
      "NO hands",
      "NO human shadows",
      "NO reflections of people",
      "NO portraits or photographs of people",
      "NO text",
      "NO logos",
      "NO watermarks",
    ]) {
      expect(prompt16).toContain(forbidden);
    }

    // AI Studio URLs
    expect(buildAiStudioUrl()).toBe(`https://aistudio.google.com/prompts/new_chat?model=${NANO_BANANA_MODEL_ID}`);
    expect(buildAiStudioUrl("")).toBe(AI_STUDIO_FALLBACK_URL);

    // Candidate inspection across PNG, JPEG, WebP
    const pngOk = inspectCandidateImage({ name: "a.png", bytes: makePng(1920, 1080, 3) }, "16:9");
    expect(pngOk.mime).toBe("image/png");
    expect(pngOk.formatMatches).toBe(true);
    expect(pngOk.aspectRatio).toBe("16:9");

    const jpgMismatch = inspectCandidateImage({ name: "b.jpg", bytes: makeJpeg(720, 1280) }, "16:9");
    expect(jpgMismatch.mime).toBe("image/jpeg");
    expect(jpgMismatch.formatMatches).toBe(false);
    expect(jpgMismatch.aspectRatio).toBe("9:16");

    const webpMatch = inspectCandidateImage({ name: "c.webp", bytes: makeWebpVp8x(1024, 1024) }, "9:16");
    expect(webpMatch.mime).toBe("image/webp");
    expect(webpMatch.aspectRatio).toBe("other");
    expect(webpMatch.formatMatches).toBe(false);
  });
});
