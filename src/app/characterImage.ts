import type { Character, CharacterImage, ImageMime } from "../core/types";
import { CHARACTER_POSE_KEYS, type CharacterPoseKey } from "../core/poses";
import type { ProjectRepository } from "../core/repository";
import { sha256Hex } from "../core/hash";
import {
  buildPoseAnchor,
  detectImageHasAlpha,
  measureImageAlphaBounds,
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
  withPoseAnchor: boolean,
): Promise<DecodedImageHandle | null> {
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
    if (withPoseAnchor && !handle.asset.poseAnchor) {
      const bounds = measureImageAlphaBounds(handle.asset.element, handle.asset.width, handle.asset.height);
      const anchor = buildPoseAnchor(bounds, handle.asset.width, handle.asset.height);
      if (anchor) {
        handle.asset = { ...handle.asset, poseAnchor: anchor };
      }
    }
    return handle;
  } catch {
    return null;
  }
}

/**
 * Loads and validates all available transparent PNG poses for a character from `characters/poses/<sha256>.png`.
 * Invalid, missing, checksum-mismatched, or non-transparent files are skipped cleanly so fallback works safely.
 */
export async function loadCharacterPosePackAssets(
  repo: ProjectRepository,
  dir: string,
  character: Character,
  decode = loadHtmlImageFromBytes,
): Promise<DecodedPosePackHandle> {
  const pack = character.posePack;
  if (!pack) return { poses: {}, revokeAll: () => {} };

  const poses: CharacterPoseAssetMap = {};
  const revokers: (() => void)[] = [];

  await Promise.all(
    CHARACTER_POSE_KEYS.map(async (key: CharacterPoseKey) => {
      const meta = pack.poses[key];
      if (!meta) return;
      const handle = await decodeValidatedProjectPose(repo, dir, meta, decode, true);
      if (!handle) return;
      poses[key] = handle.asset;
      revokers.push(handle.revoke);
    }),
  );

  // If the character also has a base cutout/original transparent PNG used as fallback when an emotion
  // or neutral pose is missing from an incomplete pack, callers can optionally align it too.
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
