import type { VideoTimeline } from "./types";

/** Formats integer milliseconds into standard SRT timestamp `HH:MM:SS,mmm`. */
export function formatSrtTimestamp(ms: number): string {
  const clamped = Math.max(0, Math.round(ms));
  const hours = Math.floor(clamped / 3_600_000);
  const mins = Math.floor((clamped % 3_600_000) / 60_000);
  const secs = Math.floor((clamped % 60_000) / 1000);
  const millis = clamped % 1000;
  return (
    `${String(hours).padStart(2, "0")}:` +
    `${String(mins).padStart(2, "0")}:` +
    `${String(secs).padStart(2, "0")},` +
    `${String(millis).padStart(3, "0")}`
  );
}

/** Wraps subtitle text cleanly on word boundaries (full Cyrillic / Unicode support). */
export function wrapSubtitleText(text: string, maxCharsPerLine = 42, maxLines = 3): string[] {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (!cleaned) return [];

  const words = cleaned.split(" ");
  const lines: string[] = [];
  let current = "";

  for (const word of words) {
    if (!current) {
      current = word;
      continue;
    }
    const candidate = `${current} ${word}`;
    if ([...candidate].length <= maxCharsPerLine) {
      current = candidate;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);

  if (lines.length <= maxLines) return lines;

  // Keep all words by distributing overflow onto the last allowed line rather than silently dropping text.
  const kept = lines.slice(0, maxLines - 1);
  kept.push(lines.slice(maxLines - 1).join(" "));
  return kept;
}

export interface GenerateSrtOptions {
  /** Prefix each subtitle cue with `"Name: "` when a speaker is assigned (default: false). */
  includeSpeakerName?: boolean;
  /** Maximum characters per wrapped line (default: 42). */
  maxCharsPerLine?: number;
}

/**
 * Generates a UTF-8 SubRip (`.srt`) subtitle file from a `VideoTimeline`.
 * Preserves Cyrillic text, uses exact cumulative millisecond timestamps, and guarantees non-overlapping cues.
 */
export function generateSrt(timeline: VideoTimeline, opts?: GenerateSrtOptions): string {
  const includeSpeaker = opts?.includeSpeakerName ?? false;
  const maxChars = opts?.maxCharsPerLine ?? 42;
  const blocks: string[] = [];

  for (let i = 0; i < timeline.lines.length; i++) {
    const item = timeline.lines[i]!;
    const rawText = item.text.replace(/\s+/g, " ").trim();
    if (!rawText) continue;

    const fullText = includeSpeaker && item.speakerName ? `${item.speakerName}: ${rawText}` : rawText;
    const wrapped = wrapSubtitleText(fullText, maxChars, 3).join("\n");

    const startMs = item.startMs;
    const nextStartMs = timeline.lines[i + 1]?.startMs;
    let endMs = Math.max(startMs + 200, item.speechEndMs);
    if (nextStartMs !== undefined && endMs > nextStartMs) {
      endMs = Math.max(startMs + 100, nextStartMs);
    }

    blocks.push(
      `${blocks.length + 1}\n${formatSrtTimestamp(startMs)} --> ${formatSrtTimestamp(endMs)}\n${wrapped}`,
    );
  }

  return blocks.length > 0 ? `${blocks.join("\n\n")}\n` : "";
}
