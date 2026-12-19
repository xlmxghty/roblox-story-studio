import { buildScenes } from "../analysis/scenes";
import type { Analysis } from "../analysis/types";
import type { ProjectData } from "../types";
import type { VideoTimeline } from "./types";

export const STEP_MS = 40;

export interface PushIn {
  ids: Set<string>;
  steps: number;
  sourceSteps: number;
  offsetSteps: number;
}

/** Resolve the source scene even if a trailer omits its opening line. */
export function pushInsByLine(project: ProjectData, analysis: Analysis | null) {
  const result = new Map<string, Set<string>>();
  if (!analysis || !Array.isArray(project.scenePushIns) || !project.scenePushIns.length) return result;
  for (const scene of buildScenes(analysis)) {
    const ids = new Set(project.scenePushIns.filter(p => p?.firstLineId === scene.lineIds[0]).map(p => p.characterId));
    if (ids.size) for (const id of scene.lineIds) result.set(id, ids);
  }
  return result;
}

// At most ten 40 ms PNGs. Reserve a final frame at normal size, even on short lines.
export function openingMotion(ids: Set<string> | undefined, line: VideoTimeline["lines"][number] | null) {
  if (!ids?.size || !line) return undefined;
  const source = line.sourceOpening;
  if (source === null) return undefined;
  const duration = source?.durationMs ?? line.audioDurationMs;
  const offset = source?.offsetMs ?? 0;
  if (!Number.isFinite(duration) || !Number.isFinite(offset) || offset < 0) return undefined;
  const sourceSteps = Math.min(10, Math.floor(duration / STEP_MS) - 1);
  const offsetSteps = offset / STEP_MS;
  const steps = Math.min(Math.ceil(sourceSteps - offsetSteps), Math.floor(line.audioDurationMs / STEP_MS) - 1);
  return steps > 0 ? { ids, steps, sourceSteps, offsetSteps } : undefined;
}

/** Preview and export sample the same easing curve, even for a partial opening. */
export function motionScale(motion: PushIn, step: number) {
  return step >= motion.steps ? 1 : pushInScale(motion.offsetSteps + step, motion.sourceSteps);
}

export function pushInScale(step: number, steps: number) {
  const remaining = 1 - Math.min(1, Math.max(0, step / steps));
  return 1 - 0.12 * remaining ** 2;
}
