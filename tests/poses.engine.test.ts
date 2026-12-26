import { deflateSync } from "node:zlib";
import { unlink } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { loadCharacterImage, loadCharacterPosePackAssets } from "../src/app/characterImage";
import { AnalysisBuilder } from "../src/core/analysis/builder";
import { EMOTIONS, type Emotion } from "../src/core/analysis/types";
import { createDefaultAudioManifest } from "../src/core/audio/engine";
import { encodePcmToWav } from "../src/core/audio/wav";
import { createDefaultBackgroundManifest, saveLocationBackground } from "../src/core/backgrounds/engine";
import { join } from "../src/core/fs";
import {
  CHARACTER_POSE_KEYS,
  filterRecognizedPoseFiles,
  parsePoseFileName,
  posePackInputSnapshot,
  resolveCharacterPoseKey,
  type CharacterPoseKey,
} from "../src/core/poses";
import { checkProject, defaultMoviePath } from "../src/core/projectCheck";
import { ProjectRepository } from "../src/core/repository";
import { assembleShortsTrailer, buildTrailerVideoTimeline } from "../src/core/shorts/assembler";
import { resolveSceneBeatCharacters, type CharacterPoseAssetMap } from "../src/core/video/characterPoses";
import {
  buildPoseAnchor,
  calibratePosePackAnchors,
  renderVideoFrame,
  type AlphaBounds,
  type LoadedImageAsset,
} from "../src/core/video/compositor";
import { exportProjectVideo } from "../src/core/video/exporter";
import { computeFrameLayout } from "../src/core/video/layout";
import { inspectMovie, inspectShort, movieInputs, recordMovie, recordShort, shortInputs } from "../src/core/video/movieStamp";
import { generateSrt } from "../src/core/video/srt";
import { buildVideoTimeline } from "../src/core/video/timeline";
import { nodeFs, tempRoot } from "./helpers/nodeFs";
import { fakePlatform } from "./helpers/platform";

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

/** Builds a real synthetic RGBA PNG with a transparent background and an opaque figure rectangle. */
function makeSyntheticPosePng(opts: {
  width: number;
  height: number;
  figureRect: { x: number; y: number; w: number; h: number };
  color: [number, number, number];
}): Uint8Array {
  const { width, height, figureRect, color } = opts;
  const rowLen = 1 + width * 4;
  const raw = new Uint8Array(rowLen * height);
  for (let y = 0; y < height; y++) {
    const base = y * rowLen;
    raw[base] = 0;
    const inY = y >= figureRect.y && y < figureRect.y + figureRect.h;
    for (let x = 0; x < width; x++) {
      const px = base + 1 + x * 4;
      const inX = inY && x >= figureRect.x && x < figureRect.x + figureRect.w;
      if (inX) {
        raw[px] = color[0];
        raw[px + 1] = color[1];
        raw[px + 2] = color[2];
        raw[px + 3] = 255;
      } else {
        raw[px + 3] = 0;
      }
    }
  }
  const makeChunk = (tag: string, data: Uint8Array): Uint8Array => {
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
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const c1 = makeChunk("IHDR", ihdr);
  const c2 = makeChunk("IDAT", new Uint8Array(deflateSync(raw, { level: 1 })));
  const c3 = makeChunk("IEND", new Uint8Array(0));
  const png = new Uint8Array(sig.length + c1.length + c2.length + c3.length);
  let off = 0;
  for (const part of [sig, c1, c2, c3]) {
    png.set(part, off);
    off += part.length;
  }
  return png;
}

describe("Character Pose Packs: deterministic emotion mapping, fallbacks, layout stability, persistence & export", () => {
  it("parses pose filenames case-insensitively and filters folder contents in canonical order", () => {
    expect(parsePoseFileName("neutral.png")).toBe("neutral");
    expect(parsePoseFileName("/Users/test/Maya/Angry.PNG")).toBe("angry");
    expect(parsePoseFileName("speaking.jpg")).toBeNull();
    expect(parsePoseFileName("jumping.png")).toBeNull();

    const pngA = makeSyntheticPosePng({ width: 32, height: 48, figureRect: { x: 8, y: 8, w: 16, h: 32 }, color: [200, 50, 50] });
    const pngB = makeSyntheticPosePng({ width: 32, height: 48, figureRect: { x: 8, y: 8, w: 16, h: 32 }, color: [50, 200, 50] });
    const { recognized, ignoredNames } = filterRecognizedPoseFiles([
      { name: "thinking.png", bytes: pngA },
      { name: "readme.txt", bytes: new Uint8Array([1, 2]) },
      { name: "Neutral.PNG", bytes: pngB },
      { name: "extra_pose.png", bytes: pngA },
    ]);
    expect(recognized.map((r) => r.key)).toEqual(["neutral", "thinking"]);
    expect(ignoredNames.sort()).toEqual(["extra_pose.png", "readme.txt"]);
  });

  it("maps every existing dialogue emotion deterministically with partial pose packs, falls back safely, and keeps listeners neutral", () => {
    const dummyImg = (name: string) => ({
      file: `characters/poses/${"a".repeat(64)}.png`,
      mime: "image/png" as const,
      bytes: 128,
      sha256: "a".repeat(64),
      originalName: name,
      addedAt: "2026-12-26T00:00:00Z",
    });

    // Full 9-pose pack
    const fullPack = {
      addedAt: "2026-12-26T00:00:00Z",
      poses: Object.fromEntries(CHARACTER_POSE_KEYS.map((k) => [k, dummyImg(`${k}.png`)])) as Record<
        CharacterPoseKey,
        ReturnType<typeof dummyImg>
      >,
    };

    const fullSpeakerResolved = Object.fromEntries(
      EMOTIONS.map((emo) => [emo, resolveCharacterPoseKey({ posePack: fullPack }, { isSpeaking: true, emotion: emo })]),
    ) as Record<Emotion, CharacterPoseKey | null>;

    expect(fullSpeakerResolved).toEqual({
      neutral: "speaking",
      happy: "speaking",
      sad: "sad",
      angry: "angry",
      surprised: "surprised",
      scared: "surprised",
      excited: "pointing",
      thoughtful: "thinking",
    });

    // Listener ALWAYS uses neutral regardless of the active line's emotion!
    for (const emo of EMOTIONS) {
      expect(resolveCharacterPoseKey({ posePack: fullPack }, { isSpeaking: false, emotion: emo })).toBe("neutral");
    }

    // Partial pack 1: only neutral.png, angry.png, confused.png (no speaking.png, sad.png, thinking.png, pointing.png)
    const partialPack = {
      addedAt: "2026-12-26T00:00:00Z",
      poses: {
        neutral: dummyImg("neutral.png"),
        angry: dummyImg("angry.png"),
        confused: dummyImg("confused.png"),
      },
    };
    expect(resolveCharacterPoseKey({ posePack: partialPack }, { isSpeaking: true, emotion: "angry" })).toBe("angry");
    expect(resolveCharacterPoseKey({ posePack: partialPack }, { isSpeaking: true, emotion: "surprised" })).toBe("confused");
    expect(resolveCharacterPoseKey({ posePack: partialPack }, { isSpeaking: true, emotion: "scared" })).toBe("confused");
    expect(resolveCharacterPoseKey({ posePack: partialPack }, { isSpeaking: true, emotion: "thoughtful" })).toBe("confused");
    // sad & happy & excited have no direct pose and no speaking.png -> fall back cleanly to neutral.png
    expect(resolveCharacterPoseKey({ posePack: partialPack }, { isSpeaking: true, emotion: "sad" })).toBe("neutral");
    expect(resolveCharacterPoseKey({ posePack: partialPack }, { isSpeaking: true, emotion: "happy" })).toBe("neutral");
    expect(resolveCharacterPoseKey({ posePack: partialPack }, { isSpeaking: true, emotion: "excited" })).toBe("neutral");

    // Partial pack 2: no neutral.png at all (only angry.png and speaking.png)
    const noNeutralPack = {
      addedAt: "2026-12-26T00:00:00Z",
      poses: {
        speaking: dummyImg("speaking.png"),
        angry: dummyImg("angry.png"),
      },
    };
    // Speaking uses angry / speaking
    expect(resolveCharacterPoseKey({ posePack: noNeutralPack }, { isSpeaking: true, emotion: "angry" })).toBe("angry");
    expect(resolveCharacterPoseKey({ posePack: noNeutralPack }, { isSpeaking: true, emotion: "sad" })).toBe("speaking");
    // Listener looks for neutral -> missing -> returns null so caller uses character's own cutout/original PNG (never speaking/angry!)
    expect(resolveCharacterPoseKey({ posePack: noNeutralPack }, { isSpeaking: false, emotion: "angry" })).toBeNull();

    // Manual emotion override & fixedPose override
    const overriddenPack = {
      ...fullPack,
      overrides: { happy: "hello" as const, scared: "confused" as const },
    };
    expect(resolveCharacterPoseKey({ posePack: overriddenPack }, { isSpeaking: true, emotion: "happy" })).toBe("hello");
    expect(resolveCharacterPoseKey({ posePack: overriddenPack }, { isSpeaking: true, emotion: "scared" })).toBe("confused");

    const fixedPack = { ...fullPack, fixedPose: "thinking" as const };
    expect(resolveCharacterPoseKey({ posePack: fixedPack }, { isSpeaking: true, emotion: "angry" })).toBe("thinking");
    expect(resolveCharacterPoseKey({ posePack: fixedPack }, { isSpeaking: false, emotion: "angry" })).toBe("thinking");
  });

  it("prevents scale and position jumps across poses with different transparent borders while leaving legacy characters byte-identical", () => {
    // Pose A: tightly cropped 300×600 PNG where character fills almost the entire frame (x: 30..270, y: 10..590, figure height = 580)
    const boundsTight: AlphaBounds = {
      minX: 30,
      minY: 10,
      maxX: 270,
      maxY: 590,
      width: 240,
      height: 580,
      centerX: 150,
    };
    const anchorTight = buildPoseAnchor(boundsTight, 300, 600)!;

    // Pose B: wide padded 1000×1000 PNG with an outstretched pointing arm on the right, where the same body
    // has visible height = 500 (y: 350..850) and torso center at x = 420 (asymmetric transparent padding!)
    const boundsPadded: AlphaBounds = {
      minX: 280,
      minY: 350,
      maxX: 740,
      maxY: 850,
      width: 460,
      height: 500,
      centerX: 420,
    };
    const anchorPadded = buildPoseAnchor(boundsPadded, 1000, 1000)!;

    const assetTight: LoadedImageAsset = {
      element: { tag: "tight" } as unknown as HTMLImageElement,
      width: 300,
      height: 600,
      hasAlpha: true,
      poseAnchor: anchorTight,
    };
    const assetPadded: LoadedImageAsset = {
      element: { tag: "padded" } as unknown as HTMLImageElement,
      width: 1000,
      height: 1000,
      hasAlpha: true,
      poseAnchor: anchorPadded,
    };

    const poseMap: CharacterPoseAssetMap = {
      neutral: assetTight,
      pointing: assetPadded,
    };

    const charWithPoses = {
      id: "pc-maya",
      name: "Maya",
      image: {
        file: "characters/originals/maya.png",
        mime: "image/png" as const,
        bytes: 100,
        sha256: "1".repeat(64),
        originalName: "maya.png",
        addedAt: "2026-12-26T00:00:00Z",
      },
      previousImages: [],
      cutout: null,
      posePack: {
        addedAt: "2026-12-26T00:00:00Z",
        poses: {
          neutral: {
            file: `characters/poses/${"2".repeat(64)}.png`,
            mime: "image/png" as const,
            bytes: 100,
            sha256: "2".repeat(64),
            originalName: "neutral.png",
            addedAt: "2026-12-26T00:00:00Z",
          },
          pointing: {
            file: `characters/poses/${"3".repeat(64)}.png`,
            mime: "image/png" as const,
            bytes: 100,
            sha256: "3".repeat(64),
            originalName: "pointing.png",
            addedAt: "2026-12-26T00:00:00Z",
          },
        },
      },
    };

    const acMaya = { id: "ac-maya", name: "Maya", aliases: [], kind: "character" as const, imageCharacterId: "pc-maya" };

    // Resolve beat 1 (speaking neutral -> assetTight) and beat 2 (speaking excited -> assetPadded)
    const beat1 = resolveSceneBeatCharacters({
      sceneCharacterIds: ["ac-maya"],
      analysisCharacters: [acMaya],
      projectCharacters: [charWithPoses],
      charAssets: { "pc-maya": assetTight },
      charPoseAssets: { "pc-maya": poseMap },
      charHasAlpha: { "pc-maya": true },
      activeSpeakerId: "ac-maya",
      emotion: "neutral",
      isSpeech: true,
    });
    const beat2 = resolveSceneBeatCharacters({
      sceneCharacterIds: ["ac-maya"],
      analysisCharacters: [acMaya],
      projectCharacters: [charWithPoses],
      charAssets: { "pc-maya": assetTight },
      charPoseAssets: { "pc-maya": poseMap },
      charHasAlpha: { "pc-maya": true },
      activeSpeakerId: "ac-maya",
      emotion: "excited",
      isSpeech: true,
    });

    expect(beat1.selectedPoseKeys["ac-maya"]).toBe("neutral");
    expect(beat2.selectedPoseKeys["ac-maya"]).toBe("pointing");

    // 1. Slot layout box MUST be 100% identical across both poses despite 300x600 vs 1000x1000 PNG dimensions!
    const layout1 = computeFrameLayout({
      format: "16:9",
      characters: beat1.layoutChars,
      activeSpeakerId: "ac-maya",
      subtitleText: "Line 1",
      subtitlePosition: "above_speaker",
    });
    const layout2 = computeFrameLayout({
      format: "16:9",
      characters: beat2.layoutChars,
      activeSpeakerId: "ac-maya",
      subtitleText: "Line 1",
      subtitlePosition: "above_speaker",
    });
    expect(layout1.characters[0]!.box).toEqual(layout2.characters[0]!.box);
    expect(layout1.subtitle!.box).toEqual(layout2.subtitle!.box);

    // 2. Verify drawn figure feet Y, figure visible height, and torso center X on canvas match without jumps!
    const drawCalls: { el: unknown; dx: number; dy: number; dw: number; dh: number }[] = [];
    const mockCtx = {
      clearRect: () => {},
      createLinearGradient: () => ({ addColorStop: () => {} }),
      createRadialGradient: () => ({ addColorStop: () => {} }),
      fillRect: () => {},
      save: () => {},
      restore: () => {},
      beginPath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      arcTo: () => {},
      arc: () => {},
      closePath: () => {},
      fill: () => {},
      stroke: () => {},
      clip: () => {},
      translate: () => {},
      scale: () => {},
      measureText: (s: string) => ({ width: s.length * 14 }),
      fillText: () => {},
      strokeText: () => {},
      drawImage: (el: unknown, dx: number, dy: number, dw: number, dh: number) => {
        drawCalls.push({ el, dx, dy, dw, dh });
      },
      filter: "none",
    } as unknown as CanvasRenderingContext2D;

    const fakeCanvas = {
      width: 1920,
      height: 1080,
      getContext: () => mockCtx,
    } as unknown as HTMLCanvasElement;

    renderVideoFrame(fakeCanvas, layout1, { background: null, characters: beat1.mappedAssets });
    renderVideoFrame(fakeCanvas, layout2, { background: null, characters: beat2.mappedAssets });

    expect(drawCalls).toHaveLength(2);
    const d1 = drawCalls[0]!;
    const d2 = drawCalls[1]!;

    // Actual rendered visible figure height, feet Y, and torso center X in 1920×1080 canvas pixels:
    const visHeight1 = d1.dh * (boundsTight.height / assetTight.height);
    const visHeight2 = d2.dh * (boundsPadded.height / assetPadded.height);
    const footY1 = d1.dy + d1.dh * (boundsTight.maxY / assetTight.height);
    const footY2 = d2.dy + d2.dh * (boundsPadded.maxY / assetPadded.height);
    const centerX1 = d1.dx + d1.dw * (boundsTight.centerX / assetTight.width);
    const centerX2 = d2.dx + d2.dw * (boundsPadded.centerX / assetPadded.width);

    expect(visHeight1).toBeCloseTo(visHeight2, 3);
    expect(footY1).toBeCloseTo(footY2, 3);
    expect(centerX1).toBeCloseTo(centerX2, 3);

    // 3. Legacy character without posePack draws with exact classic math (no poseAnchor)
    drawCalls.length = 0;
    const legacyAsset: LoadedImageAsset = {
      element: { tag: "legacy" } as unknown as HTMLImageElement,
      width: 400,
      height: 800,
      hasAlpha: true,
    };
    const legacyChar = { ...charWithPoses, id: "pc-leg", posePack: undefined };
    const acLeg = { ...acMaya, id: "ac-leg", imageCharacterId: "pc-leg" };
    const legacyBeat = resolveSceneBeatCharacters({
      sceneCharacterIds: ["ac-leg"],
      analysisCharacters: [acLeg],
      projectCharacters: [legacyChar],
      charAssets: { "pc-leg": legacyAsset },
      charHasAlpha: { "pc-leg": true },
      activeSpeakerId: "ac-leg",
      emotion: "angry",
      isSpeech: true,
    });
    expect(legacyBeat.layoutChars[0]!.imageAspect).toBeCloseTo(0.5, 5);
    const legacyLayout = computeFrameLayout({
      format: "16:9",
      characters: legacyBeat.layoutChars,
      activeSpeakerId: "ac-leg",
      subtitleText: "",
      subtitlePosition: "above_speaker",
    });
    renderVideoFrame(fakeCanvas, legacyLayout, { background: null, characters: legacyBeat.mappedAssets });
    const dl = drawCalls[0]!;
    const box = legacyLayout.characters[0]!.box;
    const expectedScale = Math.min(box.width / 400, box.height / 800);
    expect(dl.dw).toBeCloseTo(400 * expectedScale, 4);
    expect(dl.dh).toBeCloseTo(800 * expectedScale, 4);
    expect(dl.dx).toBeCloseTo(box.x + (box.width - dl.dw) / 2, 4);
    expect(dl.dy).toBeCloseTo(box.y + (box.height - dl.dh), 4);
  });

  it("uses ONE uniform pack-wide scale across same-canvas 2048×2048 libraries (M05 & Maya proportions), preserving real pose height differences without face/body zoom jumps", () => {
    const CANVAS = 2048;
    const makeSameCanvasEntry = (key: CharacterPoseKey, visibleH: number, visibleW = 780, footY = 1980, centerX = 1024) => {
      const bounds: AlphaBounds = {
        minX: centerX - visibleW / 2,
        maxX: centerX + visibleW / 2,
        minY: footY - visibleH,
        maxY: footY,
        width: visibleW,
        height: visibleH,
        centerX,
      };
      const asset: LoadedImageAsset = {
        element: { tag: key } as unknown as HTMLImageElement,
        width: CANVAS,
        height: CANVAS,
        hasAlpha: true,
      };
      return { key, asset, bounds };
    };

    const drawCalls: { el: unknown; dx: number; dy: number; dw: number; dh: number }[] = [];
    const mockCtx = {
      clearRect: () => {},
      createLinearGradient: () => ({ addColorStop: () => {} }),
      createRadialGradient: () => ({ addColorStop: () => {} }),
      fillRect: () => {},
      save: () => {},
      restore: () => {},
      beginPath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      arcTo: () => {},
      arc: () => {},
      closePath: () => {},
      fill: () => {},
      stroke: () => {},
      clip: () => {},
      translate: () => {},
      scale: () => {},
      measureText: (s: string) => ({ width: s.length * 14 }),
      fillText: () => {},
      strokeText: () => {},
      drawImage: (el: unknown, dx: number, dy: number, dw: number, dh: number) => {
        drawCalls.push({ el, dx, dy, dw, dh });
      },
      filter: "none",
    } as unknown as CanvasRenderingContext2D;
    const fakeCanvas = { width: 1920, height: 1080, getContext: () => mockCtx } as unknown as HTMLCanvasElement;

    // 1. M05 real library proportions on 2048×2048: neutral 1427/2048, angry 1655/2048, speaking 1358/2048
    const m05Calibrated = calibratePosePackAnchors(
      [
        makeSameCanvasEntry("neutral", 1427, 760, 1980, 1024),
        makeSameCanvasEntry("angry", 1655, 890, 1980, 1048), // leaning/raised gesture with shifted bbox center
        makeSameCanvasEntry("speaking", 1358, 750, 1980, 1018),
      ],
      { neutralKey: "neutral", speakingKey: "speaking" },
    );

    const slotLayout = computeFrameLayout({
      format: "16:9",
      characters: [{ id: "m05", name: "M05", hasImage: true, hasAlpha: true, imageAspect: 0.72 }],
      activeSpeakerId: "m05",
      subtitleText: "Тест M05",
      subtitlePosition: "above_speaker",
    });

    drawCalls.length = 0;
    renderVideoFrame(fakeCanvas, slotLayout, { background: null, characters: { m05: m05Calibrated.neutral } });
    renderVideoFrame(fakeCanvas, slotLayout, { background: null, characters: { m05: m05Calibrated.angry } });
    renderVideoFrame(fakeCanvas, slotLayout, { background: null, characters: { m05: m05Calibrated.speaking } });

    const [dM05Neutral, dM05Angry, dM05Speaking] = drawCalls;
    // Pixel scale (dw & dh of the 2048×2048 canvas) MUST be 100% identical across all three poses (zero face/head zoom jump!)
    expect(dM05Angry!.dw).toBeCloseTo(dM05Neutral!.dw, 5);
    expect(dM05Speaking!.dw).toBeCloseTo(dM05Neutral!.dw, 5);
    expect(dM05Angry!.dh).toBeCloseTo(dM05Neutral!.dh, 5);
    expect(dM05Speaking!.dh).toBeCloseTo(dM05Neutral!.dh, 5);
    // Exact same canvas origin (dx, dy) so floor baseline & camera horizontal center never wobble!
    expect(dM05Angry!.dx).toBeCloseTo(dM05Neutral!.dx, 5);
    expect(dM05Speaking!.dx).toBeCloseTo(dM05Neutral!.dx, 5);
    expect(dM05Angry!.dy).toBeCloseTo(dM05Neutral!.dy, 5);
    expect(dM05Speaking!.dy).toBeCloseTo(dM05Neutral!.dy, 5);

    // Real height differences are preserved faithfully in rendered pixels (NOT stretched to one equal height!):
    const m05Scale = dM05Neutral!.dh / CANVAS;
    const renderedHNeutral = 1427 * m05Scale;
    const renderedHAngry = 1655 * m05Scale;
    const renderedHSpeaking = 1358 * m05Scale;
    expect(renderedHAngry / renderedHNeutral).toBeCloseTo(1655 / 1427, 5);
    expect(renderedHSpeaking / renderedHNeutral).toBeCloseTo(1358 / 1427, 5);
    // Tallest pose (angry 1655) fits cleanly inside the slot height (94% of box.height)
    expect(renderedHAngry).toBeCloseTo(slotLayout.characters[0]!.box.height * 0.94, 3);

    // 2. Maya real library proportions on 2048×2048: neutral 1664/2048, surprised 1532/2048, thinking 1768/2048,
    //    PLUS a mixed-size 600×900 fallback frame in the same pack to verify safe mixed-resolution fallback!
    const mayaEntries = [
      makeSameCanvasEntry("neutral", 1664, 740, 1990, 1020),
      makeSameCanvasEntry("surprised", 1532, 810, 1990, 1025),
      makeSameCanvasEntry("thinking", 1768, 770, 1990, 1016),
      {
        key: "hello" as CharacterPoseKey,
        asset: {
          element: { tag: "hello_diff_size" } as unknown as HTMLImageElement,
          width: 600,
          height: 900,
          hasAlpha: true,
        },
        bounds: {
          minX: 120,
          maxX: 480,
          minY: 60,
          maxY: 860,
          width: 360,
          height: 800,
          centerX: 300,
        },
      },
    ];
    const mayaCalibrated = calibratePosePackAnchors(mayaEntries, { neutralKey: "neutral" });

    drawCalls.length = 0;
    renderVideoFrame(fakeCanvas, slotLayout, { background: null, characters: { m05: mayaCalibrated.neutral } });
    renderVideoFrame(fakeCanvas, slotLayout, { background: null, characters: { m05: mayaCalibrated.surprised } });
    renderVideoFrame(fakeCanvas, slotLayout, { background: null, characters: { m05: mayaCalibrated.thinking } });
    renderVideoFrame(fakeCanvas, slotLayout, { background: null, characters: { m05: mayaCalibrated.hello } });

    const [dMayaNeutral, dMayaSurprised, dMayaThinking, dMayaMixedHello] = drawCalls;
    // All three 2048×2048 Maya poses render with identical camera scale & placement
    expect(dMayaSurprised!.dw).toBeCloseTo(dMayaNeutral!.dw, 5);
    expect(dMayaThinking!.dw).toBeCloseTo(dMayaNeutral!.dw, 5);
    expect(dMayaSurprised!.dx).toBeCloseTo(dMayaNeutral!.dx, 5);
    expect(dMayaThinking!.dy).toBeCloseTo(dMayaNeutral!.dy, 5);

    const mayaScale = dMayaNeutral!.dh / CANVAS;
    expect((1532 * mayaScale) / (1664 * mayaScale)).toBeCloseTo(1532 / 1664, 5);
    expect((1768 * mayaScale) / (1664 * mayaScale)).toBeCloseTo(1768 / 1664, 5);

    // Mixed-resolution 600×900 frame safely matches Maya's neutral rendered figure height and floor baseline!
    const mayaNeutralRenderedVisH = 1664 * mayaScale;
    const mixedHelloRenderedVisH = dMayaMixedHello!.dh * (800 / 900);
    expect(mixedHelloRenderedVisH).toBeCloseTo(mayaNeutralRenderedVisH, 3);
    const mayaFloorY = dMayaNeutral!.dy + dMayaNeutral!.dh * (1990 / 2048);
    const mixedFloorY = dMayaMixedHello!.dy + dMayaMixedHello!.dh * (860 / 900);
    expect(mixedFloorY).toBeCloseTo(mayaFloorY, 3);
  });

  it("never reports a false ready status in checkProject when base PNG is missing and an incomplete pose pack cannot cover listener/pause/fallback beats", async () => {
    const root = tempRoot();
    const repo = new ProjectRepository(nodeFs, root);
    const basePng = makeSyntheticPosePng({ width: 120, height: 200, figureRect: { x: 20, y: 10, w: 80, h: 180 }, color: [200, 100, 100] });

    const proj = await repo.create({
      name: "ПроверкаБазы",
      language: "ru",
      format: "16:9",
      scriptText: "Майя: Я злюсь!\nМакс: Спокойно.",
      scriptSource: "paste",
      characters: [
        { name: "Майя", file: { name: "maya.png", bytes: basePng } },
        { name: "Макс", file: { name: "max.png", bytes: basePng } },
      ],
    });
    const pcMaya = proj.data.characters[0]!;
    const pcMax = proj.data.characters[1]!;

    const b = new AnalysisBuilder("ru");
    const acMaya = b.character("Майя");
    acMaya.imageCharacterId = pcMaya.id;
    const acMax = b.character("Макс");
    acMax.imageCharacterId = pcMax.id;
    b.setLocation("Класс");
    b.line({ kind: "dialogue", speakerId: acMaya.id, text: "Я злюсь!", emotion: "angry", origin: "rule" });
    b.line({ kind: "dialogue", speakerId: acMax.id, text: "Спокойно.", emotion: "neutral", origin: "rule" });
    await repo.saveAnalysis(proj.dir, b.build({ method: "rules-a", scriptSha256: proj.data.script.textSha256, now: "2026-12-26T00:00:00Z" }));

    // Import an incomplete pose pack for Maya WITHOUT `neutral.png` (only `angry.png` and `speaking.png`),
    // then delete Maya's base original PNG on disk!
    await repo.setCharacterPosePack(proj.dir, pcMaya.id, {
      folderName: "MayaPartial",
      files: [
        { name: "angry.png", bytes: basePng },
        { name: "speaking.png", bytes: basePng },
      ],
    });
    await unlink(join(proj.dir, pcMaya.image.file));

    const dataWithoutNeutral = (await repo.load(proj.dir)).data;
    // Maya needs `neutral` during the pause after line 1 AND while listening to Max on line 2 -> falls back to missing base PNG -> MUST report broken!
    const checkBroken = await checkProject(repo, nodeFs, proj.dir, dataWithoutNeutral);
    expect(checkBroken.broken).toEqual(["Майя"]);

    // Once `neutral.png` is present in Maya's pose pack, every speaking, pause, and listener beat for Maya resolves to an existing pose PNG on disk
    const neutralPng = makeSyntheticPosePng({ width: 120, height: 200, figureRect: { x: 25, y: 10, w: 70, h: 180 }, color: [100, 200, 120] });
    await repo.setCharacterPosePack(proj.dir, pcMaya.id, {
      folderName: "MayaCompleteForScene",
      files: [
        { name: "neutral.png", bytes: neutralPng },
        { name: "angry.png", bytes: basePng },
      ],
    });
    const dataWithNeutral = (await repo.load(proj.dir)).data;
    const checkCovered = await checkProject(repo, nodeFs, proj.dir, dataWithNeutral);
    expect(checkCovered.broken).toEqual([]);
  });

  it("persists pose copies inside project, round-trips across reload, never substitutes other characters, shares selection across preview, full MP4, and Shorts, and updates export freshness", async () => {
    const root = tempRoot();
    const p = fakePlatform(root);
    const repo = new ProjectRepository(nodeFs, root);

    const mayaOrig = makeSyntheticPosePng({ width: 200, height: 400, figureRect: { x: 40, y: 20, w: 120, h: 360 }, color: [220, 80, 120] });
    const m01Orig = makeSyntheticPosePng({ width: 200, height: 400, figureRect: { x: 40, y: 20, w: 120, h: 360 }, color: [60, 130, 230] });

    const proj = await repo.create({
      name: "ПозыТест",
      language: "ru",
      format: "16:9",
      scriptText: "Майя: Что происходит?!\nМакс: Успокойся, сейчас разберёмся.\nМайя: Это возмутительно!",
      scriptSource: "paste",
      characters: [
        { name: "Майя", file: { name: "maya_base.png", bytes: mayaOrig } },
        { name: "Макс", file: { name: "m01_base.png", bytes: m01Orig } },
      ],
    });

    const pcMaya = proj.data.characters[0]!;
    const pcMax = proj.data.characters[1]!;

    const b = new AnalysisBuilder("ru");
    const acMaya = b.character("Майя");
    acMaya.imageCharacterId = pcMaya.id;
    const acMax = b.character("Макс");
    acMax.imageCharacterId = pcMax.id;

    b.setLocation("Холл", "Светлый холл");
    const l1 = b.line({ kind: "dialogue", speakerId: acMaya.id, text: "Что происходит?!", emotion: "surprised", origin: "ai" });
    const l2 = b.line({ kind: "dialogue", speakerId: acMax.id, text: "Успокойся, сейчас разберёмся.", emotion: "thoughtful", origin: "ai" });
    const l3 = b.line({ kind: "dialogue", speakerId: acMaya.id, text: "Это возмутительно!", emotion: "angry", origin: "ai" });

    const analysis = b.build({ method: "gemini-generated", scriptSha256: proj.data.script.textSha256, now: "2026-12-26T00:00:00Z" });
    await repo.saveAnalysis(proj.dir, analysis);

    const audio = createDefaultAudioManifest(() => "2026-12-26T00:00:00Z");
    const wav = encodePcmToWav(new Uint8Array(24000 * 2 * 2), 24000, 1, 16); // 2.0s
    for (const line of [l1, l2, l3]) {
      audio.lines[line.id] = {
        lineId: line.id,
        engine: "gemini",
        file: `audio/lines/${line.id}.wav`,
        cacheKey: `k_${line.id}`,
        durationSec: 2.0,
        sampleRate: 24000,
        channels: 1,
        bitsPerSample: 16,
        bytes: wav.byteLength,
        model: "gemini-3.8-flash-tts",
        voiceName: "Aoede",
        createdAt: "2026-12-26T00:00:00Z",
      };
      await repo.saveLineAudio(proj.dir, `audio/lines/${line.id}.wav`, wav, audio);
    }

    const bgSaved = await saveLocationBackground({
      dir: proj.dir,
      manifest: createDefaultBackgroundManifest("2026-12-26T00:00:00Z"),
      location: analysis.locations[0]!,
      file: {
        name: "hall.png",
        bytes: makeSyntheticPosePng({ width: 1920, height: 1080, figureRect: { x: 0, y: 0, w: 1920, h: 1080 }, color: [30, 40, 60] }),
      },
      repo,
      now: () => "2026-12-26T00:00:00Z",
    });

    // Legacy snapshot BEFORE importing any pose pack:
    const timelineBefore = buildVideoTimeline({
      project: proj.data,
      analysis,
      audioManifest: audio,
      backgroundManifest: bgSaved.manifest,
    });
    const srtBefore = generateSrt(timelineBefore);
    const digestLegacy = await movieInputs(proj.data, analysis, audio, bgSaved.manifest);
    expect(posePackInputSnapshot(undefined)).toBeUndefined();

    // Record a tracked movie export before pose import
    const movieOut = defaultMoviePath(proj.dir, proj.data);
    await nodeFs.writeBytes(movieOut, new Uint8Array(2048));
    await recordMovie(nodeFs, proj.dir, movieOut, digestLegacy);
    expect((await inspectMovie(nodeFs, proj.dir, movieOut, digestLegacy)).state).toBe("unchanged");

    // Import incomplete pose pack ONLY for Maya (neutral, speaking, angry — intentionally NO surprised.png!)
    // Leave Max WITHOUT any pose pack to prove Max stays on his own base PNG and never borrows Maya's poses!
    const mayaNeutral = makeSyntheticPosePng({ width: 240, height: 420, figureRect: { x: 50, y: 30, w: 140, h: 370 }, color: [250, 100, 100] });
    const mayaSpeaking = makeSyntheticPosePng({ width: 240, height: 420, figureRect: { x: 50, y: 30, w: 140, h: 370 }, color: [250, 150, 100] });
    const mayaAngry = makeSyntheticPosePng({ width: 320, height: 460, figureRect: { x: 70, y: 50, w: 180, h: 370 }, color: [255, 20, 20] });

    await repo.setCharacterPosePack(proj.dir, pcMaya.id, {
      folderName: "/Users/external/Documents/Roblox Story Studio/characters/female/Maya",
      files: [
        { name: "neutral.png", bytes: mayaNeutral },
        { name: "speaking.png", bytes: mayaSpeaking },
        { name: "angry.png", bytes: mayaAngry },
        { name: "unrecognized.png", bytes: mayaOrig },
      ],
    });

    // Reload project from disk ("reopen" check)
    const reloaded = await repo.load(proj.dir);
    const savedMaya = reloaded.data.characters.find((c) => c.id === pcMaya.id)!;
    const savedMax = reloaded.data.characters.find((c) => c.id === pcMax.id)!;

    // External directory path is stripped to clean folder basename; copies live inside characters/poses/<sha256>.png
    expect(savedMaya.posePack?.folderName).toBe("Maya");
    expect(Object.keys(savedMaya.posePack!.poses)).toEqual(["neutral", "speaking", "angry"]);
    for (const img of Object.values(savedMaya.posePack!.poses)) {
      expect(img!.file).toMatch(/^characters\/poses\/[a-f0-9]{64}\.png$/);
      expect(await nodeFs.exists(join(proj.dir, img!.file))).toBe(true);
    }
    expect(savedMax.posePack).toBeUndefined();

    // Timings, timeline, and SRT subtitles MUST remain 100% unchanged!
    const timelineAfter = buildVideoTimeline({
      project: reloaded.data,
      analysis,
      audioManifest: audio,
      backgroundManifest: bgSaved.manifest,
    });
    expect(timelineAfter).toEqual(timelineBefore);
    expect(generateSrt(timelineAfter)).toBe(srtBefore);

    // Export freshness MUST detect that Maya's poses changed!
    const digestWithPoses = await movieInputs(reloaded.data, analysis, audio, bgSaved.manifest);
    expect(digestWithPoses).not.toBe(digestLegacy);
    expect((await inspectMovie(nodeFs, proj.dir, movieOut, digestWithPoses)).state).toBe("changed");
    expect((await checkProject(repo, nodeFs, proj.dir, reloaded.data)).exportInfo.state).toBe("changed");

    // Shorts freshness ALSO tracks pose changes and manual overrides!
    const shortsPlan = assembleShortsTrailer({
      analysis,
      audioManifest: audio,
      backgroundManifest: bgSaved.manifest,
    });
    const shortsTl = buildTrailerVideoTimeline({
      project: reloaded.data,
      analysis,
      plan: shortsPlan,
      audioManifest: audio,
      backgroundManifest: bgSaved.manifest,
    });
    const shortOut = join(proj.dir, "renders", "shorts_test.mp4");
    await nodeFs.writeBytes(shortOut, new Uint8Array(2048));
    const shortDigest1 = await shortInputs(digestWithPoses, shortsTl, "above_speaker", "standard");
    await recordShort(nodeFs, shortOut, shortDigest1);
    expect(await inspectShort(nodeFs, shortOut, shortDigest1)).toBe("unchanged");

    // Change manual emotion override on Maya -> both Full Movie and Shorts freshness turn "changed"
    await repo.updateCharacterPoseSettings(proj.dir, pcMaya.id, {
      emotionOverride: { emotion: "surprised", pose: "angry" },
    });
    const afterOverride = (await repo.load(proj.dir)).data;
    const digestOverridden = await movieInputs(afterOverride, analysis, audio, bgSaved.manifest);
    expect(digestOverridden).not.toBe(digestWithPoses);
    const shortDigest2 = await shortInputs(digestOverridden, shortsTl, "above_speaker", "standard");
    expect(await inspectShort(nodeFs, shortOut, shortDigest2)).toBe("changed");

    // Reset manual override -> digest returns to exact automatic pose pack digest!
    await repo.updateCharacterPoseSettings(proj.dir, pcMaya.id, { resetManual: true });
    const afterReset = (await repo.load(proj.dir)).data;
    expect(await movieInputs(afterReset, analysis, audio, bgSaved.manifest)).toBe(digestWithPoses);
    expect(await inspectShort(nodeFs, shortOut, shortDigest1)).toBe("unchanged");

    // Load pose assets via repository loader and verify active speaker vs listener switching across lines & pause beats
    const customDecode = async (bytes: Uint8Array) => {
      const tag =
        bytes.length === mayaNeutral.length && bytes.every((v, i) => v === mayaNeutral[i])
          ? "maya:neutral"
          : bytes.length === mayaSpeaking.length && bytes.every((v, i) => v === mayaSpeaking[i])
            ? "maya:speaking"
            : bytes.length === mayaAngry.length && bytes.every((v, i) => v === mayaAngry[i])
              ? "maya:angry"
              : bytes.length === m01Orig.length && bytes.every((v, i) => v === m01Orig[i])
                ? "max:base"
                : "maya:base";
      return {
        asset: {
          element: { tag } as unknown as HTMLImageElement,
          width: 240,
          height: 420,
          hasAlpha: true,
        },
        revoke: () => {},
      };
    };

    const mayaBaseHandle = await loadCharacterImage(repo, proj.dir, savedMaya, customDecode);
    const maxBaseHandle = await loadCharacterImage(repo, proj.dir, savedMax, customDecode);
    const mayaPoseHandle = await loadCharacterPosePackAssets(repo, proj.dir, savedMaya, customDecode);

    const charAssets = {
      [pcMaya.id]: mayaBaseHandle.asset,
      [pcMax.id]: maxBaseHandle.asset,
    };
    const charPoseAssets = {
      [pcMaya.id]: mayaPoseHandle.poses,
    };
    const charHasAlpha = { [pcMaya.id]: true, [pcMax.id]: true };

    const tagOf = (asset: LoadedImageAsset | undefined) => (asset?.element as unknown as { tag: string } | undefined)?.tag;

    // Line 1: Maya speaks (emotion: "surprised" -> missing surprised/confused -> falls back to "speaking"); Max listens ("max:base")
    const rLine1 = resolveSceneBeatCharacters({
      sceneCharacterIds: [acMaya.id, acMax.id],
      analysisCharacters: analysis.characters,
      projectCharacters: afterReset.characters,
      charAssets,
      charPoseAssets,
      charHasAlpha,
      activeSpeakerId: l1.speakerId,
      emotion: l1.emotion,
      isSpeech: true,
    });
    expect(tagOf(rLine1.mappedAssets[acMaya.id])).toBe("maya:speaking");
    expect(tagOf(rLine1.mappedAssets[acMax.id])).toBe("max:base");

    // Pause beat after Line 1: nobody speaks -> Maya switches to "maya:neutral", Max stays "max:base"
    const rPause1 = resolveSceneBeatCharacters({
      sceneCharacterIds: [acMaya.id, acMax.id],
      analysisCharacters: analysis.characters,
      projectCharacters: afterReset.characters,
      charAssets,
      charPoseAssets,
      charHasAlpha,
      activeSpeakerId: null,
      emotion: null,
      isSpeech: false,
    });
    expect(tagOf(rPause1.mappedAssets[acMaya.id])).toBe("maya:neutral");
    expect(tagOf(rPause1.mappedAssets[acMax.id])).toBe("max:base");

    // Line 2: Max speaks (emotion: "thoughtful" -> Max has no posePack -> stays "max:base", NEVER borrows Maya's poses!);
    // Maya is listener -> stays "maya:neutral"!
    const rLine2 = resolveSceneBeatCharacters({
      sceneCharacterIds: [acMaya.id, acMax.id],
      analysisCharacters: analysis.characters,
      projectCharacters: afterReset.characters,
      charAssets,
      charPoseAssets,
      charHasAlpha,
      activeSpeakerId: l2.speakerId,
      emotion: l2.emotion,
      isSpeech: true,
    });
    expect(tagOf(rLine2.mappedAssets[acMaya.id])).toBe("maya:neutral");
    expect(tagOf(rLine2.mappedAssets[acMax.id])).toBe("max:base");

    // Line 3: Maya speaks (emotion: "angry" -> matches "maya:angry"); Max listens ("max:base")
    const rLine3 = resolveSceneBeatCharacters({
      sceneCharacterIds: [acMaya.id, acMax.id],
      analysisCharacters: analysis.characters,
      projectCharacters: afterReset.characters,
      charAssets,
      charPoseAssets,
      charHasAlpha,
      activeSpeakerId: l3.speakerId,
      emotion: l3.emotion,
      isSpeech: true,
    });
    expect(tagOf(rLine3.mappedAssets[acMaya.id])).toBe("maya:angry");
    expect(tagOf(rLine3.mappedAssets[acMax.id])).toBe("max:base");

    // Shorts 9:16 timeline uses the exact same resolver for any sliced clip containing l3!
    const shortLine3 = shortsTl.lines.find((l) => l.lineId === l3.id);
    if (shortLine3) {
      const shortScene = shortsTl.scenes[shortLine3.sceneIndex]!;
      const rShort = resolveSceneBeatCharacters({
        sceneCharacterIds: shortScene.characterIds,
        analysisCharacters: analysis.characters,
        projectCharacters: afterReset.characters,
        charAssets,
        charPoseAssets,
        charHasAlpha,
        activeSpeakerId: shortLine3.speakerId,
        emotion: shortLine3.emotion,
        isSpeech: true,
      });
      expect(tagOf(rShort.mappedAssets[acMaya.id])).toBe("maya:angry");
    }

    // Export MP4 pipeline works end-to-end with charPoseAssets without altering durations or segments
    const exportedOut = join(proj.dir, "renders", "with_poses.mp4");
    const exportRes = await exportProjectVideo({
      dir: proj.dir,
      project: afterReset,
      analysis,
      timeline: timelineAfter,
      outputPath: exportedOut,
      quality: "standard",
      subtitlePosition: "above_speaker",
      fs: nodeFs,
      transport: p.videoExport!,
      bgAssets: {},
      charAssets,
      charPoseAssets,
      charHasAlpha,
      renderSegmentPng: async () => mayaNeutral,
    });
    expect(exportRes.outputPath).toBe(exportedOut);
    expect(p.videoExportCalls[0]!.totalDurationMs).toBe(timelineBefore.totalDurationMs);

    // Corrupt/missing pose file on disk degrades gracefully to next fallback pose without crashing
    const angryPath = join(proj.dir, savedMaya.posePack!.poses.angry!.file);
    await unlink(angryPath);
    const degradedHandle = await loadCharacterPosePackAssets(repo, proj.dir, savedMaya, customDecode);
    expect(degradedHandle.poses.angry).toBeUndefined();
    const rDegraded = resolveSceneBeatCharacters({
      sceneCharacterIds: [acMaya.id],
      analysisCharacters: analysis.characters,
      projectCharacters: afterReset.characters,
      charAssets,
      charPoseAssets: { [pcMaya.id]: degradedHandle.poses },
      charHasAlpha,
      activeSpeakerId: acMaya.id,
      emotion: "angry",
      isSpeech: true,
    });
    expect(tagOf(rDegraded.mappedAssets[acMaya.id])).toBe("maya:speaking");

    // Removing pose pack restores legacy digest byte-for-byte!
    await repo.setCharacterPosePack(proj.dir, pcMaya.id, null);
    const cleared = (await repo.load(proj.dir)).data;
    expect(cleared.characters[0]!.posePack).toBeUndefined();
    expect(await movieInputs(cleared, analysis, audio, bgSaved.manifest)).toBe(digestLegacy);
  });
});
