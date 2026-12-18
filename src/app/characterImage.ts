import type { Character, ImageMime } from "../core/types";
import type { ProjectRepository } from "../core/repository";
import { sha256Hex } from "../core/hash";
import { detectImageHasAlpha, type LoadedImageAsset } from "../core/video/compositor";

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
  const { cutout, image } = character;
  if (cutout && /^[a-f0-9]{64}$/.test(cutout.sha256) &&
      cutout.file === `characters/cutouts/${cutout.sha256}.png`) {
    try {
      const bytes = await repo.readBytes(dir, cutout.file);
      if (await sha256Hex(bytes) === cutout.sha256) {
        const handle = await decode(bytes, "image/png");
        if (handle.asset.hasAlpha) return handle;
        handle.revoke();
      }
    } catch {
      // The optional file may be missing or undecodable on this device.
    }
  }
  return decode(await repo.readBytes(dir, image.file), image.mime);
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
