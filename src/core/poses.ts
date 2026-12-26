import type { Emotion } from "./analysis/types";
import { basename } from "./fs";
import type { Character, CharacterImage, PickedFile } from "./types";

export const CHARACTER_POSE_KEYS = [
  "neutral",
  "speaking",
  "angry",
  "confused",
  "surprised",
  "pointing",
  "sad",
  "thinking",
  "hello",
] as const;

export type CharacterPoseKey = (typeof CHARACTER_POSE_KEYS)[number];

export type CharacterPoseFiles = Partial<Record<CharacterPoseKey, CharacterImage>>;

/** Per-emotion override (`null` or omitted = automatic deterministic mapping). */
export type CharacterEmotionPoseOverrides = Partial<Record<Emotion, CharacterPoseKey>>;

export interface CharacterPosePack {
  /** Optional display name of the imported pose folder (never an external path). */
  folderName?: string;
  /** Recognized pose PNGs copied into `characters/poses/<sha256>.png`. */
  poses: CharacterPoseFiles;
  /** Optional user-configured emotion -> pose overrides for this character. */
  overrides?: CharacterEmotionPoseOverrides;
  /** Optional fixed pose override (`undefined` / `null` = automatic switching by dialogue emotion). */
  fixedPose?: CharacterPoseKey | null;
  addedAt: string;
}

const POSE_KEY_SET = new Set<string>(CHARACTER_POSE_KEYS);

export function isCharacterPoseKey(value: unknown): value is CharacterPoseKey {
  return typeof value === "string" && POSE_KEY_SET.has(value);
}

/**
 * Normalizes a file name (e.g. `Neutral.PNG` or `/some/dir/angry.png`) to a recognized `CharacterPoseKey`,
 * or `null` if the file is not one of the supported pose PNG names.
 */
export function parsePoseFileName(fileName: string): CharacterPoseKey | null {
  const base = basename(fileName).trim().toLowerCase();
  if (!base.endsWith(".png")) return null;
  const stem = base.slice(0, -4);
  return isCharacterPoseKey(stem) ? stem : null;
}

/**
 * Deterministic candidate priority chain for each existing dialogue emotion when a character is
 * actively speaking. Every chain terminates at `speaking` -> `neutral` before falling back to the
 * character's cutout / original image — never substituting another character's assets.
 */
export const DEFAULT_SPEAKER_POSE_CANDIDATES: Readonly<Record<Emotion, readonly CharacterPoseKey[]>> = {
  neutral: ["speaking", "neutral"],
  happy: ["speaking", "hello", "neutral"],
  sad: ["sad", "speaking", "neutral"],
  angry: ["angry", "pointing", "speaking", "neutral"],
  surprised: ["surprised", "confused", "speaking", "neutral"],
  scared: ["surprised", "confused", "sad", "speaking", "neutral"],
  excited: ["pointing", "hello", "speaking", "neutral"],
  thoughtful: ["thinking", "confused", "speaking", "neutral"],
};

/**
 * Resolves the ordered list of pose keys to try for a character on a given beat:
 * - Listeners and silent pause beats (`isSpeaking === false`) ONLY use `["neutral"]` (unless `fixedPose` is set),
 *   so listeners stay calm and never react with speaking/emotional poses during someone else's line.
 * - Active speakers (`isSpeaking === true`) try any manual override for `emotion` first, then the deterministic
 *   chain for `emotion` (`speaking` -> `neutral`).
 */
export function getPoseCandidateChain(
  posePack: CharacterPosePack | null | undefined,
  opts: { isSpeaking: boolean; emotion?: Emotion | null },
): CharacterPoseKey[] {
  if (!posePack) return [];
  const available = Object.keys(posePack.poses).filter(isCharacterPoseKey);
  if (available.length === 0) return [];

  if (posePack.fixedPose && isCharacterPoseKey(posePack.fixedPose)) {
    const chain: CharacterPoseKey[] = [posePack.fixedPose];
    if (!chain.includes("neutral")) chain.push("neutral");
    if (opts.isSpeaking && !chain.includes("speaking")) chain.splice(1, 0, "speaking");
    return chain;
  }

  if (!opts.isSpeaking) {
    return ["neutral"];
  }

  const emotion: Emotion = opts.emotion ?? "neutral";
  const defaults = DEFAULT_SPEAKER_POSE_CANDIDATES[emotion] ?? DEFAULT_SPEAKER_POSE_CANDIDATES.neutral;
  const override = posePack.overrides?.[emotion];
  const out: CharacterPoseKey[] = [];
  if (override && isCharacterPoseKey(override)) {
    out.push(override);
  }
  for (const key of defaults) {
    if (!out.includes(key)) out.push(key);
  }
  return out;
}

/**
 * Pure deterministic pose selector used identically across Canvas preview, full MP4 export, and 9:16 Shorts:
 * - Returns the matched `CharacterPoseKey` when a valid pose exists in `character.posePack` (and in `availablePoses`,
 *   if pre-validated/decoded assets are provided);
 * - Returns `null` when no pose pack is configured or no candidate pose is available, signaling clean fallback
 *   to the character's `cutout` or `image` (original PNG/JPEG/WebP).
 */
export function resolveCharacterPoseKey(
  character: Pick<Character, "posePack"> | null | undefined,
  opts: {
    isSpeaking: boolean;
    emotion?: Emotion | null;
    /** Optional predicate verifying that a pose key is decoded and valid (e.g. non-corrupt transparent PNG). */
    isPoseReady?: (key: CharacterPoseKey, img: CharacterImage) => boolean;
  },
): CharacterPoseKey | null {
  const pack = character?.posePack;
  if (!pack) return null;
  const chain = getPoseCandidateChain(pack, { isSpeaking: opts.isSpeaking, emotion: opts.emotion });
  for (const key of chain) {
    const img = pack.poses[key];
    if (!img) continue;
    if (opts.isPoseReady && !opts.isPoseReady(key, img)) continue;
    return key;
  }
  return null;
}

/**
 * Returns which pose key an emotion maps to for a given pose pack (used in the UI preview/mapping inspector),
 * or `null` if that emotion falls back to the character's base cutout/original image.
 */
export function previewResolvedPoseForEmotion(
  posePack: CharacterPosePack | null | undefined,
  emotion: Emotion,
  isPoseReady?: (key: CharacterPoseKey, img: CharacterImage) => boolean,
): { key: CharacterPoseKey | null; isDirectOrOverride: boolean } {
  if (!posePack) return { key: null, isDirectOrOverride: false };
  const key = resolveCharacterPoseKey({ posePack }, { isSpeaking: true, emotion, isPoseReady });
  if (!key) return { key: null, isDirectOrOverride: false };
  const firstCandidate = getPoseCandidateChain(posePack, { isSpeaking: true, emotion })[0];
  return { key, isDirectOrOverride: key === firstCandidate };
}

/**
 * Filters a picked folder's files down to recognized pose PNG filenames (`neutral.png`, `speaking.png`, etc.),
 * sorted in canonical `CHARACTER_POSE_KEYS` order so imports and digests are 100% deterministic.
 */
export function filterRecognizedPoseFiles(
  files: readonly PickedFile[],
): { recognized: { key: CharacterPoseKey; file: PickedFile }[]; ignoredNames: string[] } {
  const byKey = new Map<CharacterPoseKey, PickedFile>();
  const ignoredNames: string[] = [];

  // Sort incoming files by lowercase basename first so case-insensitive collisions resolve deterministically.
  const sorted = [...files].sort((a, b) => basename(a.name).localeCompare(basename(b.name)));
  for (const file of sorted) {
    const key = parsePoseFileName(file.name);
    if (!key) {
      ignoredNames.push(basename(file.name));
      continue;
    }
    if (!byKey.has(key)) {
      byKey.set(key, file);
    }
  }

  const recognized: { key: CharacterPoseKey; file: PickedFile }[] = [];
  for (const key of CHARACTER_POSE_KEYS) {
    const f = byKey.get(key);
    if (f) recognized.push({ key, file: f });
  }
  return { recognized, ignoredNames };
}

/**
 * Canonical digestizable snapshot of a character's pose pack configuration for `movieInputs` / `shortInputs`
 * export freshness tracking. Returns `undefined` when the character has no pose pack so legacy digests
 * match byte-for-byte when pose packs are unused.
 */
export function posePackInputSnapshot(pack: CharacterPosePack | null | undefined): unknown {
  if (!pack) return undefined;
  const poses = CHARACTER_POSE_KEYS.flatMap((k) => {
    const img = pack.poses[k];
    return img ? [[k, img.sha256] as const] : [];
  });
  if (poses.length === 0) return undefined;
  const overrides = pack.overrides
    ? Object.entries(pack.overrides)
        .filter(([, v]) => isCharacterPoseKey(v))
        .sort(([a], [b]) => a.localeCompare(b))
    : [];
  return {
    poses,
    ...(overrides.length > 0 ? { overrides } : {}),
    ...(pack.fixedPose ? { fixedPose: pack.fixedPose } : {}),
  };
}
