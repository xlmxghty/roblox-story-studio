import { openingMotion, pushInsByLine, STEP_MS } from "./motion";
import { reactionsByLine } from "./reactions";
import type { Analysis } from "../analysis/types";
import { join, type FileSystem } from "../fs";
import type { ProjectData } from "../types";
import { renderVideoFrame, type LoadedImageAsset } from "./compositor";
import { computeFrameLayout, type LayoutCharacterInput } from "./layout";
import {
  VideoExportError,
  type SubtitlePosition,
  type VideoExportPlan,
  type VideoExportProgress,
  type VideoExportQuality,
  type VideoExportResult,
  type VideoExportSegmentSpec,
  type VideoExportTransport,
  type VideoTimeline,
} from "./types";

function padIndex(i: number): string {
  return String(i).padStart(5, "0");
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

/** Checks that a buffer is non-empty and starts with the standard 8-byte PNG signature. */
export function isValidPngBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 32) return false;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

/**
 * Samples a lightweight 5×5 grid of pixels from a rendered `<canvas>` to verify that drawing
 * actually produced opaque content rather than leaving an empty/transparent frame.
 */
export function canvasHasVisiblePixels(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D): boolean {
  if (canvas.width <= 0 || canvas.height <= 0 || typeof ctx.getImageData !== "function") {
    return true;
  }
  try {
    const steps = 5;
    for (let gy = 0; gy < steps; gy++) {
      const y = Math.min(canvas.height - 1, Math.floor(((gy + 0.5) * canvas.height) / steps));
      for (let gx = 0; gx < steps; gx++) {
        const x = Math.min(canvas.width - 1, Math.floor(((gx + 0.5) * canvas.width) / steps));
        const px = ctx.getImageData(x, y, 1, 1).data;
        if ((px[3] ?? 0) > 0) return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * Validates that a timeline has all required non-blocking materials before invoking FFmpeg.
 * Non-blocking warnings (e.g. stale audio, opaque character PNG, aspect-ratio cover crop) do NOT block export.
 */
export function validateTimelineForExport(timeline: VideoTimeline): void {
  if (timeline.scenes.length === 0 || timeline.lines.length === 0 || timeline.totalDurationMs <= 0) {
    throw new VideoExportError("invalid_timeline", "Timeline has no included lines to export");
  }
  const blockers = timeline.issues.filter((i) => i.severity === "blocker");
  if (blockers.length > 0) {
    const codes = blockers.map((b) => b.code).join(", ");
    throw new VideoExportError("missing_files", `Project is missing required files before export: ${codes}`);
  }
}

/**
 * Converts a `VideoTimeline` into ordered frame+audio segments (speech beat + optional silent pause beat)
 * and exact fade-transition boundary timestamps (in integer ms).
 */
export function buildExportSegments(timeline: VideoTimeline): {
  segments: VideoExportSegmentSpec[];
  fadeBoundariesMs: number[];
} {
  const segments: VideoExportSegmentSpec[] = [];
  const fadeBoundariesMs: number[] = [];

  for (const scene of timeline.scenes) {
    if (scene.sceneIndex > 0 && scene.transition === "fade") {
      fadeBoundariesMs.push(scene.startMs);
    }
  }

  for (const line of timeline.lines) {
    segments.push({
      frameRelPath: `frames/f_${padIndex(line.lineIndex)}_speech.png`,
      audioFile: line.audioFile,
      durationMs: line.audioDurationMs,
      lineIndex: line.lineIndex,
      isSpeech: true,
    });
    if (line.pauseAfterMs > 0) {
      segments.push({
        frameRelPath: `frames/f_${padIndex(line.lineIndex)}_pause.png`,
        audioFile: null,
        durationMs: line.pauseAfterMs,
        lineIndex: line.lineIndex,
        isSpeech: false,
      });
    }
  }

  return { segments, fadeBoundariesMs };
}

/** Encodes a rendered `<canvas>` element into PNG bytes without retaining extra copies. */
export async function canvasToPngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => {
        if (b) resolve(b);
        else reject(new Error("Canvas PNG encoding returned null"));
      },
      "image/png",
    );
  });
  const buf =
    typeof blob.arrayBuffer === "function"
      ? await blob.arrayBuffer()
      : await new Promise<ArrayBuffer>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as ArrayBuffer);
          reader.onerror = () => reject(reader.error ?? new Error("Failed to read PNG blob"));
          reader.readAsArrayBuffer(blob);
        });
  return new Uint8Array(buf);
}

export interface ExportProjectVideoOptions {
  dir: string;
  project: ProjectData;
  analysis: Analysis;
  timeline: VideoTimeline;
  outputPath: string;
  quality: VideoExportQuality;
  subtitlePosition: SubtitlePosition;
  fs: FileSystem;
  transport: VideoExportTransport;
  /** Preloaded scene backgrounds (locationId -> image) for the Canvas compositor. */
  bgAssets: Record<string, LoadedImageAsset>;
  /** Preloaded character images (projectCharacterId -> image) for the Canvas compositor. */
  charAssets: Record<string, LoadedImageAsset>;
  /** Pre-detected character alpha transparency flags (projectCharacterId -> boolean). */
  charHasAlpha: Record<string, boolean>;
  missingBackgroundLabel?: string;
  signal?: AbortSignal;
  onProgress?: (progress: VideoExportProgress) => void;
  /** Optional custom frame renderer (used in unit tests where DOM canvas 2D is absent). */
  renderSegmentPng?: (seg: VideoExportSegmentSpec, step?: number) => Promise<Uint8Array>;
}

function makeExportJobId(): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `exp_${Date.now().toString(36)}_${rand}`;
}

function yieldFrame(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Orchestrates full local MP4 export:
 * 1. Validates timeline readiness & FFmpeg availability;
 * 2. Streams per-segment PNG frames onto disk one by one using the existing Canvas compositor (low RAM);
 * 3. Invokes Rust FFmpeg export engine (`renderMp4`) to mix normalized 48 kHz audio + encode H.264/AAC MP4;
 * 4. Supports instant cancellation at any stage and guarantees cleanup of temporary files on error/cancel.
 */
export async function exportProjectVideo(opts: ExportProjectVideoOptions): Promise<VideoExportResult> {
  const {
    dir,
    project,
    analysis,
    timeline,
    outputPath,
    quality,
    subtitlePosition,
    fs,
    transport,
    bgAssets,
    charAssets,
    charHasAlpha,
    missingBackgroundLabel,
    signal,
    onProgress,
  } = opts;

  const jobId = makeExportJobId();
  const emit = (p: Omit<VideoExportProgress, "jobId">) => onProgress?.({ jobId, ...p });

  const checkCancelled = () => {
    if (signal?.aborted) {
      throw new VideoExportError("cancelled", "Video export was cancelled");
    }
  };

  emit({ stage: "checking", percent: 0 });
  validateTimelineForExport(timeline);
  checkCancelled();

  const ffmpeg = await transport.checkFfmpeg();
  if (!ffmpeg.available) {
    throw new VideoExportError("ffmpeg_missing", ffmpeg.reason ?? "FFmpeg was not found on this Mac");
  }
  checkCancelled();

  const { segments, fadeBoundariesMs } = buildExportSegments(timeline);
  const tempRootRel = `cache/export_${jobId}`;
  const framesDirAbs = join(dir, tempRootRel, "frames");
  await fs.mkdirp(framesDirAbs);

  const motions = pushInsByLine(project, analysis);
  const reactions = reactionsByLine(project, analysis);
  const analysisCharById = new Map(analysis.characters.map((c) => [c.id, c]));
  const projectCharById = new Map(project.characters.map((c) => [c.id, c]));

  let reusableCanvas: HTMLCanvasElement | null = null;
  const defaultRenderSegment = async (seg: VideoExportSegmentSpec, step?: number): Promise<Uint8Array> => {
    if (!reusableCanvas) {
      reusableCanvas = document.createElement("canvas");
      reusableCanvas.width = timeline.width;
      reusableCanvas.height = timeline.height;
    }
    const line = timeline.lines[seg.lineIndex]!;
    const scene = timeline.scenes[line.sceneIndex]!;
    const layoutChars: LayoutCharacterInput[] = [];
    const mappedAssets: Record<string, LoadedImageAsset | undefined> = {};

    for (const charId of scene.characterIds) {
      const ac = analysisCharById.get(charId);
      if (!ac) continue;
      const pc = ac.imageCharacterId ? projectCharById.get(ac.imageCharacterId) : undefined;
      const loaded = pc ? charAssets[pc.id] : undefined;
      mappedAssets[charId] = loaded;
      const aspect = loaded && loaded.width > 0 && loaded.height > 0 ? loaded.width / loaded.height : undefined;
      const hasAlpha = pc ? (charHasAlpha[pc.id] ?? pc.image.mime !== "image/jpeg") : true;
      layoutChars.push({
        id: charId,
        name: ac.name,
        hasImage: Boolean(pc),
        hasAlpha,
        imageAspect: aspect,
      });
    }

    const layout = computeFrameLayout({
      format: timeline.format,
      characters: layoutChars,
      activeSpeakerId: seg.isSpeech ? line.speakerId : null,
      activeSpeakerName: seg.isSpeech ? line.speakerName : null,
      subtitleText: seg.isSpeech ? line.text : "",
      subtitlePosition,
    });

    renderVideoFrame(reusableCanvas, layout, {
      background: bgAssets[scene.locationId] ?? null,
      characters: mappedAssets,
      pushIn: step === undefined ? undefined : openingMotion(motions.get(line.lineId), line),
      step,
      reactions: reactions.get(line.lineId),
      missingBackgroundLabel,
    });
    const ctx = reusableCanvas.getContext("2d");
    if (ctx && !canvasHasVisiblePixels(reusableCanvas, ctx)) {
      throw new VideoExportError("unknown", `Rendered frame for line ${seg.lineIndex + 1} is empty or transparent`);
    }
    return canvasToPngBytes(reusableCanvas);
  };

  const renderPng = opts.renderSegmentPng ?? defaultRenderSegment;

  const onAbort = () => {
    void transport.cancelExport(jobId).catch(() => undefined);
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    // Stage 1: Stream PNG frames to disk one segment at a time (constant low RAM).
    for (let i = 0; i < segments.length; i++) {
      checkCancelled();
      const seg = segments[i]!;
      const line = timeline.lines[seg.lineIndex]!;
      const motion = seg.isSpeech && timeline.scenes[line.sceneIndex]?.lines[0]?.lineId === line.lineId
        ? openingMotion(motions.get(line.lineId), line) : undefined;
      if (motion) {
        seg.motionSteps = motion.steps;
        seg.motionStepMs = STEP_MS;
        for (let step = 0; step < motion.steps; step++) {
          checkCancelled();
          const frame = await renderPng(seg, step);
          if (!isValidPngBytes(frame)) throw new VideoExportError("io", "Invalid motion frame");
          await fs.writeBytes(join(dir, tempRootRel, `${seg.frameRelPath}.${step}.png`), frame);
          await yieldFrame();
        }
      }
      const pngBytes = await renderPng(seg);
      checkCancelled();
      if (!isValidPngBytes(pngBytes)) {
        throw new VideoExportError("io", `Rendered PNG frame is empty or invalid (${seg.frameRelPath})`);
      }
      await fs.writeBytes(join(dir, tempRootRel, seg.frameRelPath), pngBytes);
      const pct = Math.min(35, Math.round(((i + 1) / segments.length) * 35));
      emit({
        stage: "rendering_frames",
        percent: pct,
        current: i + 1,
        total: segments.length,
      });
      await yieldFrame();
    }

    checkCancelled();

    // Stage 2 & 3: Hand off to Rust FFmpeg backend for 48 kHz audio mixing + H.264/AAC MP4 encoding.
    const plan: VideoExportPlan = {
      jobId,
      projectDir: dir,
      outputPath,
      format: timeline.format,
      width: timeline.width,
      height: timeline.height,
      fps: timeline.fps,
      quality,
      totalDurationMs: timeline.totalDurationMs,
      segments,
      fadeBoundariesMs,
    };

    const result = await transport.renderMp4(plan, (p) => {
      onProgress?.(p);
    });
    return result;
  } catch (e) {
    if (signal?.aborted) {
      throw new VideoExportError("cancelled", "Video export was cancelled");
    }
    throw e;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    // Always remove temporary frames/concat/master_audio dir after success, error, or cancellation.
    await transport.cleanupTempJob(dir, jobId).catch(() => undefined);
  }
}
