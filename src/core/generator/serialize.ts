import { AnalysisBuilder } from "../analysis/builder";
import { cleanName, nameKey } from "../analysis/text";
import { EMOTIONS, type Analysis, type AnalysisLine, type Emotion, type ReviewReason, type Transition } from "../analysis/types";
import type { RawGeneratedLine, StoryBible } from "./types";

const EMOTION_SET = new Set<string>(EMOTIONS);

function asEmotion(s: string): Emotion {
  const k = s.trim().toLowerCase();
  return EMOTION_SET.has(k) ? (k as Emotion) : "neutral";
}

function asTransition(s: string): Transition {
  return s === "fade" ? "fade" : "cut";
}

/**
 * Seeds an AnalysisBuilder with all characters and locations from the Story Bible so that
 * generated lines always reference canonical IDs without creating duplicates.
 */
export function createBuilderFromBible(bible: StoryBible): AnalysisBuilder {
  const b = new AnalysisBuilder(bible.params.language);
  for (const ch of bible.characters) {
    const created = b.character(ch.name);
    for (const alias of ch.aliases) {
      const clean = cleanName(alias);
      if (clean && nameKey(clean) !== nameKey(created.name) && !created.aliases.some((a) => nameKey(a) === nameKey(clean))) {
        created.aliases.push(clean);
      }
    }
  }
  for (const loc of bible.locations) {
    b.location(loc.name, loc.description);
  }
  const firstLoc = bible.locations[0];
  if (firstLoc) {
    b.setLocation(firstLoc.name, firstLoc.description);
  }
  return b;
}

/**
 * Restores an AnalysisBuilder from an existing partial Analysis (used when resuming an
 * interrupted multi-batch generation).
 */
export function createBuilderFromAnalysis(analysis: Analysis, bible: StoryBible): AnalysisBuilder {
  const b = new AnalysisBuilder(analysis.language);
  b.characters = analysis.characters.map((c) => ({ ...c, aliases: [...c.aliases] }));
  b.locations = analysis.locations.map((l) => ({ ...l }));
  b.lines = analysis.lines.map((l) => ({ ...l }));

  // Ensure any Bible characters/locations added after partial save are present without duplicating.
  for (const ch of bible.characters) b.character(ch.name);
  for (const loc of bible.locations) b.location(loc.name, loc.description);

  const lastLine = b.lines[b.lines.length - 1];
  const lastLoc = lastLine ? b.locations.find((l) => l.id === lastLine.locationId) : b.locations[0];
  if (lastLoc) b.setLocation(lastLoc.name, lastLoc.description);
  return b;
}

/**
 * Appends validated raw lines from a generated batch to the AnalysisBuilder.
 * Enforces Story Bible consistency:
 * - Never creates duplicate characters or locations.
 * - Never guesses an unknown speaker (sets speakerId = null, needsReview = true, reviewReason = "unknown_speaker").
 * - Never emits narration or creates Narrator when includeNarrator is false.
 */
export function appendGeneratedLines(
  builder: AnalysisBuilder,
  rawLines: RawGeneratedLine[],
  opts: { bible: StoryBible; fallbackLocationName: string; startNewScene?: boolean },
): AnalysisLine[] {
  const includeNarrator = Boolean(opts.bible.params.includeNarrator);
  const added: AnalysisLine[] = [];

  const findCharacter = (rawName: string | null) => {
    if (!rawName || !rawName.trim()) return null;
    const key = nameKey(cleanName(rawName));
    if (!key) return null;
    return (
      builder.characters.find(
        (c) => c.kind === "character" && (nameKey(c.name) === key || c.aliases.some((a) => nameKey(a) === key)),
      ) ?? null
    );
  };

  const findLocation = (rawLoc: string) => {
    const key = nameKey(cleanName(rawLoc));
    if (key) {
      const hit = builder.locations.find((l) => nameKey(l.name) === key);
      if (hit) return hit;
    }
    const fallbackKey = nameKey(cleanName(opts.fallbackLocationName));
    const fallback = builder.locations.find((l) => nameKey(l.name) === fallbackKey);
    return fallback ?? builder.activeLocation();
  };

  for (const raw of rawLines) {
    const text = raw.text.trim();
    if (!text) continue;

    const loc = findLocation(raw.location);
    const prevLine = builder.lines[builder.lines.length - 1];
    const sameLocAsPrev = prevLine ? prevLine.locationId === loc.id : false;
    const explicitBreak = Boolean(opts.startNewScene && added.length === 0 && sameLocAsPrev);
    builder.setLocation(loc.name, loc.description, explicitBreak ? { explicitBreak: true } : undefined);

    const wantsNarration = raw.kind === "narration" && includeNarrator;
    if (wantsNarration) {
      const narrator = builder.narrator();
      added.push(
        builder.line({
          kind: "narration",
          speakerId: narrator.id,
          text,
          emotion: asEmotion(raw.emotion),
          intonation: raw.intonation.trim(),
          action: raw.action.trim(),
          locationId: loc.id,
          transition: asTransition(raw.transition),
          included: false,
          needsReview: false,
          reviewReason: null,
          origin: "ai",
        }),
      );
      continue;
    }

    const speaker = findCharacter(raw.speaker);
    const reason: ReviewReason | null = speaker ? null : "unknown_speaker";

    added.push(
      builder.line({
        kind: "dialogue",
        speakerId: speaker ? speaker.id : null,
        text,
        emotion: asEmotion(raw.emotion),
        intonation: raw.intonation.trim(),
        action: raw.action.trim(),
        locationId: loc.id,
        transition: asTransition(raw.transition),
        included: true,
        needsReview: reason !== null,
        reviewReason: reason,
        origin: "ai",
      }),
    );
  }

  return added;
}

/**
 * Renders a human-readable Format-A script (with [Location: ...] markers) directly from Analysis.
 * Used as the single canonical sync path so script.txt and analysis.json always share the same sha256.
 */
export function renderScriptFromAnalysis(analysis: Analysis): string {
  const charById = new Map(analysis.characters.map((c) => [c.id, c]));
  const locById = new Map(analysis.locations.map((l) => [l.id, l]));
  const seenLocs = new Set<string>();
  const out: string[] = [];
  let currentLocId: string | null = null;

  for (const line of analysis.lines) {
    if (line.locationId !== currentLocId || line.sceneBreak) {
      const loc = locById.get(line.locationId);
      if (loc) {
        if (out.length > 0) out.push("");
        const firstTime = !seenLocs.has(loc.id);
        seenLocs.add(loc.id);
        const header = firstTime && loc.description.trim() ? `[Location: ${loc.name} | ${loc.description.trim()}]` : `[Location: ${loc.name}]`;
        out.push(header);
      }
      currentLocId = line.locationId;
    }

    const speaker = line.speakerId ? charById.get(line.speakerId) : null;
    if (line.kind === "narration") {
      out.push(line.text);
    } else if (speaker) {
      out.push(`${speaker.name}: ${line.text}`);
    } else {
      out.push(`???: ${line.text}`);
    }
  }

  return out.join("\n");
}

export interface ManualEditCheck {
  hasManualEdits: boolean;
  manualLineIds: string[];
  manualIndices: number[];
}

/**
 * Deterministic fingerprint of all user-editable fields of an AnalysisLine.
 * Used to detect edits to AI-generated lines even when `origin` remained `"ai"`.
 */
export function lineFingerprint(line: AnalysisLine): string {
  return JSON.stringify([
    line.kind,
    line.speakerId,
    line.text,
    line.emotion,
    line.intonation,
    line.action,
    line.locationId,
    line.transition,
    line.included,
  ]);
}

export function buildAiLineSnapshots(lines: AnalysisLine[]): Record<string, string> {
  const map: Record<string, string> = {};
  for (const l of lines) {
    if (l.origin === "ai") map[l.id] = lineFingerprint(l);
  }
  return map;
}

export type RangeInspectionStatus = "clean" | "manual_edits" | "unknown_baseline";

export interface RangeEditInspection {
  status: RangeInspectionStatus;
  /** Lines modified by the user (origin === "manual" OR content differs from saved AI snapshot). */
  modifiedLineIds: string[];
  /** Lines whose current content matches their saved AI snapshot verbatim. */
  unmodifiedLineIds: string[];
  /** Lines without a saved AI snapshot (cannot be proven unmodified; treated safely as protected). */
  missingBaselineLineIds: string[];
  /** True whenever any line is modified or lacks a baseline snapshot. */
  requiresConfirmation: boolean;
}

/**
 * Inspects lines by ID (or inclusive index range) against saved AI snapshots.
 * Never treats `origin === "ai"` alone as proof that a line was not edited.
 */
export function inspectLinesForManualEdits(
  lines: AnalysisLine[],
  targetLineIds: Set<string>,
  aiLineSnapshots?: Record<string, string>,
): RangeEditInspection {
  const modifiedLineIds: string[] = [];
  const unmodifiedLineIds: string[] = [];
  const missingBaselineLineIds: string[] = [];

  for (const line of lines) {
    if (!targetLineIds.has(line.id)) continue;
    if (line.origin === "manual") {
      modifiedLineIds.push(line.id);
      continue;
    }
    const baseline = aiLineSnapshots?.[line.id];
    if (baseline === undefined) {
      missingBaselineLineIds.push(line.id);
    } else if (baseline !== lineFingerprint(line)) {
      modifiedLineIds.push(line.id);
    } else {
      unmodifiedLineIds.push(line.id);
    }
  }

  const status: RangeInspectionStatus =
    modifiedLineIds.length > 0
      ? "manual_edits"
      : missingBaselineLineIds.length > 0
        ? "unknown_baseline"
        : "clean";

  return {
    status,
    modifiedLineIds,
    unmodifiedLineIds,
    missingBaselineLineIds,
    requiresConfirmation: status !== "clean",
  };
}

/**
 * Detects manually edited lines (origin === "manual") in an inclusive index range [startIdx, endIdx].
 */
export function detectManualEdits(lines: AnalysisLine[], startIdx: number, endIdx: number): ManualEditCheck {
  const from = Math.max(0, startIdx);
  const to = Math.min(lines.length - 1, endIdx);
  const manualLineIds: string[] = [];
  const manualIndices: number[] = [];
  for (let i = from; i <= to; i++) {
    const line = lines[i];
    if (line && line.origin === "manual") {
      manualLineIds.push(line.id);
      manualIndices.push(i);
    }
  }
  return {
    hasManualEdits: manualLineIds.length > 0,
    manualLineIds,
    manualIndices,
  };
}
