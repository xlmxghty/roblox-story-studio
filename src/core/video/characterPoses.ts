import type { Analysis, Emotion } from "../analysis/types";
import { CHARACTER_POSE_KEYS, resolveCharacterPoseKey, type CharacterPoseKey } from "../poses";
import type { Character } from "../types";
import type { LoadedImageAsset } from "./compositor";
import type { LayoutCharacterInput } from "./layout";

export type CharacterPoseAssetMap = Partial<Record<CharacterPoseKey, LoadedImageAsset>>;

/**
 * Computes a single stable slot aspect ratio for a character so its `CharacterSlotLayout` bounding box
 * NEVER shifts width or height when poses switch across lines in a scene.
 *
 * - Legacy projects without a pose pack (or with 0 decoded poses) use the exact original formula:
 *   `baseAsset.width / baseAsset.height` (or `undefined`, which defaults to `0.72` in `computeFrameLayout`).
 * - Characters with decoded poses use a deterministic canonical aspect (`neutral` -> `speaking` -> first pose -> `0.72`).
 */
export function resolveStableCharacterSlotAspect(
  baseAsset: LoadedImageAsset | undefined,
  poseAssets: CharacterPoseAssetMap | undefined,
  hasPosePack: boolean,
): number | undefined {
  if (hasPosePack && poseAssets) {
    const preferredOrder: CharacterPoseKey[] = ["neutral", "speaking", ...CHARACTER_POSE_KEYS];
    for (const key of preferredOrder) {
      const a = poseAssets[key];
      if (a && a.width > 0 && a.height > 0) {
        if (a.poseAnchor) {
          // Use stable humanoid portrait slot aspect (0.72) when poseAnchor normalizes drawing inside the slot,
          // so different transparent canvas padding across pose PNGs never changes slot width!
          return 0.72;
        }
        return a.width / a.height;
      }
    }
  }
  if (baseAsset && baseAsset.width > 0 && baseAsset.height > 0) {
    return baseAsset.width / baseAsset.height;
  }
  return undefined;
}

/**
 * Shared per-beat character asset + layout input resolver used identically by:
 * - Full Video live Canvas preview (`VideoTab.tsx`)
 * - Shorts Trailer 9:16 live Canvas preview (`ShortsPanel.tsx`)
 * - Full MP4 & Shorts MP4 frame exporter (`exporter.ts`)
 *
 * Rules enforced:
 * 1. Active speaker (`isSpeech && charId === activeSpeakerId`) resolves their pose from `emotion` with
 *    deterministic fallback (`override` -> emotion candidates -> `speaking` -> `neutral` -> base cutout/original).
 * 2. Listeners and silent pause beats (`!isSpeech || charId !== activeSpeakerId`) ONLY resolve `neutral`
 *    (or `fixedPose` if manually pinned by user), falling back to base cutout/original.
 * 3. Never substitutes another character's image or pose.
 * 4. Projects without `posePack` produce identical `LayoutCharacterInput` and asset references as before.
 */
export function resolveSceneBeatCharacters(opts: {
  sceneCharacterIds: readonly string[];
  analysisCharacters: Analysis["characters"];
  projectCharacters: readonly Character[];
  charAssets: Record<string, LoadedImageAsset | undefined>;
  charPoseAssets?: Record<string, CharacterPoseAssetMap | undefined>;
  charHasAlpha: Record<string, boolean>;
  activeSpeakerId: string | null;
  emotion: Emotion | null;
  isSpeech: boolean;
}): {
  layoutChars: LayoutCharacterInput[];
  mappedAssets: Record<string, LoadedImageAsset | undefined>;
  selectedPoseKeys: Record<string, CharacterPoseKey | null>;
} {
  const analysisCharById = new Map(opts.analysisCharacters.map((c) => [c.id, c]));
  const projectCharById = new Map(opts.projectCharacters.map((c) => [c.id, c]));

  const layoutChars: LayoutCharacterInput[] = [];
  const mappedAssets: Record<string, LoadedImageAsset | undefined> = {};
  const selectedPoseKeys: Record<string, CharacterPoseKey | null> = {};

  for (const charId of opts.sceneCharacterIds) {
    const ac = analysisCharById.get(charId);
    if (!ac) continue;
    const pc = ac.imageCharacterId ? projectCharById.get(ac.imageCharacterId) : undefined;
    const baseAsset = pc ? opts.charAssets[pc.id] : undefined;
    const poseMap = pc ? opts.charPoseAssets?.[pc.id] : undefined;
    const isSpeaking = Boolean(opts.isSpeech && opts.activeSpeakerId && charId === opts.activeSpeakerId);

    const hasDecodedPoses = Boolean(
      pc?.posePack &&
        poseMap &&
        CHARACTER_POSE_KEYS.some((k) => {
          const a = poseMap[k];
          return Boolean(a && a.width > 0 && a.height > 0);
        }),
    );

    let chosenPoseKey: CharacterPoseKey | null = null;
    let chosenAsset: LoadedImageAsset | undefined = baseAsset;

    if (pc?.posePack && poseMap) {
      chosenPoseKey = resolveCharacterPoseKey(pc, {
        isSpeaking,
        emotion: isSpeaking ? (opts.emotion ?? "neutral") : null,
        isPoseReady: (k) => {
          const a = poseMap[k];
          return Boolean(a && a.width > 0 && a.height > 0 && a.hasAlpha);
        },
      });
      if (chosenPoseKey && poseMap[chosenPoseKey]) {
        chosenAsset = poseMap[chosenPoseKey];
      } else if (!chosenPoseKey && chosenAsset && chosenAsset.hasAlpha) {
        // If a fallback base image shares the exact same canvas resolution as the character's pose pack,
        // adopt the pack's uniform poseAnchor so falling back to the base PNG on a missing emotion/neutral
        // pose keeps the exact same camera zoom, feet baseline, and center!
        const sameCanvasRef = CHARACTER_POSE_KEYS.map((k) => poseMap[k]).find(
          (a) => a && a.poseAnchor && a.width === chosenAsset!.width && a.height === chosenAsset!.height,
        );
        if (sameCanvasRef?.poseAnchor) {
          chosenAsset = { ...chosenAsset, poseAnchor: sameCanvasRef.poseAnchor };
        }
      }
    }

    selectedPoseKeys[charId] = chosenPoseKey;
    mappedAssets[charId] = chosenAsset;

    const aspect = resolveStableCharacterSlotAspect(baseAsset, poseMap, hasDecodedPoses);
    const hasAlpha = chosenAsset
      ? chosenAsset.hasAlpha
      : pc
        ? (opts.charHasAlpha[pc.id] ?? pc.image.mime !== "image/jpeg")
        : true;

    layoutChars.push({
      id: charId,
      name: ac.name,
      hasImage: Boolean(pc),
      hasAlpha,
      imageAspect: aspect,
    });
  }

  return { layoutChars, mappedAssets, selectedPoseKeys };
}
