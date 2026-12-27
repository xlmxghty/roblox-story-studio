import { beatScale, STEP_MS, type beatMotion } from "./motion";
import type { ReactionMarks } from "./reactions";
import { computeCoverCrop, type CharacterSlotLayout, type SubtitleBoxLayout, type VideoFrameLayout } from "./layout";

export interface AlphaBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
  centerX: number;
}

export interface PoseAnchor {
  /** Normalized horizontal body center (0..1 of image width) so poses stay centered in the slot. */
  normCenterX: number;
  /** Normalized feet baseline Y (0..1 of image height) so feet rest on the exact same floor line across poses. */
  normFootY: number;
  /**
   * Reference visible height span (0..1 of image height) used to convert slot height into pixel scale:
   * - For same-canvas pose libraries (e.g. 2048×2048), ALL poses in the character's pack share ONE pack-wide
   *   `referenceHeightSpan` (anchored on the pack's max visible span / neutral pose) so every pose renders at
   *   the exact same camera zoom (`scale`), preserving real height differences (leaning, sitting, raised arms)
   *   without face/body zoom jumps.
   * - For mixed-dimension fallback frames, falls back safely to that frame's visible height span.
   */
  referenceHeightSpan: number;
  /** Optional pack-wide maximum normalized visible width (`max(bounds.width / width)`) for uniform horizontal clamping. */
  referenceWidthSpan?: number;
}

export interface LoadedImageAsset {
  element: HTMLImageElement;
  width: number;
  height: number;
  hasAlpha: boolean;
  /** Optional pose alignment anchor computed ONLY for multi-pose character packs (never set on legacy single images). */
  poseAnchor?: PoseAnchor;
}

export interface RenderFrameAssets {
  background: LoadedImageAsset | null;
  characters: Record<string, LoadedImageAsset | undefined>;
  pushIn?: ReturnType<typeof beatMotion>;
  step?: number;
  reactions?: ReactionMarks;
  missingBackgroundLabel?: string;
}

const FONT_STACK = '-apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';

/**
 * Measures the visible non-transparent pixel bounding box (`alpha >= 16`) of a decoded transparent PNG
 * on an offscreen canvas (max 256px) so multi-pose packs with varying transparent margins align to a
 * stable floor baseline and body scale without jitter.
 */
export function measureImageAlphaBounds(
  img: HTMLImageElement,
  naturalWidth: number,
  naturalHeight: number,
): AlphaBounds | null {
  if (naturalWidth <= 0 || naturalHeight <= 0 || typeof document === "undefined") return null;
  try {
    const maxDim = 256;
    const scale = Math.min(1, maxDim / Math.max(naturalWidth, naturalHeight));
    const sw = Math.max(1, Math.round(naturalWidth * scale));
    const sh = Math.max(1, Math.round(naturalHeight * scale));
    const c = document.createElement("canvas");
    c.width = sw;
    c.height = sh;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.clearRect(0, 0, sw, sh);
    ctx.drawImage(img, 0, 0, sw, sh);
    const data = ctx.getImageData(0, 0, sw, sh).data;

    let minX = sw;
    let minY = sh;
    let maxX = -1;
    let maxY = -1;
    // Also measure lower-torso/legs horizontal center (bottom 45% of visible pixels) so raised/pointing arms
    // on one side do not shift the character's standing center horizontally!
    const colCounts = new Uint32Array(sw);

    for (let y = 0; y < sh; y++) {
      const rowOff = y * sw * 4;
      for (let x = 0; x < sw; x++) {
        const a = data[rowOff + x * 4 + 3] ?? 0;
        if (a >= 16) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < minX || maxY < minY) return null;

    const visH = maxY - minY + 1;
    const torsoStartY = minY + Math.floor(visH * 0.45);
    let weightedXSum = 0;
    let weightTotal = 0;
    for (let y = torsoStartY; y <= maxY; y++) {
      const rowOff = y * sw * 4;
      for (let x = minX; x <= maxX; x++) {
        const a = data[rowOff + x * 4 + 3] ?? 0;
        if (a >= 32) {
          colCounts[x]! += 1;
          weightedXSum += (x + 0.5) * a;
          weightTotal += a;
        }
      }
    }

    const sampleCenterX =
      weightTotal > 0 ? weightedXSum / weightTotal : (minX + maxX + 1) / 2;

    const invX = naturalWidth / sw;
    const invY = naturalHeight / sh;
    const nMinX = minX * invX;
    const nMinY = minY * invY;
    const nMaxX = (maxX + 1) * invX;
    const nMaxY = (maxY + 1) * invY;
    return {
      minX: nMinX,
      minY: nMinY,
      maxX: nMaxX,
      maxY: nMaxY,
      width: Math.max(1, nMaxX - nMinX),
      height: Math.max(1, nMaxY - nMinY),
      centerX: sampleCenterX * invX,
    };
  } catch {
    return null;
  }
}

export function buildPoseAnchor(
  bounds: AlphaBounds | null,
  width: number,
  height: number,
): PoseAnchor | undefined {
  if (!bounds || width <= 0 || height <= 0) return undefined;
  const referenceHeightSpan = Math.max(0.25, Math.min(1, bounds.height / height));
  const referenceWidthSpan = Math.max(0.15, Math.min(1, bounds.width / width));
  const normFootY = Math.max(0.4, Math.min(1, bounds.maxY / height));
  const normCenterX = Math.max(0.15, Math.min(0.85, bounds.centerX / width));
  return { normCenterX, normFootY, referenceHeightSpan, referenceWidthSpan };
}

/**
 * Calibrates a character's pose pack (plus optional base fallback asset) so same-canvas pose libraries
 * (e.g. all 2048×2048 PNGs at the same camera zoom) use ONE shared scale, shared horizontal center, and
 * shared floor baseline across the entire pack — preserving natural pose height differences (leaning,
 * sitting, raised arms) without zooming the face or body between lines!
 *
 * When a pack mixes different canvas resolutions/framings, poses sharing the primary canvas resolution
 * still share a single uniform scale while differently-sized fallback images keep their safe per-frame
 * visible-height calibration so they match the pack's neutral figure height smoothly.
 */
export function calibratePosePackAnchors<K extends string>(
  entries: ReadonlyArray<{
    key: K;
    asset: LoadedImageAsset;
    bounds: AlphaBounds | null;
  }>,
  opts?: { neutralKey?: K; speakingKey?: K },
): Record<K, LoadedImageAsset> {
  const result = {} as Record<K, LoadedImageAsset>;
  if (entries.length === 0) return result;

  // Group entries by exact canvas dimensions (`width x height`) to detect the pack's primary shared canvas.
  const dimGroups = new Map<string, typeof entries[number][]>();
  for (const entry of entries) {
    const k = `${entry.asset.width}x${entry.asset.height}`;
    const list = dimGroups.get(k) ?? [];
    list.push(entry);
    dimGroups.set(k, list);
  }

  let primaryDimKey = "";
  let primaryGroup: typeof entries[number][] = [];
  for (const [k, group] of dimGroups) {
    const hasNeutral = opts?.neutralKey ? group.some((g) => g.key === opts.neutralKey) : false;
    const bestHasNeutral = opts?.neutralKey ? primaryGroup.some((g) => g.key === opts.neutralKey) : false;
    if (
      group.length > primaryGroup.length ||
      (group.length === primaryGroup.length && hasNeutral && !bestHasNeutral)
    ) {
      primaryDimKey = k;
      primaryGroup = group;
    }
  }

  const primaryMeasured = primaryGroup.filter(
    (e): e is typeof entries[number] & { bounds: AlphaBounds } =>
      Boolean(e.bounds && e.asset.width > 0 && e.asset.height > 0),
  );

  // Compute pack-wide shared calibration for the primary canvas group (when >= 1 measured pose exists):
  let sharedRefHeightSpan: number | null = null;
  let sharedRefWidthSpan: number | null = null;
  let sharedNormFootY: number | null = null;
  let sharedNormCenterX: number | null = null;
  let neutralPhysicalRatio: number | null = null; // neutral visible height relative to sharedRefHeightSpan

  if (primaryMeasured.length > 0) {
    const w = primaryMeasured[0]!.asset.width;
    const h = primaryMeasured[0]!.asset.height;

    const maxVisibleH = Math.max(...primaryMeasured.map((e) => e.bounds.height));


    const neutralEntry =
      (opts?.neutralKey ? primaryMeasured.find((e) => e.key === opts.neutralKey) : undefined) ??
      (opts?.speakingKey ? primaryMeasured.find((e) => e.key === opts.speakingKey) : undefined) ??
      primaryMeasured[0]!;

    // Use max visible height across the same-canvas pack so tall gestures (e.g. raised hands / thinking / angry)
    // never clip above the slot while neutral and every other pose share the exact same pixel scale!
    const rawRefH = Math.max(maxVisibleH / h, neutralEntry.bounds.height / h);
    sharedRefHeightSpan = Math.max(0.25, Math.min(1, rawRefH));

    neutralPhysicalRatio = (neutralEntry.bounds.height / h) / sharedRefHeightSpan;

    // Anchor floor line and horizontal center to `neutral` (or median of pack if neutral is absent) so the
    // character stands on one fixed studio mark on the canvas without horizontal drift when leaning/pointing.
    const hasExplicitNeutral = opts?.neutralKey
      ? primaryMeasured.some((e) => e.key === opts.neutralKey)
      : false;
    if (hasExplicitNeutral) {
      sharedNormFootY = Math.max(0.4, Math.min(1, neutralEntry.bounds.maxY / h));
      sharedNormCenterX = Math.max(0.15, Math.min(0.85, neutralEntry.bounds.centerX / w));
    } else {
      const sortedFoot = primaryMeasured.map((e) => e.bounds.maxY / h).sort((a, b) => a - b);
      const sortedCx = primaryMeasured.map((e) => e.bounds.centerX / w).sort((a, b) => a - b);
      const mid = Math.floor(sortedFoot.length / 2);
      sharedNormFootY = Math.max(0.4, Math.min(1, sortedFoot[mid]!));
      sharedNormCenterX = Math.max(0.15, Math.min(0.85, sortedCx[mid]!));
    }
    // Reserve equal space on both sides of the shared torso mark, including extended arms.
    const center = sharedNormCenterX * w;
    sharedRefWidthSpan = Math.max(0.15, ...primaryMeasured.map(({ bounds }) =>
      2 * Math.max(center - bounds.minX, bounds.maxX - center) / w));
  }

  for (const entry of entries) {
    const { key, asset, bounds } = entry;
    if (!asset.hasAlpha || !bounds || asset.width <= 0 || asset.height <= 0) {
      result[key] = asset;
      continue;
    }
    const dimKey = `${asset.width}x${asset.height}`;
    if (
      dimKey === primaryDimKey &&
      sharedRefHeightSpan !== null &&
      sharedRefWidthSpan !== null &&
      sharedNormFootY !== null &&
      sharedNormCenterX !== null
    ) {
      result[key] = {
        ...asset,
        poseAnchor: {
          normCenterX: sharedNormCenterX,
          normFootY: sharedNormFootY,
          referenceHeightSpan: sharedRefHeightSpan,
          referenceWidthSpan: sharedRefWidthSpan,
        },
      };
    } else {
      // Different canvas dimensions / framing fallback: scale this frame's visible silhouette to match
      // the primary neutral figure's rendered height (if known), or fill the standard 94% slot height safely.
      const ownSpan = Math.max(0.25, Math.min(1, bounds.height / asset.height));
      const adjustedRefSpan =
        neutralPhysicalRatio && neutralPhysicalRatio > 0
          ? Math.max(0.25, Math.min(1.35, ownSpan / neutralPhysicalRatio))
          : ownSpan;
      result[key] = {
        ...asset,
        poseAnchor: {
          normCenterX: Math.max(0.15, Math.min(0.85, bounds.centerX / asset.width)),
          normFootY: Math.max(0.4, Math.min(1, bounds.maxY / asset.height)),
          referenceHeightSpan: adjustedRefSpan,
          referenceWidthSpan: Math.max(0.15, 2 * Math.max(bounds.centerX - bounds.minX, bounds.maxX - bounds.centerX) / asset.width),
        },
      };
    }
  }

  return result;
}
/**
 * Inspects an already-loaded image via a small offscreen canvas to determine whether it contains
 * genuine transparent pixels (`alpha < 245`). Never fakes background removal.
 */
export function detectImageHasAlpha(img: HTMLImageElement, mime: string): boolean {
  if (mime === "image/jpeg") return false;
  if (typeof document === "undefined") return true;
  try {
    const sample = 64;
    const c = document.createElement("canvas");
    c.width = sample;
    c.height = sample;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    if (!ctx) return true;
    ctx.clearRect(0, 0, sample, sample);
    ctx.drawImage(img, 0, 0, sample, sample);
    const data = ctx.getImageData(0, 0, sample, sample).data;
    for (let i = 3; i < data.length; i += 4) {
      if ((data[i] ?? 255) < 245) return true;
    }
    return false;
  } catch {
    return mime !== "image/jpeg";
  }
}

function roundedRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function drawBackground(
  ctx: CanvasRenderingContext2D,
  layout: VideoFrameLayout,
  bg: LoadedImageAsset | null,
  missingLabel?: string,
): void {
  const { width, height } = layout;

  if (bg && bg.width > 0 && bg.height > 0) {
    const crop = computeCoverCrop(bg.width, bg.height, width, height);
    ctx.drawImage(bg.element, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, width, height);

    // Subtle cinematic vignette at top & bottom to ground characters and ensure crisp subtitle contrast.
    const bottomGrad = ctx.createLinearGradient(0, height * 0.62, 0, height);
    bottomGrad.addColorStop(0, "rgba(10, 12, 22, 0)");
    bottomGrad.addColorStop(1, "rgba(10, 12, 22, 0.42)");
    ctx.fillStyle = bottomGrad;
    ctx.fillRect(0, height * 0.62, width, height * 0.38);

    const topGrad = ctx.createLinearGradient(0, 0, 0, height * 0.22);
    topGrad.addColorStop(0, "rgba(10, 12, 22, 0.28)");
    topGrad.addColorStop(1, "rgba(10, 12, 22, 0)");
    ctx.fillStyle = topGrad;
    ctx.fillRect(0, 0, width, height * 0.22);
    return;
  }

  // Atmospheric fallback studio backdrop when location background is not yet uploaded.
  const grad = ctx.createLinearGradient(0, 0, width, height);
  grad.addColorStop(0, "#171c33");
  grad.addColorStop(0.55, "#22294a");
  grad.addColorStop(1, "#121526");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);

  // Subtle floor horizon glow for depth
  const glow = ctx.createRadialGradient(width * 0.5, height * 0.72, 40, width * 0.5, height * 0.72, width * 0.65);
  glow.addColorStop(0, "rgba(86, 134, 255, 0.16)");
  glow.addColorStop(1, "rgba(0, 0, 0, 0)");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, width, height);

  if (missingLabel) {
    ctx.save();
    ctx.font = `600 26px ${FONT_STACK}`;
    const padX = 20;
    const textW = ctx.measureText(missingLabel).width;
    const pillW = textW + padX * 2;
    const pillH = 48;
    const px = layout.safeMargins.left;
    const py = layout.safeMargins.top;
    roundedRectPath(ctx, px, py, pillW, pillH, 12);
    ctx.fillStyle = "rgba(15, 18, 32, 0.72)";
    ctx.fill();
    ctx.strokeStyle = "rgba(255, 216, 102, 0.6)";
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = "#ffd866";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(missingLabel, px + padX, py + pillH / 2);
    ctx.restore();
  }
}

function drawCharacterSlot(
  ctx: CanvasRenderingContext2D,
  slot: CharacterSlotLayout,
  asset: LoadedImageAsset | undefined,
  solo: boolean,
): void {
  const { box, isSpeaking, brightness, accentColor, name } = slot;
  ctx.save();

  if (asset && asset.width > 0 && asset.height > 0) {
    if (asset.hasAlpha) {
      // Genuine transparent PNG/WebP Roblox sprite: draw cleanly with cinematic shadow & speaker emphasis.
      const prevFilter = ctx.filter;
      if ("filter" in ctx) {
        ctx.filter = brightness < 1 ? `brightness(${brightness}) saturate(0.85)` : "none";
      }
      ctx.shadowColor = isSpeaking ? "rgba(0, 0, 0, 0.55)" : "rgba(0, 0, 0, 0.35)";
      ctx.shadowBlur = isSpeaking ? 30 : 18;
      ctx.shadowOffsetY = 10;

      if (asset.poseAnchor) {
        // Multi-pose pack alignment:
        // Uses `referenceHeightSpan` + `referenceWidthSpan` (uniform across all same-canvas poses in a pack!)
        // so `scale` is 100% identical across every pose of the character on that canvas — zero face/body zoom
        // jumps, natural pose height differences preserved, and feet/center pinned cleanly in the slot.
        const anchor = asset.poseAnchor;
        const targetRefH = box.height * 0.94;
        let scale = targetRefH / (asset.height * anchor.referenceHeightSpan);
        const refWidthPx = asset.width * (anchor.referenceWidthSpan ?? 1);
        const available = box.width * (solo ? 1.28 : 1);
        if (scale * refWidthPx > available) {
          scale = available / refWidthPx;
        }
        const drawW = asset.width * scale;
        const drawH = asset.height * scale;
        const slotCenterX = box.x + box.width / 2;
        const slotBottomY = box.y + box.height;
        const drawX = slotCenterX - drawW * anchor.normCenterX;
        const drawY = slotBottomY - drawH * anchor.normFootY;
        ctx.drawImage(asset.element, drawX, drawY, drawW, drawH);
      } else {
        // Legacy / single-image character path: exact pixel-identical placement as before.
        const scale = Math.min(box.width / asset.width, box.height / asset.height);
        const drawW = asset.width * scale;
        const drawH = asset.height * scale;
        const drawX = box.x + (box.width - drawW) / 2;
        const drawY = box.y + (box.height - drawH);
        ctx.drawImage(asset.element, drawX, drawY, drawW, drawH);
      }

      if ("filter" in ctx) ctx.filter = prevFilter;
    } else {
      // Opaque background image (JPEG or solid PNG): never fake cutout — present as a clean framed portrait card.
      const radius = 28;
      ctx.shadowColor = "rgba(0, 0, 0, 0.48)";
      ctx.shadowBlur = isSpeaking ? 32 : 18;
      ctx.shadowOffsetY = 12;
      roundedRectPath(ctx, box.x, box.y, box.width, box.height, radius);
      ctx.fillStyle = "#1a1f36";
      ctx.fill();

      ctx.save();
      ctx.shadowColor = "transparent";
      roundedRectPath(ctx, box.x, box.y, box.width, box.height, radius);
      ctx.clip();
      const crop = computeCoverCrop(asset.width, asset.height, box.width, box.height);
      ctx.drawImage(asset.element, crop.sx, crop.sy, crop.sw, crop.sh, box.x, box.y, box.width, box.height);
      if (brightness < 1) {
        ctx.fillStyle = `rgba(10, 12, 22, ${(1 - brightness) * 0.9})`;
        ctx.fillRect(box.x, box.y, box.width, box.height);
      }
      ctx.restore();

      ctx.shadowColor = "transparent";
      roundedRectPath(ctx, box.x, box.y, box.width, box.height, radius);
      ctx.strokeStyle = isSpeaking ? accentColor : "rgba(255, 255, 255, 0.22)";
      ctx.lineWidth = isSpeaking ? 6 : 3;
      ctx.stroke();
    }
  } else {
    // Character has no uploaded image yet: tasteful semi-transparent avatar silhouette card.
    const radius = 28;
    roundedRectPath(ctx, box.x, box.y, box.width, box.height, radius);
    ctx.fillStyle = isSpeaking ? "rgba(28, 34, 62, 0.84)" : "rgba(18, 22, 40, 0.68)";
    ctx.fill();
    ctx.strokeStyle = isSpeaking ? accentColor : "rgba(255, 255, 255, 0.22)";
    ctx.lineWidth = isSpeaking ? 5 : 2;
    ctx.stroke();

    const initial = ([...name.trim()][0] ?? "?").toUpperCase();
    const circleR = Math.min(box.width, box.height) * 0.22;
    ctx.beginPath();
    ctx.arc(box.x + box.width / 2, box.y + box.height * 0.38, circleR, 0, Math.PI * 2);
    ctx.fillStyle = isSpeaking ? accentColor : "rgba(255, 255, 255, 0.16)";
    ctx.fill();

    ctx.fillStyle = "#ffffff";
    ctx.font = `800 ${Math.round(circleR * 1.1)}px ${FONT_STACK}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(initial, box.x + box.width / 2, box.y + box.height * 0.38 + 2);

    ctx.font = `700 28px ${FONT_STACK}`;
    ctx.fillStyle = "rgba(255, 255, 255, 0.9)";
    ctx.fillText(name, box.x + box.width / 2, box.y + box.height * 0.72, box.width - 32);
  }

  ctx.restore();
}

function drawSubtitleBox(ctx: CanvasRenderingContext2D, sub: SubtitleBoxLayout): void {
  const { box, lines, fontSize, lineHeight, paddingX, paddingY, speakerName, speakerPillHeight, accentColor, pointerX } = sub;
  ctx.save();

  // Speech-bubble backdrop with subtle glow & shadow
  ctx.shadowColor = "rgba(0, 0, 0, 0.55)";
  ctx.shadowBlur = 28;
  ctx.shadowOffsetY = 8;

  const radius = 24;
  roundedRectPath(ctx, box.x, box.y, box.width, box.height, radius);
  ctx.fillStyle = "rgba(14, 17, 29, 0.86)";
  ctx.fill();

  // Optional downward pointer toward active speaker in "above_speaker" mode
  if (pointerX !== null) {
    ctx.shadowColor = "transparent";
    ctx.beginPath();
    ctx.moveTo(pointerX - 16, box.y + box.height - 2);
    ctx.lineTo(pointerX + 16, box.y + box.height - 2);
    ctx.lineTo(pointerX, box.y + box.height + 18);
    ctx.closePath();
    ctx.fillStyle = "rgba(14, 17, 29, 0.86)";
    ctx.fill();
  }

  ctx.shadowColor = "transparent";
  roundedRectPath(ctx, box.x, box.y, box.width, box.height, radius);
  ctx.strokeStyle = "rgba(255, 255, 255, 0.18)";
  ctx.lineWidth = 2.5;
  ctx.stroke();

  let textStartY = box.y + paddingY;

  // Vibrant speaker name pill inside top of subtitle card
  if (speakerName && speakerPillHeight > 0) {
    const pillFontSize = Math.round(fontSize * 0.62);
    ctx.font = `800 ${pillFontSize}px ${FONT_STACK}`;
    const labelW = ctx.measureText(speakerName).width;
    const pillW = Math.min(box.width - paddingX * 2, labelW + 28);
    const pillX = box.x + (box.width - pillW) / 2;
    const pillY = textStartY;

    roundedRectPath(ctx, pillX, pillY, pillW, speakerPillHeight, speakerPillHeight / 2);
    ctx.fillStyle = accentColor;
    ctx.fill();

    ctx.fillStyle = "#10131f";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(speakerName, box.x + box.width / 2, pillY + speakerPillHeight / 2 + 1, pillW - 16);

    textStartY += speakerPillHeight + 10;
  }

  // Crisp outlined Russian subtitle typography
  ctx.font = `800 ${fontSize}px ${FONT_STACK}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  ctx.lineWidth = Math.max(6, Math.round(fontSize * 0.18));
  ctx.strokeStyle = "rgba(0, 0, 0, 0.92)";
  ctx.fillStyle = "#ffffff";

  const centerX = box.x + box.width / 2;
  const maxTextW = box.width - paddingX * 2;
  for (let i = 0; i < lines.length; i++) {
    const ly = textStartY + lineHeight * i + lineHeight / 2;
    const line = lines[i]!;
    ctx.strokeText(line, centerX, ly, maxTextW);
    ctx.fillText(line, centerX, ly, maxTextW);
  }

  ctx.restore();
}

/** Renders one complete 16:9 (1920×1080) or 9:16 (1080×1920) Roblox story frame onto `canvas`. */
export function renderVideoFrame(
  canvas: HTMLCanvasElement,
  layout: VideoFrameLayout,
  assets: RenderFrameAssets,
): void {
  if (canvas.width !== layout.width) canvas.width = layout.width;
  if (canvas.height !== layout.height) canvas.height = layout.height;

  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  ctx.clearRect(0, 0, layout.width, layout.height);

  // 1. Scene background
  drawBackground(ctx, layout, assets.background, assets.missingBackgroundLabel);

  // 2. Characters: draw listeners first, active speaker last (always on top)
  const ordered = [...layout.characters].sort((a, b) => Number(a.isSpeaking) - Number(b.isSpeaking));
  for (const slot of ordered) {
    const motion = assets.pushIn;
    const scale = beatScale(motion, slot.characterId, assets.step);
    if (scale !== 1) {
      const { x, y, width, height } = slot.box;
      ctx.save();
      ctx.translate((x + width / 2) * (1 - scale), (y + height) * (1 - scale));
      ctx.scale(scale, scale);
    }
    drawCharacterSlot(ctx, slot, assets.characters[slot.characterId], ordered.length === 1);
    if (scale !== 1) ctx.restore();
  }

  // Static reaction badges sit inside the upper corner of the slot, below the subtitle layer.
  for (const { characterId, box } of ordered) {
    const mark = assets.reactions?.get(characterId);
    if (!mark) continue;
    const radius = Math.min(48, Math.round(box.width * 0.16), Math.round(box.height * 0.12));
    const x = box.x + box.width - radius;
    const y = box.y + radius;
    ctx.save();
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fillStyle = mark === "!" ? "#ffcf40" : "#77e6ff";
    ctx.fill();
    ctx.lineWidth = 5;
    ctx.strokeStyle = "#18152b";
    ctx.stroke();
    ctx.fillStyle = "#18152b";
    ctx.font = `900 ${Math.round(radius * 1.55)}px ${FONT_STACK}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(mark, x, y + 2);
    ctx.restore();
  }

  // 3. Subtitles
  if (layout.subtitle) {
    drawSubtitleBox(ctx, layout.subtitle);
  }
}

/** Play once on entry and replay when the local audio is played or scrubbed. */
export function previewFrame(canvas: HTMLCanvasElement, layout: VideoFrameLayout, assets: RenderFrameAssets, audio: HTMLAudioElement | null) {
  const motion = assets.pushIn;
  if (!motion) return renderVideoFrame(canvas, layout, assets);
  let frame = 0;
  let previous = -1;
  const start = performance.now();
  const draw = (ms: number) => {
    const step = Math.min(motion.steps, Math.floor(ms / STEP_MS));
    if (step !== previous) renderVideoFrame(canvas, layout, { ...assets, step });
    previous = step;
    return step < motion.steps;
  };
  const tick = () => {
    if (draw(performance.now() - start)) frame = requestAnimationFrame(tick);
  };
  const sync = () => {
    cancelAnimationFrame(frame);
    if (audio && draw(audio.currentTime * 1000) && !audio.paused) frame = requestAnimationFrame(sync);
  };
  const events = ["play", "seeked", "pause"];
  events.forEach(e => audio?.addEventListener(e, sync));
  if (audio && !audio.paused) sync();
  else tick();
  return () => {
    cancelAnimationFrame(frame);
    events.forEach(e => audio?.removeEventListener(e, sync));
  };
}
