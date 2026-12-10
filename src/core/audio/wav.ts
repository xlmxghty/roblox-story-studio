import { TtsValidationError } from "./types";

export interface WavInfo {
  audioFormat: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  dataBytes: number;
  durationSec: number;
}

function readAscii(bytes: Uint8Array, offset: number, len: number): string {
  let s = "";
  for (let i = 0; i < len; i++) s += String.fromCharCode(bytes[offset + i]!);
  return s;
}

/**
 * Parses and validates a RIFF/WAVE PCM buffer and computes exact duration in seconds.
 * Throws TtsValidationError if the buffer is truncated, not WAV, not PCM, or contains no audio samples.
 */
export function parseWav(bytes: Uint8Array): WavInfo {
  if (bytes.byteLength < 44) {
    throw new TtsValidationError(`WAV buffer too short (${bytes.byteLength} bytes)`);
  }
  if (readAscii(bytes, 0, 4) !== "RIFF" || readAscii(bytes, 8, 4) !== "WAVE") {
    throw new TtsValidationError("Invalid WAV header (missing RIFF/WAVE signature)");
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12;
  let fmtFound = false;
  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataBytes = 0;
  let dataFound = false;

  while (offset + 8 <= bytes.byteLength) {
    const chunkId = readAscii(bytes, offset, 4);
    const chunkSize = view.getUint32(offset + 4, true);
    const chunkStart = offset + 8;

    if (chunkId === "fmt ") {
      if (chunkSize < 16 || chunkStart + 16 > bytes.byteLength) {
        throw new TtsValidationError("Truncated WAV fmt chunk");
      }
      audioFormat = view.getUint16(chunkStart, true);
      channels = view.getUint16(chunkStart + 2, true);
      sampleRate = view.getUint32(chunkStart + 4, true);
      bitsPerSample = view.getUint16(chunkStart + 14, true);
      fmtFound = true;
    } else if (chunkId === "data") {
      const available = bytes.byteLength - chunkStart;
      // Some streaming-originated WAVs set chunkSize = 0xFFFFFFFF; clamp to actual payload if needed.
      dataBytes = chunkSize === 0xffffffff ? available : chunkSize;
      if (dataBytes > available) {
        throw new TtsValidationError(`WAV data chunk truncated (declared ${dataBytes}, available ${available})`);
      }
      dataFound = true;
    }

    // Chunks are word-aligned (padded to even byte boundary).
    const step = chunkSize + (chunkSize % 2);
    if (chunkStart + step > bytes.byteLength && chunkSize !== 0xffffffff) break;
    if (chunkSize === 0xffffffff) break;
    offset = chunkStart + step;
  }

  if (!fmtFound || !dataFound) {
    throw new TtsValidationError("WAV missing required fmt or data chunk");
  }
  if (audioFormat !== 1) {
    throw new TtsValidationError(`Unsupported WAV audio format (${audioFormat}; expected PCM = 1)`);
  }
  if (channels === 0 || sampleRate === 0 || bitsPerSample === 0 || bitsPerSample % 8 !== 0) {
    throw new TtsValidationError("Invalid WAV audio parameters");
  }
  if (dataBytes === 0) {
    throw new TtsValidationError("WAV contains 0 audio bytes");
  }

  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const durationSec = Math.round((dataBytes / byteRate) * 1000) / 1000;

  return { audioFormat, channels, sampleRate, bitsPerSample, dataBytes, durationSec };
}

/** Builds a valid PCM WAV buffer from raw little-endian PCM bytes. */
export function encodePcmToWav(
  pcm: Uint8Array,
  sampleRate = 24000,
  channels = 1,
  bitsPerSample = 16,
): Uint8Array {
  const out = new Uint8Array(44 + pcm.byteLength);
  const view = new DataView(out.buffer);
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);

  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) out[off + i] = s.charCodeAt(i);
  };

  writeStr(0, "RIFF");
  view.setUint32(4, 36 + pcm.byteLength, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeStr(36, "data");
  view.setUint32(40, pcm.byteLength, true);
  out.set(pcm, 44);
  return out;
}
