import { AppError, type ImageMime } from "./types";

export const MAX_IMAGE_BYTES = 30 * 1024 * 1024;

export interface SniffedImage {
  mime: ImageMime;
  ext: "png" | "jpg" | "webp";
}

/** Detects the real format from the file header, not from the file name. */
export function sniffImage(bytes: Uint8Array): SniffedImage | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { mime: "image/png", ext: "png" };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: "image/jpeg", ext: "jpg" };
  }
  if (
    bytes.length >= 12 &&
    String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" &&
    String.fromCharCode(...bytes.slice(8, 12)) === "WEBP"
  ) {
    return { mime: "image/webp", ext: "webp" };
  }
  return null;
}

export function assertValidImage(name: string, bytes: Uint8Array): SniffedImage {
  if (bytes.length === 0) throw new AppError("empty_file", `Empty file: ${name}`, name);
  if (bytes.length > MAX_IMAGE_BYTES) throw new AppError("file_too_large", `File too large: ${name}`, name);
  const sniffed = sniffImage(bytes);
  if (!sniffed) throw new AppError("unsupported_image", `Unsupported image: ${name}`, name);
  return sniffed;
}
