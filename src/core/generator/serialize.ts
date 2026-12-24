import { AnalysisBuilder } from "../analysis/builder";
import { cleanName, nameKey } from "../analysis/text";
import { EMOTIONS, type Analysis, type AnalysisLine, type Emotion, type ReviewReason, type Transition } from "../analysis/types";
import type { RawGeneratedLine, ScenePlanItem, StoryBible } from "./types";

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

export interface ValidateSceneIndexOptions {
  /** Planned scene indices expected in this batch, in chronological order. */
  expectedSceneIndices?: readonly number[];
  /**
   * When true, malformed, out-of-batch, regressive, or partially omitted `sceneIndex` values
   * report validation problems so the caller can retry.
   * Pure legacy responses where NO line provides `sceneIndex` (`undefined` / `null` on all lines)
   * remain accepted without errors for backward compatibility.
   * When false, invalid/regressive `sceneIndex` values are sanitized to `undefined`.
   */
  strictSceneIndex?: boolean;
}

export interface ResolvedSceneIndicesResult {
  hasAnyProvided: boolean;
  sceneIndices: (number | undefined)[];
  coveredSceneIndices: number[];
  missingSceneIndices: number[];
  problems: string[];
}

export function resolveRawLineSceneIndices(
  rawIndices: readonly unknown[],
  opts?: ValidateSceneIndexOptions,
): ResolvedSceneIndicesResult {
  const hasAnyProvided = rawIndices.some((v) => v !== undefined && v !== null);
  if (!hasAnyProvided) {
    return {
      hasAnyProvided: false,
      sceneIndices: rawIndices.map(() => undefined),
      coveredSceneIndices: [],
      missingSceneIndices: [],
      problems: [],
    };
  }

  const expected = opts?.expectedSceneIndices;
  const posByIndex = expected && expected.length > 0 ? new Map(expected.map((idx, pos) => [idx, pos])) : null;
  let maxPosSeen = -1;
  let maxIndexSeen = -Infinity;
  const sceneIndices: (number | undefined)[] = [];
  const problems: string[] = [];

  for (let i = 0; i < rawIndices.length; i++) {
    const raw = rawIndices[i];
    if (raw === undefined || raw === null) {
      if (opts?.strictSceneIndex) problems.push(`lines[${i}].sceneIndex is missing`);
      sceneIndices.push(undefined);
      continue;
    }
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
      if (opts?.strictSceneIndex) problems.push(`lines[${i}].sceneIndex must be a positive integer`);
      sceneIndices.push(undefined);
      continue;
    }
    if (posByIndex) {
      const pos = posByIndex.get(raw);
      if (pos === undefined) {
        if (opts?.strictSceneIndex) {
          problems.push(`lines[${i}].sceneIndex=${raw} is not in current batch [${expected!.join(",")}]`);
        }
        sceneIndices.push(undefined);
        continue;
      }
      if (pos < maxPosSeen) {
        if (opts?.strictSceneIndex) {
          problems.push(`lines[${i}].sceneIndex=${raw} regresses before previous scene in batch`);
        }
        sceneIndices.push(undefined);
        continue;
      }
      maxPosSeen = pos;
      sceneIndices.push(raw);
    } else {
      if (raw < maxIndexSeen) {
        if (opts?.strictSceneIndex) {
          problems.push(`lines[${i}].sceneIndex=${raw} regresses before previous scene`);
        }
        sceneIndices.push(undefined);
        continue;
      }
      maxIndexSeen = raw;
      sceneIndices.push(raw);
    }
  }

  const coveredSet = new Set(sceneIndices.filter((x): x is number => x !== undefined));
  const coveredSceneIndices =
    expected && expected.length > 0 ? expected.filter((idx) => coveredSet.has(idx)) : [...coveredSet];
  const missingSceneIndices =
    expected && expected.length > 0 ? expected.filter((idx) => !coveredSet.has(idx)) : [];

  if (missingSceneIndices.length > 0 && opts?.strictSceneIndex) {
    problems.push(
      `Incomplete planned scene coverage: missing sceneIndex [${missingSceneIndices.join(",")}] (expected [${expected!.join(",")}])`,
    );
  }

  return {
    hasAnyProvided: true,
    sceneIndices,
    coveredSceneIndices,
    missingSceneIndices,
    problems,
  };
}

/**
 * Appends validated raw lines from a generated batch to the AnalysisBuilder.
 * Enforces Story Bible consistency:
 * - Never creates duplicate characters or locations.
 * - Never guesses an unknown speaker (sets speakerId = null, needsReview = true, reviewReason = "unknown_speaker").
 * - Never emits narration or creates Narrator when includeNarrator is false.
 * - Resolves per-scene boundaries and planned fallback locations from validated `sceneIndex` without guessing on `fade`.
 */
export function appendGeneratedLines(
  builder: AnalysisBuilder,
  rawLines: RawGeneratedLine[],
  opts: {
    bible: StoryBible;
    fallbackLocationName: string;
    startNewScene?: boolean;
    batchScenes?: readonly ScenePlanItem[];
  },
): AnalysisLine[] {
  const includeNarrator = Boolean(opts.bible.params.includeNarrator);
  const added: AnalysisLine[] = [];

  const batchSceneByIndex = new Map<number, { scene: ScenePlanItem; pos: number }>();
  opts.batchScenes?.forEach((scene, pos) => {
    batchSceneByIndex.set(scene.index, { scene, pos });
  });

  let activeSceneIndex: number | null = null;
  let activeScenePos = -1;
  let activePlannedLocationName: string | null = null;
  let carryFadeToIncluded = false;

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

  const findLocation = (rawLoc: string, fallbackName: string) => {
    const key = nameKey(cleanName(rawLoc));
    if (key) {
      const hit = builder.locations.find((l) => nameKey(l.name) === key);
      if (hit) return hit;
    }
    const fallbackKey = nameKey(cleanName(fallbackName));
    const fallback = builder.locations.find((l) => nameKey(l.name) === fallbackKey);
    return fallback ?? builder.activeLocation();
  };

  for (const raw of rawLines) {
    const text = raw.text.trim();
    if (!text) continue;

    let advancedWithinBatch = false;
    if (batchSceneByIndex.size > 0 && typeof raw.sceneIndex === "number" && Number.isInteger(raw.sceneIndex)) {
      const hit = batchSceneByIndex.get(raw.sceneIndex);
      if (hit && hit.pos >= activeScenePos) {
        if (added.length > 0) {
          if (activeSceneIndex !== null && hit.scene.index !== activeSceneIndex) {
            advancedWithinBatch = true;
          } else if (activeSceneIndex === null && hit.pos > 0) {
            advancedWithinBatch = true;
          }
        }
        activeSceneIndex = hit.scene.index;
        activeScenePos = hit.pos;
        activePlannedLocationName = hit.scene.location;
      }
    }

    // Validated planned sceneIndex takes priority over a conflicting line location (e.g. copied from an earlier scene),
    // while pure legacy responses without sceneIndex and rewrite/continue paths continue to respect raw.location.
    const loc = activePlannedLocationName
      ? findLocation(activePlannedLocationName, raw.location || opts.fallbackLocationName)
      : findLocation(raw.location, opts.fallbackLocationName);
    const prevLine = builder.lines[builder.lines.length - 1];
    let lastIncludedLocId: string | null = null;
    for (let i = builder.lines.length - 1; i >= 0; i--) {
      if (builder.lines[i]!.included) {
        lastIncludedLocId = builder.lines[i]!.locationId;
        break;
      }
    }
    const isCrossBatchStart = Boolean(opts.startNewScene && added.length === 0);
    const isSceneBoundary = isCrossBatchStart || advancedWithinBatch;
    const sameLocAsPrev =
      (prevLine !== undefined && prevLine.locationId === loc.id) ||
      (lastIncludedLocId !== null && lastIncludedLocId === loc.id);
    const explicitBreak = isSceneBoundary && sameLocAsPrev;
    builder.setLocation(loc.name, loc.description, explicitBreak ? { explicitBreak: true } : undefined);

    const rawTrans = asTransition(raw.transition);
    const wantsNarration = raw.kind === "narration" && includeNarrator;
    if (wantsNarration) {
      if (isSceneBoundary && rawTrans === "fade") {
        carryFadeToIncluded = true;
      }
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
          transition: rawTrans,
          included: false,
          needsReview: false,
          reviewReason: null,
          origin: "ai",
        }),
      );
      continue;
    }

    if (isSceneBoundary) {
      carryFadeToIncluded = false;
    }
    const effectiveTrans: Transition = carryFadeToIncluded && rawTrans === "cut" ? "fade" : rawTrans;
    carryFadeToIncluded = false;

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
        transition: effectiveTrans,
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
