import type { VideoFormat } from "../types";
import { wrapSubtitleText } from "./srt";
import { VIDEO_RESOLUTIONS, type SubtitlePosition } from "./types";

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SafeMargins {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface LayoutCharacterInput {
  id: string;
  name: string;
  hasImage: boolean;
  /** True when the image has genuine alpha transparency; false for opaque JPEG/PNG. */
  hasAlpha: boolean;
  /** Natural image aspect ratio (width / height), defaults to 0.72 portrait Roblox avatar ratio. */
  imageAspect?: number;
}

export interface CharacterSlotLayout {
  characterId: string;
  name: string;
  isSpeaking: boolean;
  hasImage: boolean;
  hasAlpha: boolean;
  /** Final bounding box of the character sprite/card in canvas coordinates. */
  box: Rect;
  centerX: number;
  /** Visual brightness multiplier (1.0 for active speaker, dimmed for listeners). */
  brightness: number;
  /** Accent color assigned consistently per character index for speaker pill & ring. */
  accentColor: string;
}

export interface SubtitleBoxLayout {
  position: SubtitlePosition;
  speakerName: string | null;
  accentColor: string;
  lines: string[];
  box: Rect;
  fontSize: number;
  lineHeight: number;
  paddingX: number;
  paddingY: number;
  speakerPillHeight: number;
  /** Optional speech-bubble tail target X when anchored above a speaking character. */
  pointerX: number | null;
}

export interface VideoFrameLayout {
  format: VideoFormat;
  width: number;
  height: number;
  safeMargins: SafeMargins;
  characters: CharacterSlotLayout[];
  subtitle: SubtitleBoxLayout | null;
}

/** Curated vibrant Roblox-friendly accent colors for speaker labels & highlights. */
export const SPEAKER_ACCENT_PALETTE = [
  "#ff4d8d", // magenta / pink
  "#38bdf8", // bright sky blue
  "#fbbf24", // warm gold
  "#4ade80", // emerald green
  "#c084fc", // violet
  "#fb7185", // coral
] as const;

export function getSafeMargins(format: VideoFormat): SafeMargins {
  if (format === "9:16") {
    // YouTube Shorts safe zone: clear top status bar, bottom caption/channel bar, and right action rail.
    return { top: 170, right: 148, bottom: 340, left: 56 };
  }
  // Standard 16:9 YouTube 1080p safe zone.
  return { top: 48, right: 80, bottom: 64, left: 80 };
}

/**
 * Computes source-to-destination cover crop rectangles so a background image ALWAYS fills
 * the frame (`dstW × dstH`) cleanly without stretching or black bars.
 */
export function computeCoverCrop(
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): { sx: number; sy: number; sw: number; sh: number } {
  if (srcW <= 0 || srcH <= 0 || dstW <= 0 || dstH <= 0) {
    return { sx: 0, sy: 0, sw: Math.max(1, srcW), sh: Math.max(1, srcH) };
  }
  const srcRatio = srcW / srcH;
  const dstRatio = dstW / dstH;
  if (srcRatio > dstRatio) {
    // Source is wider than target -> crop left & right evenly.
    const sw = srcH * dstRatio;
    return { sx: (srcW - sw) / 2, sy: 0, sw, sh: srcH };
  }
  // Source is taller than target -> crop top & bottom (slightly favoring upper-center composition).
  const sh = srcW / dstRatio;
  return { sx: 0, sy: (srcH - sh) * 0.45, sw: srcW, sh };
}

/** Picks up to 4 characters to display in the frame, always ensuring the active speaker is visible. */
function selectVisibleCharacters(
  characters: LayoutCharacterInput[],
  activeSpeakerId: string | null,
): LayoutCharacterInput[] {
  if (characters.length <= 4) return characters;
  const activeIdx = activeSpeakerId ? characters.findIndex((c) => c.id === activeSpeakerId) : -1;
  if (activeIdx < 0 || activeIdx < 4) return characters.slice(0, 4);
  const picked = characters.slice(0, 3);
  picked.push(characters[activeIdx]!);
  return picked;
}

function horizontalCenters(count: number, format: VideoFormat, width: number, safe: SafeMargins): number[] {
  if (format === "16:9") {
    const ratiosByCount: Record<number, number[]> = {
      1: [0.5],
      2: [0.3, 0.7],
      3: [0.22, 0.5, 0.78],
      4: [0.16, 0.385, 0.615, 0.84],
    };
    const ratios = ratiosByCount[count] ?? [0.5];
    return ratios.map((r) => Math.round(width * r));
  }

  // For 9:16 Shorts, center inside the Shorts-safe horizontal band (slightly left of the right icon rail).
  const bandLeft = safe.left;
  const bandRight = width - safe.right;
  const bandW = bandRight - bandLeft;
  const ratiosByCount: Record<number, number[]> = {
    1: [0.5],
    2: [0.29, 0.71],
    3: [0.2, 0.5, 0.8],
    4: [0.16, 0.39, 0.61, 0.84],
  };
  const ratios = ratiosByCount[count] ?? [0.5];
  return ratios.map((r) => Math.round(bandLeft + bandW * r));
}

/**
 * Pure deterministic layout engine for 16:9 (1920×1080) and 9:16 (1080×1920) Roblox story frames:
 * - Positions 1–4 scene characters cleanly inside safe areas;
 * - Emphasizes the active speaker and gently dims listeners;
 * - Places subtitles either directly above the speaking character (never overlapping their face)
 *   or centered in the bottom safe band (never covering faces or YouTube Shorts UI).
 */
export function computeFrameLayout(input: {
  closeFraming?: boolean;
  focus?: { speakerId: string | null; emotion: string };
  format: VideoFormat;
  characters: LayoutCharacterInput[];
  activeSpeakerId: string | null;
  activeSpeakerName?: string | null;
  subtitleText: string;
  subtitlePosition: SubtitlePosition;
}): VideoFrameLayout {
  const { width, height } = VIDEO_RESOLUTIONS[input.format];
  const safe = getSafeMargins(input.format);
  // Keep the same shot through the pause following a line, including its floor anchor.
  const close = input.closeFraming;
  const vertical = input.format === "9:16";
  const lead = close && input.focus && input.characters.find(c => c.id === input.focus?.speakerId);
  const reaction = ["surprised", "scared", "angry", "sad"].includes(input.focus?.emotion ?? "");
  const visible = lead && (vertical || reaction) ? [lead] :
    selectVisibleCharacters(input.characters, close ? input.focus?.speakerId ?? null : input.activeSpeakerId);
  const count = visible.length;

  const centers = horizontalCenters(count, input.format, width, safe);

  // Base character heights tuned so characters are bold & clear while leaving generous headroom above faces.
  const baseHeight = close ? (vertical ? (count === 1 ? 1080 : 720) : (count === 1 ? 750 : 665)) :
    input.format === "16:9"
      ? count <= 2
        ? 540
        : count === 3
          ? 495
          : 455
      : count === 1
        ? 680
        : count === 2
          ? 590
          : count === 3
            ? 500
            : 440;

  const maxSlotWidth = close ? (vertical ? (count === 1 ? 850 : Math.floor(830 / count)) :
    [0, 900, 680, 490, 390][count] ?? 390) :
    input.format === "16:9"
      ? count <= 2
        ? 460
        : count === 3
          ? 400
          : 340
      : count === 1
        ? 560
        : count === 2
          ? 380
          : count === 3
            ? 275
            : 215;

  const baseBottomY = input.format === "16:9" ? height - 34 : height - safe.bottom - 20;

  const characterSlots: CharacterSlotLayout[] = visible.map((char, idx) => {
    const isSpeaking = Boolean(input.activeSpeakerId && char.id === input.activeSpeakerId);
    const hasAnySpeaker = Boolean(input.activeSpeakerId);
    const scale = close ? 1 : isSpeaking ? 1.06 : hasAnySpeaker ? 0.94 : 1.0;
    const liftY = close ? 0 : isSpeaking ? 14 : 0;

    const rawAspect = char.imageAspect && Number.isFinite(char.imageAspect) && char.imageAspect > 0 ? char.imageAspect : 0.72;
    const clampedAspect = Math.max(0.45, Math.min(1.15, rawAspect));

    let boxH = Math.round(baseHeight * scale);
    let boxW = Math.round(boxH * clampedAspect);
    if (boxW > maxSlotWidth) {
      boxW = maxSlotWidth;
      boxH = Math.round(boxW / clampedAspect);
    }

    const cx = centers[idx] ?? Math.round(width / 2);
    const x = Math.round(Math.max(safe.left, Math.min(width - safe.right - boxW, cx - boxW / 2)));
    const y = Math.round(baseBottomY - boxH - liftY);

    return {
      characterId: char.id,
      name: char.name,
      isSpeaking,
      hasImage: char.hasImage,
      hasAlpha: char.hasAlpha,
      box: { x, y, width: boxW, height: boxH },
      centerX: Math.round(x + boxW / 2),
      brightness: isSpeaking || !hasAnySpeaker ? 1.0 : 0.68,
      accentColor: SPEAKER_ACCENT_PALETTE[idx % SPEAKER_ACCENT_PALETTE.length]!,
    };
  });

  // Subtitle layout
  const trimmedText = input.subtitleText.replace(/\s+/g, " ").trim();
  if (!trimmedText) {
    return { format: input.format, width, height, safeMargins: safe, characters: characterSlots, subtitle: null };
  }

  const activeSlot = characterSlots.find((s) => s.isSpeaking) ?? null;
  const speakerName = activeSlot?.name ?? input.activeSpeakerName ?? null;
  const accentColor = activeSlot?.accentColor ?? SPEAKER_ACCENT_PALETTE[0]!;

  const overflow = close && [...trimmedText].length > (vertical ? 62 : 72);
  const isAbove = !overflow && input.subtitlePosition === "above_speaker" && activeSlot !== null;

  const fontSize = overflow ? 34 :
    input.format === "16:9"
      ? isAbove
        ? 38
        : 42
      : isAbove
        ? 40
        : 42;
  const lineHeight = Math.round(fontSize * 1.28);
  const maxChars =
    input.format === "16:9"
      ? isAbove
        ? 32
        : 46
      : isAbove
        ? 23
        : 27;

  // Avoid Canvas maxWidth crushing an entire paragraph onto its last line.
  const limit = vertical ? 32 : 62;
  const expanded = overflow ? wrapSubtitleText(trimmedText, limit, Infinity).flatMap(wordLine => {
    const chars = [...wordLine];
    return Array.from({ length: Math.ceil(chars.length / limit) }, (_, i) =>
      chars.slice(i * limit, (i + 1) * limit).join(""));
  }) : [];
  const available = Math.floor((height - safe.top - safe.bottom - 74) / lineHeight);
  const wrappedLines = overflow ? (expanded.length <= available ? expanded :
    wrapSubtitleText(trimmedText, Math.ceil([...trimmedText].length / available), available)) : close ? wrapSubtitleText(trimmedText, Math.max(maxChars, Math.ceil([...trimmedText].length / 2)), 2)
    : wrapSubtitleText(trimmedText, maxChars, 3);
  const longestChars = wrappedLines.reduce((m, l) => Math.max(m, [...l].length), 0);

  const paddingX = input.format === "16:9" ? 34 : 30;
  const paddingY = close ? 12 : 22;
  const speakerPillHeight = speakerName ? Math.round(fontSize * 0.9) : 0;
  const speakerGap = speakerName ? 10 : 0;

  const maxBoxWidth =
    input.format === "16:9"
      ? isAbove
        ? 820
        : width - safe.left - safe.right - 160
      : width - safe.left - safe.right;

  const minBoxWidth = input.format === "16:9" ? 320 : 300;
  const estimatedTextW = Math.round(longestChars * fontSize * 0.58);
  const boxWidth = Math.max(minBoxWidth, Math.min(maxBoxWidth, estimatedTextW + paddingX * 2));
  const boxHeight = paddingY * 2 + speakerPillHeight + speakerGap + wrappedLines.length * lineHeight;

  let boxX: number;
  let boxY: number;
  let pointerX: number | null = null;

  if (isAbove && activeSlot) {
    // Anchor strictly ABOVE the speaker's head so faces are NEVER covered.
    const desiredX = activeSlot.centerX - boxWidth / 2;
    boxX = Math.round(Math.max(safe.left, Math.min(width - safe.right - boxWidth, desiredX)));
    const clearanceAboveHead = 28;
    const maxBottomY = activeSlot.box.y - clearanceAboveHead;
    boxY = Math.round(Math.max(safe.top, maxBottomY - boxHeight));
    pointerX = Math.round(Math.max(boxX + 44, Math.min(boxX + boxWidth - 44, activeSlot.centerX)));
  } else {
    // Bottom-center safe zone (below character faces, above YouTube / YouTube Shorts bottom chrome).
    const usableCenter =
      input.format === "9:16"
        ? Math.round(safe.left + (width - safe.left - safe.right) / 2)
        : Math.round(width / 2);
    boxX = Math.round(Math.max(safe.left, Math.min(width - safe.right - boxWidth, usableCenter - boxWidth / 2)));
    const bottomAnchor = height - safe.bottom;
    boxY = Math.round(bottomAnchor - boxHeight);
  }

  return {
    format: input.format,
    width,
    height,
    safeMargins: safe,
    characters: characterSlots,
    subtitle: {
      position: overflow ? "bottom_center" : input.subtitlePosition,
      speakerName,
      accentColor,
      lines: wrappedLines,
      box: { x: boxX, y: boxY, width: boxWidth, height: boxHeight },
      fontSize,
      lineHeight,
      paddingX,
      paddingY,
      speakerPillHeight,
      pointerX,
    },
  };
}
