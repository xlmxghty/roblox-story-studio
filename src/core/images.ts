import { AppError, type ImageMime } from "./types";

export const MAX_IMAGE_BYTES = 30 * 1024 * 1024;

export interface SniffedImage {
  mime: ImageMime;
  ext: "png" | "jpg" | "webp";
}

export interface ImageDimensions {
  width: number;
  height: number;
}

export type BackgroundAspectRatio = "16:9" | "9:16" | "other";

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

function readU16BE(b: Uint8Array, off: number): number {
  return ((b[off]! << 8) | b[off + 1]!) >>> 0;
}

function readU16LE(b: Uint8Array, off: number): number {
  return (b[off]! | (b[off + 1]! << 8)) >>> 0;
}

function readU32BE(b: Uint8Array, off: number): number {
  return (((b[off]! << 24) | (b[off + 1]! << 16) | (b[off + 2]! << 8) | b[off + 3]!) >>> 0);
}

function readU32LE(b: Uint8Array, off: number): number {
  return ((b[off]! | (b[off + 1]! << 8) | (b[off + 2]! << 16) | (b[off + 3]! << 24)) >>> 0);
}

/** Parses exact pixel dimensions from PNG, JPEG, or WebP headers without external dependencies. */
export function readImageDimensions(bytes: Uint8Array): ImageDimensions | null {
  const sniffed = sniffImage(bytes);
  if (!sniffed) return null;

  if (sniffed.ext === "png") {
    if (bytes.length < 24) return null;
    if (
      bytes[12] !== 0x49 ||
      bytes[13] !== 0x48 ||
      bytes[14] !== 0x44 ||
      bytes[15] !== 0x52
    ) {
      return null;
    }
    const width = readU32BE(bytes, 16);
    const height = readU32BE(bytes, 20);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  if (sniffed.ext === "jpg") {
    let pos = 2;
    while (pos + 1 < bytes.length) {
      if (bytes[pos] !== 0xff) {
        pos += 1;
        continue;
      }
      while (pos < bytes.length && bytes[pos] === 0xff) pos += 1;
      if (pos >= bytes.length) break;
      const marker = bytes[pos]!;
      pos += 1;
      // Standalone markers without length field
      if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
        if (marker === 0xd9) break;
        continue;
      }
      if (pos + 2 > bytes.length) break;
      const segLen = readU16BE(bytes, pos);
      if (segLen < 2 || pos + segLen > bytes.length) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7 && pos + 7 <= bytes.length) {
        const height = readU16BE(bytes, pos + 3);
        const width = readU16BE(bytes, pos + 5);
        return width > 0 && height > 0 ? { width, height } : null;
      }
      pos += segLen;
    }
    return null;
  }

  if (sniffed.ext === "webp") {
    if (bytes.length < 30) return null;
    const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
    if (chunk === "VP8 ") {
      if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
      const width = readU16LE(bytes, 26) & 0x3fff;
      const height = readU16LE(bytes, 28) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === "VP8L") {
      if (bytes[20] !== 0x2f) return null;
      const bits = readU32LE(bytes, 21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === "VP8X") {
      const width = (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)) + 1;
      const height = (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16)) + 1;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    return null;
  }

  return null;
}

/** Classifies image pixel dimensions as 16:9 (horizontal), 9:16 (vertical), or other. */
export function classifyAspectRatio(width: number, height: number): BackgroundAspectRatio {
  if (width <= 0 || height <= 0) return "other";
  const ratio = width / height;
  if (ratio >= 1.63 && ratio <= 1.93) return "16:9";
  if (ratio >= 0.51 && ratio <= 0.62) return "9:16";
  return "other";
}

export function assertValidImage(name: string, bytes: Uint8Array): SniffedImage {
  if (bytes.length === 0) throw new AppError("empty_file", `Empty file: ${name}`, name);
  if (bytes.length > MAX_IMAGE_BYTES) throw new AppError("file_too_large", `File too large: ${name}`, name);
  const sniffed = sniffImage(bytes);
  if (!sniffed) throw new AppError("unsupported_image", `Unsupported image: ${name}`, name);
  return sniffed;
}
