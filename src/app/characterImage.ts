import type { Character, CharacterImage, ImageMime } from "../core/types";
import { CHARACTER_POSE_KEYS, type CharacterPoseKey } from "../core/poses";
import type { ProjectRepository } from "../core/repository";
import { sha256Hex } from "../core/hash";
import {
  buildPoseAnchor,
  calibratePosePackAnchors,
  detectImageHasAlpha,
  measureImageAlphaBounds,
  type AlphaBounds,
  type LoadedImageAsset,
} from "../core/video/compositor";
import type { CharacterPoseAssetMap } from "../core/video/characterPoses";

interface DecodedImageHandle {
  asset: LoadedImageAsset;
  revoke: () => void;
}

export function loadHtmlImageFromBytes(bytes: Uint8Array, mime: ImageMime): Promise<DecodedImageHandle> {
  return new Promise((resolve, reject) => {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const url = URL.createObjectURL(new Blob([copy], { type: mime }));
    let revoked = false;
    const revoke = () => {
      if (revoked) return;
      revoked = true;
      URL.revokeObjectURL(url);
    };
    const img = new Image();
    img.decoding = "async";
    img.onload = () => {
      const finalize = () => {
        const width = img.naturalWidth || img.width || 0;
        const height = img.naturalHeight || img.height || 0;
        if (width <= 0 || height <= 0) {
          revoke();
          reject(new Error("Decoded image has zero dimensions"));
          return;
        }
        const hasAlpha = detectImageHasAlpha(img, mime);
        resolve({ asset: { element: img, width, height, hasAlpha }, revoke });
      };
      if (typeof img.decode === "function") {
        img.decode().then(finalize, finalize);
      } else {
        finalize();
      }
    };
    img.onerror = () => {
      revoke();
      reject(new Error("Failed to decode image"));
    };
    img.src = url;
  });
}

export async function loadCharacterImage(
  repo: ProjectRepository, dir: string, character: Character, decode = loadHtmlImageFromBytes,
): Promise<DecodedImageHandle> {
  const { cutout, image, posePack } = character;
  const attachAnchorIfPosePack = (handle: DecodedImageHandle): DecodedImageHandle => {
    if (posePack && handle.asset.hasAlpha && !handle.asset.poseAnchor) {
      const bounds = measureImageAlphaBounds(handle.asset.element, handle.asset.width, handle.asset.height);
      const anchor = buildPoseAnchor(bounds, handle.asset.width, handle.asset.height);
      if (anchor) {
        handle.asset = { ...handle.asset, poseAnchor: anchor };
      }
    }
    return handle;
  };
  if (cutout && /^[a-f0-9]{64}$/.test(cutout.sha256) &&
      cutout.file === `characters/cutouts/${cutout.sha256}.png`) {
    try {
      const bytes = await repo.readBytes(dir, cutout.file);
      if (await sha256Hex(bytes) === cutout.sha256) {
        const handle = await decode(bytes, "image/png");
        if (handle.asset.hasAlpha) return attachAnchorIfPosePack(handle);
        handle.revoke();
      }
    } catch {
      // The optional file may be missing or undecodable on this device.
    }
  }
  return attachAnchorIfPosePack(await decode(await repo.readBytes(dir, image.file), image.mime));
}

export interface DecodedPosePackHandle {
  poses: CharacterPoseAssetMap;
  revokeAll: () => void;
}

async function decodeValidatedProjectPose(
  repo: ProjectRepository,
  dir: string,
  meta: CharacterImage,
  decode: typeof loadHtmlImageFromBytes,
): Promise<{ handle: DecodedImageHandle; bounds: AlphaBounds | null } | null> {
  if (!/^[a-f0-9]{64}$/.test(meta.sha256) || meta.file !== `characters/poses/${meta.sha256}.png`) {
    return null;
  }
  try {
    const bytes = await repo.readBytes(dir, meta.file);
    if ((await sha256Hex(bytes)) !== meta.sha256) return null;
    const handle = await decode(bytes, "image/png");
    if (!handle.asset.hasAlpha) {
      handle.revoke();
      return null;
    }
    const bounds = measureImageAlphaBounds(handle.asset.element, handle.asset.width, handle.asset.height);
    return { handle, bounds };
  } catch {
    return null;
  }
}

/**
 * Loads, validates, and uniformly calibrates all available transparent PNG poses for a character from
 * `characters/poses/<sha256>.png`.
 *
 * Same-canvas pose packs receive ONE shared pack-wide scale (`referenceHeightSpan` / `referenceWidthSpan`),
 * floor baseline, and horizontal center so face/body zoom never jumps across poses while real pose height
 * differences (leaning, sitting, raised arms) are preserved! Differently-sized frames use a safe per-frame fallback.
 */
export async function loadCharacterPosePackAssets(
  repo: ProjectRepository,
  dir: string,
  character: Character,
  decode = loadHtmlImageFromBytes,
): Promise<DecodedPosePackHandle> {
  const pack = character.posePack;
  if (!pack) return { poses: {}, revokeAll: () => {} };

  const rawEntries: { key: CharacterPoseKey; asset: LoadedImageAsset; bounds: AlphaBounds | null }[] = [];
  const revokers: (() => void)[] = [];

  const decodedList = await Promise.all(
    CHARACTER_POSE_KEYS.map(async (key: CharacterPoseKey) => {
      const meta = pack.poses[key];
      if (!meta) return null;
      const res = await decodeValidatedProjectPose(repo, dir, meta, decode);
      if (!res) return null;
      return { key, handle: res.handle, bounds: res.bounds };
    }),
  );

  for (const item of decodedList) {
    if (!item) continue;
    rawEntries.push({ key: item.key, asset: item.handle.asset, bounds: item.bounds });
    revokers.push(item.handle.revoke);
  }

  const calibrated = calibratePosePackAnchors(rawEntries, {
    neutralKey: "neutral",
    speakingKey: "speaking",
  });

  const poses: CharacterPoseAssetMap = {};
  for (const key of CHARACTER_POSE_KEYS) {
    if (calibrated[key]) poses[key] = calibrated[key];
  }

  return {
    poses,
    revokeAll: () => {
      for (const revoke of revokers) revoke();
    },
  };
}

export async function isTransparentPng(bytes: Uint8Array): Promise<boolean> {
  const handle = await loadHtmlImageFromBytes(bytes, "image/png");
  try {
    if (!handle.asset.hasAlpha) return false;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 64;
    const ctx = canvas.getContext("2d");
    if (!ctx) return false;
    ctx.drawImage(handle.asset.element, 0, 0, 64, 64);
    return ctx.getImageData(0, 0, 64, 64).data.some((v, i) => i % 4 === 3 && v > 0);
  } finally {
    handle.revoke();
  }
}
