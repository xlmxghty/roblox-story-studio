import { describe, expect, it } from "vitest";
import { TtsValidationError } from "../src/core/audio/types";
import { encodePcmToWav, parseWav } from "../src/core/audio/wav";

describe("WAV parser and validator", () => {
  it("parses valid 24kHz mono 16-bit PCM WAV and calculates exact duration", () => {
    // 1.5 seconds * 24000 Hz * 2 bytes/sample = 72000 bytes
    const pcm = new Uint8Array(72000);
    const wav = encodePcmToWav(pcm, 24000, 1, 16);
    const info = parseWav(wav);

    expect(info.audioFormat).toBe(1);
    expect(info.sampleRate).toBe(24000);
    expect(info.channels).toBe(1);
    expect(info.bitsPerSample).toBe(16);
    expect(info.dataBytes).toBe(72000);
    expect(info.durationSec).toBe(1.5);
  });

  it("rejects short, non-WAV, empty-data, non-PCM, and truncated WAV buffers", () => {
    expect(() => parseWav(new Uint8Array(10))).toThrow(TtsValidationError);
    expect(() => parseWav(new Uint8Array(64))).toThrow(TtsValidationError);

    // Empty PCM payload (0 audio bytes)
    const emptyWav = encodePcmToWav(new Uint8Array(0), 24000, 1, 16);
    expect(() => parseWav(emptyWav)).toThrow(TtsValidationError);

    // Non-PCM format (audioFormat = 6, A-law)
    const nonPcm = encodePcmToWav(new Uint8Array(4800), 24000, 1, 16);
    new DataView(nonPcm.buffer).setUint16(20, 6, true);
    expect(() => parseWav(nonPcm)).toThrow(TtsValidationError);

    // Truncated data chunk
    const valid = encodePcmToWav(new Uint8Array(4800), 24000, 1, 16);
    const truncated = valid.slice(0, 100);
    expect(() => parseWav(truncated)).toThrow(TtsValidationError);
  });
});
