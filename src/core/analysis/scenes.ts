import type { Lang } from "../types";
import { estimateDurationSec } from "./text";
import type { Analysis, AnalysisLine, Transition } from "./types";

export interface Scene {
  index: number;
  locationId: string;
  lineIds: string[];
  /** false when the same location (and so its background) was already used by an earlier scene. */
  firstUse: boolean;
  transition: Transition;
  durationSec: number;
}

/** Scenes are derived, never stored: consecutive included lines in one location form one scene.
 *  Returning to an earlier location starts a new scene that reuses that location's background. */
export function buildScenes(analysis: Analysis): Scene[] {
  const scenes: Scene[] = [];
  const seen = new Set<string>();
  let current: Scene | null = null;
  let pendingBreak = false;
  for (const l of analysis.lines) {
    if (l.sceneBreak) pendingBreak = true;
    if (!l.included) continue;
    if (!current || current.locationId !== l.locationId || pendingBreak) {
      current = {
        index: scenes.length,
        locationId: l.locationId,
        lineIds: [],
        firstUse: !seen.has(l.locationId),
        transition: scenes.length === 0 ? "cut" : l.transition,
        durationSec: 0,
      };
      seen.add(l.locationId);
      scenes.push(current);
      pendingBreak = false;
    }
    current.lineIds.push(l.id);
    current.durationSec += estimateDurationSec(l.text, analysis.language);
  }
  for (const s of scenes) s.durationSec = Math.round(s.durationSec * 10) / 10;
  return scenes;
}

export function totalDuration(scenes: Scene[]): number {
  return Math.round(scenes.reduce((a, s) => a + s.durationSec, 0) * 10) / 10;
}

export function reviewCount(lines: AnalysisLine[]): number {
  return lines.filter((l) => l.needsReview).length;
}

export type { Lang };
